export type ApiProtocol =
  | "openai_chat"
  | "openai_responses"
  | "anthropic_messages";

export type ReasoningEffort =
  | "default"
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type ProxyMode = "system" | "direct" | "custom";

export type ExplorationBudgetPreset =
  | "light"
  | "standard"
  | "deep"
  | "unlimited"
  | "custom";

export type ReviewMode = "deep" | "quick";

export type ReviewType = "code" | "plan" | "advice" | "discuss";

export type DiscussionQuestionTarget = "technical" | "needs_user";

export interface DiscussionQuestion {
  target: DiscussionQuestionTarget;
  question: string;
}

export type ConsensusStatus = "open" | "needs_reply" | "converged";

export type ReviewVerdict = "lgtm" | "approve_with_notes" | "changes_requested";

export type FindingSeverity = "blocking" | "risk" | "suggestion";

export interface FailoverEvent {
  from_profile_id: string;
  from_profile_name: string;
  from_model: string;
  to_profile_id: string;
  to_profile_name: string;
  to_model: string;
  reason: string;
  turn: number;
  switched_at: string;
}

export interface ProfileStored {
  id: string;
  name: string;
  protocol: ApiProtocol;
  base_url: string;
  api_key: string;
  model: string;
  reasoning_effort: ReasoningEffort;
  thinking_budget_tokens?: number | null;
  fast_mode: boolean;
  proxy_mode: ProxyMode;
  proxy_url?: string;
  max_tokens?: number;
  timeout_ms?: number;
  budget_preset?: ExplorationBudgetPreset;
  /** 0 means unlimited turns; positive integer caps exploration turns (1..200). */
  max_turns?: number;
  /** Total wall-clock budget for a review job in ms; 0 means unlimited (manual cancel only). */
  max_duration_ms?: number;
  /** Default round cap for multi-round discuss sessions (2..12, default 6). */
  default_max_rounds?: number;
  /** Default repo-relative file/glob allowlist enforced on every review using this profile. */
  allowed_paths?: string[];
  /** Default repo-relative file/glob denylist enforced on every review using this profile. */
  denied_paths?: string[];
  /** Whether this profile may be chosen automatically as a backup source during failover (default true). */
  failover_enabled?: boolean;
  custom_headers?: Record<string, string>;
  created_at: string;
  updated_at: string;
}

export interface ProfilePublic {
  id: string;
  name: string;
  protocol: ApiProtocol;
  base_url: string;
  api_key_masked: string;
  has_api_key: boolean;
  model: string;
  reasoning_effort: ReasoningEffort;
  thinking_budget_tokens?: number | null;
  fast_mode: boolean;
  proxy_mode: ProxyMode;
  proxy_url?: string;
  max_tokens: number;
  timeout_ms: number;
  budget_preset: ExplorationBudgetPreset;
  max_turns: number;
  max_duration_ms: number;
  default_max_rounds: number;
  allowed_paths: string[];
  denied_paths: string[];
  failover_enabled: boolean;
  custom_headers?: Record<string, string>;
  created_at: string;
  updated_at: string;
}

export interface ConfigFileData {
  version: 1;
  active_profile_id: string | null;
  /** Auto-route to backup profiles after 2 consecutive failures on a source (default true). */
  auto_failover?: boolean;
  profiles: ProfileStored[];
}

export interface ReviewFinding {
  severity: FindingSeverity;
  title: string;
  file?: string;
  line?: number | string;
  detail: string;
  suggestion?: string;
}

export interface ToolTraceEntry {
  turn: number;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  bytes: number;
  duration_ms: number;
}

export interface ReviewUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

export interface ReviewSummaryRecord {
  id: string;
  created_at: string;
  repo_path: string;
  intent: string;
  focus?: string;
  git_ref?: string;
  files?: string[];
  allowed_paths?: string[];
  denied_paths?: string[];
  failover_events?: FailoverEvent[];
  mode: ReviewMode;
  review_type?: ReviewType;
  profile_id: string;
  profile_name: string;
  protocol: ApiProtocol;
  model: string;
  verdict: ReviewVerdict;
  summary: string;
  blocking_count: number;
  risk_count: number;
  suggestion_count: number;
  turns: number;
  duration_ms: number;
  usage?: ReviewUsage;
  /** Local temporary Markdown report path for on-demand reading. */
  report_path?: string;
  /** Multi-round discussion session metadata (present for discuss or continued sessions). */
  session_id?: string;
  round?: number;
  max_rounds?: number;
  consensus_status?: ConsensusStatus;
  open_questions?: DiscussionQuestion[];
}

export interface DiscussionRoundRecord {
  round: number;
  created_at: string;
  profile_name: string;
  model: string;
  user_message: string;
  assistant_summary: string;
  assistant_markdown: string;
  findings: ReviewFinding[];
  open_questions: DiscussionQuestion[];
  consensus_status: ConsensusStatus;
  inspected_files: string[];
  codebase_notes?: string;
  file_fingerprints?: Record<string, string>;
  turns: number;
  duration_ms: number;
  usage?: ReviewUsage;
}

export interface ReviewDetailRecord extends ReviewSummaryRecord {
  findings: ReviewFinding[];
  full_markdown: string;
  compact_text: string;
  tool_trace: ToolTraceEntry[];
  rounds?: DiscussionRoundRecord[];
}

export interface ModelListItem {
  id: string;
  owned_by?: string;
  display_name?: string;
}

export interface FetchModelsResult {
  ok: boolean;
  endpoint: string;
  status_code: number | null;
  latency_ms: number;
  models: ModelListItem[];
  error?: string;
}

export interface TestConnectionResult {
  ok: boolean;
  endpoint: string;
  status_code: number | null;
  latency_ms: number;
  model_used?: string;
  message: string;
  error?: string;
}

export type JobStatus = "running" | "done" | "failed" | "cancelled";

export interface JobTraceSummary {
  turn: number;
  tool: string;
  arg_summary: string;
  ok: boolean;
}

export interface JobProgressRecord {
  job_id: string;
  owner_pid?: number;
  status: JobStatus;
  repo_path: string;
  intent: string;
  focus?: string;
  git_ref?: string;
  files?: string[];
  allowed_paths?: string[];
  denied_paths?: string[];
  failover_events?: FailoverEvent[];
  mode: ReviewMode;
  review_type?: ReviewType;
  profile_id: string;
  profile_name: string;
  protocol: ApiProtocol;
  model: string;
  started_at: string;
  updated_at: string;
  finished_at?: string;
  elapsed_ms: number;
  step: number;
  /** 0 means unlimited turns. */
  max_steps: number;
  /** 0 means unlimited wall-clock duration. */
  max_duration_ms?: number;
  budget_preset?: ExplorationBudgetPreset;
  current_action: string;
  recent_trace: JobTraceSummary[];
  review_id?: string;
  session_id?: string;
  round?: number;
  max_rounds?: number;
  consensus_status?: ConsensusStatus;
  open_questions?: DiscussionQuestion[];
  report_path?: string;
  verdict?: ReviewVerdict;
  summary?: string;
  blocking_count?: number;
  risk_count?: number;
  suggestion_count?: number;
  turns?: number;
  duration_ms?: number;
  compact_text?: string;
  error_title?: string;
  error?: string;
  cancelled_at_step?: number;
}
