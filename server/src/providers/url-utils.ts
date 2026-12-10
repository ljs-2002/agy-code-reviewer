import type { ApiProtocol } from "../../../shared/types.js";

function stripPathnameTrailingSlash(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "/" ? "" : trimmed;
}

function endsWithVersionSegment(pathname: string): boolean {
  return /\/v\d+(?:beta\d*|alpha\d*)?$/i.test(pathname);
}

/**
 * Resolves the concrete API endpoint URL from a user-provided base_url and protocol.
 * Operates strictly on URL.pathname so query parameters are preserved and fragments stripped.
 */
export function resolveEndpointUrl(
  baseUrl: string,
  protocol: ApiProtocol,
): string {
  const parsed = new URL(baseUrl.trim());
  parsed.hash = "";
  const pathname = stripPathnameTrailingSlash(parsed.pathname);

  if (protocol === "openai_chat") {
    if (!/\/chat\/completions$/i.test(pathname)) {
      parsed.pathname = endsWithVersionSegment(pathname)
        ? `${pathname}/chat/completions`
        : `${pathname}/v1/chat/completions`;
    } else {
      parsed.pathname = pathname;
    }
    return parsed.toString();
  }

  if (protocol === "openai_responses") {
    if (!/\/responses$/i.test(pathname)) {
      parsed.pathname = endsWithVersionSegment(pathname)
        ? `${pathname}/responses`
        : `${pathname}/v1/responses`;
    } else {
      parsed.pathname = pathname;
    }
    return parsed.toString();
  }

  // anthropic_messages
  if (!/\/messages$/i.test(pathname)) {
    parsed.pathname = endsWithVersionSegment(pathname)
      ? `${pathname}/messages`
      : `${pathname}/v1/messages`;
  } else {
    parsed.pathname = pathname;
  }
  return parsed.toString();
}

export function resolveModelsUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl.trim());
  parsed.hash = "";
  let pathname = stripPathnameTrailingSlash(parsed.pathname)
    .replace(/\/chat\/completions$/i, "")
    .replace(/\/responses$/i, "")
    .replace(/\/messages$/i, "");

  if (!/\/models$/i.test(pathname)) {
    parsed.pathname = endsWithVersionSegment(pathname)
      ? `${pathname}/models`
      : `${pathname}/v1/models`;
  } else {
    parsed.pathname = pathname;
  }
  return parsed.toString();
}

export function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { _raw: trimmed };
    }
  }
  return {};
}

export function extractErrorMessage(statusCode: number, bodyText: string): string {
  const parsed = safeJsonParse(bodyText) as Record<string, unknown> | null;
  if (parsed) {
    const err = parsed.error;
    if (typeof err === "string" && err.trim()) {
      return `HTTP ${statusCode}: ${err.trim()}`;
    }
    if (err && typeof err === "object") {
      const errObj = err as Record<string, unknown>;
      const msg =
        (typeof errObj.message === "string" && errObj.message) ||
        (typeof errObj.type === "string" && errObj.type) ||
        JSON.stringify(errObj);
      return `HTTP ${statusCode}: ${msg}`;
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return `HTTP ${statusCode}: ${parsed.message.trim()}`;
    }
  }
  const snippet = bodyText.trim().slice(0, 400);
  return `HTTP ${statusCode}${snippet ? `: ${snippet}` : ""}`;
}
