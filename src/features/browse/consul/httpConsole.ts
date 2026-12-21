// The Consul HTTP API console's command parser.
//
// The console makes the API reachable without ceremony, so the parser accepts
// what a person plausibly types or pastes:
//
//   /v1/catalog/services
//   GET /v1/health/service/checkout
//   kv/byteshop/web/timeout_ms                (no /v1, no leading slash)
//   PUT /v1/kv/byteshop/web/feature/new_nav true
//   curl -H 'X-Consul-Token: abc' http://consul:8500/v1/status/leader
//   curl -X PUT -d '{"a":1}' http://127.0.0.1:8500/v1/kv/app/config
//
// Any `-H` in a pasted curl is DROPPED, including a token: the connection's
// own token is attached by the backend.

import type { HttpConsoleRequest } from "./api";

const METHODS = ["GET", "PUT", "POST", "DELETE", "PATCH", "HEAD"];

/** Routes offered as presets and listed by `help`. */
export const KNOWN_ROUTES = [
  "GET /v1/catalog/services",
  "GET /v1/catalog/nodes",
  "GET /v1/health/service/<name>",
  "GET /v1/health/state/critical",
  "GET /v1/kv/<key>",
  "GET /v1/kv/<folder>/?keys",
  "PUT /v1/kv/<key> <value>",
  "DELETE /v1/kv/<key>",
  "GET /v1/session/list",
  "GET /v1/connect/intentions",
  "GET /v1/status/leader",
  "GET /v1/agent/self",
];

export type ParseResult = { ok: true; request: HttpConsoleRequest } | { ok: false };

/** Parse one console line. Never throws. */
export function parseConsoleCommand(raw: string): ParseResult {
  let s = raw.trim();
  if (!s) return { ok: false };
  s = s.replace(/^curl\s+/i, "");

  let method: string | null = null;
  let body: string | null = null;

  // Drop headers (the backend supplies the token) and the common noise flags.
  s = s
    .replace(/(?:-H|--header)\s+(['"]).*?\1/g, " ")
    .replace(/(?:-H|--header)\s+\S+/g, " ")
    .replace(/(^|\s)--?(?:silent|s|location|L|compressed|insecure|k)(?=\s|$)/g, " ");

  const methodFlag = /(?:-X|--request)\s+([A-Za-z]+)/.exec(s);
  if (methodFlag) {
    method = methodFlag[1]!.toUpperCase();
    s = s.replace(methodFlag[0], " ");
  }

  const dataFlag = /(?:-d|--data(?:-raw|-binary)?)\s+(['"])([\s\S]*?)\1/.exec(s);
  if (dataFlag) {
    body = dataFlag[2]!;
    s = s.replace(dataFlag[0], " ");
  } else {
    const bareData = /(?:-d|--data(?:-raw|-binary)?)\s+(\S+)/.exec(s);
    if (bareData) {
      body = bareData[1]!;
      s = s.replace(bareData[0], " ");
    }
  }
  s = s.trim();

  const leading = new RegExp("^(" + METHODS.join("|") + ")\\b\\s*", "i").exec(s);
  if (leading) {
    method = method ?? leading[1]!.toUpperCase();
    s = s.slice(leading[0].length).trim();
  }

  // The first word is the target. Everything after it is the body, exactly as
  // typed: a Consul value is raw bytes, not necessarily JSON.
  const space = s.search(/\s/);
  let target = space < 0 ? s : s.slice(0, space);
  const rest = space < 0 ? "" : s.slice(space).trim();
  if (rest && body === null) body = rest;

  target = target.replace(/^['"]|['"]$/g, "").replace(/^https?:\/\/[^/]+/i, "");
  if (target && !target.startsWith("/")) target = "/" + target;
  // Every Consul route is under /v1.
  if (target && target !== "/" && !/^\/v1(\/|$)/.test(target)) target = "/v1" + target;
  if (!target || target === "/" || target === "/v1") return { ok: false };

  // A body with no explicit verb is a write.
  const verb = method ?? (body !== null ? "PUT" : "GET");
  return { ok: true, request: { method: verb, path: target, ...(body !== null ? { body } : {}) } };
}

/** Whether a request changed key-value data, so the key list should be read
 *  again. */
export function touchesKv(request: HttpConsoleRequest): boolean {
  const m = request.method.toUpperCase();
  if (m === "GET" || m === "HEAD") return false;
  return /^\/v1\/(kv|txn)(\/|\?|$)/.test(request.path);
}
