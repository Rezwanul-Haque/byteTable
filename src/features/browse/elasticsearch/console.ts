// The REST console's command line: `METHOD /path {json}`. Reads what was typed,
// says which requests are held for a second Enter, and which only read. Pure.

import type { ConsoleRequest, Overview } from "./api";
import { infoOf } from "./names";

const METHODS = ["GET", "POST", "PUT", "DELETE", "HEAD"];

export type ParsedRequest =
  | { ok: true; request: ConsoleRequest }
  | { ok: false; problem: "shape" | "json"; detail?: string };

/** Read one request. A pasted `curl` works too; its headers are dropped,
 *  because the connection signs every request itself. */
export function parseConsoleRequest(raw: string): ParsedRequest {
  let s = raw.trim();
  let method: string | undefined;
  let body = "";
  if (/^curl\s/i.test(s)) {
    s = s
      .replace(/^curl\s+/i, "")
      .replace(/(?:-H|--header|-u|--user|--cacert)\s+(?:'[^']*'|"[^"]*"|\S+)/g, " ")
      .replace(/(^|\s)-(?:-silent|s|-insecure|k|-location|L|-include|i)(?=\s|$)/g, " ");
    s = s.replace(/(?:-X|--request)\s+(\w+)/, (_, m: string) => {
      method = m.toUpperCase();
      return " ";
    });
    s = s.replace(
      /(?:-d|--data(?:-raw|-binary)?)\s+(?:'([\s\S]*?)'|"([\s\S]*?)"|(\S+))/,
      (_, a?: string, b?: string, c?: string) => {
        body = a ?? b ?? c ?? "";
        return " ";
      },
    );
    s = s.trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
    method ??= body ? "POST" : "GET";
  } else {
    const m = /^([A-Za-z]+)\s+/.exec(s);
    if (!m || !METHODS.includes(m[1]!.toUpperCase())) return { ok: false, problem: "shape" };
    method = m[1]!.toUpperCase();
    s = s.slice(m[0].length);
  }
  const space = s.search(/\s/);
  const target = (space < 0 ? s : s.slice(0, space)).replace(/^https?:\/\/[^/]+/i, "");
  if (space >= 0) body = body || s.slice(space).trim();
  if (!target && !/^https?:/i.test(s)) return { ok: false, problem: "shape" };
  const path = "/" + target.replace(/^\/+/, "");
  // `_bulk` and `_msearch` take one JSON object per line, not one document.
  if (body && !/\/_(?:bulk|msearch)(?:$|[/?])/.test(path)) {
    try {
      JSON.parse(body);
    } catch (e) {
      return { ok: false, problem: "json", detail: e instanceof Error ? e.message : String(e) };
    }
  }
  return { ok: true, request: { method, path, ...(body ? { body } : {}) } };
}

const partsOf = (path: string): string[] =>
  path
    .split(/[?#]/)[0]!
    .split("/")
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });

const READS = ["_search", "_count", "_msearch", "_mget", "_field_caps", "_analyze", "_eql"];

/** Whether a request only reads. A search with a body is often sent as POST.
 *  Mirrors `request_is_read_only` in the backend, which is what enforces it. */
export function requestReads(method: string, path: string): boolean {
  if (/^(GET|HEAD)$/i.test(method)) return true;
  if (!/^POST$/i.test(method)) return false;
  const p = partsOf(path);
  if (p.length === 1) return READS.includes(p[0]!);
  if (p.length === 2) return !p[0]!.startsWith("_") && READS.includes(p[1]!);
  return (
    p.join("/") === "_cluster/allocation/explain" || (p[1] === "_validate" && p[2] === "query")
  );
}

/** What a held request would do. */
export type Danger =
  | { what: "delete"; names: string; count: number; docs: number | null }
  | { what: "deleteStream" | "deleteByQuery" | "close"; names: string };

/** Whether a request deletes or closes, so it waits for a second Enter. A name
 *  that is not in the list is held as well: the list may be old. */
export function destructive(request: ConsoleRequest, all: Overview | null): Danger | null {
  const [a, b] = partsOf(request.path);
  const method = request.method.toUpperCase();
  if (method === "DELETE" && a === "_data_stream" && b) return { what: "deleteStream", names: b };
  if (method === "DELETE" && a && !b && (!a.startsWith("_") || a === "_all")) {
    const wanted = a.split(",").map((n) => {
      const re = n === "_all" ? ".*" : n.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      return new RegExp("^" + re + "$");
    });
    const hit = (all?.indices ?? []).filter(
      (i) => wanted.some((re) => re.test(i.name)) && (!i.hidden || a.startsWith(".")),
    );
    const docs = hit.map((i) => i.docs).filter((d): d is number => d !== null);
    return {
      what: "delete",
      names: a,
      count: hit.length,
      docs: docs.length ? docs.reduce((x, y) => x + y, 0) : null,
    };
  }
  if (method === "POST" && a && b === "_delete_by_query")
    return { what: "deleteByQuery", names: a };
  if (method === "POST" && a && b === "_close") return { what: "close", names: a };
  return null;
}

/** The requests `help` lists, about names this cluster has. */
export function examples(all: Overview | null, name: string | null): string[] {
  const target = name ?? all?.indices.find((i) => !i.hidden)?.name ?? "my-index";
  const info = all && infoOf(all, target);
  return [
    "GET /_cluster/health",
    "GET /_cat/indices?v",
    "GET /_cat/shards/" + target + "?v",
    "GET /" + target + "/_mapping",
    "GET /" + target + '/_search {"query":{"match_all":{}},"size":3}',
    ...(info?.kind === "stream" ? [] : ["GET /" + target + "/_settings"]),
  ];
}
