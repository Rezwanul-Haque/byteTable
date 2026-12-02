// The Processes panel (`process_list`): canned live sessions per demo
// connection, shaped like what each engine's real list returns. Killing one
// needs a real server, so `process_kill` is desktop-only.

import type { ProcessInfo } from "../../features/processes/api";
import { desktopOnly, HANDLE, type HandlerTable } from "./types";

const MYSQL: ProcessInfo[] = [
  {
    pid: "5",
    user: "event_scheduler",
    host: "localhost",
    db: "",
    state: "Waiting on empty queue",
    timeS: 259_200,
    query: "",
    isSelf: false,
  },
  {
    pid: "41",
    user: "app",
    host: "10.0.4.12:51230",
    db: "billing",
    state: "Sleep",
    timeS: 3,
    query: "",
    isSelf: false,
  },
  {
    pid: "42",
    user: "app",
    host: "10.0.4.13:49822",
    db: "billing",
    state: "executing",
    timeS: 0,
    query: "SELECT * FROM invoices WHERE status = 'open' AND due_at < NOW()",
    isSelf: false,
  },
  {
    pid: "57",
    user: "billing_worker",
    host: "10.0.5.40:40112",
    db: "billing",
    state: "Sending data",
    timeS: 12,
    query:
      "SELECT customer_id, SUM(amount) FROM payments JOIN invoices ON invoices.id = payments.invoice_id GROUP BY customer_id",
    isSelf: false,
  },
  {
    pid: "63",
    user: "repl",
    host: "10.0.2.2:6380",
    db: "",
    state: "Source has sent all binlog to replica; waiting for more updates",
    timeS: 172_800,
    query: "",
    isSelf: false,
  },
  {
    pid: "88",
    user: "app",
    host: "192.168.1.20:61002",
    db: "billing",
    state: "starting",
    timeS: 0,
    query: "SHOW FULL PROCESSLIST",
    isSelf: true,
  },
];

const MONGO: ProcessInfo[] = [
  {
    pid: "1042",
    user: "app",
    host: "10.0.4.12:51230",
    db: "byteshop.orders",
    state: "query",
    timeS: 0,
    query: '{ "find": "orders", "filter": { "status": "pending" } }',
    isSelf: false,
  },
  {
    pid: "1077",
    user: "indexer",
    host: "10.0.5.41:40590",
    db: "byteshop.products",
    state: "command",
    timeS: 41,
    query: '{ "aggregate": "products", "pipeline": [{ "$group": { "_id": "$category" } }] }',
    isSelf: false,
  },
  {
    pid: "1103",
    user: "app",
    host: "192.168.1.20:61002",
    db: "admin",
    state: "command",
    timeS: 0,
    query: '{ "currentOp": 1 }',
    isSelf: true,
  },
];

export const processHandlers: HandlerTable = {
  process_list: (a) =>
    a.handleId === HANDLE.mysql ? MYSQL : a.handleId === HANDLE.mongo ? MONGO : [],
  process_kill: () => desktopOnly("Killing server processes"),
};
