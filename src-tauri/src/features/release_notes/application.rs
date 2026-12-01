//! Use-cases for the release-notes slice: find the updater endpoint, fetch the
//! manifest, and shape it for the renderer. No Tauri types beyond the plugin
//! config map.

use std::collections::HashMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::shared::error::AppError;

/// The latest published release (mirrors the renderer's `LatestRelease` in
/// `src/features/updater/api.ts`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestRelease {
    /// Without a leading `v`.
    pub version: String,
    /// Markdown changelog; empty when the release carries none.
    pub notes: String,
    /// RFC 3339 publish date, when the manifest has one.
    pub date: Option<String>,
}

/// The subset of the Tauri updater manifest this slice reads.
#[derive(Deserialize)]
struct Manifest {
    version: String,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    pub_date: Option<String>,
}

/// The first updater endpoint from the `plugins` config map, so the URL has a
/// single source of truth (tauri.conf.json → plugins.updater.endpoints).
pub fn updater_endpoint(plugins: &HashMap<String, Value>) -> Option<String> {
    plugins
        .get("updater")?
        .get("endpoints")?
        .as_array()?
        .iter()
        .find_map(|e| e.as_str())
        .map(str::to_string)
}

/// Parse a `latest.json` body.
pub fn parse_manifest(body: &str) -> Result<LatestRelease, AppError> {
    let m: Manifest = serde_json::from_str(body)?;
    Ok(LatestRelease {
        version: m.version.trim_start_matches('v').to_string(),
        notes: m.notes.unwrap_or_default().trim().to_string(),
        date: m.pub_date.filter(|d| !d.is_empty()),
    })
}

/// Fetch the latest release from the updater endpoint.
pub async fn fetch_latest(endpoint: &str) -> Result<LatestRelease, AppError> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .user_agent(concat!("ByteTable/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| AppError::Io(format!("could not build the HTTP client ({e})")))?;
    let resp = client
        .get(endpoint)
        .send()
        .await
        .map_err(|e| AppError::Io(format!("could not reach the release server ({e})")))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(AppError::NotFound(format!(
            "the release manifest answered {status}"
        )));
    }
    let body = resp
        .text()
        .await
        .map_err(|e| AppError::Io(format!("could not read the release manifest ({e})")))?;
    parse_manifest(&body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_is_read_from_updater_config() {
        let mut plugins = HashMap::new();
        plugins.insert(
            "updater".to_string(),
            serde_json::json!({ "endpoints": ["https://example.com/latest.json"], "pubkey": "k" }),
        );
        assert_eq!(
            updater_endpoint(&plugins).as_deref(),
            Some("https://example.com/latest.json")
        );
    }

    #[test]
    fn endpoint_missing_is_none() {
        assert_eq!(updater_endpoint(&HashMap::new()), None);
        let mut plugins = HashMap::new();
        plugins.insert(
            "updater".to_string(),
            serde_json::json!({ "endpoints": [] }),
        );
        assert_eq!(updater_endpoint(&plugins), None);
    }

    #[test]
    fn manifest_parses_and_normalises() {
        let body = r###"{
            "version": "v0.0.44",
            "notes": "## What's changed\n- feat: thing\n",
            "pub_date": "2026-11-20T09:00:00Z",
            "platforms": {}
        }"###;
        assert_eq!(
            parse_manifest(body).unwrap(),
            LatestRelease {
                version: "0.0.44".into(),
                notes: "## What's changed\n- feat: thing".into(),
                date: Some("2026-11-20T09:00:00Z".into()),
            }
        );
    }

    #[test]
    fn manifest_without_notes_or_date() {
        let r = parse_manifest(r#"{ "version": "0.0.44", "notes": null }"#).unwrap();
        assert_eq!(r.notes, "");
        assert_eq!(r.date, None);
    }

    #[test]
    fn manifest_garbage_is_an_error() {
        assert!(parse_manifest("<html>").is_err());
    }
}
