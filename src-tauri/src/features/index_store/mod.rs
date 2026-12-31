//! Index-store slice: the Elasticsearch workspace — its indices, data streams
//! and aliases, the documents in them, the cluster page and the REST console —
//! over the index-store port family ([`crate::shared::index_store`]).
//!
//! - `domain` — the rules: which indices ByteTable will not delete or close,
//!   and which console requests only read.
//! - `application` — the use-cases. Saving several edited documents saves each
//!   on its own, so one that is refused does not hold back the rest.
//! - `commands` — the Tauri handlers.
//!
//! Elasticsearch keeps no earlier version of a document, so what ByteTable
//! overwrites or deletes is recorded by the change history slice
//! (`features::change_history::elasticsearch`), like every other engine's edits.
//!
//! Named for the *family*, not the engine, matching `keyvalue` and `registry`;
//! the commands are prefixed `es_`.

pub mod application;
pub mod commands;
pub mod domain;
