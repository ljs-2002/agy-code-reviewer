import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ModelListItem } from "../../../shared/types";
import { Icon } from "../icons";

function highlight(text: string, q: string): React.ReactNode {
  if (!q) return text;
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

/** Free-text model input with a searchable dropdown over fetched models. */
export function ModelPicker({
  value,
  onChange,
  models,
  openSignal,
  id,
}: {
  value: string;
  onChange: (v: string) => void;
  models: ModelListItem[];
  openSignal: number;
  id?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (openSignal > 0 && models.length > 0) {
      setQuery("");
      setOpen(true);
      inputRef.current?.focus();
    }
  }, [openSignal, models.length]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        (m.owned_by ?? "").toLowerCase().includes(q) ||
        (m.display_name ?? "").toLowerCase().includes(q),
    );
  }, [models, query]);

  useEffect(() => setCursor(0), [query]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${cursor}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const choose = (m: ModelListItem) => {
    onChange(m.id);
    setQuery("");
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp") && models.length) {
      setOpen(true);
      e.preventDefault();
      return;
    }
    if (!open) return;
    if (e.key === "ArrowDown") {
      setCursor((c) => Math.min(filtered.length - 1, c + 1));
      e.preventDefault();
    } else if (e.key === "ArrowUp") {
      setCursor((c) => Math.max(0, c - 1));
      e.preventDefault();
    } else if (e.key === "Enter") {
      if (filtered[cursor]) {
        choose(filtered[cursor]);
        e.preventDefault();
      }
    } else if (e.key === "Escape") {
      setOpen(false);
      setQuery("");
    }
  };

  const showList = open && models.length > 0;

  return (
    <div className={`combo${showList ? " is-open" : ""}`}>
      <div className="input-wrap">
        <Icon name="sparkle" size={14} className="input-icon" />
        <input
          ref={inputRef}
          id={id}
          className="input mono has-icon has-trail"
          value={open ? query || value : value}
          placeholder={models.length ? "搜索或输入模型 ID" : "例如 gpt-5.6-sol / claude-opus-4-7"}
          spellCheck={false}
          autoComplete="off"
          role="combobox"
          aria-expanded={showList}
          onChange={(e) => {
            const v = e.target.value;
            if (open) setQuery(v);
            onChange(v);
          }}
          onFocus={() => {
            if (models.length) {
              setQuery("");
              setOpen(true);
            }
          }}
          onBlur={() => window.setTimeout(() => setOpen(false), 120)}
          onKeyDown={onKeyDown}
        />
        {models.length > 0 && (
          <button
            type="button"
            className="input-trail"
            tabIndex={-1}
            aria-label="展开模型列表"
            onMouseDown={(e) => {
              e.preventDefault();
              setQuery("");
              setOpen((o) => !o);
              inputRef.current?.focus();
            }}
          >
            <Icon name="chevronDown" size={14} />
          </button>
        )}
      </div>
      {showList && (
        <div className="combo-pop" ref={listRef} role="listbox">
          <div className="combo-head">
            <span>{filtered.length === models.length ? `${models.length} 个模型` : `${filtered.length} / ${models.length}`}</span>
            <span className="kbd-hint">↑↓ 选择 · Enter 确认</span>
          </div>
          {filtered.length === 0 ? (
            <div className="combo-empty">无匹配模型，回车将保留自定义输入</div>
          ) : (
            filtered.map((m, idx) => (
              <div
                key={m.id}
                data-idx={idx}
                role="option"
                aria-selected={m.id === value}
                className={`combo-item${idx === cursor ? " is-cursor" : ""}${m.id === value ? " is-selected" : ""}`}
                onMouseEnter={() => setCursor(idx)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(m);
                }}
              >
                <span className="combo-id mono">{highlight(m.id, query.trim())}</span>
                {m.owned_by && <span className="combo-owner">{m.owned_by}</span>}
                {m.id === value && <Icon name="check" size={14} className="combo-check" />}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
