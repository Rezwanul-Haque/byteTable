// Small pieces the key-value components share: a value as it reads in a list,
// and the dialog frame.

import type { ReactNode, RefObject } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { Modal, ModalTitle } from "../../../../shared/ui/Modal";
import type { KvEntry } from "../api";
import { fmtBytes, isSecret, jsonSize, matchSnippet, oneLine, valueKind } from "../kv";

/** A value as it reads in a list: typed, short, and never a secret in the
 *  clear. `entry` is absent while the value is still being read. */
export function CkvValue({
  keyName,
  entry,
  find,
}: {
  keyName: string;
  entry: KvEntry | undefined;
  /** The search text. Where the value contains it, that part is shown. */
  find?: string;
}) {
  const t = useT();
  if (isSecret(keyName)) {
    return (
      <span className="ckv-val secret" title={t("consul.kv.val.hiddenTitle")}>
        <Icon name="visibility_off" size={12} /> {t("consul.kv.val.hidden")}
      </span>
    );
  }
  if (!entry) return <span className="ckv-val pending">…</span>;
  if (entry.binary) {
    return (
      <span className="ckv-val binary">
        {t("consul.kv.val.binary", { size: fmtBytes(entry.size) })}
      </span>
    );
  }
  const v = entry.value;
  if (v === "") return <span className="ckv-val empty">{t("consul.kv.val.empty")}</span>;
  // A search result shows where the text was found, not how the value starts.
  const hit = find ? matchSnippet(v, find) : null;
  if (hit) {
    return (
      <span className="ckv-val found">
        <code>
          {hit.before}
          <mark>{hit.match}</mark>
          {hit.after}
        </code>
        <em>
          {t("consul.kv.val.foundLine", { line: hit.line })}
          {hit.count > 1 ? " · " + t("consul.kv.val.foundCount", { count: hit.count }) : ""}
        </em>
      </span>
    );
  }
  const kind = valueKind(v);
  if (kind === "bool") {
    const on = /^true$/i.test(v.trim());
    return (
      <span className={"ckv-val bool " + (on ? "on" : "off")}>
        <i />
        {v.trim().toLowerCase()}
      </span>
    );
  }
  if (kind === "json") {
    const size = jsonSize(v);
    return (
      <span className="ckv-val json">
        <code>{oneLine(v.replace(/\s+/g, " "), 44)}</code>
        {size ? (
          <em>
            {t(size.array ? "consul.kv.val.items" : "consul.kv.val.fields", { count: size.count })}
          </em>
        ) : null}
      </span>
    );
  }
  const lines = v.split("\n").length;
  return (
    <span className={"ckv-val " + kind}>
      <code>{oneLine(v, 64)}</code>
      {lines > 1 ? <em>{t("consul.kv.val.lines", { count: lines })}</em> : null}
    </span>
  );
}

/** The frame every key-value dialog uses: a titled modal with a close button.
 *  Esc, the focus trap and focus restore come from the shared Modal. */
export function CkvModal({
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
      width={width ?? 460}
      className="ckv-modal"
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
