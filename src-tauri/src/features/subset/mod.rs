//! Masked copy: take a small, consistent slice of one SQL database and write
//! it into another, with sensitive values replaced on the way (ADR-0064).
//!
//! What holds whatever the caller asks for:
//!
//! - The source is only read, inside one read-only transaction.
//! - Every foreign key in the copy points at a row in the copy; checked at the
//!   destination after writing, and reported.
//! - Values are replaced in memory before the first write.
//! - Keys are copied as they are.
//! - A production connection is refused as a destination here, not only hidden
//!   by the renderer.
//!
//! Layering: `domain` (types, literals, made-up values, rules) is pure;
//! `application` plans and writes through the shared engine port; `commands`
//! resolves connections and holds the per-run state.

pub mod application;
pub mod commands;
pub mod domain;
