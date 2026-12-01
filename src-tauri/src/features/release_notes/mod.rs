//! Release-notes slice: the latest published release's version + changelog,
//! for the About modal's "What's new". The updater plugin only hands notes back
//! when a *newer* build exists, so this reads the same signed-release manifest
//! (`latest.json`, the updater endpoint in tauri.conf.json) on its own — which
//! keeps working when the user is already up to date.
//!
//! Fetched here rather than in the renderer because the webview CSP has no
//! `connect-src` for GitHub. No port/adapter split: there is one source.

pub mod application;
pub mod commands;
