import http from "node:http";
import https from "node:https";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import type { ProxyMode } from "../../shared/types.js";

export class RequestAbortedError extends Error {
  readonly isAbort = true;
  constructor(message = "Request cancelled") {
    super(message);
    this.name = "RequestAbortedError";
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; isAbort?: boolean; code?: string };
  return (
    e.isAbort === true ||
    e.name === "AbortError" ||
    e.name === "RequestAbortedError" ||
    e.code === "ABORT_ERR"
  );
}

export interface HttpRequestOptions {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  proxyMode: ProxyMode;
  proxyUrl?: string;
  signal?: AbortSignal;
  /** Optional incremental text chunk callback for streaming responses. */
  onChunk?: (chunkText: string) => void;
}

export interface HttpResponseResult {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  bodyText: string;
  latencyMs: number;
}

export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024; // 20 MiB safety cap

function parseNoProxyEntry(entry: string): { host: string; port?: string } {
  let trimmed = entry.trim().toLowerCase();
  if (trimmed.startsWith("*.")) {
    trimmed = trimmed.slice(1); // normalize *.example.com -> .example.com
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx > 1) {
      const host = trimmed.slice(1, closeIdx);
      const rest = trimmed.slice(closeIdx + 1);
      const port = rest.startsWith(":") ? rest.slice(1) : undefined;
      return { host, port };
    }
  }
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    return {
      host: trimmed.slice(0, firstColon),
      port: trimmed.slice(firstColon + 1) || undefined,
    };
  }
  // Unbracketed IPv6 or bare hostname
  return { host: trimmed };
}

function shouldBypassProxy(targetUrl: URL, noProxyEnv?: string): boolean {
  if (!noProxyEnv) return false;
  const host = targetUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const effectivePort =
    targetUrl.port || (targetUrl.protocol === "https:" ? "443" : "80");
  const entries = noProxyEnv
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);

  for (const raw of entries) {
    if (raw === "*") return true;
    const { host: patternHost, port: patternPort } = parseNoProxyEntry(raw);
    if (!patternHost) continue;
    if (patternPort && patternPort !== effectivePort) continue;

    if (patternHost === host) return true;
    if (patternHost.startsWith(".") && host.endsWith(patternHost)) return true;
    if (!patternHost.includes(":") && host.endsWith(`.${patternHost}`)) {
      return true;
    }
  }
  return false;
}

export function resolveEffectiveProxyUrl(
  targetUrl: URL,
  proxyMode: ProxyMode,
  customProxyUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (proxyMode === "direct") {
    return null;
  }

  if (proxyMode === "custom") {
    const trimmed = (customProxyUrl || "").trim();
    if (!trimmed) {
      throw new Error("proxy_mode is 'custom' but proxy_url is empty.");
    }
    return trimmed;
  }

  // proxyMode === "system"
  const noProxy = env.NO_PROXY || env.no_proxy;
  if (shouldBypassProxy(targetUrl, noProxy)) {
    return null;
  }

  const isHttps = targetUrl.protocol === "https:";
  const candidate = isHttps
    ? env.HTTPS_PROXY ||
      env.https_proxy ||
      env.ALL_PROXY ||
      env.all_proxy ||
      env.HTTP_PROXY ||
      env.http_proxy
    : env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;

  return candidate?.trim() || null;
}

function createAgent(
  targetUrl: URL,
  proxyUrl: string | null,
): http.Agent | https.Agent {
  const isHttps = targetUrl.protocol === "https:";
  if (!proxyUrl) {
    return isHttps
      ? new https.Agent({ keepAlive: false })
      : new http.Agent({ keepAlive: false });
  }

  const lower = proxyUrl.toLowerCase();
  if (
    lower.startsWith("socks://") ||
    lower.startsWith("socks4://") ||
    lower.startsWith("socks5://") ||
    lower.startsWith("socks5h://")
  ) {
    return new SocksProxyAgent(proxyUrl);
  }
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    return isHttps
      ? new HttpsProxyAgent(proxyUrl)
      : new HttpProxyAgent(proxyUrl);
  }
  throw new Error(
    `Unsupported proxy URL scheme: ${proxyUrl}. Supported: http://, https://, socks5://, socks5h://`,
  );
}

export async function sendHttpRequest(
  options: HttpRequestOptions,
): Promise<HttpResponseResult> {
  if (options.signal?.aborted) {
    throw new RequestAbortedError();
  }

  const start = Date.now();
  const targetUrl = new URL(options.url);
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${targetUrl.protocol}`);
  }
  const safeUrl = `${targetUrl.origin}${targetUrl.pathname}`;

  const effectiveProxy = resolveEffectiveProxyUrl(
    targetUrl,
    options.proxyMode,
    options.proxyUrl,
  );
  const agent = createAgent(targetUrl, effectiveProxy);
  // Per-inactivity-window timeout (resets on every incoming chunk during streaming)
  const timeoutMs = options.timeoutMs ?? 120_000;
  const bodyBuf =
    options.body !== undefined ? Buffer.from(options.body, "utf8") : undefined;

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(options.headers || {}),
  };
  if (
    bodyBuf !== undefined &&
    !hasHeaderCaseInsensitive(headers, "content-length")
  ) {
    headers["Content-Length"] = String(bodyBuf.byteLength);
  }

  return new Promise<HttpResponseResult>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      fn();
    };

    const transport = targetUrl.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname.replace(/^\[|\]$/g, ""),
        port: targetUrl.port || undefined,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: options.method,
        headers,
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            const err = new Error(
              `HTTP response exceeded ${Math.round(MAX_RESPONSE_BYTES / (1024 * 1024))} MiB limit (${safeUrl})`,
            );
            req.destroy(err);
            finish(() => reject(err));
            return;
          }
          chunks.push(chunk);
          if (options.onChunk) {
            try {
              options.onChunk(chunk.toString("utf8"));
            } catch {
              // ignore chunk listener errors
            }
          }
        });
        res.on("end", () => {
          finish(() =>
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              bodyText: Buffer.concat(chunks).toString("utf8"),
              latencyMs: Date.now() - start,
            }),
          );
        });
        res.on("aborted", () => {
          if (options.signal?.aborted) {
            finish(() => reject(new RequestAbortedError()));
          } else {
            finish(() =>
              reject(
                new Error(
                  `Upstream network connection aborted mid-stream (${safeUrl})`,
                ),
              ),
            );
          }
        });
        res.on("close", () => {
          if (!res.complete) {
            if (options.signal?.aborted) {
              finish(() => reject(new RequestAbortedError()));
            } else {
              finish(() =>
                reject(
                  new Error(
                    `Upstream network connection closed prematurely mid-stream (${safeUrl})`,
                  ),
                ),
              );
            }
          }
        });
        res.on("error", (err) => {
          if (options.signal?.aborted) {
            finish(() => reject(new RequestAbortedError()));
          } else {
            finish(() => reject(err));
          }
        });
      },
    );

    const onAbort = () => {
      req.destroy(new RequestAbortedError());
      finish(() => reject(new RequestAbortedError()));
    };

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("timeout", () => {
      const err = new Error(
        `Request timed out after ${timeoutMs}ms (${safeUrl})`,
      );
      req.destroy(err);
      finish(() => reject(err));
    });
    req.on("error", (err) => {
      if (options.signal?.aborted || isAbortError(err)) {
        finish(() => reject(new RequestAbortedError()));
      } else {
        finish(() => reject(err));
      }
    });

    if (bodyBuf !== undefined) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

function hasHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}
