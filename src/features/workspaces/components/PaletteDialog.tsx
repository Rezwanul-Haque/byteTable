// The command palette's dialog — a search field over a filtered, keyboard-
// driven list — shared by every workspace's palette (SQL, Redis, MongoDB,
// DynamoDB, Cassandra, Typesense), each of which only builds its command list.
//
// a11y: role=listbox + role=option with aria-activedescendant; arrows
// navigate, Enter/click select, hover selects, Esc/outside close. Focus goes
// to the input on open.

import { useEffect, useMemo, useRef, useState } from "react";

import { useT } from "../../../shared/i18n/useT";
import { Icon } from "../../../shared/ui/Icon";
import { Kbd } from "../../../shared/ui/Kbd";
import "./CommandPalette.css";

/** One palette entry. */
export interface PaletteCommand {
  id: string;
  icon: string;
  label: string;
  hint?: string;
  run: () => void;
}

export function PaletteDialog({
  commands,
  placeholder,
  onClose,
  onNoMatch,
}: {
  commands: PaletteCommand[];
  /** The search field's placeholder (what can be found here). */
  placeholder: string;
  onClose: () => void;
  /**
   * What to offer when nothing matches the typed text (the SQL palette turns
   * it into a question for the assistant), so Enter still does something.
   */
  onNoMatch?: (asked: string) => PaletteCommand | null;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const asked = query.trim();
  const trimmed = asked.toLowerCase();
  const filtered = useMemo(() => {
    const hits = commands.filter(
      (c) =>
        trimmed === "" ||
        c.label.toLowerCase().includes(trimmed) ||
        (c.hint ?? "").toLowerCase().includes(trimmed),
    );
    if (hits.length === 0 && asked !== "" && onNoMatch) {
      const fallback = onNoMatch(asked);
      return fallback ? [fallback] : [];
    }
    return hits;
  }, [commands, trimmed, asked, onNoMatch]);
  const sel = Math.min(idx, Math.max(0, filtered.length - 1));

  useEffect(() => {
    const id = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, []);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>("[data-idx='" + sel + "']")
      ?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const run = (c: PaletteCommand) => {
    onClose();
    c.run();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setIdx((i) => Math.min(i + 1, filtered.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setIdx((i) => Math.max(i - 1, 0));
    } else if (event.key === "Enter") {
      const cmd = filtered[sel];
      if (cmd) {
        event.preventDefault();
        run(cmd);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  };

  return (
    <div
      className="modal-scrim palette-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="palette" role="dialog" aria-label={t("menu.view.palette")} aria-modal="true">
        <div className="palette-input-row">
          <Icon name="search" size={18} style={{ color: "var(--text-faint)" }} />
          <input
            ref={inputRef}
            placeholder={placeholder}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setIdx(0);
            }}
            onKeyDown={onKeyDown}
            spellCheck={false}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-dialog-list"
            aria-activedescendant={filtered[sel] ? "palette-dialog-item-" + sel : undefined}
            aria-label={t("ws.palette.searchAria")}
          />
          <Kbd>esc</Kbd>
        </div>
        <div className="palette-list" id="palette-dialog-list" role="listbox" ref={listRef}>
          {filtered.length === 0 ? (
            <div className="palette-empty">{t("ws.palette.noMatches")}</div>
          ) : (
            filtered.map((c, i) => (
              <div
                key={c.id}
                id={"palette-dialog-item-" + i}
                data-idx={i}
                className={"palette-item" + (i === sel ? " active" : "")}
                role="option"
                aria-selected={i === sel}
                onMouseEnter={() => setIdx(i)}
                onClick={() => run(c)}
              >
                <Icon
                  name={c.icon}
                  size={16}
                  style={{ color: i === sel ? "var(--accent)" : "var(--text-faint)" }}
                />
                <span className="palette-label">{c.label}</span>
                {c.hint ? <span className="palette-hint">{c.hint}</span> : null}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
