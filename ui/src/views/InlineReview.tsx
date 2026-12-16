import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  ConsensusStatus,
  DiscussionQuestion,
  JobProgressRecord,
  JobStatus,
  JobTraceSummary,
  ReviewDetailRecord,
  ReviewMode,
  ReviewType,
  ReviewVerdict,
} from "../../../shared/types";
import { Spinner, useToast } from "../components/primitives";
import { useBridge } from "../lib/bridge";
import { ReviewDetail } from "./ReviewDetail";

export interface ReviewInput {
  repo_path: string;
  intent: string;
  mode?: string;
  review_type?: string;
  focus?: string;
  profile?: string;
}

/** Structured payload received via ontoolresult from cross_review (new async or legacy sync). */
export interface ReviewResultPayload {
  view?: string;
  status?: JobStatus;
  job_id?: string;
  review_id?: string;
  session_id?: string;
  round?: number;
  max_rounds?: number;
  consensus_status?: ConsensusStatus;
  open_questions?: DiscussionQuestion[];
  verdict?: ReviewVerdict;
  summary?: string;
  blocking_count?: number;
  risk_count?: number;
  suggestion_count?: number;
  profile_name?: string;
  model?: string;
  mode?: ReviewMode | string;
  review_type?: ReviewType | string;
  step?: number;
  max_steps?: number;
  max_duration_ms?: number;
  current_action?: string;
  started_at?: string;
  elapsed_ms?: number;
  recent_trace?: JobTraceSummary[];
  turns?: number;
  duration_ms?: number;
  error_title?: string;
  error?: string;
  cancelled_at_step?: number;
}

interface CardSnapshot {
  status: JobStatus;
  job_id?: string;
  review_id?: string;
  session_id?: string;
  round?: number;
  max_rounds?: number;
  consensus_status?: ConsensusStatus;
  open_questions?: DiscussionQuestion[];
  model: string;
  mode: ReviewMode;
  review_type: ReviewType;
  started_at: string;
  elapsed_ms: number;
  /** Local monotonic performance.now() timestamp when elapsed_ms was synced (immune to remote server clock skew). */
  synced_perf_ms: number;
  step: number;
  max_steps: number;
  max_duration_ms: number;
  current_action: string;
  recent_trace: JobTraceSummary[];
  verdict?: ReviewVerdict;
  summary?: string;
  blocking_count: number;
  risk_count: number;
  suggestion_count: number;
  turns: number;
  duration_ms: number;
  error_title?: string;
  error?: string;
  cancelled_at_step?: number;
}

function fromPayload(
  payload?: ReviewResultPayload,
  input?: ReviewInput,
  fallbackError?: string,
): CardSnapshot {
  const now = new Date().toISOString();
  const perfNow = performance.now();
  const rawType = payload?.review_type ?? input?.review_type;
  const reviewType: ReviewType =
    rawType === "plan" || rawType === "advice" || rawType === "discuss"
      ? rawType
      : "code";
  if (fallbackError) {
    return {
      status: "failed",
      job_id: payload?.job_id,
      session_id: payload?.session_id,
      round: payload?.round,
      max_rounds: payload?.max_rounds,
      consensus_status: payload?.consensus_status,
      open_questions: payload?.open_questions,
      model: payload?.model || "external-llm",
      mode: payload?.mode === "quick" || input?.mode === "quick" ? "quick" : "deep",
      review_type: reviewType,
      started_at: payload?.started_at || now,
      elapsed_ms: payload?.elapsed_ms ?? 0,
      synced_perf_ms: perfNow,
      step: payload?.step ?? 0,
      max_steps: payload?.max_steps ?? 25,
      max_duration_ms: payload?.max_duration_ms ?? 360_000,
      current_action: "审查失败",
      recent_trace: payload?.recent_trace ?? [],
      blocking_count: 0,
      risk_count: 0,
      suggestion_count: 0,
      turns: payload?.turns ?? 0,
      duration_ms: payload?.duration_ms ?? 0,
      error_title: payload?.error_title || "审查启动失败",
      error: fallbackError,
    };
  }

  if (!payload) {
    return {
      status: "running",
      model: input?.profile || "Cross Review",
      mode: input?.mode === "quick" ? "quick" : "deep",
      review_type: reviewType,
      started_at: now,
      elapsed_ms: 0,
      synced_perf_ms: perfNow,
      step: 0,
      max_steps: input?.mode === "quick" ? 1 : 25,
      max_duration_ms: input?.mode === "quick" ? 0 : 360_000,
      current_action: "正在启动后台审查…",
      recent_trace: [],
      blocking_count: 0,
      risk_count: 0,
      suggestion_count: 0,
      turns: 0,
      duration_ms: 0,
    };
  }

  // Legacy sync payload (has review_id/verdict but no status field) -> treat as done
  const inferredStatus: JobStatus =
    payload.status ?? (payload.review_id || payload.verdict ? "done" : "running");

  return {
    status: inferredStatus,
    job_id: payload.job_id,
    review_id: payload.review_id,
    session_id: payload.session_id,
    round: payload.round,
    max_rounds: payload.max_rounds,
    consensus_status: payload.consensus_status,
    open_questions: payload.open_questions,
    model: payload.model || input?.profile || "external-llm",
    mode: payload.mode === "quick" ? "quick" : "deep",
    review_type: reviewType,
    started_at: payload.started_at || now,
    elapsed_ms: payload.elapsed_ms ?? payload.duration_ms ?? 0,
    synced_perf_ms: perfNow,
    step: payload.step ?? payload.turns ?? 0,
    max_steps: payload.max_steps ?? (payload.mode === "quick" ? 1 : 25),
    max_duration_ms: payload.max_duration_ms ?? 0,
    current_action: payload.current_action || "正在初始化审查任务…",
    recent_trace: payload.recent_trace ?? [],
    verdict: payload.verdict,
    summary: payload.summary,
    blocking_count: payload.blocking_count ?? 0,
    risk_count: payload.risk_count ?? 0,
    suggestion_count: payload.suggestion_count ?? 0,
    turns: payload.turns ?? payload.step ?? 1,
    duration_ms: payload.duration_ms ?? payload.elapsed_ms ?? 0,
    error_title: payload.error_title,
    error: payload.error,
    cancelled_at_step: payload.cancelled_at_step,
  };
}

function fromJobRecord(job: JobProgressRecord): CardSnapshot {
  return {
    status: job.status,
    job_id: job.job_id,
    review_id: job.review_id,
    session_id: job.session_id,
    round: job.round,
    max_rounds: job.max_rounds,
    consensus_status: job.consensus_status,
    open_questions: job.open_questions,
    model: job.model,
    mode: job.mode,
    review_type:
      job.review_type === "plan" ||
      job.review_type === "advice" ||
      job.review_type === "discuss"
        ? job.review_type
        : "code",
    started_at: job.started_at,
    elapsed_ms: job.elapsed_ms,
    synced_perf_ms: performance.now(),
    step: job.step,
    max_steps: job.max_steps,
    max_duration_ms: job.max_duration_ms ?? 0,
    current_action: job.current_action,
    recent_trace: job.recent_trace ?? [],
    verdict: job.verdict,
    summary: job.summary,
    blocking_count: job.blocking_count ?? 0,
    risk_count: job.risk_count ?? 0,
    suggestion_count: job.suggestion_count ?? 0,
    turns: job.turns ?? job.step,
    duration_ms: job.duration_ms ?? job.elapsed_ms,
    error_title: job.error_title,
    error: job.error,
    cancelled_at_step: job.cancelled_at_step,
  };
}

/** 1.5px inline SVG icons matching design/inline-card-preview.html 1:1 */
function CrcLogoIcon() {
  return (
    <svg className="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.75" y="2.75" width="18.5" height="18.5" rx="5" />
      <path d="M9 8.5 5.75 12 9 15.5M15 8.5l3.25 3.5L15 15.5" />
    </svg>
  );
}

function CrcIcon({
  name,
  size = 13,
}: {
  name: "x" | "chev" | "circle-check" | "circle-x" | "alert" | "slash" | "bell" | "trash";
  size?: number;
}) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {name === "x" && <path d="M17 7 7 17M7 7l10 10" />}
      {name === "chev" && <path d="M9.5 6l6 6-6 6" />}
      {name === "circle-check" && (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M8.5 12.2l2.4 2.4 4.6-5" />
        </>
      )}
      {name === "circle-x" && (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M9.5 9.5l5 5M14.5 9.5l-5 5" />
        </>
      )}
      {name === "alert" && (
        <>
          <path d="M10.3 4.6 3.2 17a2 2 0 0 0 1.7 3h14.2a2 2 0 0 0 1.7-3L13.7 4.6a2 2 0 0 0-3.4 0Z" />
          <path d="M12 9.5v4M12 16.8h.01" />
        </>
      )}
      {name === "slash" && (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M6 18 18 6" />
        </>
      )}
      {name === "bell" && (
        <>
          <path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5l1.5-1.5Z" />
          <path d="M10 20.5h4" />
        </>
      )}
      {name === "trash" && (
        <path d="M4.5 7h15M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2M7 7l.8 11.5a1.5 1.5 0 0 0 1.5 1.5h5.4a1.5 1.5 0 0 0 1.5-1.5L17 7" />
      )}
    </svg>
  );
}

/** Render inline backtick spans cleanly inside summary/action text. */
function renderInlineCode(text: string): React.ReactNode {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, idx) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code key={idx}>{part.slice(1, -1)}</code>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    ),
  );
}

/** Highlight file path or quoted pattern inside live action line (e.g. "正在读取 src/train/trainer.py"). */
function renderLiveAction(action: string): React.ReactNode {
  const m = /^(正在读取|正在浏览目录|正在检查 diff ·)\s+(.+)$/.exec(action);
  if (m) {
    return (
      <>
        {m[1]} <code>{m[2]}</code>
      </>
    );
  }
  return renderInlineCode(action);
}

function formatSec(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return `${sec.toFixed(1)} s`;
}

export function InlineReview({
  input,
  result,
  error,
}: {
  input?: ReviewInput;
  result?: ReviewResultPayload;
  error?: string;
}) {
  const { call } = useBridge();
  const toast = useToast();

  const [snap, setSnap] = useState<CardSnapshot>(() =>
    fromPayload(result, input, error),
  );
  const [cancelling, setCancelling] = useState(false);
  const [pollWarning, setPollWarning] = useState<string | null>(null);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<ReviewDetailRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [liveMs, setLiveMs] = useState<number>(snap.elapsed_ms);

  const pollInFlight = useRef(false);
  const activeJobIdRef = useRef<string | undefined>(snap.job_id);
  activeJobIdRef.current = snap.job_id;
  const missCountRef = useRef(0);
  const pollErrCountRef = useRef(0);
  const detailReqSeq = useRef(0);

  useEffect(() => {
    if (!deleteArmed) return;
    const t = window.setTimeout(() => setDeleteArmed(false), 3200);
    return () => window.clearTimeout(t);
  }, [deleteArmed]);

  const handleDeleteRecord = async () => {
    if (!snap.review_id || deleting) return;
    if (!deleteArmed) {
      setDeleteArmed(true);
      return;
    }
    setDeleting(true);
    try {
      await call("app_delete_history", { review_id: snap.review_id });
      setDeleted(true);
      setExpanded(false);
      setDetail(null);
      setDeleteArmed(false);
      toast("已删除记录及临时报告文件", "success");
    } catch (e) {
      toast((e as Error).message, "danger");
    } finally {
      setDeleting(false);
    }
  };

  // Sync whenever host delivers a new ontoolresult or error
  useEffect(() => {
    const next = fromPayload(result, input, error);
    setSnap((prev) => {
      // Do not regress an already-terminal card or fresher polled progress on a stale host replay of the same job_id
      if (prev.job_id && next.job_id === prev.job_id) {
        if (prev.status !== "running" && next.status === "running") {
          return prev;
        }
        if (
          prev.status === "running" &&
          next.status === "running" &&
          (prev.step > next.step || prev.elapsed_ms > next.elapsed_ms)
        ) {
          return prev;
        }
      }
      missCountRef.current = 0;
      pollErrCountRef.current = 0;
      setLiveMs(next.elapsed_ms);
      if (prev.job_id !== next.job_id || prev.review_id !== next.review_id) {
        setExpanded(false);
        setDetail(null);
        setDetailError(null);
        setCancelling(false);
        setPollWarning(null);
        setDeleteArmed(false);
        setDeleting(false);
        setDeleted(false);
      }
      return next;
    });
  }, [result, input, error]);

  // Poll get_job_progress immediately on mount/job_id change and every 2s while running
  const pollOnce = useCallback(
    async (jobId: string) => {
      if (pollInFlight.current) return;
      pollInFlight.current = true;
      try {
        const res = await call<{ found: boolean; job: JobProgressRecord | null }>(
          "get_job_progress",
          { job_id: jobId },
        );
        if (activeJobIdRef.current !== jobId) return;
        pollErrCountRef.current = 0;
        if (res.found && res.job) {
          missCountRef.current = 0;
          setPollWarning(null);
          const updated = fromJobRecord(res.job);
          setSnap((prev) => {
            if (prev.job_id === jobId && prev.status !== "running" && updated.status === "running") {
              return prev;
            }
            if (prev.job_id === jobId && prev.status === "running" && updated.status === "running") {
              // Avoid slight backward jitter from network RTT while still snapping forward cleanly after tab throttling
              const estLocal = Math.max(0, prev.elapsed_ms + (updated.synced_perf_ms - prev.synced_perf_ms));
              const diff = estLocal - updated.elapsed_ms;
              if (diff > 0 && diff < 1500) {
                return { ...updated, elapsed_ms: estLocal };
              }
            }
            return updated;
          });
          if (updated.status !== "running") {
            setLiveMs(updated.duration_ms || updated.elapsed_ms);
          }
        } else {
          // Keep polling & stopwatch alive on transient missing job records; only server-confirmed terminal states end the card
          missCountRef.current++;
          if (missCountRef.current >= 3) {
            setPollWarning("暂未同步到后台任务，正在自动重试…");
          }
        }
      } catch {
        if (activeJobIdRef.current !== jobId) return;
        // Separate transient transport/SSH errors from server terminal failure so the card never locks up
        pollErrCountRef.current++;
        if (pollErrCountRef.current >= 2) {
          setPollWarning("连接波动，正在自动重试同步进度…");
        }
      } finally {
        pollInFlight.current = false;
      }
    },
    [call],
  );

  useEffect(() => {
    const jobId = snap.job_id;
    if (!jobId) return;

    // Immediate sync on mount / iframe reload so state is never stale
    void pollOnce(jobId);

    if (snap.status !== "running") return;
    const onResume = () => {
      if (document.visibilityState === "visible") {
        void pollOnce(jobId);
      }
    };
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    const interval = window.setInterval(() => {
      void pollOnce(jobId);
    }, 2000);
    return () => {
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
      window.clearInterval(interval);
    };
  }, [snap.job_id, snap.status, pollOnce]);

  // Hydrate completed card metadata if host forwarded text-only review_id without structuredContent
  useEffect(() => {
    if (snap.status !== "done" || !snap.review_id || snap.summary || snap.job_id) return;
    const revId = snap.review_id;
    let cancelled = false;
    call<{ found: boolean; record: ReviewDetailRecord | null }>("app_get_history_detail", {
      review_id: revId,
    })
      .then((res) => {
        if (cancelled || !res.found || !res.record) return;
        const r = res.record;
        setSnap((prev) =>
          prev.review_id === revId
            ? {
                ...prev,
                status: "done",
                model: r.model,
                mode: r.mode,
                verdict: r.verdict,
                summary: r.summary,
                blocking_count: r.blocking_count,
                risk_count: r.risk_count,
                suggestion_count: r.suggestion_count,
                turns: r.turns,
                duration_ms: r.duration_ms,
                elapsed_ms: r.duration_ms,
              }
            : prev,
        );
        setLiveMs(r.duration_ms);
      })
      .catch(() => {
        // ignore transient hydration error
      });
    return () => {
      cancelled = true;
    };
  }, [snap.status, snap.review_id, snap.summary, snap.job_id, call]);

  // Smooth 100ms stopwatch anchored to server elapsed_ms + local monotonic clock (immune to remote server clock skew!)
  useEffect(() => {
    if (snap.status !== "running") {
      setLiveMs(snap.duration_ms || snap.elapsed_ms);
      return;
    }
    const anchorElapsed = Math.max(0, snap.elapsed_ms);
    const anchorPerf = snap.synced_perf_ms;
    const tick = () => {
      const nextMs = Math.max(0, anchorElapsed + (performance.now() - anchorPerf));
      setLiveMs((prev) => Math.max(prev, nextMs));
    };
    tick();
    const id = window.setInterval(tick, 100);
    return () => window.clearInterval(id);
  }, [snap.job_id, snap.status, snap.elapsed_ms, snap.synced_perf_ms, snap.duration_ms]);

  // Fetch full report when user expands "查看完整报告"
  useEffect(() => {
    const revId = snap.review_id;
    if (!expanded || !revId) return;
    if (detail && detail.id === revId) return;

    const seq = ++detailReqSeq.current;
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    call<{ found: boolean; record: ReviewDetailRecord | null }>(
      "app_get_history_detail",
      { review_id: revId },
    )
      .then((r) => {
        if (seq !== detailReqSeq.current) return;
        if (r.found && r.record) {
          setDetail(r.record);
        } else {
          setDetailError("未找到完整审查报告，可能已被删除。");
        }
      })
      .catch((e) => {
        if (seq !== detailReqSeq.current) return;
        const msg = e instanceof Error ? e.message : String(e);
        setDetailError(msg);
        toast(msg, "danger");
      })
      .finally(() => {
        if (seq === detailReqSeq.current) setDetailLoading(false);
      });
  }, [expanded, snap.review_id, detail, call, toast]);

  const handleCancel = async () => {
    const targetJobId = snap.job_id;
    if (!targetJobId || cancelling) return;
    setCancelling(true);
    try {
      const res = await call<{
        ok: boolean;
        job: JobProgressRecord | null;
        error?: string;
      }>("cancel_job", { job_id: targetJobId });
      if (activeJobIdRef.current !== targetJobId) return;
      if (res.job) {
        setSnap(fromJobRecord(res.job));
      } else if (res.error) {
        toast(res.error, "danger");
      }
    } catch (e) {
      if (activeJobIdRef.current === targetJobId) {
        toast((e as Error).message, "danger");
      }
    } finally {
      if (activeJobIdRef.current === targetJobId) {
        setCancelling(false);
      }
    }
  };

  // Determine card modifier class matching design/inline-card-preview.html 1:1
  const isLgtm =
    snap.status === "done" &&
    snap.verdict === "lgtm" &&
    snap.blocking_count === 0 &&
    snap.risk_count === 0;
  const isBlocking =
    snap.status === "done" &&
    (snap.verdict === "changes_requested" || snap.blocking_count > 0);

  let cardClass = "crc";
  if (snap.status === "running") cardClass += " crc--running";
  else if (snap.status === "failed") cardClass += " crc--failed";
  else if (snap.status === "cancelled") cardClass += " crc--cancelled";
  else if (isLgtm) cardClass += " crc--lgtm";
  else cardClass += isBlocking ? " crc--changes is-blocking" : " crc--changes";

  const modeLabel =
    snap.mode === "quick"
      ? "Quick"
      : snap.status === "done" || snap.status === "failed"
        ? `Deep ${Math.max(1, snap.turns || snap.step)} 轮`
        : "Deep";

  const isUnlimitedTurns = snap.max_steps === 0;
  const isIndeterminate = isUnlimitedTurns && snap.max_duration_ms === 0;
  const pct = !isUnlimitedTurns
    ? Math.max(
        8,
        Math.min(100, Math.round((Math.max(snap.step, 0.5) / snap.max_steps) * 100)),
      )
    : snap.max_duration_ms > 0
      ? Math.max(8, Math.min(96, Math.round((liveMs / snap.max_duration_ms) * 100)))
      : 35;

  const recentTwo = snap.recent_trace.slice(0, 2);
  const footId =
    snap.status === "done" && snap.review_id
      ? snap.review_id
      : snap.job_id || "pending";

  return (
    <div className="crc-wrap">
      <article
        className={cardClass}
        aria-busy={snap.status === "running" ? "true" : undefined}
      >
        {/* ---------- 1. Head ---------- */}
        <header className="crc-head">
          <span className="crc-brand">
            <CrcLogoIcon />
            <span className="crc-brand-name">
              {snap.review_type === "discuss"
                ? snap.round && snap.max_rounds
                  ? `Cross Discussion · R${snap.round}/${snap.max_rounds}`
                  : "Cross Discussion"
                : snap.review_type === "plan"
                  ? "Plan Review"
                  : snap.review_type === "advice"
                    ? "Tech Advice"
                    : "Cross Review"}
            </span>
          </span>
          <span className="crc-meta">
            <span className="crc-meta-model">{snap.model}</span>
            <span className="crc-meta-sep crc-meta-mode">·</span>
            <span className="crc-meta-mode">{modeLabel}</span>
            {snap.status !== "cancelled" && (
              <>
                <span className="crc-meta-sep">·</span>
                {snap.status === "running" ? (
                  <span className="crc-timer">{formatSec(liveMs)}</span>
                ) : (
                  <span>{formatSec(snap.duration_ms || snap.elapsed_ms)}</span>
                )}
              </>
            )}
          </span>
          {snap.status === "running" && snap.job_id && (
            <button
              type="button"
              className="crc-btn crc-btn--cancel"
              aria-label="取消审查"
              disabled={cancelling}
              onClick={() => void handleCancel()}
            >
              <CrcIcon name="x" size={13} />
              {cancelling ? "取消中…" : "取消"}
            </button>
          )}
        </header>

        {/* ---------- 2. Body ---------- */}
        <div className="crc-body">
          {snap.status === "running" && (
            <>
              <div className="crc-live">
                <span className="crc-pulse" aria-hidden="true" />
                <span className="crc-action">
                  {renderLiveAction(snap.current_action)}
                </span>
                <span className="crc-turns">
                  {isUnlimitedTurns ? (
                    <>
                      第 <b>{Math.max(1, snap.step)}</b> 轮 · 不限
                    </>
                  ) : (
                    <>
                      第 <b>{Math.max(1, snap.step)}</b> / {snap.max_steps} 轮
                    </>
                  )}
                </span>
              </div>
              <div
                className={`crc-progress${isIndeterminate ? " crc-progress--indeterminate" : ""}`}
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={isUnlimitedTurns ? 100 : snap.max_steps}
                aria-valuenow={isUnlimitedTurns ? pct : snap.step}
                style={{ ["--crc-pct" as string]: `${pct}%` }}
              >
                <span className="crc-progress-fill" />
              </div>
              {recentTwo.length > 0 && (
                <ol className="crc-trail" aria-label="最近探索足迹">
                  {recentTwo.map((t, idx) => (
                    <li key={`${t.turn}-${t.tool}-${idx}`}>
                      <span className="crc-trail-turn">T{t.turn}</span>
                      <span className="crc-trail-tool">{t.tool}</span>
                      <span className="crc-trail-arg">{t.arg_summary}</span>
                    </li>
                  ))}
                </ol>
              )}
            </>
          )}

          {snap.status === "done" && (
            <>
              <div className="crc-status-row">
                <span className="crc-badge">
                  <CrcIcon
                    name={
                      isLgtm
                        ? "circle-check"
                        : isBlocking
                          ? "circle-x"
                          : "alert"
                    }
                    size={13}
                  />
                  {snap.review_type === "discuss" && snap.consensus_status
                    ? snap.consensus_status === "converged"
                      ? "讨论已收敛"
                      : snap.consensus_status === "needs_reply"
                        ? "等待回复"
                        : "讨论进行中"
                    : isLgtm
                      ? snap.review_type === "advice" && snap.suggestion_count > 0
                        ? "建议已生成"
                        : "LGTM"
                      : snap.verdict === "changes_requested" || isBlocking
                        ? "需要修改"
                        : snap.review_type === "advice"
                          ? "建议已生成"
                          : "通过（有备注）"}
                </span>
                <span
                  className="crc-counts"
                  aria-label={`${snap.blocking_count} 阻塞，${snap.risk_count} 风险，${snap.suggestion_count} 建议`}
                >
                  <span
                    className={`crc-count crc-count--blocking${snap.blocking_count > 0 ? " is-hit" : ""}`}
                  >
                    <b>{snap.blocking_count}</b> 阻塞
                  </span>
                  <span
                    className={`crc-count crc-count--risk${snap.risk_count > 0 ? " is-hit" : ""}`}
                  >
                    <b>{snap.risk_count}</b> 风险
                  </span>
                  <span
                    className={`crc-count crc-count--suggestion${snap.suggestion_count > 0 ? " is-hit" : ""}`}
                  >
                    <b>{snap.suggestion_count}</b> 建议
                  </span>
                </span>
              </div>
              <p
                className={`crc-summary${isLgtm ? " crc-summary--muted" : ""}`}
              >
                {renderInlineCode(
                  snap.summary ||
                    (isLgtm
                      ? "未发现阻塞性问题或明显风险。"
                      : "审查已完成，请查看完整报告。"),
                )}
              </p>
            </>
          )}

          {snap.status === "failed" && (
            <>
              <div className="crc-status-row">
                <span className="crc-badge">
                  <CrcIcon name="alert" size={13} />
                  审查失败
                </span>
              </div>
              <div className="crc-error" role="alert">
                <span className="crc-error-title">
                  {snap.error_title || "外部模型审查失败"}
                </span>
                <span className="crc-error-detail">
                  {snap.error || "未知错误，请在 Code Reviewer 面板检查配置后重试。"}
                </span>
              </div>
            </>
          )}

          {snap.status === "cancelled" && (
            <>
              <div className="crc-status-row">
                <span className="crc-badge">
                  <CrcIcon name="slash" size={13} />
                  已取消
                </span>
              </div>
              <p className="crc-summary crc-summary--muted">
                已于第 {snap.cancelled_at_step ?? Math.max(1, snap.step)} 轮取消（耗时{" "}
                {formatSec(snap.elapsed_ms)}），未生成审查报告。
              </p>
            </>
          )}
        </div>

        {/* ---------- 3. Foot ---------- */}
        <footer className="crc-foot">
          <span className="crc-id">{footId}</span>
          {snap.status === "running" && (
            pollWarning ? (
              <span className="crc-hint crc-hint--warn">
                <CrcIcon name="alert" size={12} />
                <span className="crc-hint-text">{pollWarning}</span>
                {snap.job_id && (
                  <button
                    type="button"
                    className="crc-btn"
                    onClick={() => void pollOnce(snap.job_id!)}
                  >
                    重试
                  </button>
                )}
              </span>
            ) : (
              <span className="crc-hint">
                <CrcIcon name="bell" size={12} />
                <span className="crc-hint-text">后台运行中，完成后自动通知</span>
              </span>
            )
          )}
          {snap.status === "done" && snap.review_id && (
            deleted ? (
              <span className="crc-deleted">已清理报告文件</span>
            ) : (
              <div className="crc-foot-actions">
                <button
                  type="button"
                  className={`crc-btn${deleteArmed ? " crc-btn--danger" : ""}`}
                  disabled={deleting}
                  title="删除该审查记录及本地临时报告文件"
                  onClick={handleDeleteRecord}
                >
                  <CrcIcon name={deleteArmed ? "alert" : "trash"} size={12} />
                  {deleting ? "清理中…" : deleteArmed ? "确认删除" : "清理文件"}
                </button>
                <button
                  type="button"
                  className="crc-btn crc-btn--open"
                  onClick={() => setExpanded((x) => !x)}
                >
                  {expanded ? "收起完整报告" : "查看完整报告"}
                  <CrcIcon name="chev" size={13} />
                </button>
              </div>
            )
          )}
        </footer>

        {/* ---------- 4. Expandable Full Report ---------- */}
        {expanded && snap.status === "done" && snap.review_id && (
          <div className="crc-detail">
            {detailLoading ? (
              <div className="list-loading">
                <Spinner /> 加载完整报告…
              </div>
            ) : detail && detail.id === snap.review_id ? (
              <ReviewDetail record={detail} compact />
            ) : (
              <div className="list-loading">
                {detailError || "无法加载报告。"}
              </div>
            )}
          </div>
        )}
      </article>
    </div>
  );
}
