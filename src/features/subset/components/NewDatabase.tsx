// "New empty database…" in step 4: make a database to copy into, on a saved
// server or as a SQLite file, without leaving the tab.

import { save } from "@tauri-apps/plugin-dialog";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { appErrorMessage } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import type { Engine } from "../../../shared/types";
import { Btn } from "../../../shared/ui/Btn";
import { ENGINE_META } from "../../../shared/ui/engineMeta";
import { Icon } from "../../../shared/ui/Icon";
import { Select } from "../../../shared/ui/Select";
import { subsetNewDatabase, subsetServers, type Destination, type Server } from "../api";

/** The choice that makes a file instead of a database on a server. */
const FILE = "file";

export function NewDatabase({
  handleId,
  schema,
  sourceEngine,
  onCreated,
  onCancel,
}: {
  handleId: string;
  schema: string;
  sourceEngine: Engine;
  onCreated: (d: Destination) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [servers, setServers] = useState<Server[] | null>(null);
  const [where, setWhere] = useState(FILE);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    subsetServers(handleId, schema)
      .then((list) => {
        if (!live) return;
        setServers(list);
        // The source's own engine when there is one: nothing to convert.
        const same = list.find((s) => s.engine === sourceEngine);
        if (same) setWhere(same.id);
      })
      .catch(() => {
        if (live) setServers([]);
      });
    return () => {
      live = false;
    };
  }, [handleId, schema, sourceEngine]);

  // Opened near the bottom of the tab, its buttons would be out of sight: bring
  // the whole form in, and again when its text grows by a line.
  const form = useRef<HTMLFormElement | null>(null);
  useEffect(() => {
    form.current?.scrollIntoView({ block: "nearest" });
  }, [where, error, servers]);

  const create = async () => {
    const typed = name.trim();
    if (!typed || busy) return;
    setError(null);
    setBusy(true);
    try {
      let path: string | null = null;
      if (where === FILE) {
        path = await save({
          defaultPath: typed + ".db",
          filters: [{ name: "SQLite", extensions: ["db", "sqlite", "sqlite3"] }],
        });
      }
      if (where !== FILE || path) {
        const serverId = where === FILE ? null : where;
        onCreated(await subsetNewDatabase({ serverId, path, name: typed }));
      }
    } catch (err) {
      setError(appErrorMessage(err, t("subset.new.failed")));
    }
    setBusy(false);
  };

  return (
    <form
      ref={form}
      className="sb-new"
      aria-label={t("subset.new.title")}
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        void create();
      }}
    >
      <b>{t("subset.new.title")}</b>
      <div className="sb-dest">
        <Select
          className="sb-root"
          value={where}
          disabled={busy || !servers}
          aria-label={t("subset.new.where")}
          options={[
            ...(servers ?? []).map((s) => ({
              value: s.id,
              label: [s.name, ENGINE_META[s.engine].label, s.env].join(" · "),
            })),
            { value: FILE, label: t("subset.new.file") },
          ]}
          onChange={setWhere}
        />
        <label className="sb-where sb-new-name">
          <input
            autoFocus
            value={name}
            disabled={busy}
            maxLength={60}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            placeholder="shop_local"
            aria-label={t("subset.new.name")}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      </div>
      {error ? (
        <div className="sb-err" role="alert">
          <Icon name="error" size={14} /> {error}
        </div>
      ) : (
        <div className="sb-hint">
          <Icon name="info" size={13} />{" "}
          {t(where === FILE ? "subset.new.fileHint" : "subset.new.hint")}
        </div>
      )}
      <div className="sb-new-act">
        <Btn small variant="text" onClick={onCancel} disabled={busy}>
          {t("common.cancel")}
        </Btn>
        <Btn small variant="filled" type="submit" icon="add" disabled={busy || !name.trim()}>
          {t(busy ? "subset.new.creating" : "subset.new.create")}
        </Btn>
      </div>
    </form>
  );
}
