//! Registry slice: the Consul workspace — its key-value store, the read-only
//! service catalog views and the HTTP API console — as its own vertical
//! feature, over the registry port family ([`crate::shared::registry`]).
//!
//! - `domain` — the rules: which keys are secrets, which key names are allowed.
//! - `application` — the use-cases: read, write with check-and-set, rename in
//!   one transaction, import, export. Each write hands back what it touched.
//! - `commands` — the Tauri handlers.
//!
//! Consul keeps no earlier values, so what ByteTable overwrites or deletes is
//! recorded by the change history slice (`features::change_history::consul`),
//! like every other engine's edits. This slice keeps no history of its own.
//!
//! Named for the *family*, not the engine (`registry`, not `consul`), matching
//! `keyvalue` and `search`; the commands are prefixed `consul_`, the engine the
//! user recognises.
//!
//! Cross-feature note: open connection handles are owned by the connections
//! feature's `ConnectionManager`. This slice consumes its `get_registry`
//! accessor at the application layer, which returns a §5 error if the handle
//! holds a connection of any other family.

pub mod application;
pub mod commands;
pub mod domain;
