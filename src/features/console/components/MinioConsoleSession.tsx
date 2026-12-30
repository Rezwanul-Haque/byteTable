// MinIO console session body — the docked-terminal counterpart to the other
// engines' shells. Mounted by TerminalPanel's engine branch.
//
// MinIO has no shell of its own here, so this is a small one that only reads
// (see `browse/minio/consoleCommand.ts`). Its `find` does what a listing cannot:
// look inside names, and by size and age. A result can be opened in the browser.

import { useEffect, useRef, useState } from "react";

import { appErrorMessage } from "../../../shared/api/error";
import { fmtNumber } from "../../../shared/i18n";
import { useT } from "../../../shared/i18n/useT";
import {
  minioFind,
  minioHead,
  minioList,
  minioListBuckets,
  minioPresign,
  minioStop,
  minioSummary,
  minioVersions,
  type SummaryProgress,
} from "../../browse/minio/api";
import {
  parseMinioCommand,
  type CommandProblem,
  type MinioCommand,
} from "../../browse/minio/consoleCommand";
import { when } from "../../browse/minio/context";
import { dirOf, fmtBytes, isArchived } from "../../browse/minio/objects";
import { OBJECTS_TAB_ID, useMnStore } from "../../browse/minio/workspaceTabs";
import { recordRun } from "../../query_history/record";
import type { Workspace } from "../../workspaces/types";
import type { TermSession } from "../state";
import { recordHistory, usePendingInput } from "../state";
import { focusPromptUnlessSelecting } from "../terminalBody";

interface Line {
  cls: string;
  text: string;
  /** What clicking it opens: a folder, or an object. */
  open?: { bucket: string; folder: string; key: string | null };
}

const PRESETS = ["ls", "du ", "find ", "help"];
/** Lines kept on screen. */
const KEPT = 3000;

const row = (size: string, date: string, name: string) =>
  size.padStart(9) + "  " + date.padEnd(20) + "  " + name;

export function MinioConsoleSession({
  workspace,
  session,
}: {
  workspace: Workspace;
  session: TermSession;
}) {
  const t = useT();
  const { handleId, id: wsId } = workspace;
  const storeName = workspace.store?.name ?? "MinIO";
  const [lines, setLines] = useState<Line[]>(() => [
    { cls: "term-info", text: t("minio.con.banner", { store: storeName, name: workspace.name }) },
    { cls: "term-meta", text: t("minio.con.hint") },
  ]);
  const [input, setInput] = useState("");
  const [hist, setHist] = useState<string[]>([]);
  const [hi, setHi] = useState(-1);
  const [busy, setBusy] = useState<string | null>(null);
  const [scanned, setScanned] = useState(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const running = useRef<string | null>(null);
  usePendingInput(wsId, session, (text) => {
    setInput(text);
    requestAnimationFrame(() => inputRef.current?.focus());
  });

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [lines, busy]);
  // A search still looking when the console closes has nobody to tell.
  useEffect(
    () => () => {
      if (running.current) void minioStop(running.current);
    },
    [],
  );

  const out = (more: Line[]) => setLines((ls) => [...ls, ...more].slice(-KEPT));
  const meta = (text: string): Line => ({ cls: "term-meta", text });
  const file = (bucket: string, o: { key: string; size: number; modified: number }): Line => ({
    cls: "",
    text: row(fmtBytes(o.size), when(o.modified), bucket + "/" + o.key),
    open: { bucket, folder: dirOf(o.key), key: o.key },
  });
  const count = (n: number, size: number) =>
    t("minio.count.objects", { count: n }) + " · " + fmtBytes(size);

  const say = (p: CommandProblem): string => t(`minio.con.err.${p.why}`, { what: p.what });

  const run = async (c: MinioCommand, runId: string): Promise<Line[]> => {
    switch (c.op) {
      case "help":
        return [meta(t("minio.con.help"))];
      case "clear":
        return [];
      case "buckets":
        return (await minioListBuckets(handleId)).map((b) => ({
          cls: "",
          text: row("", b.created ? when(b.created) : "", b.name + "/"),
          open: { bucket: b.name, folder: "", key: null },
        }));
      case "ls": {
        const page = await minioList(handleId, c.bucket, c.prefix);
        const found: Line[] = [
          ...page.folders.map((f) => ({
            cls: "",
            text: row("", "", c.bucket + "/" + f),
            open: { bucket: c.bucket, folder: f, key: null },
          })),
          ...page.objects.map((o) => file(c.bucket, o)),
        ];
        if (!found.length) return [meta(t("minio.con.nothing"))];
        return page.next ? [...found, meta(t("minio.con.more"))] : found;
      }
      case "du": {
        const folders: SummaryProgress["folders"] = [];
        const total = await minioSummary(handleId, c.bucket, c.prefix, runId, (p) => {
          folders.push(...p.folders);
          setScanned(p.total.count);
        });
        return [
          ...folders
            .sort((a, b) => b.size - a.size)
            .map((f) => ({
              cls: "",
              text: row(fmtBytes(f.size), fmtNumber(f.count), c.bucket + "/" + f.prefix),
              open: { bucket: c.bucket, folder: f.prefix, key: null },
            })),
          meta(count(total.count, total.size)),
        ];
      }
      case "find": {
        const { olderThan, newerThan, ...rest } = c.find;
        const now = Date.now();
        const found = await minioFind(
          handleId,
          c.bucket,
          c.prefix,
          {
            ...rest,
            ...(olderThan === undefined ? {} : { before: now - olderThan * 1000 }),
            ...(newerThan === undefined ? {} : { after: now - newerThan * 1000 }),
          },
          runId,
          setScanned,
        );
        const shown = found.objects.length;
        return [
          ...found.objects.map((o) => file(c.bucket, o)),
          meta(
            [
              count(found.count, found.size),
              t("minio.con.looked", { count: found.scanned }),
              ...(shown < found.count ? [t("minio.con.shown", { count: shown })] : []),
              ...(found.stopped ? [t("minio.con.stopped")] : []),
            ].join(" · "),
          ),
        ];
      }
      case "stat": {
        const h = await minioHead(handleId, c.bucket, c.key);
        const pairs = (label: string, m: Record<string, string>) =>
          Object.entries(m).map(([k, v]): [string, string] => [label + " " + k, v]);
        const facts: [string, string][] = [
          [t("minio.fact.size"), fmtBytes(h.size) + " (" + fmtNumber(h.size) + ")"],
          [t("minio.fact.type"), h.contentType],
          [t("minio.fact.changed"), when(h.modified)],
          ["ETag", h.etag],
          [t("minio.fact.class"), h.storageClass],
          ...pairs(t("minio.meta.title"), h.metadata),
          ...pairs(t("minio.tags.title"), h.tags),
        ];
        const wide = Math.max(...facts.map(([k]) => k.length));
        return [
          {
            cls: "",
            text: c.bucket + "/" + c.key,
            open: { bucket: c.bucket, folder: dirOf(c.key), key: c.key },
          },
          ...facts.map(([k, v]) => ({ cls: "", text: "  " + k.padEnd(wide) + "  " + v })),
        ];
      }
      case "versions": {
        if (workspace.store?.versioning === false) {
          return [meta(t("minio.vers.never", { name: storeName }))];
        }
        const all = await minioVersions(handleId, c.bucket, c.key);
        if (!all.length) return [meta(t("minio.con.nothing"))];
        return all.map((v) => ({
          cls: v.marker ? "term-meta" : "",
          text:
            row(v.marker ? "" : fmtBytes(v.size), when(v.modified), v.id) +
            (v.marker ? "  " + t("minio.ver.marker") : "") +
            (v.latest ? "  " + t("minio.ver.current") : ""),
        }));
      }
      case "share": {
        // A link to nothing would look like it works, so look first.
        const head = await minioHead(handleId, c.bucket, c.key);
        if (isArchived(workspace.store?.archived ?? [], head)) {
          return [meta(t("objstore.s3.archived") + " " + t("objstore.s3.archivedBody"))];
        }
        const url = await minioPresign(handleId, c.bucket, c.key, c.seconds);
        return [
          { cls: "", text: url },
          meta(t("minio.share.anyone", { when: when(Date.now() + c.seconds * 1000) })),
        ];
      }
    }
  };

  const submit = async (raw: string) => {
    const cmd = raw.trim();
    if (!cmd || busy) return;
    out([{ cls: "cli-prompt", text: "$ " + cmd }]);
    setHist((h) => [cmd, ...h]);
    setHi(-1);
    recordHistory(wsId, session.id, cmd);
    const record = (error?: string) =>
      recordRun(wsId, { text: cmd, source: "shell", ...(error === undefined ? {} : { error }) });
    const parsed = parseMinioCommand(cmd);
    if (!parsed.ok) {
      const text = say(parsed.problem);
      record(text);
      out([{ cls: "term-err", text }]);
      return;
    }
    if (parsed.command.op === "clear") {
      setLines([]);
      return;
    }
    const runId = crypto.randomUUID();
    running.current = runId;
    setScanned(0);
    setBusy(runId);
    try {
      out(await run(parsed.command, runId));
      record();
    } catch (e) {
      const text = appErrorMessage(e, t("minio.err.failed"));
      record(text);
      out([{ cls: "term-err", text }]);
    }
    running.current = null;
    setBusy(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const open = (o: NonNullable<Line["open"]>) =>
    useMnStore.getState().patch(wsId, {
      activeId: OBJECTS_TAB_ID,
      bucket: o.bucket,
      folder: o.folder,
      sel: o.key,
    });

  return (
    <div className="rcli term mg-shell">
      <div
        className="rcli-body term-body"
        ref={bodyRef}
        onClick={(e) => focusPromptUnlessSelecting(e.currentTarget, inputRef.current)}
      >
        {lines.map((l, i) => (
          <div key={i} className={"rcli-line mn-con " + l.cls}>
            {l.open ? (
              <button type="button" title={t("minio.con.open")} onClick={() => open(l.open!)}>
                {l.text}
              </button>
            ) : (
              l.text
            )}
          </div>
        ))}
        {busy ? (
          <div className="rcli-line term-meta mn-con" role="status">
            {t("minio.con.looking", { count: scanned })}{" "}
            <button type="button" className="stop" onClick={() => void minioStop(busy)}>
              {t("minio.stop")}
            </button>
          </div>
        ) : null}
        <div className="rcli-inputline">
          <span className="rcli-prompt term-prompt-str">$</span>
          <input
            ref={inputRef}
            className="rcli-input"
            aria-label={t("minio.con.input", { name: storeName })}
            value={input}
            spellCheck={false}
            autoFocus
            readOnly={busy !== null}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "c" && e.ctrlKey && busy) {
                e.preventDefault();
                void minioStop(busy);
              } else if (e.key === "Enter" && !busy) {
                void submit(input);
                setInput("");
              } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                const n = Math.min(
                  hist.length - 1,
                  Math.max(-1, hi + (e.key === "ArrowUp" ? 1 : -1)),
                );
                setHi(n);
                setInput(hist[n] ?? "");
              }
            }}
          />
        </div>
      </div>
      <div className="term-foot">
        <span className="term-schema">{workspace.name}</span>
        <div className="sql-snippets">
          {PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              className="snippet-chip"
              onClick={() => {
                setInput(p);
                inputRef.current?.focus();
              }}
            >
              {p.trim()}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
