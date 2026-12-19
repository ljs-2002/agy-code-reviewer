import type {
  ApiProtocol,
  ConsensusStatus,
  ExplorationBudgetPreset,
  FindingSeverity,
  ProxyMode,
  ReasoningEffort,
  ReviewType,
  ReviewVerdict,
} from "../../../shared/types";
import type { IconName } from "../icons";
import type { Tone } from "../components/primitives";

export const PROTOCOLS: Array<{
  value: ApiProtocol;
  label: string;
  short: string;
  path: string;
  auth: string;
}> = [
  {
    value: "openai_chat",
    label: "Chat Completions",
    short: "Chat",
    path: "/v1/chat/completions",
    auth: "Authorization: Bearer",
  },
  {
    value: "openai_responses",
    label: "Responses",
    short: "Responses",
    path: "/v1/responses",
    auth: "Authorization: Bearer",
  },
  {
    value: "anthropic_messages",
    label: "Messages",
    short: "Messages",
    path: "/v1/messages",
    auth: "x-api-key + anthropic-version",
  },
];

export function protocolMeta(p: ApiProtocol) {
  return PROTOCOLS.find((x) => x.value === p) ?? PROTOCOLS[0];
}

export const BASE_URL_PRESETS: Record<ApiProtocol, Array<{ label: string; url: string }>> = {
  openai_chat: [
    { label: "OpenAI", url: "https://api.openai.com/v1" },
    { label: "OpenRouter", url: "https://openrouter.ai/api/v1" },
    { label: "DeepSeek", url: "https://api.deepseek.com/v1" },
    { label: "Custom Relay", url: "https://api.example-relay.dev/v1" },
  ],
  openai_responses: [
    { label: "OpenAI", url: "https://api.openai.com/v1" },
    { label: "Custom Relay", url: "https://api.example-relay.dev/v1" },
  ],
  anthropic_messages: [
    { label: "Anthropic", url: "https://api.anthropic.com" },
    { label: "Custom Relay", url: "https://api.example-relay.dev" },
  ],
};

export const EFFORTS: Array<{ value: ReasoningEffort; label: string; title: string }> = [
  { value: "default", label: "默认", title: "不发送思考强度字段" },
  { value: "off", label: "关闭", title: "不发送思考强度字段" },
  { value: "minimal", label: "Minimal", title: "minimal" },
  { value: "low", label: "Low", title: "low" },
  { value: "medium", label: "Medium", title: "medium" },
  { value: "high", label: "High", title: "high" },
  { value: "xhigh", label: "XHigh", title: "xhigh" },
  { value: "max", label: "Max", title: "max" },
];

export const ANTHROPIC_BUDGET: Record<string, number> = {
  minimal: 2048,
  low: 4096,
  medium: 10240,
  high: 20480,
  xhigh: 32768,
  max: 49152,
};

export function effortWireHint(protocol: ApiProtocol, effort: ReasoningEffort, budget?: number | null): string {
  if (effort === "default" || effort === "off") return "不发送任何思考相关字段，兼容所有模型与中转。";
  if (protocol === "openai_chat") return `reasoning_effort: "${effort}"，并使用 max_completion_tokens。`;
  if (protocol === "openai_responses") return `reasoning: { effort: "${effort}" }`;
  const b = budget && budget >= 1024 ? budget : ANTHROPIC_BUDGET[effort];
  return `thinking: { type: "enabled", budget_tokens: ${b} }`;
}

export function fastWireHint(protocol: ApiProtocol): string {
  if (protocol === "anthropic_messages") return `speed: "fast" + anthropic-beta: fast-mode-2026-02-01`;
  return `service_tier: "priority"`;
}

export const PROXY_MODES: Array<{ value: ProxyMode; label: string; hint: string }> = [
  { value: "system", label: "跟随系统", hint: "读取 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY，遵循 NO_PROXY。" },
  { value: "direct", label: "强制直连", hint: "显式忽略所有代理环境变量。" },
  { value: "custom", label: "自定义", hint: "支持 http:// 与 socks5:// 代理地址。" },
];

export const BUDGET_PRESETS: Array<{
  value: ExplorationBudgetPreset;
  label: string;
  turns: number;
  minutes: number;
  hint: string;
}> = [
  { value: "light", label: "轻量", turns: 10, minutes: 3, hint: "最多 10 轮 · 总耗时兜底 3 分钟（小改动快速核查）" },
  { value: "standard", label: "标准", turns: 25, minutes: 6, hint: "最多 25 轮 · 总耗时兜底 6 分钟（日常功能与多文件审查，推荐）" },
  { value: "deep", label: "深度", turns: 50, minutes: 12, hint: "最多 50 轮 · 总耗时兜底 12 分钟（跨模块重构与复杂链路审计）" },
  { value: "unlimited", label: "不限轮数", turns: 0, minutes: 20, hint: "不限探索轮数 · 总耗时兜底 20 分钟（含防重复调用护栏与手动取消）" },
  { value: "custom", label: "自定义", turns: 25, minutes: 6, hint: "自由设定最大轮数（0 = 不限）与总耗时兜底（0 = 仅手动取消）" },
];

export const VERDICT_META: Record<
  ReviewVerdict,
  { label: string; short: string; tone: Tone; icon: IconName }
> = {
  lgtm: { label: "LGTM", short: "LGTM", tone: "success", icon: "circleCheck" },
  approve_with_notes: { label: "通过（有备注）", short: "有备注", tone: "warning", icon: "circleDot" },
  changes_requested: { label: "需要修改", short: "需修改", tone: "danger", icon: "circleX" },
};

export const SEVERITY_META: Record<
  FindingSeverity,
  { label: string; tone: Tone; icon: IconName }
> = {
  blocking: { label: "阻塞", tone: "danger", icon: "circleX" },
  risk: { label: "风险", tone: "warning", icon: "alert" },
  suggestion: { label: "建议", tone: "info", icon: "info" },
};

export const REVIEW_TYPE_META: Record<
  ReviewType,
  { label: string; short: string; cardTitle: string; intentLabel: string }
> = {
  code: {
    label: "代码审查",
    short: "代码",
    cardTitle: "Cross Review",
    intentLabel: "修改意图",
  },
  plan: {
    label: "方案审查",
    short: "方案",
    cardTitle: "Plan Review",
    intentLabel: "待审方案",
  },
  advice: {
    label: "技术建议",
    short: "建议",
    cardTitle: "Tech Advice",
    intentLabel: "目标 / 咨询问题",
  },
  discuss: {
    label: "多轮讨论",
    short: "讨论",
    cardTitle: "Cross Discussion",
    intentLabel: "讨论议题",
  },
};

export const CONSENSUS_META: Record<
  ConsensusStatus,
  { label: string; tone: Tone; icon: IconName }
> = {
  open: { label: "讨论中", tone: "info", icon: "circleDot" },
  needs_reply: { label: "待回复", tone: "warning", icon: "alert" },
  converged: { label: "已收敛", tone: "success", icon: "circleCheck" },
};

export interface ResolvedReviewDisplay {
  effectiveVerdict: ReviewVerdict;
  tone: Tone;
  icon: IconName;
  crcIcon: "circle-check" | "circle-x" | "alert" | "info";
  cardModifier: "crc--lgtm" | "crc--changes" | "crc--changes is-blocking" | "crc--info";
  label: string;
  shortLabel: string;
  isClean: boolean;
}

/**
 * Single source of truth for review/discussion status color, icon, and label across
 * InlineReview, HistoryView, and ReviewDetail so color, icon, counts, and text NEVER contradict.
 */
export function resolveReviewDisplay(input: {
  review_type?: ReviewType;
  verdict?: ReviewVerdict;
  consensus_status?: ConsensusStatus;
  blocking_count: number;
  risk_count: number;
  suggestion_count: number;
}): ResolvedReviewDisplay {
  const b = Math.max(0, input.blocking_count || 0);
  const r = Math.max(0, input.risk_count || 0);
  const s = Math.max(0, input.suggestion_count || 0);

  const effectiveVerdict: ReviewVerdict =
    b > 0
      ? "changes_requested"
      : r > 0
        ? "approve_with_notes"
        : s > 0
          ? "lgtm"
          : input.verdict === "approve_with_notes"
            ? "approve_with_notes"
            : "lgtm";

  // 1. Multi-round Discussion: driven strictly by consensus_status
  if (input.review_type === "discuss" && input.consensus_status) {
    if (input.consensus_status === "converged") {
      return {
        effectiveVerdict,
        tone: "success",
        icon: "circleCheck",
        crcIcon: "circle-check",
        cardModifier: "crc--lgtm",
        label: "讨论已收敛",
        shortLabel: "已收敛",
        isClean: true,
      };
    }
    if (input.consensus_status === "needs_reply") {
      return {
        effectiveVerdict,
        tone: "warning",
        icon: "alert",
        crcIcon: "alert",
        cardModifier: "crc--changes",
        label: "等待回复",
        shortLabel: "待回复",
        isClean: false,
      };
    }
    return {
      effectiveVerdict,
      tone: "info",
      icon: "circleDot",
      crcIcon: "info",
      cardModifier: "crc--info",
      label: "讨论进行中",
      shortLabel: "讨论中",
      isClean: false,
    };
  }

  // 2. Technical Advice: clean suggestions render as calm info (blue), never warning (yellow)
  if (input.review_type === "advice") {
    if (b > 0) {
      return {
        effectiveVerdict: "changes_requested",
        tone: "danger",
        icon: "circleX",
        crcIcon: "circle-x",
        cardModifier: "crc--changes is-blocking",
        label: "存在阻塞问题",
        shortLabel: "需修改",
        isClean: false,
      };
    }
    if (r > 0) {
      return {
        effectiveVerdict: "approve_with_notes",
        tone: "warning",
        icon: "alert",
        crcIcon: "alert",
        cardModifier: "crc--changes",
        label: s > 0 ? "建议已生成（含风险）" : "存在风险提醒",
        shortLabel: "有风险",
        isClean: false,
      };
    }
    if (s > 0) {
      return {
        effectiveVerdict: "lgtm",
        tone: "info",
        icon: "info",
        crcIcon: "info",
        cardModifier: "crc--info",
        label: "建议已生成",
        shortLabel: "已出建议",
        isClean: true,
      };
    }
  }

  // 3. Code & Plan Reviews: strictly aligned with effectiveVerdict (never red when blocking=0)
  if (effectiveVerdict === "changes_requested") {
    return {
      effectiveVerdict,
      tone: "danger",
      icon: "circleX",
      crcIcon: "circle-x",
      cardModifier: "crc--changes is-blocking",
      label: "需要修改",
      shortLabel: "需修改",
      isClean: false,
    };
  }
  if (effectiveVerdict === "approve_with_notes") {
    return {
      effectiveVerdict,
      tone: "warning",
      icon: r > 0 ? "alert" : "circleDot",
      crcIcon: "alert",
      cardModifier: "crc--changes",
      label: r > 0 ? "有风险提醒" : "通过（有备注）",
      shortLabel: "有备注",
      isClean: false,
    };
  }
  return {
    effectiveVerdict: "lgtm",
    tone: "success",
    icon: "circleCheck",
    crcIcon: "circle-check",
    cardModifier: "crc--lgtm",
    label: "LGTM",
    shortLabel: "LGTM",
    isClean: true,
  };
}
