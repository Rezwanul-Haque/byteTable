//! The `btobject` scheme: how the webview draws an image or plays a video.
//!
//! A preview could load a presigned link instead, but that would mean letting
//! the page load images from any host, and it would fail behind an SSH tunnel or
//! a private CA, which only the Rust client knows about. So the page asks this
//! scheme, and Rust makes the request.
//!
//! `btobject://localhost/<handle>/<bucket>/<key>`, percent-encoded as one
//! segment. Only pictures, media and PDF are ever answered, and never with a
//! type the page could run.

use tauri::http::{header, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime};

use super::domain::MB;
use crate::features::connections::application::ConnectionHandleId;
use crate::features::connections::commands::ConnectionsState;
use crate::shared::error::AppError;

pub const SCHEME: &str = "btobject";

/// The most one answer carries. A player asks again for the rest.
const CHUNK: u64 = 4 * MB;
/// The largest picture that is loaded whole.
const WHOLE: u64 = 200 * MB;

struct Wanted {
    handle: ConnectionHandleId,
    bucket: String,
    key: String,
}

fn decode(path: &str) -> Option<String> {
    let mut out = Vec::with_capacity(path.len());
    let mut bytes = path.bytes();
    while let Some(b) = bytes.next() {
        if b == b'%' {
            let hex = [bytes.next()?, bytes.next()?];
            out.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
        } else {
            out.push(b);
        }
    }
    String::from_utf8(out).ok()
}

fn wanted(path: &str) -> Option<Wanted> {
    let path = decode(path.strip_prefix('/')?)?;
    let (handle, rest) = path.split_once('/')?;
    let (bucket, key) = rest.split_once('/')?;
    (!key.is_empty()).then(|| Wanted {
        handle: ConnectionHandleId(handle.to_string()),
        bucket: bucket.to_string(),
        key: key.to_string(),
    })
}

/// `bytes=a-b` or `bytes=a-`. Anything else is read from the start.
fn range(header: Option<&str>) -> Option<(u64, Option<u64>)> {
    let (from, to) = header?.strip_prefix("bytes=")?.split_once('-')?;
    Some((from.parse().ok()?, to.parse().ok()))
}

fn is_drawable(kind: &str) -> bool {
    kind.starts_with("image/")
        || kind.starts_with("video/")
        || kind.starts_with("audio/")
        || kind == "application/pdf"
}

/// The stored type when it is one to draw; else what the name says, for a file
/// someone uploaded as `application/octet-stream`.
fn drawable_type(stored: &str, key: &str) -> Option<String> {
    let stored = stored.split(';').next().unwrap_or(stored).trim();
    let guessed = super::domain::content_type(key);
    [stored, guessed]
        .into_iter()
        .find(|k| is_drawable(k))
        .map(str::to_string)
}

fn refuse(status: StatusCode) -> Response<Vec<u8>> {
    let mut r = Response::new(Vec::new());
    *r.status_mut() = status;
    r
}

pub async fn serve<R: Runtime>(app: AppHandle<R>, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let Some(want) = wanted(request.uri().path()) else {
        return refuse(StatusCode::BAD_REQUEST);
    };
    let asked = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());
    match answer(&app, &want, range(asked)).await {
        Ok(r) => r,
        Err(AppError::NotFound(_)) => refuse(StatusCode::NOT_FOUND),
        Err(AppError::Unsupported(_)) => refuse(StatusCode::FORBIDDEN),
        Err(_) => refuse(StatusCode::BAD_GATEWAY),
    }
}

async fn answer<R: Runtime>(
    app: &AppHandle<R>,
    want: &Wanted,
    range: Option<(u64, Option<u64>)>,
) -> Result<Response<Vec<u8>>, AppError> {
    let state = app.state::<ConnectionsState>();
    let conn = state.manager().get_object_store(&want.handle).await?;
    let (start, len) = match range {
        Some((from, Some(to))) => (from, to.saturating_sub(from).saturating_add(1).min(CHUNK)),
        Some((from, None)) => (from, CHUNK),
        None => (0, WHOLE),
    };
    let got = conn.read(&want.bucket, &want.key, None, start, len).await?;
    let Some(kind) = drawable_type(&got.content_type, &want.key) else {
        return Ok(refuse(StatusCode::UNSUPPORTED_MEDIA_TYPE));
    };
    if range.is_none() && got.total > got.bytes.len() as u64 {
        return Ok(refuse(StatusCode::PAYLOAD_TOO_LARGE));
    }
    let mut r = Response::builder()
        .header(header::CONTENT_TYPE, kind)
        .header(header::ACCEPT_RANGES, "bytes")
        .header("X-Content-Type-Options", "nosniff")
        .header(header::CACHE_CONTROL, "no-store");
    if range.is_some() && !got.bytes.is_empty() {
        r = r.status(StatusCode::PARTIAL_CONTENT).header(
            header::CONTENT_RANGE,
            format!(
                "bytes {start}-{}/{}",
                start + got.bytes.len() as u64 - 1,
                got.total
            ),
        );
    }
    r.body(got.bytes)
        .map_err(|e| AppError::Database(format!("The preview could not be built ({e}).")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_is_a_handle_a_bucket_and_a_key_with_slashes() {
        let w = wanted("/h1%2Fmedia%2Fa%20b%2Fc%C3%A9.png").unwrap();
        assert_eq!(w.handle.0, "h1");
        assert_eq!((w.bucket.as_str(), w.key.as_str()), ("media", "a b/cé.png"));
        assert!(wanted("/h1%2Fmedia%2F").is_none());
        assert!(wanted("/h1%2Fmed%2").is_none());
    }

    #[test]
    fn only_things_to_look_at_are_served() {
        assert_eq!(
            drawable_type("application/octet-stream", "a.png").as_deref(),
            Some("image/png")
        );
        assert_eq!(drawable_type("text/html", "a.html"), None);
        assert_eq!(drawable_type("application/javascript", "a.js"), None);
    }

    #[test]
    fn ranges_a_player_sends() {
        assert_eq!(range(Some("bytes=0-1")), Some((0, Some(1))));
        assert_eq!(range(Some("bytes=500-")), Some((500, None)));
        assert_eq!(range(None), None);
    }
}
