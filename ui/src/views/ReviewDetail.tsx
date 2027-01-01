import React, { useMemo, useState } from "react";
import type { FindingSeverity, ReviewDetailRecord, ReviewFinding } from "../../../shared/types";
import { Markdown } from "../components/Markdown";
import {
  Badge,
  ConfirmButton,
  IconButton,
  Segmented,
  copyText,
  formatDateTime,
  formatDuration,
  formatTokens,
  useToast,
} from "../components/primitives";
import { Icon } from "../icons";
import { CONSENSUS_META, REVIEW_TYPE_META, SEVERITY_META, VERDICT_META, protocolMeta, resolveReviewDisplay } from "../lib/meta";

type DetailTab = "discussion" | "findings" | "report" | "trace";

export function ReviewDetail({
  record,
  onBack,
  onDelete,
  compact,
}: {
  record: ReviewDetailRecord;
  onBack?: () => void;
  onDelete?: () => Promise<void>;
  compact?: boolean;
}) {
  const toast = useToast();
  const hasRounds = Boolean(record.rounds && record.rounds.length > 0);
  const [tab, setTab] = useState<DetailTab>(
    hasRounds ? "discussion" : record.findings.length ? "findings" : "report",
  );
  const display = resolveReviewDisplay({
    review_type: record.review_type,
    verdict: record.verdict,
    consensus_status: record.consensus_status,
    blocking_count: record.blocking_count,
    risk_count: record.risk_count,
    suggestion_count: record.suggestion_count,
  });
  const rType = REVIEW_TYPE_META[record.review_type ?? "code"];
  const verdictText =
    record.review_type === "discuss" && record.round && record.max_rounds
      ? `${display.label} · ${record.round}/${record.max_rounds} 轮`
      : display.label;

  const grouped = useMemo(() => {
    const order: FindingSeverity[] = ["blocking", "risk", "suggestion"];
    return order
      .map((sev) => ({ sev, items: record.findings.filter((f) => f.severity === sev) }))
      .filter((g) => g.items.length);
  }, [record.findings]);

  // Show explicit target files, or fall back to unique files referenced by findings
  const scopeFiles = useMemo(() => {
    if (record.files && record.files.length > 0) return record.files;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const f of record.findings) {
      if (f.file && !seen.has(f.file)) {
        seen.add(f.file);
        out.push(f.file);
      }
    }
    return out;
  }, [record.files, record.findings]);

  const findingLocs = useMemo(
    () =>
      record.findings.map((f) => ({
        severity: f.severity,
        title: f.title,
        loc: f.file ? `${f.file}${f.line !== undefined ? `:${f.line}` : ""}` : null,
      })),
    [record.findings],
  );

  const normalizedReportPath = record.report_path
    ? record.report_path.replace(/\\/g, "/")
    : null;

  return (
    <div className={`detail${compact ? " is-compact" : ""}`}>
      {!compact && (
        <div className="detail-bar">
          {onBack && <IconButton icon="chevronLeft" label="返回" onClick={onBack} />}
          <span className="mono dim truncate detail-id">{record.id}</span>
          <div className="spacer" />
          <IconButton
            icon="copy"
            label="复制完整报告 Markdown"
            onClick={async () => toast((await copyText(record.full_markdown)) ? "已复制报告" : "复制失败", "neutral")}
          />
          {onDelete && <ConfirmButton iconOnly label="删除该记录及本地报告文件" onConfirm={onDelete} />}
        </div>
      )}

      {!compact && (
      <div className={`verdict-hero tone-${display.tone}`}>
        <div className="verdict-line">
          <Icon name={display.icon} size={18} className="verdict-icon" />
          <span className="verdict-label">{verdictText}</span>
          <div className="verdict-counts">
            <Count n={record.blocking_count} label="阻塞" tone="danger" />
            <Count n={record.risk_count} label="风险" tone="warning" />
            <Count n={record.suggestion_count} label="建议" tone="info" />
          </div>
        </div>
        <p className="verdict-summary">{record.summary}</p>
      </div>
      )}

      <div className="intent-block">
        <div className="intent-label">{rType.intentLabel}</div>
        <div className="intent-text">{record.intent}</div>
        {record.focus && (
          <div className="intent-focus">
            <span className="intent-label">重点</span> {record.focus}
          </div>
        )}
      </div>

      <div className="meta-wrap">
      <dl className="meta-grid">
        <Meta icon="folder" label="仓库" value={record.repo_path} mono />
        <Meta icon="server" label="配置档" value={`${record.profile_name} · ${protocolMeta(record.protocol).short}`} />
        <Meta icon="sparkle" label="模型" value={record.model} mono />
        <Meta
          icon="layers"
          label="模式"
          value={`${rType.label} · ${record.mode === "deep" ? "Deep" : "Quick"} ${record.turns} 轮`}
        />
        <Meta icon="timer" label="耗时" value={formatDuration(record.duration_ms)} />
        <Meta
          icon="terminal"
          label="Tokens"
          value={
            record.usage
              ? (() => {
                  const cached = record.usage.cached_input_tokens;
                  let cachedPart = "";
                  if (cached !== undefined && cached > 0) {
                    const denom =
                      record.protocol === "anthropic_messages"
                        ? (record.usage.input_tokens ?? 0) + cached
                        : (record.usage.input_tokens ?? cached);
                    const pct =
                      denom > 0
                        ? Math.min(100, Math.round((cached / denom) * 100))
                        : null;
                    cachedPart = ` (${formatTokens(cached)} cached${pct !== null ? ` · ${pct}%` : ""})`;
                  }
                  return `${formatTokens(record.usage.input_tokens)} in${cachedPart} · ${formatTokens(record.usage.output_tokens)} out`;
                })()
              : "–"
          }
        />
        {record.git_ref && <Meta icon="commit" label="Git Ref" value={record.git_ref} mono />}
        {record.allowed_paths && record.allowed_paths.length > 0 && (
          <Meta
            icon="shield"
            label="白名单"
            value={record.allowed_paths.join(", ")}
            mono
          />
        )}
        {record.denied_paths && record.denied_paths.length > 0 && (
          <Meta
            icon="shield"
            label="黑名单"
            value={record.denied_paths.join(", ")}
            mono
          />
        )}
        {record.failover_events && record.failover_events.length > 0 && (
          <Meta
            icon="refresh"
            label="故障切换"
            value={record.failover_events
              .map((ev) => `${ev.from_profile_name} → ${ev.to_profile_name} (${ev.reason})`)
              .join("；")}
          />
        )}
        <Meta icon="clock" label="时间" value={formatDateTime(record.created_at)} />
      </dl>
      </div>
      {normalizedReportPath && (
        <div className="report-path-bar">
          <Icon name="file" size={13} className="report-path-icon" />
          <span className="report-path-label">本地报告</span>
          <code className="report-path-val mono" title={normalizedReportPath}>
            {normalizedReportPath}
          </code>
          <button
            type="button"
            className="report-path-copy"
            onClick={async () =>
              toast((await copyText(normalizedReportPath)) ? "已复制本地报告路径" : "复制失败")
            }
          >
            <Icon name="copy" size={12} />
            复制路径
          </button>
        </div>
      )}
      {scopeFiles.length > 0 && (
        <div className="file-chips">
          {scopeFiles.map((f) => (
            <button
              key={f}
              type="button"
              className="file-chip mono is-clickable"
              title={`点击复制 ${f}`}
              onClick={async () => toast((await copyText(f)) ? `已复制 ${f}` : "复制失败")}
            >
              <Icon name="file" size={12} />
              {f}
            </button>
          ))}
        </div>
      )}

      <div className="detail-tabs">
        <Segmented<DetailTab>
          ariaLabel="报告视图"
          value={tab}
          onChange={setTab}
          options={[
            ...(hasRounds
              ? [
                  {
                    value: "discussion" as DetailTab,
                    label: (
                      <>
                        讨论过程 <span className="count">{record.rounds!.length}</span>
                      </>
                    ),
                  },
                ]
              : []),
            { value: "findings", label: <>发现 <span className="count">{record.findings.length}</span></> },
            { value: "report", label: "完整报告" },
            { value: "trace", label: <>工具轨迹 <span className="count">{record.tool_trace.length}</span></> },
          ]}
        />
      </div>

      {tab === "discussion" && hasRounds && (
        <div className="thread">
          {record.rounds!.map((r) => {
            const cMeta = CONSENSUS_META[r.consensus_status];
            return (
              <div key={r.round} className="round-card">
                <div className="round-head">
                  <span className="round-badge mono">
                    Round {r.round}
                    {record.max_rounds ? `/${record.max_rounds}` : ""}
                  </span>
                  <span className="round-model mono">{r.model}</span>
                  <Badge tone={cMeta.tone}>{cMeta.label}</Badge>
                  <span className="round-time mono">
                    {r.turns} 轮探索 · {formatDuration(r.duration_ms)}
                  </span>
                </div>

                <div className="round-msg round-msg--agy">
                  <div className="round-role">主模型 (AGY)</div>
                  <div className="round-text">{r.user_message}</div>
                </div>

                <div className="round-msg round-msg--ext">
                  <div className="round-role">外部模型 · {r.profile_name}</div>
                  <div className="round-text">{r.assistant_summary}</div>
                  {r.findings.length > 0 && (
                    <div className="round-points">
                      {r.findings.map((f, idx) => {
                        const loc = f.file
                          ? `${f.file}${f.line !== undefined ? `:${f.line}` : ""}`
                          : null;
                        return (
                          <div key={idx} className="round-point">
                            <span className={`report-loc-sev tone-${SEVERITY_META[f.severity].tone}`}>
                              {SEVERITY_META[f.severity].label}
                            </span>
                            <div className="round-point-body">
                              <div className="round-point-head">
                                <span className="round-point-title">{f.title}</span>
                                {loc && (
                                  <button
                                    type="button"
                                    className={`loc mono tone-loc-${f.severity}`}
                                    onClick={async () =>
                                      toast((await copyText(loc)) ? `已复制 ${loc}` : "复制失败")
                                    }
                                  >
                                    <Icon name="file" size={11} />
                                    {loc}
                                  </button>
                                )}
                              </div>
                              {f.detail && <div className="round-point-detail">{f.detail}</div>}
                              {f.suggestion && f.suggestion !== f.detail && (
                                <div className="round-point-sug">→ {f.suggestion}</div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {r.open_questions.length > 0 && (
                    <div className="round-questions">
                      <div className="round-q-title">待回复问题 / 质疑</div>
                      {r.open_questions.map((q, idx) => (
                        <div key={idx} className="round-q-item">
                          <Badge tone={q.target === "needs_user" ? "warning" : "info"}>
                            {q.target === "needs_user" ? "需用户拍板" : "技术探讨"}
                          </Badge>
                          <span>{q.question}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {tab === "findings" &&
        (grouped.length === 0 ? (
          <div className="lgtm-block">
            <Icon name="circleCheck" size={18} />
            <div>
              <div className="lgtm-title">没有发现问题</div>
              <div className="field-hint">审查模型未报告阻塞性 Bug 或风险点。</div>
            </div>
          </div>
        ) : (
          <div className="findings">
            {grouped.map((g) => (
              <div key={g.sev} className="finding-group">
                <div className={`group-head tone-${SEVERITY_META[g.sev].tone}`}>
                  <Icon name={SEVERITY_META[g.sev].icon} size={13} />
                  {SEVERITY_META[g.sev].label}
                  <span className="count">{g.items.length}</span>
                </div>
                {g.items.map((f, i) => (
                  <FindingCard key={i} f={f} />
                ))}
              </div>
            ))}
          </div>
        ))}

      {tab === "report" && (
        <div className="report">
          {findingLocs.length > 0 && (
            <div className="report-loc-index">
              <div className="report-loc-title">各问题对应文件路径（点击路径复制）</div>
              <div className="report-loc-rows">
                {findingLocs.map((item, idx) => (
                  <div key={`${item.title}-${idx}`} className="report-loc-row">
                    <span className={`report-loc-sev tone-${SEVERITY_META[item.severity].tone}`}>
                      {SEVERITY_META[item.severity].label}
                    </span>
                    <span className="report-loc-name truncate" title={item.title}>
                      {item.title}
                    </span>
                    {item.loc ? (
                      <button
                        type="button"
                        className={`loc mono tone-loc-${item.severity}`}
                        title={`点击复制 ${item.loc}`}
                        onClick={async () => toast((await copyText(item.loc!)) ? `已复制 ${item.loc}` : "复制失败")}
                      >
                        <Icon name="file" size={11} />
                        {item.loc}
                      </button>
                    ) : (
                      <span className="report-loc-none">未标注位置</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          <Markdown source={record.full_markdown} />
        </div>
      )}

      {tab === "trace" &&
        (record.tool_trace.length === 0 ? (
          <div className="field-hint pad">
            {record.mode === "quick" ? "Quick 模式为单轮请求，不调用仓库工具。" : "审查模型未调用任何仓库工具。"}
          </div>
        ) : (
          <div className="trace">
            {record.tool_trace.map((t, i) => (
              <div key={i} className={`trace-row${t.ok ? "" : " is-err"}`}>
                <span className="trace-turn mono">T{t.turn}</span>
                <span className="trace-tool mono">{t.tool}</span>
                <span className="trace-args mono truncate" title={JSON.stringify(t.args)}>
                  {formatArgs(t.args)}
                </span>
                <span className="trace-meta mono">
                  {formatBytes(t.bytes)} · {t.duration_ms}ms
                </span>
                <Icon name={t.ok ? "check" : "x"} size={13} className="trace-status" />
              </div>
            ))}
          </div>
        ))}
    </div>
  );
}

function FindingCard({ f }: { f: ReviewFinding }) {
  const toast = useToast();
  const loc = f.file ? `${f.file}${f.line !== undefined ? `:${f.line}` : ""}` : null;
  return (
    <div className={`finding sev-${f.severity}`}>
      <div className="finding-head">
        <span className="finding-title">{f.title}</span>
      </div>
      {loc && (
        <div className="finding-loc-row">
          <button
            type="button"
            className={`loc mono tone-loc-${f.severity}`}
            title={`点击复制 ${loc}`}
            onClick={async () => toast((await copyText(loc)) ? `已复制 ${loc}` : "复制失败")}
          >
            <Icon name="file" size={11} />
            {loc}
          </button>
        </div>
      )}
      {f.detail && <div className="finding-detail">{f.detail}</div>}
      {f.suggestion && (
        <div className="finding-fix">
          <Icon name="arrowUpRight" size={13} />
          <span>{f.suggestion}</span>
        </div>
      )}
    </div>
  );
}

function Count({ n, label, tone }: { n: number; label: string; tone: "danger" | "warning" | "info" }) {
  return (
    <span className={`vcount${n > 0 ? ` tone-${tone}` : " is-zero"}`} title={label}>
      <b>{n}</b> {label}
    </span>
  );
}

function Meta({
  icon,
  label,
  value,
  mono,
}: {
  icon: Parameters<typeof Icon>[0]["name"];
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="meta">
      <dt>
        <Icon name={icon} size={12} />
        {label}
      </dt>
      <dd className={`${mono ? "mono " : ""}truncate`} title={value}>
        {value}
      </dd>
    </div>
  );
}

function formatArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args ?? {});
  if (!entries.length) return "{}";
  return entries.map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join("  ");
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  return `${(n / 1024).toFixed(1)}KB`;
}

export function VerdictBadge({ verdict }: { verdict: ReviewDetailRecord["verdict"] }) {
  const v = VERDICT_META[verdict];
  return (
    <Badge tone={v.tone} dot>
      {v.short}
    </Badge>
  );
}
