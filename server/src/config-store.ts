import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type {
  ApiProtocol,
  ConfigFileData,
  ExplorationBudgetPreset,
  ProfilePublic,
  ProfileStored,
  ProxyMode,
  ReasoningEffort,
} from "../../shared/types.js";
import { normalizePathPatterns } from "./repo-tools.js";

export const DEFAULT_MAX_TOKENS = 4096;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_BUDGET_PRESET: Exclude<ExplorationBudgetPreset, "custom"> =
  "standard";
export const DEFAULT_MAX_TURNS = 25;
export const DEFAULT_MAX_DURATION_MS = 360_000; // 6 minutes
export const DEFAULT_MAX_ROUNDS = 6;

const SENSITIVE_HEADER_RE =
  /(auth|api[-_]?key|token|secret|cookie|password|credential)/i;

export function collectProfileSecrets(
  profile: Pick<ProfileStored, "api_key" | "proxy_url" | "custom_headers">,
): string[] {
  const out: string[] = [];
  if (profile.api_key) out.push(profile.api_key);
  if (profile.proxy_url) {
    out.push(profile.proxy_url);
    try {
      const u = new URL(profile.proxy_url);
      if (u.password) out.push(decodeURIComponent(u.password));
    } catch {
      // ignore
    }
  }
  if (profile.custom_headers) {
    for (const [k, v] of Object.entries(profile.custom_headers)) {
      if (v && (SENSITIVE_HEADER_RE.test(k) || v.length >= 16)) {
        out.push(v);
      }
    }
  }
  return out;
}

export function sanitizeDisplayUrl(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.username || u.password) {
      u.username = "***";
      u.password = u.password ? "***" : "";
    }
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return redactSecrets(trimmed);
  }
}

export const BUDGET_PRESET_VALUES: Record<
  Exclude<ExplorationBudgetPreset, "custom">,
  { max_turns: number; max_duration_ms: number }
> = {
  light: { max_turns: 10, max_duration_ms: 180_000 },
  standard: { max_turns: 25, max_duration_ms: 360_000 },
  deep: { max_turns: 50, max_duration_ms: 720_000 },
  unlimited: { max_turns: 0, max_duration_ms: 1_200_000 },
};

export function sameUrlOrigin(urlA: string, urlB: string): boolean {
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
}

export function resolveEffectiveBudget(
  p: Pick<ProfileStored, "budget_preset" | "max_turns" | "max_duration_ms">,
): {
  budget_preset: ExplorationBudgetPreset;
  max_turns: number;
  max_duration_ms: number;
} {
  if (p.budget_preset && p.budget_preset !== "custom") {
    const preset = BUDGET_PRESET_VALUES[p.budget_preset];
    return {
      budget_preset: p.budget_preset,
      max_turns: preset.max_turns,
      max_duration_ms: preset.max_duration_ms,
    };
  }
  if (p.budget_preset === "custom") {
    return {
      budget_preset: "custom",
      max_turns: clampTurnLimit(p.max_turns ?? DEFAULT_MAX_TURNS),
      max_duration_ms: clampDurationMs(
        p.max_duration_ms ?? DEFAULT_MAX_DURATION_MS,
      ),
    };
  }
  if (p.max_turns === undefined || p.max_turns === 8) {
    return {
      budget_preset: "standard",
      max_turns: BUDGET_PRESET_VALUES.standard.max_turns,
      max_duration_ms: BUDGET_PRESET_VALUES.standard.max_duration_ms,
    };
  }
  return {
    budget_preset: "custom",
    max_turns: clampTurnLimit(p.max_turns),
    max_duration_ms: clampDurationMs(
      p.max_duration_ms ?? DEFAULT_MAX_DURATION_MS,
    ),
  };
}

export function maskApiKey(key: string): string {
  const trimmed = (key || "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}****`;
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function maskProxyUrl(proxyUrl?: string): string {
  const trimmed = (proxyUrl || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = parsed.password ? "***" : "";
      return parsed.toString().replace(/\/$/, "");
    }
    return trimmed;
  } catch {
    return trimmed.replace(/:\/\/[^/@]+@/, "://***:***@");
  }
}

export function maskCustomHeaders(
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_HEADER_RE.test(k) ? maskApiKey(v) : v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Redacts known secret strings, bearer tokens, sk- keys, and URL basic-auth credentials from logs/errors.
 */
export function redactSecrets(
  text: string,
  extraSecrets?: Array<string | undefined>,
): string {
  let out = String(text || "");
  if (extraSecrets) {
    for (const s of extraSecrets) {
      const clean = (s || "").trim();
      if (clean.length >= 6) {
        out = out.split(clean).join("[REDACTED]");
      }
    }
  }
  out = out.replace(
    /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    "$1[REDACTED]",
  );
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "sk-[REDACTED]");
  out = out.replace(
    /((?:https?|socks5h?):\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    "$1***:***@",
  );
  return out;
}

export function isMaskedApiKeyPlaceholder(
  candidate: string | undefined,
  existingKey: string,
): boolean {
  if (!candidate || candidate.trim() === "") return true;
  if (!existingKey) return false;
  return candidate.trim() === maskApiKey(existingKey);
}

export function toPublicProfile(p: ProfileStored): ProfilePublic {
  const budget = resolveEffectiveBudget(p);
  return {
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    base_url: p.base_url,
    api_key_masked: maskApiKey(p.api_key),
    has_api_key: Boolean(p.api_key && p.api_key.trim().length > 0),
    model: p.model,
    reasoning_effort: p.reasoning_effort,
    thinking_budget_tokens: p.thinking_budget_tokens ?? null,
    fast_mode: Boolean(p.fast_mode),
    proxy_mode: p.proxy_mode,
    proxy_url: maskProxyUrl(p.proxy_url),
    max_tokens: p.max_tokens ?? DEFAULT_MAX_TOKENS,
    timeout_ms: p.timeout_ms ?? DEFAULT_TIMEOUT_MS,
    budget_preset: budget.budget_preset,
    max_turns: budget.max_turns,
    max_duration_ms: budget.max_duration_ms,
    default_max_rounds: clampInt(
      p.default_max_rounds ?? DEFAULT_MAX_ROUNDS,
      2,
      12,
    ),
    allowed_paths: normalizePathPatterns(p.allowed_paths),
    denied_paths: normalizePathPatterns(p.denied_paths),
    failover_enabled: p.failover_enabled !== false,
    custom_headers: maskCustomHeaders(p.custom_headers),
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

export interface SaveProfileInput {
  id?: string;
  name: string;
  protocol: ApiProtocol;
  base_url: string;
  api_key?: string;
  model: string;
  reasoning_effort?: ReasoningEffort;
  thinking_budget_tokens?: number | null;
  fast_mode?: boolean;
  proxy_mode?: ProxyMode;
  proxy_url?: string;
  max_tokens?: number;
  timeout_ms?: number;
  budget_preset?: ExplorationBudgetPreset;
  max_turns?: number;
  max_duration_ms?: number;
  default_max_rounds?: number;
  allowed_paths?: string[];
  denied_paths?: string[];
  failover_enabled?: boolean;
  custom_headers?: Record<string, string>;
  set_active?: boolean;
}

export class ConfigStore {
  private readonly configPath: string;
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.configPath = path.join(this.dataDir, "config.json");
  }

  getDataDir(): string {
    return this.dataDir;
  }

  getConfigPath(): string {
    return this.configPath;
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
  }

  private loadRaw(): ConfigFileData {
    if (!fs.existsSync(this.configPath)) {
      return {
        version: 1,
        active_profile_id: null,
        auto_failover: true,
        profiles: [],
      };
    }
    const raw = fs.readFileSync(this.configPath, "utf8");
    if (!raw.trim()) {
      return {
        version: 1,
        active_profile_id: null,
        auto_failover: true,
        profiles: [],
      };
    }
    const parsed = JSON.parse(raw) as Partial<ConfigFileData>;
    const profiles = Array.isArray(parsed.profiles) ? parsed.profiles : [];
    const activeId =
      typeof parsed.active_profile_id === "string" &&
      profiles.some((p) => p.id === parsed.active_profile_id)
        ? parsed.active_profile_id
        : (profiles.find((p) => p.failover_enabled !== false)?.id ??
          profiles[0]?.id ??
          null);
    return {
      version: 1,
      active_profile_id: activeId,
      auto_failover: parsed.auto_failover !== false,
      profiles,
    };
  }

  private saveRaw(data: ConfigFileData): void {
    this.ensureDir();
    const tmpPath = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
    const serialized = JSON.stringify(data, null, 2) + "\n";
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Best-effort on Windows
    }
    fs.renameSync(tmpPath, this.configPath);
    try {
      fs.chmodSync(this.configPath, 0o600);
    } catch {
      // Best-effort on Windows
    }
  }

  listPublic(): {
    active_profile_id: string | null;
    auto_failover: boolean;
    profiles: ProfilePublic[];
  } {
    const data = this.loadRaw();
    return {
      active_profile_id: data.active_profile_id,
      auto_failover: data.auto_failover !== false,
      profiles: data.profiles.map(toPublicProfile),
    };
  }

  getAutoFailover(): boolean {
    return this.loadRaw().auto_failover !== false;
  }

  setAutoFailover(enabled: boolean): { auto_failover: boolean } {
    const data = this.loadRaw();
    data.auto_failover = Boolean(enabled);
    this.saveRaw(data);
    return { auto_failover: data.auto_failover };
  }

  reorderProfiles(profileIds: string[]): {
    profiles: ProfilePublic[];
    active_profile_id: string | null;
  } {
    const data = this.loadRaw();
    const byId = new Map(data.profiles.map((p) => [p.id, p]));
    const reordered: ProfileStored[] = [];
    const seen = new Set<string>();
    for (const rawId of profileIds) {
      const id = String(rawId || "").trim();
      if (!id || seen.has(id)) continue;
      const found = byId.get(id);
      if (found) {
        reordered.push(found);
        seen.add(id);
      }
    }
    for (const p of data.profiles) {
      if (!seen.has(p.id)) {
        reordered.push(p);
        seen.add(p.id);
      }
    }
    data.profiles = reordered;
    this.saveRaw(data);
    return {
      profiles: data.profiles.map(toPublicProfile),
      active_profile_id: data.active_profile_id,
    };
  }

  getFailoverCandidates(primaryId: string): ProfileStored[] {
    const data = this.loadRaw();
    if (data.auto_failover === false) return [];
    return data.profiles.filter(
      (p) =>
        p.id !== primaryId &&
        p.failover_enabled !== false &&
        Boolean(p.base_url && p.base_url.trim()) &&
        Boolean(p.model && p.model.trim()),
    );
  }

  getStoredById(id: string): ProfileStored | undefined {
    const data = this.loadRaw();
    return data.profiles.find((p) => p.id === id);
  }

  resolveProfile(selector?: string): ProfileStored | undefined {
    const data = this.loadRaw();
    if (selector && selector.trim()) {
      const needle = selector.trim();
      const byId = data.profiles.find((p) => p.id === needle);
      if (byId) return byId;
      const lower = needle.toLowerCase();
      const byName = data.profiles.find((p) => p.name.toLowerCase() === lower);
      if (byName) return byName;
      return undefined;
    }
    if (data.active_profile_id) {
      return data.profiles.find((p) => p.id === data.active_profile_id);
    }
    return data.profiles[0];
  }

  saveProfile(input: SaveProfileInput): {
    profile: ProfilePublic;
    active_profile_id: string | null;
    created: boolean;
  } {
    const data = this.loadRaw();
    const now = new Date().toISOString();

    const name = input.name.trim();
    if (!name) {
      throw new Error("Profile name is required.");
    }
    const baseUrl = input.base_url.trim();
    if (!baseUrl) {
      throw new Error("Base URL is required.");
    }
    if (!/^https?:\/\//i.test(baseUrl)) {
      throw new Error("Base URL must start with http:// or https://");
    }
    try {
      new URL(baseUrl);
    } catch {
      throw new Error("Base URL is not a valid URL.");
    }

    const proxyMode: ProxyMode = input.proxy_mode ?? "system";
    const existingIdx = input.id
      ? data.profiles.findIndex((p) => p.id === input.id)
      : -1;
    const existing = existingIdx >= 0 ? data.profiles[existingIdx] : undefined;

    // Preserve stored proxy credentials if user left masked proxy_url unchanged
    const rawProxyInput = (input.proxy_url ?? "").trim();
    const proxyUrl =
      existing?.proxy_url &&
      rawProxyInput &&
      rawProxyInput === maskProxyUrl(existing.proxy_url)
        ? existing.proxy_url
        : rawProxyInput;

    if (proxyMode === "custom") {
      if (!proxyUrl) {
        throw new Error("proxy_url is required when proxy_mode is 'custom'.");
      }
      if (!/^(https?|socks5h?):\/\//i.test(proxyUrl)) {
        throw new Error(
          "proxy_url must start with http://, https://, socks5://, or socks5h://",
        );
      }
    }

    const sanitizedHeaders = mergeCustomHeaders(
      input.custom_headers,
      existing?.custom_headers,
      !existing || sameUrlOrigin(baseUrl, existing.base_url),
    );
    const budget = computeSavedBudget(input, existing);
    const nextAllowedPaths =
      input.allowed_paths !== undefined
        ? normalizePathPatterns(input.allowed_paths)
        : normalizePathPatterns(existing?.allowed_paths);
    const nextDeniedPaths =
      input.denied_paths !== undefined
        ? normalizePathPatterns(input.denied_paths)
        : normalizePathPatterns(existing?.denied_paths);

    let saved: ProfileStored;
    let created = false;

    if (existing) {
      const originChanged = !sameUrlOrigin(baseUrl, existing.base_url);
      const submittedBlankOrMasked = isMaskedApiKeyPlaceholder(
        input.api_key,
        existing.api_key,
      );
      const hasExistingSensitiveHeader = Object.keys(
        existing.custom_headers || {},
      ).some((k) => SENSITIVE_HEADER_RE.test(k));

      if (originChanged && existing.api_key && submittedBlankOrMasked) {
        throw new Error(
          "修改 Base URL 域名后请重新填写 API Key（防止旧 Key 误发至新站点）。",
        );
      }
      if (
        originChanged &&
        !existing.api_key &&
        hasExistingSensitiveHeader &&
        !input.api_key?.trim()
      ) {
        const reusedSensitive = Object.entries(input.custom_headers || {}).some(
          ([k, v]) =>
            SENSITIVE_HEADER_RE.test(k) &&
            existing.custom_headers?.[k] &&
            v.trim() === maskApiKey(existing.custom_headers[k]),
        );
        if (reusedSensitive) {
          throw new Error(
            "修改 Base URL 域名后请重新填写敏感自定义请求头（防止旧凭据误发至新站点）。",
          );
        }
      }

      const nextApiKey = submittedBlankOrMasked
        ? existing.api_key
        : (input.api_key ?? "").trim();

      saved = {
        ...existing,
        name,
        protocol: input.protocol,
        base_url: baseUrl,
        api_key: nextApiKey,
        model: input.model.trim(),
        reasoning_effort: input.reasoning_effort ?? existing.reasoning_effort,
        thinking_budget_tokens:
          input.thinking_budget_tokens !== undefined
            ? input.thinking_budget_tokens
            : existing.thinking_budget_tokens ?? null,
        fast_mode: input.fast_mode ?? existing.fast_mode,
        proxy_mode: proxyMode,
        proxy_url: proxyUrl || undefined,
        max_tokens: clampInt(
          input.max_tokens ?? existing.max_tokens ?? DEFAULT_MAX_TOKENS,
          256,
          128_000,
        ),
        timeout_ms: clampInt(
          input.timeout_ms ?? existing.timeout_ms ?? DEFAULT_TIMEOUT_MS,
          5_000,
          600_000,
        ),
        budget_preset: budget.budget_preset,
        max_turns: budget.max_turns,
        max_duration_ms: budget.max_duration_ms,
        default_max_rounds: clampInt(
          input.default_max_rounds ??
            existing.default_max_rounds ??
            DEFAULT_MAX_ROUNDS,
          2,
          12,
        ),
        allowed_paths: nextAllowedPaths.length > 0 ? nextAllowedPaths : undefined,
        denied_paths: nextDeniedPaths.length > 0 ? nextDeniedPaths : undefined,
        failover_enabled:
          input.failover_enabled !== undefined
            ? Boolean(input.failover_enabled)
            : (existing.failover_enabled ?? true),
        custom_headers: sanitizedHeaders,
        updated_at: now,
      };
      data.profiles[existingIdx] = saved;
    } else {
      created = true;
      const newId =
        input.id?.trim() || `prof_${crypto.randomBytes(6).toString("hex")}`;
      saved = {
        id: newId,
        name,
        protocol: input.protocol,
        base_url: baseUrl,
        api_key: (input.api_key ?? "").trim(),
        model: input.model.trim(),
        reasoning_effort: input.reasoning_effort ?? "default",
        thinking_budget_tokens: input.thinking_budget_tokens ?? null,
        fast_mode: Boolean(input.fast_mode),
        proxy_mode: proxyMode,
        proxy_url: proxyUrl || undefined,
        max_tokens: clampInt(
          input.max_tokens ?? DEFAULT_MAX_TOKENS,
          256,
          128_000,
        ),
        timeout_ms: clampInt(
          input.timeout_ms ?? DEFAULT_TIMEOUT_MS,
          5_000,
          600_000,
        ),
        budget_preset: budget.budget_preset,
        max_turns: budget.max_turns,
        max_duration_ms: budget.max_duration_ms,
        default_max_rounds: clampInt(
          input.default_max_rounds ?? DEFAULT_MAX_ROUNDS,
          2,
          12,
        ),
        allowed_paths: nextAllowedPaths.length > 0 ? nextAllowedPaths : undefined,
        denied_paths: nextDeniedPaths.length > 0 ? nextDeniedPaths : undefined,
        failover_enabled:
          input.failover_enabled !== undefined
            ? Boolean(input.failover_enabled)
            : true,
        custom_headers: sanitizedHeaders,
        created_at: now,
        updated_at: now,
      };
      data.profiles.push(saved);
    }

    if (input.set_active || !data.active_profile_id) {
      data.active_profile_id = saved.id;
    }

    this.saveRaw(data);
    return {
      profile: toPublicProfile(saved),
      active_profile_id: data.active_profile_id,
      created,
    };
  }

  deleteProfile(id: string): {
    deleted: boolean;
    active_profile_id: string | null;
  } {
    const data = this.loadRaw();
    const before = data.profiles.length;
    data.profiles = data.profiles.filter((p) => p.id !== id);
    const deleted = data.profiles.length < before;
    if (data.active_profile_id === id) {
      data.active_profile_id =
        data.profiles.find((p) => p.failover_enabled !== false)?.id ??
        data.profiles[0]?.id ??
        null;
    }
    if (deleted) {
      this.saveRaw(data);
    }
    return { deleted, active_profile_id: data.active_profile_id };
  }

  setActiveProfile(id: string): { active_profile_id: string } {
    const data = this.loadRaw();
    const target = data.profiles.find((p) => p.id === id);
    if (!target) {
      throw new Error(`Profile not found: ${id}`);
    }
    data.active_profile_id = target.id;
    this.saveRaw(data);
    return { active_profile_id: target.id };
  }
}

export function mergeCustomHeaders(
  incoming?: Record<string, string>,
  existing?: Record<string, string>,
  allowReuseSecrets = true,
): Record<string, string> | undefined {
  if (!incoming) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(incoming)) {
    const key = k.trim();
    const val = String(v ?? "").trim();
    if (!key || !val) continue;
    const prevVal = existing?.[key];
    if (
      SENSITIVE_HEADER_RE.test(key) &&
      prevVal &&
      val === maskApiKey(prevVal)
    ) {
      if (allowReuseSecrets) {
        out[key] = prevVal;
      }
      continue;
    }
    out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function computeSavedBudget(
  input: SaveProfileInput,
  existing?: ProfileStored,
): {
  budget_preset: ExplorationBudgetPreset;
  max_turns: number;
  max_duration_ms: number;
} {
  if (input.budget_preset && input.budget_preset !== "custom") {
    const preset = BUDGET_PRESET_VALUES[input.budget_preset];
    return {
      budget_preset: input.budget_preset,
      max_turns: preset.max_turns,
      max_duration_ms: preset.max_duration_ms,
    };
  }
  if (input.budget_preset === "custom") {
    return {
      budget_preset: "custom",
      max_turns: clampTurnLimit(
        input.max_turns ?? existing?.max_turns ?? DEFAULT_MAX_TURNS,
      ),
      max_duration_ms: clampDurationMs(
        input.max_duration_ms ??
          existing?.max_duration_ms ??
          DEFAULT_MAX_DURATION_MS,
      ),
    };
  }
  if (input.max_turns !== undefined || input.max_duration_ms !== undefined) {
    return {
      budget_preset: "custom",
      max_turns: clampTurnLimit(
        input.max_turns ?? existing?.max_turns ?? DEFAULT_MAX_TURNS,
      ),
      max_duration_ms: clampDurationMs(
        input.max_duration_ms ??
          existing?.max_duration_ms ??
          DEFAULT_MAX_DURATION_MS,
      ),
    };
  }
  if (existing) {
    return resolveEffectiveBudget(existing);
  }
  return {
    budget_preset: DEFAULT_BUDGET_PRESET,
    max_turns: BUDGET_PRESET_VALUES[DEFAULT_BUDGET_PRESET].max_turns,
    max_duration_ms: BUDGET_PRESET_VALUES[DEFAULT_BUDGET_PRESET].max_duration_ms,
  };
}

function clampTurnLimit(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.max(1, Math.min(200, Math.round(val)));
}

function clampDurationMs(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.max(30_000, Math.min(3_600_000, Math.round(val)));
}

function clampInt(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, Math.round(val)));
}
