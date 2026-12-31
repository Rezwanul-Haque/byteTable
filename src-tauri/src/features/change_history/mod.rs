//! Change history slice (M48): a local log of data changes made through
//! ByteTable, with the rows before and after, so a change can be undone after
//! commit — and redone.
//!
//! - `domain` — the entry model, the diff, the per-row check, the reversing
//!   SQL per engine, and how to capture a statement. Pure and unit-tested.
//! - `store` — the log on disk (SQLite, in the app's data folder; never sent
//!   anywhere).
//! - `application` — recording writes as they run (one pinned session, the
//!   rows read in the write's own transaction), and undo / redo inside one
//!   transaction that re-checks the rows under lock.
//! - `dynamo` — the same for DynamoDB: the old item read in the write's own
//!   call, undo / redo as one conditional transaction.
//! - `mongo` — the same for MongoDB: one transaction on a replica set, each
//!   document on its own on a standalone server.
//! - `cassandra`, `redis`, `typesense` — the same for those engines, undone
//!   row (key, document) by row with each engine's own guard (`nosql`).
//! - `consul` — the same for Consul's key-value store: undo / redo as one
//!   check-and-set transaction.
//! - `elasticsearch` — the same for Elasticsearch documents, undone one by one,
//!   each guarded by the sequence number it was read at.
//! - `commands` — Tauri handlers.

pub mod application;
pub mod cassandra;
pub mod commands;
pub mod consul;
pub mod domain;
pub mod dynamo;
pub mod elasticsearch;
pub mod mongo;
mod nosql;
pub mod redis;
pub mod store;
pub mod typesense;
