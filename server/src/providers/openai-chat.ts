import type { ReviewUsage } from "../../../shared/types.js";
import { sendHttpRequest } from "../http-client.js";
import type {
  ProviderToolCall,
  ProviderTurnRequest,
  ProviderTurnResponse,
} from "./types.js";
import {
  extractErrorMessage,
  parseToolArguments,
  resolveEndpointUrl,
  safeJsonParse,
} from "./url-utils.js";

export function buildOpenAiChatPayload(
  req: ProviderTurnRequest,
  opts?: {
    stream?: boolean;
    includeUsage?: boolean;
    includePromptCacheKey?: boolean;
    includeParallelToolCalls?: boolean;
  },
): Record<string, unknown> {
  const { profile, systemPrompt, messages, tools, maxTokensOverride } = req;

  const wireMessages: Array<Record<string, unknown>> = [
    { role: "system", content: systemPrompt },
  ];

  for (const msg of messages) {
    if (msg.role === "user") {
      wireMessages.push({ role: "user", content: msg.text ?? "" });
    } else if (msg.role === "assistant") {
      const assistantMsg: Record<string, unknown> = {
        role: "assistant",
        content: msg.text && msg.text.length > 0 ? msg.text : null,
      };
      if (
        msg.rawAssistantState &&
        typeof msg.rawAssistantState === "object" &&
        "reasoning_content" in (msg.rawAssistantState as Record<string, unknown>)
      ) {
        assistantMsg.reasoning_content = (
          msg.rawAssistantState as Record<string, unknown>
        ).reasoning_content;
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        assistantMsg.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.rawArguments ?? JSON.stringify(tc.arguments ?? {}),
          },
        }));
      }
      wireMessages.push(assistantMsg);
    } else if (msg.role === "tool_results" && msg.toolResults) {
      for (const tr of msg.toolResults) {
        wireMessages.push({
          role: "tool",
          tool_call_id: tr.callId,
          content: tr.output,
        });
      }
    }
  }

  const payload: Record<string, unknown> = {
    model: profile.model,
    messages: wireMessages,
  };

  if (opts?.stream) {
    payload.stream = true;
    if (opts.includeUsage) {
      payload.stream_options = { include_usage: true };
    }
  }

  const maxTokens = maxTokensOverride ?? profile.max_tokens ?? 4096;
  const effort = profile.reasoning_effort;
  const isReasoningEnabled =
    effort && effort !== "default" && effort !== "off";

  if (isReasoningEnabled) {
    payload.reasoning_effort = effort;
    payload.max_completion_tokens = maxTokens;
  } else {
    payload.max_tokens = maxTokens;
  }

  if (profile.fast_mode) {
    payload.service_tier = "priority";
  }

  if (req.promptCacheKey && opts?.includePromptCacheKey !== false) {
    payload.prompt_cache_key = req.promptCacheKey;
  }

  if (tools && tools.length > 0) {
    payload.tools = tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
    payload.tool_choice = "auto";
    if (opts?.includeParallelToolCalls !== false) {
      payload.parallel_tool_calls = true;
    }
  }

  return payload;
}

export async function callOpenAiChat(
  req: ProviderTurnRequest,
): Promise<ProviderTurnResponse> {
  const { profile, signal } = req;
  const endpoint = resolveEndpointUrl(profile.base_url, "openai_chat");
  // Enable SSE streaming by default to prevent 504 gateway timeouts during long thinking
  let payload = buildOpenAiChatPayload(req, {
    stream: true,
    includeUsage: true,
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream, application/json",
    ...(profile.api_key ? { Authorization: `Bearer ${profile.api_key}` } : {}),
    ...(profile.custom_headers || {}),
  };

  let res = await sendHttpRequest({
    url: endpoint,
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    timeoutMs: profile.timeout_ms ?? 120_000,
    proxyMode: profile.proxy_mode,
    proxyUrl: profile.proxy_url,
    signal,
  });

  // Compatibility fallback: some OpenAI-compatible gateways reject stream_options, max_completion_tokens, prompt_cache_key, or parallel_tool_calls
  if (
    res.statusCode === 400 &&
    (/stream_options/i.test(res.bodyText) ||
      ("max_completion_tokens" in payload &&
        /max_completion_tokens/i.test(res.bodyText)) ||
      ("prompt_cache_key" in payload &&
        /prompt_cache_key|cache_key/i.test(res.bodyText)) ||
      ("parallel_tool_calls" in payload &&
        /parallel_tool_calls/i.test(res.bodyText)))
  ) {
    const retryPayload = { ...payload };
    if (/stream_options/i.test(res.bodyText)) {
      delete retryPayload.stream_options;
    }
    if (
      "max_completion_tokens" in retryPayload &&
      /max_completion_tokens/i.test(res.bodyText)
    ) {
      retryPayload.max_tokens = retryPayload.max_completion_tokens;
      delete retryPayload.max_completion_tokens;
    }
    if (
      "prompt_cache_key" in retryPayload &&
      /prompt_cache_key|cache_key/i.test(res.bodyText)
    ) {
      delete retryPayload.prompt_cache_key;
    }
    if (
      "parallel_tool_calls" in retryPayload &&
      /parallel_tool_calls/i.test(res.bodyText)
    ) {
      delete retryPayload.parallel_tool_calls;
    }
    payload = retryPayload;
    res = await sendHttpRequest({
      url: endpoint,
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      timeoutMs: profile.timeout_ms ?? 120_000,
      proxyMode: profile.proxy_mode,
      proxyUrl: profile.proxy_url,
      signal,
    });
  }

  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(extractErrorMessage(res.statusCode, res.bodyText));
  }

  const contentType = String(res.headers["content-type"] || "").toLowerCase();
  const trimmedStart = res.bodyText.trimStart();
  if (
    contentType.includes("text/event-stream") ||
    trimmedStart.startsWith("data:") ||
    trimmedStart.startsWith("event:")
  ) {
    return parseOpenAiChatSse(res.bodyText);
  }

  const parsed = safeJsonParse(res.bodyText) as Record<string, unknown> | null;
  if (!parsed) {
    throw new Error(
      `Invalid JSON response from OpenAI Chat endpoint (${endpoint}).`,
    );
  }
  return parseOpenAiChatJson(parsed);
}

export function parseOpenAiChatSse(sseText: string): ProviderTurnResponse {
  const lines = sseText.split(/\r?\n/);
  let text = "";
  let reasoningContent = "";
  let stopReason: string | undefined;
  let sawDoneSentinel = false;
  let usage: ReviewUsage | undefined;
  const toolMap = new Map<
    number,
    { id: string; name: string; rawArguments: string }
  >();

  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === "[DONE]") {
      sawDoneSentinel = true;
      continue;
    }
    const chunk = safeJsonParse(data) as Record<string, unknown> | null;
    if (!chunk) continue;

    if (chunk.error) {
      const errObj = chunk.error as Record<string, unknown>;
      const msg =
        typeof errObj === "string"
          ? errObj
          : String(errObj.message || JSON.stringify(errObj));
      throw new Error(`OpenAI Chat stream error: ${msg}`);
    }

    if (chunk.usage && typeof chunk.usage === "object") {
      const u = chunk.usage as Record<string, unknown>;
      const cachedTokens = extractOpenAiChatCachedTokens(u);
      usage = {
        input_tokens: toNumber(u.prompt_tokens),
        ...(cachedTokens !== undefined
          ? { cached_input_tokens: cachedTokens }
          : {}),
        output_tokens: toNumber(u.completion_tokens),
        total_tokens: toNumber(u.total_tokens),
      };
    }

    const choices = Array.isArray(chunk.choices)
      ? (chunk.choices as Array<Record<string, unknown>>)
      : [];
    const choice = choices[0];
    if (!choice) continue;

    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      stopReason = choice.finish_reason;
    }

    const delta = (choice.delta || choice.message || {}) as Record<
      string,
      unknown
    >;
    if (typeof delta.content === "string") {
      text += delta.content;
    }
    if (typeof delta.reasoning_content === "string") {
      reasoningContent += delta.reasoning_content;
    }

    const deltaCalls = Array.isArray(delta.tool_calls)
      ? (delta.tool_calls as Array<Record<string, unknown>>)
      : [];
    for (let i = 0; i < deltaCalls.length; i++) {
      const tc = deltaCalls[i];
      const idx =
        typeof tc.index === "number" && Number.isFinite(tc.index)
          ? tc.index
          : i;
      const existing = toolMap.get(idx) ?? {
        id: `call_${idx}`,
        name: "",
        rawArguments: "",
      };
      if (typeof tc.id === "string" && tc.id) existing.id = tc.id;
      const fn = (tc.function || {}) as Record<string, unknown>;
      if (typeof fn.name === "string" && fn.name) existing.name += fn.name;
      if (typeof fn.arguments === "string")
        existing.rawArguments += fn.arguments;
      toolMap.set(idx, existing);
    }
  }

  const toolCalls: ProviderToolCall[] = Array.from(toolMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, entry]) => ({
      id: entry.id,
      name: entry.name,
      arguments: parseToolArguments(entry.rawArguments),
      rawArguments: entry.rawArguments || "{}",
    }));

  return {
    text: text.trim(),
    toolCalls,
    usage,
    stopReason: stopReason ?? (sawDoneSentinel ? "stop" : "incomplete"),
    rawAssistantState: reasoningContent
      ? { reasoning_content: reasoningContent }
      : undefined,
  };
}

function parseOpenAiChatJson(
  parsed: Record<string, unknown>,
): ProviderTurnResponse {
  const choices = Array.isArray(parsed.choices)
    ? (parsed.choices as Array<Record<string, unknown>>)
    : [];
  const choice = choices[0];
  if (!choice) {
    throw new Error("OpenAI Chat response returned no choices.");
  }

  const message = (choice.message || {}) as Record<string, unknown>;
  const text = extractTextContent(message.content);
  const rawCalls = Array.isArray(message.tool_calls)
    ? (message.tool_calls as Array<Record<string, unknown>>)
    : [];

  const toolCalls: ProviderToolCall[] = rawCalls.map((tc, idx) => {
    const fn = (tc.function || {}) as Record<string, unknown>;
    const rawArgs =
      typeof fn.arguments === "string"
        ? fn.arguments
        : JSON.stringify(fn.arguments ?? {});
    return {
      id: typeof tc.id === "string" && tc.id ? tc.id : `call_${idx}`,
      name: String(fn.name || ""),
      arguments: parseToolArguments(rawArgs),
      rawArguments: rawArgs,
    };
  });

  const usageObj = parsed.usage as Record<string, unknown> | undefined;
  const cachedTokens = usageObj
    ? extractOpenAiChatCachedTokens(usageObj)
    : undefined;
  const usage: ReviewUsage | undefined = usageObj
    ? {
        input_tokens: toNumber(usageObj.prompt_tokens),
        ...(cachedTokens !== undefined
          ? { cached_input_tokens: cachedTokens }
          : {}),
        output_tokens: toNumber(usageObj.completion_tokens),
        total_tokens: toNumber(usageObj.total_tokens),
      }
    : undefined;

  const rawAssistantState =
    typeof message.reasoning_content === "string"
      ? { reasoning_content: message.reasoning_content }
      : undefined;

  return {
    text,
    toolCalls,
    usage,
    stopReason:
      typeof choice.finish_reason === "string"
        ? choice.finish_reason
        : undefined,
    rawAssistantState,
  };
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const obj = part as Record<string, unknown>;
          if (typeof obj.text === "string") return obj.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function extractOpenAiChatCachedTokens(
  u: Record<string, unknown>,
): number | undefined {
  const details = u.prompt_tokens_details as
    | Record<string, unknown>
    | undefined;
  return (
    toNumber(details?.cached_tokens) ??
    toNumber(u.prompt_cache_hit_tokens) ??
    toNumber(u.cached_tokens)
  );
}

function toNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
