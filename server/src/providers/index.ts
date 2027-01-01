import type {
  FetchModelsResult,
  ModelListItem,
  ProfileStored,
  TestConnectionResult,
} from "../../../shared/types.js";
import {
  collectProfileSecrets,
  redactSecrets,
  sanitizeDisplayUrl,
} from "../config-store.js";
import {
  isAbortError,
  RequestAbortedError,
  sendHttpRequest,
} from "../http-client.js";
import { callAnthropicMessages } from "./anthropic-messages.js";
import { callOpenAiChat } from "./openai-chat.js";
import { callOpenAiResponses } from "./openai-responses.js";
import type {
  ProviderConversationMessage,
  ProviderRetryInfo,
  ProviderToolDefinition,
  ProviderTurnRequest,
  ProviderTurnResponse,
} from "./types.js";
import {
  extractErrorMessage,
  resolveEndpointUrl,
  resolveModelsUrl,
  safeJsonParse,
} from "./url-utils.js";

const DEFAULT_RETRY_DELAYS_MS = [5_000, 10_000, 15_000];
const RETRYABLE_HTTP_STATUSES = new Set([
  408, 429, 500, 502, 503, 504, 520, 522, 523, 524,
]);

export function resolveRetryDelays(req: { retryDelaysMs?: number[] }): number[] {
  if (req.retryDelaysMs !== undefined) {
    return req.retryDelaysMs;
  }
  const envRaw = process.env.CODE_REVIEWER_RETRY_DELAYS_MS;
  if (envRaw !== undefined) {
    const parsed = envRaw
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0);
    return parsed;
  }
  return DEFAULT_RETRY_DELAYS_MS;
}

export interface ProviderFailureClassification {
  retryable: boolean;
  failoverEligible: boolean;
  isBillingOrAuth: boolean;
  reason: string;
}

const BILLING_QUOTA_RE =
  /insufficient_quota|quota|billing|credit\s*balance|insufficient\s*balance|insufficient\s*funds|payment\s*required|out\s*of\s*credits|exceeded\s*your\s*current|余额不足|额度不足|欠费|资源包耗尽/i;

export function classifyProviderFailure(
  err: unknown,
): ProviderFailureClassification {
  if (isAbortError(err)) {
    return {
      retryable: false,
      failoverEligible: false,
      isBillingOrAuth: false,
      reason: "",
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code || "")
      : "";

  const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(msg);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    if (BILLING_QUOTA_RE.test(msg) && [400, 402, 403, 429].includes(status)) {
      return {
        retryable: false,
        failoverEligible: true,
        isBillingOrAuth: true,
        reason: `额度/余额不足 (HTTP ${status})`,
      };
    }
    if (status === 402) {
      return {
        retryable: false,
        failoverEligible: true,
        isBillingOrAuth: true,
        reason: "额度/余额不足 (HTTP 402)",
      };
    }
    if (status === 401 || status === 403) {
      return {
        retryable: false,
        failoverEligible: true,
        isBillingOrAuth: true,
        reason: `鉴权/权限异常 (HTTP ${status})`,
      };
    }
    if (status === 404 || /model_not_found|does not exist|not found/i.test(msg)) {
      return {
        retryable: false,
        failoverEligible: true,
        isBillingOrAuth: true,
        reason: `模型或端点不可用 (HTTP ${status})`,
      };
    }
    if (RETRYABLE_HTTP_STATUSES.has(status)) {
      const label =
        status === 429
          ? "请求限流 (HTTP 429)"
          : status === 408
            ? "网关等待超时 (HTTP 408)"
            : `上游临时异常 (HTTP ${status})`;
      return {
        retryable: true,
        failoverEligible: true,
        isBillingOrAuth: false,
        reason: label,
      };
    }
    return {
      retryable: false,
      failoverEligible: status >= 500 || status === 400 && BILLING_QUOTA_RE.test(msg),
      isBillingOrAuth: false,
      reason: `HTTP ${status}`,
    };
  }

  if (BILLING_QUOTA_RE.test(msg)) {
    return {
      retryable: false,
      failoverEligible: true,
      isBillingOrAuth: true,
      reason: "额度/余额不足",
    };
  }

  // TLS / TCP / proxy / mid-stream network disconnects
  const combined = `${code} ${msg}`;
  if (
    /TLS|SSL|socket disconnected|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|other side closed/i.test(
      combined,
    )
  ) {
    return {
      retryable: true,
      failoverEligible: true,
      isBillingOrAuth: false,
      reason: "TLS/网络连接中断",
    };
  }
  if (/mid-stream|premature|aborted mid-stream|unexpected end/i.test(combined)) {
    return {
      retryable: true,
      failoverEligible: true,
      isBillingOrAuth: false,
      reason: "流式传输中断",
    };
  }
  if (/Request timed out/i.test(combined)) {
    return {
      retryable: true,
      failoverEligible: true,
      isBillingOrAuth: false,
      reason: "请求响应超时",
    };
  }

  return {
    retryable: false,
    failoverEligible: true,
    isBillingOrAuth: false,
    reason: "上游响应异常",
  };
}

function classifyRetryableError(err: unknown): string | null {
  const cls = classifyProviderFailure(err);
  return cls.retryable ? cls.reason : null;
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new RequestAbortedError());
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RequestAbortedError());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function callProviderTurnOnce(
  req: ProviderTurnRequest,
): Promise<ProviderTurnResponse> {
  switch (req.profile.protocol) {
    case "openai_chat":
      return callOpenAiChat(req);
    case "openai_responses":
      return callOpenAiResponses(req);
    case "anthropic_messages":
      return callAnthropicMessages(req);
    default:
      throw new Error(
        `Unsupported protocol: ${String((req.profile as { protocol?: unknown }).protocol)}`,
      );
  }
}

export async function callProviderTurn(
  req: ProviderTurnRequest,
): Promise<ProviderTurnResponse> {
  const retryDelays = resolveRetryDelays(req);
  const maxRetries = retryDelays.length;

  for (let attempt = 0; ; attempt++) {
    if (req.signal?.aborted) {
      throw new RequestAbortedError();
    }
    try {
      return await callProviderTurnOnce(req);
    } catch (err) {
      if (req.signal?.aborted || isAbortError(err)) {
        throw err;
      }
      const reason = classifyRetryableError(err);
      if (!reason || attempt >= maxRetries) {
        throw err;
      }
      const delayMs = retryDelays[attempt];
      try {
        req.onRetry?.({
          phase: "waiting",
          attempt: attempt + 1,
          maxRetries,
          delayMs,
          reason,
        });
      } catch {
        // never let progress callback errors abort retry
      }
      await sleepWithAbort(delayMs, req.signal);
      try {
        req.onRetry?.({
          phase: "retrying",
          attempt: attempt + 1,
          maxRetries,
          delayMs,
          reason,
        });
      } catch {
        // ignore callback errors
      }
    }
  }
}

export interface FailoverCallParams {
  profile: ProfileStored;
  fallbackProfiles?: ProfileStored[];
  exhaustedProfileIds?: Set<string>;
  systemPrompt: string;
  messages: ProviderConversationMessage[];
  tools?: ProviderToolDefinition[];
  promptCacheKey?: string;
  signal?: AbortSignal;
  retryDelaysMs?: number[];
  onRetry?: (info: ProviderRetryInfo & { profile: ProfileStored }) => void;
  onFailoverAttempt?: (info: {
    from: ProfileStored;
    to: ProfileStored;
    reason: string;
    failuresOnSource: number;
  }) => void;
}

export interface FailoverCallResult {
  response: ProviderTurnResponse;
  profile: ProfileStored;
  switchedFrom?: { profile: ProfileStored; reason: string };
}

/**
 * Strips protocol-specific `rawAssistantState` and normalizes tool call IDs so
 * deep-mode conversations can seamlessly fail over across OpenAI Chat,
 * OpenAI Responses, and Anthropic Messages without schema mismatches.
 */
export function sanitizeMessagesForFailover(
  messages: ProviderConversationMessage[],
): ProviderConversationMessage[] {
  const idMap = new Map<string, string>();
  let nextId = 1;
  const mapId = (raw: string): string => {
    const existing = idMap.get(raw);
    if (existing) return existing;
    const safe = /^[a-zA-Z0-9_-]{1,64}$/.test(raw) ? raw : `call_${nextId++}`;
    idMap.set(raw, safe);
    return safe;
  };

  return messages.map((msg) => {
    if (msg.role === "assistant") {
      return {
        role: "assistant",
        ...(msg.text !== undefined ? { text: msg.text } : {}),
        ...(msg.toolCalls
          ? {
              toolCalls: msg.toolCalls.map((tc) => ({
                ...tc,
                id: mapId(tc.id),
              })),
            }
          : {}),
      };
    }
    if (msg.role === "tool_results" && msg.toolResults) {
      return {
        role: "tool_results",
        toolResults: msg.toolResults.map((tr) => ({
          ...tr,
          callId: mapId(tr.callId),
        })),
      };
    }
    return msg;
  });
}

function summarizeShortError(err: unknown, profile: ProfileStored): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = redactSecrets(raw, collectProfileSecrets(profile));
  const flat = redacted.replace(/\s+/g, " ").trim();
  return flat.length > 140 ? flat.slice(0, 137).trimEnd() + "…" : flat;
}

/**
 * Executes a single provider turn with automatic failover routing:
 * - When no eligible backup profiles exist, delegates directly to `callProviderTurn`
 *   (preserving exact [5s, 10s, 15s] retry and fast-fail 401 behavior).
 * - When backup profiles exist, tries each source up to 2 times before routing to the next
 *   backup profile (carrying over sanitized cross-protocol conversation history).
 */
export async function callProviderTurnWithFailover(
  params: FailoverCallParams,
): Promise<FailoverCallResult> {
  const backups = (params.fallbackProfiles ?? []).filter(
    (p) =>
      p.id !== params.profile.id &&
      !params.exhaustedProfileIds?.has(p.id),
  );

  if (backups.length === 0) {
    const response = await callProviderTurn({
      profile: params.profile,
      systemPrompt: params.systemPrompt,
      messages: params.messages,
      tools: params.tools,
      promptCacheKey: params.promptCacheKey,
      signal: params.signal,
      retryDelaysMs: params.retryDelaysMs,
      onRetry: params.onRetry
        ? (info) => params.onRetry!({ ...info, profile: params.profile })
        : undefined,
    });
    return { response, profile: params.profile };
  }

  const retryDelays = resolveRetryDelays(params);
  const candidates = [params.profile, ...backups];
  const failureSummaries: string[] = [];
  let initialReason = "";

  for (let idx = 0; idx < candidates.length; idx++) {
    const cand = candidates[idx];
    const isSwitched = idx > 0;
    const turnMessages = isSwitched
      ? sanitizeMessagesForFailover(params.messages)
      : params.messages;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (params.signal?.aborted) {
        throw new RequestAbortedError();
      }
      try {
        const response = await callProviderTurnOnce({
          profile: cand,
          systemPrompt: params.systemPrompt,
          messages: turnMessages,
          tools: params.tools,
          promptCacheKey: params.promptCacheKey,
          signal: params.signal,
        });
        return {
          response,
          profile: cand,
          ...(isSwitched
            ? {
                switchedFrom: {
                  profile: params.profile,
                  reason: initialReason || "源连续失败 2 次",
                },
              }
            : {}),
        };
      } catch (err) {
        if (params.signal?.aborted || isAbortError(err)) {
          throw err;
        }
        const cls = classifyProviderFailure(err);
        const shortErr = summarizeShortError(err, cand);
        const reasonText = cls.reason || shortErr;

        if (!cls.failoverEligible) {
          throw err;
        }

        if (attempt === 0) {
          const baseDelay = retryDelays[0] ?? 5_000;
          const delayMs = cls.isBillingOrAuth
            ? Math.min(1_000, baseDelay)
            : baseDelay;
          try {
            params.onRetry?.({
              phase: "waiting",
              attempt: 1,
              maxRetries: 1,
              delayMs,
              reason: reasonText,
              profile: cand,
            });
          } catch {
            // ignore callback errors
          }
          await sleepWithAbort(delayMs, params.signal);
          try {
            params.onRetry?.({
              phase: "retrying",
              attempt: 1,
              maxRetries: 1,
              delayMs,
              reason: reasonText,
              profile: cand,
            });
          } catch {
            // ignore callback errors
          }
          continue;
        }

        // 2nd failure on this source -> mark exhausted and fail over to next candidate
        params.exhaustedProfileIds?.add(cand.id);
        failureSummaries.push(`${cand.name} (${cand.model}): ${shortErr}`);
        if (idx === 0) {
          initialReason = reasonText;
        }
        if (idx + 1 < candidates.length) {
          try {
            params.onFailoverAttempt?.({
              from: cand,
              to: candidates[idx + 1],
              reason: reasonText,
              failuresOnSource: 2,
            });
          } catch {
            // ignore callback errors
          }
        }
      }
    }
  }

  throw new Error(
    `所有可用源均尝试失败（各失败 2 次）：${failureSummaries.join("；")}`,
  );
}

export async function fetchModelsForProfile(
  profile: Pick<
    ProfileStored,
    "base_url" | "api_key" | "protocol" | "proxy_mode" | "proxy_url" | "timeout_ms" | "custom_headers"
  >,
): Promise<FetchModelsResult> {
  const endpoint = resolveModelsUrl(profile.base_url);
  const displayEndpoint = sanitizeDisplayUrl(endpoint);
  const secrets = collectProfileSecrets(profile);
  const start = Date.now();
  const timeoutMs = Math.min(profile.timeout_ms ?? 30_000, 30_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const buildHeaders = (useAnthropicAuth: boolean): Record<string, string> => {
    const h: Record<string, string> = {
      Accept: "application/json",
    };
    if (useAnthropicAuth) {
      h["anthropic-version"] = "2023-06-01";
      if (profile.api_key) h["x-api-key"] = profile.api_key;
    } else {
      if (profile.api_key) h["Authorization"] = `Bearer ${profile.api_key}`;
    }
    return { ...h, ...(profile.custom_headers || {}) };
  };

  try {
    const preferAnthropic = profile.protocol === "anthropic_messages";
    let res = await sendHttpRequest({
      url: endpoint,
      method: "GET",
      headers: buildHeaders(preferAnthropic),
      timeoutMs,
      proxyMode: profile.proxy_mode,
      proxyUrl: profile.proxy_url,
      signal: controller.signal,
    });

    if ((res.statusCode === 401 || res.statusCode === 403) && profile.api_key) {
      res = await sendHttpRequest({
        url: endpoint,
        method: "GET",
        headers: buildHeaders(!preferAnthropic),
        timeoutMs,
        proxyMode: profile.proxy_mode,
        proxyUrl: profile.proxy_url,
        signal: controller.signal,
      });
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      return {
        ok: false,
        endpoint: displayEndpoint,
        status_code: res.statusCode,
        latency_ms: res.latencyMs,
        models: [],
        error: redactSecrets(
          extractErrorMessage(res.statusCode, res.bodyText),
          secrets,
        ),
      };
    }

    const parsed = safeJsonParse(res.bodyText);
    if (!isRecognizedModelsPayload(parsed)) {
      return {
        ok: false,
        endpoint: displayEndpoint,
        status_code: res.statusCode,
        latency_ms: res.latencyMs,
        models: [],
        error: `Endpoint returned HTTP ${res.statusCode} with unrecognized /models JSON format.`,
      };
    }
    const models = normalizeModelList(parsed);
    return {
      ok: true,
      endpoint: displayEndpoint,
      status_code: res.statusCode,
      latency_ms: res.latencyMs,
      models,
    };
  } catch (err) {
    return {
      ok: false,
      endpoint: displayEndpoint,
      status_code: null,
      latency_ms: Date.now() - start,
      models: [],
      error: redactSecrets(
        controller.signal.aborted
          ? `Request timed out after ${timeoutMs}ms`
          : err instanceof Error
            ? err.message
            : String(err),
        secrets,
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

function isRecognizedModelsPayload(parsed: unknown): boolean {
  if (Array.isArray(parsed)) return true;
  if (!parsed || typeof parsed !== "object") return false;
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj.data) || Array.isArray(obj.models)) return true;
  if (
    obj.data &&
    typeof obj.data === "object" &&
    Array.isArray((obj.data as Record<string, unknown>).models)
  ) {
    return true;
  }
  return false;
}

export function normalizeModelList(parsed: unknown): ModelListItem[] {
  let rawList: unknown[] = [];
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      rawList = obj.data;
    } else if (Array.isArray(obj.models)) {
      rawList = obj.models;
    } else if (
      obj.data &&
      typeof obj.data === "object" &&
      Array.isArray((obj.data as Record<string, unknown>).models)
    ) {
      rawList = (obj.data as Record<string, unknown>).models as unknown[];
    }
  }

  const seen = new Map<string, ModelListItem>();
  for (const item of rawList) {
    if (typeof item === "string" && item.trim()) {
      const id = item.trim();
      if (!seen.has(id)) seen.set(id, { id });
      continue;
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const rawId =
        (typeof obj.id === "string" && obj.id) ||
        (typeof obj.model === "string" && obj.model) ||
        (typeof obj.name === "string" && obj.name.replace(/^models\//, "")) ||
        "";
      const id = rawId.trim();
      if (!id) continue;
      if (!seen.has(id)) {
        seen.set(id, {
          id,
          owned_by:
            typeof obj.owned_by === "string" ? obj.owned_by : undefined,
          display_name:
            typeof obj.display_name === "string"
              ? obj.display_name
              : typeof obj.displayName === "string"
                ? obj.displayName
                : undefined,
        });
      }
    }
  }

  return Array.from(seen.values()).sort((a, b) => a.id.localeCompare(b.id));
}

export async function testProfileConnection(
  profile: ProfileStored,
): Promise<TestConnectionResult> {
  const start = Date.now();
  const hasModel = Boolean(profile.model && profile.model.trim());

  if (!hasModel) {
    const modelsRes = await fetchModelsForProfile(profile);
    return {
      ok: modelsRes.ok,
      endpoint: modelsRes.endpoint,
      status_code: modelsRes.status_code,
      latency_ms: modelsRes.latency_ms,
      message: modelsRes.ok
        ? `Connected to /models (${modelsRes.models.length} models found). Set a model name to test inference.`
        : "Failed to reach /models endpoint.",
      error: modelsRes.error,
    };
  }

  const endpoint = resolveEndpointUrl(profile.base_url, profile.protocol);
  const displayEndpoint = sanitizeDisplayUrl(endpoint);
  const secrets = collectProfileSecrets(profile);
  const timeoutMs = Math.min(profile.timeout_ms ?? 30_000, 30_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const testProfile: ProfileStored = {
      ...profile,
      reasoning_effort: "off",
      timeout_ms: timeoutMs,
    };
    const resp = await callProviderTurn({
      profile: testProfile,
      systemPrompt: "You are a connectivity check endpoint. Reply briefly with OK.",
      messages: [{ role: "user", text: "Ping. Reply with OK." }],
      maxTokensOverride: 32,
      signal: controller.signal,
      retryDelaysMs: [],
    });
    const replyText = redactSecrets((resp.text || "").trim(), secrets);
    if (!replyText) {
      return {
        ok: false,
        endpoint: displayEndpoint,
        status_code: 200,
        latency_ms: Date.now() - start,
        model_used: profile.model,
        message: "Connection test failed.",
        error: `Endpoint returned HTTP 200 with empty reply (stopReason=${resp.stopReason ?? "unknown"}). Check protocol or base_url.`,
      };
    }
    return {
      ok: true,
      endpoint: displayEndpoint,
      status_code: 200,
      latency_ms: Date.now() - start,
      model_used: profile.model,
      message: `Connected (${profile.protocol} / ${profile.model}). Reply: "${replyText.slice(0, 60)}"`,
    };
  } catch (err) {
    const errMsg = redactSecrets(
      controller.signal.aborted
        ? `Connection test timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err),
      secrets,
    );
    const statusMatch = /^HTTP\s+(\d{3})/i.exec(errMsg);
    return {
      ok: false,
      endpoint: displayEndpoint,
      status_code: statusMatch ? Number(statusMatch[1]) : null,
      latency_ms: Date.now() - start,
      model_used: profile.model,
      message: "Connection test failed.",
      error: errMsg,
    };
  } finally {
    clearTimeout(timer);
  }
}
