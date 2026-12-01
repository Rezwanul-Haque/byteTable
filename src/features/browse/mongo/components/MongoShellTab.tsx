// MongoDB mongosh terminal (M18 §18.6): the raw shell surface using the shared
// .rcli terminal chrome. Banner, db> prompt, ↑/↓ history, preset chips, and a
// guarded command set (find / findOne / aggregate / countDocuments / getIndexes,
// show dbs / show collections / use <db>) routed through the backend engine.
// Result cursors render via MongoTermTable.
//
// Scrollback/history/current-db are persisted in `useMongoShellStore`, keyed by
// the docked-panel session id, so they survive hiding the panel + switching
// workspaces — like the SQL/Redis terminals. Only the input box and the history
// cursor are transient local state.

import { useEffect, useRef, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { useT } from "../../../../shared/i18n/useT";
import { recordRun } from "../../../query_history/record";
import {
  mongoAggregate,
  mongoCount,
  mongoFind,
  mongoListCollections,
  mongoListDatabases,
  mongoListIndexes,
  type MongoDoc,
} from "../api";
import { useMongoActiveDbStore, useMongoShellStore, type ShellLine } from "../shellState";
import { fieldUnion, isDate, isOid, mongoStringify, mType, shortDate } from "../helpers";
import { recordHistory } from "../../../console/state";
import { planShellCommand } from "../shellPlan";
import { MaskedText } from "../../../masking/components/MaskedText";
import { maskedOf } from "../../../masking/mask";
import { maskDoc, maskOn, useMask } from "../../../masking/state";

const BANNER = (server: string, version: string): ShellLine[] => [
  { kind: "text", cls: "term-info", text: "Current Mongosh Log ID: 66a1f2…" },
  { kind: "text", cls: "term-info", text: "Connecting to: " + server },
  {
    kind: "text",
    cls: "term-info",
    text: "Using MongoDB: " + version.replace("MongoDB ", "") + "   Using Mongosh: 2.2.6",
  },
  { kind: "text", cls: "term-meta", text: "Type 'help' for a list of commands." },
];

const PRESETS = [
  'db.orders.find({ status: "paid" })',
  'db.orders.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }])',
  "db.users.countDocuments()",
  "show collections",
];

function MongoTermTable({ rows, cols }: { rows: MongoDoc[]; cols: string[] }) {
  useMask();
  const cell = (v: unknown) => {
    if (v === undefined || v === null) return <span className="cell-null">—</span>;
    const masked = maskedOf(v);
    if (masked !== null) return <MaskedText text={masked} />;
    const t = mType(v);
    if (t === "objectId" && isOid(v)) return <span className="mg-oid">{v.$oid.slice(-8)}</span>;
    if (t === "date" && isDate(v)) return shortDate(v.$date).slice(0, 16);
    if (t === "array") return "[" + (v as unknown[]).length + "]";
    if (t === "object") return "{…}";
    return String(v);
  };
  return (
    <div className="term-grid-wrap">
      <table className="term-grid">
        <thead className="term-thead">
          <tr>
            {cols.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {cols.map((c) => (
                <td key={c}>{cell((maskDoc(r, null, { tagged: true }).value as MongoDoc)[c])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MongoShellTab({
  sessionId,
  workspaceId,
  handleId,
  db,
  serverVersion,
  serverHost,
  connName,
  onUseDb,
  injected,
}: {
  sessionId: string;
  workspaceId: string;
  handleId: string;
  db: string;
  serverVersion: string;
  serverHost: string;
  connName: string;
  onUseDb: (db: string) => void;
  /** Text handed to the prompt line from outside (the assistant) — set, focused,
   *  never run. A new `nonce` applies it again. */
  injected?: { text: string; nonce: number } | null;
}) {
  const ensure = useMongoShellStore((s) => s.ensure);
  const patch = useMongoShellStore((s) => s.patch);
  const session = useMongoShellStore((s) => s.sessions[sessionId]);
  // The sidebar's currently-selected database. The prompt follows it: switching
  // the sidebar db re-points a persisted session's prompt (a terminal-local
  // `use <db>` only changes `curDb`, not this, so it isn't clobbered).
  const selectedDb = useMongoActiveDbStore((s) => s.byWorkspace[workspaceId]);
  const t = useT();
  useMask(); // the transcript's results are masked at render

  const [input, setInput] = useState("");
  const [hi, setHi] = useState(-1);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!injected) return;
    setInput(injected.text);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [injected]);

  // Seed the transcript once (restored from the store on reopen).
  useEffect(() => {
    ensure(sessionId, {
      lines: BANNER(serverHost, serverVersion),
      history: [],
      curDb: selectedDb ?? db,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Follow the sidebar: when the selected db changes, re-point the prompt.
  useEffect(() => {
    if (selectedDb && useMongoShellStore.getState().sessions[sessionId]?.curDb !== selectedDb) {
      patch(sessionId, { curDb: selectedDb });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDb, sessionId]);

  const lines = session?.lines ?? BANNER(serverHost, serverVersion);
  const hist = session?.history ?? [];
  const curDb = session?.curDb ?? selectedDb ?? db;

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [lines]);

  /** Current persisted session (read at call time to avoid stale closures). */
  const peek = () => useMongoShellStore.getState().sessions[sessionId];
  const out = (arr: ShellLine[]) => {
    const cur = peek()?.lines ?? lines;
    patch(sessionId, { lines: [...cur, ...arr] });
  };
  const setCurDb = (next: string) => patch(sessionId, { curDb: next });

  const docsTable = (docs: MongoDoc[]): ShellLine => ({
    kind: "table",
    rows: docs.slice(0, 20),
    cols: fieldUnion(docs).slice(0, 6),
  });

  async function runCmd(raw: string) {
    const cmd = raw.trim();
    if (!cmd) return;
    out([{ kind: "text", cls: "cli-prompt", text: curDb + "> " + cmd }]);
    patch(sessionId, { history: [cmd, ...(peek()?.history ?? [])] });
    // Mirrored to the docked panel's session, which the assistant reads to
    // explain the last command.
    recordHistory(workspaceId, sessionId, cmd);
    setHi(-1);
    // The run, for the workspace history (recorded in `finally`, once the
    // outcome is known). Shell housekeeping — help, clearing — is not a run.
    // `ranIn` is the db the command ran against: `use` changes `curDb`, so it
    // is captured first.
    const ranIn = curDb;
    let record = true;
    let failed: string | undefined;
    let rowCount: number | undefined;
    const fail = (text: string) => {
      failed = text;
      out([{ kind: "text", cls: "term-err", text }]);
    };
    try {
      const plan = planShellCommand(cmd);
      switch (plan.kind) {
        case "help":
          record = false;
          out([
            {
              kind: "text",
              cls: "term-meta",
              text: "db.<coll>.find({…})  ·  db.<coll>.aggregate([…])  ·  db.<coll>.countDocuments()  ·  db.<coll>.getIndexes()  ·  use <db>  ·  show dbs  ·  show collections  ·  cls",
            },
          ]);
          return;
        case "clear":
          record = false;
          patch(sessionId, { lines: [] });
          return;
        case "showDbs": {
          const names = await mongoListDatabases(handleId);
          out([{ kind: "table", rows: names.map((n) => ({ name: n })), cols: ["name"] }]);
          return;
        }
        case "use": {
          const names = await mongoListDatabases(handleId);
          if (names.includes(plan.db)) {
            setCurDb(plan.db);
            onUseDb(plan.db);
            out([{ kind: "text", cls: "term-meta", text: "switched to db " + plan.db }]);
          } else {
            fail("database " + plan.db + " not found");
          }
          return;
        }
        case "showCollections": {
          const colls = await mongoListCollections(handleId, curDb);
          out([{ kind: "text", cls: "term-row", text: colls.map((c) => c.name).join("\n") }]);
          return;
        }
        case "findCount":
        case "count": {
          const n = await mongoCount(handleId, curDb, plan.coll, plan.filter);
          out([{ kind: "text", cls: "term-row", text: String(n) }]);
          return;
        }
        case "find": {
          const shown = plan.req.limit ?? 20;
          const r = await mongoFind(handleId, curDb, plan.coll, plan.req);
          rowCount = r.returned;
          out([
            docsTable(r.docs),
            {
              kind: "text",
              cls: "term-meta",
              text:
                t("mongo.shell.matched", { count: r.matched }) +
                (r.matched > r.returned
                  ? t("mongo.shell.showing", { count: r.returned || shown })
                  : ""),
            },
          ]);
          return;
        }
        case "findOne": {
          const r = await mongoFind(handleId, curDb, plan.coll, {
            filter: plan.filter,
            projection: plan.projection,
            limit: 1,
          });
          out([
            {
              kind: "json",
              text: r.docs.length ? mongoStringify(r.docs[0]) : "null",
              value: r.docs[0] ?? null,
            },
          ]);
          return;
        }
        case "aggregate": {
          const r = await mongoAggregate(handleId, curDb, plan.coll, plan.pipeline);
          rowCount = r.returned;
          out([
            docsTable(r.docs),
            {
              kind: "text",
              cls: "term-meta",
              text: t("mongo.shell.matched", { count: r.returned }),
            },
          ]);
          return;
        }
        case "getIndexes": {
          const idx = await mongoListIndexes(handleId, curDb, plan.coll);
          out([{ kind: "json", text: mongoStringify(idx) }]);
          return;
        }
        case "error":
          fail(plan.message);
          return;
      }
    } catch (e) {
      // A local parse error says what's wrong; a backend one comes as an AppError.
      fail(e instanceof Error ? e.message : appErrorMessage(e, t("mongo.shell.cmdFail")));
    } finally {
      if (record) {
        recordRun(workspaceId, {
          text: cmd,
          source: "shell",
          target: ranIn,
          payload: { db: ranIn },
          ...(failed !== undefined ? { error: failed } : {}),
          ...(rowCount !== undefined ? { rowCount } : {}),
        });
      }
    }
  }

  return (
    <div className="rcli term mg-shell">
      <div className="rcli-body term-body" ref={bodyRef} onClick={() => inputRef.current?.focus()}>
        {lines.map((l, i) =>
          l.kind === "table" ? (
            <MongoTermTable key={i} rows={l.rows} cols={l.cols} />
          ) : l.kind === "json" ? (
            <pre key={i} className="term-json">
              {/* Masked at render, so switching masking re-draws old output. */}
              {l.value !== undefined && maskOn()
                ? mongoStringify(maskDoc(l.value).value as MongoDoc)
                : l.text}
            </pre>
          ) : (
            <div key={i} className={"rcli-line " + l.cls}>
              {l.text}
            </div>
          ),
        )}
        <div className="rcli-inputline">
          <span className="rcli-prompt term-prompt-str">{curDb}&gt;</span>
          <input
            ref={inputRef}
            className="rcli-input"
            value={input}
            spellCheck={false}
            autoFocus
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                void runCmd(input);
                setInput("");
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                const n = Math.min(hist.length - 1, hi + 1);
                if (n >= 0) {
                  setHi(n);
                  setInput(hist[n] ?? "");
                }
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                const n = hi - 1;
                if (n < 0) {
                  setHi(-1);
                  setInput("");
                } else {
                  setHi(n);
                  setInput(hist[n] ?? "");
                }
              }
            }}
          />
        </div>
      </div>
      <div className="term-foot">
        <span className="term-schema">
          {connName} · {curDb}
        </span>
        <div className="sql-snippets">
          {PRESETS.map((p) => (
            <button
              key={p}
              className="snippet-chip"
              onClick={() => {
                setInput(p);
                inputRef.current?.focus();
              }}
            >
              {p.length > 30 ? p.slice(0, 28) + "…" : p}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
