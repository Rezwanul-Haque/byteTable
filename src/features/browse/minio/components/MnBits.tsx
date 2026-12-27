// Small pieces the MinIO screens share.

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { Modal, ModalTitle } from "../../../../shared/ui/Modal";
import { isPublic, type BucketFlags, type GroupTotal } from "../api";
import { KIND_ICON, kindOf } from "../objects";

export function MnModal({
  title,
  onClose,
  width,
  initialFocusRef,
  children,
}: {
  title: string;
  onClose: () => void;
  width?: number;
  initialFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <Modal
      onClose={onClose}
      label={title}
      width={width ?? 480}
      className="ckv-modal mn-modal"
      initialFocusRef={initialFocusRef}
    >
      <ModalTitle>
        <span>{title}</span>
        <IconBtn icon="close" title={t("common.close")} onClick={onClose} />
      </ModalTitle>
      {children}
    </Modal>
  );
}

export function MnKindIcon({ name, size = 15 }: { name: string; size?: number }) {
  return <Icon name={KIND_ICON[kindOf(name)]} size={size} />;
}

/** A public bucket is an amber globe wherever a bucket is drawn. */
export function MnBucketIcon({
  access,
  size = 15,
}: {
  access: BucketFlags["access"];
  size?: number;
}) {
  const open = isPublic(access);
  return (
    <Icon
      name={open ? "public" : access === "custom" ? "policy" : "inventory_2"}
      size={size}
      style={{
        color: access === "public-write" ? "var(--danger)" : open ? "var(--warn)" : "var(--accent)",
      }}
    />
  );
}

export function MnNote({
  tone,
  icon,
  title,
  children,
}: {
  tone: "warn" | "bad";
  icon: string;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className={"ckv-note" + (tone === "bad" ? " bad" : "")}>
      <Icon name={icon} size={15} />
      <span>
        <b>{title}</b> {children}
      </span>
    </div>
  );
}

export function MnMsg({
  bad,
  icon,
  children,
}: {
  bad?: boolean;
  icon?: string;
  children: ReactNode;
}) {
  return (
    <div className={"ckv-msg" + (bad ? " bad" : "")} role={bad ? "alert" : undefined}>
      <Icon name={icon ?? (bad ? "error" : "info")} size={13} />
      <span>{children}</span>
    </div>
  );
}

export function MnSwitch({
  on,
  onChange,
  label,
  disabled,
}: {
  on: boolean;
  onChange: (on: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={"set-switch" + (on ? " on" : "")}
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
    >
      <span className="set-switch-knob" />
    </button>
  );
}

/** Two or more choices of which one is current. */
export function MnSeg<V extends string | number>({
  label,
  value,
  options,
  onPick,
  className,
}: {
  label: string;
  value: V | null;
  options: { value: V; label: string; icon?: string; title?: string; disabled?: boolean }[];
  onPick: (value: V) => void;
  className?: string;
}) {
  return (
    <div className={"set-seg" + (className ? " " + className : "")} role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={"set-seg-btn" + (value === o.value ? " active" : "")}
          aria-pressed={value === o.value}
          // An icon stands alone; its name is here and its hint in the tooltip.
          aria-label={o.icon ? o.label : undefined}
          title={o.title}
          disabled={o.disabled}
          onClick={() => value !== o.value && onPick(o.value)}
        >
          {o.icon ? <Icon name={o.icon} size={15} /> : o.label}
        </button>
      ))}
    </div>
  );
}

/** Name/value pairs with a row to add one: metadata. */
export function MnPairs({
  pairs,
  disabled,
  namePlaceholder,
  nameLabel,
  valueLabel,
  addLabel,
  onChange,
  chips,
  max,
}: {
  pairs: Record<string, string>;
  /** Why nothing can be changed, or null. */
  disabled: string | null;
  namePlaceholder: string;
  nameLabel: string;
  valueLabel: string;
  addLabel: string;
  /** Resolves true when it was saved. */
  onChange: (next: Record<string, string>) => Promise<boolean>;
  /** Drawn as tags and not as rows. */
  chips?: boolean;
  max?: number;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const keys = Object.keys(pairs).sort();
  const save = async (next: Record<string, string>) => {
    setBusy(true);
    const ok = await onChange(next);
    setBusy(false);
    return ok;
  };
  const add = async () => {
    // HTTP header names have no case, and S3 stores them lowercase.
    const k = chips ? name.trim() : name.trim().toLowerCase();
    if (!k || busy) return;
    if (await save({ ...pairs, [k]: value.trim() })) {
      setName("");
      setValue("");
    }
  };
  const drop = (k: string) => {
    const next = { ...pairs };
    delete next[k];
    void save(next);
  };
  const removeButton = (k: string, size: number) =>
    disabled === null ? (
      <button
        type="button"
        disabled={busy}
        onClick={() => drop(k)}
        aria-label={t("minio.pairs.remove", { name: k })}
        title={t("minio.pairs.remove", { name: k })}
      >
        <Icon name="close" size={size} />
      </button>
    ) : null;
  return (
    <>
      {chips ? (
        keys.length ? (
          <div className="mn-tags">
            {keys.map((k) => (
              <span key={k}>
                <b>{k}</b>
                {pairs[k]}
                {removeButton(k, 12)}
              </span>
            ))}
          </div>
        ) : null
      ) : (
        keys.map((k) => (
          <div key={k} className="mn-kv">
            <code title={k}>{k}</code>
            <span>{pairs[k]}</span>
            {removeButton(k, 13)}
          </div>
        ))
      )}
      {disabled === null && (max === undefined || keys.length < max) ? (
        <div className="mn-kv add">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={namePlaceholder}
            aria-label={nameLabel}
            spellCheck={false}
          />
          <input
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={t("minio.pairs.value")}
            aria-label={valueLabel}
            spellCheck={false}
            onKeyDown={(e) => {
              if (e.key === "Enter") void add();
            }}
          />
          <button
            type="button"
            onClick={() => void add()}
            disabled={!name.trim() || busy}
            aria-label={addLabel}
            title={addLabel}
          >
            <Icon name="add" size={14} />
          </button>
        </div>
      ) : null}
    </>
  );
}

/** The split of a folder by kind of file: one thin stacked bar. */
export function MnGroupBar({ groups, total }: { groups: GroupTotal[]; total: number }) {
  if (!total) return null;
  return (
    <span className="mn-gbar" aria-hidden="true">
      {groups.map((g) => (
        <i
          key={g.group}
          className={"g-" + g.group}
          style={{ width: (g.size / total) * 100 + "%" } as CSSProperties}
        />
      ))}
    </span>
  );
}

export interface MenuItem {
  icon: string;
  label: string;
  run: () => void;
  danger?: boolean;
  /** Why it cannot be used now. */
  disabled?: string | null;
}

/** The ⋮ menu, anchored under its button. */
export function MnMenu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    wrap.current?.querySelector<HTMLElement>("[role='menuitem']:not(:disabled)")?.focus();
    const away = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);
  const onKeys = (e: KeyboardEvent) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const all = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>("[role='menuitem']:not(:disabled)"),
    );
    const at = all.indexOf(document.activeElement as HTMLElement);
    all[(at + step + all.length) % all.length]?.focus();
  };
  return (
    <span className="ckv-menu-wrap" ref={wrap}>
      <IconBtn
        icon="more_vert"
        size={17}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        active={open}
        onClick={() => setOpen(!open)}
      />
      {open ? (
        <div className="ctx-menu ckv-menu" role="menu" aria-label={label} onKeyDown={onKeys}>
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              className={"ctx-item" + (it.danger ? " danger" : "")}
              disabled={!!it.disabled}
              title={it.disabled ?? undefined}
              onClick={() => {
                setOpen(false);
                it.run();
              }}
            >
              <Icon name={it.icon} size={15} /> {it.label}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}
