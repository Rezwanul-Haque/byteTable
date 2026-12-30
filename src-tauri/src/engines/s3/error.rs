//! S3 error → [`AppError`] (complete sentences, never an SDK Debug dump).
//!
//! - **AccessDenied** → [`AppError::Unsupported`]: a key that reads and may not
//!   write is ordinary, and it is the kind the renderer turns actions off on.
//! - **NoSuch…** → [`AppError::NotFound`].
//! - The ways a connect goes wrong each get their own sentence.

use aws_sdk_s3::error::{ProvideErrorMetadata, SdkError};
use std::error::Error as StdError;

use crate::shared::error::AppError;

/// Temporary credentials or an SSO session that ran out while connected.
const SIGN_IN_EXPIRED: &str =
    "Your sign-in has expired. For an SSO profile, run `aws sso login` for it. Then connect again.";

/// Codes that mean "this key may not".
pub(in crate::engines) fn is_denied(code: &str, status: Option<u16>) -> bool {
    matches!(
        code,
        "AccessDenied" | "AllAccessDisabled" | "AccountProblem"
    ) || (code.is_empty() && status == Some(403))
}

/// Map a failed call. `what` reads after "to" ("list this bucket").
pub(in crate::engines) fn map<E>(what: &str, err: SdkError<E>) -> AppError
where
    E: ProvideErrorMetadata + StdError + Send + Sync + 'static,
{
    let status = err.raw_response().map(|r| r.status().as_u16());
    let code = err.code().unwrap_or_default().to_string();
    let message = err.message().unwrap_or_default().to_string();
    match &err {
        SdkError::ServiceError(_) | SdkError::ResponseError(_) => {
            from_code(what, &code, &message, status)
        }
        _ => AppError::Database(format!("Could not {what}. {}", transport(&chain(&err)))),
    }
}

/// Map an S3 error code. Shared by whole-request and per-object failures.
pub(super) fn from_code(what: &str, code: &str, message: &str, status: Option<u16>) -> AppError {
    if is_denied(code, status) {
        return AppError::Unsupported(format!("This access key is not allowed to {what}."));
    }
    match code {
        "InvalidAccessKeyId" | "Unauthorized" => AppError::Database(
            "The server does not know this access key. Check the access key.".into(),
        ),
        "SignatureDoesNotMatch" => AppError::Database(
            "The secret key does not match this access key. Check the secret key.".into(),
        ),
        "RequestTimeTooSkewed" => AppError::Database(
            "The server refused the signature because the clocks differ by more than 15 minutes. \
             Set this computer's clock, or the server's, and try again."
                .into(),
        ),
        "AuthorizationHeaderMalformed" | "InvalidRegion" => AppError::Database(format!(
            "The server is set up for another region. {message}"
        )),
        "ExpiredToken" | "ExpiredTokenException" | "TokenRefreshRequired" => {
            AppError::Database(SIGN_IN_EXPIRED.into())
        }
        "InvalidObjectState" => AppError::Database(
            "This object is archived, so it cannot be read or copied until it is restored.".into(),
        ),
        "RestoreAlreadyInProgress" => {
            AppError::Database("A restore of this object is already in progress.".into())
        }
        "GlacierExpeditedRetrievalNotAvailable" => AppError::Database(
            "AWS has no room for an expedited restore now. Try again later, or use Standard speed."
                .into(),
        ),
        "NoSuchBucket" => AppError::NotFound("This bucket no longer exists.".into()),
        "NoSuchKey" | "NotFound" | "NoSuchVersion" => {
            AppError::NotFound("This object no longer exists.".into())
        }
        "NoSuchUpload" => AppError::NotFound("This upload was cleared on the server.".into()),
        "PreconditionFailed" => {
            AppError::Database("The object changed on the server in the meantime.".into())
        }
        "XMinioAdminBucketQuotaExceeded" | "QuotaExceeded" => {
            AppError::Database("The bucket has reached its size limit.".into())
        }
        "BucketAlreadyOwnedByYou" | "BucketAlreadyExists" | "BucketConflict" => {
            AppError::Invalid("a bucket with this name already exists".into())
        }
        "BucketNotEmpty" => AppError::Invalid("the bucket is not empty".into()),
        "NotImplemented" | "MethodNotAllowed" => {
            AppError::Unsupported(format!("This server cannot {what}."))
        }
        _ if status == Some(404) => AppError::NotFound("This object no longer exists.".into()),
        _ if !message.is_empty() => {
            AppError::Database(format!("Could not {what}. The server said: {message}"))
        }
        _ => AppError::Database(format!(
            "Could not {what}. The server answered {}.",
            match (code, status) {
                ("", Some(s)) => format!("HTTP {s}"),
                ("", None) => "with an error it did not explain".to_string(),
                (c, _) => c.to_string(),
            }
        )),
    }
}

/// A failure below S3, said plainly.
fn transport(chain: &str) -> String {
    let low = chain.to_lowercase();
    if low.contains("credentials") || low.contains("sso ") {
        SIGN_IN_EXPIRED.into()
    } else if ["certificate", "unknownissuer", "tls", "handshake"]
        .iter()
        .any(|w| low.contains(w))
    {
        "This computer does not trust the server's certificate, or the server does not speak \
         https. Add the certificate of the CA that signed it, or check the protocol."
            .into()
    } else if low.contains("timed out") || low.contains("timeout") {
        "The server took too long to answer. Check the host and the port.".into()
    } else if low.contains("dns") || low.contains("lookup") {
        "The host name was not found.".into()
    } else {
        "The server did not answer. Check the host, the port and the protocol.".into()
    }
}

pub(in crate::engines) fn chain(err: &dyn StdError) -> String {
    let mut out = err.to_string();
    let mut cur = err.source();
    while let Some(e) = cur {
        out.push_str(": ");
        out.push_str(&e.to_string());
        cur = e.source();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_denied_call_is_unsupported_and_names_the_action() {
        let e = from_code("upload here", "AccessDenied", "Access Denied.", Some(403));
        assert!(matches!(e, AppError::Unsupported(_)));
        assert!(e.to_string().contains("upload here"));
        assert!(matches!(
            from_code("read", "", "", Some(403)),
            AppError::Unsupported(_)
        ));
    }

    #[test]
    fn each_connect_failure_has_its_own_sentence() {
        let said: Vec<String> = [
            "InvalidAccessKeyId",
            "SignatureDoesNotMatch",
            "RequestTimeTooSkewed",
        ]
        .iter()
        .map(|c| from_code("list buckets", c, "", Some(403)).to_string())
        .chain([transport("invalid peer certificate: UnknownIssuer")])
        .collect();
        let unique: std::collections::HashSet<_> = said.iter().collect();
        assert_eq!(unique.len(), 4, "{said:?}");
        assert!(said[1].contains("secret key"));
        assert!(said[2].contains("clock"));
        assert!(said[3].contains("trust"));
    }
}
