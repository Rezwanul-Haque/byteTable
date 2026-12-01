//! Tauri command handler for the release-notes slice. Deserialize →
//! use-case → serialize; no logic lives here.

use tauri::{AppHandle, Runtime};

use crate::shared::error::AppError;

use super::application::{fetch_latest, updater_endpoint, LatestRelease};

/// The latest published release's version, changelog and date.
#[tauri::command]
pub async fn release_latest<R: Runtime>(app: AppHandle<R>) -> Result<LatestRelease, AppError> {
    let endpoint = updater_endpoint(&app.config().plugins.0)
        .ok_or_else(|| AppError::NotFound("no updater endpoint is configured".into()))?;
    fetch_latest(&endpoint).await
}
