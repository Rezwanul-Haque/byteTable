// Columns popover (M15 Task 2): show/hide columns, All/None, per-column
// checkbox + pk/fk icon + type. The toggle shows a shown/total count badge when
// any column is hidden. Shared by the table tab and the data-file viewer; the
// `.col-*` rules live with the rest of the toolbar in TableTab.css.

import { useEffect, useRef, useState } from "react";

import { Icon } from "../../../../shared/ui/Icon";
import { useT } from "../../../../shared/i18n/useT";
import "../../../workspaces/components/TableTab.css";

export interface PickerColumn {
  name: string;
  type: string;
  pk?: boolean;
  fk?: boolean;
}

interface ColumnPickerProps {
  columns: PickerColumn[];
  hidden: ReadonlySet<string>;
  onChange: (hidden: Set<string>) => void;
}

export function ColumnPicker({ columns, hidden, onChange }: ColumnPickerProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  // Outside-mousedown / Escape close the popover.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (event.target instanceof Node && !ref.current?.contains(event.target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const toggle = (name: string) => {
    const next = new Set(hidden);
    if (!next.delete(name)) next.add(name);
    onChange(next);
  };

  return (
    <div className="col-ctrl" ref={ref} style={{ position: "relative" }}>
      <button
        type="button"
        className={"filter-toggle col-btn" + (hidden.size ? " has-applied" : "")}
        onClick={() => setOpen((o) => !o)}
        title={t("ws.table.colsTitle")}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={columns.length === 0}
      >
        <Icon name="view_column" size={15} /> {t("ws.table.columns")}
        {hidden.size ? (
          <span className="col-count">
            {columns.length - hidden.size}/{columns.length}
          </span>
        ) : null}
        <Icon
          name={open ? "expand_less" : "expand_more"}
          size={14}
          style={{ color: "var(--text-faint)" }}
        />
      </button>
      {open ? (
        <div className="col-pop" role="dialog" aria-label={t("ws.table.colsAria")}>
          <div className="col-pop-head">
            <span>{t("ws.table.columns")}</span>
            <div className="col-pop-actions">
              <button type="button" onClick={() => onChange(new Set())}>
                {t("ws.table.all")}
              </button>
              <button type="button" onClick={() => onChange(new Set(columns.map((c) => c.name)))}>
                {t("ws.table.none")}
              </button>
            </div>
          </div>
          <div className="col-pop-list">
            {columns.map((c) => {
              const shown = !hidden.has(c.name);
              return (
                <label key={c.name} className="col-pop-item">
                  <input type="checkbox" checked={shown} onChange={() => toggle(c.name)} />
                  <span className="col-pop-check">
                    {shown ? <Icon name="check" size={12} /> : null}
                  </span>
                  {c.pk ? (
                    <Icon
                      name="key"
                      size={11}
                      style={{ color: "var(--accent)", transform: "rotate(45deg)" }}
                    />
                  ) : c.fk ? (
                    <Icon name="link" size={11} style={{ color: "var(--text-faint)" }} />
                  ) : null}
                  <span className="col-pop-name">{c.name}</span>
                  <span className="col-pop-type">{c.type}</span>
                </label>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
