# Code Reviewer — Frontend / Backend UI Contract

This document defines the exact contract between the `code-reviewer` MCP Server backend and the MCP App frontend (`ui/`), intended for handoff to frontend UI development and styling.

---

## 1. MCP App Entrypoints, Resource & Runtime Constraints

- **UI Resource URI**: `ui://code-reviewer/app.html`
- **MIME Type**: `text/html;profile=mcp-app`
- **Resource `_meta`**: `{ "ui": { "prefersBorder": false } }`
- **Host Entrypoints** (declared on `open_code_reviewer`):
  - `global` (left sidebar full-page view, title: `"Code Reviewer"`)
  - `aux_pane` (side-pane `+` menu & tab, title: `"Code Reviewer"`)
- **Inline Entrypoint** (declared on `cross_review`):
  - Renders inline in conversation with compact `structuredContent` (`view: "review_result"`, `review_id`, summary counts).
- **SDK**: `@modelcontextprotocol/ext-apps` (or `@modelcontextprotocol/ext-apps/react`).
  - **CRITICAL**: Register `app.ontoolinput`, `app.ontoolresult`, and `app.onhostcontextchanged` **before** calling `await app.connect()`.
  - Persist edits eagerly via `app.callServerTool()` (Antigravity does not send `ui/resource-teardown`).
  - Do NOT rely on `localStorage`, `IndexedDB`, or cookies (isolated per-view origin).
  - Do NOT load external CDN scripts/fonts/CSS (`default-src 'none'` CSP; everything must be bundled into `dist/ui.html`).
  - Check `app.getHostCapabilities()` before calling `sendMessage` or `updateModelContext` (absent in `global` full-page views).
- **Host Theme CSS Variables** (apply via `applyDocumentTheme` & `applyHostStyleVariables`, always with fallbacks):
  - `--color-background-{primary,secondary,tertiary,inverse,disabled,info,danger,success,warning}`
  - `--color-text-{primary,secondary,tertiary,inverse,info,danger,success,warning,disabled}`
  - `--color-border-{primary,secondary,inverse,info,danger,success,warning}`
  - `--color-ring-{primary,info,danger,success,warning}`
  - `--font-sans`

---

## 2. Build & Iteration Commands

Project root: `<repo-root>`
Installed global plugin path: `~/.gemini/config/plugins/code-reviewer`

| Command | Purpose |
| --- | --- |
| `npm run dev:ui` | Vite dev server for rapid local layout work |
| `npm run build:ui` | Builds single-file HTML bundle via Vite + `vite-plugin-singlefile` (`dist/index.html`) |
| `npm run build:server` | Bundles MCP server via esbuild (`dist/server.cjs`) |
| `npm run sync` | Copies `dist/index.html` -> `dist/ui.html` and deploys plugin files to `~/.gemini/config/plugins/code-reviewer` |
| `npm run build` | Full pipeline: `build:server` + `build:ui` + `sync` |
| `npm run typecheck` | Type-checks both `tsconfig.server.json` and `tsconfig.ui.json` |
| `npm test` | Runs unit tests + full stdio MCP E2E tests |

**Fast UI Iteration**:
1. Edit files under `ui/src/`.
2. Run `npm run build:ui && npm run sync` (no server restart needed — Antigravity re-reads `ui://code-reviewer/app.html` on every view open!).
3. Alternatively, set `CODE_REVIEWER_APP_HTML` in the server env to point directly at a built HTML file.

---

## 3. Shared Enums & Value Semantics

### `ApiProtocol`
| Value | Endpoint Appended (Normalized) | Auth Header |
| --- | --- | --- |
| `"openai_chat"` | `.../v1/chat/completions` (or `.../chat/completions` if `base_url` ends with `/v1` etc.) | `Authorization: Bearer <key>` |
| `"openai_responses"` | `.../v1/responses` (or `.../responses` if `base_url` ends with `/v1` etc.; sends `store: false`, supports SSE fallback) | `Authorization: Bearer <key>` |
| `"anthropic_messages"` | `.../v1/messages` (or `.../messages` if `base_url` ends with `/v1` etc.) | `x-api-key: <key>`, `anthropic-version: 2023-06-01` |

> URL Normalization Note: Custom relay prefixes such as `https://api.example-relay.dev/codex/v1`, `https://api.example-relay.dev/coding/v1`, `https://api.example-relay.dev/coding`, or bare hosts like `https://api.anthropic.com` are automatically normalized.

### `ReasoningEffort`
`"default" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`
- `"default"` / `"off"`: Omits reasoning/thinking fields completely (safe for non-reasoning models & strict relays).
- `"minimal" | "low" | "medium" | "high" | "xhigh" | "max"`:
  - `openai_chat`: sends `reasoning_effort` + `max_completion_tokens` (auto-falls back to `max_tokens` if rejected).
  - `openai_responses`: sends `reasoning: { effort }`.
  - `anthropic_messages`: sends `thinking: { type: "enabled", budget_tokens }` using `thinking_budget_tokens` if set (min 1024), otherwise mapped (`minimal=2048`, `low=4096`, `medium=10240`, `high=20480`, `xhigh=32768`, `max=49152`), and guarantees `max_tokens > budget_tokens`.

### `fast_mode` (`boolean`)
- `false` (default): omits fast/tier parameters.
- `true`:
  - `openai_chat` / `openai_responses`: sends `service_tier: "priority"`.
  - `anthropic_messages`: sends `speed: "fast"` and `anthropic-beta: fast-mode-2026-02-01`.

### `ProxyMode`
| Value | Behavior |
| --- | --- |
| `"system"` | Default. Follows `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` (respects `NO_PROXY`). |
| `"direct"` | Forces direct connection; explicitly ignores all proxy env vars. |
| `"custom"` | Uses `proxy_url` (`http://`, `https://`, `socks5://`, or `socks5h://`). |

### `ReviewMode`
- `"deep"` (default): Multi-turn read-only Mini-Agent (`git_diff`, `read_file`, `grep_search`, `list_files`), max turns from profile (`default: 8`, range `1..20`).
- `"quick"`: Single-turn fast review over local diff + target files.

### `ReviewVerdict`
- `"lgtm"`
- `"approve_with_notes"`
- `"changes_requested"`

### `FindingSeverity`
- `"blocking"`
- `"risk"`
- `"suggestion"`

---

## 4. `ontoolresult` Payloads (Host -> App)

### From `open_code_reviewer`
```json
{
  "view": "profiles | history | review",
  "review_id": "rev_20261206173000_a1b2c3 | null"
}
```
Note: Entrypoint launches (`global` sidebar or `aux_pane` `+` menu) call `open_code_reviewer` with `{}` -> `{ "view": "profiles", "review_id": null }`.

### From `cross_review` (inline conversation view — async immediate return)
`cross_review` starts the background job and immediately returns (`< 1s`) with `status: "running"`:
```json
{
  "view": "review_result",
  "status": "running",
  "job_id": "job_7f3a9c21e4",
  "model": "gpt-5.6-sol",
  "profile_name": "Krill OpenAI",
  "mode": "deep",
  "step": 0,
  "max_steps": 8,
  "current_action": "正在初始化审查任务…",
  "started_at": "2026-12-06T09:30:00.000Z",
  "elapsed_ms": 0,
  "recent_trace": []
}
```
The inline card polls `get_job_progress({ job_id })` immediately on mount/reload and every 2 seconds until `status` becomes `"done"`, `"failed"`, or `"cancelled"`, then seamlessly transitions in-place to the final card state. When `status === "done"`, clicking "查看完整报告" calls `app_get_history_detail({ review_id })`.

### App-Only Background Job Tools (`visibility: ["app"]`)
- **`get_job_progress({ job_id })`** -> `{ found: boolean, job: JobProgressRecord | null }`
  - Returns live `status` (`"running" | "done" | "failed" | "cancelled"`), `step`, `max_steps`, `current_action`, `elapsed_ms`, `recent_trace`, and upon completion `review_id`, `verdict`, `summary`, `blocking_count`, `risk_count`, `suggestion_count`, `turns`, `duration_ms` (or `error_title` / `error` / `cancelled_at_step`).
- **`cancel_job({ job_id })`** -> `{ ok: boolean, job: JobProgressRecord | null, error?: string }`
  - Immediately aborts the in-flight streaming HTTP request & review loop and persists `status: "cancelled"` to `${PLUGIN_DATA}/jobs/<job_id>.json`.

---

## 5. App-Only Tools Reference (`visibility: ["app"]`)

All tools below are hidden from the AGY model and callable only from the MCP App via `app.callServerTool({ name, arguments })`.
Every tool returns its JSON object in **both** `result.structuredContent` and `JSON.parse(result.content[0].text)`.

**API Key Security Guarantee**:
- Raw API keys are stored only in `${PLUGIN_DATA}/config.json` (mode `0600`).
- No tool ever returns a raw `api_key`. Responses only contain `api_key_masked` (e.g. `"sk-a...9z12"`) and `has_api_key: boolean`.
- When editing an existing profile via `app_save_profile`, passing `api_key` as `undefined`, `""`, or the masked string preserves the stored key unchanged.
- In `app_fetch_models` and `app_test_connection`, passing `profile_id` with empty/omitted `api_key` automatically uses that profile's stored key while still letting you override unsaved form fields (`base_url`, `protocol`, `model`, `proxy_mode`, `proxy_url`, `fast_mode`, `custom_headers`).

---

### 5.1 `app_get_state`
Bootstrap call to hydrate the entire UI in one round-trip.

**Input Schema**:
```json
{
  "type": "object",
  "properties": {
    "history_limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 30 }
  }
}
```

**Output**:
```json
{
  "active_profile_id": "prof_a1b2c3d4e5f6 | null",
  "profiles": [ /* ProfilePublic[] */ ],
  "recent_history": [ /* ReviewSummaryRecord[] */ ],
  "total_history_count": 12
}
```

---

### 5.2 `app_list_profiles`
List all profiles (masked) and the active profile ID.

**Input Schema**: `{}`

**Output**:
```json
{
  "active_profile_id": "prof_a1b2c3d4e5f6 | null",
  "profiles": [
    {
      "id": "prof_a1b2c3d4e5f6",
      "name": "Krill OpenAI",
      "protocol": "openai_responses",
      "base_url": "https://api.example-relay.dev/codex/v1",
      "api_key_masked": "sk-k...89ab",
      "has_api_key": true,
      "model": "gpt-5.6-sol",
      "reasoning_effort": "high",
      "thinking_budget_tokens": null,
      "fast_mode": false,
      "proxy_mode": "system",
      "proxy_url": "",
      "max_tokens": 4096,
      "timeout_ms": 120000,
      "max_turns": 8,
      "custom_headers": {},
      "created_at": "2026-12-06T09:00:00.000Z",
      "updated_at": "2026-12-06T09:00:00.000Z"
    }
  ]
}
```

---

### 5.3 `app_save_profile`
Create a new profile (omit `id`) or update an existing profile (provide `id`).

**Input Schema**:
```json
{
  "type": "object",
  "required": ["name", "protocol", "base_url"],
  "properties": {
    "id": { "type": "string", "description": "Omit to create; pass existing ID to update." },
    "name": { "type": "string", "minLength": 1, "maxLength": 100 },
    "protocol": { "enum": ["openai_chat", "openai_responses", "anthropic_messages"] },
    "base_url": { "type": "string", "minLength": 1, "maxLength": 500 },
    "api_key": { "type": "string", "maxLength": 500, "description": "Leave empty/omitted when editing to keep existing key." },
    "model": { "type": "string", "maxLength": 200, "default": "" },
    "reasoning_effort": { "enum": ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"], "default": "default" },
    "thinking_budget_tokens": { "type": ["integer", "null"], "minimum": 1024, "maximum": 128000 },
    "fast_mode": { "type": "boolean", "default": false },
    "proxy_mode": { "enum": ["system", "direct", "custom"], "default": "system" },
    "proxy_url": { "type": "string", "maxLength": 500, "description": "Required when proxy_mode is 'custom'." },
    "max_tokens": { "type": "integer", "minimum": 256, "maximum": 128000 },
    "timeout_ms": { "type": "integer", "minimum": 5000, "maximum": 600000 },
    "max_turns": { "type": "integer", "minimum": 1, "maximum": 20 },
    "custom_headers": { "type": "object", "additionalProperties": { "type": "string" } },
    "set_active": { "type": "boolean" }
  }
}
```

**Output (Success)**:
```json
{
  "ok": true,
  "created": true,
  "profile": { /* ProfilePublic */ },
  "active_profile_id": "prof_a1b2c3d4e5f6"
}
```

**Output (Validation Error, `isError: true`)**:
```json
{
  "ok": false,
  "error": "proxy_url is required when proxy_mode is 'custom'."
}
```

---

### 5.4 `app_delete_profile`
Delete a profile by ID. If active, `active_profile_id` automatically falls back to the next remaining profile or `null`.

**Input Schema**:
```json
{
  "type": "object",
  "required": ["id"],
  "properties": { "id": { "type": "string", "minLength": 1 } }
}
```

**Output**:
```json
{
  "ok": true,
  "deleted": true,
  "active_profile_id": "prof_other | null"
}
```

---

### 5.5 `app_set_active_profile`
Switch the active profile used by `cross_review` when no `profile` override is specified.

**Input Schema**:
```json
{
  "type": "object",
  "required": ["id"],
  "properties": { "id": { "type": "string", "minLength": 1 } }
}
```

**Output**:
```json
{
  "ok": true,
  "active_profile_id": "prof_a1b2c3d4e5f6"
}
```

---

### 5.6 `app_fetch_models`
Fetch available model IDs from `/v1/models` (auto-normalized for custom base paths and compatible with `{ data: [...] }`, `{ models: [...] }`, and array responses; auto-retries Bearer/x-api-key auth on 401/403).

**Input Schema**:
```json
{
  "type": "object",
  "properties": {
    "profile_id": { "type": "string" },
    "protocol": { "enum": ["openai_chat", "openai_responses", "anthropic_messages"] },
    "base_url": { "type": "string" },
    "api_key": { "type": "string" },
    "proxy_mode": { "enum": ["system", "direct", "custom"] },
    "proxy_url": { "type": "string" },
    "timeout_ms": { "type": "integer", "minimum": 5000, "maximum": 120000 },
    "custom_headers": { "type": "object", "additionalProperties": { "type": "string" } }
  }
}
```

**Output**:
```json
{
  "ok": true,
  "endpoint": "https://api.example-relay.dev/codex/v1/models",
  "status_code": 200,
  "latency_ms": 312,
  "models": [
    { "id": "gpt-5.6-sol", "owned_by": "openai", "display_name": "GPT-5.6 Sol" }
  ],
  "error": "optional error message when ok is false"
}
```

---

### 5.7 `app_test_connection`
Test end-to-end connectivity, auth, proxy, and model validity. Sends a tiny inference ping when `model` is set, or checks `/v1/models` if `model` is blank.

**Input Schema**:
```json
{
  "type": "object",
  "properties": {
    "profile_id": { "type": "string" },
    "protocol": { "enum": ["openai_chat", "openai_responses", "anthropic_messages"] },
    "base_url": { "type": "string" },
    "api_key": { "type": "string" },
    "model": { "type": "string" },
    "fast_mode": { "type": "boolean" },
    "proxy_mode": { "enum": ["system", "direct", "custom"] },
    "proxy_url": { "type": "string" },
    "timeout_ms": { "type": "integer", "minimum": 5000, "maximum": 120000 },
    "custom_headers": { "type": "object", "additionalProperties": { "type": "string" } }
  }
}
```

**Output**:
```json
{
  "ok": true,
  "endpoint": "https://api.example-relay.dev/codex/v1/responses",
  "status_code": 200,
  "latency_ms": 640,
  "model_used": "gpt-5.6-sol",
  "message": "Connected (openai_responses / gpt-5.6-sol). Reply: \"OK\"",
  "error": "optional detailed error message when ok is false"
}
```

---

### 5.8 `app_list_history`
List saved review summaries sorted newest-first, with optional pagination, verdict filter, and text search.

**Input Schema**:
```json
{
  "type": "object",
  "properties": {
    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 },
    "offset": { "type": "integer", "minimum": 0, "default": 0 },
    "verdict": { "enum": ["lgtm", "approve_with_notes", "changes_requested"] },
    "search": { "type": "string", "maxLength": 200 }
  }
}
```

**Output**:
```json
{
  "total": 12,
  "items": [
    {
      "id": "rev_20261206173000_a1b2c3",
      "created_at": "2026-12-06T09:30:00.000Z",
      "repo_path": "/workspace/acme-payments-api",
      "intent": "Fix race condition in session token refresh",
      "focus": "concurrency and error paths",
      "git_ref": "HEAD~1..HEAD",
      "files": ["src/auth.ts"],
      "mode": "deep",
      "profile_id": "prof_a1b2c3d4e5f6",
      "profile_name": "Krill OpenAI",
      "protocol": "openai_responses",
      "model": "gpt-5.6-sol",
      "verdict": "changes_requested",
      "summary": "Found one blocking lock-release bug on error path.",
      "blocking_count": 1,
      "risk_count": 1,
      "suggestion_count": 0,
      "turns": 4,
      "duration_ms": 8420,
      "usage": { "input_tokens": 5200, "output_tokens": 850, "total_tokens": 6050 }
    }
  ]
}
```

---

### 5.9 `app_get_history_detail`
Load a complete saved review report (findings array, full Markdown report, compact text, and deep-mode tool call trace).

**Input Schema**:
```json
{
  "type": "object",
  "required": ["review_id"],
  "properties": {
    "review_id": { "type": "string", "minLength": 1 }
  }
}
```

**Output**:
```json
{
  "found": true,
  "record": {
    /* all ReviewSummaryRecord fields plus: */
    "findings": [
      {
        "severity": "blocking",
        "title": "Refresh lock leaked on HTTP 500",
        "file": "src/auth.ts",
        "line": 84,
        "detail": "refreshInFlight is only cleared on success, deadlocking subsequent callers on failure.",
        "suggestion": "Clear refreshInFlight inside a finally block."
      }
    ],
    "full_markdown": "# Code Review ...",
    "compact_text": "Verdict: CHANGES_REQUESTED ...",
    "tool_trace": [
      {
        "turn": 1,
        "tool": "git_diff",
        "args": { "stat_only": true },
        "ok": true,
        "bytes": 512,
        "duration_ms": 42
      }
    ]
  }
}
```

---

### 5.10 `app_delete_history`
Delete a single review record by `review_id` or clear all saved history.

**Input Schema**:
```json
{
  "type": "object",
  "properties": {
    "review_id": { "type": "string" },
    "clear_all": { "type": "boolean" }
  }
}
```

**Output**:
```json
{
  "ok": true,
  "deleted_count": 1
}
```

---

## 6. Frontend Implementation (v1.1)

### Source layout
| Path | Role |
| --- | --- |
| `ui/src/App.tsx` | Bootstraps `App` from ext-apps, registers handlers before `connect()`, routes between the shell (`open_code_reviewer`) and the inline card (`cross_review`) |
| `ui/src/lib/bridge.ts` | `ToolCaller`, `unwrapToolResult` (throws on `isError`), host theme/style/font application |
| `ui/src/lib/meta.ts` | Protocol labels, Base URL presets, effort/fast wire hints, verdict & severity metadata |
| `ui/src/lib/devMock.ts` | **Dev only** in-memory backend (tree-shaken from production) |
| `ui/src/views/ProfilesView.tsx` | Profile list + editor (connection, model picker, reasoning, network, exploration budget, custom headers, test result) |
| `ui/src/views/HistoryView.tsx` | Search / verdict filter / paging / clear-all + detail pane |
| `ui/src/views/ReviewDetail.tsx` | Verdict hero, meta grid, findings / full Markdown report / tool trace tabs |
| `ui/src/views/InlineReview.tsx` | Compact conversation card with expandable full report |
| `ui/src/components/*` | Primitives (Button, Segmented, Switch, Badge, Toast, ConfirmButton…), `ModelPicker`, safe `Markdown` renderer (no `innerHTML`) |
| `ui/src/styles.css` | Design tokens mapped onto host CSS variables with `light-dark()` fallbacks |

### Layout rules
- Width ≥ 820px → two-pane split (sticky list sidebar + detail/editor, max 760px content).
- Width < 820px (`aux_pane` 360–480px) → drill-in stack (list → editor/detail with back button).
- Fine-grained responsiveness uses CSS container queries on `.editor` and `.detail`.
- Destructive actions use a two-step inline confirm (no `window.confirm`, which sandboxed frames block).

### Dev preview (outside Antigravity)
`npm run dev:ui` then open `http://localhost:5173/` with query params:
`?theme=light|dark`, `&width=400` (simulate side pane), `&tab=history`, `&mode=review` (inline card).
The mock backend activates only when the page is not framed **and** `import.meta.env.DEV` is true.
