//! Use-cases for the index-store slice. Each works on an open connection the
//! command layer resolved through `ConnectionManager::get_index_store`. No
//! Tauri, no HTTP. Reads with nothing to decide go straight to the port.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::shared::error::AppError;
use crate::shared::index_store::{DocRef, DocWrite, Guard, Hit, IndexStoreConnection, Written};

use super::domain::{may_remove, set_field};

/// One document as the renderer asks for it to be saved.
///
/// The renderer never sends a merged document. JavaScript has no 64-bit
/// integers, so a long that passed through it can come back rounded; a document
/// saved for one edited field would lose digits in another. An edit is sent as
/// the fields that changed, and a document written as JSON as its text.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocSave {
    pub index: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub routing: Option<String>,
    /// The version the document was read at. Absent for a new one.
    #[serde(default)]
    pub guard: Option<Guard>,
    pub content: Content,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Content {
    /// The whole document, as JSON text.
    Text(String),
    /// Dotted path → new value; null removes the field.
    Changes(Map<String, Value>),
}

/// A save, ready to write, with the document it replaces.
pub struct Prepared {
    pub write: DocWrite,
    pub before: Option<Hit>,
}

/// Turn a save into a whole document. An edit is applied to the document as it
/// is now; the guard still makes Elasticsearch refuse it if that is no longer
/// the version the user saw.
pub async fn prepare(
    conn: &dyn IndexStoreConnection,
    save: &DocSave,
) -> Result<Prepared, AppError> {
    let before = match (&save.id, save.guard) {
        (Some(id), Some(_)) => {
            conn.document(&save.index, id, save.routing.as_deref())
                .await?
        }
        _ => None,
    };
    let source = match &save.content {
        Content::Text(text) => {
            let v: Value = serde_json::from_str(text)
                .map_err(|e| AppError::Invalid(format!("the document is not valid JSON ({e})")))?;
            if !v.is_object() {
                return Err(AppError::Invalid(
                    "a document must be a JSON object".to_string(),
                ));
            }
            v
        }
        Content::Changes(changes) => {
            let Some(hit) = &before else {
                return Err(AppError::NotFound("the document no longer exists".into()));
            };
            let mut source = hit.source.as_object().cloned().unwrap_or_default();
            for (path, value) in changes {
                set_field(&mut source, path, value.clone());
            }
            Value::Object(source)
        }
    };
    Ok(Prepared {
        write: DocWrite {
            index: save.index.clone(),
            id: save.id.clone(),
            routing: save.routing.clone(),
            source,
            guard: save.guard,
        },
        before,
    })
}

/// A document as text, for the JSON editor, with the version it was read at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocText {
    pub text: String,
    pub version: Option<u64>,
    pub guard: Option<Guard>,
}

pub async fn document_text(
    conn: &dyn IndexStoreConnection,
    index: &str,
    id: &str,
    routing: Option<&str>,
) -> Result<DocText, AppError> {
    let hit = conn
        .document(index, id, routing)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("the document '{id}' in '{index}'")))?;
    Ok(DocText {
        text: serde_json::to_string_pretty(&hit.source)?,
        version: hit.version,
        guard: hit
            .seq_no
            .zip(hit.primary_term)
            .map(|(seq_no, primary_term)| Guard {
                seq_no,
                primary_term,
            }),
    })
}

/// How one document of a save ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOutcome {
    pub written: Option<Written>,
    /// Elasticsearch's own words, when it refused the document.
    pub error: Option<String>,
    /// The refusal was a missing privilege.
    pub denied: bool,
}

impl From<Result<Written, AppError>> for SaveOutcome {
    fn from(result: Result<Written, AppError>) -> Self {
        match result {
            Ok(w) => Self {
                written: Some(w),
                error: None,
                denied: false,
            },
            Err(e) => Self {
                written: None,
                denied: matches!(e, AppError::Unsupported(_)),
                error: Some(e.to_string()),
            },
        }
    }
}

/// Write documents one by one. A refused one does not stop the rest.
pub async fn save_documents(conn: &dyn IndexStoreConnection, docs: &[DocSave]) -> Vec<SaveOutcome> {
    let mut out = Vec::with_capacity(docs.len());
    for doc in docs {
        let result = match prepare(conn, doc).await {
            Ok(p) => conn.write_document(&p.write).await,
            Err(e) => Err(e),
        };
        out.push(result.into());
    }
    out
}

/// How one document of a delete ended. No error: it is gone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteOutcome {
    pub error: Option<String>,
    /// The refusal was a missing privilege.
    pub denied: bool,
}

impl From<Result<(), AppError>> for DeleteOutcome {
    fn from(result: Result<(), AppError>) -> Self {
        let e = result.err();
        Self {
            denied: matches!(e, Some(AppError::Unsupported(_))),
            error: e.map(|e| e.to_string()),
        }
    }
}

/// Delete documents one by one. A refused one does not stop the rest.
pub async fn delete_documents(
    conn: &dyn IndexStoreConnection,
    docs: &[DocRef],
) -> Vec<DeleteOutcome> {
    let mut out = Vec::with_capacity(docs.len());
    for doc in docs {
        out.push(conn.delete_document(doc).await.into());
    }
    out
}

pub async fn delete_index(conn: &dyn IndexStoreConnection, name: &str) -> Result<(), AppError> {
    may_remove(name, "delete")?;
    conn.delete_index(name).await
}

pub async fn delete_stream(conn: &dyn IndexStoreConnection, name: &str) -> Result<(), AppError> {
    may_remove(name, "delete")?;
    conn.delete_stream(name).await
}

pub async fn set_open(
    conn: &dyn IndexStoreConnection,
    index: &str,
    open: bool,
) -> Result<(), AppError> {
    // Opening one again is always allowed.
    if !open {
        may_remove(index, "close")?;
    }
    conn.set_open(index, open).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_save_is_sent_as_changes_or_as_text() {
        let save: DocSave = serde_json::from_value(serde_json::json!({
            "index": "orders", "id": "1", "guard": { "seqNo": 3, "primaryTerm": 1 },
            "content": { "changes": { "status": "paid", "note": null } }
        }))
        .unwrap();
        assert!(matches!(save.content, Content::Changes(c) if c.len() == 2));
        let save: DocSave = serde_json::from_value(
            serde_json::json!({ "index": "o", "content": { "text": "{}" } }),
        )
        .unwrap();
        assert_eq!(save.content, Content::Text("{}".into()));
    }

    #[test]
    fn a_refused_document_says_why_and_whether_it_was_the_privilege() {
        let refused: SaveOutcome = Err(AppError::Database(
            "version_conflict_engine_exception: [1]".into(),
        ))
        .into();
        assert!(!refused.denied);
        assert!(refused.error.unwrap().starts_with("version_conflict"));
        let denied: SaveOutcome = Err(AppError::Unsupported("security_exception: x".into())).into();
        assert!(denied.denied && denied.written.is_none());
    }
}
