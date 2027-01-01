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

export function buildOpenAiResponsesPayload(
  req: ProviderTurnRequest,
  streamOrOpts:
    | boolean
    | {
        stream?: boolean;
        includeEncryptedReasoning?: boolean;
        includePromptCacheKey?: boolean;
        includeParallelToolCalls?: boolean;
      } = true,
  includeEncryptedReasoningArg = true,
): Record<string, unknown> {
  const opts =
    typeof streamOrOpts === "boolean"
      ? {
          stream: streamOrOpts,
          includeEncryptedReasoning: includeEncryptedReasoningArg,
          includePromptCacheKey: true,
          includeParallelToolCalls: true,
        }
      : {
          stream: streamOrOpts.stream ?? true,
          includeEncryptedReasoning:
            streamOrOpts.includeEncryptedReasoning ?? true,
          includePromptCacheKey: streamOrOpts.includePromptCacheKey ?? true,
          includeParallelToolCalls: streamOrOpts.includeParallelToolCalls ?? true,
        };
  const { profile, systemPrompt, messages, tools, maxTokensOverride } = req;

  const input: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (msg.role === "user") {
      input.push({
        type: "message",
        role: "user",
        content: msg.text ?? "",
      });
    } else if (msg.role === "assistant") {
      if (
        Array.isArray(msg.rawAssistantState) &&
        msg.rawAssistantState.length > 0
      ) {
        for (const item of msg.rawAssistantState) {
          if (item && typeof item === "object") {
            input.push(item as Record<string, unknown>);
          }
        }
      } else {
        if (msg.text && msg.text.length > 0) {
          input.push({
            type: "message",
            role: "assistant",
            content: msg.text,
          });
        }
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            input.push({
              type: "function_call",
              call_id: tc.id,
              name: tc.name,
              arguments: tc.rawArguments ?? JSON.stringify(tc.arguments ?? {}),
            });
          }
        }
      }
    } else if (msg.role === "tool_results" && msg.toolResults) {
      for (const tr of msg.toolResults) {
        input.push({
          type: "function_call_output",
          call_id: tr.callId,
          output: tr.output,
        });
      }
    }
  }

  const payload: Record<string, unknown> = {
    model: profile.model,
    instructions: systemPrompt,
    input,
    store: false,
    stream: opts.stream,
    max_output_tokens: maxTokensOverride ?? profile.max_tokens ?? 4096,
  };

  if (req.promptCacheKey && opts.includePromptCacheKey) {
    payload.prompt_cache_key = req.promptCacheKey;
  }

  const effort = profile.reasoning_effort;
  if (effort && effort !== "default" && effort !== "off") {
    payload.reasoning = { effort };
    if (opts.includeEncryptedReasoning) {
      payload.include = ["reasoning.encrypted_content"];
    }
  }

  if (profile.fast_mode) {
    payload.service_tier = "priority";
  }

  if (tools && tools.length > 0) {
    payload.tools = tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
    payload.tool_choice = "auto";
    if (opts.includeParallelToolCalls) {
      payload.parallel_tool_calls = true;
    }
  }

  return payload;
}

export async function callOpenAiResponses(
  req: ProviderTurnRequest,
): Promise<ProviderTurnResponse> {
  const { profile, signal } = req;
  const endpoint = resolveEndpointUrl(profile.base_url, "openai_responses");

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream, application/json",
    ...(profile.api_key ? { Authorization: `Bearer ${profile.api_key}` } : {}),
    ...(profile.custom_headers || {}),
  };

  // Stream by default to keep gateway connections alive during long reasoning
  let payload = buildOpenAiResponsesPayload(req, true, true);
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

  // Compatibility fallback: some relays reject include=["reasoning.encrypted_content"], prompt_cache_key, or parallel_tool_calls
  if (
    res.statusCode === 400 &&
    (("include" in payload && /include|encrypted_content/i.test(res.bodyText)) ||
      ("prompt_cache_key" in payload && /prompt_cache_key|cache_key/i.test(res.bodyText)) ||
      ("parallel_tool_calls" in payload && /parallel_tool_calls/i.test(res.bodyText)))
  ) {
    const body = res.bodyText;
    const dropInclude = "include" in payload && /include|encrypted_content/i.test(body);
    const dropCacheKey =
      "prompt_cache_key" in payload && /prompt_cache_key|cache_key/i.test(body);
    const dropParallel =
      "parallel_tool_calls" in payload && /parallel_tool_calls/i.test(body);
    payload = buildOpenAiResponsesPayload(req, {
      stream: true,
      includeEncryptedReasoning: !dropInclude,
      includePromptCacheKey: !dropCacheKey,
      includeParallelToolCalls: !dropParallel,
    });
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
  const bodyObj =
    contentType.includes("text/event-stream") ||
    trimmedStart.startsWith("event:") ||
    trimmedStart.startsWith("data:")
      ? parseResponsesSse(res.bodyText)
      : (safeJsonParse(res.bodyText) as Record<string, unknown> | null);

  if (!bodyObj) {
    throw new Error(
      `Invalid response from OpenAI Responses endpoint (${endpoint}).`,
    );
  }

  return parseResponsesObject(bodyObj);
}

export function parseResponsesSse(
  sseText: string,
): Record<string, unknown> | null {
  const lines = sseText.split(/\r?\n/);
  let completedResponse: Record<string, unknown> | null = null;
  let incompleteResponse: Record<string, unknown> | null = null;
  let sawDoneSentinel = false;
  const outputItems: Array<Record<string, unknown>> = [];
  const partialFnCalls = new Map<
    string,
    { call_id: string; name: string; arguments: string }
  >();
  let deltaText = "";
  let usage: Record<string, unknown> | undefined;

  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === "[DONE]") {
      sawDoneSentinel = true;
      continue;
    }
    const evt = safeJsonParse(data) as Record<string, unknown> | null;
    if (!evt) continue;

    const evtType = String(evt.type || "");
    if (
      (evtType === "response.completed" || evtType === "response.done") &&
      evt.response &&
      typeof evt.response === "object"
    ) {
      completedResponse = evt.response as Record<string, unknown>;
    } else if (
      evtType === "response.incomplete" &&
      evt.response &&
      typeof evt.response === "object"
    ) {
      incompleteResponse = {
        ...(evt.response as Record<string, unknown>),
        status: "incomplete",
      };
    } else if (
      evtType === "response.output_item.added" &&
      evt.item &&
      typeof evt.item === "object"
    ) {
      const item = evt.item as Record<string, unknown>;
      if (item.type === "function_call") {
        const key = String(item.id || item.call_id || evt.output_index || "");
        partialFnCalls.set(key, {
          call_id: String(item.call_id || item.id || key),
          name: String(item.name || ""),
          arguments: typeof item.arguments === "string" ? item.arguments : "",
        });
      }
    } else if (
      evtType === "response.function_call_arguments.delta" &&
      typeof evt.delta === "string"
    ) {
      const key = String(evt.item_id || evt.output_index || "");
      const entry = partialFnCalls.get(key);
      if (entry) entry.arguments += evt.delta;
    } else if (
      evtType === "response.output_item.done" &&
      evt.item &&
      typeof evt.item === "object"
    ) {
      const item = evt.item as Record<string, unknown>;
      outputItems.push(item);
      if (item.id) partialFnCalls.delete(String(item.id));
    } else if (
      evtType === "response.output_text.delta" &&
      typeof evt.delta === "string"
    ) {
      deltaText += evt.delta;
    } else if (evtType === "error" || evtType === "response.failed") {
      const errObj = (evt.error ||
        (evt.response as Record<string, unknown> | undefined)?.error) as
        | Record<string, unknown>
        | undefined;
      const msg = errObj?.message || evt.message || JSON.stringify(evt);
      throw new Error(`Responses stream error: ${String(msg)}`);
    }

    if (evt.usage && typeof evt.usage === "object") {
      usage = evt.usage as Record<string, unknown>;
    }
  }

  if (completedResponse) return completedResponse;
  if (incompleteResponse) return incompleteResponse;

  // Fallback synthesis if relay omitted response.completed: only mark completed if [DONE] arrived
  for (const fc of partialFnCalls.values()) {
    outputItems.push({
      type: "function_call",
      call_id: fc.call_id,
      name: fc.name,
      arguments: fc.arguments,
    });
  }
  if (outputItems.length > 0 || deltaText) {
    return {
      output: outputItems,
      output_text: deltaText,
      status: sawDoneSentinel ? "completed" : "incomplete",
      ...(usage ? { usage } : {}),
    };
  }
  return null;
}

function parseResponsesObject(
  body: Record<string, unknown>,
): ProviderTurnResponse {
  const output = Array.isArray(body.output)
    ? (body.output as Array<Record<string, unknown>>)
    : [];

  const textParts: string[] = [];
  const toolCalls: ProviderToolCall[] = [];
  const preservedItems: Array<Record<string, unknown>> = [];

  for (const item of output) {
    const type = String(item.type || "");
    if (type === "function_call") {
      const callId = String(
        item.call_id || item.id || `call_${toolCalls.length}`,
      );
      const rawArgs =
        typeof item.arguments === "string"
          ? item.arguments
          : JSON.stringify(item.arguments ?? {});
      toolCalls.push({
        id: callId,
        name: String(item.name || ""),
        arguments: parseToolArguments(rawArgs),
        rawArguments: rawArgs,
      });
      preservedItems.push({
        type: "function_call",
        call_id: callId,
        name: String(item.name || ""),
        arguments: rawArgs,
      });
    } else if (type === "message") {
      const content = Array.isArray(item.content)
        ? (item.content as Array<Record<string, unknown>>)
        : [];
      for (const part of content) {
        if (
          (part.type === "output_text" || part.type === "text") &&
          typeof part.text === "string"
        ) {
          textParts.push(part.text);
        }
      }
      preservedItems.push(item);
    } else if (type === "reasoning") {
      preservedItems.push(item);
    }
  }

  let text = textParts.join("\n").trim();
  if (!text && typeof body.output_text === "string") {
    text = body.output_text.trim();
  }

  const usageObj = body.usage as Record<string, unknown> | undefined;
  const cachedTokens = usageObj
    ? (toNumber(
        (usageObj.input_tokens_details as Record<string, unknown> | undefined)
          ?.cached_tokens,
      ) ?? toNumber(usageObj.cached_tokens))
    : undefined;
  const usage: ReviewUsage | undefined = usageObj
    ? {
        input_tokens: toNumber(usageObj.input_tokens),
        ...(cachedTokens !== undefined
          ? { cached_input_tokens: cachedTokens }
          : {}),
        output_tokens: toNumber(usageObj.output_tokens),
        total_tokens: toNumber(usageObj.total_tokens),
      }
    : undefined;

  return {
    text,
    toolCalls,
    usage,
    stopReason: typeof body.status === "string" ? body.status : undefined,
    rawAssistantState: preservedItems.length > 0 ? preservedItems : undefined,
  };
}

function toNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
