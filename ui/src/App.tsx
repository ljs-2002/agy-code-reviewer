import React, { useCallback, useEffect, useRef, useState } from "react";
import { App as McpApp } from "@modelcontextprotocol/ext-apps";
import { Spinner, ToastProvider, useElementWidth, IconButton, useToast } from "./components/primitives";
import { Icon, LogoMark } from "./icons";
import {
  BridgeContext,
  applyHostContext,
  unwrapToolResult,
  type BridgeValue,
  type HostCaps,
  type ToolCaller,
} from "./lib/bridge";
import { HistoryView } from "./views/HistoryView";
import { InlineReview, type ReviewInput, type ReviewResultPayload } from "./views/InlineReview";
import { ProfilesView, type AppStateSnapshot } from "./views/ProfilesView";
import { protocolMeta } from "./lib/meta";

type TabKey = "profiles" | "history";

type Mode =
  | { kind: "shell"; tab: TabKey; reviewId: string | null; nonce: number }
  | { kind: "review"; input?: ReviewInput; result?: ReviewResultPayload; error?: string };

const WIDE_ENTER_PX = 860;
const WIDE_EXIT_PX = 780;

export default function App() {
  const [conn, setConn] = useState<"connecting" | "ready" | "error" | "standalone">("connecting");
  const [connError, setConnError] = useState("");
  const [bridge, setBridge] = useState<BridgeValue | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: "shell", tab: "profiles", reviewId: null, nonce: 0 });
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    if (window.parent === window) {
      if (import.meta.env.DEV) {
        void import("./lib/devMock").then((m) => {
          const harness = m.applyDevHarness();
          setBridge({ call: m.createMockBackend(), caps: { message: false, updateModelContext: false, openLinks: false } });
          if (harness.mode === "review") setMode(m.mockInlineMode());
          else setMode({ kind: "shell", tab: harness.tab, reviewId: null, nonce: 1 });
          setConn("ready");
        });
      } else {
        setConn("standalone");
      }
      return;
    }

    const app = new McpApp({ name: "Code Reviewer", version: "1.5.1" }, {});

    // Handlers must be registered before connect().
    app.ontoolinput = (params) => {
      const a = (params.arguments ?? {}) as Record<string, unknown>;
      if (typeof a.intent === "string" && typeof a.repo_path === "string") {
        setMode({
          kind: "review",
          input: {
            repo_path: a.repo_path,
            intent: a.intent,
            mode: typeof a.mode === "string" ? a.mode : undefined,
            review_type: typeof a.review_type === "string" ? a.review_type : undefined,
            focus: typeof a.focus === "string" ? a.focus : undefined,
            profile: typeof a.profile === "string" ? a.profile : undefined,
          },
        });
      }
    };

    app.ontoolresult = (res) => {
      const sc = res.structuredContent as (Record<string, unknown> & { view?: string; review_id?: string | null; job_id?: string }) | undefined;
      if (sc?.view === "review_result" || sc?.job_id) {
        setMode((m) => ({
          kind: "review",
          input: m.kind === "review" ? m.input : undefined,
          result: sc as unknown as ReviewResultPayload,
        }));
        return;
      }
      const text = (res.content ?? [])
        .map((c) => ("text" in c ? (c as { text: string }).text : ""))
        .join("\n");
      if (res.isError) {
        setMode((m) => ({
          kind: "review",
          input: m.kind === "review" ? m.input : undefined,
          error: text || "审查失败",
        }));
        return;
      }
      if (sc?.view) {
        const tab: TabKey = sc.view === "history" || sc.view === "review" || sc.review_id ? "history" : "profiles";
        setMode({ kind: "shell", tab, reviewId: sc.review_id ?? null, nonce: Date.now() });
        return;
      }
      // Fallback for hosts/orchestrators that forward only text content without structuredContent
      const fallback = parseReviewPayloadFromText(text);
      if (fallback) {
        setMode((m) => ({
          kind: "review",
          input: m.kind === "review" ? m.input : undefined,
          result: fallback,
        }));
      }
    };

    app.onhostcontextchanged = (ctx) => applyHostContext(ctx);

    app
      .connect()
      .then(() => {
        applyHostContext(app.getHostContext());
        const hc = app.getHostCapabilities();
        const caps: HostCaps = {
          message: !!hc?.message,
          updateModelContext: !!hc?.updateModelContext,
          openLinks: !!hc?.openLinks,
        };
        const call: ToolCaller = async <T,>(name: string, args: Record<string, unknown> = {}) =>
          unwrapToolResult<T>(await app.callServerTool({ name, arguments: args }));
        setBridge({ call, caps });
        setConn("ready");
      })
      .catch((err) => {
        setConnError(err instanceof Error ? err.message : String(err));
        setConn("error");
      });
  }, []);

  if (conn === "standalone") {
    return (
      <div className="boot">
        <LogoMark size={22} />
        <div className="boot-title">Code Reviewer</div>
        <div className="field-hint">请在 Antigravity 中通过侧边栏或侧栏「+」菜单打开此面板。</div>
      </div>
    );
  }
  if (conn === "error") {
    return (
      <div className="boot">
        <Icon name="circleX" size={22} />
        <div className="boot-title">无法连接宿主</div>
        <div className="field-hint mono">{connError}</div>
      </div>
    );
  }
  if (conn === "connecting" || !bridge) {
    return (
      <div className="boot">
        <Spinner size={18} />
      </div>
    );
  }

  return (
    <BridgeContext.Provider value={bridge}>
      <ToastProvider>
        {mode.kind === "review" ? (
          <InlineReview input={mode.input} result={mode.result} error={mode.error} />
        ) : (
          <Shell initialTab={mode.tab} reviewId={mode.reviewId} nonce={mode.nonce} />
        )}
      </ToastProvider>
    </BridgeContext.Provider>
  );
}

function Shell({ initialTab, reviewId, nonce }: { initialTab: TabKey; reviewId: string | null; nonce: number }) {
  const toast = useToast();
  const [rootRef, width] = useElementWidth<HTMLDivElement>();
  const [wide, setWide] = useState(false);
  const [tab, setTab] = useState<TabKey>(initialTab);
  const [activeReviewId, setActiveReviewId] = useState<string | null>(reviewId);
  const [state, setState] = useState<AppStateSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [historyKey, setHistoryKey] = useState(0);
  const stateSeqRef = useRef(0);
  const { call } = useBridgeSafe();

  // Hysteresis prevents scrollbar width (~15px) from oscillating wide <-> narrow across a single breakpoint
  useEffect(() => {
    if (width === null) return;
    setWide((prev) => (prev ? width >= WIDE_EXIT_PX : width >= WIDE_ENTER_PX));
  }, [width]);

  useEffect(() => {
    setTab(initialTab);
    setActiveReviewId(reviewId);
  }, [initialTab, reviewId, nonce]);

  const refresh = useCallback(async (silent = false) => {
    const seq = ++stateSeqRef.current;
    try {
      const s = await call<AppStateSnapshot>("app_get_state", { history_limit: 1 });
      if (seq === stateSeqRef.current) setState(s);
    } catch (e) {
      if (!silent && seq === stateSeqRef.current) toast((e as Error).message, "danger");
    }
  }, [call, toast]);

  useEffect(() => {
    void refresh(false);
  }, [refresh]);

  // Auto-refresh badge counts & state on focus/visibility and periodic 4s heartbeat
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh(true);
    };
    const onFocus = () => void refresh(true);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(true);
    }, 4000);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
      window.clearInterval(id);
    };
  }, [refresh]);

  const active = state?.profiles.find((p) => p.id === state.active_profile_id);

  return (
    <div ref={rootRef} className={`shell${wide ? " is-wide" : " is-narrow"}`}>
      <header className="topbar">
        <div className="brand">
          <LogoMark size={17} />
          <span className="brand-name">Code Reviewer</span>
        </div>
        <nav className="tabs" role="tablist">
          <TabButton on={tab === "profiles"} onClick={() => setTab("profiles")} icon="server" label="配置档" count={state?.profiles.length} />
          <TabButton on={tab === "history"} onClick={() => setTab("history")} icon="clock" label="历史" count={state?.total_history_count} />
        </nav>
        <div className="topbar-trail">
          {wide && active && (
            <span className="active-chip" title={`默认配置档：${active.name}`}>
              <span className="live-dot" />
              <span className="truncate">{active.name}</span>
              <span className="dim mono">{protocolMeta(active.protocol).short}</span>
            </span>
          )}
          <IconButton
            icon="refresh"
            label="刷新"
            className={refreshing ? "is-spinning" : ""}
            onClick={async () => {
              setRefreshing(true);
              await refresh();
              setHistoryKey((k) => k + 1);
              setRefreshing(false);
            }}
          />
        </div>
      </header>

      <main className="content">
        {!state || width === null ? (
          <div className="list-loading">
            <Spinner /> 加载中…
          </div>
        ) : tab === "profiles" ? (
          <ProfilesView state={state} refresh={refresh} wide={wide} />
        ) : (
          <HistoryView
            key={historyKey}
            wide={wide}
            initialReviewId={activeReviewId}
            onClearInitialReview={() => setActiveReviewId(null)}
            onCountChange={() => void refresh()}
          />
        )}
      </main>
    </div>
  );
}

function useBridgeSafe() {
  const v = React.useContext(BridgeContext);
  if (!v) throw new Error("bridge missing");
  return v;
}

function TabButton({
  on,
  onClick,
  icon,
  label,
  count,
}: {
  on: boolean;
  onClick: () => void;
  icon: "server" | "clock";
  label: string;
  count?: number;
}) {
  return (
    <button type="button" role="tab" aria-selected={on} className={`tab${on ? " is-on" : ""}`} onClick={onClick}>
      <Icon name={icon} size={14} />
      <span>{label}</span>
      {count !== undefined && count > 0 && <span className="count">{count}</span>}
    </button>
  );
}

function parseReviewPayloadFromText(text: string): ReviewResultPayload | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === "object" &&
        (parsed.view === "review_result" ||
          typeof parsed.job_id === "string" ||
          typeof parsed.review_id === "string")
      ) {
        return parsed as unknown as ReviewResultPayload;
      }
    } catch {
      // fall through to regex parsing
    }
  }
  const jobMatch = /\bjob_[a-zA-Z0-9_-]{4,80}\b/.exec(trimmed);
  if (jobMatch) {
    return {
      view: "review_result",
      status: "running",
      job_id: jobMatch[0],
    };
  }
  const revMatch = /\b(?:rev|ses)_[a-zA-Z0-9_-]{4,80}\b/.exec(trimmed);
  if (revMatch) {
    return {
      view: "review_result",
      status: "done",
      review_id: revMatch[0],
      ...(revMatch[0].startsWith("ses_") ? { session_id: revMatch[0], review_type: "discuss" } : {}),
    };
  }
  return null;
}
