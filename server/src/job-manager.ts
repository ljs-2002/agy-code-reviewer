import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  JobProgressRecord,
  JobTraceSummary,
} from "../../shared/types.js";
import {
  collectProfileSecrets,
  DEFAULT_MAX_ROUNDS,
  redactSecrets,
  resolveEffectiveBudget,
} from "./config-store.js";
import type { HistoryStore } from "./history-store.js";
import { isAbortError } from "./http-client.js";
import { normalizePathPatterns, RepoSandbox } from "./repo-tools.js";
import {
  runCrossReview,
  type CrossReviewRequest,
} from "./review-engine.js";

const SAFE_JOB_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

interface ActiveJobEntry {
  controller: AbortController;
  record: JobProgressRecord;
}

function isPidAlive(pid?: number): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code === "EPERM";
  }
}

export class JobManager {
  private readonly jobsDir: string;
  private readonly activeJobs = new Map<string, ActiveJobEntry>();

  constructor(
    dataDir: string,
    private readonly historyStore: HistoryStore,
  ) {
    this.jobsDir = path.join(path.resolve(dataDir), "jobs");
    this.reconcileOrphanedJobs();
  }

  getJobsDir(): string {
    return this.jobsDir;
  }

  private ensureDir(): void {
    fs.mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 });
  }

  private jobFilePath(jobId: string): string {
    if (!SAFE_JOB_ID_RE.test(jobId)) {
      throw new Error(`Invalid job_id format: ${jobId}`);
    }
    return path.join(this.jobsDir, `${jobId}.json`);
  }

  private persistAtomic(record: JobProgressRecord): void {
    this.ensureDir();
    const target = this.jobFilePath(record.job_id);
    const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
    const serialized = JSON.stringify(record, null, 2) + "\n";
    fs.writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 });
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(tmp, target);
        return;
      } catch (err) {
        lastErr = err;
        const waitUntil = Date.now() + 20;
        while (Date.now() < waitUntil) {
          // brief sync pause for transient Windows lock
        }
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw lastErr;
  }

  private safePersist(record: JobProgressRecord): void {
    try {
      this.persistAtomic(record);
    } catch {
      // Never throw unhandled errors from detached background persistence
    }
  }

  /**
   * Marks any persisted `running` jobs owned by dead/prior server processes as `failed` on disk
   * so wait_job.py and UI polling immediately observe terminal failure instead of hanging forever.
   */
  private reconcileOrphanedJobs(): void {
    if (!fs.existsSync(this.jobsDir)) return;
    let files: string[];
    try {
      files = fs.readdirSync(this.jobsDir).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }
    const now = new Date().toISOString();
    for (const file of files) {
      const fullPath = path.join(this.jobsDir, file);
      try {
        const parsed = JSON.parse(
          fs.readFileSync(fullPath, "utf8"),
        ) as JobProgressRecord;
        if (parsed.status !== "running") continue;
        if (parsed.owner_pid === process.pid) continue;
        if (parsed.owner_pid && isPidAlive(parsed.owner_pid)) continue;
        const startMs = Date.parse(parsed.started_at);
        const failed: JobProgressRecord = {
          ...parsed,
          status: "failed",
          current_action: "后台任务中断",
          finished_at: now,
          updated_at: now,
          elapsed_ms: Number.isFinite(startMs)
            ? Math.max(0, Date.now() - startMs)
            : parsed.elapsed_ms,
          error_title: "后台任务中断",
          error: "MCP Server 重启或异常退出，后台审查任务已终止，请重新发起。",
        };
        this.safePersist(failed);
      } catch {
        // ignore corrupt job file
      }
    }
  }

  startJob(req: CrossReviewRequest): JobProgressRecord {
    const sandbox = new RepoSandbox(req.repo_path);
    const now = new Date().toISOString();
    const jobId = `job_${crypto.randomBytes(5).toString("hex")}`;
    const budget = resolveEffectiveBudget(req.profile);
    const maxSteps = req.mode === "quick" ? 1 : budget.max_turns;
    const existingSession = req.session_id
      ? this.historyStore.getDetail(req.session_id)
      : null;
    if (req.session_id && !existingSession) {
      throw new Error(
        `Discussion session not found: ${req.session_id}`,
      );
    }
    const profileAllowed = normalizePathPatterns(req.profile.allowed_paths);
    const profileDenied = normalizePathPatterns(req.profile.denied_paths);
    const requestAllowed = normalizePathPatterns(
      req.allowed_paths ?? existingSession?.allowed_paths,
    );
    const requestDenied = normalizePathPatterns(
      req.denied_paths ?? existingSession?.denied_paths,
    );
    const mergedDenied = normalizePathPatterns([
      ...profileDenied,
      ...requestDenied,
    ]);
    const effectiveAllowed =
      requestAllowed.length > 0
        ? requestAllowed
        : profileAllowed.length > 0
          ? profileAllowed
          : undefined;
    const effectiveDenied =
      mergedDenied.length > 0 ? mergedDenied : undefined;
    const isSessionMode =
      req.review_type === "discuss" || Boolean(existingSession);
    const effectiveType = isSessionMode
      ? "discuss"
      : (req.review_type ?? "code");
    const nextRound = isSessionMode
      ? (existingSession?.rounds?.length ?? (existingSession ? 1 : 0)) + 1
      : undefined;
    const configuredRounds = Math.max(
      2,
      Math.min(
        12,
        Math.round(
          req.max_rounds ??
            existingSession?.max_rounds ??
            req.profile.default_max_rounds ??
            DEFAULT_MAX_ROUNDS,
        ),
      ),
    );
    const effectiveMaxRounds =
      isSessionMode && nextRound !== undefined
        ? Math.max(configuredRounds, nextRound)
        : undefined;

    const record: JobProgressRecord = {
      job_id: jobId,
      owner_pid: process.pid,
      status: "running",
      repo_path: sandbox.repoRoot,
      intent: req.intent,
      focus: req.focus,
      git_ref: req.git_ref,
      files: req.files,
      allowed_paths: effectiveAllowed,
      denied_paths: effectiveDenied,
      mode: req.mode,
      review_type: effectiveType,
      profile_id: req.profile.id,
      profile_name: req.profile.name,
      protocol: req.profile.protocol,
      model: req.profile.model,
      started_at: now,
      updated_at: now,
      elapsed_ms: 0,
      step: 0,
      max_steps: maxSteps,
      max_duration_ms: req.mode === "quick" ? 0 : budget.max_duration_ms,
      budget_preset: budget.budget_preset,
      session_id: existingSession?.id,
      round: nextRound,
      max_rounds: effectiveMaxRounds,
      current_action:
        isSessionMode && nextRound && effectiveMaxRounds
          ? `正在初始化第 ${nextRound}/${effectiveMaxRounds} 轮讨论…`
          : "正在初始化审查任务…",
      recent_trace: [],
    };

    // Persist first before inserting into activeJobs so disk failures leave no orphan entry
    this.persistAtomic(record);

    const controller = new AbortController();
    const entry: ActiveJobEntry = { controller, record };
    this.activeJobs.set(jobId, entry);

    void this.runInBackground(entry, req).catch(() => {
      // Defensive catch to guarantee zero unhandled rejections
    });

    return { ...record };
  }

  private async runInBackground(
    entry: ActiveJobEntry,
    req: CrossReviewRequest,
  ): Promise<void> {
    const startMs = Date.parse(entry.record.started_at);
    const secretsToRedact = [
      ...collectProfileSecrets(req.profile),
      ...(req.fallback_profiles ?? []).flatMap((p) => collectProfileSecrets(p)),
    ];

    const updateRecord = (
      patch: Partial<JobProgressRecord>,
      traceEntry?: JobTraceSummary,
    ) => {
      if (entry.record.status !== "running") return;
      const now = new Date().toISOString();
      const nextTrace = traceEntry
        ? [traceEntry, ...entry.record.recent_trace].slice(0, 6)
        : entry.record.recent_trace;
      entry.record = {
        ...entry.record,
        ...patch,
        recent_trace: nextTrace,
        updated_at: now,
        elapsed_ms: Math.max(0, Date.now() - startMs),
      };
      this.safePersist(entry.record);
    };

    try {
      const reviewRecord = await runCrossReview(req, this.historyStore, {
        signal: entry.controller.signal,
        onProgress: (u) => {
          const nextEvents = u.failover_event
            ? [...(entry.record.failover_events ?? []), u.failover_event]
            : undefined;
          updateRecord(
            {
              ...(u.step !== undefined ? { step: u.step } : {}),
              ...(u.max_steps !== undefined ? { max_steps: u.max_steps } : {}),
              ...(u.current_action !== undefined
                ? { current_action: u.current_action }
                : {}),
              ...(u.profile_id !== undefined ? { profile_id: u.profile_id } : {}),
              ...(u.profile_name !== undefined
                ? { profile_name: u.profile_name }
                : {}),
              ...(u.protocol !== undefined ? { protocol: u.protocol } : {}),
              ...(u.model !== undefined ? { model: u.model } : {}),
              ...(nextEvents ? { failover_events: nextEvents } : {}),
            },
            u.trace_entry,
          );
        },
      });

      if (
        entry.controller.signal.aborted ||
        entry.record.status === "cancelled"
      ) {
        return;
      }

      const finishedAt = new Date().toISOString();
      entry.record = {
        ...entry.record,
        status: "done",
        step: reviewRecord.turns,
        current_action: "审查完成",
        finished_at: finishedAt,
        updated_at: finishedAt,
        elapsed_ms: reviewRecord.duration_ms,
        duration_ms: reviewRecord.duration_ms,
        turns: reviewRecord.turns,
        review_id: reviewRecord.id,
        profile_id: reviewRecord.profile_id,
        profile_name: reviewRecord.profile_name,
        protocol: reviewRecord.protocol,
        model: reviewRecord.model,
        failover_events: reviewRecord.failover_events,
        session_id: reviewRecord.session_id,
        round: reviewRecord.round,
        max_rounds: reviewRecord.max_rounds,
        consensus_status: reviewRecord.consensus_status,
        open_questions: reviewRecord.open_questions,
        report_path: reviewRecord.report_path,
        verdict: reviewRecord.verdict,
        summary: reviewRecord.summary,
        blocking_count: reviewRecord.blocking_count,
        risk_count: reviewRecord.risk_count,
        suggestion_count: reviewRecord.suggestion_count,
        compact_text: reviewRecord.compact_text,
      };
      this.safePersist(entry.record);
    } catch (err) {
      if (
        entry.controller.signal.aborted ||
        isAbortError(err) ||
        entry.record.status === "cancelled"
      ) {
        if (entry.record.status !== "cancelled") {
          const finishedAt = new Date().toISOString();
          entry.record = {
            ...entry.record,
            status: "cancelled",
            cancelled_at_step: Math.max(1, entry.record.step),
            current_action: "已取消",
            finished_at: finishedAt,
            updated_at: finishedAt,
            elapsed_ms: Math.max(0, Date.now() - startMs),
          };
          this.safePersist(entry.record);
        }
        return;
      }

      const redactedError = redactSecrets(
        err instanceof Error ? err.message : String(err),
        secretsToRedact,
      );
      const rawError =
        redactedError.length > 600
          ? redactedError.slice(0, 597).trimEnd() + "…"
          : redactedError;
      const finishedAt = new Date().toISOString();
      entry.record = {
        ...entry.record,
        status: "failed",
        current_action: "审查失败",
        finished_at: finishedAt,
        updated_at: finishedAt,
        elapsed_ms: Math.max(0, Date.now() - startMs),
        error_title: formatErrorHeadline(rawError),
        error: rawError,
      };
      this.safePersist(entry.record);
    } finally {
      this.activeJobs.delete(entry.record.job_id);
    }
  }

  getProgress(jobId: string): JobProgressRecord | null {
    const active = this.activeJobs.get(jobId);
    if (active) {
      const startMs = Date.parse(active.record.started_at);
      return {
        ...active.record,
        elapsed_ms:
          active.record.status === "running"
            ? Math.max(0, Date.now() - startMs)
            : active.record.elapsed_ms,
      };
    }

    const filePath = this.jobFilePath(jobId);
    if (!fs.existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(
        fs.readFileSync(filePath, "utf8"),
      ) as JobProgressRecord;
      if (parsed.status === "running") {
        // Respect live jobs owned by another running MCP process sharing ${PLUGIN_DATA}
        if (
          parsed.owner_pid &&
          parsed.owner_pid !== process.pid &&
          isPidAlive(parsed.owner_pid)
        ) {
          const startMs = Date.parse(parsed.started_at);
          return {
            ...parsed,
            elapsed_ms: Number.isFinite(startMs)
              ? Math.max(0, Date.now() - startMs)
              : parsed.elapsed_ms,
          };
        }
        // Owner process is dead (or same PID without activeJobs entry) -> persist failed state
        const now = new Date().toISOString();
        const startMs = Date.parse(parsed.started_at);
        const failed: JobProgressRecord = {
          ...parsed,
          status: "failed",
          current_action: "后台任务中断",
          finished_at: now,
          updated_at: now,
          elapsed_ms: Number.isFinite(startMs)
            ? Math.max(0, Date.now() - startMs)
            : parsed.elapsed_ms,
          error_title: "后台任务中断",
          error: "MCP Server 在任务执行期间重启，任务已终止。",
        };
        this.safePersist(failed);
        return failed;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  cancelJob(
    jobId: string,
  ): { ok: boolean; job: JobProgressRecord | null; error?: string } {
    const active = this.activeJobs.get(jobId);
    if (active) {
      const now = new Date().toISOString();
      const startMs = Date.parse(active.record.started_at);
      const stepAtCancel = Math.max(1, active.record.step);
      active.record = {
        ...active.record,
        status: "cancelled",
        cancelled_at_step: stepAtCancel,
        current_action: "已取消",
        finished_at: now,
        updated_at: now,
        elapsed_ms: Math.max(0, Date.now() - startMs),
      };
      try {
        this.safePersist(active.record);
      } finally {
        active.controller.abort();
        this.activeJobs.delete(jobId);
      }
      return { ok: true, job: { ...active.record } };
    }

    const existing = this.getProgress(jobId);
    if (!existing) {
      return { ok: false, job: null, error: `Job not found: ${jobId}` };
    }
    return {
      ok: existing.status === "cancelled",
      job: existing,
      error:
        existing.status === "cancelled"
          ? undefined
          : `Job already ${existing.status}`,
    };
  }
}

function formatErrorHeadline(errMsg: string): string {
  const httpMatch = /HTTP\s+(\d{3})/i.exec(errMsg);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    if (code === 401 || code === 403) return `鉴权失败 · HTTP ${code}`;
    if (code === 429) return `请求限流 · HTTP 429`;
    if (code === 502 || code === 503 || code === 504)
      return `中转站响应异常 · HTTP ${code}`;
    return `接口返回错误 · HTTP ${code}`;
  }
  if (/截断|incomplete|max_tokens/i.test(errMsg)) return "模型输出被截断";
  if (/空响应|empty/i.test(errMsg)) return "模型返回空响应";
  if (/timed?\s*out/i.test(errMsg)) return "请求响应超时";
  if (
    /ECONNREFUSED|ENOTFOUND|ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|TLS|SSL|socket hang up|socket disconnected|mid-stream|premature/i.test(
      errMsg,
    )
  )
    return "网络连接失败";
  return "外部模型审查失败";
}
