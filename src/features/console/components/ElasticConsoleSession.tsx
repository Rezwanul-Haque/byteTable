// Elasticsearch REST console session body — the docked-terminal counterpart to
// the other engines' shells. Mounted by TerminalPanel's engine branch.
//
// One request per line: `METHOD /path {json}`. A request that deletes or closes
// is not sent: the console says what it would do, and an Enter on the empty line
// sends it. Anything else typed drops it.
//
// The key or password is never typed here and never displayed: the backend signs
// every request, and the headers of a pasted curl are dropped.

import { useEffect, useRef, useState } from "react";

import { isAppErrorPayload } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import { esRequest, type ConsoleRequest, type Json } from "../../browse/elasticsearch/api";
import {
  destructive,
  examples,
  parseConsoleRequest,
  requestReads,
} from "../../browse/elasticsearch/console";
import { useEsStore } from "../../browse/elasticsearch/workspaceTabs";
import { highlightJSON } from "../../browse/shared/jsonCell";
import { noteIfOn } from "../../change_history/documentWrites";
import { connectionDetail } from "../../connections/api";
import { recordRun } from "../../query_history/record";
import type { Workspace } from "../../workspaces/types";
import type { TermSession } from "../state";
import { recordHistory, usePendingInput } from "../state";
import { focusPromptUnlessSelecting } from "../terminalBody";

type Line = { cls: string; text: string } | { json: Json };

export function ElasticConsoleSession({
  workspace,
  session,
}: {
  workspace: Workspace;
  session: TermSession;
}) {
  const t = useT();
  const { handleId, id: wsId } = workspace;
  const all = useEsStore((s) => s.byWorkspace[wsId]?.overview ?? null);
  const name = useEsStore((s) => {
    const ws = s.byWorkspace[wsId];
    return ws?.tabs.find((x) => x.id === ws.activeId)?.target ?? null;
  });
  const patch = useEsStore((s) => s.patch);

  const [lines, setLines] = useState<Line[]>(() => [
    {
      cls: "term-info",
      text: t("elastic.con.banner", { base: connectionDetail(workspace.saved.params) }),
    },
    { cls: "term-meta", text: t("elastic.con.note") },
  ]);
  const [input, setInput] = useState("");
  const [hist, setHist] = useState<string[]>([]);
  const [hi, setHi] = useState(-1);
  const [busy, setBusy] = useState(false);
  /** A request waiting for its second Enter. */
  const [held, setHeld] = useState<ConsoleRequest | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const focus = () => requestAnimationFrame(() => inputRef.current?.focus());
  // The assistant's "Use in terminal": the request lands on the prompt line and
  // is not run until Enter. One that was held is dropped.
  usePendingInput(wsId, session, (text) => {
    setHeld(null);
    setInput(text.replace(/\s*\n\s*/g, " "));
    focus();
  });
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [lines]);
  const out = (more: Line[]) => setLines((ls) => [...ls, ...more]);

  const send = async (request: ConsoleRequest) => {
    const { method, path, body } = request;
    const said = method + " " + path + (body ? " " + body : "");
    const record = (error?: string) =>
      recordRun(wsId, { text: said, source: "shell", ...(error ? { error } : {}) });
    setBusy(true);
    try {
      const response = await esRequest(handleId, request);
      const failed = response.status >= 400;
      record(failed ? "HTTP " + response.status : undefined);
      out([
        {
          cls: failed ? "term-err" : "term-meta",
          text: "HTTP " + response.status + "  " + method + " " + path.split("?")[0],
        },
        ...(typeof response.body === "string"
          ? response.body
              .replace(/\n$/, "")
              .split("\n")
              .map((text) => ({ cls: "es-pre", text }))
          : [{ json: response.body }]),
      ]);
      if (!failed && !requestReads(method, path)) {
        // Listed in the change history; it cannot be undone from there.
        void noteIfOn(handleId, said.length > 400 ? said.slice(0, 400) + "…" : said);
        // Something changed: have the lists and the open views read again.
        patch(wsId, (s) => ({ rev: s.rev + 1 }));
      }
    } catch (e) {
      // It never reached the server, so there is no status to print.
      const message = isAppErrorPayload(e) ? e.message : t("elastic.con.notSent");
      record(message);
      out([{ cls: "term-err", text: message }]);
    }
    setBusy(false);
    focus();
  };

  const run = () => {
    const raw = input.trim();
    setInput("");
    setHi(-1);
    if (!raw) {
      if (held) {
        setHeld(null);
        void send(held);
      }
      return;
    }
    const dropped: Line[] = held ? [{ cls: "term-meta", text: t("elastic.con.dropped") }] : [];
    setHeld(null);
    setHist((h) => [raw, ...h].slice(0, 80));
    recordHistory(wsId, session.id, raw);
    const low = raw.toLowerCase();
    if (low === "clear" || low === "cls") {
      setLines([]);
      return;
    }
    out([...dropped, { cls: "cli-prompt", text: "es> " + raw }]);
    if (low === "help" || low === "?") {
      const list = examples(all, name).map((x) => "  " + x);
      out([{ cls: "term-meta es-pre", text: t("elastic.con.help") + "\n" + list.join("\n") }]);
      return;
    }
    const parsed = parseConsoleRequest(raw);
    if (!parsed.ok) {
      out([
        {
          cls: "term-err",
          text:
            parsed.problem === "json"
              ? t("elastic.docs.badJson", { why: parsed.detail ?? "" })
              : t("elastic.con.shape"),
        },
      ]);
      return;
    }
    const danger = destructive(parsed.request, all);
    if (danger) {
      const what =
        danger.what === "delete"
          ? danger.count
            ? t("elastic.con.danger.delete", { names: danger.names, count: danger.count }) +
              (danger.docs === null
                ? ""
                : " " + t("elastic.con.danger.docs", { count: danger.docs }))
            : t("elastic.con.danger.deleteUnknown", { names: danger.names })
          : t(`elastic.con.danger.${danger.what}`, { names: danger.names });
      const production = workspace.saved.env === "production";
      out([
        {
          cls: "term-err",
          text:
            t(production ? "elastic.con.heldProduction" : "elastic.con.held") +
            " " +
            what +
            " " +
            t("elastic.con.confirm"),
        },
      ]);
      setHeld(parsed.request);
      return;
    }
    void send(parsed.request);
  };

  const recall = (to: number) => {
    const at = Math.min(hist.length - 1, Math.max(-1, to));
    setHi(at);
    setInput(at < 0 ? "" : hist[at]!);
  };

  return (
    <div className="rcli term mg-shell">
      <div
        className="rcli-body term-body"
        ref={bodyRef}
        onClick={(e) => focusPromptUnlessSelecting(e.currentTarget, inputRef.current)}
      >
        {lines.map((l, i) =>
          "json" in l ? (
            <pre
              key={i}
              className="cs-console-json"
              // `highlightJSON` escapes the text before it adds its spans.
              dangerouslySetInnerHTML={{ __html: highlightJSON(JSON.stringify(l.json, null, 2)) }}
            />
          ) : (
            <div key={i} className={"rcli-line " + l.cls}>
              {l.text}
            </div>
          ),
        )}
        <div className="rcli-inputline">
          <span className="rcli-prompt term-prompt-str">{held ? "send?" : "es>"}</span>
          <input
            ref={inputRef}
            className="rcli-input"
            aria-label={t("elastic.con.input")}
            placeholder={held ? t("elastic.con.heldPlaceholder") : "GET /_cat/indices?v"}
            value={input}
            spellCheck={false}
            autoFocus
            disabled={busy}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                run();
              } else if (e.key === "ArrowUp" && hist.length) {
                e.preventDefault();
                recall(hi + 1);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                recall(hi - 1);
              }
            }}
          />
        </div>
      </div>
      <div className="term-foot">
        <span className="term-schema">
          {workspace.name}
          {name ? " · " + name : ""}
        </span>
        <div className="sql-snippets">
          {examples(all, name)
            .slice(1, 5)
            .map((p) => (
              <button
                key={p}
                type="button"
                className="snippet-chip"
                onClick={() => {
                  setInput(p);
                  inputRef.current?.focus();
                }}
              >
                {p.length > 44 ? p.slice(0, 42) + "…" : p}
              </button>
            ))}
        </div>
      </div>
    </div>
  );
}
