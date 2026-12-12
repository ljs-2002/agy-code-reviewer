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

export type ReviewType = "code" | "plan" | "advice";

export type ReviewVerdict = "lgtm" | "approve_with_notes" | "changes_requested";

export type FindingSeverity = "blocking" | "risk" | "suggestion";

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
  custom_headers?: Record<string, string>;
  created_at: string;
  updated_at: string;
}

export interface ConfigFileData {
  version: 1;
  active_profile_id: string | null;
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
}

export interface ReviewDetailRecord extends ReviewSummaryRecord {
  findings: ReviewFinding[];
  full_markdown: string;
  compact_text: string;
  tool_trace: ToolTraceEntry[];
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
