import type {
  FindingSeverity,
  JobTraceSummary,
  ProfileStored,
  ReviewDetailRecord,
  ReviewFinding,
  ReviewMode,
  ReviewType,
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
  review_type?: ReviewType;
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

const SYSTEM_PROMPT_PLAN = `You are an independent, pragmatic principal architect reviewing an engineering design, architecture, or implementation plan against the actual codebase.
Your job is to verify assumptions against real code, identify concrete flaws or missing pieces before implementation begins, evaluate trade-offs, and propose sharper design alternatives.

Rules:
1. Verify every architectural claim against actual files in the repository (do NOT assume there is a git diff). ALWAYS include exact repo-relative \`file\` and \`line\` (single integer like \`42\` or range string like \`"42-58"\`) whenever a point references specific code.
2. Severity Calibration for Plan Reviews:
   - "blocking": Concrete design flaws, broken invariants, or impossible assumptions that conflict with the actual codebase and MUST be resolved before implementation.
   - "risk": Real architectural trade-offs, coupling/scaling concerns, migration hazards, or ambiguous boundaries worth deciding upfront.
   - "suggestion": Concrete design improvements, simplifications, cleaner abstractions, or alternative approaches (always explain why it is better in \`detail\` and how to do it in \`suggestion\`).
   - Keep purely defensive "just-in-case" hardening out of \`blocking\`/\`risk\` (put under \`suggestion\` prefixed \`[Defensive] \` unless \`focus\` explicitly requests security hardening).
3. CRITICAL OUTPUT FORMAT: Your FINAL response MUST be ONLY a single valid JSON object (wrapped in \`\`\`json ... \`\`\` or raw JSON) matching this exact schema — do NOT respond with plain prose outside JSON:
{
  "verdict": "lgtm" | "approve_with_notes" | "changes_requested",
  "summary": "1-2 concise sentences summarizing the plan assessment.",
  "findings": [
    {
      "severity": "blocking" | "risk" | "suggestion",
      "title": "Short issue or design proposal title",
      "file": "relative/path/to/file.ts",
      "line": "42-58",
      "detail": "Concrete rationale grounded in the actual codebase (NEVER leave empty).",
      "suggestion": "Actionable design revision or alternative."
    }
  ],
  "markdown_report": "Complete detailed Markdown plan review with verified codebase references, trade-off analysis, and concrete recommendations. Cite exact \`relative/path:line\` in headings."
}`;

const SYSTEM_PROMPT_ADVICE = `You are an independent, pragmatic principal engineer and technical advisor grounded in the actual repository.
Your job is NOT just to find bugs — the user is asking for concrete technical advice, algorithm/performance optimizations, refactoring strategies, or design recommendations based on the real codebase.

Rules:
1. Inspect the actual code, configs, data flows, and experiments in the repository first (do NOT expect a git diff). ALWAYS include exact repo-relative \`file\` and \`line\` (single integer like \`42\` or range string like \`"42-58"\`) so the user can act immediately.
2. Output Structure for Technical Advice & Proposals:
   - "suggestion": Your PRIMARY output — prioritized, concrete, actionable recommendations, algorithm/architecture optimizations, or design options. Every item MUST have a substantive \`detail\` (root cause, bottleneck, or rationale grounded in code) AND a concrete \`suggestion\` (specific implementation approach, expected gain, and trade-offs).
   - "risk": Real constraints, bottlenecks, or subtle caveats in the current implementation that any proposed optimization must respect.
   - "blocking": Use ONLY if you uncover a severe existing correctness bug in the codebase that must be fixed first before optimizations are valid.
   - Return \`"verdict": "approve_with_notes"\` (or \`"lgtm"\` if no blocking bugs exist) — NEVER force \`"changes_requested"\` just because you have optimization suggestions.
3. CRITICAL OUTPUT FORMAT: Your FINAL response MUST be ONLY a single valid JSON object (wrapped in \`\`\`json ... \`\`\` or raw JSON) matching this exact schema — do NOT respond with plain prose outside JSON:
{
  "verdict": "lgtm" | "approve_with_notes" | "changes_requested",
  "summary": "1-2 concise sentences summarizing the core diagnosis and top recommendations.",
  "findings": [
    {
      "severity": "suggestion" | "risk" | "blocking",
      "title": "Short prioritized recommendation or finding title",
      "file": "relative/path/to/file.ts",
      "line": "42-58",
      "detail": "Evidence-backed analysis, bottleneck, or rationale from the repo (NEVER leave empty).",
      "suggestion": "Concrete actionable step, design change, or experiment to try."
    }
  ],
  "markdown_report": "Complete detailed Markdown advisory report with prioritized recommendations, concrete implementation sketches, expected impact, and trade-offs. Cite exact \`relative/path:line\`."
}`;

function buildSystemPrompt(reviewType: ReviewType, mode: ReviewMode): string {
  const base =
    reviewType === "plan"
      ? SYSTEM_PROMPT_PLAN
      : reviewType === "advice"
        ? SYSTEM_PROMPT_ADVICE
        : SYSTEM_PROMPT_BASE;

  if (mode === "quick") {
    return `${base}

All relevant repository excerpts and context are provided in the user prompt. Perform a focused single-pass analysis and output ONLY the final JSON object directly.`;
  }

  const startHint =
    reviewType === "code"
      ? "- Start by inspecting git_diff (use stat_only=true first for large diffs) or reading the specified target files."
      : "- Start by reading the specified target files, or use list_files / grep_search to locate the relevant modules (only use git_diff if uncommitted changes are relevant).";

  return `${base}

You have read-only tools confined to the repository: git_diff, read_file, grep_search, list_files.
Strategy:
${startHint}
- **Batch independent read-only tool calls in parallel within a single turn** (e.g., call read_file on 3–5 related files or combine list_files + grep_search in one turn) to minimize round-trips and explore faster.
- Use read_file and grep_search to verify callers, types, invariants, and bottlenecks. Never repeat the exact same tool call with identical arguments.
- Once you have enough evidence, stop calling tools immediately and output ONLY the final JSON object.`;
}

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
  const reviewType: ReviewType = req.review_type ?? "code";
  const systemPrompt = buildSystemPrompt(reviewType, req.mode);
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
        systemPrompt,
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
            systemPrompt,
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
      const synthesisInstruction =
        reviewType === "advice"
          ? "Exploration phase has ended. Do NOT request any more tools. Based on all code and files you have inspected, synthesize your prioritized, actionable recommendations right now and output ONLY the required final JSON object. Include exact repo-relative `file` and `line` (or `\"start-end\"` range), non-empty `detail` (rationale), and concrete `suggestion` on every item."
          : reviewType === "plan"
            ? "Exploration phase has ended. Do NOT request any more tools. Based on all code and files you have inspected, synthesize your plan review right now and output ONLY the required final JSON object. Include exact repo-relative `file` and `line`, non-empty `detail`, and concrete `suggestion` for design improvements."
            : "Exploration phase has ended. Do NOT request any more tools. Based on all code and diffs you have already inspected, synthesize your verified findings right now and output ONLY the required final JSON object. Remember: include exact repo-relative `file` and `line` (or `\"start-end\"` range) on every finding, and keep defensive/hardening/completeness items strictly in `\"suggestion\"` (prefixed `[Defensive] `) — never inflate them into `\"blocking\"` or `\"risk\"`.";
      messages.push({
        role: "user",
        text: synthesisInstruction,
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
          systemPrompt,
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
  const parsed = parseReviewResponse(finalRawText, reviewType);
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
    review_type: reviewType,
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
    reviewType,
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
  const reviewType: ReviewType = req.review_type ?? "code";
  const intentLabel =
    reviewType === "plan"
      ? "Plan / Design to Review"
      : reviewType === "advice"
        ? "Goal / Advisory Question"
        : "Change Intent";
  const lines = [
    `Repository: ${repoRoot}`,
    `Review Type: ${reviewType}`,
    `${intentLabel}: ${req.intent}`,
  ];
  if (req.focus) lines.push(`Focus Areas: ${req.focus}`);
  if (req.git_ref) lines.push(`Git Ref / Range: ${req.git_ref}`);
  if (req.files && req.files.length > 0) {
    lines.push(`Target Files:\n${req.files.map((f) => `- ${f}`).join("\n")}`);
  }
  const closing =
    reviewType === "advice"
      ? "Please inspect the relevant modules and implementations using the read-only repository tools, and produce prioritized, concrete recommendations in the required structured JSON format."
      : reviewType === "plan"
        ? "Please inspect the relevant codebase architecture and contracts using the read-only repository tools, evaluate the proposed plan against the real code, and produce your structured JSON plan review."
        : "Please inspect the changes using the read-only repository tools, trace relevant call chains and invariants, and produce your final structured JSON review.";
  lines.push("", closing);
  return lines.join("\n");
}

async function collectQuickContext(
  sandbox: RepoSandbox,
  req: CrossReviewRequest,
  signal?: AbortSignal,
): Promise<string> {
  const reviewType: ReviewType = req.review_type ?? "code";
  const sections: string[] = [
    `Repository: ${sandbox.repoRoot}`,
    `Review Type: ${reviewType}`,
    `${reviewType === "advice" ? "Goal / Advisory Question" : reviewType === "plan" ? "Plan / Design to Review" : "Change Intent"}: ${req.intent}`,
  ];
  if (req.focus) sections.push(`Focus Areas: ${req.focus}`);
  if (req.git_ref) sections.push(`Git Ref: ${req.git_ref}`);

  if (reviewType === "code" || req.git_ref) {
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
  } else if (!req.files || req.files.length === 0) {
    try {
      const tree = sandbox.listFiles({ max_depth: 2 });
      sections.push(`\n## Repository Layout\n\`\`\`\n${tree}\n\`\`\``);
    } catch {
      // ignore layout fallback failure
    }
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

export function parseReviewResponse(
  rawText: string,
  reviewType: ReviewType = "code",
): ParsedReview {
  const defaultSev: FindingSeverity =
    reviewType === "advice" ? "suggestion" : "risk";
  const trimmed = (rawText || "").trim();
  const parsedJson = extractBalancedReviewJson(trimmed);

  if (parsedJson) {
    const findings = extractFindingsFromJson(parsedJson, defaultSev);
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

function extractFindingsFromJson(
  obj: Record<string, unknown>,
  defaultSeverity: FindingSeverity = "risk",
): ReviewFinding[] {
  const direct = normalizeFindings(
    obj.findings ?? obj.items ?? obj.issues,
    defaultSeverity,
  );
  if (direct.length > 0) return direct;

  // Support alternate JSON shapes: { blocking: [...], risks: [...], suggestions/recommendations: [...] }
  const out: ReviewFinding[] = [];
  const pushTyped = (arr: unknown, sev: FindingSeverity) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item === "string" && item.trim()) {
        out.push({ severity: sev, title: item.trim().slice(0, 120), detail: item.trim() });
      } else if (item && typeof item === "object") {
        out.push(
          ...normalizeFindings(
            [{ ...(item as Record<string, unknown>), severity: sev }],
            sev,
          ),
        );
      }
    }
  };
  pushTyped(obj.blocking ?? obj.blocking_bugs ?? obj.blockers ?? obj.flaws ?? obj.critical, "blocking");
  pushTyped(obj.risks ?? obj.warnings ?? obj.concerns ?? obj.caveats ?? obj.trade_offs ?? obj.tradeoffs, "risk");
  pushTyped(
    obj.suggestions ??
      obj.recommendations ??
      obj.proposals ??
      obj.ideas ??
      obj.optimizations ??
      obj.improvements ??
      obj.nits,
    "suggestion",
  );
  return out;
}

function classifySectionHeading(headingText: string): FindingSeverity | null {
  const h = headingText.trim().toLowerCase();
  // Only match concise section headings (e.g., "Blocking Bugs", "Risks", "Recommendations"), not long finding titles
  if (h.length > 48) return null;
  if (/^(?:\d+[.)]\s*)?(?:blocking|critical|bugs?|errors?|blockers?|阻塞|严重|高危)(?:\b|[\s/（(：:-]|$)/.test(h)) {
    return "blocking";
  }
  if (/^(?:\d+[.)]\s*)?(?:risks?|warnings?|concerns?|caveats?|trade-?offs?|风险|警告|中危|隐患)(?:\b|[\s/（(：:-]|$)/.test(h)) {
    return "risk";
  }
  if (/^(?:\d+[.)]\s*)?(?:suggestions?|recommendations?|proposals?|optimizations?|improvements?|ideas?|nits?|建议|优化|方案|改进|低危)(?:\b|[\s/（(：:-]|$)/.test(h)) {
    return "suggestion";
  }
  if (/^(?:\d+[.)]\s*)?(?:findings?|issues?|problems?|问题|发现)(?:\b|[\s/（(：:-]|$)/.test(h)) {
    return "risk";
  }
  return null;
}

function parseMarkdownFindings(md: string): ReviewFinding[] {
  if (!md) return [];
  const lines = md.split(/\r?\n/);
  const findings: ReviewFinding[] = [];
  let sectionSeverity: FindingSeverity | null = null;
  let currentBlock: {
    severity: FindingSeverity;
    headingTitle?: string;
    bodyLines: string[];
    listIndent?: number;
  } | null = null;
  let inCodeFence = false;

  const flush = () => {
    if (!currentBlock) return;
    const f = parseMarkdownItem(
      currentBlock.bodyLines.join("\n"),
      currentBlock.severity,
      currentBlock.headingTitle,
    );
    if (f) findings.push(f);
    currentBlock = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      if (currentBlock) currentBlock.bodyLines.push(line);
      continue;
    }
    if (inCodeFence) {
      if (currentBlock) currentBlock.bodyLines.push(line);
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      const hText = heading[2].trim();
      const secSev = classifySectionHeading(hText);
      if (secSev) {
        flush();
        sectionSeverity = secSev;
        continue;
      }
      // Treat ### / #### item headings (e.g. "### [RISK] Title" or "### 1. Title" inside a findings section) as full findings
      const explicitHeadingSev = detectExplicitSeverity(hText);
      if (level >= 3 && (explicitHeadingSev || sectionSeverity)) {
        flush();
        currentBlock = {
          severity: explicitHeadingSev ?? sectionSeverity ?? "risk",
          headingTitle: hText,
          bodyLines: [],
        };
        continue;
      }
      flush();
      sectionSeverity = null;
      continue;
    }

    const itemMatch = /^(\s*)(?:\d+[.)]|[-*+])\s+(.+)$/.exec(line);
    if (itemMatch) {
      const indent = itemMatch[1].length;
      const content = itemMatch[2].trim();
      // Indented sub-bullets belong to the current finding (e.g. "  - Root cause: ...", "  - Suggestion: ...")
      if (
        currentBlock &&
        (currentBlock.headingTitle !== undefined ||
          (currentBlock.listIndent !== undefined && indent >= currentBlock.listIndent + 2))
      ) {
        currentBlock.bodyLines.push(trimmed);
        continue;
      }
      const explicitSev = detectExplicitSeverity(content);
      if (explicitSev || sectionSeverity) {
        flush();
        currentBlock = {
          severity: explicitSev ?? sectionSeverity ?? "risk",
          bodyLines: [content],
          listIndent: indent,
        };
        continue;
      }
    }

    if (currentBlock) {
      if (trimmed) {
        currentBlock.bodyLines.push(trimmed);
      } else if (currentBlock.bodyLines.length > 0) {
        // Preserve paragraph break inside multi-paragraph findings instead of prematurely truncating detail!
        currentBlock.bodyLines.push("");
      }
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
    /(?:^|[\s*[(\[])(?:P3|P4|suggestion|recommendation|proposal|optimization|nit|low|info)(?:\b|[\s*\])·:—-])|(?:建议|优化|方案|低危)/i.test(
      head,
    )
  ) {
    return "suggestion";
  }
  return null;
}

function stripLeadingSeverityTag(text: string): string {
  return text
    .replace(
      /^(?:\d+[.)]\s*)?(?:\[)?(?:P[0-4](?:\s+if\s+confirmed)?|blocking|blocker|risk|suggestion|recommendation|proposal|critical|阻塞|风险|建议|优化|方案)(?:\])?\s*[·:\-—|]*\s*/i,
      "",
    )
    .replace(/[.。]+$/, "")
    .trim();
}

function parseMarkdownItem(
  raw: string,
  severity: FindingSeverity,
  headingTitle?: string,
): ReviewFinding | null {
  const cleaned = raw.trim();
  const fullForLoc = headingTitle ? `${headingTitle}\n${cleaned}` : cleaned;
  if (!cleaned && !headingTitle) return null;

  const extractedLoc = extractLocationFromText(fullForLoc);
  const file = extractedLoc.file;
  const line = extractedLoc.line;

  let title: string;
  let body: string;

  if (headingTitle) {
    title = stripLeadingSeverityTag(
      headingTitle
        .replace(/\s*\(`?[^)`]+`?\)\s*$/, "")
        .replace(/^\*\*|\*\*$/g, "")
        .trim(),
    );
    body = cleaned;
  } else {
    const firstBreak = cleaned.indexOf("\n");
    const firstLine = firstBreak >= 0 ? cleaned.slice(0, firstBreak).trim() : cleaned;
    const restLines = firstBreak >= 0 ? cleaned.slice(firstBreak + 1).trim() : "";

    const boldTitle = /^\*\*([^*]+)\*\*\s*(.*)$/.exec(firstLine);
    if (boldTitle) {
      title = stripLeadingSeverityTag(boldTitle[1]);
      const inlineRest = boldTitle[2].trim();
      body = [inlineRest, restLines].filter(Boolean).join("\n").trim();
    } else {
      const firstSentence = firstLine.split(/(?<=[.。!?])\s+/)[0] || firstLine;
      title = stripLeadingSeverityTag(firstSentence.slice(0, 110));
      body = restLines ? `${firstLine}\n${restLines}` : cleaned;
    }
  }

  // Extract explicit Suggestion / Recommendation / 建议 / 方案 block from body if present
  let detail = body;
  let suggestion: string | undefined;
  const sugMatch =
    /(?:^|\n)\s*(?:[-*+]\s*)?(?:\*\*)?(?:Suggestion|Recommendation|Proposal|Fix|Action|建议|修改建议|优化建议|改进方案)(?:\*\*)?\s*[:：]\s*([\s\S]+)$/i.exec(
      body,
    );
  if (sugMatch) {
    suggestion = sugMatch[1].trim();
    detail = body.slice(0, sugMatch.index).trim();
  }

  if (!detail && suggestion) {
    detail = suggestion;
  }
  if (!detail && title) {
    detail = title;
  }
  if (!title) title = "Finding";

  return { severity, title, file, line, detail, suggestion };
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

function normalizeFindings(
  raw: unknown,
  defaultSeverity: FindingSeverity = "risk",
): ReviewFinding[] {
  if (!Array.isArray(raw)) return [];
  const out: ReviewFinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawSev = String(obj.severity || "").toLowerCase().trim();
    let severity: FindingSeverity = defaultSeverity;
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
      rawSev === "risk" ||
      rawSev === "warning" ||
      rawSev === "warn" ||
      rawSev === "medium" ||
      rawSev === "p2" ||
      rawSev === "风险" ||
      rawSev === "警告"
    ) {
      severity = "risk";
    } else if (
      rawSev === "suggestion" ||
      rawSev === "recommendation" ||
      rawSev === "proposal" ||
      rawSev === "optimization" ||
      rawSev === "improvement" ||
      rawSev === "idea" ||
      rawSev === "info" ||
      rawSev === "nit" ||
      rawSev === "low" ||
      rawSev === "p3" ||
      rawSev === "p4" ||
      rawSev === "建议" ||
      rawSev === "优化" ||
      rawSev === "方案"
    ) {
      severity = "suggestion";
    }

    const title = firstNonEmptyString(
      obj.title,
      obj.heading,
      obj.name,
      obj.topic,
      obj.issue,
      obj.item,
      obj.summary,
    ) || "Finding";
    const suggestion = firstNonEmptyString(
      obj.suggestion,
      obj.recommendation,
      obj.proposal,
      obj.fix,
      obj.action,
      obj.remediation,
      obj.solution,
      obj.mitigation,
      obj.next_step,
      obj.implementation,
    );
    const detail =
      firstNonEmptyString(
        obj.detail,
        obj.details,
        obj.description,
        obj.explanation,
        obj.rationale,
        obj.analysis,
        obj.reason,
        obj.body,
        obj.impact,
        obj.evidence,
        obj.context,
        obj.content,
        obj.problem,
        obj.finding,
      ) ||
      suggestion ||
      "";
    if (!title && !detail) continue;

    const loc = resolveFindingLocation(obj, title, `${detail}\n${suggestion ?? ""}`);

    out.push({
      severity,
      title,
      file: loc.file,
      line: loc.line,
      detail,
      suggestion: suggestion || undefined,
    });
  }
  return out;
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) {
      return v.trim();
    }
    if (Array.isArray(v)) {
      const joined = v
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim())
        .join(" ");
      if (joined) return joined;
    }
  }
  return "";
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
const MAX_COMPACT_ADVISORY_CHARS = 2800;

export function formatCompactReviewText(params: {
  reviewId: string;
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  profileName: string;
  model: string;
  mode: ReviewMode;
  reviewType?: ReviewType;
  turns: number;
  durationMs: number;
  reportPath?: string;
}): string {
  const reviewType: ReviewType = params.reviewType ?? "code";
  const blocking = params.findings.filter((f) => f.severity === "blocking");
  const risks = params.findings.filter((f) => f.severity === "risk");
  const suggestions = params.findings.filter(
    (f) => f.severity === "suggestion",
  );

  const typeSuffix = reviewType === "code" ? "" : ` | type=${reviewType}`;
  // Header metadata is placed at the top so review_id and full report path can NEVER be truncated.
  const headerLines: string[] = [
    `Verdict: ${params.verdict.toUpperCase()} (${blocking.length} blocking, ${risks.length} risk, ${suggestions.length} suggestion)`,
    `Review ID: ${params.reviewId} | Profile: ${params.profileName} (${params.model}) | ${params.mode}${typeSuffix} | ${params.turns} turns | ${(params.durationMs / 1000).toFixed(1)}s`,
  ];
  if (params.reportPath) {
    headerLines.push(
      `Full Report: ${params.reportPath.replace(/\\/g, "/")} (on-demand only; do not read unless needed)`,
    );
  }
  headerLines.push(`Summary: ${cleanCompactLine(params.summary, 240)}`);

  // In plan / advice mode, suggestions ARE primary output — expand them directly instead of collapsing to 1 line!
  const expandSuggestions =
    (reviewType === "advice" || reviewType === "plan") && suggestions.length > 0;
  const suggestionsFooter =
    !expandSuggestions && suggestions.length > 0
      ? `Suggestions: ${suggestions.length} low-priority items (see Full Report if needed)`
      : null;

  if (
    params.verdict === "lgtm" &&
    blocking.length === 0 &&
    risks.length === 0 &&
    !expandSuggestions
  ) {
    if (suggestionsFooter) {
      headerLines.push("", suggestionsFooter);
    }
    return headerLines.join("\n");
  }

  const maxChars =
    reviewType === "code"
      ? MAX_COMPACT_REVIEW_CHARS
      : MAX_COMPACT_ADVISORY_CHARS;
  const headerText = headerLines.join("\n");
  const footerReserve = suggestionsFooter ? suggestionsFooter.length + 2 : 0;
  const bodyBudget = Math.max(
    500,
    maxChars - headerText.length - footerReserve - 4,
  );

  const lines: string[] = [...headerLines];

  type SectionSpec = {
    heading: string;
    items: ReviewFinding[];
    maxItems: number;
    weight: number;
    includeSuggestionAction: boolean;
  };
  const sections: SectionSpec[] = [];
  if (reviewType === "advice") {
    if (suggestions.length > 0) {
      sections.push({
        heading: `Recommendations (${suggestions.length}):`,
        items: suggestions,
        maxItems: 10,
        weight: 0.65,
        includeSuggestionAction: true,
      });
    }
    if (blocking.length > 0) {
      sections.push({
        heading: `Blocking Issues (${blocking.length}):`,
        items: blocking,
        maxItems: 6,
        weight: 0.2,
        includeSuggestionAction: false,
      });
    }
    if (risks.length > 0) {
      sections.push({
        heading: `Risks & Constraints (${risks.length}):`,
        items: risks,
        maxItems: 6,
        weight: 0.15,
        includeSuggestionAction: false,
      });
    }
  } else {
    if (blocking.length > 0) {
      sections.push({
        heading:
          reviewType === "plan"
            ? `Blocking Design Flaws (${blocking.length}):`
            : `Blocking Bugs (${blocking.length}):`,
        items: blocking,
        maxItems: 10,
        weight: 0.55,
        includeSuggestionAction: false,
      });
    }
    if (risks.length > 0) {
      sections.push({
        heading: `Risks (${risks.length}):`,
        items: risks,
        maxItems: 8,
        weight: 0.35,
        includeSuggestionAction: false,
      });
    }
    if (expandSuggestions) {
      sections.push({
        heading: `Design Suggestions (${suggestions.length}):`,
        items: suggestions,
        maxItems: 8,
        weight: 0.3,
        includeSuggestionAction: true,
      });
    }
  }

  const totalWeight = sections.reduce((acc, s) => acc + s.weight, 0) || 1;
  let remainingBudget = bodyBudget;
  for (let idx = 0; idx < sections.length; idx++) {
    const s = sections[idx];
    const remainingWeight = sections
      .slice(idx)
      .reduce((acc, item) => acc + item.weight, 0);
    const share =
      idx === sections.length - 1
        ? remainingBudget
        : Math.max(
            240,
            Math.floor(remainingBudget * (s.weight / (remainingWeight || totalWeight))),
          );
    const rendered = renderFindingSection(
      s.heading,
      s.items,
      s.maxItems,
      share,
      s.includeSuggestionAction,
    );
    lines.push("", ...rendered.lines);
    remainingBudget = Math.max(200, remainingBudget - rendered.usedChars);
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
  includeSuggestionAction = false,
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
    const detail = cleanCompactLine(f.detail, includeSuggestionAction ? 130 : 120);
    const action =
      includeSuggestionAction && f.suggestion
        ? cleanCompactLine(f.suggestion, 100)
        : "";

    let body = "";
    if (detail && detail.toLowerCase() !== title.toLowerCase()) {
      body = detail;
    }
    if (
      action &&
      action.toLowerCase() !== title.toLowerCase() &&
      action.toLowerCase() !== detail.toLowerCase()
    ) {
      body = body ? `${body} -> ${action}` : action;
    }

    const bullet = body ? `- ${loc}${title} — ${body}` : `- ${loc}${title}`;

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
