// Cassandra row editor modal (M19 §19.3, ported from cassandra.jsx CassRowModal):
// full-row / complex-type editing. Primary-key columns are locked on edit
// (changing a key = delete + re-insert); set/list/map edit as comma / k:v text.
// Save runs a full INSERT (new) or full-primary-key UPDATE (edit); Delete runs a
// full-primary-key DELETE. Writes to a production connection require confirmation.

import { useEffect, useState } from "react";

import { isAppErrorPayload } from "../../../../shared/api/error";
import { useT } from "../../../../shared/i18n/useT";
import { MaskedText } from "../../../masking/components/MaskedText";
import { maskDoc, useMask, useMaskStore } from "../../../masking/state";
import { Btn } from "../../../../shared/ui/Btn";
import { Select } from "../../../../shared/ui/Select";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { useReadOnly } from "../../../../shared/ui/readOnlyContext";
import { useToast } from "../../../../shared/ui/toastContext";
import {
  cassDeleteRow,
  cassInsertRow,
  cassUpdateRow,
  keyColumns,
  keyMap,
  type TableDescriptor,
} from "../api";
import { baseType, cqlIsNumeric } from "../cqlTypes";
import {
  cassDeleteIfOn,
  cassInsertIfOn,
  cassUpdateIfOn,
} from "../../../change_history/documentWrites";
import { HistoryRowLink } from "../../../change_history/components/HistoryRowLink";
import { recordsChanges, workspaceForHandle } from "../../../change_history/recording";
import type { CellValue } from "../../../../shared/api/engine";

type Row = Record<string, unknown>;

interface CassRowModalProps {
  table: TableDescriptor;
  ks: string;
  handleId: string;
  row: Row;
  isNew?: boolean;
  isProduction?: boolean;
  onClose: () => void;
  onSaved: () => void;
}

function seedValue(type: string): unknown {
  const bt = baseType(type);
  if (bt === "set" || bt === "list") return [];
  if (bt === "map") return {};
  return "";
}

export function CassRowModal({
  table,
  ks,
  handleId,
  row,
  isNew,
  isProduction,
  onClose,
  onSaved,
}: CassRowModalProps) {
  const t = useT();
  useMask();
  const readOnly = useReadOnly();
  const toast = useToast();
  const keyCols = new Set(keyColumns(table));
  const [draft, setDraft] = useState<Row>(() => {
    const o: Row = {};
    table.columns.forEach((c) => {
      o[c.name] = row[c.name] !== undefined ? row[c.name] : seedValue(c.type);
    });
    return o;
  });
  const [dirty, setDirty] = useState(!!isNew);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<null | "save" | "delete">(null);

  // Escape cancels the row (⌘I's counterpart), matching the other editor
  // modals. A pending confirm takes the first press; the write itself is not
  // interruptible.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busy) return;
      e.preventDefault();
      if (confirming) setConfirming(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, confirming, onClose]);

  const historyWs = workspaceForHandle(handleId);
  const historyConn = historyWs && recordsChanges(historyWs) ? historyWs.saved.id : null;

  const setField = (name: string, val: unknown) => {
    setDraft((d) => ({ ...d, [name]: val }));
    setDirty(true);
  };

  const editForType = (cName: string, cType: string) => {
    // Masking: a column still holding its stored value, and hidden, shows
    // masked and read-only until the column is shown — never in an input.
    if (!isNew && draft[cName] === row[cName]) {
      const m = maskDoc(row[cName], cName);
      if (m.masked) {
        return (
          <div className="ri-masked">
            <MaskedText text={typeof m.value === "string" ? m.value : JSON.stringify(m.value)} />
            <button
              type="button"
              className="ri-masked-btn"
              onClick={() => useMaskStore.getState().reveal(cName, true)}
            >
              <Icon name="visibility" size={13} /> {t("mask.showColumn")}
            </button>
          </div>
        );
      }
    }
    const bt = baseType(cType);
    const locked = keyCols.has(cName) && !isNew;
    if (locked)
      return <input className="cass-field" value={String(draft[cName] ?? "")} readOnly disabled />;
    if (bt === "boolean")
      return (
        <Select
          className="sel-block"
          value={String(draft[cName]) === "true" ? "true" : "false"}
          options={[
            { value: "true", label: "true" },
            { value: "false", label: "false" },
          ]}
          onChange={(v) => setField(cName, v === "true")}
          aria-label={cName}
        />
      );
    if (bt === "set" || bt === "list")
      return (
        <input
          className="cass-field mg-mono"
          value={(Array.isArray(draft[cName]) ? (draft[cName] as unknown[]) : []).join(", ")}
          placeholder={t("cass.row.colsPh")}
          onChange={(e) =>
            setField(
              cName,
              e.target.value
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
            )
          }
        />
      );
    if (bt === "map")
      return (
        <input
          className="cass-field mg-mono"
          value={Object.entries((draft[cName] as Record<string, unknown>) ?? {})
            .map(([k, v]) => k + ":" + v)
            .join(", ")}
          placeholder={t("cass.row.valsPh")}
          onChange={(e) =>
            setField(
              cName,
              Object.fromEntries(
                e.target.value
                  .split(",")
                  .map((p) => p.split(":").map((x) => x.trim()))
                  .filter((p) => p[0]),
              ),
            )
          }
        />
      );
    const numeric = cqlIsNumeric(cType);
    return (
      <input
        className="cass-field mg-mono"
        type={numeric ? "number" : "text"}
        value={String(draft[cName] ?? "")}
        onChange={(e) =>
          setField(
            cName,
            numeric ? (e.target.value === "" ? "" : Number(e.target.value)) : e.target.value,
          )
        }
      />
    );
  };

  const doSave = async () => {
    if (isProduction && confirming !== "save") {
      setConfirming("save");
      return;
    }
    setBusy(true);
    try {
      if (isNew) {
        const out: Row = {};
        table.columns.forEach((c) => {
          out[c.name] = draft[c.name];
        });
        if (!(await cassInsertIfOn(handleId, ks, table.name, [out], "grid"))) {
          await cassInsertRow(handleId, ks, table.name, out);
        }
        toast(t("cass.row.insertApplied", { target: ks + "." + table.name }), "ok");
      } else {
        const set: Row = {};
        table.columns.forEach((c) => {
          if (!keyCols.has(c.name)) set[c.name] = draft[c.name];
        });
        const key = keyMap(table, row);
        if (!(await cassUpdateIfOn(handleId, ks, table.name, [{ key, set }], "grid"))) {
          await cassUpdateRow(handleId, ks, table.name, key, set);
        }
        toast(t("cass.row.updateApplied", { target: ks + "." + table.name }), "ok");
      }
      onSaved();
    } catch (e) {
      toast(isAppErrorPayload(e) ? e.message : t("cass.row.writeFailed"), "err");
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  };

  const doDelete = async () => {
    if (isProduction && confirming !== "delete") {
      setConfirming("delete");
      return;
    }
    setBusy(true);
    try {
      const key = keyMap(table, row);
      if (!(await cassDeleteIfOn(handleId, ks, table.name, [key], "grid"))) {
        await cassDeleteRow(handleId, ks, table.name, key);
      }
      toast(t("cass.row.deleteApplied", { target: ks + "." + table.name }), "ok");
      onSaved();
      onClose();
    } catch (e) {
      toast(isAppErrorPayload(e) ? e.message : t("cass.row.deleteFailed"), "err");
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  };

  return (
    <div className="modal-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal cass-row-modal">
        <div className="modal-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Icon name={isNew ? "add" : "edit"} size={16} style={{ color: "var(--accent)" }} />
            {isNew ? t("cass.row.insert") : t("cass.row.edit")} ·{" "}
            <span className="mg-mono" style={{ color: "var(--text-dim)" }}>
              {ks}.{table.name}
            </span>
            {dirty ? <span className="ddb-edit-dot" title={t("cass.row.unsaved")} /> : null}
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            {/* This row's entries in the Change history, when recording. */}
            {historyConn && !isNew ? (
              <HistoryRowLink
                connectionId={historyConn}
                table={table.name}
                pk={[...keyCols]}
                keyVal={[...keyCols].map((k) => row[k] as CellValue)}
              />
            ) : null}
            <IconBtn icon="close" onClick={onClose} title={t("cass.row.close")} />
          </span>
        </div>
        <div className="cass-row-form">
          {table.columns.map((c) => (
            <div key={c.name} className="cass-row-field">
              <label className="cass-row-label">
                <span className="cass-row-colname">{c.name}</span>
                <span className="cass-row-coltype">{c.type}</span>
                {keyCols.has(c.name) && !isNew ? (
                  <Icon
                    name="lock"
                    size={12}
                    style={{ color: "var(--text-faint)", marginLeft: "auto" }}
                  />
                ) : null}
              </label>
              {editForType(c.name, c.type)}
            </div>
          ))}
        </div>
        {isProduction && confirming ? (
          <div className="cass-warn" style={{ borderRadius: 8 }}>
            <Icon name="gpp_maybe" size={14} /> {t("cass.row.confirmWrite")}
          </div>
        ) : null}
        <div className="modal-actions ddb-item-actions">
          {!isNew && !readOnly ? (
            <button className="btn btn-danger-text" onClick={() => void doDelete()} disabled={busy}>
              <Icon name="delete" size={15} /> {t("cass.row.delete")}
            </button>
          ) : null}
          <div style={{ flex: 1 }} />
          <Btn variant="text" onClick={onClose}>
            {t("cass.row.cancel")}
          </Btn>
          {/* Read-only: the modal is a row viewer, so Cancel is the only exit. */}
          {readOnly ? null : (
            <Btn
              variant="filled"
              icon="check"
              disabled={!dirty || busy}
              onClick={() => void doSave()}
            >
              {isNew ? t("cass.row.insertBtn") : t("cass.row.save")}
            </Btn>
          )}
        </div>
      </div>
    </div>
  );
}
