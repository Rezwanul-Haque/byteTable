//! Agent access (ADR-0055): let AI agents outside ByteTable use the saved
//! connections through a local MCP server, inside limits the user sets.
//!
//! Alpha. Off by default, every connection Off by default, and agent writes
//! behind their own switch.
//!
//! Layering:
//! - `domain` — levels, tools, the ordered checks, masking. Pure.
//! - `ports` — where levels and the activity log live.
//! - `infrastructure` — the two files behind those ports.
//! - `application` — the `Gateway` every call passes through.
//! - `server` — the MCP stdio transport (`bytetable mcp`), no window.
//! - `commands` — Tauri handlers for the app's own UI.
//!
//! The app and the MCP server are separate processes. They share state through
//! files in the config directory only — settings, levels and the activity log
//! are re-read on every call — so there is no socket to protect and a change
//! made in the app applies to the agent's next call.

pub mod application;
pub mod commands;
pub mod domain;
pub mod infrastructure;
pub mod ports;
pub mod server;
