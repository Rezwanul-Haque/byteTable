//! The rules of the Consul key-value workspace. Pure: no I/O, no Consul.
//!
//! `src/features/browse/consul/kv.ts` mirrors [`is_secret`], [`is_marker`] and
//! [`key_problem`] so the UI can hide, skip and validate before asking. This
//! copy is the one that decides what is written to Consul and what the change
//! history may keep. Keep them in step.

/// A key that ends in a slash is a folder marker: an empty key that keeps an
/// empty folder visible, the same way Consul's own UI does. It is not a key.
pub fn is_marker(key: &str) -> bool {
    key.ends_with('/')
}

/// Whether a key looks like it holds a secret: its path has a `secret/` or
/// `secrets/` folder, or its name ends in one of the usual words.
pub fn is_secret(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    let in_secret_folder = lower
        .split('/')
        .rev()
        .skip(1)
        .any(|folder| folder == "secret" || folder == "secrets");
    const ENDINGS: [&str; 6] = [
        "password",
        "passwd",
        "token",
        "api_key",
        "private_key",
        "secret",
    ];
    in_secret_folder || ENDINGS.iter().any(|e| lower.ends_with(e))
}

/// Why a key name is refused, or `None` when it is fine.
pub fn key_problem(key: &str) -> Option<&'static str> {
    if key.is_empty() {
        return Some("Type a key.");
    }
    if key.starts_with('/') {
        return Some("A key cannot start with a slash.");
    }
    if key.contains("//") {
        return Some("Two slashes in a row make an empty folder name.");
    }
    if key.chars().any(char::is_whitespace) {
        return Some("A key cannot contain spaces.");
    }
    let allowed = |c: char| c.is_ascii_alphanumeric() || ",_./:-@".contains(c);
    if !key.chars().all(allowed) {
        return Some("Use letters, numbers and - _ . : , @ / only, so the key is safe in a URL.");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_found_by_folder_and_by_name() {
        for key in [
            "secret/db",
            "app/secrets/key",
            "app/db_password",
            "app/DB_PASSWORD",
            "svc/api_token",
            "svc/private_key",
            "svc/stripe_api_key",
            "svc/client_secret",
            "svc/passwd",
        ] {
            assert!(is_secret(key), "{key} should be a secret");
        }
        for key in [
            "app/config",
            "app/secretary/name",
            "tokens/count",
            "app/secret_santa/list",
        ] {
            assert!(!is_secret(key), "{key} should not be a secret");
        }
    }

    #[test]
    fn a_marker_is_a_key_that_ends_in_a_slash() {
        assert!(is_marker("app/feature/"));
        assert!(!is_marker("app/feature"));
    }

    #[test]
    fn key_names_are_checked() {
        assert!(key_problem("app/config/timeout_ms").is_none());
        assert!(key_problem("a.b-c_d:e,f@g/h").is_none());
        assert!(key_problem("").is_some());
        assert!(key_problem("/app").is_some());
        assert!(key_problem("app//x").is_some());
        assert!(key_problem("app/a b").is_some());
        assert!(key_problem("app/a?b").is_some());
        assert!(key_problem("app/é").is_some());
    }
}
