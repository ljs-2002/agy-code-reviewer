import {
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { createContext, useContext } from "react";

export type ToolCaller = <T>(
  name: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export interface HostCaps {
  message: boolean;
  updateModelContext: boolean;
  openLinks: boolean;
}

export interface BridgeValue {
  call: ToolCaller;
  caps: HostCaps;
}

export const BridgeContext = createContext<BridgeValue | null>(null);

export function useBridge(): BridgeValue {
  const v = useContext(BridgeContext);
  if (!v) throw new Error("BridgeContext missing");
  return v;
}

/** Unwraps a CallToolResult into its JSON payload; throws on isError. */
export function unwrapToolResult<T>(res: unknown): T {
  const r = res as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
  let payload: unknown = r?.structuredContent;
  if (payload === undefined) {
    const text = r?.content?.find((c) => c.type === "text")?.text;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { error: text };
      }
    }
  }
  if (r?.isError) {
    const msg = (payload as { error?: string } | undefined)?.error;
    throw new Error(msg || "工具调用失败");
  }
  if (payload === undefined) throw new Error("空响应");
  return payload as T;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyHostContext(ctx: any): void {
  if (!ctx) return;
  if (ctx.theme === "light" || ctx.theme === "dark") applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}
