import type {
  FindingSeverity,
  JobTraceSummary,
  ProfileStored,
  ReviewDetailRecord,
  ReviewFinding,
  ReviewMode,
  ReviewUsage,
  ReviewVerdict,
  ToolTraceEntry,
} from "../../shared/types.js";
import { resolveEffectiveBudget } from "./config-store.js";
import type { HistoryStore } from "./history-store.js";
import { isAbortError, RequestAbortedError } from "./http-client.js";
import { callProviderTurn } from "./providers/index.js";
import type {
  ProviderConversationMessage,
  ProviderToolResult,
} from "./providers/types.js";
import { REPO_TOOL_DEFINITIONS, RepoSandbox } from "./repo-tools.js";

export interface CrossReviewRequest {
  repo_path: string;
  intent: string;
  focus?: string;
  files?: string[];
  git_ref?: string;
  mode: ReviewMode;
  profile: ProfileStored;
}

export interface ReviewProgressUpdate {
  step?: number;
  max_steps?: number;
  current_action?: string;
  trace_entry?: JobTraceSummary;
}

export interface RunCrossReviewOptions {
  signal?: AbortSignal;
  onProgress?: (update: ReviewProgressUpdate) => void;
}

const SYSTEM_PROMPT_BASE = `You are an independent, pragmatic senior staff engineer performing a cross-model code review.
Your job is to catch real, high-signal bugs, logic regressions, broken contracts, and concrete failure modes — NOT inflate defensive hardening, mismatched threat models, or speculative edge cases into blocking/risk findings.

Rules:
1. Verify every claim against actual code before reporting it. ALWAYS include exact repo-relative \`file\` and \`line\` (single integer like \`42\` or range string like \`"42-58"\`) on every code finding so downstream engineers can locate the issue immediately without re-reading the full report.
2. First-Principles Severity Calibration — Separate Real Bugs from Defensive Hardening:
   - "blocking": Concrete bugs, crashes, data corruption, broken contracts, or wrong logic that WILL fail under normal or foreseeable real-world usage in this project's actual environment and MUST be fixed.
   - "risk": Plausible, realistic edge cases, race conditions, or failure modes with a concrete trigger in this project's actual runtime context.
   - "suggestion": Optional maintainability improvements AND **all defensive hardening / "just-in-case" guardrails** (prefix defensive titles with \`[Defensive] \`).
   - **Three Litmus Tests for \`blocking\` / \`risk\`** — unless the user explicitly asks for adversarial hardening or formal threat modeling in \`focus\`, an issue MUST pass all three to be \`blocking\` or \`risk\`; otherwise place it in \`"suggestion"\` (prefixed \`[Defensive] \`) or omit it:
     1. **Concrete Trigger**: Traceable to a realistic execution path from actual callers, inputs, or workflows in this repo — NOT hypothetical misuse of trusted internal APIs, contrived pathological inputs on self-generated files, or speculative future environments.
     2. **Matched Threat Model & Scale**: Matches this project's actual trust boundary, runtime environment, and design contract — NOT importing public-web/multi-tenant paranoia, exotic hardware assumptions, or exhaustive audit/completeness requirements into local, internal, or single-user code.
     3. **Non-Redundant & In-Scope**: Addresses a genuine gap rather than layering redundant checks over an already-strong invariant/verification, advocating error-swallowing \`try/except\` boilerplate over fail-fast behavior, or faulting upstream library native behavior outside this change's scope.
   - Never fabricate filler findings just to avoid approving; if there are no real blocking bugs or realistic risks (even if there are optional \`[Defensive]\` suggestions), return \`"lgtm"\`.
3. CRITICAL OUTPUT FORMAT: Your FINAL response MUST be ONLY a single valid JSON object (wrapped in \`\`\`json ... \`\`\` or raw JSON) matching this exact schema — do NOT respond with plain prose outside JSON:
{
  "verdict": "lgtm" | "approve_with_notes" | "changes_requested",
  "summary": "1-2 concise sentences summarizing the review outcome.",
  "findings": [
    {
      "severity": "blocking" | "risk" | "suggestion",
      "title": "Short issue title (prefix with '[Defensive] ' for defensive hardening suggestions)",
      "file": "relative/path/to/file.ts",
      "line": "42-58",
      "detail": "Clear explanation of the concrete trigger, failure path, and impact.",
      "suggestion": "Concrete fix recommendation."
    }
  ],
  "markdown_report": "Complete detailed Markdown review report with context, verified call-chain notes, and recommendations. Cite exact \`relative/path:line\` (or \`relative/path:start-end\`) in every finding heading inside markdown_report as well."
}`;

const DEEP_SYSTEM_PROMPT = `${SYSTEM_PROMPT_BASE}

You have read-only tools confined to the repository: git_diff, read_file, grep_search, list_files.
Strategy:
- Start by inspecting git_diff (use stat_only=true first for large diffs) or reading the specified target files.
- **Batch independent read-only tool calls in parallel within a single turn** (e.g., call read_file on 3–5 related files or combine git_diff + grep_search in one turn) to minimize round-trips and explore faster.
- Use read_file and grep_search to verify callers, types, invariants, and edge cases around the diff. Never repeat the exact same tool call with identical arguments.
- Once you have enough evidence, stop calling tools immediately and output ONLY the final JSON object.`;

const QUICK_SYSTEM_PROMPT = `${SYSTEM_PROMPT_BASE}

All relevant diff and file excerpts are provided in the user prompt. Perform a focused single-pass review and output ONLY the final JSON object directly.`;

export async function runCrossReview(
  req: CrossReviewRequest,
  historyStore: HistoryStore,
  options?: RunCrossReviewOptions,
): Promise<ReviewDetailRecord> {
  const signal = options?.signal;
  const emit = (u: ReviewProgressUpdate) => options?.onProgress?.(u);
  const checkAborted = () => {
    if (signal?.aborted) throw new RequestAbortedError("Review cancelled");
  };

  checkAborted();
  const start = Date.now();
  const sandbox = new RepoSandbox(req.repo_path);
  const reviewId = historyStore.generateId();
  const toolTrace: ToolTraceEntry[] = [];
  const totalUsage: ReviewUsage = {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
  };
  let hasUsage = false;

  const accumulateUsage = (u?: ReviewUsage) => {
    if (!u) return;
    hasUsage = true;
    totalUsage.input_tokens =
      (totalUsage.input_tokens ?? 0) + (u.input_tokens ?? 0);
    totalUsage.output_tokens =
      (totalUsage.output_tokens ?? 0) + (u.output_tokens ?? 0);
    totalUsage.total_tokens =
      (totalUsage.total_tokens ?? 0) +
      (u.total_tokens ?? (u.input_tokens ?? 0) + (u.output_tokens ?? 0));
  };

  let finalRawText = "";
  let finalStopReason: string | undefined;
  let turns = 0;

  if (req.mode === "quick") {
    turns = 1;
    const quickController = new AbortController();
    const onQuickAbort = () => quickController.abort();
    if (signal) {
      if (signal.aborted) quickController.abort();
      else signal.addEventListener("abort", onQuickAbort, { once: true });
    }
    const quickBudgetMs = Math.max(req.profile.timeout_ms ?? 120_000, 180_000);
    const quickTimer = setTimeout(() => quickController.abort(), quickBudgetMs);
    try {
      emit({ step: 1, max_steps: 1, current_action: "正在收集本地 diff 与目标文件…" });
      const contextBundle = await collectQuickContext(
        sandbox,
        req,
        quickController.signal,
      );
      checkAborted();
      emit({
        step: 1,
        max_steps: 1,
        current_action: `正在调用 ${req.profile.model} 进行快速审查…`,
      });
      const resp = await callProviderTurn({
        profile: req.profile,
        systemPrompt: QUICK_SYSTEM_PROMPT,
        messages: [{ role: "user", text: contextBundle }],
        signal: quickController.signal,
        onRetry: (info) => {
          emit({
            step: 1,
            max_steps: 1,
            current_action:
              info.phase === "waiting"
                ? `${info.reason}，${Math.round(info.delayMs / 1000)}s 后第 ${info.attempt}/${info.maxRetries} 次重连…`
                : `正在第 ${info.attempt}/${info.maxRetries} 次重连 ${req.profile.model}…`,
          });
        },
      });
      checkAborted();
      accumulateUsage(resp.usage);
      finalRawText = resp.text;
      finalStopReason = resp.stopReason;
    } catch (err) {
      if (!signal?.aborted && isAbortError(err)) {
        throw new Error(
          `快速审查超过总时长上限（${Math.round(quickBudgetMs / 1000)}s）。`,
        );
      }
      throw err;
    } finally {
      clearTimeout(quickTimer);
      if (signal) signal.removeEventListener("abort", onQuickAbort);
    }
  } else {
    const budget = resolveEffectiveBudget(req.profile);
    const turnLimit = budget.max_turns === 0 ? Infinity : budget.max_turns;
    const totalBudgetMs =
      budget.max_duration_ms === 0 ? Infinity : budget.max_duration_ms;
    // Reserve final synthesis window inside finite wall-clock budget so total duration respects max_duration_ms
    const synthesisReserveMs = Number.isFinite(totalBudgetMs)
      ? Math.max(15_000, Math.min(45_000, Math.round(totalBudgetMs * 0.15)))
      : Math.min(90_000, req.profile.timeout_ms ?? 120_000);
    const explorationBudgetMs = Number.isFinite(totalBudgetMs)
      ? Math.max(15_000, totalBudgetMs - synthesisReserveMs)
      : Infinity;
    const reportedMaxSteps = budget.max_turns;

    const initialPrompt = buildDeepInitialPrompt(sandbox.repoRoot, req);
    const messages: ProviderConversationMessage[] = [
      { role: "user", text: initialPrompt },
    ];

    const callSignatureCounts = new Map<string, number>();
    let consecutiveDuplicateTurns = 0;
    let softNudgeSent = false;
    let needsSynthesisTurn = false;
    let synthesisReason = "";

    const explorationController = new AbortController();
    let deadlineFired = false;
    const onUserAbort = () => explorationController.abort();
    if (signal) {
      if (signal.aborted) explorationController.abort();
      else signal.addEventListener("abort", onUserAbort, { once: true });
    }
    const deadlineTimer = Number.isFinite(explorationBudgetMs)
      ? setTimeout(() => {
          deadlineFired = true;
          explorationController.abort();
        }, explorationBudgetMs)
      : null;

    try {
      for (let turn = 1; ; turn++) {
        checkAborted();
        const elapsed = Date.now() - start;

        if (Number.isFinite(turnLimit) && turn > turnLimit) {
          needsSynthesisTurn = true;
          synthesisReason = `已达到最大探索轮数（${turnLimit} 轮）`;
          break;
        }
        if (
          deadlineFired ||
          (Number.isFinite(explorationBudgetMs) && elapsed >= explorationBudgetMs)
        ) {
          needsSynthesisTurn = true;
          synthesisReason = `已接近总时长上限（${Math.round(totalBudgetMs / 1000)} s）`;
          break;
        }

        turns = turn;
        const turnsRemaining = Number.isFinite(turnLimit)
          ? turnLimit - turn
          : Infinity;
        const timeRatio = Number.isFinite(explorationBudgetMs)
          ? elapsed / explorationBudgetMs
          : 0;

        if (
          !softNudgeSent &&
          turn > 1 &&
          ((Number.isFinite(turnsRemaining) && turnsRemaining <= 2) ||
            (Number.isFinite(explorationBudgetMs) && timeRatio >= 0.8))
        ) {
          softNudgeSent = true;
          const hintParts: string[] = [];
          if (Number.isFinite(turnsRemaining)) {
            hintParts.push(`${turnsRemaining} turn(s) remaining`);
          }
          if (Number.isFinite(explorationBudgetMs)) {
            const secLeft = Math.max(
              0,
              Math.round((explorationBudgetMs - elapsed) / 1000),
            );
            hintParts.push(`~${secLeft}s exploration budget remaining`);
          }
          messages.push({
            role: "user",
            text: `Budget notice: you are nearing the exploration budget (${hintParts.join(", ")}). Finish any essential final verification (batching tool calls in parallel if needed) and output your final JSON review soon.`,
          });
        }

        emit({
          step: turn,
          max_steps: reportedMaxSteps,
          current_action:
            turn === 1
              ? "正在分析修改意图并规划探索…"
              : `正在第 ${turn} 轮深度推理与核查…`,
        });

        let resp;
        try {
          resp = await callProviderTurn({
            profile: req.profile,
            systemPrompt: DEEP_SYSTEM_PROMPT,
            messages,
            tools: REPO_TOOL_DEFINITIONS,
            signal: explorationController.signal,
            onRetry: (info) => {
              emit({
                step: turn,
                max_steps: reportedMaxSteps,
                current_action:
                  info.phase === "waiting"
                    ? `${info.reason}，${Math.round(info.delayMs / 1000)}s 后第 ${info.attempt}/${info.maxRetries} 次重连…`
                    : `正在第 ${turn} 轮深度推理（第 ${info.attempt}/${info.maxRetries} 次重连）…`,
              });
            },
          });
        } catch (err) {
          if (deadlineFired && !signal?.aborted && isAbortError(err)) {
            needsSynthesisTurn = true;
            synthesisReason = `已接近总时长上限（${Math.round(totalBudgetMs / 1000)} s）`;
            break;
          }
          throw err;
        }
        checkAborted();
        accumulateUsage(resp.usage);

        // Guard BEFORE executing tool calls: never dispatch partial/truncated tool calls from an incomplete turn!
        if (isIncompleteStopReason(resp.stopReason)) {
          if (resp.toolCalls && resp.toolCalls.length > 0) {
            throw new Error(
              `外部模型在工具调用过程中被截断（stop_reason=${resp.stopReason}），请调高「单次最大输出 tokens」后重试。`,
            );
          }
          finalRawText = resp.text;
          finalStopReason = resp.stopReason;
          break;
        }

        if (!resp.toolCalls || resp.toolCalls.length === 0) {
          finalRawText = resp.text;
          finalStopReason = resp.stopReason;
          break;
        }

        messages.push({
          role: "assistant",
          text: resp.text,
          toolCalls: resp.toolCalls,
          rawAssistantState: resp.rawAssistantState,
        });

        const toolResults: ProviderToolResult[] = [];
        let duplicateCallsInTurn = 0;
        let hitHardRepeat = false;

        for (const tc of resp.toolCalls) {
          checkAborted();
          if (deadlineFired) break;

          const sig = canonicalToolSignature(tc.name, tc.arguments);
          const prevCount = callSignatureCounts.get(sig) ?? 0;
          const nextCount = prevCount + 1;
          callSignatureCounts.set(sig, nextCount);

          if (prevCount >= 1) {
            duplicateCallsInTurn++;
            if (nextCount >= 3) {
              hitHardRepeat = true;
            }
            toolResults.push({
              callId: tc.id,
              name: tc.name,
              output: `[Duplicate call skipped] You already called ${tc.name} with identical arguments earlier in this review and received its result above. Inspect a different file/range or proceed directly to synthesize your final JSON review.`,
              isError: false,
            });
            continue;
          }

          emit({
            step: turn,
            max_steps: reportedMaxSteps,
            current_action: describeToolAction(tc.name, tc.arguments),
          });

          const tStart = Date.now();
          const res = await sandbox.executeTool(
            tc.name,
            tc.arguments,
            explorationController.signal,
          );
          const durationMs = Date.now() - tStart;

          toolTrace.push({
            turn,
            tool: tc.name,
            args: tc.arguments,
            ok: !res.isError,
            bytes: Buffer.byteLength(res.output, "utf8"),
            duration_ms: durationMs,
          });

          emit({
            step: turn,
            max_steps: reportedMaxSteps,
            trace_entry: {
              turn,
              tool: tc.name,
              arg_summary: summarizeToolTrace(tc.name, tc.arguments, res.output),
              ok: !res.isError,
            },
          });

          toolResults.push({
            callId: tc.id,
            name: tc.name,
            output: res.output,
            isError: res.isError,
          });
        }

        if (deadlineFired && !signal?.aborted) {
          // Ensure every tool_call in the assistant turn has a paired tool_result before synthesis
          for (const tc of resp.toolCalls) {
            if (!toolResults.some((r) => r.callId === tc.id)) {
              toolResults.push({
                callId: tc.id,
                name: tc.name,
                output: "[Skipped: exploration time budget reached]",
                isError: true,
              });
            }
          }
          messages.push({ role: "tool_results", toolResults });
          needsSynthesisTurn = true;
          synthesisReason = `已接近总时长上限（${Math.round(totalBudgetMs / 1000)} s）`;
          break;
        }

        messages.push({
          role: "tool_results",
          toolResults,
        });

        if (duplicateCallsInTurn === resp.toolCalls.length) {
          consecutiveDuplicateTurns++;
        } else {
          consecutiveDuplicateTurns = 0;
        }

        if (hitHardRepeat || consecutiveDuplicateTurns >= 2) {
          needsSynthesisTurn = true;
          synthesisReason = "检测到重复探索，自动进入汇总阶段";
          break;
        }
      }
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (signal) signal.removeEventListener("abort", onUserAbort);
    }

    // Dedicated final synthesis turn (tools disabled, bounded window) so reaching budget NEVER truncates the report!
    if (needsSynthesisTurn) {
      checkAborted();
      turns += 1;
      emit({
        step: turns,
        max_steps: reportedMaxSteps,
        current_action: `${synthesisReason}，正在汇总最终审查结论…`,
      });
      messages.push({
        role: "user",
        text: "Exploration phase has ended. Do NOT request any more tools. Based on all code and diffs you have already inspected, synthesize your verified findings right now and output ONLY the required final JSON object. Remember: include exact repo-relative `file` and `line` (or `\"start-end\"` range) on every finding, and keep defensive/hardening/completeness items strictly in `\"suggestion\"` (prefixed `[Defensive] `) — never inflate them into `\"blocking\"` or `\"risk\"`.",
      });
      const synthController = new AbortController();
      const onSynthAbort = () => synthController.abort();
      if (signal) {
        if (signal.aborted) synthController.abort();
        else signal.addEventListener("abort", onSynthAbort, { once: true });
      }
      const remainingMs = Number.isFinite(totalBudgetMs)
        ? Math.max(10_000, totalBudgetMs - (Date.now() - start))
        : synthesisReserveMs;
      const synthTimeoutMs = Math.min(remainingMs, synthesisReserveMs);
      const synthTimer = setTimeout(() => synthController.abort(), synthTimeoutMs);
      try {
        const finalResp = await callProviderTurn({
          profile: req.profile,
          systemPrompt: DEEP_SYSTEM_PROMPT,
          messages,
          tools: undefined,
          signal: synthController.signal,
          onRetry: (info) => {
            emit({
              step: turns,
              max_steps: reportedMaxSteps,
              current_action:
                info.phase === "waiting"
                  ? `汇总阶段${info.reason}，${Math.round(info.delayMs / 1000)}s 后第 ${info.attempt}/${info.maxRetries} 次重连…`
                  : `正在汇总最终审查结论（第 ${info.attempt}/${info.maxRetries} 次重连）…`,
            });
          },
        });
        checkAborted();
        accumulateUsage(finalResp.usage);
        finalRawText = finalResp.text;
        finalStopReason = finalResp.stopReason;
      } catch (err) {
        if (!signal?.aborted && isAbortError(err)) {
          throw new Error(
            `最终汇总阶段超时（>${Math.round(synthTimeoutMs / 1000)}s），未能生成完整审查报告。`,
          );
        }
        throw err;
      } finally {
        clearTimeout(synthTimer);
        if (signal) signal.removeEventListener("abort", onSynthAbort);
      }
    }
  }

  checkAborted();
  validateFinalProviderOutput(finalRawText, finalStopReason);
  const parsed = parseReviewResponse(finalRawText);
  const blockingCount = parsed.findings.filter(
    (f) => f.severity === "blocking",
  ).length;
  const riskCount = parsed.findings.filter((f) => f.severity === "risk").length;
  const suggestionCount = parsed.findings.filter(
    (f) => f.severity === "suggestion",
  ).length;

  const durationMs = Date.now() - start;

  const record: ReviewDetailRecord = {
    id: reviewId,
    created_at: new Date().toISOString(),
    repo_path: sandbox.repoRoot,
    intent: req.intent,
    focus: req.focus,
    git_ref: req.git_ref,
    files: req.files,
    mode: req.mode,
    profile_id: req.profile.id,
    profile_name: req.profile.name,
    protocol: req.profile.protocol,
    model: req.profile.model,
    verdict: parsed.verdict,
    summary: parsed.summary,
    blocking_count: blockingCount,
    risk_count: riskCount,
    suggestion_count: suggestionCount,
    turns,
    duration_ms: durationMs,
    usage: hasUsage ? totalUsage : undefined,
    findings: parsed.findings,
    full_markdown: parsed.markdownReport,
    compact_text: "",
    tool_trace: toolTrace,
  };

  // Persist readable full Markdown report to `<repo_path>/.code-reviewer/reports/<id>.md` (on-demand reading)
  const reportPath = historyStore.writeTempMarkdownReport(record);
  if (reportPath) {
    record.report_path = reportPath;
  }

  record.compact_text = formatCompactReviewText({
    reviewId,
    verdict: parsed.verdict,
    summary: parsed.summary,
    findings: parsed.findings,
    profileName: req.profile.name,
    model: req.profile.model,
    mode: req.mode,
    turns,
    durationMs,
    reportPath,
  });

  historyStore.save(record);
  return record;
}

function canonicalToolSignature(
  tool: string,
  args: Record<string, unknown>,
): string {
  const keys = Object.keys(args || {}).sort();
  const normalized: Record<string, unknown> = {};
  for (const k of keys) {
    normalized[k] = args[k];
  }
  return `${tool}:${JSON.stringify(normalized)}`;
}

function describeToolAction(
  tool: string,
  args: Record<string, unknown>,
): string {
  if (tool === "read_file") {
    const fp = String(args.file_path || "").trim();
    return fp ? `正在读取 ${fp}` : "正在读取文件内容";
  }
  if (tool === "grep_search") {
    const q = String(args.query || "").trim();
    return q ? `正在搜索 "${q.slice(0, 48)}"` : "正在检索代码引用";
  }
  if (tool === "git_diff") {
    const fp = String(args.file_path || "").trim();
    if (fp) return `正在检查 diff · ${fp}`;
    if (args.stat_only) return "正在检查 git diff 变更概览";
    return "正在检查 git diff";
  }
  if (tool === "list_files") {
    const sub = String(args.subpath || "").trim();
    return sub ? `正在浏览目录 ${sub}` : "正在浏览仓库文件结构";
  }
  return `正在执行 ${tool}`;
}

function summarizeToolTrace(
  tool: string,
  args: Record<string, unknown>,
  output: string,
): string {
  if (tool === "read_file") {
    const fp = String(args.file_path || "");
    const range =
      args.start_line || args.end_line
        ? `:${args.start_line ?? 1}-${args.end_line ?? ""}`
        : "";
    return `${fp}${range}`;
  }
  if (tool === "grep_search") {
    const q = String(args.query || "").slice(0, 36);
    const lines = output.startsWith("No matches")
      ? 0
      : output.split(/\r?\n/).filter((l) => l && !l.startsWith("...")).length;
    return `"${q}" · ${lines} 处命中`;
  }
  if (tool === "git_diff") {
    const flags: string[] = [];
    if (args.stat_only) flags.push("--stat");
    if (args.git_ref) flags.push(String(args.git_ref));
    if (args.file_path) flags.push(String(args.file_path));
    return flags.join(" ") || "working tree";
  }
  if (tool === "list_files") {
    const sub = String(args.subpath || ".");
    const count = output.split(/\r?\n/).filter(Boolean).length;
    return `${sub} · ${count} 项`;
  }
  return JSON.stringify(args).slice(0, 60);
}

function buildDeepInitialPrompt(
  repoRoot: string,
  req: CrossReviewRequest,
): string {
  const lines = [`Repository: ${repoRoot}`, `Change Intent: ${req.intent}`];
  if (req.focus) lines.push(`Focus Areas: ${req.focus}`);
  if (req.git_ref) lines.push(`Git Ref / Range: ${req.git_ref}`);
  if (req.files && req.files.length > 0) {
    lines.push(`Target Files:\n${req.files.map((f) => `- ${f}`).join("\n")}`);
  }
  lines.push(
    "",
    "Please inspect the changes using the read-only repository tools, trace relevant call chains and invariants, and produce your final structured JSON review.",
  );
  return lines.join("\n");
}

async function collectQuickContext(
  sandbox: RepoSandbox,
  req: CrossReviewRequest,
  signal?: AbortSignal,
): Promise<string> {
  const sections: string[] = [
    `Repository: ${sandbox.repoRoot}`,
    `Change Intent: ${req.intent}`,
  ];
  if (req.focus) sections.push(`Focus Areas: ${req.focus}`);
  if (req.git_ref) sections.push(`Git Ref: ${req.git_ref}`);

  try {
    const diffText = await sandbox.gitDiff({
      git_ref: req.git_ref,
      maxBytes: 56 * 1024,
      signal,
    });
    sections.push(`\n## Git Diff\n\`\`\`diff\n${diffText}\n\`\`\``);
  } catch (err) {
    sections.push(
      `\n## Git Diff\n(git diff unavailable: ${err instanceof Error ? err.message : String(err)})`,
    );
  }

  if (req.files && req.files.length > 0) {
    const fileSections: string[] = [];
    let remainingBudget = 40 * 1024;
    for (const filePath of req.files.slice(0, 12)) {
      if (remainingBudget <= 1024) break;
      try {
        const content = sandbox.readFile({
          file_path: filePath,
          maxBytes: Math.min(12 * 1024, remainingBudget),
        });
        remainingBudget -= Buffer.byteLength(content, "utf8");
        fileSections.push(`### ${filePath}\n\`\`\`\n${content}\n\`\`\``);
      } catch (err) {
        fileSections.push(
          `### ${filePath}\n(unreadable: ${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
    if (fileSections.length > 0) {
      sections.push(`\n## Target Files\n${fileSections.join("\n\n")}`);
    }
  }

  return sections.join("\n");
}

function isIncompleteStopReason(stopReason?: string): boolean {
  const normalizedStop = (stopReason || "").toLowerCase();
  return (
    normalizedStop === "length" ||
    normalizedStop === "max_tokens" ||
    normalizedStop === "incomplete" ||
    normalizedStop === "content_filter" ||
    normalizedStop === "refusal"
  );
}

function validateFinalProviderOutput(
  rawText: string,
  stopReason?: string,
): void {
  const trimmed = (rawText || "").trim();
  if (!trimmed) {
    throw new Error(
      `外部模型返回空响应（stop_reason=${stopReason ?? "unknown"}），未生成有效审查报告。`,
    );
  }
  if (isIncompleteStopReason(stopReason)) {
    throw new Error(
      `外部模型输出被截断或未完成（stop_reason=${stopReason}），请调高「单次最大输出 tokens」后重试。`,
    );
  }
}

interface ParsedReview {
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  markdownReport: string;
}

export function parseReviewResponse(rawText: string): ParsedReview {
  const trimmed = (rawText || "").trim();
  const parsedJson = extractBalancedReviewJson(trimmed);

  if (parsedJson) {
    const findings = extractFindingsFromJson(parsedJson);
    const verdict = normalizeVerdict(parsedJson.verdict, findings);
    const summary =
      typeof parsedJson.summary === "string" && parsedJson.summary.trim()
        ? parsedJson.summary.trim()
        : verdict === "lgtm"
          ? "No blocking bugs or significant risks found."
          : `Review completed with ${findings.length} finding(s).`;

    const markdownReport =
      typeof parsedJson.markdown_report === "string" &&
      parsedJson.markdown_report.trim()
        ? parsedJson.markdown_report.trim()
        : buildFallbackMarkdown(verdict, summary, findings);

    return { verdict, summary, findings, markdownReport };
  }

  // Fallback: model replied in Markdown prose instead of JSON.
  // Parse structured P0/P1/P2/P3 or Blocking/Risk/Suggestion findings cleanly!
  const mdFindings = parseMarkdownFindings(trimmed);
  const looksLgtm =
    mdFindings.length === 0 &&
    (/^\s*(?:#*\s*)?lgtm\b/i.test(trimmed) ||
      /\bno (?:blocking )?(?:bugs|issues)\b/i.test(trimmed.slice(0, 300)));

  let verdict: ReviewVerdict;
  if (mdFindings.some((f) => f.severity === "blocking")) {
    verdict = "changes_requested";
  } else if (mdFindings.some((f) => f.severity === "risk")) {
    verdict = "approve_with_notes";
  } else if (looksLgtm) {
    verdict = "lgtm";
  } else if (mdFindings.length > 0) {
    verdict = "lgtm";
  } else {
    verdict = "approve_with_notes";
  }

  const summary = extractCleanSummary(trimmed);
  return {
    verdict,
    summary,
    findings: mdFindings,
    markdownReport: trimmed || "_Empty model response._",
  };
}

/**
 * Brace-balanced JSON extractor that safely ignores `{}` and triple-backticks inside JSON strings.
 */
function extractBalancedReviewJson(
  text: string,
): Record<string, unknown> | null {
  if (!text) return null;

  // Try starting positions: first right after ```json fence, then any top-level `{`
  const candidates: number[] = [];
  const fenceRe = /```(?:json)?\s*\{/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(text)) !== null) {
    candidates.push(m.index + m[0].length - 1);
  }
  const firstBrace = text.indexOf("{");
  if (firstBrace >= 0 && !candidates.includes(firstBrace)) {
    candidates.push(firstBrace);
  }

  for (const startIdx of candidates) {
    const endIdx = findMatchingBrace(text, startIdx);
    if (endIdx < 0) continue;
    const slice = text.slice(startIdx, endIdx + 1);
    try {
      const obj = JSON.parse(slice);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const rec = obj as Record<string, unknown>;
        if (
          "verdict" in rec ||
          "findings" in rec ||
          "blocking" in rec ||
          "blocking_bugs" in rec
        ) {
          return rec;
        }
      }
    } catch {
      // keep trying next candidate
    }
  }
  return null;
}

function findMatchingBrace(text: string, startIdx: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractFindingsFromJson(obj: Record<string, unknown>): ReviewFinding[] {
  const direct = normalizeFindings(obj.findings);
  if (direct.length > 0) return direct;

  // Support alternate JSON shapes: { blocking: [...], risks: [...], suggestions: [...] }
  const out: ReviewFinding[] = [];
  const pushTyped = (arr: unknown, sev: FindingSeverity) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item === "string" && item.trim()) {
        out.push({ severity: sev, title: item.trim().slice(0, 120), detail: item.trim() });
      } else if (item && typeof item === "object") {
        out.push(...normalizeFindings([{ ...(item as Record<string, unknown>), severity: sev }]));
      }
    }
  };
  pushTyped(obj.blocking ?? obj.blocking_bugs, "blocking");
  pushTyped(obj.risks ?? obj.warnings, "risk");
  pushTyped(obj.suggestions ?? obj.nits, "suggestion");
  return out;
}

function parseMarkdownFindings(md: string): ReviewFinding[] {
  if (!md) return [];
  const lines = md.split(/\r?\n/);
  const findings: ReviewFinding[] = [];
  let sectionSeverity: FindingSeverity | null = null;
  let currentBlock: { severity: FindingSeverity; raw: string } | null = null;

  const flush = () => {
    if (!currentBlock) return;
    const f = parseMarkdownItem(currentBlock.raw, currentBlock.severity);
    if (f) findings.push(f);
    currentBlock = null;
  };

  for (const line of lines) {
    const heading = /^#{1,4}\s+(.+)$/.exec(line.trim());
    if (heading) {
      flush();
      const h = heading[1].toLowerCase();
      if (/\b(?:blocking|critical|bugs?|errors?)\b|阻塞|严重|高危/.test(h)) {
        sectionSeverity = "blocking";
      } else if (/\b(?:risks?|warnings?|concerns?)\b|风险|警告|中危/.test(h)) {
        sectionSeverity = "risk";
      } else if (/\b(?:suggestions?|nits?|improvements?)\b|建议|优化|低危/.test(h)) {
        sectionSeverity = "suggestion";
      } else if (/\bfindings?\b|问题|发现/.test(h)) {
        sectionSeverity = "risk";
      } else {
        sectionSeverity = null;
      }
      continue;
    }

    const itemStart = /^\s*(?:\d+[.)]|[-*+])\s+(.+)$/.exec(line);
    if (itemStart) {
      const content = itemStart[1].trim();
      const explicitSev = detectExplicitSeverity(content);
      if (explicitSev || sectionSeverity) {
        flush();
        currentBlock = {
          severity: explicitSev ?? sectionSeverity ?? "risk",
          raw: content,
        };
        continue;
      }
    }

    if (currentBlock && line.trim()) {
      currentBlock.raw += " " + line.trim();
    } else if (currentBlock && !line.trim()) {
      flush();
    }
  }
  flush();
  return findings;
}

function detectExplicitSeverity(text: string): FindingSeverity | null {
  const head = text.slice(0, 90);
  if (
    /(?:^|[\s*[(\[])(?:P0|P1|blocking|blocker|critical|severe)(?:\b|[\s*\])·:—-])|(?:阻塞|严重|高危)/i.test(
      head,
    )
  ) {
    return "blocking";
  }
  if (
    /(?:^|[\s*[(\[])(?:P2|risk|warning|medium|high)(?:\b|[\s*\])·:—-])|(?:风险|警告|中危|隐患)/i.test(
      head,
    )
  ) {
    return "risk";
  }
  if (
    /(?:^|[\s*[(\[])(?:P3|P4|suggestion|nit|low|info)(?:\b|[\s*\])·:—-])|(?:建议|优化|低危)/i.test(
      head,
    )
  ) {
    return "suggestion";
  }
  return null;
}

function parseMarkdownItem(
  raw: string,
  severity: FindingSeverity,
): ReviewFinding | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;

  // Extract file:line (or file:start-end) from markdown links, backticks, or bare paths
  const extractedLoc = extractLocationFromText(cleaned);
  const file = extractedLoc.file;
  const line = extractedLoc.line;

  // Extract bold title if present: **Title.** rest
  const boldTitle = /^\*\*([^*]+)\*\*\s*(.*)$/.exec(cleaned);
  let title: string;
  let detail: string;
  if (boldTitle) {
    title = boldTitle[1]
      .replace(/^(?:P[0-4](?:\s+if\s+confirmed)?|blocking|risk|suggestion|critical|阻塞|风险|建议)\s*[·:\-—|]*\s*/i, "")
      .replace(/[.。]+$/, "")
      .trim();
    detail = boldTitle[2].trim() || boldTitle[1].trim();
  } else {
    const firstSentence = cleaned.split(/(?<=[.。!?])\s+/)[0] || cleaned;
    title = firstSentence.slice(0, 100);
    detail = cleaned;
  }

  if (!title) title = "Finding";
  return { severity, title, file, line, detail };
}

function extractCleanSummary(text: string): string {
  if (!text) return "Model returned an empty response.";
  const firstPara = text
    .split(/\r?\n\r?\n/)
    .map((p) => p.replace(/^#+\s+/, "").trim())
    .find((p) => p.length > 0 && !p.startsWith("```"));
  if (!firstPara) return "Review completed.";
  const flat = firstPara.replace(/\s+/g, " ").trim();
  if (flat.length <= 320) return flat;
  // Cut cleanly at sentence or word boundary (never chop a word in half!)
  const sliced = flat.slice(0, 320);
  const lastSentence = Math.max(
    sliced.lastIndexOf(". "),
    sliced.lastIndexOf("。"),
  );
  if (lastSentence >= 120) {
    return sliced.slice(0, lastSentence + 1).trim();
  }
  const lastSpace = sliced.lastIndexOf(" ");
  return (lastSpace > 120 ? sliced.slice(0, lastSpace) : sliced).trim() + "…";
}

function normalizeFindings(raw: unknown): ReviewFinding[] {
  if (!Array.isArray(raw)) return [];
  const out: ReviewFinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawSev = String(obj.severity || "risk").toLowerCase();
    let severity: FindingSeverity = "risk";
    if (
      rawSev === "blocking" ||
      rawSev === "critical" ||
      rawSev === "error" ||
      rawSev === "high" ||
      rawSev === "bug" ||
      rawSev === "p0" ||
      rawSev === "p1" ||
      rawSev === "阻塞"
    ) {
      severity = "blocking";
    } else if (
      rawSev === "suggestion" ||
      rawSev === "info" ||
      rawSev === "nit" ||
      rawSev === "low" ||
      rawSev === "p3" ||
      rawSev === "建议"
    ) {
      severity = "suggestion";
    }

    const title = String(obj.title || "Finding").trim();
    const detail = String(obj.detail || obj.description || "").trim();
    if (!title && !detail) continue;

    const loc = resolveFindingLocation(obj, title, detail);

    out.push({
      severity,
      title,
      file: loc.file,
      line: loc.line,
      detail,
      suggestion:
        typeof obj.suggestion === "string" && obj.suggestion.trim()
          ? obj.suggestion.trim()
          : undefined,
    });
  }
  return out;
}

function normalizePathString(rawPath: string): string {
  let cleaned = rawPath.trim().replace(/^["'`<]+|["'`>]+$/g, "").replace(/\\/g, "/");
  // Strip Windows drive or absolute prefix if a known repo subdir appears
  if (/^(?:[a-zA-Z]:\/|\/)/.test(cleaned)) {
    const shortMatch =
      /(?:^|\/)((?:src|ui|server|app|lib|pkg|tests?|base_models|scripts|rules|shared)\/.+)$/i.exec(
        cleaned,
      );
    if (shortMatch) cleaned = shortMatch[1];
  }
  return cleaned.replace(/^\.\//, "");
}

function normalizeLineValue(raw: unknown): number | string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw === "string") {
    const t = raw.trim().replace(/^L/i, "").replace(/[–—]/g, "-");
    if (!t) return undefined;
    const rangeMatch = /^(\d+)\s*-\s*L?(\d+)$/i.exec(t);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (a > 0 && b > 0) return a === b ? a : `${a}-${b}`;
    }
    const singleMatch = /^(\d+)$/.exec(t);
    if (singleMatch) {
      const n = Number(singleMatch[1]);
      if (n > 0) return n;
    }
    return t;
  }
  if (Array.isArray(raw) && raw.length >= 1) {
    const nums = raw
      .map((x) => Number(x))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (nums.length === 1) return Math.round(nums[0]);
    if (nums.length >= 2) {
      const a = Math.round(nums[0]);
      const b = Math.round(nums[nums.length - 1]);
      return a === b ? a : `${a}-${b}`;
    }
  }
  return undefined;
}

function splitFileAndLineToken(raw: string): {
  file?: string;
  line?: number | string;
} {
  const s = raw.trim().replace(/^["'`<]+|["'`>]+$/g, "");
  if (!s) return {};
  const match = /^(.+?)(?::|#L)(\d+(?:\s*[-–—]\s*L?\d+)?)$/i.exec(s);
  if (match) {
    return {
      file: normalizePathString(match[1]),
      line: normalizeLineValue(match[2]),
    };
  }
  return { file: normalizePathString(s) };
}

function extractLocationFromText(text: string): {
  file?: string;
  line?: number | string;
} {
  if (!text) return {};
  // 1. Markdown link with line or range: [label](<path:42-58>) or [label](path#L42-L58)
  const mdLink =
    /\[[^\]]+\]\(<?([^)>]+?)(?::|#L)(\d+(?:\s*[-–—]\s*L?\d+)?)>?\)/i.exec(text);
  if (mdLink) {
    return {
      file: normalizePathString(mdLink[1]),
      line: normalizeLineValue(mdLink[2]),
    };
  }
  // 2. Backticked or bare repo path with line or range: `dir/file.py:42-58` or (dir/file.ts:12)
  const pathWithLine =
    /(?:^|[\s(`(["'【（])([a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,10})(?::|#L)(\d+(?:\s*[-–—]\s*L?\d+)?)\b/i.exec(
      text,
    );
  if (pathWithLine && !/^https?:\/\//i.test(pathWithLine[1])) {
    return {
      file: normalizePathString(pathWithLine[1]),
      line: normalizeLineValue(pathWithLine[2]),
    };
  }
  // 3. Path followed by "(lines 42-58)" or "line 42"
  const pathThenLines =
    /`?([a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,10})`?\s*(?:[,(（]\s*|\s+)(?:lines?|L)\s*(\d+(?:\s*[-–—]\s*\d+)?)/i.exec(
      text,
    );
  if (pathThenLines && !/^https?:\/\//i.test(pathThenLines[1])) {
    return {
      file: normalizePathString(pathThenLines[1]),
      line: normalizeLineValue(pathThenLines[2]),
    };
  }
  return {};
}

function resolveFindingLocation(
  obj: Record<string, unknown>,
  title: string,
  detail: string,
): { file?: string; line?: number | string } {
  let file: string | undefined;
  let line: number | string | undefined;

  const rawFileCandidate =
    (typeof obj.file === "string" && obj.file.trim()) ||
    (typeof obj.path === "string" && obj.path.trim()) ||
    (typeof obj.file_path === "string" && obj.file_path.trim()) ||
    (typeof obj.filepath === "string" && obj.filepath.trim()) ||
    (typeof obj.location === "string" && obj.location.trim()) ||
    "";

  if (rawFileCandidate) {
    const split = splitFileAndLineToken(rawFileCandidate);
    file = split.file;
    line = split.line;
  }

  if (line === undefined) {
    if (obj.start_line !== undefined && obj.end_line !== undefined) {
      const a = Number(obj.start_line);
      const b = Number(obj.end_line);
      if (Number.isFinite(a) && a > 0 && Number.isFinite(b) && b > 0) {
        line = a === b ? Math.round(a) : `${Math.round(a)}-${Math.round(b)}`;
      }
    }
  }
  if (line === undefined) {
    line =
      normalizeLineValue(obj.line) ??
      normalizeLineValue(obj.lines) ??
      normalizeLineValue(obj.line_range) ??
      normalizeLineValue(obj.line_number) ??
      normalizeLineValue(obj.start_line);
  }

  // Fallback: extract path:line(-end) from title/detail when JSON omitted file or line
  if (!file || line === undefined) {
    const fromText = extractLocationFromText(`${title}\n${detail}`);
    if (!file && fromText.file) {
      file = fromText.file;
    }
    if (line === undefined && fromText.line !== undefined) {
      if (!file || !fromText.file || fromText.file === file) {
        line = fromText.line;
      }
    }
  }

  return { file, line };
}

function normalizeVerdict(
  raw: unknown,
  findings: ReviewFinding[],
): ReviewVerdict {
  const s = String(raw || "")
    .toLowerCase()
    .trim();
  if (s === "changes_requested" || s === "request_changes" || s === "block") {
    return "changes_requested";
  }
  if (s === "approve_with_notes" || s === "comment" || s === "warn") {
    if (findings.some((f) => f.severity === "blocking")) {
      return "changes_requested";
    }
    return "approve_with_notes";
  }
  if (s === "lgtm" || s === "approve" || s === "pass") {
    if (findings.some((f) => f.severity === "blocking")) {
      return "changes_requested";
    }
    if (findings.some((f) => f.severity === "risk")) {
      return "approve_with_notes";
    }
    return "lgtm";
  }
  if (findings.some((f) => f.severity === "blocking")) {
    return "changes_requested";
  }
  if (findings.some((f) => f.severity === "risk")) {
    return "approve_with_notes";
  }
  return "lgtm";
}

function buildFallbackMarkdown(
  verdict: ReviewVerdict,
  summary: string,
  findings: ReviewFinding[],
): string {
  const lines = [`# Code Review (${verdict.toUpperCase()})`, "", summary, ""];
  if (findings.length === 0) {
    lines.push("No issues reported.");
    return lines.join("\n");
  }
  for (const f of findings) {
    const loc = f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ""}\`)` : "";
    lines.push(
      `### [${f.severity.toUpperCase()}] ${f.title}${loc}`,
      "",
      f.detail,
    );
    if (f.suggestion) {
      lines.push("", `**Suggestion:** ${f.suggestion}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

const MAX_COMPACT_REVIEW_CHARS = 2200;

export function formatCompactReviewText(params: {
  reviewId: string;
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  profileName: string;
  model: string;
  mode: ReviewMode;
  turns: number;
  durationMs: number;
  reportPath?: string;
}): string {
  const blocking = params.findings.filter((f) => f.severity === "blocking");
  const risks = params.findings.filter((f) => f.severity === "risk");
  const suggestions = params.findings.filter(
    (f) => f.severity === "suggestion",
  );

  // Header metadata is placed at the top so review_id and full report path can NEVER be truncated.
  const headerLines: string[] = [
    `Verdict: ${params.verdict.toUpperCase()} (${blocking.length} blocking, ${risks.length} risk, ${suggestions.length} suggestion)`,
    `Review ID: ${params.reviewId} | Profile: ${params.profileName} (${params.model}) | ${params.mode} | ${params.turns} turns | ${(params.durationMs / 1000).toFixed(1)}s`,
  ];
  if (params.reportPath) {
    headerLines.push(
      `Full Report: ${params.reportPath.replace(/\\/g, "/")} (on-demand only; do not read unless needed)`,
    );
  }
  headerLines.push(`Summary: ${cleanCompactLine(params.summary, 240)}`);

  const suggestionsFooter =
    suggestions.length > 0
      ? `Suggestions: ${suggestions.length} low-priority items (see Full Report if needed)`
      : null;

  if (
    params.verdict === "lgtm" &&
    blocking.length === 0 &&
    risks.length === 0
  ) {
    if (suggestionsFooter) {
      headerLines.push("", suggestionsFooter);
    }
    return headerLines.join("\n");
  }

  const headerText = headerLines.join("\n");
  const footerReserve = suggestionsFooter ? suggestionsFooter.length + 2 : 0;
  const bodyBudget = Math.max(
    450,
    MAX_COMPACT_REVIEW_CHARS - headerText.length - footerReserve - 4,
  );

  const lines: string[] = [...headerLines];

  if (blocking.length > 0 && risks.length > 0) {
    const blockingBudget = Math.max(280, Math.floor(bodyBudget * 0.6));
    const blockingSec = renderFindingSection(
      `Blocking Bugs (${blocking.length}):`,
      blocking,
      10,
      blockingBudget,
    );
    lines.push("", ...blockingSec.lines);

    const remainingForRisks = Math.max(220, bodyBudget - blockingSec.usedChars);
    const riskSec = renderFindingSection(
      `Risks (${risks.length}):`,
      risks,
      8,
      remainingForRisks,
    );
    lines.push("", ...riskSec.lines);
  } else if (blocking.length > 0) {
    const blockingSec = renderFindingSection(
      `Blocking Bugs (${blocking.length}):`,
      blocking,
      10,
      bodyBudget,
    );
    lines.push("", ...blockingSec.lines);
  } else if (risks.length > 0) {
    const riskSec = renderFindingSection(
      `Risks (${risks.length}):`,
      risks,
      10,
      bodyBudget,
    );
    lines.push("", ...riskSec.lines);
  }

  if (suggestionsFooter) {
    lines.push("", suggestionsFooter);
  }

  return lines.join("\n");
}

function renderFindingSection(
  heading: string,
  items: ReviewFinding[],
  maxItems: number,
  charBudget: number,
): { lines: string[]; usedChars: number } {
  const lines: string[] = [heading];
  let usedChars = heading.length + 1;
  const overflowReserve = 42;
  const limit = Math.min(items.length, maxItems);
  let shown = 0;

  for (let i = 0; i < limit; i++) {
    const f = items[i];
    const loc = formatLocation(f);
    const title = cleanCompactLine(f.title, 90);
    const detail = cleanCompactLine(f.detail, 120);
    const bullet =
      detail && detail.toLowerCase() !== title.toLowerCase()
        ? `- ${loc}${title} — ${detail}`
        : `- ${loc}${title}`;

    const hasMoreAfterThis = i + 1 < items.length;
    const needed = bullet.length + 1 + (hasMoreAfterThis ? overflowReserve : 0);
    if (shown > 0 && usedChars + needed > charBudget) {
      break;
    }
    lines.push(bullet);
    usedChars += bullet.length + 1;
    shown++;
  }

  const hidden = items.length - shown;
  if (hidden > 0) {
    const moreLine = `- ... (+${hidden} more in Full Report)`;
    lines.push(moreLine);
    usedChars += moreLine.length + 1;
  }

  return { lines, usedChars };
}

function cleanCompactLine(text: string, maxChars: number): string {
  const flattened = String(text || "")
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/\s+/g, " ")
    .trim();
  if (flattened.length <= maxChars) return flattened;
  const slice = flattened.slice(0, maxChars);
  const sentenceEnd = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("。"),
    slice.lastIndexOf("; "),
    slice.lastIndexOf("；"),
  );
  if (sentenceEnd >= Math.floor(maxChars * 0.55)) {
    return slice.slice(0, sentenceEnd + 1).trim();
  }
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxChars * 0.5)) {
    return slice.slice(0, lastSpace).trim() + "…";
  }
  return slice.trim() + "…";
}

function formatLocation(f: ReviewFinding): string {
  if (!f.file) return "";
  return f.line !== undefined ? `[${f.file}:${f.line}] ` : `[${f.file}] `;
}
