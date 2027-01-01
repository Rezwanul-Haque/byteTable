// Routes the renderer's `invoke(cmd, args)` calls to the demo's fake backends.
//
// Unknown commands reject with an `unsupported` AppErrorPayload — the same
// shape the Rust core uses — so the renderer's own error handling shows it, and
// a `demo:unavailable` event lets the desktop shell offer the download.

import type { AppErrorPayload } from "../../shared/api/error";
import { requestReads } from "../../features/browse/elasticsearch/console";
import { shell } from "../bridge";
import { assistantHandlers } from "./assistant";
import { connectionHandlers, isReadOnly } from "./connections";
import { consulHandlers } from "./consul";
import { debugHandlers } from "./debug";
import { elasticHandlers } from "./elasticsearch";
import { minioHandlers } from "./minio";
import { explainHandlers } from "./explain";
import { notebookHandlers } from "./notebooks";
import { miscHandlers } from "./misc";
import { mongoHandlers } from "./mongo";
import { processHandlers } from "./processes";
import { redisHandlers } from "./redis";
import { sqliteHandlers } from "./sqlite";
import { subsetHandlers } from "./subset";
import { DemoError, type HandlerTable, type InvokeArgs } from "./types";

export const HANDLERS: HandlerTable = {
  ...miscHandlers,
  ...connectionHandlers,
  ...sqliteHandlers,
  ...redisHandlers,
  ...mongoHandlers,
  ...consulHandlers,
  ...minioHandlers,
  ...elasticHandlers,
  ...processHandlers,
  ...debugHandlers,
  ...explainHandlers,
  ...subsetHandlers,
  ...notebookHandlers,
  // The AI assistant with a simulated model (assistant.ts).
  ...assistantHandlers,
};

/** Commands that change data; refused on a read-only session like the Rust guard. */
const MUTATING =
  /^(row_update|rows_delete|execute_script_text|kv_(set|hash_set|hash_del|list_set|zset_add|zset_remove|expire|persist|rename|delete|create)|mongo_(insert|replace|delete)|consul_kv_(put|delete|move|import|undo)|es_(save|delete|create|set_|put_)|minio_(new_folder|relocate|delete|undelete|make_current|restore|remove|set_|create|empty|add_rule|clear_uploads|upload))/;

const READ_ONLY_SQL =
  /^\s*(insert|update|delete|replace|create|drop|alter|truncate|attach|detach|vacuum|reindex|pragma\s+\w+\s*=)/i;

/** What to call an unhandled command in its notice, by command-name prefix. */
const FEATURE_NAMES: [RegExp, string][] = [
  [/^export_|_export$/, "Export"],
  [/^import_|^execute_script|^read_text_file/, "Import"],
  [/^assistant_/, "The AI assistant"],
  [/^notebook_/, "Notebooks"],
  [/^generate_/, "The data generator"],
  [/^explain_/, "Query plans"],
  [/^value_search_/, "Value search"],
  [/^schema_diff_|^schema_snapshot/, "Schema compare"],
  [/^privilege_/, "User management"],
  [/^(alter|drop|create|delete|truncate)_|^run_object_ddl/, "Changing the schema"],
  [/^debug_|^process/, "Server processes"],
  [/^wallpaper_/, "Custom wallpapers"],
];

export function unavailableMessage(cmd: string): string {
  const feature = FEATURE_NAMES.find(([re]) => re.test(cmd))?.[1] ?? "This";
  return `${feature} needs the desktop app. Download ByteTable to use it.`;
}

/** How long a fake round-trip takes, so loading states render like on desktop. */
let latency = (): number => 40 + Math.random() * 80;

export function setLatency(fn: () => number): void {
  latency = fn;
}

function toPayload(err: unknown): AppErrorPayload {
  if (err instanceof DemoError) return err.toPayload();
  if (err && typeof err === "object" && "kind" in err && "message" in err) {
    return err as AppErrorPayload;
  }
  console.warn("[demo]", err);
  return { kind: "database", message: err instanceof Error ? err.message : String(err) };
}

// Only commands that follow a click or keypress get a "desktop only" notice.
// Background calls the renderer makes on its own fail quietly, exactly as they
// would on a desktop install where the feature is unavailable.
const GESTURE_WINDOW_MS = 1200;
let lastGesture = -Infinity;
if (typeof window !== "undefined") {
  const mark = () => {
    lastGesture = performance.now();
  };
  window.addEventListener("pointerdown", mark, true);
  window.addEventListener("keydown", mark, true);
}

function announce(cmd: string, message: string): void {
  if (typeof window === "undefined") return;
  if (performance.now() - lastGesture > GESTURE_WINDOW_MS) return;
  shell()?.announce(cmd, message);
}

export async function route(cmd: string, args: InvokeArgs = {}): Promise<unknown> {
  const delay = latency();
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

  const handler = HANDLERS[cmd];
  if (!handler) {
    const payload: AppErrorPayload = {
      kind: "unsupported",
      message: unavailableMessage(cmd),
    };
    console.debug("[demo] unhandled command", cmd);
    announce(cmd, payload.message);
    throw payload;
  }

  if (isReadOnly(args.handleId)) {
    const sql = typeof args.sql === "string" ? args.sql : "";
    const stmts: string[] = Array.isArray(args.statements) ? args.statements : [];
    // The Consul and Elasticsearch consoles send raw requests: the method decides.
    const rawWrite =
      (cmd === "consul_raw_http" && !/^(get|head)$/i.test(String(args.request?.method ?? "GET"))) ||
      (cmd === "es_request" && !requestReads(args.request.method, args.request.path));
    if (
      MUTATING.test(cmd) ||
      rawWrite ||
      READ_ONLY_SQL.test(sql) ||
      stmts.some((s) => READ_ONLY_SQL.test(s))
    ) {
      throw {
        kind: "readOnly",
        message: "This workspace is read-only. Turn off read-only mode to make changes.",
      } satisfies AppErrorPayload;
    }
  }

  try {
    return await handler(args);
  } catch (err) {
    const payload = toPayload(err);
    if (payload.kind === "unsupported") announce(cmd, payload.message);
    throw payload;
  }
}
