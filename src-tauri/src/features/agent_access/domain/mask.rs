//! Masking for what an agent receives (ADR-0055).
//!
//! The rules are the renderer's (`src/features/masking/mask.ts`), ported here
//! because the MCP server runs without a window: a value is masked when its
//! COLUMN NAME says it is sensitive, or when the VALUE itself looks like an
//! email, a phone number or a secret (so `SELECT email AS e` is still caught).
//! Keep the two in step — the masked text an agent sees is meant to be the
//! text the user would see on screen.
//!
//! Two differences from the screen, both deliberate: the on-screen switch
//! (`mask_on`) is not consulted — the caller decides from `mcp_mask` — and
//! columns the user revealed on screen are not exempt.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::features::settings::domain::MaskSettings;

const DOT: &str = "•";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MaskKind {
    Email,
    Phone,
    Secret,
    Person,
    Custom,
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("masking pattern compiles")
}

static NAME_EMAIL: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(^|[_.])e?mail($|[_.])"));
static NAME_PHONE: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)(phone|mobile|msisdn|whatsapp|(^|[_.])(tel|fax|cell)($|[_.]))"));
static NAME_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"(?i)(token|secret|passw|pwd|api_?key|private_?key|credential|salt|(^|[_.])hash|otp|session_?id|ssn|iban|card_?(number|no|num)|cvv|cvc|txn_id)",
    )
});
static NAME_PERSON: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"(?i)(full_?name|first_?name|last_?name|surname|customer_name|ship_name|bill_name|address|(^|_)line[12]$|postcode|post_?code|zip|vat_id|birth)",
    )
});
static VALUE_EMAIL: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^[^\s@]+@[^\s@]+\.[a-z]{2,}$"));
static VALUE_JWT: LazyLock<Regex> = LazyLock::new(|| re(r"^eyJ[\w-]+\.[\w-]+\.[\w-]+$"));
static VALUE_KEY: LazyLock<Regex> =
    LazyLock::new(|| re(r"^(sk|pk|rk|ghp|gho|xox[abp]|AKIA|key)[-_]?[A-Za-z0-9_-]{12,}$"));
static VALUE_HEX: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^[0-9a-f]{32,}$"));
static VALUE_B64: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9+/_-]{40,}={0,2}$"));
static VALUE_PHONE: LazyLock<Regex> = LazyLock::new(|| re(r"^[+(][\d\s().-]{7,}$"));

/// A column name without its table prefix: `u.email` → `email`.
fn base_name(col: &str) -> &str {
    col.rsplit('.').next().unwrap_or(col)
}

/// Does `name` match one of the user's extra column names? Comma separated,
/// case-insensitive, `*` standing for any text.
fn custom_hit(name: &str, custom: &str) -> bool {
    let name = name.to_lowercase();
    custom
        .split(',')
        .map(|p| p.trim().to_lowercase())
        .filter(|p| !p.is_empty())
        .any(|pattern| {
            if !pattern.contains('*') {
                return pattern == name;
            }
            let body = pattern
                .split('*')
                .map(regex::escape)
                .collect::<Vec<_>>()
                .join(".*");
            Regex::new(&format!("^{body}$")).is_ok_and(|r| r.is_match(&name))
        })
}

fn looks_phone(s: &str) -> bool {
    VALUE_PHONE.is_match(s) && s.chars().filter(char::is_ascii_digit).count() >= 8
}

/// The category a value falls in, or `None`. First match wins: the column
/// name is judged before the value.
pub fn kind_of(value: &Value, col: &str, cfg: &MaskSettings) -> Option<MaskKind> {
    let name = base_name(col);
    if !name.is_empty() {
        if custom_hit(name, &cfg.mask_custom) {
            return Some(MaskKind::Custom);
        }
        if cfg.mask_email && NAME_EMAIL.is_match(name) {
            return Some(MaskKind::Email);
        }
        if cfg.mask_phone && NAME_PHONE.is_match(name) {
            return Some(MaskKind::Phone);
        }
        if cfg.mask_secret && NAME_SECRET.is_match(name) {
            return Some(MaskKind::Secret);
        }
        if cfg.mask_person && NAME_PERSON.is_match(name) {
            return Some(MaskKind::Person);
        }
    }
    let Value::String(text) = value else {
        return None;
    };
    if text.chars().count() < 6 {
        return None;
    }
    if cfg.mask_email && VALUE_EMAIL.is_match(text) {
        return Some(MaskKind::Email);
    }
    if cfg.mask_secret
        && (VALUE_JWT.is_match(text)
            || VALUE_KEY.is_match(text)
            || VALUE_HEX.is_match(text)
            || VALUE_B64.is_match(text))
    {
        return Some(MaskKind::Secret);
    }
    if cfg.mask_phone && looks_phone(text) {
        return Some(MaskKind::Phone);
    }
    None
}

/// The masked text: just enough shape to tell rows apart, never the length.
pub fn render(value: &Value, kind: MaskKind) -> String {
    let text = match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    match kind {
        MaskKind::Email => {
            // No `@`, or nothing before it: not email-shaped, hide it whole.
            if text.rfind('@').is_none_or(|at| at < 1) {
                return DOT.repeat(8);
            }
            let first: String = text.chars().take(1).collect();
            let tld = text.rfind('.').map(|dot| &text[dot..]).unwrap_or("");
            let tld = if tld.chars().count() <= 6 { tld } else { "" };
            format!("{first}{}@{}{tld}", DOT.repeat(4), DOT.repeat(5))
        }
        MaskKind::Phone => {
            let digits: String = text.chars().filter(char::is_ascii_digit).collect();
            let plus = if text.trim_start().starts_with('+') {
                "+"
            } else {
                ""
            };
            let tail = if digits.len() >= 2 {
                digits[digits.len() - 2..].to_string()
            } else {
                DOT.repeat(2)
            };
            format!(
                "{plus}{} {} {} {DOT}{tail}",
                DOT.repeat(2),
                DOT.repeat(3),
                DOT.repeat(3)
            )
        }
        MaskKind::Person => text
            .split_whitespace()
            .take(3)
            .map(|word| {
                let first: String = word.chars().take(1).collect();
                format!("{first}{}", DOT.repeat(4))
            })
            .collect::<Vec<_>>()
            .join(" "),
        MaskKind::Secret | MaskKind::Custom => DOT.repeat(12),
    }
}

/// Mask a result in place. Returns the names of the columns in which at least
/// one value was replaced, in column order, so the agent can be told those
/// values are not real. `NULL` and empty strings are left alone — there is
/// nothing in them to hide, and "is it set?" stays answerable.
pub fn mask_rows(columns: &[String], rows: &mut [Vec<Value>], cfg: &MaskSettings) -> Vec<String> {
    let mut hit = vec![false; columns.len()];
    for row in rows.iter_mut() {
        for (i, cell) in row.iter_mut().enumerate() {
            let Some(col) = columns.get(i) else { continue };
            if cell.is_null() || cell.as_str() == Some("") {
                continue;
            }
            if let Some(kind) = kind_of(cell, col, cfg) {
                *cell = Value::String(render(cell, kind));
                hit[i] = true;
            }
        }
    }
    columns
        .iter()
        .zip(hit)
        .filter(|(_, was_hit)| *was_hit)
        .map(|(name, _)| name.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn cfg() -> MaskSettings {
        MaskSettings::default()
    }

    #[test]
    fn a_sensitive_column_name_decides_first() {
        assert_eq!(kind_of(&json!("x"), "email", &cfg()), Some(MaskKind::Email));
        assert_eq!(
            kind_of(&json!("x"), "u.work_email", &cfg()),
            Some(MaskKind::Email)
        );
        assert_eq!(
            kind_of(&json!(1), "phone_number", &cfg()),
            Some(MaskKind::Phone)
        );
        assert_eq!(
            kind_of(&json!("x"), "api_key", &cfg()),
            Some(MaskKind::Secret)
        );
        assert_eq!(
            kind_of(&json!("x"), "password_hash", &cfg()),
            Some(MaskKind::Secret)
        );
        // Not a whole word: an `emails_sent` counter is not an email.
        assert_eq!(kind_of(&json!(3), "emails_sent", &cfg()), None);
    }

    #[test]
    fn a_value_is_caught_under_an_innocent_name() {
        assert_eq!(
            kind_of(&json!("ana@example.com"), "e", &cfg()),
            Some(MaskKind::Email)
        );
        assert_eq!(
            kind_of(&json!("+44 20 7946 0958"), "contact", &cfg()),
            Some(MaskKind::Phone)
        );
        assert_eq!(
            // In pieces, so secret scanners do not take this made-up key for a real one.
            kind_of(
                &json!(concat!("sk_", "live_", "4eC39HqLyjWDarjtT1zdp7dc")),
                "note",
                &cfg()
            ),
            Some(MaskKind::Secret)
        );
        assert_eq!(
            kind_of(&json!("d41d8cd98f00b204e9800998ecf8427e"), "ref", &cfg()),
            Some(MaskKind::Secret)
        );
        assert_eq!(kind_of(&json!("just a note"), "note", &cfg()), None);
        assert_eq!(kind_of(&json!("a@b.c"), "note", &cfg()), None); // under 6 chars
        assert_eq!(kind_of(&json!(42), "amount", &cfg()), None);
    }

    #[test]
    fn a_category_switched_off_is_not_masked() {
        let off = MaskSettings {
            mask_email: false,
            ..cfg()
        };
        assert_eq!(kind_of(&json!("ana@example.com"), "email", &off), None);
    }

    #[test]
    fn person_names_are_masked_only_when_asked() {
        assert_eq!(kind_of(&json!("Ana Li"), "full_name", &cfg()), None);
        let on = MaskSettings {
            mask_person: true,
            ..cfg()
        };
        assert_eq!(
            kind_of(&json!("Ana Li"), "full_name", &on),
            Some(MaskKind::Person)
        );
    }

    #[test]
    fn custom_names_match_exactly_or_by_wildcard() {
        let custom = MaskSettings {
            mask_custom: "salary, *_note".into(),
            ..cfg()
        };
        assert_eq!(
            kind_of(&json!(1), "Salary", &custom),
            Some(MaskKind::Custom)
        );
        assert_eq!(
            kind_of(&json!("x"), "hr_note", &custom),
            Some(MaskKind::Custom)
        );
        assert_eq!(kind_of(&json!("x"), "notes", &custom), None);
    }

    #[test]
    fn render_keeps_shape_but_not_content() {
        assert_eq!(
            render(&json!("ana@example.com"), MaskKind::Email),
            "a••••@•••••.com"
        );
        assert_eq!(
            render(&json!("+44 20 7946 0958"), MaskKind::Phone),
            "+•• ••• ••• •58"
        );
        assert_eq!(
            render(&json!("Ana Maria Li"), MaskKind::Person),
            "A•••• M•••• L••••"
        );
        assert_eq!(render(&json!("hunter2"), MaskKind::Secret), "••••••••••••");
        assert_eq!(render(&json!("not-an-email"), MaskKind::Email), "••••••••");
    }

    #[test]
    fn mask_rows_replaces_values_and_reports_the_columns() {
        let columns = vec!["id".to_string(), "email".to_string(), "note".to_string()];
        let mut rows = vec![
            vec![json!(1), json!("ana@example.com"), json!("call back")],
            vec![json!(2), json!(null), json!("bo@example.org")],
            vec![json!(3), json!(""), json!("fine")],
        ];
        let masked = mask_rows(&columns, &mut rows, &cfg());
        assert_eq!(masked, vec!["email".to_string(), "note".to_string()]);
        assert_eq!(rows[0][1], json!("a••••@•••••.com"));
        assert_eq!(rows[0][2], json!("call back"));
        // NULL and empty stay as they are.
        assert_eq!(rows[1][1], json!(null));
        assert_eq!(rows[2][1], json!(""));
        // Caught by value under an innocent name.
        assert_eq!(rows[1][2], json!("b••••@•••••.org"));
        assert_eq!(rows[0][0], json!(1));
    }

    #[test]
    fn nothing_masked_reports_no_columns() {
        let columns = vec!["id".to_string(), "total".to_string()];
        let mut rows = vec![vec![json!(1), json!(9.5)]];
        assert!(mask_rows(&columns, &mut rows, &cfg()).is_empty());
    }
}
