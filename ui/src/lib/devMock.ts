/**
 * DEV-ONLY in-memory backend + harness. Only loaded when the page is opened
 * standalone under `vite` dev (import.meta.env.DEV), so it is tree-shaken out
 * of the production single-file bundle.
 *
 * Query params: ?theme=dark|light  &width=420  &tab=history  &mode=review
 */
import { applyDocumentTheme } from "@modelcontextprotocol/ext-apps";
import type {
  ProfilePublic,
  ProfileStored,
  ReviewDetailRecord,
} from "../../../shared/types";
import type { ToolCaller } from "./bridge";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function mask(k: string) {
  if (!k) return "";
  return k.length <= 8 ? `${k.slice(0, 2)}****` : `${k.slice(0, 4)}...${k.slice(-4)}`;
}

function pub(p: ProfileStored): ProfilePublic {
  const { api_key, ...rest } = p;
  return {
    ...rest,
    api_key_masked: mask(api_key),
    has_api_key: !!api_key,
    max_tokens: p.max_tokens ?? 4096,
    timeout_ms: p.timeout_ms ?? 120000,
    budget_preset: p.budget_preset ?? "standard",
    max_turns: p.max_turns ?? 25,
    max_duration_ms: p.max_duration_ms ?? 360000,
    default_max_rounds: p.default_max_rounds ?? 6,
    allowed_paths: p.allowed_paths ?? [],
    denied_paths: p.denied_paths ?? [],
    failover_enabled: p.failover_enabled !== false,
  };
}

const now = Date.now();
const iso = (minsAgo: number) => new Date(now - minsAgo * 60_000).toISOString();

export function applyDevHarness(): { tab: "profiles" | "history"; mode: "shell" | "review" } {
  const q = new URLSearchParams(location.search);
  const theme = q.get("theme") === "dark" ? "dark" : "light";
  applyDocumentTheme(theme);
  const width = q.get("width");
  if (width) {
    const root = document.getElementById("root")!;
    root.style.maxWidth = `${width}px`;
    root.style.margin = "0 auto";
    root.style.borderInline = "1px dashed color-mix(in srgb, currentColor 18%, transparent)";
    root.style.minHeight = "100vh";
  }
  return {
    tab: q.get("tab") === "history" ? "history" : "profiles",
    mode: q.get("mode") === "review" ? "review" : "shell",
  };
}

export function mockInlineMode() {
  const q = new URLSearchParams(location.search);
  const state = q.get("state") || "done";
  if (state === "running") {
    return {
      kind: "review" as const,
      input: { repo_path: "/workspace/acme-payments-api", intent: "Refactor OAuth token refresh deduplication and retry guard" },
      result: {
        view: "review_result",
        status: "running" as const,
        job_id: "job_7f3a9c21e4",
        model: "gpt-5.4",
        profile_name: "OpenAI · GPT-5.4",
        mode: "deep" as const,
        step: 4,
        max_steps: 25,
        max_duration_ms: 360_000,
        budget_preset: "standard" as const,
        current_action: "正在读取 src/auth/session.ts",
        started_at: new Date(Date.now() - 42_300).toISOString(),
        elapsed_ms: 42_300,
        recent_trace: [
          { turn: 3, tool: "grep_search", arg_summary: '"refreshToken(" · 7 处命中', ok: true },
          { turn: 2, tool: "git_diff", arg_summary: "--stat · 4 files changed", ok: true },
        ],
      },
    };
  }
  if (state === "failed") {
    return {
      kind: "review" as const,
      result: {
        view: "review_result",
        status: "failed" as const,
        job_id: "job_b81e05d6aa",
        model: "claude-opus-4-6",
        mode: "deep" as const,
        turns: 2,
        duration_ms: 120_000,
        error_title: "中转站响应异常 · HTTP 502",
        error: "POST https://api.example-relay.dev/v1/messages -> 502 Bad Gateway",
      },
    };
  }
  if (state === "cancelled") {
    return {
      kind: "review" as const,
      result: {
        view: "review_result",
        status: "cancelled" as const,
        job_id: "job_4c09e7f2b3",
        model: "gpt-5.4",
        mode: "deep" as const,
        step: 3,
        cancelled_at_step: 3,
        elapsed_ms: 18_400,
      },
    };
  }
  if (state === "lgtm") {
    return {
      kind: "review" as const,
      result: {
        view: "review_result",
        status: "done" as const,
        review_id: HISTORY[2].id,
        verdict: "lgtm" as const,
        summary: HISTORY[2].summary,
        blocking_count: 0,
        risk_count: 0,
        suggestion_count: 1,
        profile_name: HISTORY[2].profile_name,
        model: HISTORY[2].model,
        mode: "quick" as const,
        turns: 1,
        duration_ms: 11_200,
      },
    };
  }
  return {
    kind: "review" as const,
    input: { repo_path: "/workspace/acme-payments-api", intent: "修复 token 刷新时的竞态条件" },
    result: {
      view: "review_result",
      status: "done" as const,
      review_id: HISTORY[0].id,
      verdict: HISTORY[0].verdict,
      summary: HISTORY[0].summary,
      blocking_count: HISTORY[0].blocking_count,
      risk_count: HISTORY[0].risk_count,
      suggestion_count: HISTORY[0].suggestion_count,
      profile_name: HISTORY[0].profile_name,
      model: HISTORY[0].model,
      mode: HISTORY[0].mode,
      turns: HISTORY[0].turns,
      duration_ms: HISTORY[0].duration_ms,
    },
  };
}

const PROFILES: ProfileStored[] = [
  {
    id: "prof_openai_gpt",
    name: "OpenAI · GPT-5.4",
    protocol: "openai_responses",
    base_url: "https://api.openai.com/v1",
    api_key: "sk-proj-0000000000009f3a",
    model: "gpt-5.4",
    reasoning_effort: "high",
    thinking_budget_tokens: null,
    fast_mode: true,
    proxy_mode: "system",
    max_tokens: 8192,
    timeout_ms: 180000,
    budget_preset: "standard",
    max_turns: 25,
    max_duration_ms: 360000,
    created_at: iso(3000),
    updated_at: iso(120),
  },
  {
    id: "prof_anthropic_claude",
    name: "Anthropic · Claude",
    protocol: "anthropic_messages",
    base_url: "https://api.anthropic.com",
    api_key: "sk-ant-000000000000c21d",
    model: "claude-opus-4-6",
    reasoning_effort: "medium",
    thinking_budget_tokens: null,
    fast_mode: false,
    proxy_mode: "custom",
    proxy_url: "socks5://127.0.0.1:1080",
    max_tokens: 8192,
    timeout_ms: 120000,
    budget_preset: "deep",
    max_turns: 50,
    max_duration_ms: 720000,
    created_at: iso(2000),
    updated_at: iso(1500),
  },
  {
    id: "prof_deepseek",
    name: "DeepSeek · R1",
    protocol: "openai_chat",
    base_url: "https://api.deepseek.com/v1",
    api_key: "",
    model: "deepseek-reasoner",
    reasoning_effort: "default",
    thinking_budget_tokens: null,
    fast_mode: false,
    proxy_mode: "direct",
    max_tokens: 4096,
    timeout_ms: 120000,
    budget_preset: "light",
    max_turns: 10,
    max_duration_ms: 180000,
    created_at: iso(900),
    updated_at: iso(900),
  },
];

const MD = `## 概览

本次修改为 \`refreshToken()\` 引入了 in-flight 去重，但**错误路径**没有释放锁。

### 调用链核验
1. \`api/client.ts:42\` → \`auth/session.ts:refreshToken\`
2. \`refreshToken\` 在成功分支清理 \`refreshInFlight\`，失败分支直接 \`throw\`

\`\`\`ts
// auth/session.ts:84
refreshInFlight = doRefresh();
const t = await refreshInFlight; // throws on 500 → never reset
refreshInFlight = null;
\`\`\`

| 文件 | 行 | 结论 |
| --- | --- | --- |
| auth/session.ts | 84 | 阻塞 |
| api/client.ts | 42 | 风险 |

> 建议在 \`finally\` 中重置状态，并为并发调用补充单测。

- 已检查 \`logout()\` 不受影响
- 未发现 token 泄漏到日志`;

const HISTORY: ReviewDetailRecord[] = [
  {
    id: "rev_20261210142810_a1b2c3",
    created_at: iso(6),
    repo_path: "/workspace/acme-payments-api",
    report_path: "/workspace/acme-payments-api/.code-reviewer/reports/rev_20261210142810_a1b2c3.md",
    intent: "修复 token 刷新时的竞态条件，避免并发请求重复刷新",
    focus: "并发、错误路径与锁释放",
    git_ref: undefined,
    files: ["src/auth/session.ts", "src/api/client.ts"],
    mode: "deep",
    profile_id: "prof_openai_gpt",
    profile_name: "OpenAI · GPT-5.4",
    protocol: "openai_responses",
    model: "gpt-5.4",
    verdict: "changes_requested",
    summary: "refreshInFlight 在请求失败时不会被重置，后续所有调用将永久挂起在同一个 rejected promise 上。",
    blocking_count: 1,
    risk_count: 1,
    suggestion_count: 1,
    turns: 5,
    duration_ms: 18420,
    usage: { input_tokens: 24180, output_tokens: 1820, total_tokens: 26000 },
    findings: [
      {
        severity: "blocking",
        title: "失败分支未释放 in-flight 锁",
        file: "src/auth/session.ts",
        line: "84-92",
        detail: "doRefresh() 抛出异常时 refreshInFlight 仍指向 rejected promise，之后所有 refreshToken() 调用会立即复用这个失败结果。",
        suggestion: "将 refreshInFlight = null 移入 finally 块。",
      },
      {
        severity: "risk",
        title: "401 重试缺少次数上限",
        file: "src/api/client.ts",
        line: "42-48",
        detail: "刷新成功但服务端仍返回 401 时会无限重试。",
        suggestion: "增加 retried 标记，仅重试一次。",
      },
      {
        severity: "suggestion",
        title: "[Defensive] 补充并发刷新单测",
        file: "src/auth/session.test.ts",
        line: 15,
        detail: "当前测试只覆盖单次调用路径。",
      },
    ],
    full_markdown: MD,
    compact_text: "",
    tool_trace: [
      { turn: 1, tool: "git_diff", args: { stat_only: true }, ok: true, bytes: 412, duration_ms: 38 },
      { turn: 2, tool: "read_file", args: { file_path: "src/auth/session.ts", start_line: 60, end_line: 120 }, ok: true, bytes: 2810, duration_ms: 4 },
      { turn: 3, tool: "grep_search", args: { query: "refreshToken(" }, ok: true, bytes: 960, duration_ms: 22 },
      { turn: 4, tool: "read_file", args: { file_path: "src/api/client.ts", start_line: 20, end_line: 90 }, ok: true, bytes: 3320, duration_ms: 3 },
    ],
  },
  {
    id: "rev_20261210111200_d4e5f6",
    created_at: iso(140),
    repo_path: "/workspace/agy-code-reviewer",
    report_path: "/workspace/agy-code-reviewer/.code-reviewer/reports/rev_20261210111200_d4e5f6.md",
    intent: "为 MCP Server 增加 SOCKS5 代理支持",
    mode: "quick",
    profile_id: "prof_anthropic_claude",
    profile_name: "Anthropic · Claude",
    protocol: "anthropic_messages",
    model: "claude-opus-4-6",
    verdict: "approve_with_notes",
    summary: "实现正确；NO_PROXY 的端口匹配规则与 curl 行为略有差异。",
    blocking_count: 0,
    risk_count: 1,
    suggestion_count: 0,
    turns: 1,
    duration_ms: 6240,
    usage: { input_tokens: 8200, output_tokens: 640, total_tokens: 8840 },
    findings: [
      {
        severity: "risk",
        title: "NO_PROXY 忽略端口",
        file: "server/src/http-client.ts",
        line: 33,
        detail: "entry.split(':')[0] 会让 host:port 形式的条目匹配所有端口。",
      },
    ],
    full_markdown: "## Quick Review\n\n整体实现正确，存在一个低风险的兼容性差异。",
    compact_text: "",
    tool_trace: [],
  },
  {
    id: "rev_20261209201000_0a9b8c",
    created_at: iso(60 * 22),
    repo_path: "/workspace/acme-web-console",
    report_path: "/workspace/acme-web-console/.code-reviewer/reports/rev_20261209201000_0a9b8c.md",
    intent: "重构 Settings 页表单校验逻辑",
    git_ref: "HEAD~2..HEAD",
    mode: "deep",
    profile_id: "prof_openai_gpt",
    profile_name: "OpenAI · GPT-5.4",
    protocol: "openai_responses",
    model: "gpt-5.4",
    verdict: "lgtm",
    summary: "未发现阻塞性问题，校验逻辑与原行为保持一致。",
    blocking_count: 0,
    risk_count: 0,
    suggestion_count: 0,
    turns: 3,
    duration_ms: 9800,
    findings: [],
    full_markdown: "# LGTM\n\n校验规则与旧实现逐条比对一致。",
    compact_text: "",
    tool_trace: [
      { turn: 1, tool: "git_diff", args: { git_ref: "HEAD~2..HEAD" }, ok: true, bytes: 5120, duration_ms: 40 },
      { turn: 2, tool: "list_files", args: { subpath: "src/settings" }, ok: true, bytes: 300, duration_ms: 2 },
    ],
  },
];

export function createMockBackend(): ToolCaller {
  let profiles = PROFILES.map((p) => ({ ...p }));
  let activeId: string | null = profiles[0].id;
  let autoFailover = true;
  let history = HISTORY.map((h) => ({ ...h }));
  let pollCount = 0;

  const summary = (h: ReviewDetailRecord) => {
    const { findings, full_markdown, compact_text, tool_trace, ...s } = h;
    void findings; void full_markdown; void compact_text; void tool_trace;
    return s;
  };

  const handlers: Record<string, (a: Record<string, any>) => unknown> = {
    get_job_progress: (a) => {
      if (a.job_id === "job_7f3a9c21e4") {
        const autoDone = new URLSearchParams(location.search).get("autoDone") === "1";
        pollCount++;
        if (autoDone && pollCount >= 2) {
          return {
            found: true,
            job: {
              job_id: "job_7f3a9c21e4",
              status: "done",
              repo_path: "/workspace/acme-payments-api",
              intent: HISTORY[0].intent,
              mode: "deep",
              profile_id: "prof_openai_gpt",
              profile_name: "OpenAI · GPT-5.4",
              protocol: "openai_responses",
              model: "gpt-5.4",
              started_at: new Date(Date.now() - 45_000).toISOString(),
              updated_at: new Date().toISOString(),
              finished_at: new Date().toISOString(),
              elapsed_ms: 45_100,
              duration_ms: 45_100,
              step: 5,
              max_steps: 25,
              turns: 5,
              current_action: "审查完成",
              recent_trace: [],
              review_id: HISTORY[0].id,
              verdict: HISTORY[0].verdict,
              summary: HISTORY[0].summary,
              blocking_count: HISTORY[0].blocking_count,
              risk_count: HISTORY[0].risk_count,
              suggestion_count: HISTORY[0].suggestion_count,
            },
          };
        }
        return {
          found: true,
          job: {
            job_id: "job_7f3a9c21e4",
            status: "running",
            repo_path: "/workspace/acme-payments-api",
            intent: "Refactor OAuth token refresh deduplication and retry guard",
            mode: "deep",
            profile_id: "prof_openai_gpt",
            profile_name: "OpenAI · GPT-5.4",
            protocol: "openai_responses",
            model: "gpt-5.4",
            started_at: new Date(Date.now() - 42_300).toISOString(),
            updated_at: new Date().toISOString(),
            elapsed_ms: 42_300,
            step: 4,
            max_steps: 25,
            max_duration_ms: 360_000,
            budget_preset: "standard",
            current_action: "正在读取 src/auth/session.ts",
            recent_trace: [
              { turn: 3, tool: "grep_search", arg_summary: '"refreshToken(" · 7 处命中', ok: true },
              { turn: 2, tool: "git_diff", arg_summary: "--stat · 4 files changed", ok: true },
            ],
          },
        };
      }
      return { found: false, job: null };
    },
    cancel_job: (a) => ({
      ok: true,
      job: {
        job_id: a.job_id,
        status: "cancelled",
        repo_path: "/workspace/acme-payments-api",
        intent: "Refactor OAuth token refresh deduplication and retry guard",
        mode: "deep",
        profile_id: "prof_openai_gpt",
        profile_name: "OpenAI · GPT-5.4",
        protocol: "openai_responses",
        model: "gpt-5.4",
        started_at: new Date(Date.now() - 18_400).toISOString(),
        updated_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        elapsed_ms: 18_400,
        step: 4,
        max_steps: 10,
        cancelled_at_step: 4,
        current_action: "已取消",
        recent_trace: [],
      },
    }),
    app_get_state: () => ({
      active_profile_id: activeId,
      auto_failover: autoFailover,
      profiles: profiles.map(pub),
      recent_history: history.slice(0, 1).map(summary),
      total_history_count: history.length,
    }),
    app_list_profiles: () => ({
      active_profile_id: activeId,
      auto_failover: autoFailover,
      profiles: profiles.map(pub),
    }),
    app_save_profile: (a) => {
      const ts = new Date().toISOString();
      const idx = profiles.findIndex((p) => p.id === a.id);
      if (idx >= 0) {
        const prev = profiles[idx];
        profiles[idx] = {
          ...prev,
          ...a,
          allowed_paths: Array.isArray(a.allowed_paths) ? a.allowed_paths : prev.allowed_paths,
          denied_paths: Array.isArray(a.denied_paths) ? a.denied_paths : prev.denied_paths,
          api_key: a.api_key ? a.api_key : prev.api_key,
          updated_at: ts,
        };
        return { ok: true, created: false, profile: pub(profiles[idx]), active_profile_id: activeId };
      }
      const p: ProfileStored = {
        ...a,
        allowed_paths: Array.isArray(a.allowed_paths) ? a.allowed_paths : [],
        denied_paths: Array.isArray(a.denied_paths) ? a.denied_paths : [],
        id: `prof_${Math.random().toString(16).slice(2, 8)}`,
        api_key: a.api_key ?? "",
        created_at: ts,
        updated_at: ts,
      } as ProfileStored;
      profiles.push(p);
      if (!activeId) activeId = p.id;
      return { ok: true, created: true, profile: pub(p), active_profile_id: activeId };
    },
    app_delete_profile: (a) => {
      profiles = profiles.filter((p) => p.id !== a.id);
      if (activeId === a.id) activeId = profiles[0]?.id ?? null;
      return { ok: true, deleted: true, active_profile_id: activeId };
    },
    app_set_active_profile: (a) => {
      activeId = a.id;
      return { ok: true, active_profile_id: activeId };
    },
    app_set_failover_settings: (a) => {
      autoFailover = Boolean(a.auto_failover);
      return { ok: true, auto_failover: autoFailover };
    },
    app_reorder_profiles: (a) => {
      const ids: string[] = Array.isArray(a.profile_ids) ? a.profile_ids : [];
      const byId = new Map(profiles.map((p) => [p.id, p]));
      const next: ProfileStored[] = [];
      for (const id of ids) {
        const found = byId.get(id);
        if (found && !next.includes(found)) next.push(found);
      }
      for (const p of profiles) {
        if (!next.includes(p)) next.push(p);
      }
      profiles = next;
      return { ok: true, profiles: profiles.map(pub), active_profile_id: activeId };
    },
    app_fetch_models: (a) => {
      if (String(a.base_url).includes("fail")) {
        return { ok: false, endpoint: `${a.base_url}/models`, status_code: 404, latency_ms: 210, models: [], error: "HTTP 404: Not Found" };
      }
      const ids = [
        "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-6-astra", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra",
        "gpt-6.2-sol", "gpt-6.2-astra", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-4-6",
        "claude-sonnet-5", "claude-opus-5", "claude-haiku-4-5-20251001", "kimi-k3", "grok-4.5",
      ];
      return {
        ok: true,
        endpoint: `${String(a.base_url).replace(/\/$/, "")}/models`,
        status_code: 200,
        latency_ms: 286,
        models: ids.map((id) => ({ id, owned_by: id.startsWith("claude") ? "anthropic" : id.startsWith("gpt") ? "openai" : "relay" })),
      };
    },
    app_test_connection: (a) => {
      const p = profiles.find((x) => x.id === a.profile_id);
      const key = a.api_key ?? p?.api_key ?? "";
      const path = a.protocol === "openai_chat" ? "chat/completions" : a.protocol === "anthropic_messages" ? "messages" : "responses";
      const endpoint = `${String(a.base_url).replace(/\/$/, "")}/${path}`;
      if (!key) {
        return { ok: false, endpoint, status_code: 401, latency_ms: 342, model_used: a.model, message: "Connection test failed.", error: "HTTP 401: Invalid API key provided. Please check your key in the dashboard." };
      }
      return { ok: true, endpoint, status_code: 200, latency_ms: 618, model_used: a.model, message: `Connected (${a.protocol} / ${a.model}). Reply: "OK"` };
    },
    app_list_history: (a) => {
      let list = history;
      if (a.verdict) list = list.filter((h) => h.verdict === a.verdict);
      if (a.search) {
        const q = String(a.search).toLowerCase();
        list = list.filter((h) => `${h.intent} ${h.repo_path} ${h.model} ${h.summary}`.toLowerCase().includes(q));
      }
      const off = a.offset ?? 0;
      return { total: list.length, items: list.slice(off, off + (a.limit ?? 50)).map(summary) };
    },
    app_get_history_detail: (a) => {
      const r = history.find((h) => h.id === a.review_id) ?? null;
      return { found: !!r, record: r };
    },
    app_delete_history: (a) => {
      if (a.clear_all) {
        const n = history.length;
        history = [];
        return { ok: true, deleted_count: n };
      }
      const before = history.length;
      if (Array.isArray(a.review_ids)) {
        const drop = new Set(a.review_ids);
        history = history.filter((h) => !drop.has(h.id));
      } else {
        history = history.filter((h) => h.id !== a.review_id);
      }
      return { ok: true, deleted_count: before - history.length };
    },
  };

  return async <T,>(name: string, args: Record<string, unknown> = {}) => {
    const fast = new URLSearchParams(location.search).get("fast") === "1";
    if (!fast) {
      await sleep(name === "app_test_connection" ? 700 : name === "app_fetch_models" ? 450 : 120);
    }
    const h = handlers[name];
    if (!h) throw new Error(`Unknown tool ${name}`);
    return structuredClone(h(args as Record<string, any>)) as T;
  };
}
