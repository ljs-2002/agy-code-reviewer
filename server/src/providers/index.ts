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
import type { ProviderTurnRequest, ProviderTurnResponse } from "./types.js";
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

function resolveRetryDelays(req: ProviderTurnRequest): number[] {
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

function classifyRetryableError(err: unknown): string | null {
  if (isAbortError(err)) return null;
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code || "")
      : "";

  // HTTP status errors from provider adapters ("HTTP 502: ...", "HTTP 429: ...")
  const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(msg);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    if (!RETRYABLE_HTTP_STATUSES.has(status)) return null;
    if (status === 429) return "请求限流 (HTTP 429)";
    if (status === 408) return "网关等待超时 (HTTP 408)";
    return `上游临时异常 (HTTP ${status})`;
  }

  // TLS / TCP / proxy / mid-stream network disconnects
  const combined = `${code} ${msg}`;
  if (
    /TLS|SSL|socket disconnected|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|other side closed/i.test(
      combined,
    )
  ) {
    return "TLS/网络连接中断";
  }
  if (/mid-stream|premature|aborted mid-stream|unexpected end/i.test(combined)) {
    return "流式传输中断";
  }
  if (/Request timed out/i.test(combined)) {
    return "请求响应超时";
  }

  return null;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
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
