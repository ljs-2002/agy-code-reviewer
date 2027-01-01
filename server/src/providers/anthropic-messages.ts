import type { ReasoningEffort, ReviewUsage } from "../../../shared/types.js";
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

const EFFORT_TO_BUDGET: Record<
  Exclude<ReasoningEffort, "default" | "off">,
  number
> = {
  minimal: 2048,
  low: 4096,
  medium: 10240,
  high: 20480,
  xhigh: 32768,
  max: 49152,
};

export function buildAnthropicPayload(
  req: ProviderTurnRequest,
  stream = true,
  useCacheControl = true,
): {
  payload: Record<string, unknown>;
  extraHeaders: Record<string, string>;
} {
  const { profile, systemPrompt, messages, tools, maxTokensOverride } = req;

  const wireMessages: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (msg.role === "user") {
      wireMessages.push({
        role: "user",
        content: msg.text ?? "",
      });
    } else if (msg.role === "assistant") {
      if (
        Array.isArray(msg.rawAssistantState) &&
        msg.rawAssistantState.length > 0
      ) {
        wireMessages.push({
          role: "assistant",
          content: msg.rawAssistantState,
        });
      } else {
        const blocks: Array<Record<string, unknown>> = [];
        if (msg.text && msg.text.length > 0) {
          blocks.push({ type: "text", text: msg.text });
        }
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            blocks.push({
              type: "tool_use",
              id: tc.id,
              name: tc.name,
              input: tc.arguments ?? {},
            });
          }
        }
        wireMessages.push({ role: "assistant", content: blocks });
      }
    } else if (msg.role === "tool_results" && msg.toolResults) {
      wireMessages.push({
        role: "user",
        content: msg.toolResults.map((tr) => ({
          type: "tool_result",
          tool_use_id: tr.callId,
          content: tr.output,
          ...(tr.isError ? { is_error: true } : {}),
        })),
      });
    }
  }

  const baseMaxTokens = maxTokensOverride ?? profile.max_tokens ?? 4096;
  const payload: Record<string, unknown> = {
    model: profile.model,
    system: useCacheControl
      ? [
          {
            type: "text",
            text: systemPrompt,
            cache_control: { type: "ephemeral" },
          },
        ]
      : systemPrompt,
    messages: wireMessages,
    max_tokens: baseMaxTokens,
    stream,
  };

  if (useCacheControl && wireMessages.length >= 2) {
    for (let i = wireMessages.length - 1; i >= 0; i--) {
      const m = wireMessages[i];
      if (m.role !== "user") continue;
      if (typeof m.content === "string" && m.content.length > 0) {
        m.content = [
          {
            type: "text",
            text: m.content,
            cache_control: { type: "ephemeral" },
          },
        ];
        break;
      }
      if (Array.isArray(m.content) && m.content.length > 0) {
        const lastIdx = m.content.length - 1;
        const lastBlock = m.content[lastIdx] as Record<string, unknown>;
        if (lastBlock && typeof lastBlock === "object") {
          m.content = [
            ...m.content.slice(0, lastIdx),
            { ...lastBlock, cache_control: { type: "ephemeral" } },
          ];
          break;
        }
      }
    }
  }

  const extraHeaders: Record<string, string> = {};
  const effort = profile.reasoning_effort;

  if (
    effort &&
    effort !== "default" &&
    effort !== "off" &&
    !maxTokensOverride
  ) {
    const budget =
      typeof profile.thinking_budget_tokens === "number" &&
      profile.thinking_budget_tokens >= 1024
        ? Math.round(profile.thinking_budget_tokens)
        : EFFORT_TO_BUDGET[effort];

    payload.thinking = {
      type: "enabled",
      budget_tokens: budget,
    };
    payload.max_tokens = Math.max(baseMaxTokens, budget + 4096);
  }

  if (profile.fast_mode) {
    payload.speed = "fast";
    extraHeaders["anthropic-beta"] = "fast-mode-2026-02-01";
  }

  if (tools && tools.length > 0) {
    payload.tools = tools.map((t, idx) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(useCacheControl && idx === tools.length - 1
        ? { cache_control: { type: "ephemeral" } }
        : {}),
    }));
  }

  return { payload, extraHeaders };
}

export async function callAnthropicMessages(
  req: ProviderTurnRequest,
): Promise<ProviderTurnResponse> {
  const { profile, signal } = req;
  const endpoint = resolveEndpointUrl(profile.base_url, "anthropic_messages");
  let { payload, extraHeaders } = buildAnthropicPayload(req, true, true);

  const buildHeaders = (extra: Record<string, string>) => ({
    "Content-Type": "application/json",
    Accept: "text/event-stream, application/json",
    "anthropic-version": "2023-06-01",
    ...(profile.api_key ? { "x-api-key": profile.api_key } : {}),
    ...extra,
    ...(profile.custom_headers || {}),
  });

  let res = await sendHttpRequest({
    url: endpoint,
    method: "POST",
    headers: buildHeaders(extraHeaders),
    body: JSON.stringify(payload),
    timeoutMs: profile.timeout_ms ?? 120_000,
    proxyMode: profile.proxy_mode,
    proxyUrl: profile.proxy_url,
    signal,
  });

  // Compatibility fallback: some Anthropic-compatible relays reject cache_control blocks
  if (res.statusCode === 400 && /cache_control|ephemeral/i.test(res.bodyText)) {
    ({ payload, extraHeaders } = buildAnthropicPayload(req, true, false));
    res = await sendHttpRequest({
      url: endpoint,
      method: "POST",
      headers: buildHeaders(extraHeaders),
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
    trimmedStart.startsWith("event:") ||
    trimmedStart.startsWith("data:")
  ) {
    return parseAnthropicSse(res.bodyText);
  }

  const parsed = safeJsonParse(res.bodyText) as Record<string, unknown> | null;
  if (!parsed) {
    throw new Error(
      `Invalid JSON response from Anthropic Messages endpoint (${endpoint}).`,
    );
  }
  return parseAnthropicJson(parsed);
}

export function parseAnthropicSse(sseText: string): ProviderTurnResponse {
  const lines = sseText.split(/\r?\n/);
  const blocks = new Map<
    number,
    {
      type: string;
      text?: string;
      thinking?: string;
      signature?: string;
      data?: string;
      id?: string;
      name?: string;
      inputJson?: string;
      inputObj?: Record<string, unknown>;
    }
  >();

  let inputTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  let outputTokens: number | undefined;
  let stopReason: string | undefined;
  let sawMessageStop = false;

  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    const evt = safeJsonParse(data) as Record<string, unknown> | null;
    if (!evt) continue;

    const evtType = String(evt.type || "");
    if (evtType === "message_stop") {
      sawMessageStop = true;
      continue;
    }
    if (evtType === "error") {
      const errObj = evt.error as Record<string, unknown> | undefined;
      throw new Error(
        `Anthropic stream error: ${String(errObj?.message || JSON.stringify(evt))}`,
      );
    }

    if (evtType === "message_start") {
      const msg = evt.message as Record<string, unknown> | undefined;
      const u = msg?.usage as Record<string, unknown> | undefined;
      if (u) {
        inputTokens = toNumber(u.input_tokens) ?? inputTokens;
        cachedInputTokens =
          toNumber(u.cache_read_input_tokens) ?? cachedInputTokens;
        outputTokens = toNumber(u.output_tokens) ?? outputTokens;
      }
    } else if (evtType === "content_block_start") {
      const idx = Number(evt.index ?? 0);
      const cb = (evt.content_block || {}) as Record<string, unknown>;
      const type = String(cb.type || "text");
      blocks.set(idx, {
        type,
        text: typeof cb.text === "string" ? cb.text : "",
        thinking: typeof cb.thinking === "string" ? cb.thinking : "",
        signature: typeof cb.signature === "string" ? cb.signature : "",
        data: typeof cb.data === "string" ? cb.data : undefined,
        id: typeof cb.id === "string" ? cb.id : undefined,
        name: typeof cb.name === "string" ? cb.name : undefined,
        inputJson: "",
        inputObj:
          cb.input &&
          typeof cb.input === "object" &&
          Object.keys(cb.input as object).length > 0
            ? (cb.input as Record<string, unknown>)
            : undefined,
      });
    } else if (evtType === "content_block_delta") {
      const idx = Number(evt.index ?? 0);
      const delta = (evt.delta || {}) as Record<string, unknown>;
      const block = blocks.get(idx);
      if (!block) continue;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        block.text = (block.text || "") + delta.text;
      } else if (
        delta.type === "thinking_delta" &&
        typeof delta.thinking === "string"
      ) {
        block.thinking = (block.thinking || "") + delta.thinking;
      } else if (
        delta.type === "signature_delta" &&
        typeof delta.signature === "string"
      ) {
        block.signature = (block.signature || "") + delta.signature;
      } else if (
        delta.type === "input_json_delta" &&
        typeof delta.partial_json === "string"
      ) {
        block.inputJson = (block.inputJson || "") + delta.partial_json;
      }
    } else if (evtType === "message_delta") {
      const delta = evt.delta as Record<string, unknown> | undefined;
      if (typeof delta?.stop_reason === "string") {
        stopReason = delta.stop_reason;
      }
      const u = evt.usage as Record<string, unknown> | undefined;
      if (u) {
        cachedInputTokens =
          toNumber(u.cache_read_input_tokens) ?? cachedInputTokens;
        outputTokens = toNumber(u.output_tokens) ?? outputTokens;
      }
    }
  }

  const orderedBlocks: Array<Record<string, unknown>> = [];
  const textParts: string[] = [];
  const toolCalls: ProviderToolCall[] = [];

  for (const [, b] of Array.from(blocks.entries()).sort((a, b) => a[0] - b[0])) {
    if (b.type === "text") {
      const t = b.text || "";
      textParts.push(t);
      orderedBlocks.push({ type: "text", text: t });
    } else if (b.type === "thinking") {
      orderedBlocks.push({
        type: "thinking",
        thinking: b.thinking || "",
        ...(b.signature ? { signature: b.signature } : {}),
      });
    } else if (b.type === "redacted_thinking") {
      orderedBlocks.push({
        type: "redacted_thinking",
        data: b.data || "",
      });
    } else if (b.type === "tool_use") {
      const input =
        b.inputJson && b.inputJson.trim()
          ? parseToolArguments(b.inputJson)
          : b.inputObj ?? {};
      const id = b.id || `toolu_${toolCalls.length}`;
      const name = b.name || "";
      toolCalls.push({ id, name, arguments: input });
      orderedBlocks.push({ type: "tool_use", id, name, input });
    }
  }

  const usage: ReviewUsage | undefined =
    inputTokens !== undefined ||
    cachedInputTokens !== undefined ||
    outputTokens !== undefined
      ? {
          input_tokens: inputTokens,
          ...(cachedInputTokens !== undefined
            ? { cached_input_tokens: cachedInputTokens }
            : {}),
          output_tokens: outputTokens,
          total_tokens:
            inputTokens !== undefined && outputTokens !== undefined
              ? inputTokens + outputTokens
              : undefined,
        }
      : undefined;

  return {
    text: textParts.join("\n").trim(),
    toolCalls,
    usage,
    stopReason: stopReason ?? (sawMessageStop ? "end_turn" : "incomplete"),
    rawAssistantState: orderedBlocks.length > 0 ? orderedBlocks : undefined,
  };
}

function parseAnthropicJson(
  parsed: Record<string, unknown>,
): ProviderTurnResponse {
  const blocks = Array.isArray(parsed.content)
    ? (parsed.content as Array<Record<string, unknown>>)
    : [];

  const textParts: string[] = [];
  const toolCalls: ProviderToolCall[] = [];

  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: String(block.id || `toolu_${toolCalls.length}`),
        name: String(block.name || ""),
        arguments: parseToolArguments(block.input),
      });
    }
  }

  const usageObj = parsed.usage as Record<string, unknown> | undefined;
  const inputTokens = toNumber(usageObj?.input_tokens);
  const cachedInputTokens = toNumber(usageObj?.cache_read_input_tokens);
  const outputTokens = toNumber(usageObj?.output_tokens);
  const usage: ReviewUsage | undefined = usageObj
    ? {
        input_tokens: inputTokens,
        ...(cachedInputTokens !== undefined
          ? { cached_input_tokens: cachedInputTokens }
          : {}),
        output_tokens: outputTokens,
        total_tokens:
          inputTokens !== undefined && outputTokens !== undefined
            ? inputTokens + outputTokens
            : undefined,
      }
    : undefined;

  return {
    text: textParts.join("\n").trim(),
    toolCalls,
    usage,
    stopReason:
      typeof parsed.stop_reason === "string" ? parsed.stop_reason : undefined,
    rawAssistantState: blocks.length > 0 ? blocks : undefined,
  };
}

function toNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
