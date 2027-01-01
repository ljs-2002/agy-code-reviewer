import type { ProfileStored, ReviewUsage } from "../../../shared/types.js";

export interface ProviderToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ProviderToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
}

export interface ProviderToolResult {
  callId: string;
  name: string;
  output: string;
  isError?: boolean;
}

export interface ProviderTurnResponse {
  text: string;
  toolCalls: ProviderToolCall[];
  usage?: ReviewUsage;
  stopReason?: string;
  /** Opaque protocol-specific assistant turn payload to preserve on continuation (e.g., thinking blocks, reasoning items). */
  rawAssistantState?: unknown;
}

export interface ProviderConversationMessage {
  role: "user" | "assistant" | "tool_results";
  text?: string;
  toolCalls?: ProviderToolCall[];
  toolResults?: ProviderToolResult[];
  rawAssistantState?: unknown;
}

export interface ProviderRetryInfo {
  phase: "waiting" | "retrying";
  attempt: number;
  maxRetries: number;
  delayMs: number;
  reason: string;
}

export interface ProviderTurnRequest {
  profile: ProfileStored;
  systemPrompt: string;
  messages: ProviderConversationMessage[];
  tools?: ProviderToolDefinition[];
  /** Override max_tokens for lightweight calls like connection tests. */
  maxTokensOverride?: number;
  /** Optional stable key for provider prompt caching across turns of the same review. */
  promptCacheKey?: string;
  /** Optional abort signal for immediate job cancellation. */
  signal?: AbortSignal;
  /** Custom retry backoff schedule in ms; omit for default [5s, 10s, 15s], pass [] to disable retries. */
  retryDelaysMs?: number[];
  /** Optional callback invoked right before waiting to retry a transient failure. */
  onRetry?: (info: ProviderRetryInfo) => void;
}
