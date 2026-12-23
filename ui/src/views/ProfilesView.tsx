import React, { useEffect, useMemo, useState } from "react";
import type {
  ApiProtocol,
  ExplorationBudgetPreset,
  FetchModelsResult,
  ModelListItem,
  ProfilePublic,
  ProxyMode,
  ReasoningEffort,
  TestConnectionResult,
} from "../../../shared/types";
import { ModelPicker } from "../components/ModelPicker";
import {
  Badge,
  Button,
  ConfirmButton,
  EmptyState,
  Field,
  IconButton,
  Segmented,
  Switch,
  formatRelative,
  useToast,
} from "../components/primitives";
import { Icon, type IconName } from "../icons";
import { useBridge } from "../lib/bridge";
import {
  ANTHROPIC_BUDGET,
  BASE_URL_PRESETS,
  BUDGET_PRESETS,
  EFFORTS,
  PROTOCOLS,
  PROXY_MODES,
  effortWireHint,
  fastWireHint,
  protocolMeta,
} from "../lib/meta";

export interface AppStateSnapshot {
  active_profile_id: string | null;
  auto_failover?: boolean;
  profiles: ProfilePublic[];
  total_history_count: number;
}

/* ===================================================================== List */

export function ProfilesView({
  state,
  refresh,
  wide,
}: {
  state: AppStateSnapshot;
  refresh: () => Promise<void>;
  wide: boolean;
}) {
  const { call } = useBridge();
  const toast = useToast();
  const [selected, setSelected] = useState<string | null>(null);

  // In wide layout always keep something selected.
  useEffect(() => {
    if (!wide) return;
    if (selected === "new") return;
    if (selected && state.profiles.some((p) => p.id === selected)) return;
    setSelected(state.active_profile_id ?? state.profiles[0]?.id ?? "new");
  }, [wide, selected, state.profiles, state.active_profile_id]);

  const current = state.profiles.find((p) => p.id === selected);

  const activate = async (id: string) => {
    try {
      await call("app_set_active_profile", { id });
      await refresh();
      toast("已设为默认配置档", "success");
    } catch (e) {
      toast((e as Error).message, "danger");
    }
  };

  const toggleAutoFailover = async (enabled: boolean) => {
    try {
      await call("app_set_failover_settings", { auto_failover: enabled });
      await refresh();
      toast(enabled ? "已开启自动故障切换" : "已关闭自动故障切换", "success");
    } catch (e) {
      toast((e as Error).message, "danger");
    }
  };

  const moveProfile = async (idx: number, delta: -1 | 1) => {
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= state.profiles.length) return;
    const ids = state.profiles.map((p) => p.id);
    const [moved] = ids.splice(idx, 1);
    ids.splice(targetIdx, 0, moved);
    try {
      await call("app_reorder_profiles", { profile_ids: ids });
      await refresh();
    } catch (e) {
      toast((e as Error).message, "danger");
    }
  };

  const list = (
    <div className="plist">
      <div className="pane-head">
        <div className="pane-title">
          配置档 <span className="count">{state.profiles.length}</span>
        </div>
        <Button size="sm" icon="plus" onClick={() => setSelected("new")}>
          新建
        </Button>
      </div>
      {state.profiles.length > 0 && (
        <div className="plist-failover">
          <div className="plist-failover-text">
            <div className="plist-failover-title">自动故障切换</div>
            <div className="plist-failover-hint">
              失败 2 次自动按顺序切至已启用源，成功后设为默认
            </div>
          </div>
          <Switch
            checked={state.auto_failover !== false}
            onChange={(v) => void toggleAutoFailover(v)}
            label="自动故障切换"
          />
        </div>
      )}
      {state.profiles.length === 0 ? (
        <EmptyState
          icon="server"
          title="还没有配置档"
          action={
            <Button variant="primary" icon="plus" onClick={() => setSelected("new")}>
              新建配置档
            </Button>
          }
        >
          添加一个 OpenAI / Anthropic / 兼容中转的 API 配置，cross_review 将使用默认配置档发起审查。
        </EmptyState>
      ) : (
        <div className="plist-items" role="list">
          {state.profiles.map((p, idx) => {
            const isActive = p.id === state.active_profile_id;
            const enabled = p.failover_enabled !== false;
            return (
              <div
                key={p.id}
                role="listitem"
                tabIndex={0}
                className={`pitem${p.id === selected ? " is-selected" : ""}${!enabled ? " is-disabled" : ""}`}
                onClick={() => setSelected(p.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setSelected(p.id);
                  }
                }}
              >
                <button
                  type="button"
                  className={`radio${isActive ? " is-on" : ""}`}
                  aria-label={isActive ? "当前默认" : "设为默认"}
                  title={isActive ? "当前默认" : "设为默认"}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!isActive) void activate(p.id);
                  }}
                />
                <div className="pitem-main">
                  <div className="pitem-name">
                    <span className="truncate">{p.name}</span>
                    {isActive && <Badge tone="success">默认</Badge>}
                    {!enabled && <Badge tone="neutral">已停用</Badge>}
                  </div>
                  <div className="pitem-meta">
                    <span className="proto-tag">{protocolMeta(p.protocol).short}</span>
                    <span className="mono truncate">{p.model || "未设置模型"}</span>
                  </div>
                </div>
                <div className="pitem-trail">
                  {state.profiles.length > 1 && (
                    <span className="pitem-order">
                      <button
                        type="button"
                        className="pitem-order-btn"
                        aria-label="上移优先级"
                        title="上移故障切换优先级"
                        disabled={idx === 0}
                        onClick={(e) => {
                          e.stopPropagation();
                          void moveProfile(idx, -1);
                        }}
                      >
                        <Icon name="arrowUp" size={12} />
                      </button>
                      <button
                        type="button"
                        className="pitem-order-btn"
                        aria-label="下移优先级"
                        title="下移故障切换优先级"
                        disabled={idx === state.profiles.length - 1}
                        onClick={(e) => {
                          e.stopPropagation();
                          void moveProfile(idx, 1);
                        }}
                      >
                        <Icon name="arrowDown" size={12} />
                      </button>
                    </span>
                  )}
                  {!p.has_api_key && (
                    <span className="warn-dot" title="未设置 API Key">
                      <Icon name="key" size={13} />
                    </span>
                  )}
                  {(p.allowed_paths.length > 0 || p.denied_paths.length > 0) && (
                    <span
                      className="trail-ic"
                      title={`已配置路径限制：白名单 ${p.allowed_paths.length} 条 · 黑名单 ${p.denied_paths.length} 条`}
                    >
                      <Icon name="shield" size={13} />
                    </span>
                  )}
                  {p.fast_mode && (
                    <span className="trail-ic" title="Fast 模式">
                      <Icon name="bolt" size={13} />
                    </span>
                  )}
                  {!wide && <Icon name="chevronRight" size={14} className="dim" />}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const editor =
    selected === null ? null : (
      <ProfileEditor
        key={selected}
        profile={current}
        isActive={!!current && current.id === state.active_profile_id}
        onBack={wide ? undefined : () => setSelected(null)}
        onActivate={current ? () => activate(current.id) : undefined}
        onSaved={async (id) => {
          await refresh();
          setSelected(id);
        }}
        onDeleted={async () => {
          await refresh();
          setSelected(wide ? null : null);
        }}
        onCancelNew={() => setSelected(wide ? (state.active_profile_id ?? state.profiles[0]?.id ?? "new") : null)}
      />
    );

  if (wide) {
    return (
      <div className="split">
        <aside className="split-side">{list}</aside>
        <section className="split-main">{editor}</section>
      </div>
    );
  }
  return <div className="stack-view">{editor ?? list}</div>;
}

/* =================================================================== Editor */

interface HeaderRow {
  k: string;
  v: string;
}

interface FormState {
  name: string;
  protocol: ApiProtocol;
  base_url: string;
  api_key: string;
  model: string;
  reasoning_effort: ReasoningEffort;
  thinking_budget: string;
  fast_mode: boolean;
  proxy_mode: ProxyMode;
  proxy_url: string;
  budget_preset: ExplorationBudgetPreset;
  max_turns: string;
  max_duration_min: string;
  default_max_rounds: string;
  allowed_paths_text: string;
  denied_paths_text: string;
  failover_enabled: boolean;
  max_tokens: string;
  timeout_s: string;
  headers: HeaderRow[];
}

function fromProfile(p?: ProfilePublic): FormState {
  const preset: ExplorationBudgetPreset = p?.budget_preset ?? "standard";
  const presetDef = BUDGET_PRESETS.find((b) => b.value === preset) ?? BUDGET_PRESETS[1];
  const turns = p?.max_turns ?? presetDef.turns;
  const durMin =
    p?.max_duration_ms !== undefined
      ? Math.round(p.max_duration_ms / 60_000)
      : presetDef.minutes;
  return {
    name: p?.name ?? "",
    protocol: p?.protocol ?? "openai_chat",
    base_url: p?.base_url ?? "",
    api_key: "",
    model: p?.model ?? "",
    reasoning_effort: p?.reasoning_effort ?? "default",
    thinking_budget: p?.thinking_budget_tokens ? String(p.thinking_budget_tokens) : "",
    fast_mode: p?.fast_mode ?? false,
    proxy_mode: p?.proxy_mode ?? "system",
    proxy_url: p?.proxy_url ?? "",
    budget_preset: preset,
    max_turns: String(turns),
    max_duration_min: String(durMin),
    default_max_rounds: String(p?.default_max_rounds ?? 6),
    allowed_paths_text: (p?.allowed_paths ?? []).join("\n"),
    denied_paths_text: (p?.denied_paths ?? []).join("\n"),
    failover_enabled: p?.failover_enabled !== false,
    max_tokens: String(p?.max_tokens ?? 4096),
    timeout_s: String(Math.round((p?.timeout_ms ?? 120_000) / 1000)),
    headers: Object.entries(p?.custom_headers ?? {}).map(([k, v]) => ({ k, v })),
  };
}

function parsePathLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function validatePathLines(text: string): string | undefined {
  for (const line of parsePathLines(text)) {
    const normalized = line.replace(/\\/g, "/");
    if (/^[a-zA-Z]:/.test(normalized)) {
      return "请使用仓库相对路径，不支持盘符绝对路径";
    }
    if (normalized.split("/").some((seg) => seg === "..")) {
      return "路径规则不能包含 .. 上级目录跳转";
    }
  }
  return undefined;
}

type Errors = Partial<Record<keyof FormState, string>>;

function validate(f: FormState): Errors {
  const e: Errors = {};
  if (!f.name.trim()) e.name = "请填写名称";
  if (!f.base_url.trim()) e.base_url = "请填写 Base URL";
  else if (!/^https?:\/\/\S+$/i.test(f.base_url.trim())) e.base_url = "需以 http:// 或 https:// 开头";
  if (f.proxy_mode === "custom") {
    if (!f.proxy_url.trim()) e.proxy_url = "自定义代理需要填写地址";
    else if (!/^(https?|socks5h?):\/\/\S+$/i.test(f.proxy_url.trim()))
      e.proxy_url = "支持 http:// https:// socks5:// socks5h://";
  }
  const mt = Number(f.max_tokens);
  if (!Number.isInteger(mt) || mt < 256 || mt > 128000) e.max_tokens = "256 – 128000";
  const ts = Number(f.timeout_s);
  if (!Number.isFinite(ts) || ts < 5 || ts > 600) e.timeout_s = "5 – 600 秒";
  const mr = Number(f.default_max_rounds);
  if (!Number.isInteger(mr) || mr < 2 || mr > 12) e.default_max_rounds = "2 – 12 轮";
  if (f.budget_preset === "custom") {
    const turns = Number(f.max_turns);
    if (!Number.isInteger(turns) || turns < 0 || turns > 200) e.max_turns = "0（不限）或 1 – 200";
    const mins = Number(f.max_duration_min);
    if (!Number.isFinite(mins) || mins < 0 || mins > 60) e.max_duration_min = "0（不限）或 1 – 60 分钟";
  }
  if (f.thinking_budget.trim()) {
    const b = Number(f.thinking_budget);
    if (!Number.isInteger(b) || b < 1024 || b > 128000) e.thinking_budget = "1024 – 128000，留空按强度自动";
  }
  const allowErr = validatePathLines(f.allowed_paths_text);
  if (allowErr) e.allowed_paths_text = allowErr;
  const denyErr = validatePathLines(f.denied_paths_text);
  if (denyErr) e.denied_paths_text = denyErr;
  return e;
}

function headersToRecord(rows: HeaderRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) if (r.k.trim() && r.v.trim()) out[r.k.trim()] = r.v.trim();
  return out;
}

function connectionArgs(f: FormState, profileId?: string) {
  const timeoutSec = Number(f.timeout_s);
  const timeoutMs =
    Number.isFinite(timeoutSec) && timeoutSec >= 5
      ? Math.min(120_000, Math.round(timeoutSec * 1000))
      : undefined;
  return {
    profile_id: profileId,
    protocol: f.protocol,
    base_url: f.base_url.trim(),
    api_key: f.api_key.trim() || undefined,
    proxy_mode: f.proxy_mode,
    proxy_url: f.proxy_mode === "custom" ? f.proxy_url.trim() : "",
    timeout_ms: timeoutMs,
    custom_headers: headersToRecord(f.headers),
  };
}

type AsyncState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; data: T };

function ProfileEditor({
  profile,
  isActive,
  onBack,
  onActivate,
  onSaved,
  onDeleted,
  onCancelNew,
}: {
  profile?: ProfilePublic;
  isActive: boolean;
  onBack?: () => void;
  onActivate?: () => void;
  onSaved: (id: string) => Promise<void>;
  onDeleted: () => Promise<void>;
  onCancelNew: () => void;
}) {
  const { call } = useBridge();
  const toast = useToast();
  const isNew = !profile;

  const baseline = useMemo(() => fromProfile(profile), [profile]);
  const [form, setForm] = useState<FormState>(baseline);
  const [showKey, setShowKey] = useState(false);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [models, setModels] = useState<ModelListItem[]>([]);
  const [modelsState, setModelsState] = useState<AsyncState<FetchModelsResult>>({ status: "idle" });
  const [openSignal, setOpenSignal] = useState(0);
  const [testState, setTestState] = useState<AsyncState<TestConnectionResult>>({ status: "idle" });
  const [advanced, setAdvanced] = useState(baseline.headers.length > 0);
  const fetchSeqRef = React.useRef(0);
  const testSeqRef = React.useRef(0);

  // Invalidate fetched models / test results whenever their exact request inputs change
  const modelsSig = `${form.protocol}|${form.base_url.trim()}|${form.api_key}|${form.proxy_mode}|${form.proxy_url.trim()}|${form.timeout_s}|${JSON.stringify(form.headers)}`;
  const testSig = `${modelsSig}|${form.model.trim()}|${form.fast_mode}`;
  const prevModelsSigRef = React.useRef(modelsSig);
  const prevTestSigRef = React.useRef(testSig);
  useEffect(() => {
    if (prevModelsSigRef.current !== modelsSig) {
      prevModelsSigRef.current = modelsSig;
      fetchSeqRef.current++;
      setModels([]);
      setModelsState({ status: "idle" });
    }
  }, [modelsSig]);
  useEffect(() => {
    if (prevTestSigRef.current !== testSig) {
      prevTestSigRef.current = testSig;
      testSeqRef.current++;
      setTestState({ status: "idle" });
    }
  }, [testSig]);

  const errors = validate(form);
  const shownErrors: Errors = tried ? errors : {};
  const dirty = isNew || JSON.stringify(form) !== JSON.stringify(baseline);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    setTried(true);
    if (Object.keys(errors).length) {
      toast("请先修正表单中的错误", "danger");
      return;
    }
    setSaving(true);
    try {
      const res = await call<{ ok: boolean; profile: ProfilePublic }>("app_save_profile", {
        id: profile?.id,
        name: form.name.trim(),
        protocol: form.protocol,
        base_url: form.base_url.trim(),
        api_key: form.api_key.trim() || undefined,
        model: form.model.trim(),
        reasoning_effort: form.reasoning_effort,
        thinking_budget_tokens: form.thinking_budget.trim() ? Number(form.thinking_budget) : null,
        fast_mode: form.fast_mode,
        proxy_mode: form.proxy_mode,
        proxy_url: form.proxy_mode === "custom" ? form.proxy_url.trim() : "",
        max_tokens: Number(form.max_tokens),
        timeout_ms: Math.round(Number(form.timeout_s) * 1000),
        budget_preset: form.budget_preset,
        max_turns:
          form.budget_preset === "custom"
            ? Number(form.max_turns) || 0
            : (BUDGET_PRESETS.find((b) => b.value === form.budget_preset)?.turns ?? 25),
        max_duration_ms:
          form.budget_preset === "custom"
            ? Math.round((Number(form.max_duration_min) || 0) * 60_000)
            : (BUDGET_PRESETS.find((b) => b.value === form.budget_preset)?.minutes ?? 6) * 60_000,
        default_max_rounds: Number(form.default_max_rounds) || 6,
        allowed_paths: parsePathLines(form.allowed_paths_text),
        denied_paths: parsePathLines(form.denied_paths_text),
        failover_enabled: form.failover_enabled,
        custom_headers: headersToRecord(form.headers),
      });
      // Reset local form & clear plaintext key immediately after successful save
      setForm(fromProfile(res.profile));
      setShowKey(false);
      setTried(false);
      toast(isNew ? "配置档已创建" : "已保存", "success");
      await onSaved(res.profile.id);
    } catch (e) {
      toast((e as Error).message, "danger");
    } finally {
      setSaving(false);
    }
  };

  const fetchModels = async () => {
    if (errors.base_url) {
      setTried(true);
      return;
    }
    const seq = ++fetchSeqRef.current;
    setModelsState({ status: "loading" });
    try {
      const res = await call<FetchModelsResult>("app_fetch_models", connectionArgs(form, profile?.id));
      if (seq !== fetchSeqRef.current) return;
      setModelsState({ status: "done", data: res });
      if (res.ok) {
        setModels(res.models);
        if (res.models.length) setOpenSignal((n) => n + 1);
      } else {
        setModels([]);
      }
    } catch (e) {
      if (seq !== fetchSeqRef.current) return;
      setModels([]);
      setModelsState({
        status: "done",
        data: { ok: false, endpoint: "", status_code: null, latency_ms: 0, models: [], error: (e as Error).message },
      });
    }
  };

  const testConnection = async () => {
    if (errors.base_url || errors.proxy_url) {
      setTried(true);
      return;
    }
    const seq = ++testSeqRef.current;
    setTestState({ status: "loading" });
    try {
      const res = await call<TestConnectionResult>("app_test_connection", {
        ...connectionArgs(form, profile?.id),
        model: form.model.trim(),
        fast_mode: form.fast_mode,
      });
      if (seq !== testSeqRef.current) return;
      setTestState({ status: "done", data: res });
    } catch (e) {
      if (seq !== testSeqRef.current) return;
      setTestState({
        status: "done",
        data: { ok: false, endpoint: "", status_code: null, latency_ms: 0, message: "调用失败", error: (e as Error).message },
      });
    }
  };

  const remove = async () => {
    if (!profile) return;
    try {
      await call("app_delete_profile", { id: profile.id });
      toast("配置档已删除", "success");
      await onDeleted();
    } catch (e) {
      toast((e as Error).message, "danger");
    }
  };

  const proto = protocolMeta(form.protocol);
  const presets = BASE_URL_PRESETS[form.protocol];
  const thinkingOn = form.reasoning_effort !== "default" && form.reasoning_effort !== "off";

  return (
    <div className="editor">
      {/* Header */}
      <div className="editor-head">
        {onBack && <IconButton icon="chevronLeft" label="返回列表" onClick={onBack} />}
        <div className="editor-title">
          <div className="editor-name truncate">{isNew ? "新建配置档" : form.name || profile?.name}</div>
          <div className="editor-sub">
            {isNew ? (
              "API Key 仅保存在本机插件数据目录，不会进入对话上下文"
            ) : (
              <>
                {isActive ? (
                  <Badge tone="success" dot>
                    默认配置档
                  </Badge>
                ) : (
                  <button type="button" className="link-btn" onClick={onActivate}>
                    设为默认
                  </button>
                )}
                <span className="dim">· 更新于 {formatRelative(profile!.updated_at)}</span>
              </>
            )}
          </div>
        </div>
        {!isNew && <ConfirmButton iconOnly label="删除配置档" onConfirm={remove} />}
      </div>

      {/* Connection */}
      <Section icon="server" title="连接">
        <Field label="名称" htmlFor="f-name" error={shownErrors.name}>
          <input
            id="f-name"
            className="input"
            value={form.name}
            placeholder="例如 Krill · GPT"
            onChange={(e) => set("name", e.target.value)}
          />
        </Field>

        <Field
          label="协议"
          hint={
            <>
              <span className="mono">{proto.path}</span> · {proto.auth}
            </>
          }
        >
          <Segmented
            ariaLabel="API 协议"
            options={PROTOCOLS.map((p) => ({ value: p.value, label: p.label, title: p.path }))}
            value={form.protocol}
            onChange={(v) => set("protocol", v)}
          />
        </Field>

        <Field label="Base URL" htmlFor="f-base" error={shownErrors.base_url}>
          <input
            id="f-base"
            className="input mono"
            value={form.base_url}
            placeholder={presets[0]?.url}
            spellCheck={false}
            onChange={(e) => set("base_url", e.target.value)}
          />
          <div className="chips">
            {presets.map((p) => (
              <button
                key={p.url}
                type="button"
                className={`chip${form.base_url.trim() === p.url ? " is-on" : ""}`}
                title={p.url}
                onClick={() => set("base_url", p.url)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </Field>

        <Field
          label="API Key"
          htmlFor="f-key"
          hint={
            profile?.has_api_key
              ? form.api_key
                ? "保存后将替换原有 Key"
                : "留空则保留已保存的 Key"
              : "仅保存在本机，权限 0600"
          }
          aside={
            profile?.has_api_key ? (
              <span className="mono dim key-mask">
                <Icon name="key" size={12} /> {profile.api_key_masked}
              </span>
            ) : undefined
          }
        >
          <div className="input-wrap">
            <input
              id="f-key"
              className="input mono has-trail"
              type={showKey ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              value={form.api_key}
              placeholder={profile?.has_api_key ? "••••••••  已保存" : "sk-..."}
              onChange={(e) => set("api_key", e.target.value)}
            />
            <button
              type="button"
              className="input-trail"
              aria-label={showKey ? "隐藏" : "显示"}
              onClick={() => setShowKey((s) => !s)}
            >
              <Icon name={showKey ? "eyeOff" : "eye"} size={14} />
            </button>
          </div>
        </Field>

        <div className="toggle-row">
          <div className="toggle-text">
            <div className="toggle-title">
              <Icon name="refresh" size={14} /> 启用该源（参与自动故障切换）
            </div>
            <div className="field-hint">
              默认启用；关闭后自动路由将跳过此源。切换成功后会自动将可用源设为默认配置档。
            </div>
          </div>
          <Switch
            checked={form.failover_enabled}
            onChange={(v) => set("failover_enabled", v)}
            label="启用该源"
          />
        </div>
      </Section>

      {/* Model */}
      <Section
        icon="sparkle"
        title="模型"
        aside={
          <Button size="sm" icon="refresh" loading={modelsState.status === "loading"} onClick={fetchModels}>
            拉取模型
          </Button>
        }
      >
        <Field
          label="模型 ID"
          htmlFor="f-model"
          hint={
            modelsState.status === "done" ? (
              modelsState.data.ok ? (
                <span className="ok-text">
                  <Icon name="circleCheck" size={12} /> 已获取 {modelsState.data.models.length} 个模型 ·{" "}
                  {modelsState.data.latency_ms} ms
                </span>
              ) : (
                <span className="err-text">
                  <Icon name="circleX" size={12} />
                  {modelsState.data.status_code ? ` HTTP ${modelsState.data.status_code} · ` : " "}
                  {modelsState.data.error}
                </span>
              )
            ) : (
              "可直接输入，或点击「拉取模型」从 /v1/models 获取列表后搜索选择"
            )
          }
        >
          <ModelPicker
            id="f-model"
            value={form.model}
            onChange={(v) => set("model", v)}
            models={models}
            openSignal={openSignal}
          />
        </Field>
      </Section>

      {/* Reasoning */}
      <Section icon="layers" title="推理">
        <Field label="思考强度" hint={<span className="mono">{effortWireHint(form.protocol, form.reasoning_effort, form.thinking_budget ? Number(form.thinking_budget) : null)}</span>}>
          <Segmented
            className="seg-effort"
            ariaLabel="思考强度"
            options={EFFORTS.map((e) => ({ value: e.value, label: e.label, title: e.title }))}
            value={form.reasoning_effort}
            onChange={(v) => set("reasoning_effort", v)}
          />
        </Field>

        {form.protocol === "anthropic_messages" && thinkingOn && (
          <Field label="Thinking 预算 tokens" htmlFor="f-budget" error={shownErrors.thinking_budget} hint={`留空按强度自动映射（当前 ${ANTHROPIC_BUDGET[form.reasoning_effort]}）`}>
            <input
              id="f-budget"
              className="input mono"
              inputMode="numeric"
              value={form.thinking_budget}
              placeholder={String(ANTHROPIC_BUDGET[form.reasoning_effort])}
              onChange={(e) => set("thinking_budget", e.target.value.replace(/[^\d]/g, ""))}
            />
          </Field>
        )}

        <div className="toggle-row">
          <div className="toggle-text">
            <div className="toggle-title">
              <Icon name="bolt" size={14} /> Fast 模式
            </div>
            <div className="field-hint mono">{fastWireHint(form.protocol)}</div>
          </div>
          <Switch checked={form.fast_mode} onChange={(v) => set("fast_mode", v)} label="Fast 模式" />
        </div>
      </Section>

      {/* Network */}
      <Section icon="globe" title="网络">
        <Field label="代理模式" hint={PROXY_MODES.find((m) => m.value === form.proxy_mode)?.hint}>
          <Segmented
            ariaLabel="代理模式"
            options={PROXY_MODES.map((m) => ({ value: m.value, label: m.label }))}
            value={form.proxy_mode}
            onChange={(v) => set("proxy_mode", v)}
          />
        </Field>
        {form.proxy_mode === "custom" && (
          <Field label="代理地址" htmlFor="f-proxy" error={shownErrors.proxy_url}>
            <input
              id="f-proxy"
              className="input mono"
              value={form.proxy_url}
              spellCheck={false}
              placeholder="http://127.0.0.1:7890  或  socks5://127.0.0.1:1080"
              onChange={(e) => set("proxy_url", e.target.value)}
            />
          </Field>
        )}
        <Field label="请求超时（秒）" htmlFor="f-timeout" error={shownErrors.timeout_s}>
          <input
            id="f-timeout"
            className="input mono"
            inputMode="numeric"
            value={form.timeout_s}
            onChange={(e) => set("timeout_s", e.target.value.replace(/[^\d]/g, ""))}
          />
        </Field>
      </Section>

      {/* Budget */}
      <Section icon="timer" title="探索预算">
        <Field
          label="Deep 模式预算档位"
          hint={
            (BUDGET_PRESETS.find((b) => b.value === form.budget_preset)?.hint ?? "") +
            " · 支持单轮并行批量读取、防重复调用护栏与预算收尾自动汇总。"
          }
        >
          <Segmented
            className="seg-budget"
            ariaLabel="探索预算档位"
            options={BUDGET_PRESETS.map((b) => ({ value: b.value, label: b.label, title: b.hint }))}
            value={form.budget_preset}
            onChange={(v) => {
              const def = BUDGET_PRESETS.find((b) => b.value === v);
              setForm((prev) => ({
                ...prev,
                budget_preset: v,
                ...(v !== "custom" && def
                  ? { max_turns: String(def.turns), max_duration_min: String(def.minutes) }
                  : {}),
              }));
            }}
          />
        </Field>
        {form.budget_preset === "custom" && (
          <div className="budget-grid">
            <Field label="最大探索轮数（0 = 不限）" htmlFor="f-maxturns" error={shownErrors.max_turns}>
              <input
                id="f-maxturns"
                className="input mono"
                inputMode="numeric"
                value={form.max_turns}
                placeholder="0 表示不限轮数"
                onChange={(e) => set("max_turns", e.target.value.replace(/[^\d]/g, ""))}
              />
            </Field>
            <Field label="总耗时兜底（分钟，0 = 不限）" htmlFor="f-maxdur" error={shownErrors.max_duration_min}>
              <input
                id="f-maxdur"
                className="input mono"
                inputMode="numeric"
                value={form.max_duration_min}
                placeholder="例如 10，0 仅手动取消"
                onChange={(e) => set("max_duration_min", e.target.value.replace(/[^\d]/g, ""))}
              />
            </Field>
          </div>
        )}
        <div className="budget-grid">
          <Field label="单次最大输出 tokens" htmlFor="f-maxtok" error={shownErrors.max_tokens}>
            <input
              id="f-maxtok"
              className="input mono"
              inputMode="numeric"
              value={form.max_tokens}
              onChange={(e) => set("max_tokens", e.target.value.replace(/[^\d]/g, ""))}
            />
          </Field>
          <Field
            label="默认多轮讨论上限（轮）"
            htmlFor="f-maxrounds"
            error={shownErrors.default_max_rounds}
            hint="双模型讨论默认轮数（2 – 12），单次调用可覆盖"
          >
            <input
              id="f-maxrounds"
              className="input mono"
              inputMode="numeric"
              value={form.default_max_rounds}
              onChange={(e) => set("default_max_rounds", e.target.value.replace(/[^\d]/g, ""))}
            />
          </Field>
        </div>
      </Section>

      {/* File Access Control */}
      <Section icon="shield" title="文件访问控制">
        <Field
          label="仅允许访问（白名单）"
          htmlFor="f-allow-paths"
          error={shownErrors.allowed_paths_text}
          hint="每行一条相对路径、目录或通配符（如 src/**、*.ts）；留空表示不限。与单次 cross_review 的 allowed_paths 取交集（只能收窄，不会放宽）。"
        >
          <textarea
            id="f-allow-paths"
            className="input textarea mono"
            rows={3}
            spellCheck={false}
            value={form.allowed_paths_text}
            placeholder={"# 留空表示允许全部非敏感文件\nsrc/**\nshared/types.ts"}
            onChange={(e) => set("allowed_paths_text", e.target.value)}
          />
        </Field>
        <Field
          label="禁止访问（黑名单）"
          htmlFor="f-deny-paths"
          error={shownErrors.denied_paths_text}
          hint="每行一条规则，优先级高于白名单；与单次 cross_review 的 denied_paths 取并集。内置 .git 与 .env/.pem/.key 保护始终生效。"
        >
          <textarea
            id="f-deny-paths"
            className="input textarea mono"
            rows={3}
            spellCheck={false}
            value={form.denied_paths_text}
            placeholder={"# 示例：排除目录、文件或通配符\nsecrets/\n*.local.json"}
            onChange={(e) => set("denied_paths_text", e.target.value)}
          />
        </Field>
      </Section>

      {/* Advanced */}
      <div className="section">
        <button type="button" className="section-toggle" onClick={() => setAdvanced((a) => !a)} aria-expanded={advanced}>
          <Icon name="sliders" size={14} />
          <span>高级 · 自定义请求头</span>
          {form.headers.length > 0 && <span className="count">{form.headers.length}</span>}
          <Icon name="chevronDown" size={14} className={`chev${advanced ? " is-open" : ""}`} />
        </button>
        {advanced && (
          <div className="section-body">
            {form.headers.length === 0 && <div className="field-hint">为部分中转站追加额外 Header，例如组织 ID 或渠道标识。</div>}
            {form.headers.map((h, i) => (
              <div key={i} className="kv-row">
                <input
                  className="input mono"
                  placeholder="Header-Name"
                  value={h.k}
                  onChange={(e) =>
                    set(
                      "headers",
                      form.headers.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)),
                    )
                  }
                />
                <input
                  className="input mono"
                  placeholder="value"
                  value={h.v}
                  onChange={(e) =>
                    set(
                      "headers",
                      form.headers.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)),
                    )
                  }
                />
                <IconButton
                  icon="x"
                  label="移除"
                  onClick={() => set("headers", form.headers.filter((_, j) => j !== i))}
                />
              </div>
            ))}
            <div>
              <Button size="sm" variant="ghost" icon="plus" onClick={() => set("headers", [...form.headers, { k: "", v: "" }])}>
                添加 Header
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Test result */}
      {testState.status !== "idle" && <TestResultCard state={testState} />}

      {/* Footer */}
      <div className="editor-foot">
        <div className="foot-status">
          {dirty && !isNew ? (
            <span className="dirty">
              <span className="dirty-dot" /> 未保存的修改
            </span>
          ) : null}
        </div>
        <div className="foot-actions">
          {isNew && (
            <Button variant="ghost" onClick={onCancelNew}>
              取消
            </Button>
          )}
          {!isNew && dirty && (
            <Button variant="ghost" onClick={() => { setForm(baseline); setTried(false); }}>
              还原
            </Button>
          )}
          <Button icon="plug" loading={testState.status === "loading"} onClick={testConnection}>
            测试连接
          </Button>
          <Button variant="primary" icon="check" loading={saving} disabled={!dirty} onClick={save}>
            {isNew ? "创建" : "保存"}
          </Button>
        </div>
      </div>
    </div>
  );
}

function Section({
  icon,
  title,
  aside,
  children,
}: {
  icon: IconName;
  title: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="section">
      <div className="section-head">
        <div className="section-title">
          <Icon name={icon} size={14} />
          {title}
        </div>
        {aside}
      </div>
      <div className="section-body">{children}</div>
    </div>
  );
}

function TestResultCard({ state }: { state: AsyncState<TestConnectionResult> }) {
  const ref = React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [state.status]);
  if (state.status === "loading") {
    return (
      <div ref={ref} className="test-card is-loading">
        <span className="pulse" />
        <div className="test-main">
          <div className="test-title">正在测试连接…</div>
          <div className="field-hint">发送一次极小的推理请求以验证鉴权、代理与模型可用性</div>
        </div>
      </div>
    );
  }
  if (state.status !== "done") return null;
  const r = state.data;
  return (
    <div ref={ref} className={`test-card ${r.ok ? "is-ok" : "is-fail"}`}>
      <Icon name={r.ok ? "circleCheck" : "circleX"} size={18} className="test-icon" />
      <div className="test-main">
        <div className="test-title">
          {r.ok ? "连接正常" : "连接失败"}
          <span className="test-metrics">
            <Badge tone={r.ok ? "success" : "danger"} mono>
              {r.status_code ? `HTTP ${r.status_code}` : "NET"}
            </Badge>
            <Badge mono>
              <Icon name="timer" size={11} /> {r.latency_ms} ms
            </Badge>
          </span>
        </div>
        {r.endpoint && <div className="test-endpoint mono truncate" title={r.endpoint}>{r.endpoint}</div>}
        {r.ok ? (
          <div className="field-hint">{r.message}</div>
        ) : (
          <pre className="test-error">{r.error || r.message}</pre>
        )}
      </div>
    </div>
  );
}
