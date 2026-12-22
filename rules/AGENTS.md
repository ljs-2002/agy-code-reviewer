# Code Reviewer Trigger & Usage Rules

1. **Explicit Invocation Only**: Call the `cross_review` MCP tool **only** when the user explicitly asks an external model to review code, review a design/implementation plan, propose technical/optimization advice, or engage in a multi-round collaborative discussion (for example: "用外部模型帮我核查一下", "做一次交叉审查", "让外部模型审查一下这个方案", "让外部模型给点优化建议", "和外部模型讨论一下这个设计", "run a cross review").
2. **No Automatic Reviews**: **Never** automatically call `cross_review` during normal coding, refactoring, debugging, or after completing routine edits unless the user explicitly requested it in that turn.
3. **Strict Pass-by-Reference (Zero Context Bloat)**:
   - Pass only minimal metadata to `cross_review`:
     - `repo_path`: absolute path to the repository root
     - `intent`: 1-2 concise sentences summarizing the change intent, plan to review, advisory goal, or your discussion reply/counter-proposal
     - Optional `review_type`: `"code"` (default, code/diff bug & risk review), `"plan"` (review a design/architecture/implementation plan), `"advice"` (propose optimization/algorithm/refactoring recommendations), or `"discuss"` (start/continue a multi-round collaborative discussion)
     - Optional `session_id`: existing `ses_...` or prior `rev_...` ID to continue a multi-round debate/follow-up without losing prior conclusions
     - Optional `max_rounds`: round limit (`2..12`) for multi-round discussion (defaults to profile setting, default `6`)
     - Optional `focus`: specific risk areas, metrics, or constraints to prioritize
     - Optional `files`: relative file paths (code files or design/plan docs) to focus on
     - Optional `allowed_paths`: hard repo-relative allowlist (files, dirs, or globs like `"src/**"`, `"*.ts"`) when the user restricts the external model to only inspect specific paths (intersects with the profile's `allowed_paths`)
     - Optional `denied_paths`: hard repo-relative denylist (files, dirs, or globs like `"secrets/"`, `"src/proprietary.py"`) when the user forbids the external model from reading/searching/diffing specific paths (unions with the profile's `denied_paths` and overrides allowlists)
     - Optional `git_ref`: commit range or ref if reviewing historical commits
     - Optional `mode`: `"deep"` (default, multi-turn read-only inspection) or `"quick"` (single-turn fast check)
     - Optional `profile`: profile name or ID if the user requests a specific configured model/provider
   - **Never** paste source code, file contents, or diffs into `intent`, `focus`, or any other parameter of `cross_review`. The MCP server reads diffs and files directly inside its own process.
4. **Async Background Wait (Zero Polling, Auto-Wakeup)**:
   - `cross_review` starts the review asynchronously in the background and returns immediately (`< 1s`) with `status: running`, `job_id`, and `wait_command`.
   - As soon as `cross_review` returns `status: running` with `wait_command`, **immediately** execute that exact `wait_command` using `run_command` with `WaitMsBeforeAsync: 500` (so it runs as a background task).
   - **Never** use `schedule` / timers to poll, and **never** poll in a shell loop or call `manage_task` repeatedly. After launching `wait_command`, briefly tell the user the review has started and **end your turn** so Antigravity automatically wakes you when `wait_job.py` exits.
   - When woken up with the background task's stdout (containing the concise verdict, issue list with `file:line` ranges, `Review ID` or `Session`, and `Full Report`/`Full Transcript` path saved temporarily under `<repo_path>/.code-reviewer/reports/`):
     - For single-round `code`/`plan`/`advice` reviews: **immediately call `show_review_result(review_id=...)`** (or `show_review_result(job_id=...)` if failed/cancelled) so the final card stays permanently visible, then summarize and report the verified findings.
     - **Multi-Round Discussion (`review_type: "discuss"` or continuing via `session_id`)**:
       - Run directly in the main conversation by default (each round returns a ~1500-char compact delta, avoiding duplicate file reads while preserving full chat context). Only delegate to a `self` subagent (`Model: "inherit"`) if the user explicitly asks to isolate main-chat context or for a cold-start standalone topic.
       - **Hybrid Autonomy**: If the external model returns `Status: OPEN` or `NEEDS_REPLY` with `[Technical]` questions/counter-proposals and rounds remain, reply directly via `cross_review(repo_path=..., session_id=..., review_type="discuss", intent="<concise technical response & position>")` + `wait_job.py` without interrupting the user. Do **not** rush or pre-plan convergence in early rounds (especially Round 1–2) while key premises are still being verified or core trade-offs have not been stress-tested — use remaining rounds to verify claims against code, challenge weak assumptions, propose counter-alternatives, and resolve real disagreements. Converge early only when all core issues are genuinely closed and another round adds no value, and converge cleanly on the last 1–2 rounds.
       - **Pause for User Decisions**: If the external model raises any `[Needs User Decision]` question that requires the user's business/product preference, call `show_review_result(session_id=...)`, ask the user concisely, and once answered resume the same `session_id`.
       - **One Clean Summary Card**: Do **not** call `show_review_result` on intermediate auto-continued rounds; call `show_review_result(session_id=...)` once when the discussion converges/finishes (or pauses for user input), then present the converged design and key trade-offs directly to the user.
   - **On-Demand Full Report Reading**: Do **not** read the `Full Report`/`Full Transcript` file automatically after a review/round finishes. Only read it on demand when you need full details/suggestions to fix a specific issue or when the user asks to inspect it.
5. **Pragmatic Triage (Filter Over-Defensive Noise by Default)**:
   - Independently verify each reported `blocking` / `risk` item against the actual codebase and runtime context before recommending or applying code changes.
   - **By default, filter out or downgrade over-defensive findings** (unless the user explicitly asks for defensive hardening or adversarial security auditing in that turn) using first-principles judgment:
     - **No concrete realistic trigger**: hypothetical misuse of trusted internal callers, pathological inputs on self-generated internal files, or speculative future scenarios;
     - **Mismatched threat model or scale**: importing untrusted-web/multi-tenant security paranoia, exotic environment assumptions, or extra audit completeness beyond the project's actual trust boundary and contract;
     - **Redundant or out-of-scope hardening**: layering secondary checks over already-strong invariants/verifications, broad `try/except` wrappers that mask errors over fail-fast behavior, or blaming upstream library native behavior outside the change.
   - Focus your report and proposed fixes strictly on **verified, real bugs, high-signal risks, and (for `plan`/`advice` modes) constructive design/optimization recommendations** (always citing their `file:line`). Do not blindly add defensive boilerplate; if over-defensive items were filtered out, briefly note it in 1 line (e.g., "已默认忽略 N 条过度防御性建议，可在完整报告中查看").
6. **Configuration & Secrets**: Never ask the user to paste API keys into chat. If no review profile is configured or the user wants to manage profiles, models, proxies, or full reports, guide them to open the **Code Reviewer** UI (via `open_code_reviewer`, the sidebar entry, or the side-pane `+` menu).
