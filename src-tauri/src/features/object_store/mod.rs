//! Object-storage slice: the MinIO workspace — buckets, the object browser,
//! bucket settings, storage use and transfers — over the object-store port
//! family ([`crate::shared::object_store`]).
//!
//! - `domain` — the rules: what kind of file a key is, how a file is split into
//!   parts, which local names are safe to write.
//! - `application` — the use-cases, and the totals a listing does not give.
//! - `transfers` — uploads and downloads, which outlive the command that starts
//!   them.
//! - `preview` — the `btobject` scheme images and video are drawn from.
//! - `commands` — the Tauri handlers, prefixed `minio_`, the engine the user
//!   recognises; the slice is named for the family.
//!
//! What a delete or an overwrite removes is **not** recorded in the change
//! history: an object can be larger than the history may hold. The bucket's own
//! versioning is the undo, and every dialog says whether it is on.

pub mod application;
pub mod commands;
pub mod domain;
pub mod preview;
pub mod transfers;
