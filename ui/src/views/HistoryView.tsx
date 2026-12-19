import React, { useCallback, useEffect, useRef, useState } from "react";
import type { ReviewDetailRecord, ReviewSummaryRecord, ReviewVerdict } from "../../../shared/types";
import {
  Button,
  ConfirmButton,
  EmptyState,
  IconButton,
  Segmented,
  Spinner,
  formatDuration,
  formatRelative,
  useDebounced,
  useToast,
} from "../components/primitives";
import { Icon } from "../icons";
import { useBridge } from "../lib/bridge";
import { CONSENSUS_META, REVIEW_TYPE_META, resolveReviewDisplay } from "../lib/meta";
import { ReviewDetail } from "./ReviewDetail";

const PAGE = 30;
type VerdictFilter = "all" | ReviewVerdict;

export function HistoryView({
  wide,
  initialReviewId,
  onClearInitialReview,
  onCountChange,
}: {
  wide: boolean;
  initialReviewId: string | null;
  onClearInitialReview?: () => void;
  onCountChange: () => void;
}) {
  const { call } = useBridge();
  const toast = useToast();
  const [items, setItems] = useState<ReviewSummaryRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [search, setSearch] = useState("");
  const [verdict, setVerdict] = useState<VerdictFilter>("all");
  const q = useDebounced(search, 220);

  const [selectedId, setSelectedId] = useState<string | null>(initialReviewId);
  const [selectMode, setSelectMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [detail, setDetail] = useState<ReviewDetailRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const reqSeq = useRef(0);
  const fgSeqRef = useRef(0);
  const fgInFlightRef = useRef(false);
  const userDismissedRef = useRef(false);
  const autoSelectedRef = useRef(false);
  const lastInitialIdRef = useRef<string | null>(initialReviewId);
  const loadedCountRef = useRef(PAGE);
  loadedCountRef.current = Math.max(PAGE, items.length);

  const load = useCallback(
    async (offset = 0, opts?: { silent?: boolean; limit?: number }) => {
      const silent = Boolean(opts?.silent);
      // Never let a background heartbeat race with a foreground load or discard >200 paginated items
      if (silent && (fgInFlightRef.current || loadedCountRef.current > 200)) {
        return;
      }
      const seq = ++reqSeq.current;
      if (!silent) {
        fgSeqRef.current = seq;
        fgInFlightRef.current = true;
        offset ? setLoadingMore(true) : setLoading(true);
      }
      try {
        const res = await call<{ total: number; items: ReviewSummaryRecord[] }>("app_list_history", {
          limit: opts?.limit ?? PAGE,
          offset,
          verdict: verdict === "all" ? undefined : verdict,
          search: q.trim() || undefined,
        });
        if (seq !== reqSeq.current) return;
        setTotal(res.total);
        setItems((prev) => (offset ? [...prev, ...res.items] : res.items));
      } catch (e) {
        if (!silent && seq === fgSeqRef.current) toast((e as Error).message, "danger");
      } finally {
        if (!silent && seq === fgSeqRef.current) {
          fgInFlightRef.current = false;
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [call, q, verdict, toast],
  );

  useEffect(() => {
    void load(0);
  }, [load]);

  // Auto-refresh history silently when panel becomes visible/focused and every 4s while visible
  useEffect(() => {
    const silentReload = () => {
      if (document.visibilityState !== "visible") return;
      void load(0, { silent: true, limit: Math.min(200, loadedCountRef.current) });
    };
    document.addEventListener("visibilitychange", silentReload);
    window.addEventListener("focus", silentReload);
    const timer = window.setInterval(silentReload, 4000);
    return () => {
      document.removeEventListener("visibilitychange", silentReload);
      window.removeEventListener("focus", silentReload);
      window.clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    if (initialReviewId && initialReviewId !== lastInitialIdRef.current) {
      lastInitialIdRef.current = initialReviewId;
      userDismissedRef.current = false;
      autoSelectedRef.current = false;
      setSelectedId(initialReviewId);
    } else if (!initialReviewId) {
      lastInitialIdRef.current = null;
    }
  }, [initialReviewId]);

  // Auto-select newest ONLY in wide split layout when user hasn't explicitly dismissed detail view.
  useEffect(() => {
    if (wide && !selectedId && !userDismissedRef.current && items.length) {
      autoSelectedRef.current = true;
      setSelectedId(items[0].id);
    }
  }, [wide, selectedId, items]);

  // If layout narrows and the current selection was only wide-mode auto-selected, return cleanly to the list.
  useEffect(() => {
    if (!wide && autoSelectedRef.current) {
      autoSelectedRef.current = false;
      setSelectedId(null);
    }
  }, [wide]);

  const handleSelectItem = useCallback((id: string) => {
    userDismissedRef.current = false;
    autoSelectedRef.current = false;
    setSelectedId(id);
  }, []);

  const handleBack = useCallback(() => {
    userDismissedRef.current = true;
    autoSelectedRef.current = false;
    setSelectedId(null);
    onClearInitialReview?.();
  }, [onClearInitialReview]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    let cancelled = false;
    // Clear previous record immediately so old delete/copy actions are never shown for new selection
    setDetail((prev) => (prev?.id === selectedId ? prev : null));
    setDetailError(null);
    setDetailLoading(true);
    call<{ found: boolean; record: ReviewDetailRecord | null }>("app_get_history_detail", { review_id: selectedId })
      .then((res) => {
        if (cancelled) return;
        if (res.found && res.record) {
          setDetail(res.record);
        } else {
          setDetail(null);
          setDetailError("记录不存在或已被删除。");
        }
      })
      .catch((e) => {
        if (cancelled) return;
        const msg = (e as Error).message;
        setDetail(null);
        setDetailError(msg);
        toast(msg, "danger");
      })
      .finally(() => !cancelled && setDetailLoading(false));
    return () => {
      cancelled = true;
    };
  }, [selectedId, call, toast]);

  const removeOne = async (id: string) => {
    try {
      reqSeq.current++;
      await call("app_delete_history", { review_id: id });
      toast("已删除记录及本地报告文件", "success");
      setItems((prev) => prev.filter((x) => x.id !== id));
      setTotal((t) => Math.max(0, t - 1));
      setCheckedIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      if (selectedId === id) {
        setSelectedId(null);
        setDetail(null);
      }
      onCountChange();
    } catch (e) {
      toast((e as Error).message, "danger");
    }
  };

  const toggleCheck = (id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allVisibleChecked = items.length > 0 && items.every((x) => checkedIds.has(x.id));

  const toggleAllVisible = () => {
    if (allVisibleChecked) {
      setCheckedIds(new Set());
    } else {
      setCheckedIds(new Set(items.map((x) => x.id)));
    }
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setCheckedIds(new Set());
  };

  const removeSelected = async () => {
    const ids = Array.from(checkedIds);
    if (ids.length === 0) return;
    try {
      reqSeq.current++;
      const res = await call<{ deleted_count: number }>("app_delete_history", { review_ids: ids });
      const removedSet = new Set(ids);
      toast(`已删除 ${res.deleted_count} 条记录及关联报告文件`, "success");
      setItems((prev) => {
        const remaining = prev.filter((x) => !removedSet.has(x.id));
        if (remaining.length === 0) setSelectMode(false);
        return remaining;
      });
      setTotal((t) => Math.max(0, t - res.deleted_count));
      setCheckedIds(new Set());
      if (selectedId && removedSet.has(selectedId)) {
        setSelectedId(null);
        setDetail(null);
      }
      onCountChange();
    } catch (e) {
      toast((e as Error).message, "danger");
    }
  };

  const clearAll = async () => {
    try {
      reqSeq.current++;
      const res = await call<{ deleted_count: number }>("app_delete_history", { clear_all: true });
      toast(`已清空 ${res.deleted_count} 条记录及全部临时报告`, "success");
      setItems([]);
      setTotal(0);
      setCheckedIds(new Set());
      setSelectMode(false);
      setSelectedId(null);
      setDetail(null);
      onCountChange();
    } catch (e) {
      toast((e as Error).message, "danger");
    }
  };

  const filtered = verdict !== "all" || q.trim();

  const list = (
    <div className="hlist">
      <div className="pane-head">
        <div className="pane-title">
          审查历史 <span className="count">{total}</span>
        </div>
        {total > 0 && (
          <div className="pane-actions">
            {selectMode ? (
              <Button size="sm" variant="ghost" onClick={exitSelectMode}>
                完成
              </Button>
            ) : (
              <>
                <Button size="sm" variant="ghost" onClick={() => setSelectMode(true)}>
                  多选
                </Button>
                <ConfirmButton label="一键清空" confirmLabel="确认清空" onConfirm={clearAll} />
              </>
            )}
          </div>
        )}
      </div>
      <div className="hfilters">
        <div className="input-wrap">
          <Icon name="search" size={14} className="input-icon" />
          <input
            className="input has-icon"
            placeholder="搜索意图、仓库、模型…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Segmented<VerdictFilter>
          className="seg-sm"
          ariaLabel="结论筛选"
          value={verdict}
          onChange={setVerdict}
          options={[
            { value: "all", label: "全部" },
            { value: "changes_requested", label: "需修改" },
            { value: "approve_with_notes", label: "有备注" },
            { value: "lgtm", label: "LGTM" },
          ]}
        />
      </div>

      {selectMode && items.length > 0 && (
        <div className="hbatch-bar">
          <Button size="sm" variant="ghost" onClick={toggleAllVisible}>
            {allVisibleChecked ? "取消全选" : "全选"}
          </Button>
          <span className="hbatch-count">已选 {checkedIds.size} 项</span>
          <div className="spacer" />
          <ConfirmButton
            label={checkedIds.size > 0 ? `删除 (${checkedIds.size})` : "删除"}
            confirmLabel={`确认删除 ${checkedIds.size} 项`}
            disabled={checkedIds.size === 0}
            onConfirm={removeSelected}
          />
        </div>
      )}

      {loading ? (
        <div className="list-loading">
          <Spinner /> 加载中…
        </div>
      ) : items.length === 0 ? (
        filtered ? (
          <EmptyState icon="search" title="没有匹配的记录">
            试试调整关键词或结论筛选。
          </EmptyState>
        ) : (
          <EmptyState icon="clock" title="还没有审查记录">
            在对话中明确要求「用外部模型做一次交叉审查」，结果会自动保存在这里。
          </EmptyState>
        )
      ) : (
        <div className="hitems" role="list">
          {items.map((it) => (
            <HistoryItem
              key={it.id}
              item={it}
              selected={!selectMode && it.id === selectedId}
              selectMode={selectMode}
              checked={checkedIds.has(it.id)}
              wide={wide}
              onClick={() => (selectMode ? toggleCheck(it.id) : handleSelectItem(it.id))}
            />
          ))}
          {items.length < total && (
            <div className="load-more">
              <Button size="sm" variant="ghost" loading={loadingMore} onClick={() => load(items.length)}>
                加载更多（{total - items.length}）
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );

  const matchingDetail = detail && detail.id === selectedId ? detail : null;

  const narrowFallbackBar = !wide && selectedId ? (
    <div className="detail-bar">
      <IconButton icon="chevronLeft" label="返回" onClick={handleBack} />
      <span className="mono dim truncate detail-id">{selectedId}</span>
    </div>
  ) : null;

  const detailPane = detailLoading && !matchingDetail ? (
    <div className="detail">
      {narrowFallbackBar}
      <div className="list-loading">
        <Spinner /> 加载报告…
      </div>
    </div>
  ) : matchingDetail ? (
    <ReviewDetail
      key={matchingDetail.id}
      record={matchingDetail}
      onBack={wide ? undefined : handleBack}
      onDelete={() => removeOne(matchingDetail.id)}
    />
  ) : detailError ? (
    <div className="detail">
      {narrowFallbackBar}
      <EmptyState icon="alert" title="无法加载报告">
        {detailError}
      </EmptyState>
    </div>
  ) : (
    <EmptyState icon="file" title="选择一条记录查看完整报告" />
  );

  if (wide) {
    return (
      <div className="split split-history">
        <aside className="split-side">{list}</aside>
        <section className="split-main">{detailPane}</section>
      </div>
    );
  }
  return <div className="stack-view">{selectedId ? detailPane : list}</div>;
}

function HistoryItem({
  item,
  selected,
  selectMode,
  checked,
  wide,
  onClick,
}: {
  item: ReviewSummaryRecord;
  selected: boolean;
  selectMode: boolean;
  checked: boolean;
  wide: boolean;
  onClick: () => void;
}) {
  const display = resolveReviewDisplay({
    review_type: item.review_type,
    verdict: item.verdict,
    consensus_status: item.consensus_status,
    blocking_count: item.blocking_count,
    risk_count: item.risk_count,
    suggestion_count: item.suggestion_count,
  });
  const repoName = item.repo_path.split(/[\\/]/).filter(Boolean).pop() ?? item.repo_path;
  return (
    <div
      role={selectMode ? "checkbox" : "listitem"}
      aria-checked={selectMode ? checked : undefined}
      tabIndex={0}
      className={`hitem${selected || (selectMode && checked) ? " is-selected" : ""}`}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
    >
      {selectMode && (
        <span className={`hcheck${checked ? " is-checked" : ""}`} aria-hidden="true">
          {checked && <Icon name="check" size={11} />}
        </span>
      )}
      <span className={`hitem-icon tone-${display.tone}`} title={display.label}>
        <Icon name={display.icon} size={15} />
      </span>
      <div className="hitem-main">
        <div className="hitem-intent">{item.intent}</div>
        <div className="hitem-meta">
          <span className="mono">{repoName}</span>
          <span className="sep">·</span>
          <span className="mono truncate">{item.model}</span>
          <span className="sep">·</span>
          <span>{item.mode === "deep" ? "Deep" : "Quick"}</span>
          {item.review_type && item.review_type !== "code" && (
            <>
              <span className="sep">·</span>
              <span>
                {REVIEW_TYPE_META[item.review_type].short}
                {item.round && item.max_rounds ? ` ${item.round}/${item.max_rounds}` : ""}
              </span>
            </>
          )}
          {item.consensus_status && (
            <>
              <span className="sep">·</span>
              <span>{CONSENSUS_META[item.consensus_status].label}</span>
            </>
          )}
        </div>
      </div>
      <div className="hitem-side">
        <span className="hitem-time">{formatRelative(item.created_at)}</span>
        <span className="hitem-counts">
          {item.blocking_count > 0 && <span className="mini tone-danger">{item.blocking_count}</span>}
          {item.risk_count > 0 && <span className="mini tone-warning">{item.risk_count}</span>}
          {item.blocking_count === 0 && item.risk_count === 0 && item.suggestion_count > 0 && (
            <span className="mini tone-info">{item.suggestion_count}</span>
          )}
          {item.blocking_count === 0 && item.risk_count === 0 && item.suggestion_count === 0 && (
            <span className="mini-dim">{formatDuration(item.duration_ms)}</span>
          )}
        </span>
      </div>
      {!wide && <Icon name="chevronRight" size={14} className="dim" />}
    </div>
  );
}
