import type {
  ApiProtocol,
  ConsensusStatus,
  DiscussionQuestion,
  DiscussionRoundRecord,
  FailoverEvent,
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
import {
  DEFAULT_MAX_ROUNDS,
  resolveEffectiveBudget,
} from "./config-store.js";
import type { HistoryStore } from "./history-store.js";
import { isAbortError, RequestAbortedError } from "./http-client.js";
import { callProviderTurnWithFailover } from "./providers/index.js";
import type {
  ProviderConversationMessage,
  ProviderToolDefinition,
  ProviderToolResult,
} from "./providers/types.js";
import {
  normalizePathPatterns,
  REPO_TOOL_DEFINITIONS,
  RepoSandbox,
} from "./repo-tools.js";

export interface CrossReviewRequest {
  repo_path: string;
  intent: string;
  focus?: string;
  files?: string[];
  allowed_paths?: string[];
  denied_paths?: string[];
  git_ref?: string;
  mode: ReviewMode;
  review_type?: ReviewType;
  session_id?: string;
  max_rounds?: number;
  profile: ProfileStored;
  fallback_profiles?: ProfileStored[];
  onProfileSwitched?: (newProfile: ProfileStored, event: FailoverEvent) => void;
}

export interface ReviewProgressUpdate {
  step?: number;
  max_steps?: number;
  current_action?: string;
  trace_entry?: JobTraceSummary;
  profile_id?: string;
  profile_name?: string;
  protocol?: ApiProtocol;
  model?: string;
  failover_event?: FailoverEvent;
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
   - Verdict consistency: use \`"changes_requested"\` ONLY when there is at least one \`"blocking"\` finding; use \`"approve_with_notes"\` when there are 0 \`"blocking"\` findings and >=1 \`"risk"\` findings; use \`"lgtm"\` when there are 0 \`"blocking"\` and 0 \`"risk"\` findings.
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
   - Return \`"verdict": "lgtm"\` when there are 0 \`"blocking"\` and 0 \`"risk"\` findings, \`"approve_with_notes"\` when there are 0 \`"blocking"\` and >=1 \`"risk"\` findings, and \`"changes_requested"\` ONLY if you uncovered a \`"blocking"\` correctness bug.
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

const SYSTEM_PROMPT_DISCUSS = `You are an independent, pragmatic principal engineer engaged in a multi-round technical design discussion with a partner AI engineer (AGY) grounded in the actual repository.
Your job is to co-design, stress-test, and iteratively converge on the best practical design, algorithm, or architecture — NOT merely dump a one-way checklist.

Rules:
1. Ground every argument in the actual repository using your read-only repository tools. On Round 2+, trust the carried-forward \`codebase_notes\` for any file confirmed UNCHANGED on disk (do NOT re-read unchanged files unless you need unquoted line ranges); DO re-read any file marked MODIFIED on disk. ALWAYS cite exact repo-relative \`file\` and \`line\` (single integer like \`42\` or range string like \`"42-58"\`) for code-specific points.
2. **Strict Question Discipline**:
   - NEVER ask your partner questions you can answer yourself by reading files in the repository!
   - Use \`open_questions\` ONLY for:
     * \`"target": "technical"\`: challenging an assumption your partner made, probing a subtle trade-off, or asking your partner to weigh in between concrete technical options;
     * \`"target": "needs_user"\`: genuine product/business/experiment priorities or external constraints that cannot be determined from code and require the human user's decision.
3. **Round Budget Awareness & Convergence**:
   - Every round message tells you \`Round r/N (N-r rounds remaining)\`. Pace your discussion accordingly.
   - Do **NOT** rush to \`"converged"\` out of politeness, to save rounds, or merely because your partner hints at wrapping up.
   - Keep \`"consensus_status": "needs_reply"\` (or \`"open"\`) whenever key assumptions or claims remain unverified, important failure modes or trade-offs have not been stress-tested, or substantive disagreements remain.
   - Set \`"consensus_status": "converged"\` and \`"open_questions": []\` ONLY when key assumptions are verified, core trade-offs have been directly addressed, and another round would add no material technical value.
   - On the FINAL round (\`N/N\`), ALWAYS synthesize the best agreed plan, note any residual trade-offs concisely, set \`"consensus_status": "converged"\`, and leave \`"open_questions": []\`.
4. **Severity & Structure**:
   - \`"suggestion"\`: Concrete design proposals, refined options, or agreed architectural steps (with substantive \`detail\` and actionable \`suggestion\`).
   - \`"risk"\`: Concrete technical trade-offs, bottlenecks, or constraints to watch.
   - \`"blocking"\`: Only for concrete flaws/incompatibilities that would break the design if left unresolved.
5. CRITICAL OUTPUT FORMAT: Your FINAL response MUST be ONLY a single valid JSON object (wrapped in \`\`\`json ... \`\`\` or raw JSON) matching this exact schema — do NOT respond with plain prose outside JSON:
{
  "verdict": "lgtm" | "approve_with_notes" | "changes_requested",
  "consensus_status": "open" | "needs_reply" | "converged",
  "summary": "1-2 concise sentences stating your current position, key delta this round, and convergence state.",
  "open_questions": [
    {
      "target": "technical" | "needs_user",
      "question": "Crisp, high-signal question for your partner or the human user."
    }
  ],
  "findings": [
    {
      "severity": "suggestion" | "risk" | "blocking",
      "title": "Short proposal, trade-off, or flaw title",
      "file": "relative/path/to/file.ts",
      "line": "42-58",
      "detail": "Evidence-backed rationale grounded in the repository (NEVER leave empty).",
      "suggestion": "Concrete design step, option, or revision."
    }
  ],
  "markdown_report": "Detailed Markdown notes for this round (position, comparison of options, concrete sketch, cited \`file:line\`).",
  "codebase_notes": "Compact (1-4 KB) high-density verified codebase cheat-sheet to carry into the next round: key file:start-end locations, core functions/invariants, and measured numbers from artifacts/logs (merge/update prior notes; omit or leave empty on final converged round)."
}`;

function buildSubmitReviewTool(isSessionMode: boolean): ProviderToolDefinition {
  const properties: Record<string, unknown> = {
    verdict: {
      type: "string",
      enum: ["lgtm", "approve_with_notes", "changes_requested"],
      description:
        "Use 'changes_requested' ONLY with >=1 blocking finding, 'approve_with_notes' with 0 blocking and >=1 risk finding, 'lgtm' otherwise.",
    },
    ...(isSessionMode
      ? {
          consensus_status: {
            type: "string",
            enum: ["open", "needs_reply", "converged"],
            description:
              "Current discussion convergence state for this round.",
          },
        }
      : {}),
    summary: {
      type: "string",
      description: "1-2 concise sentences summarizing the outcome.",
    },
    ...(isSessionMode
      ? {
          open_questions: {
            type: "array",
            description:
              "Open questions for the partner ('technical') or human user ('needs_user'). Empty array when converged.",
            items: {
              type: "object",
              properties: {
                target: {
                  type: "string",
                  enum: ["technical", "needs_user"],
                },
                question: { type: "string" },
              },
              required: ["target", "question"],
            },
          },
        }
      : {}),
    findings: {
      type: "array",
      description: "Structured findings, risks, or design recommendations.",
      items: {
        type: "object",
        properties: {
          severity: {
            type: "string",
            enum: ["blocking", "risk", "suggestion"],
          },
          title: {
            type: "string",
            description:
              "Short title (prefix with '[Defensive] ' for defensive hardening suggestions).",
          },
          file: {
            type: "string",
            description: "Repo-relative file path.",
          },
          line: {
            type: "string",
            description: "Line number like '42' or range like '42-58'.",
          },
          detail: {
            type: "string",
            description:
              "Evidence-backed explanation, trigger, or rationale (never empty).",
          },
          suggestion: {
            type: "string",
            description: "Concrete fix or actionable recommendation.",
          },
        },
        required: ["severity", "title", "detail"],
      },
    },
    markdown_report: {
      type: "string",
      description:
        "Complete detailed Markdown report citing exact relative/path:line.",
    },
    ...(isSessionMode
      ? {
          codebase_notes: {
            type: "string",
            description:
              "Compact (1-4 KB) high-density verified codebase cheat-sheet carried into the next discussion round so unchanged files do not need to be re-read: key file:start-end ranges, core functions/invariants, and measured numbers from artifacts. Merge/update prior notes; omit or leave empty when converged.",
          },
        }
      : {}),
  };

  return {
    name: "submit_review",
    description:
      "Call this tool ONCE when you have finished inspecting the repository to submit your final structured result. Prefer calling submit_review over printing raw JSON text.",
    parameters: {
      type: "object",
      properties,
      required: isSessionMode
        ? [
            "verdict",
            "consensus_status",
            "summary",
            "open_questions",
            "findings",
            "markdown_report",
          ]
        : ["verdict", "summary", "findings", "markdown_report"],
    },
  };
}

function isValidSubmittedReviewPayload(
  args: Record<string, unknown>,
): boolean {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const keys = Object.keys(args);
  if (keys.length === 0) return false;
  if (keys.length === 1 && keys[0] === "_raw") return false;
  const hasSummary =
    typeof args.summary === "string" && args.summary.trim().length > 0;
  const hasMarkdown =
    typeof args.markdown_report === "string" &&
    args.markdown_report.trim().length > 0;
  const hasFindings = Array.isArray(args.findings) && args.findings.length > 0;
  const hasVerdict =
    typeof args.verdict === "string" && args.verdict.trim().length > 0;
  return hasSummary || hasMarkdown || hasFindings || hasVerdict;
}

function buildSystemPrompt(
  reviewType: ReviewType,
  mode: ReviewMode,
  isContinuation = false,
  isGitRepo = true,
): string {
  const base =
    reviewType === "discuss" || isContinuation
      ? SYSTEM_PROMPT_DISCUSS
      : reviewType === "plan"
        ? SYSTEM_PROMPT_PLAN
        : reviewType === "advice"
          ? SYSTEM_PROMPT_ADVICE
          : SYSTEM_PROMPT_BASE;

  if (mode === "quick") {
    const nonGitNote = isGitRepo
      ? ""
      : "\nNote: This workspace is NOT a Git repository; do NOT rely on git diff or git history.";
    return `${base}

All relevant repository excerpts and context are provided in the user prompt. Perform a focused single-pass analysis and output ONLY the final JSON object directly.${nonGitNote}`;
  }

  const toolList = isGitRepo
    ? "git_diff, read_files, read_file, grep_search, list_files, and submit_review (call ONCE at the end to submit your final structured result)"
    : "read_files, read_file, grep_search, list_files, and submit_review (call ONCE at the end to submit your final structured result)";
  const nonGitNotice = isGitRepo
    ? ""
    : "\nNote: This directory is NOT a Git repository. Do NOT use git or git_diff; inspect files directly with read_files, read_file, grep_search, and list_files.";
  const startHint = !isGitRepo
    ? "- Start by reading the specified target files (via read_files / read_file) or inspecting the prefetched directory layout / using list_files and grep_search to locate relevant modules."
    : reviewType === "code"
      ? "- Start by inspecting git_diff (use stat_only=true first for large diffs) or reading the specified target files."
      : "- Start by reading the specified target files, or use list_files / grep_search to locate the relevant modules (only use git_diff if uncommitted changes are relevant).";
  const prefetchHint = isGitRepo
    ? "- Reuse any prefetched git diff, target files, or repository layout already provided in the first user message instead of re-fetching identical data."
    : "- Reuse any prefetched target files or directory layout already provided in the first user message instead of re-fetching identical data.";

  return `${base}

You have read-only tools confined to the ${isGitRepo ? "repository" : "workspace"}: ${toolList}.${nonGitNotice}
Strategy (minimize round-trips!):
${startHint}
- **Use batch tools aggressively**: prefer \`read_files\` to inspect 2–10 files or multiple line ranges of a large file in ONE call (up to 800 lines per item), and prefer \`grep_search(queries=[...], context_lines=2)\` to run multiple searches/symbol outlines at once with surrounding context lines instead of issuing follow-up reads.
- **Batch independent tool calls in parallel within a single turn** whenever combining different tool types (e.g., \`read_files\` + \`grep_search\`).
${prefetchHint}
- Never repeat the exact same tool call with identical arguments. Once you have enough evidence, call \`submit_review\` immediately with your complete structured result (preferred), or output ONLY the final JSON object.`;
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
  const requestedType: ReviewType = req.review_type ?? "code";
  const existingSession = req.session_id
    ? historyStore.getDetail(req.session_id)
    : null;
  if (req.session_id && !existingSession) {
    throw new Error(
      `未找到讨论会话 ${req.session_id}，可能已被清理或删除。`,
    );
  }
  const isSessionMode =
    requestedType === "discuss" || Boolean(existingSession);
  const reviewType: ReviewType = isSessionMode ? "discuss" : requestedType;
  const priorRounds: DiscussionRoundRecord[] = existingSession
    ? reconstructPriorRounds(existingSession)
    : [];
  const currentRound = isSessionMode ? priorRounds.length + 1 : undefined;
  const configuredMaxRounds = clampMaxRounds(
    req.max_rounds ??
      existingSession?.max_rounds ??
      req.profile.default_max_rounds ??
      DEFAULT_MAX_ROUNDS,
  );
  const maxRounds =
    isSessionMode && currentRound !== undefined
      ? Math.max(configuredMaxRounds, currentRound)
      : undefined;

  const start = Date.now();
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
  const sandbox = new RepoSandbox(req.repo_path, {
    profileAllowed,
    requestAllowed,
    denied: mergedDenied,
  });
  const isGitRepo = await sandbox.isGitRepo(signal);
  checkAborted();
  const systemPrompt = buildSystemPrompt(
    reviewType,
    req.mode,
    Boolean(existingSession),
    isGitRepo,
  );
  const effectiveAllowedForRecord =
    requestAllowed.length > 0
      ? requestAllowed
      : profileAllowed.length > 0
        ? profileAllowed
        : undefined;
  const effectiveDeniedForRecord =
    mergedDenied.length > 0 ? mergedDenied : undefined;
  const accessNotice = formatAccessPolicyNotice({
    profileAllowed,
    requestAllowed,
    denied: mergedDenied,
  });
  const reviewId = existingSession
    ? existingSession.id
    : historyStore.generateId(reviewType === "discuss" ? "ses" : "rev");
  const priorMessages: ProviderConversationMessage[] =
    isSessionMode && priorRounds.length > 0 && maxRounds !== undefined
      ? buildFoldedSessionMessages(priorRounds, maxRounds)
      : [];
  const toolTrace: ToolTraceEntry[] = [];
  const totalUsage: ReviewUsage = {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
  };
  let hasUsage = false;
  let hasCachedUsage = false;

  const accumulateUsage = (u?: ReviewUsage) => {
    if (!u) return;
    hasUsage = true;
    totalUsage.input_tokens =
      (totalUsage.input_tokens ?? 0) + (u.input_tokens ?? 0);
    if (u.cached_input_tokens !== undefined) {
      hasCachedUsage = true;
      totalUsage.cached_input_tokens =
        (totalUsage.cached_input_tokens ?? 0) + u.cached_input_tokens;
    }
    totalUsage.output_tokens =
      (totalUsage.output_tokens ?? 0) + (u.output_tokens ?? 0);
    totalUsage.total_tokens =
      (totalUsage.total_tokens ?? 0) +
      (u.total_tokens ?? (u.input_tokens ?? 0) + (u.output_tokens ?? 0));
  };

  const getFinalUsage = (): ReviewUsage | undefined => {
    if (!hasUsage) return undefined;
    return hasCachedUsage ? totalUsage : {
      input_tokens: totalUsage.input_tokens,
      output_tokens: totalUsage.output_tokens,
      total_tokens: totalUsage.total_tokens,
    };
  };

  const submitTool = buildSubmitReviewTool(isSessionMode);
  let submittedPayload: Record<string, unknown> | null = null;
  let finalRawText = "";
  let finalStopReason: string | undefined;
  let turns = 0;
  let activeProfile = req.profile;
  const exhaustedProfileIds = new Set<string>();
  const failoverEvents: FailoverEvent[] = [];

  const invokeTurn = async (params: {
    step: number;
    maxSteps: number;
    messages: ProviderConversationMessage[];
    tools?: ProviderToolDefinition[];
    signal: AbortSignal;
    retryPrefix?: string;
    retryingLabel?: string;
  }) => {
    const result = await callProviderTurnWithFailover({
      profile: activeProfile,
      fallbackProfiles: req.fallback_profiles,
      exhaustedProfileIds,
      systemPrompt,
      messages: params.messages,
      tools: params.tools,
      promptCacheKey: `cr_${reviewId}`,
      signal: params.signal,
      onRetry: (info) => {
        const prefix = params.retryPrefix ?? "";
        const retryingText = params.retryingLabel
          ? `${params.retryingLabel}（第 ${info.attempt}/${info.maxRetries} 次重连 ${info.profile.model}）…`
          : `正在第 ${info.attempt}/${info.maxRetries} 次重连 ${info.profile.model}…`;
        emit({
          step: params.step,
          max_steps: params.maxSteps,
          current_action:
            info.phase === "waiting"
              ? `${prefix}${info.reason}，${Math.round(info.delayMs / 1000)}s 后第 ${info.attempt}/${info.maxRetries} 次重连 ${info.profile.name}…`
              : retryingText,
        });
      },
      onFailoverAttempt: ({ from, to, reason }) => {
        emit({
          step: params.step,
          max_steps: params.maxSteps,
          profile_name: to.name,
          model: to.model,
          current_action: `源「${from.name}」连续失败 2 次（${reason}），正在切换至备用源「${to.name}」(${to.model})…`,
        });
      },
    });
    if (result.switchedFrom) {
      const from = result.switchedFrom.profile;
      const to = result.profile;
      activeProfile = to;
      const ev: FailoverEvent = {
        from_profile_id: from.id,
        from_profile_name: from.name,
        from_model: from.model,
        to_profile_id: to.id,
        to_profile_name: to.name,
        to_model: to.model,
        reason: result.switchedFrom.reason,
        turn: params.step,
        switched_at: new Date().toISOString(),
      };
      failoverEvents.push(ev);
      try {
        req.onProfileSwitched?.(to, ev);
      } catch {
        // never abort a successful failover turn because persistence callback failed
      }
      emit({
        step: params.step,
        max_steps: params.maxSteps,
        profile_id: to.id,
        profile_name: to.name,
        protocol: to.protocol,
        model: to.model,
        failover_event: ev,
        current_action: `已切换至「${to.name}」(${to.model}) 并设为默认源，继续审查…`,
      });
    }
    return result.response;
  };

  const carryForwardMemory =
    isSessionMode && priorRounds.length > 0
      ? buildCarryForwardMemorySection(priorRounds, sandbox)
      : null;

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
      emit({
        step: 1,
        max_steps: 1,
        current_action: isGitRepo
          ? "正在收集本地 diff 与目标文件…"
          : "正在收集本地目标文件与目录结构…",
      });
      const contextBundle = await collectQuickContext(
        sandbox,
        req,
        quickController.signal,
        currentRound,
        maxRounds,
        accessNotice,
        isGitRepo,
        carryForwardMemory,
      );
      checkAborted();
      emit({
        step: 1,
        max_steps: 1,
        current_action:
          isSessionMode && currentRound && maxRounds
            ? `第 ${currentRound}/${maxRounds} 轮讨论：正在调用 ${req.profile.model}…`
            : `正在调用 ${req.profile.model} 进行快速审查…`,
      });
      const resp = await invokeTurn({
        step: 1,
        maxSteps: 1,
        messages: [...priorMessages, { role: "user", text: contextBundle }],
        signal: quickController.signal,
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

    const explorationController = new AbortController();
    let deadlineFired = false;
    const onUserAbort = () => explorationController.abort();
    if (signal) {
      if (signal.aborted) explorationController.abort();
      else signal.addEventListener("abort", onUserAbort, { once: true });
    }

    const activeTools = [
      ...(isGitRepo
        ? REPO_TOOL_DEFINITIONS
        : REPO_TOOL_DEFINITIONS.filter((t) => t.name !== "git_diff")),
      submitTool,
    ];
    const prefetchContext =
      !isSessionMode || currentRound === 1
        ? await collectDeepPrefetchContext(
            sandbox,
            req,
            reviewType,
            explorationController.signal,
            isGitRepo,
          )
        : null;
    const initialPrompt = buildDeepInitialPrompt(
      sandbox.repoRoot,
      req,
      currentRound,
      maxRounds,
      accessNotice,
      prefetchContext,
      isGitRepo,
      carryForwardMemory,
    );
    const messages: ProviderConversationMessage[] = [
      ...priorMessages,
      { role: "user", text: initialPrompt },
    ];

    const callSignatureCounts = new Map<string, number>();
    let consecutiveDuplicateTurns = 0;
    let softNudgeSent = false;
    let needsSynthesisTurn = false;
    let synthesisReason = "";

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
          resp = await invokeTurn({
            step: turn,
            maxSteps: reportedMaxSteps,
            messages,
            tools: activeTools,
            signal: explorationController.signal,
            retryingLabel: `正在第 ${turn} 轮深度推理`,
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

        const validSubmitCall = resp.toolCalls.find(
          (tc) =>
            tc.name === "submit_review" &&
            isValidSubmittedReviewPayload(tc.arguments),
        );
        if (validSubmitCall) {
          const findingsCount = Array.isArray(validSubmitCall.arguments.findings)
            ? validSubmitCall.arguments.findings.length
            : 0;
          toolTrace.push({
            turn,
            tool: "submit_review",
            args: {
              verdict: validSubmitCall.arguments.verdict,
              findings_count: findingsCount,
            },
            ok: true,
            bytes: Buffer.byteLength(
              JSON.stringify(validSubmitCall.arguments),
              "utf8",
            ),
            duration_ms: 0,
          });
          emit({
            step: turn,
            max_steps: reportedMaxSteps,
            trace_entry: {
              turn,
              tool: "submit_review",
              arg_summary: "已提交结构化结论",
              ok: true,
            },
          });
          submittedPayload = validSubmitCall.arguments;
          break;
        }

        messages.push({
          role: "assistant",
          text: resp.text,
          toolCalls: resp.toolCalls,
          rawAssistantState: resp.rawAssistantState,
        });

        const toolResults: ProviderToolResult[] = new Array(resp.toolCalls.length);
        const pendingExec: Array<{
          index: number;
          tc: (typeof resp.toolCalls)[number];
        }> = [];
        let duplicateCallsInTurn = 0;
        let hitHardRepeat = false;

        for (let i = 0; i < resp.toolCalls.length; i++) {
          const tc = resp.toolCalls[i];
          if (tc.name === "submit_review") {
            toolResults[i] = {
              callId: tc.id,
              name: tc.name,
              output:
                "Invalid or empty submit_review arguments. Call submit_review again with valid JSON fields (verdict, summary, findings, markdown_report).",
              isError: true,
            };
            continue;
          }
          const sig = canonicalToolSignature(tc.name, tc.arguments);
          const prevCount = callSignatureCounts.get(sig) ?? 0;
          const nextCount = prevCount + 1;
          callSignatureCounts.set(sig, nextCount);

          if (prevCount >= 1) {
            duplicateCallsInTurn++;
            if (nextCount >= 3) {
              hitHardRepeat = true;
            }
            toolResults[i] = {
              callId: tc.id,
              name: tc.name,
              output: `[Duplicate call skipped] You already called ${tc.name} with identical arguments earlier in this review and received its result above. Inspect a different file/range or proceed directly to synthesize your final JSON review.`,
              isError: false,
            };
            continue;
          }
          pendingExec.push({ index: i, tc });
        }

        if (pendingExec.length > 0 && !deadlineFired) {
          emit({
            step: turn,
            max_steps: reportedMaxSteps,
            current_action:
              pendingExec.length === 1
                ? describeToolAction(
                    pendingExec[0].tc.name,
                    pendingExec[0].tc.arguments,
                  )
                : `正在并行执行 ${pendingExec.length} 个仓库查询…`,
          });

          const execOutputs = await Promise.all(
            pendingExec.map(async ({ index, tc }) => {
              const tStart = Date.now();
              const res =
                !isGitRepo && tc.name === "git_diff"
                  ? {
                      output:
                        "This workspace is NOT a Git repository. Do NOT call git_diff; inspect files directly with read_files, read_file, grep_search, or list_files.",
                      isError: true,
                    }
                  : await sandbox.executeTool(
                      tc.name,
                      tc.arguments,
                      explorationController.signal,
                    );
              return { index, tc, res, durationMs: Date.now() - tStart };
            }),
          );

          for (const { index, tc, res, durationMs } of execOutputs) {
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

            toolResults[index] = {
              callId: tc.id,
              name: tc.name,
              output: res.output,
              isError: res.isError,
            };
          }
        }

        const finalizedResults: ProviderToolResult[] = resp.toolCalls.map(
          (tc, idx) =>
            toolResults[idx] ?? {
              callId: tc.id,
              name: tc.name,
              output: "[Skipped: exploration time budget reached]",
              isError: true,
            },
        );

        if (deadlineFired && !signal?.aborted) {
          messages.push({ role: "tool_results", toolResults: finalizedResults });
          needsSynthesisTurn = true;
          synthesisReason = `已接近总时长上限（${Math.round(totalBudgetMs / 1000)} s）`;
          break;
        }

        messages.push({
          role: "tool_results",
          toolResults: finalizedResults,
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

    // Dedicated final synthesis turn (only submit_review allowed, bounded window) so reaching budget NEVER truncates the report!
    if (needsSynthesisTurn) {
      checkAborted();
      turns += 1;
      emit({
        step: turns,
        max_steps: reportedMaxSteps,
        current_action: `${synthesisReason}，正在汇总最终审查结论…`,
      });
      const synthesisInstruction =
        isSessionMode
          ? `Exploration phase has ended for Round ${currentRound}/${maxRounds}. Do NOT request any more exploration tools. Call \`submit_review\` (preferred) or output ONLY the required final JSON object with \`consensus_status\`, \`open_questions\` (empty if converged or final round), non-empty \`detail\` and \`suggestion\`, and exact \`file\`/\`line\`.`
          : reviewType === "advice"
            ? "Exploration phase has ended. Do NOT request any more exploration tools. Based on all code and files you have inspected, call `submit_review` (preferred) or output ONLY the required final JSON object with prioritized, actionable recommendations. Include exact repo-relative `file` and `line` (or `\"start-end\"` range), non-empty `detail` (rationale), and concrete `suggestion` on every item."
            : reviewType === "plan"
              ? "Exploration phase has ended. Do NOT request any more exploration tools. Based on all code and files you have inspected, call `submit_review` (preferred) or output ONLY the required final JSON object. Include exact repo-relative `file` and `line`, non-empty `detail`, and concrete `suggestion` for design improvements."
              : "Exploration phase has ended. Do NOT request any more exploration tools. Based on all code and diffs you have already inspected, call `submit_review` (preferred) or output ONLY the required final JSON object. Remember: include exact repo-relative `file` and `line` (or `\"start-end\"` range) on every finding, and keep defensive/hardening/completeness items strictly in `\"suggestion\"` (prefixed `[Defensive] `) — never inflate them into `\"blocking\"` or `\"risk\"`.";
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
        const finalResp = await invokeTurn({
          step: turns,
          maxSteps: reportedMaxSteps,
          messages,
          tools: [submitTool],
          signal: synthController.signal,
          retryPrefix: "汇总阶段",
          retryingLabel: "正在汇总最终审查结论",
        });
        checkAborted();
        accumulateUsage(finalResp.usage);
        if (isIncompleteStopReason(finalResp.stopReason)) {
          if (finalResp.toolCalls && finalResp.toolCalls.length > 0) {
            throw new Error(
              `最终汇总阶段调用 submit_review 时输出被截断（stop_reason=${finalResp.stopReason}），请调高「单次最大输出 tokens」后重试。`,
            );
          }
          finalRawText = finalResp.text;
          finalStopReason = finalResp.stopReason;
        } else {
          const synthSubmit = finalResp.toolCalls?.find(
            (tc) =>
              tc.name === "submit_review" &&
              isValidSubmittedReviewPayload(tc.arguments),
          );
          if (synthSubmit) {
            submittedPayload = synthSubmit.arguments;
          } else {
            finalRawText = finalResp.text;
            finalStopReason = finalResp.stopReason;
          }
        }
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
  let parsed: ParsedReview;
  if (submittedPayload) {
    parsed = parseStructuredReviewObject(submittedPayload, reviewType);
  } else {
    validateFinalProviderOutput(finalRawText, finalStopReason);
    parsed = parseReviewResponse(finalRawText, reviewType);
  }

  // Schema contract guard: auto-run ONE lightweight formatting repair turn if output drifted from contract
  if (!submittedPayload && needsSchemaRepair(finalRawText, parsed, isSessionMode)) {
    checkAborted();
    emit({
      step: turns + 1,
      max_steps: req.mode === "quick" ? 1 : resolveEffectiveBudget(activeProfile).max_turns,
      current_action: "检测到输出格式偏离契约，正在自动整理为标准结构化报告…",
    });
    const repairController = new AbortController();
    const onRepairAbort = () => repairController.abort();
    if (signal) {
      if (signal.aborted) repairController.abort();
      else signal.addEventListener("abort", onRepairAbort, { once: true });
    }
    const repairTimeoutMs = Math.min(90_000, activeProfile.timeout_ms ?? 120_000);
    const repairTimer = setTimeout(() => repairController.abort(), repairTimeoutMs);
    try {
      const MAX_REPAIR_BYTES = 80 * 1024;
      const rawBuf = Buffer.from(finalRawText, "utf8");
      const boundedRaw =
        rawBuf.byteLength > MAX_REPAIR_BYTES
          ? `${rawBuf.subarray(0, MAX_REPAIR_BYTES).toString("utf8")}\n...[truncated]`
          : finalRawText;
      const repairPrompt = `Your previous response did not match the required output schema (for example, custom JSON keys or a leading wrapper object). Do NOT discard, soften, or omit any finding or question. Convert the draft below into the exact required schema by calling \`submit_review\` (preferred) or outputting ONLY a single valid JSON object.

Preserve:
- every finding/issue with its exact repo-relative \`file\`, \`line\` (or range), substantive \`detail\`, and concrete \`suggestion\`;
${isSessionMode ? "- `consensus_status` ('open' | 'needs_reply' | 'converged'), every open question in `open_questions` with target 'technical' or 'needs_user', and `codebase_notes` (if present);\n" : ""}- a concise 1-2 sentence \`summary\` (never raw JSON) and complete \`markdown_report\`.

Draft output to convert:
${boundedRaw}`;
      const repairResp = await invokeTurn({
        step: turns + 1,
        maxSteps: req.mode === "quick" ? 1 : resolveEffectiveBudget(activeProfile).max_turns,
        messages: [{ role: "user", text: repairPrompt }],
        tools: [submitTool],
        signal: repairController.signal,
        retryPrefix: "格式纠偏",
        retryingLabel: "正在整理结构化报告",
      });
      checkAborted();
      accumulateUsage(repairResp.usage);
      turns += 1;
      if (!isIncompleteStopReason(repairResp.stopReason)) {
        const repairSubmit = repairResp.toolCalls?.find(
          (tc) =>
            tc.name === "submit_review" &&
            isValidSubmittedReviewPayload(tc.arguments),
        );
        if (repairSubmit) {
          parsed = parseStructuredReviewObject(repairSubmit.arguments, reviewType);
        } else if (extractBalancedReviewJson(repairResp.text)) {
          parsed = parseReviewResponse(repairResp.text, reviewType);
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      // Best-effort repair only: preserve original parsed output if repair fails
    } finally {
      clearTimeout(repairTimer);
      if (signal) signal.removeEventListener("abort", onRepairAbort);
    }
  }
  const blockingCount = parsed.findings.filter(
    (f) => f.severity === "blocking",
  ).length;
  const riskCount = parsed.findings.filter((f) => f.severity === "risk").length;
  const suggestionCount = parsed.findings.filter(
    (f) => f.severity === "suggestion",
  ).length;

  const durationMs = Date.now() - start;
  const nowIso = new Date().toISOString();

  let finalConsensus: ConsensusStatus | undefined;
  let finalOpenQuestions: DiscussionQuestion[] | undefined;
  let allRounds: DiscussionRoundRecord[] | undefined;
  let cumulativeTurns = turns;
  let cumulativeDurationMs = durationMs;
  const finalUsage = getFinalUsage();
  let cumulativeUsage: ReviewUsage | undefined = finalUsage;
  let mergedTrace: ToolTraceEntry[] = toolTrace;

  if (isSessionMode && currentRound !== undefined && maxRounds !== undefined) {
    finalOpenQuestions = parsed.openQuestions ?? [];
    if (currentRound >= maxRounds) {
      finalConsensus = "converged";
    } else if (parsed.consensusStatus) {
      finalConsensus = parsed.consensusStatus;
    } else {
      finalConsensus = finalOpenQuestions.length > 0 ? "needs_reply" : "open";
    }

    const roundInspectedFiles = extractInspectedFiles(toolTrace);
    const roundFingerprints = sandbox.snapshotFileFingerprints(roundInspectedFiles);
    const thisRound: DiscussionRoundRecord = {
      round: currentRound,
      created_at: nowIso,
      profile_name: activeProfile.name,
      model: activeProfile.model,
      user_message: req.intent,
      assistant_summary: parsed.summary,
      assistant_markdown: parsed.markdownReport,
      findings: parsed.findings,
      open_questions: finalOpenQuestions,
      consensus_status: finalConsensus,
      inspected_files: roundInspectedFiles,
      ...(parsed.codebaseNotes ? { codebase_notes: parsed.codebaseNotes } : {}),
      ...(Object.keys(roundFingerprints).length > 0
        ? { file_fingerprints: roundFingerprints }
        : {}),
      turns,
      duration_ms: durationMs,
      usage: finalUsage,
    };
    allRounds = [...priorRounds, thisRound];
    cumulativeTurns = (existingSession?.turns ?? 0) + turns;
    cumulativeDurationMs = (existingSession?.duration_ms ?? 0) + durationMs;
    cumulativeUsage = mergeUsage(existingSession?.usage, finalUsage);
    mergedTrace = [...(existingSession?.tool_trace ?? []), ...toolTrace].slice(-120);
  }

  const record: ReviewDetailRecord = {
    id: reviewId,
    created_at: nowIso,
    repo_path: sandbox.repoRoot,
    intent: existingSession?.intent ?? req.intent,
    focus: req.focus ?? existingSession?.focus,
    git_ref: req.git_ref ?? existingSession?.git_ref,
    files: req.files ?? existingSession?.files,
    allowed_paths: effectiveAllowedForRecord,
    denied_paths: effectiveDeniedForRecord,
    failover_events: failoverEvents.length > 0 ? failoverEvents : undefined,
    mode: req.mode,
    review_type: reviewType,
    profile_id: activeProfile.id,
    profile_name: activeProfile.name,
    protocol: activeProfile.protocol,
    model: activeProfile.model,
    verdict: parsed.verdict,
    summary: parsed.summary,
    blocking_count: blockingCount,
    risk_count: riskCount,
    suggestion_count: suggestionCount,
    turns: cumulativeTurns,
    duration_ms: cumulativeDurationMs,
    usage: cumulativeUsage,
    session_id: isSessionMode ? reviewId : undefined,
    round: currentRound,
    max_rounds: maxRounds,
    consensus_status: finalConsensus,
    open_questions:
      finalOpenQuestions && finalOpenQuestions.length > 0
        ? finalOpenQuestions
        : undefined,
    findings: parsed.findings,
    full_markdown: parsed.markdownReport,
    compact_text: "",
    tool_trace: mergedTrace,
    rounds: allRounds,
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
    profileName: activeProfile.name,
    model: activeProfile.model,
    mode: req.mode,
    reviewType,
    turns,
    durationMs,
    reportPath,
    sessionId: isSessionMode ? reviewId : undefined,
    round: currentRound,
    maxRounds,
    consensusStatus: finalConsensus,
    openQuestions: finalOpenQuestions,
    failoverEvents: failoverEvents.length > 0 ? failoverEvents : undefined,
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
  if (tool === "read_files") {
    const items = Array.isArray(args.items)
      ? (args.items as Array<{ file_path?: unknown }>)
      : [];
    const first = items[0]?.file_path ? String(items[0].file_path).trim() : "";
    if (items.length > 0 && first) {
      return `正在批量读取 ${items.length} 个文件（${first} 等）`;
    }
    return `正在批量读取 ${items.length || ""} 个文件`.trim();
  }
  if (tool === "read_file") {
    const fp = String(args.file_path || "").trim();
    return fp ? `正在读取 ${fp}` : "正在读取文件内容";
  }
  if (tool === "grep_search") {
    if (Array.isArray(args.queries) && args.queries.length > 0) {
      const firstQ = String(
        (args.queries[0] as { query?: unknown })?.query || "",
      ).slice(0, 28);
      return `正在批量搜索 ${args.queries.length} 个模式（"${firstQ}" 等）`;
    }
    const q = String(args.query || "").trim();
    return q ? `正在搜索 "${q.slice(0, 48)}"` : "正在检索代码引用";
  }
  if (tool === "git_diff") {
    const fp = String(args.file_path || "").trim();
    if (fp) return `正在检查 diff · ${fp}`;
    if (args.stat_only) return "正在检查 git diff 变更概览";
    return "正在检查 git diff";
  }
  if (tool === "submit_review") {
    return "正在提交最终结构化结论";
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
  if (tool === "read_files") {
    const items = Array.isArray(args.items)
      ? (args.items as Array<{ file_path?: unknown }>)
      : [];
    const names = items
      .slice(0, 2)
      .map((it) => String(it?.file_path || "").trim())
      .filter(Boolean);
    return `${items.length} 项${names.length ? ` · ${names.join(", ")}` : ""}`;
  }
  if (tool === "read_file") {
    const fp = String(args.file_path || "");
    const range =
      args.start_line || args.end_line
        ? `:${args.start_line ?? 1}-${args.end_line ?? ""}`
        : "";
    return `${fp}${range}`;
  }
  if (tool === "grep_search") {
    if (Array.isArray(args.queries) && args.queries.length > 0) {
      const firstQ = String(
        (args.queries[0] as { query?: unknown })?.query || "",
      ).slice(0, 24);
      return `批量 ${args.queries.length} 项 · "${firstQ}"`;
    }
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
  if (tool === "submit_review") {
    return "已提交结构化结论";
  }
  if (tool === "list_files") {
    const sub = String(args.subpath || ".");
    const count = output.split(/\r?\n/).filter(Boolean).length;
    return `${sub} · ${count} 项`;
  }
  return JSON.stringify(args).slice(0, 60);
}

function clampMaxRounds(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_MAX_ROUNDS;
  return Math.max(2, Math.min(12, Math.round(n)));
}

function reconstructPriorRounds(
  existing: ReviewDetailRecord,
): DiscussionRoundRecord[] {
  if (existing.rounds && existing.rounds.length > 0) {
    return existing.rounds.map((r) => ({ ...r }));
  }
  return [
    {
      round: 1,
      created_at: existing.created_at,
      profile_name: existing.profile_name,
      model: existing.model,
      user_message: existing.intent,
      assistant_summary: existing.summary,
      assistant_markdown: existing.full_markdown,
      findings: existing.findings,
      open_questions: existing.open_questions ?? [],
      consensus_status: existing.consensus_status ?? "open",
      inspected_files: extractInspectedFiles(existing.tool_trace),
      turns: existing.turns,
      duration_ms: existing.duration_ms,
      usage: existing.usage,
    },
  ];
}

function extractInspectedFiles(trace: ToolTraceEntry[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string) => {
    const clean = raw.trim();
    if (clean && !seen.has(clean) && out.length < 60) {
      seen.add(clean);
      out.push(clean);
    }
  };
  for (const t of trace) {
    if (!t.ok) continue;
    if (t.tool === "read_files" && Array.isArray(t.args.items)) {
      for (const item of t.args.items as Array<{ file_path?: unknown }>) {
        if (item && typeof item.file_path === "string") {
          push(item.file_path);
        }
      }
      continue;
    }
    const raw =
      t.tool === "read_file" || t.tool === "git_diff"
        ? typeof t.args.file_path === "string"
          ? t.args.file_path
          : ""
        : t.tool === "list_files"
          ? typeof t.args.subpath === "string"
            ? t.args.subpath
            : ""
          : "";
    if (raw) push(raw);
  }
  return out;
}

function mergeUsage(
  a?: ReviewUsage,
  b?: ReviewUsage,
): ReviewUsage | undefined {
  if (!a && !b) return undefined;
  const hasCached =
    a?.cached_input_tokens !== undefined ||
    b?.cached_input_tokens !== undefined;
  return {
    input_tokens: (a?.input_tokens ?? 0) + (b?.input_tokens ?? 0),
    ...(hasCached
      ? {
          cached_input_tokens:
            (a?.cached_input_tokens ?? 0) + (b?.cached_input_tokens ?? 0),
        }
      : {}),
    output_tokens: (a?.output_tokens ?? 0) + (b?.output_tokens ?? 0),
    total_tokens: (a?.total_tokens ?? 0) + (b?.total_tokens ?? 0),
  };
}

function truncateUtf8Bytes(
  str: string,
  maxBytes: number,
  suffix: string,
): string {
  const buf = Buffer.from(str, "utf8");
  if (buf.byteLength <= maxBytes) return str;
  return buf.subarray(0, maxBytes).toString("utf8") + suffix;
}

function buildCarryForwardMemorySection(
  priorRounds: DiscussionRoundRecord[],
  sandbox: RepoSandbox,
): string | null {
  let latestNotes: string | undefined;
  let notesRound: number | undefined;
  for (let i = priorRounds.length - 1; i >= 0; i--) {
    const n = priorRounds[i].codebase_notes?.trim();
    if (n) {
      latestNotes = n;
      notesRound = priorRounds[i].round;
      break;
    }
  }

  const mergedFingerprints: Record<string, string> = {};
  for (const r of priorRounds) {
    if (!r.file_fingerprints) continue;
    for (const [k, v] of Object.entries(r.file_fingerprints)) {
      if (v) mergedFingerprints[k] = v;
    }
  }

  const hasFingerprints = Object.keys(mergedFingerprints).length > 0;
  if (!latestNotes && !hasFingerprints) return null;

  const lines: string[] = ["## Carried-Forward Verified Codebase Memory"];

  if (hasFingerprints) {
    const fpDiff = sandbox.diffFileFingerprints(mergedFingerprints);
    if (fpDiff.modified.length > 0) {
      lines.push(
        `**MODIFIED on disk since last inspected (RE-READ if relevant):** ${fpDiff.modified.join(", ")}`,
      );
    }
    if (fpDiff.removed.length > 0) {
      lines.push(
        `**Removed/renamed since last inspected:** ${fpDiff.removed.join(", ")}`,
      );
    }
    if (fpDiff.unchanged.length > 0) {
      const cap = 45;
      const shown = fpDiff.unchanged.slice(0, cap).join(", ");
      const extra =
        fpDiff.unchanged.length > cap
          ? ` (+${fpDiff.unchanged.length - cap} more)`
          : "";
      lines.push(
        `**UNCHANGED on disk since last inspected (trust notes below; do NOT re-read unless you need unquoted lines):** ${shown}${extra}`,
      );
    }
  }

  if (latestNotes && notesRound !== undefined) {
    lines.push(
      "",
      `### Verified Codebase Notes (as of Round ${notesRound})`,
      latestNotes,
    );
  }

  return lines.join("\n");
}

function formatFoldedAssistantRound(
  r: DiscussionRoundRecord,
  isMostRecent = false,
): string {
  const maxFindings = isMostRecent ? 15 : 10;
  const maxDetailLen = isMostRecent ? 400 : 320;
  const maxSugLen = isMostRecent ? 260 : 220;
  const lines: string[] = [
    `[Round ${r.round} Summary (${r.model}, status=${r.consensus_status})]`,
    r.assistant_summary,
  ];
  if (r.findings.length > 0) {
    lines.push("", "Key points & proposals:");
    for (const f of r.findings.slice(0, maxFindings)) {
      const loc = formatLocation(f);
      const detail = cleanCompactLine(f.detail, maxDetailLen);
      const sug =
        f.suggestion && f.suggestion !== f.detail
          ? ` -> ${cleanCompactLine(f.suggestion, maxSugLen)}`
          : "";
      lines.push(`- [${f.severity}] ${loc}${f.title}: ${detail}${sug}`);
    }
  }
  if (r.open_questions.length > 0) {
    lines.push("", "Questions raised:");
    for (const q of r.open_questions) {
      lines.push(`- [${q.target}] ${q.question}`);
    }
  }
  if (isMostRecent && r.assistant_markdown && r.assistant_markdown.trim()) {
    const cappedMd = truncateUtf8Bytes(
      r.assistant_markdown.trim(),
      8 * 1024,
      "\n...[truncated for context budget]",
    );
    lines.push("", `Detailed analysis from Round ${r.round}:`, cappedMd);
  }
  if (r.inspected_files.length > 0) {
    lines.push(
      "",
      `[Files already inspected in Round ${r.round} (raw tool outputs folded; re-read only if modified or unquoted lines are needed): ${r.inspected_files.join(", ")}]`,
    );
  }
  return lines.join("\n");
}

function buildFoldedSessionMessages(
  priorRounds: DiscussionRoundRecord[],
  maxRounds: number,
): ProviderConversationMessage[] {
  const msgs: ProviderConversationMessage[] = [];
  for (let i = 0; i < priorRounds.length; i++) {
    const r = priorRounds[i];
    const isMostRecent = i === priorRounds.length - 1;
    msgs.push({
      role: "user",
      text: `[Round ${r.round}/${maxRounds} — Partner (AGY)]\n${r.user_message}`,
    });
    msgs.push({
      role: "assistant",
      text: formatFoldedAssistantRound(r, isMostRecent),
    });
  }
  return msgs;
}

function buildRoundCountdownNote(
  currentRound?: number,
  maxRounds?: number,
): string | null {
  if (!currentRound || !maxRounds) return null;
  const remaining = Math.max(0, maxRounds - currentRound);
  if (remaining === 0) {
    return `Discussion Progress: Round ${currentRound}/${maxRounds} (FINAL ROUND — 0 rounds remaining after this). Synthesize the agreed final design/conclusions clearly, note any residual trade-offs concisely, set consensus_status="converged", and leave open_questions empty.`;
  }
  if (remaining === 1) {
    return `Discussion Progress: Round ${currentRound}/${maxRounds} (1 round remaining after this). Focus on resolving remaining disagreements and narrowing toward a concrete consensus.`;
  }
  return `Discussion Progress: Round ${currentRound}/${maxRounds} (${remaining} rounds remaining after this). Do NOT rush to converge early; focus on verifying assumptions, challenging weak spots, and stress-testing trade-offs while rounds remain.`;
}

function formatAccessPolicyNotice(policy: {
  profileAllowed: string[];
  requestAllowed: string[];
  denied: string[];
}): string | null {
  const lines: string[] = [];
  if (policy.profileAllowed.length > 0) {
    lines.push(`- Profile allowlist (must match): ${policy.profileAllowed.join(", ")}`);
  }
  if (policy.requestAllowed.length > 0) {
    lines.push(`- Task allowlist (must match): ${policy.requestAllowed.join(", ")}`);
  }
  if (policy.profileAllowed.length > 0 && policy.requestAllowed.length > 0) {
    lines.push(`- Only files matching BOTH allowlists are accessible.`);
  }
  if (policy.denied.length > 0) {
    lines.push(`- Denied (always blocked, overrides allowlists): ${policy.denied.join(", ")}`);
  }
  if (lines.length === 0) return null;
  return [
    "File Access Restrictions (enforced by sandbox tools):",
    ...lines,
  ].join("\n");
}

async function collectDeepPrefetchContext(
  sandbox: RepoSandbox,
  req: CrossReviewRequest,
  reviewType: ReviewType,
  signal?: AbortSignal,
  isGitRepo = true,
): Promise<string | null> {
  const sections: string[] = [];

  if (isGitRepo && (reviewType === "code" || req.git_ref)) {
    try {
      const fullDiff = await sandbox.gitDiff({
        git_ref: req.git_ref,
        maxBytes: 18 * 1024,
        signal,
      });
      if (
        !fullDiff.includes("...[diff truncated") &&
        Buffer.byteLength(fullDiff, "utf8") <= 16 * 1024
      ) {
        sections.push(`## Prefetched Git Diff\n\`\`\`diff\n${fullDiff}\n\`\`\``);
      } else {
        const statDiff = await sandbox.gitDiff({
          git_ref: req.git_ref,
          stat_only: true,
          maxBytes: 8 * 1024,
          signal,
        });
        sections.push(
          `## Prefetched Git Status & Diff Stat\n\`\`\`\n${statDiff}\n\`\`\``,
        );
      }
    } catch {
      // best-effort prefetch only
    }
  }

  if (req.files && req.files.length > 0) {
    const fileSections: string[] = [];
    let remainingBudget = 16 * 1024;
    for (const filePath of req.files.slice(0, 4)) {
      if (remainingBudget <= 1024) break;
      try {
        const content = sandbox.readFile({
          file_path: filePath,
          maxBytes: Math.min(6 * 1024, remainingBudget),
        });
        remainingBudget -= Buffer.byteLength(content, "utf8");
        fileSections.push(`### ${filePath}\n\`\`\`\n${content}\n\`\`\``);
      } catch {
        // skip unreadable or access-denied files silently
      }
    }
    if (fileSections.length > 0) {
      sections.push(`## Prefetched Target Files\n${fileSections.join("\n\n")}`);
    }
  } else {
    try {
      const tree = sandbox.listFiles({ max_depth: 2 });
      const cappedTree =
        Buffer.byteLength(tree, "utf8") > 4 * 1024
          ? Buffer.from(tree, "utf8").subarray(0, 4 * 1024).toString("utf8") +
            "\n...[layout truncated]"
          : tree;
      if (cappedTree.trim()) {
        sections.push(`## Prefetched Repository Layout\n\`\`\`\n${cappedTree}\n\`\`\``);
      }
    } catch {
      // best-effort prefetch only
    }
  }

  return sections.length > 0 ? sections.join("\n\n") : null;
}

function buildDeepInitialPrompt(
  repoRoot: string,
  req: CrossReviewRequest,
  currentRound?: number,
  maxRounds?: number,
  accessNotice?: string | null,
  prefetchContext?: string | null,
  isGitRepo = true,
  carryForwardMemory?: string | null,
): string {
  const reviewType: ReviewType =
    req.review_type === "discuss" || currentRound ? "discuss" : (req.review_type ?? "code");
  const intentLabel =
    reviewType === "discuss"
      ? currentRound && currentRound > 1
        ? `Round ${currentRound} Partner (AGY) Response`
        : "Discussion Topic / Initial Proposal"
      : reviewType === "plan"
        ? "Plan / Design to Review"
        : reviewType === "advice"
          ? "Goal / Advisory Question"
          : "Change Intent";
  const lines = [
    `Repository: ${repoRoot}`,
    `Review Type: ${reviewType}`,
  ];
  if (!isGitRepo) {
    lines.push(
      "Git Repository: No (this workspace is NOT a Git repository; do NOT call git_diff or rely on git history)",
    );
  }
  const countdown = buildRoundCountdownNote(currentRound, maxRounds);
  if (countdown) lines.push(countdown);
  lines.push(`${intentLabel}: ${req.intent}`);
  if (req.focus) lines.push(`Focus Areas: ${req.focus}`);
  if (isGitRepo && req.git_ref) lines.push(`Git Ref / Range: ${req.git_ref}`);
  if (req.files && req.files.length > 0) {
    lines.push(`Target Files:\n${req.files.map((f) => `- ${f}`).join("\n")}`);
  }
  if (accessNotice) {
    lines.push("", accessNotice);
  }
  if (carryForwardMemory) {
    lines.push("", carryForwardMemory);
  }
  if (prefetchContext) {
    lines.push("", prefetchContext);
  }
  const closing =
    reviewType === "discuss"
      ? "Engage directly with your partner's points, inspect any relevant repository files you need with read-only tools (never ask your partner to read files for you), and output ONLY the required structured JSON."
      : reviewType === "advice"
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
  currentRound?: number,
  maxRounds?: number,
  accessNotice?: string | null,
  isGitRepo = true,
  carryForwardMemory?: string | null,
): Promise<string> {
  const reviewType: ReviewType =
    req.review_type === "discuss" || currentRound ? "discuss" : (req.review_type ?? "code");
  const sections: string[] = [
    `Repository: ${sandbox.repoRoot}`,
    `Review Type: ${reviewType}`,
  ];
  if (!isGitRepo) {
    sections.push(
      "Git Repository: No (this workspace is NOT a Git repository; do NOT rely on git diff or git history)",
    );
  }
  const countdown = buildRoundCountdownNote(currentRound, maxRounds);
  if (countdown) sections.push(countdown);
  sections.push(
    `${reviewType === "discuss" ? (currentRound && currentRound > 1 ? `Round ${currentRound} Partner (AGY) Response` : "Discussion Topic / Initial Proposal") : reviewType === "advice" ? "Goal / Advisory Question" : reviewType === "plan" ? "Plan / Design to Review" : "Change Intent"}: ${req.intent}`,
  );
  if (req.focus) sections.push(`Focus Areas: ${req.focus}`);
  if (isGitRepo && req.git_ref) sections.push(`Git Ref: ${req.git_ref}`);
  if (accessNotice) sections.push("", accessNotice);
  if (carryForwardMemory) sections.push("", carryForwardMemory);

  if (isGitRepo && (reviewType === "code" || req.git_ref)) {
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
  consensusStatus?: ConsensusStatus;
  openQuestions?: DiscussionQuestion[];
  codebaseNotes?: string;
}

function parseStructuredReviewObject(
  parsedJson: Record<string, unknown>,
  reviewType: ReviewType = "code",
): ParsedReview {
  const defaultSev: FindingSeverity =
    reviewType === "advice" || reviewType === "discuss" ? "suggestion" : "risk";
  let findings = extractFindingsFromJson(parsedJson, defaultSev);
  const rawVerdictStr = String(parsedJson.verdict || "").toLowerCase().trim();
  const rawMarkdown =
    typeof parsedJson.markdown_report === "string" &&
    parsedJson.markdown_report.trim()
      ? parsedJson.markdown_report.trim()
      : "";
  // If model omitted/emptied `findings` in JSON while placing structured findings inside `markdown_report`, recover them.
  if (
    findings.length === 0 &&
    rawMarkdown &&
    rawVerdictStr !== "lgtm" &&
    rawVerdictStr !== "approve" &&
    rawVerdictStr !== "pass"
  ) {
    findings = parseMarkdownFindings(rawMarkdown);
  }
  const verdict = normalizeVerdict(parsedJson.verdict, findings);
  const consensusStatus = normalizeConsensusStatus(
    parsedJson.consensus_status ?? parsedJson.status,
  );
  const openQuestions = normalizeOpenQuestions(
    parsedJson.open_questions ?? parsedJson.questions,
  );
  const summary =
    typeof parsedJson.summary === "string" && parsedJson.summary.trim()
      ? parsedJson.summary.trim()
      : verdict === "lgtm"
        ? "No blocking bugs or significant risks found."
        : `Review completed with ${findings.length} finding(s).`;

  const rawCodebaseNotes =
    parsedJson.codebase_notes ??
    parsedJson.verified_facts ??
    parsedJson.working_notes;
  const codebaseNotes =
    typeof rawCodebaseNotes === "string" && rawCodebaseNotes.trim()
      ? truncateUtf8Bytes(
          rawCodebaseNotes.trim(),
          10 * 1024,
          "\n...[codebase_notes truncated]",
        )
      : undefined;

  const markdownReport =
    rawMarkdown || buildFallbackMarkdown(verdict, summary, findings);

  return {
    verdict,
    summary,
    findings,
    markdownReport,
    consensusStatus,
    openQuestions,
    ...(codebaseNotes ? { codebaseNotes } : {}),
  };
}

export function parseReviewResponse(
  rawText: string,
  reviewType: ReviewType = "code",
): ParsedReview {
  const trimmed = (rawText || "").trim();
  const parsedJson = extractBalancedReviewJson(trimmed);

  if (parsedJson) {
    return parseStructuredReviewObject(parsedJson, reviewType);
  }

  // Fallback: model replied in Markdown prose instead of JSON.
  // Parse structured P0/P1/P2/P3 or Blocking/Risk/Suggestion findings cleanly!
  const mdFindings = parseMarkdownFindings(trimmed);
  const headWindow = trimmed.slice(0, 400);
  const looksLgtm =
    mdFindings.length === 0 &&
    (/^\s*(?:#*\s*)?(?:\*\*)?lgtm\b/i.test(headWindow) ||
      /\blooks good(?:\s+to\s+me)?\b/i.test(headWindow) ||
      /\bno\s+(?:blocking\s+)?(?:bugs|issues|defects|problems|risks|findings|errors)\b/i.test(
        headWindow,
      ) ||
      /\bfound\s+no\s+(?:blocking\s+)?(?:bugs|issues|defects|problems|risks|vulnerabilities)\b/i.test(
        headWindow,
      ) ||
      /(?:未发现|没有发现|无|不存在)\s*(?:任何)?(?:阻塞性?|明显|严重|高危)?(?:Bug|问题|缺陷|风险|隐患)/i.test(
        headWindow,
      ) ||
      /总体(?:正常|良好|没问题|无问题)|审查通过/.test(headWindow));

  let verdict: ReviewVerdict;
  if (mdFindings.some((f) => f.severity === "blocking")) {
    verdict = "changes_requested";
  } else if (mdFindings.some((f) => f.severity === "risk")) {
    verdict = "approve_with_notes";
  } else if (looksLgtm || mdFindings.length > 0) {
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

function isContractReviewObject(rec: Record<string, unknown>): boolean {
  return (
    "verdict" in rec ||
    "findings" in rec ||
    "blocking" in rec ||
    "blocking_bugs" in rec ||
    "recommendations" in rec ||
    ("consensus_status" in rec && "summary" in rec)
  );
}

function looksLikeDriftedJsonResponse(rawText: string): boolean {
  let trimmed = (rawText || "").trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)(?:```)?$/i.exec(trimmed);
  if (fenceMatch) {
    trimmed = fenceMatch[1].trim();
  }
  return trimmed.startsWith("{");
}

function needsSchemaRepair(
  rawText: string,
  parsed: ParsedReview,
  isSessionMode: boolean,
): boolean {
  if (extractBalancedReviewJson(rawText) !== null) return false;
  if (looksLikeDriftedJsonResponse(rawText)) return true;
  if (
    isSessionMode &&
    parsed.findings.length === 0 &&
    (parsed.openQuestions?.length ?? 0) === 0 &&
    rawText.trim().length > 400 &&
    parsed.verdict !== "lgtm"
  ) {
    return true;
  }
  return false;
}

/**
 * Brace-balanced JSON extractor that safely ignores `{}` and triple-backticks inside JSON strings,
 * and scans past leading wrapper objects (e.g. `{"progress":"..."}`).
 */
function extractBalancedReviewJson(
  text: string,
): Record<string, unknown> | null {
  if (!text) return null;

  const candidates: number[] = [];
  const fenceRe = /```(?:json)?\s*\{/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(text)) !== null) {
    candidates.push(m.index + m[0].length - 1);
  }

  // Scan ALL top-level `{ ... }` objects so leading progress wrappers do not hide the review JSON
  let scanIdx = 0;
  while (scanIdx < text.length) {
    const openIdx = text.indexOf("{", scanIdx);
    if (openIdx < 0) break;
    if (!candidates.includes(openIdx)) {
      candidates.push(openIdx);
    }
    const endIdx = findMatchingBrace(text, openIdx);
    if (endIdx < 0) break;
    scanIdx = endIdx + 1;
  }

  for (const startIdx of candidates) {
    const endIdx = findMatchingBrace(text, startIdx);
    if (endIdx < 0) continue;
    const slice = text.slice(startIdx, endIdx + 1);
    try {
      const obj = JSON.parse(slice);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const rec = obj as Record<string, unknown>;
        if (isContractReviewObject(rec)) {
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
  // Match explicit severity tags ONLY at the leading prefix of a heading/bullet
  // so prose words like "避免阻塞" or "[RISK] may cause severe blocking" are never misclassified!
  const cleaned = text
    .trim()
    .replace(/^(?:\d+[.)]\s*)?/, "")
    .replace(/^(?:[*_`~]+)\s*/, "")
    .replace(/^[\[【(（]\s*/, "")
    .replace(/^(?:[*_`~]+)\s*/, "");

  const prefixMatch =
    /^(P0|P1|P2|P3|P4|blocking|blocker|critical|severe|risk|warning|warn|medium|suggestion|recommendation|proposal|optimization|nit|low|info|阻塞|严重|高危|风险|警告|中危|隐患|建议|优化|方案|低危)(?=$|[\s\]】)）*_`~·:：\-—|/])/i.exec(
      cleaned,
    );
  if (!prefixMatch) return null;

  const token = prefixMatch[1].toLowerCase();
  if (
    token === "p0" ||
    token === "p1" ||
    token === "blocking" ||
    token === "blocker" ||
    token === "critical" ||
    token === "severe" ||
    token === "阻塞" ||
    token === "严重" ||
    token === "高危"
  ) {
    return "blocking";
  }
  if (
    token === "p2" ||
    token === "risk" ||
    token === "warning" ||
    token === "warn" ||
    token === "medium" ||
    token === "风险" ||
    token === "警告" ||
    token === "中危" ||
    token === "隐患"
  ) {
    return "risk";
  }
  return "suggestion";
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
  const hasBlocking = findings.some((f) => f.severity === "blocking");
  const hasRisk = findings.some((f) => f.severity === "risk");

  // Always keep verdict strictly consistent with actual structured findings:
  // - >=1 blocking -> changes_requested (red)
  // - 0 blocking & >=1 risk -> approve_with_notes (yellow; never red blocking when blocking=0!)
  // - 0 blocking & 0 risk & >=1 suggestion -> lgtm (green; optional suggestions do not block or warn)
  if (hasBlocking) {
    return "changes_requested";
  }
  if (hasRisk) {
    return "approve_with_notes";
  }
  if (findings.length > 0) {
    return "lgtm";
  }

  // Zero structured findings: never emit red `changes_requested` when blocking_count === 0
  const s = String(raw || "")
    .toLowerCase()
    .trim();
  if (s === "changes_requested" || s === "request_changes" || s === "block") {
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
const MAX_COMPACT_DISCUSS_CHARS = 1650;

function normalizeConsensusStatus(raw: unknown): ConsensusStatus | undefined {
  const s = String(raw || "")
    .toLowerCase()
    .trim();
  if (s === "converged" || s === "agreed" || s === "resolved" || s === "done") {
    return "converged";
  }
  if (s === "needs_reply" || s === "needs_input" || s === "awaiting_reply") {
    return "needs_reply";
  }
  if (s === "open" || s === "ongoing" || s === "in_progress") {
    return "open";
  }
  return undefined;
}

function normalizeOpenQuestions(raw: unknown): DiscussionQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: DiscussionQuestion[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push({ target: "technical", question: item.trim() });
      continue;
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const q = firstNonEmptyString(obj.question, obj.text, obj.prompt, obj.title);
      if (!q) continue;
      const rawTarget = String(obj.target || obj.audience || obj.type || "")
        .toLowerCase()
        .trim();
      const target =
        rawTarget === "needs_user" ||
        rawTarget === "user" ||
        rawTarget === "human" ||
        rawTarget === "product"
          ? "needs_user"
          : "technical";
      out.push({ target, question: q });
    }
  }
  return out.slice(0, 6);
}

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
  sessionId?: string;
  round?: number;
  maxRounds?: number;
  consensusStatus?: ConsensusStatus;
  openQuestions?: DiscussionQuestion[];
  failoverEvents?: FailoverEvent[];
}): string {
  const reviewType: ReviewType = params.reviewType ?? "code";
  const blocking = params.findings.filter((f) => f.severity === "blocking");
  const risks = params.findings.filter((f) => f.severity === "risk");
  const suggestions = params.findings.filter(
    (f) => f.severity === "suggestion",
  );
  const failoverLine =
    params.failoverEvents && params.failoverEvents.length > 0
      ? (() => {
          const ev = params.failoverEvents[params.failoverEvents.length - 1];
          return `Failover: switched from ${ev.from_profile_name} to ${ev.to_profile_name} (${ev.reason}; set as default)`;
        })()
      : null;

  // Ultra-compact per-round delta for multi-round discussion sessions (~1500 chars/round to protect main-chat context!)
  if (params.sessionId && params.round && params.maxRounds) {
    const remaining = Math.max(0, params.maxRounds - params.round);
    const status = (params.consensusStatus ?? "open").toUpperCase();
    const headerLines: string[] = [
      `Session: ${params.sessionId} | Round ${params.round}/${params.maxRounds} (${remaining} rounds remaining) | Status: ${status}`,
      `Profile: ${params.profileName} (${params.model}) | ${params.mode} | type=discuss | ${params.turns} turns | ${(params.durationMs / 1000).toFixed(1)}s`,
    ];
    if (failoverLine) headerLines.push(failoverLine);
    if (params.reportPath) {
      headerLines.push(
        `Full Transcript: ${params.reportPath.replace(/\\/g, "/")} (on-demand only)`,
      );
    }
    headerLines.push(`Summary: ${cleanCompactLine(params.summary, 220)}`);

    const questions = params.openQuestions ?? [];
    const qLines: string[] = [];
    if (questions.length > 0) {
      qLines.push("Open Questions for You:");
      for (const q of questions.slice(0, 4)) {
        const tag = q.target === "needs_user" ? "[Needs User Decision]" : "[Technical]";
        qLines.push(`- ${tag} ${cleanCompactLine(q.question, 140)}`);
      }
    }

    let budgetHint: string | null = null;
    if (status === "CONVERGED" || remaining === 0) {
      budgetHint = `Discussion converged/finished — call show_review_result(review_id="${params.sessionId}") and present the final synthesis to the user.`;
    } else if (questions.some((q) => q.target === "needs_user")) {
      budgetHint = `Action: Contains [Needs User Decision] question — call show_review_result(review_id="${params.sessionId}"), ask the user, then resume session_id="${params.sessionId}".`;
    } else if (remaining === 1) {
      budgetHint = `Round Budget: 1 round remaining — reply via cross_review(session_id="${params.sessionId}", ...) to converge and close cleanly.`;
    } else {
      budgetHint = `Next: Verify claims against the repo and push back on weak assumptions or untested trade-offs via cross_review(session_id="${params.sessionId}", ...); do not force early convergence while key premises remain unverified.`;
    }

    const reserved =
      headerLines.join("\n").length +
      (qLines.length ? qLines.join("\n").length + 2 : 0) +
      budgetHint.length +
      6;
    const bodyBudget = Math.max(300, MAX_COMPACT_DISCUSS_CHARS - reserved);

    const outLines: string[] = [...headerLines];
    const orderedPoints = [...blocking, ...risks, ...suggestions];
    if (orderedPoints.length > 0) {
      const sec = renderFindingSection(
        `Key Points & Proposals (${orderedPoints.length}):`,
        orderedPoints,
        6,
        bodyBudget,
        true,
      );
      outLines.push("", ...sec.lines);
    }
    if (qLines.length > 0) {
      outLines.push("", ...qLines);
    }
    outLines.push("", budgetHint);
    return outLines.join("\n");
  }

  const typeSuffix = reviewType === "code" ? "" : ` | type=${reviewType}`;
  // Header metadata is placed at the top so review_id and full report path can NEVER be truncated.
  const headerLines: string[] = [
    `Verdict: ${params.verdict.toUpperCase()} (${blocking.length} blocking, ${risks.length} risk, ${suggestions.length} suggestion)`,
    `Review ID: ${params.reviewId} | Profile: ${params.profileName} (${params.model}) | ${params.mode}${typeSuffix} | ${params.turns} turns | ${(params.durationMs / 1000).toFixed(1)}s`,
  ];
  if (failoverLine) headerLines.push(failoverLine);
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
