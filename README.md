<div align="center">
  <img src="assets/logo.svg" width="56" height="56" alt="agy-code-reviewer logo" />
  <h1>agy-code-reviewer</h1>
  <p>
    <strong>Independent cross-model code review plugin for Google Antigravity — zero main-chat context bloat.</strong>
  </p>
  <p>
    <a href="README.md"><strong>English</strong></a> &nbsp;|&nbsp; <a href="README.zh-CN.md">简体中文</a>
  </p>
  <p>
    <a href="https://github.com/ljs-2002/agy-code-reviewer/actions/workflows/ci.yml"><img src="https://github.com/ljs-2002/agy-code-reviewer/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/Antigravity-Global_Plugin-111827?style=flat-square" alt="Antigravity Plugin" />
    <img src="https://img.shields.io/badge/MCP_App-Interactive_UI-2563eb?style=flat-square" alt="MCP App" />
    <img src="https://img.shields.io/badge/version-1.8.0-10b981?style=flat-square" alt="Version 1.8.0" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="Node 20+" />
    <img src="https://img.shields.io/badge/license-MIT-6b7280?style=flat-square" alt="MIT License" />
  </p>
</div>

---

**`agy-code-reviewer`** gives Google Antigravity (AGY) a dedicated, independent second-opinion reviewer powered by any external LLM API — **OpenAI Chat Completions**, **OpenAI Responses API**, **Anthropic Messages API**, or OpenAI/Anthropic-compatible relays & domestic providers.

Instead of pasting huge diffs into your main conversation, AGY passes only a lightweight reference (`repo_path` + 1–2 sentence `intent`). The plugin's local MCP server runs an isolated read-only review agent in the background, streams responses over SSE with automatic network retry, writes the full readable Markdown report into `<repo>/.code-reviewer/reports/` (git-ignored), and returns only a concise verdict + `file:line` issue list back to AGY.

<div align="center">
  <img src="assets/screenshot-inline-running.png" width="700" alt="Live background cross-review progress card" />
  <br /><br />
  <img src="assets/screenshot-inline-result.png" width="700" alt="Persistent inline cross-review result card" />
</div>

---

## Key Features

- **Strict Pass-by-Reference (Zero Context Bloat)**: Source code and diffs never enter your main AGY conversation. Only the concise verdict, `file:line` issue list, `Review ID`, and on-demand local report path are returned.
- **Four Collaboration Modes (`code` / `plan` / `advice` / `discuss`)**:
  - `code` *(default)*: Code/diff bug & risk review.
  - `plan`: Architecture, RFC, or implementation plan review grounded in the actual codebase.
  - `advice`: Open-ended optimization, algorithm, or refactoring recommendations with concrete `[file:line]` proposals expanded directly in chat.
  - `discuss` *(+ universal `session_id` follow-up)*: Turn-based **multi-round two-way discussion** between AGY and the external model (configurable round cap, default 6 rounds, explicit countdown on both sides, cross-round verified codebase memory via `codebase_notes` + recent-round full analysis retention + `mtime:size` file-change freshness guard so Round 2+ stops re-reading unchanged files, `[Technical]` vs `[Needs User Decision]` open questions, single evolving `.md` transcript, and a threaded **Discussion Timeline** tab in UI). You can also continue *any* prior `code`/`plan`/`advice` review into a debate via `session_id`.
- **Deep & Quick Review Modes**:
  - `deep` *(default)*: Multi-turn read-only Mini-Agent inside the MCP server equipped with 5 repo-sandboxed tools (`git_diff`, `read_files`, `read_file`, `grep_search`, `list_files`) plus a strict `submit_review` final-submission tool. Features batch file/range reads (`read_files`, up to 10 items / 96 KB, 800 lines per single read), multi-query `grep_search` with `context_lines`, Turn 1 local prefetch (diff + layout/target files), automatic non-Git workspace detection (omits `git_diff` and guides direct file inspection), parallel tool dispatch, provider prompt caching (`prompt_cache_key` / `cache_control` with automatic 400 fallback + `cached_input_tokens` telemetry), `parallel_tool_calls: true`, automatic 1-turn schema repair fallback on drifted outputs, duplicate-call loop guard, and a dedicated final synthesis turn.
  - `quick`: Single-turn fast review over the local diff and target files.
- **File Access Control (`allowed_paths` / `denied_paths`)**: Enforce hard allowlist/denylist rules (relative files, dirs, or globs like `src/**`, `secrets/`, `*.csv`) in **both** Profile Settings and per-call `cross_review` arguments. Deny overrides allow; per-call allowlists intersect with profile allowlists (least privilege) across `read_file`, `grep_search`, `list_files`, and `git_diff` (including `--stat` and `status --short`).
- **Flexible Exploration Budgets**: 5 per-profile presets — **Light** (10 turns / 3m), **Standard** (25 turns / 6m), **Deep** (50 turns / 12m), **Unlimited** (unlimited turns / 20m), and **Custom**.
- **Async Background Execution + Persistent Result Card**: Returns in `< 1s` with live progress polling and instant cancel, wakes AGY automatically on completion via `wait_job.py` (zero polling loops), and pins the final verdict card in chat via `show_review_result`.
- **Automatic Retry & Stream Reconnect**: Built-in `5s → 10s → 15s` exponential backoff on transient TLS drops, mid-stream SSE disconnects, and HTTP `429 / 5xx` gateway errors — without losing prior exploration turns.
- **Automatic Profile Failover**: Toggle each API profile enabled/disabled (all enabled by default) and set priority order in Settings. When the default source fails twice (timeout, network error, 5xx/429, HTTP 402/quota/balance exhausted, or auth failure), requests automatically route to the next enabled backup profile (carrying over sanitized cross-protocol tool context in `deep` mode) and promote the healthy winner to the default active profile.
- **Pragmatic Signal-to-Noise Calibration**: Dual-layer first-principles calibration separates real bugs (`blocking` / `risk`) from optional `[Defensive]` guardrails (`suggestion`), keeping LGTM reviews clean while preserving every detail on demand.
- **Project-Local Full Reports & Zero Git Pollution**: Saves readable full Markdown reports (with structured `Findings & Locations`) to `<repo>/.code-reviewer/reports/<review_id>.md` alongside a self-ignoring `.gitignore` (`*`). Supports 1-click card cleanup, multi-select batch delete, and clear-all (automatically removing empty `.code-reviewer/` folders).
- **Private App-Only Settings & Multi-Protocol Proxy**: Manage multiple API profiles, fetch `/models`, test connections, configure reasoning/thinking effort & Fast mode, and choose `system` / `direct` / `custom` (`http://`, `https://`, `socks5://`) proxies inside the embedded MCP App UI. All credentials stay strictly in `visibility: ["app"]` tools and never reach the model.

---

## UI Showcase

### Review History, Findings & Discussion Timeline
Inspect past reviews and multi-round discussion sessions across repositories, copy exact `file:line` ranges with one click, switch between structured **Findings**, threaded **Discussion Timeline (N rounds)**, **Full Report** (with paired issue-to-path index), and **Tool Trace**, or batch-delete old reports and temporary files.

<div align="center">
  <img src="assets/screenshot-history.png" width="960" alt="Code Reviewer history and report detail view" />
</div>

### Multi-Protocol API Profiles, Exploration & Discussion Budgets
Configure OpenAI Chat, OpenAI Responses, or Anthropic Messages endpoints, reasoning effort, Fast mode, exploration budgets, default multi-round discussion cap (`2–12` rounds), and custom HTTP/SOCKS5 proxies with live model fetching and connection testing.

<div align="center">
  <img src="assets/screenshot-profiles.png" width="960" alt="Code Reviewer API profile settings view" />
</div>

---

## Architecture

```mermaid
flowchart LR
  U["User in Antigravity Chat"] -->|"Explicit review / discuss prompt"| AGY["Antigravity Agent"]
  AGY -->|"cross_review(repo_path, intent, review_type, session_id)"| MCP["Local MCP Server (Node.js)"]
  MCP -->|"<1s status: running + wait_command"| AGY
  AGY -.->|"Background wait_job.py"| MCP
  MCP -->|"Read-only sandbox: git_diff / read_file / grep / list"| REPO["Target Git Repository"]
  MCP <-->|"SSE Stream + Auto-Retry"| LLM["External LLM API"]
  MCP -->|"Full / Evolving .md report (git-ignored)"| REPORT["<repo>/.code-reviewer/reports/*.md"]
  MCP -->|"Compact verdict / round delta + Open Questions"| AGY
  AGY -.->|"Auto-continue technical turns (session_id)"| MCP
  AGY -->|"show_review_result(review_id / session_id)"| CARD["Persistent Inline Result Card"]
```

---

## Installation

### Prerequisites

- **Node.js 20+** (`node` in `PATH`) — runs the self-contained MCP server bundle (`dist/server.cjs`, no `node_modules` needed at runtime)
- **Python 3** (`python` on Windows, `python3` on macOS/Linux) — runs the lightweight stdlib-only `wait_job.py` sentinel

### Option 1: Install from Release Zip *(Recommended, Zero Build)*

1. Download `code-reviewer-v1.8.0.zip` from [GitHub Releases](https://github.com/ljs-2002/agy-code-reviewer/releases).
2. Extract the `code-reviewer/` folder into Antigravity's global plugins directory:
   - **Windows**: `C:\Users\<YourName>\.gemini\config\plugins\code-reviewer\`
   - **macOS / Linux**: `~/.gemini/config/plugins/code-reviewer/`
   - Make sure `plugin.json`, `mcp_config.json`, `dist/server.cjs`, `dist/ui.html`, and `wait_job.py` sit directly inside that `code-reviewer/` directory.
3. Restart Antigravity (or refresh MCP Servers).
4. Open **Code Reviewer** from the Antigravity sidebar or side-pane `+` menu, add an external API profile, test connection, and set it active.

### Option 2: Build & Install from Source

```bash
git clone https://github.com/ljs-2002/agy-code-reviewer.git
cd agy-code-reviewer
npm install
npm run build
```

`npm run build` bundles the MCP server (`dist/server.cjs`) and single-file React MCP App (`dist/ui.html`), and automatically syncs all 9 distributable files into `~/.gemini/config/plugins/code-reviewer/`.

---

## Usage

By design (`rules/AGENTS.md`), **`agy-code-reviewer` never triggers automatically** during routine coding — it runs only when you explicitly ask for an external review, design advice, or multi-round discussion:

| Goal | Example Prompt |
| :--- | :--- |
| **Deep Code Review** *(default)* | `"Run a cross review on my current changes"` / `"用外部模型帮我做一次交叉审查"` |
| **Plan / Architecture Review** | `"Ask the external model to review this implementation plan against the codebase"` |
| **Optimization / Tech Advice** | `"Ask the external model to inspect src/trainer.py and propose optimization ideas"` |
| **Multi-Round Co-Design** | `"Discuss this method's design with the external model until you converge (up to 6 rounds)"` |
| **Follow-Up on Any Review** | `"Continue debating rev_... with the external model — push back on finding #2"` |
| **Targeted Focus** | `"Run a cross review focusing on concurrency, error paths, and edge cases"` |
| **Specific Files** | `"Cross-review src/auth/session.ts and src/api/client.ts with the external model"` |
| **Restricted File Access** | `"Run a deep cross review allowing only src/** and denying secrets/ and *.local.json"` |
| **Git Commit Range** | `"Run an external cross review on HEAD~2..HEAD"` |
| **Quick Single-Turn Check** | `"Run a quick cross review on my current diff"` |
| **Specific Profile** | `"Use the Anthropic profile to run a deep cross review"` |
| **Open Configuration / History UI** | `"Open the Code Reviewer panel"` *(or click Code Reviewer in sidebar / `+` menu)* |

---

## Privacy & Security Model

| Storage Location | Contents | Shared / Committed? |
| :--- | :--- | :---: |
| `~/.gemini/antigravity/plugin_data/code-reviewer/` | `config.json` (API keys, proxy credentials, mode `0600`), `history/*.json`, `jobs/*.json` | Never |
| `<repo>/.code-reviewer/reports/*.md` | Temporary full Markdown reports + auto-generated `.gitignore` (`*`) | Auto-ignored by Git & cleanable in 1 click |
| `~/.gemini/config/plugins/code-reviewer/` | Stateless plugin binaries & UI bundle only | Safe to zip & share |

- **Sandboxed Repo Tools**: Blocks `.git` metadata (case-insensitive & canonical path checks), scrubs `GIT_*` env / hooks / external diff drivers, strips `.env` / `.pem` / `.key` / credential files from `read_file`, `grep_search`, and `git_diff` hunks, and strips giant base64 images from `.ipynb` notebooks.
- **Credential Hygiene**: Changing a profile's `base_url` origin rejects reusing saved API keys or sensitive headers; secrets are redacted from diagnostics and job error messages.

---

## Development & Release

```bash
npm run typecheck   # TypeScript check for server & UI
npm run dev:ui      # Launch standalone UI preview with built-in mock backend
npm run build       # Build dist/server.cjs + dist/ui.html and sync to local AGY plugins
npm test            # Run full async MCP E2E & security regression suite (14 suites)
npm run pack        # Build, sync, and create release/code-reviewer-v<version>.zip
```

Tagging a release (`git tag v1.8.0 && git push origin v1.8.0`) triggers `.github/workflows/release.yml` to typecheck, build, test, checksum, and publish the ready-to-install zip automatically.

See [UI_CONTRACT.md](UI_CONTRACT.md) for the MCP tool & UI bridge contract.

---

## License

[MIT](LICENSE)
