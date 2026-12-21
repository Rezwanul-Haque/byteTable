// Consul HTTP API console session body — the docked-terminal counterpart to
// the other engines' shells. Mounted by TerminalPanel's engine branch.
//
// Consul has no REPL: its "shell" is the HTTP API itself. So this session is a
// request runner with a forgiving parser (see `browse/consul/httpConsole.ts`):
// bare paths, full URLs, pasted `curl`, a trailing value. It prints the
// `HTTP <status>` line (danger on 400 and up) above the body.
//
// The ACL token is never typed here and never displayed: the backend attaches
// the connection's token to every request, and any `-H` in a pasted curl is
// dropped. A request that changes data is listed in the change history, like a
// write typed in any other engine's shell; it cannot be undone from there.

import { useEffect, useRef, useState } from "react";

import { isAppErrorPayload } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import { consulRawHttp } from "../../browse/consul/api";
import { KNOWN_ROUTES, parseConsoleCommand, touchesKv } from "../../browse/consul/httpConsole";
import { useCsTabsStore } from "../../browse/consul/workspaceTabs";
import { highlightJSON } from "../../browse/shared/jsonCell";
import { noteIfOn } from "../../change_history/documentWrites";
import { recordRun } from "../../query_history/record";
import type { Workspace } from "../../workspaces/types";
import type { TermSession } from "../state";
import { recordHistory, usePendingInput } from "../state";
import { focusPromptUnlessSelecting } from "../terminalBody";

interface TextLine {
  kind: "text";
  cls: string;
  text: string;
}
interface JsonLine {
  kind: "json";
  value: unknown;
}
type Line = TextLine | JsonLine;

const PRESETS = [
  "GET /v1/catalog/services",
  "GET /v1/health/state/critical",
  "GET /v1/kv/?keys&separator=/",
  "GET /v1/status/leader",
];

export function ConsulHttpSession({
  workspace,
  session,
}: {
  workspace: Workspace;
  session: TermSession;
}) {
  const t = useT();
  const handleId = workspace.handleId;
  const dc = useCsTabsStore((s) => s.byWorkspace[workspace.id]?.dc ?? "");
  const params = workspace.saved.params;
  const base =
    params.engine === "consul"
      ? params.protocol + "://" + params.host + ":" + params.port
      : workspace.name;

  const [lines, setLines] = useState<Line[]>(() => [
    { kind: "text", cls: "term-info", text: t("consul.console.banner", { base }) },
    { kind: "text", cls: "term-meta", text: t("consul.console.tokenNote") },
  ]);
  const [input, setInput] = useState("");
  const [hist, setHist] = useState<string[]>([]);
  const [hi, setHi] = useState(-1);
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  usePendingInput(workspace.id, session, (text) => {
    setInput(text);
    requestAnimationFrame(() => inputRef.current?.focus());
  });

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [lines]);

  const out = (arr: Line[]) => setLines((ls) => [...ls, ...arr]);

  const runCmd = async (raw: string) => {
    const cmd = raw.trim();
    if (!cmd) return;
    out([{ kind: "text", cls: "cli-prompt", text: "$ " + cmd }]);
    setHist((h) => [cmd, ...h]);
    recordHistory(workspace.id, session.id, cmd);
    setHi(-1);

    const low = cmd.toLowerCase();
    if (low === "help" || low === "?") {
      out([
        {
          kind: "text",
          cls: "term-meta",
          text: t("consul.console.help", { routes: KNOWN_ROUTES.map((r) => "  " + r).join("\n") }),
        },
      ]);
      return;
    }
    if (low === "clear" || low === "cls") {
      setLines([]);
      return;
    }

    const record = (error?: string) =>
      recordRun(workspace.id, {
        text: cmd,
        source: "shell",
        ...(error !== undefined ? { error } : {}),
      });

    const parsed = parseConsoleCommand(cmd);
    if (!parsed.ok) {
      const message = t("consul.console.badPath", { raw: cmd });
      record(message);
      out([{ kind: "text", cls: "term-err", text: message }]);
      return;
    }

    setBusy(true);
    try {
      const response = await consulRawHttp(handleId, parsed.request);
      record(response.status >= 400 ? "HTTP " + response.status : undefined);
      out([
        {
          kind: "text",
          cls: response.status >= 400 ? "term-err" : "term-meta",
          text:
            "HTTP " + response.status + "  " + parsed.request.method + " " + parsed.request.path,
        },
        { kind: "json", value: response.body },
      ]);
      // A write that went through is listed in the change history. It is not
      // undoable from there: the console sends whatever was typed.
      if (response.status < 400 && !/^(GET|HEAD)$/.test(parsed.request.method)) {
        const body = (parsed.request.body ?? "").trim();
        const shown = body.length > 400 ? body.slice(0, 400) + "…" : body;
        void noteIfOn(
          handleId,
          (parsed.request.method + " " + parsed.request.path + (shown ? " " + shown : "")).trim(),
        );
      }
      // Keys changed: have the tree and the key-value tab read them again.
      if (response.status < 400 && touchesKv(parsed.request)) {
        const cur = useCsTabsStore.getState().byWorkspace[workspace.id];
        if (cur) useCsTabsStore.getState().patch(workspace.id, { kvNonce: cur.kvNonce + 1 });
      }
    } catch (e) {
      // A transport failure never reached the server, so there is no status to
      // print — say that rather than inventing one.
      const message = isAppErrorPayload(e) ? e.message : t("consul.console.notSent");
      record(message);
      out([{ kind: "text", cls: "term-err", text: message }]);
    } finally {
      setBusy(false);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  return (
    <div className="rcli term mg-shell">
      <div
        className="rcli-body term-body"
        ref={bodyRef}
        onClick={(e) => focusPromptUnlessSelecting(e.currentTarget, inputRef.current)}
      >
        {lines.map((l, i) =>
          l.kind === "json" ? (
            <pre
              key={i}
              className="cs-console-json"
              // `highlightJSON` escapes the text before it adds its spans.
              dangerouslySetInnerHTML={{
                __html: highlightJSON(
                  typeof l.value === "string" ? l.value : JSON.stringify(l.value, null, 2),
                ),
              }}
            />
          ) : (
            <div key={i} className={"rcli-line " + l.cls}>
              {l.text}
            </div>
          ),
        )}
        <div className="rcli-inputline">
          <span className="rcli-prompt term-prompt-str">$</span>
          <input
            ref={inputRef}
            className="rcli-input"
            aria-label={t("consul.console.inputLabel")}
            value={input}
            spellCheck={false}
            autoFocus
            disabled={busy}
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
          {workspace.name}
          {dc ? " · " + dc : ""}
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
              {p}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
