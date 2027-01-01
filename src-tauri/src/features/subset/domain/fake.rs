//! Made-up values.
//!
//! Every made-up value is derived from a keyed hash (HMAC-SHA256) of the real
//! one, with a key generated once per installation and kept in the OS
//! keychain. So the same value always becomes the same made-up value on this
//! machine, in every table and every copy, and someone who has only the copy
//! cannot work back to the original, not even by hashing a list of guesses.
//!
//! `level` lengthens the derived part. It rises when two different values in a
//! unique column would otherwise become the same one.

use hmac::{Hmac, Mac};
use sha2::Sha256;

use super::sql::{hex, unhex, Cell};
use super::types::Ty;
use super::{Col, Kind};

/// The most `level` can add before a column is given up on.
pub const MAX_LEVEL: u8 = 4;

const FIRST: [&str; 12] = [
    "Alex", "Sam", "Robin", "Jamie", "Noor", "Kai", "Mika", "Dana", "Remy", "Tove", "Ravi", "Lena",
];
const LAST: [&str; 12] = [
    "Rivera", "Okoye", "Lind", "Marsh", "Tanaka", "Novak", "Haddad", "Sorensen", "Mwangi",
    "Castell", "Ibarra", "Vance",
];

/// The bytes everything below is drawn from.
struct Draw([u8; 32]);

impl Draw {
    fn new(key: &[u8], value: &str) -> Self {
        let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
        mac.update(value.as_bytes());
        Self(mac.finalize().into_bytes().into())
    }

    /// `n` characters of 0-9a-z.
    fn code(&self, n: usize) -> String {
        const ALPHABET: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
        let mut v = u128::from_be_bytes(self.0[..16].try_into().expect("16 bytes"));
        (0..n.min(24))
            .map(|_| {
                let c = ALPHABET[(v % 36) as usize] as char;
                v /= 36;
                c
            })
            .collect()
    }

    /// `n` decimal digits, independent of the code.
    fn digits(&self, n: usize) -> String {
        let mut v = u128::from_be_bytes(self.0[16..].try_into().expect("16 bytes"));
        (0..n.min(38))
            .map(|_| {
                let c = char::from(b'0' + (v % 10) as u8);
                v /= 10;
                c
            })
            .collect()
    }

    fn below(&self, at: usize, n: u32) -> u32 {
        u32::from_be_bytes(self.0[at..at + 4].try_into().expect("4 bytes")) % n
    }
}

/// The made-up value for `v` in `col`. NULL and empty text stay as they are.
pub fn fake(key: &[u8], v: &Cell, kind: Option<Kind>, col: &Col, level: u8) -> Cell {
    let Some(text) = v.text().filter(|t| !t.is_empty()) else {
        return v.clone();
    };
    let d = Draw::new(key, text);
    match v {
        Cell::Bytes(h) => return Cell::Bytes(bytes(&d, h.len() / 2)),
        // A number in a text column is text to the reader: shape it by kind.
        Cell::Num(n) if !matches!(col.ty, Ty::Text { .. }) => {
            return Cell::Num(number(&d, n, col.ty))
        }
        _ => {}
    }
    Cell::Text(match col.ty {
        Ty::Date => date(&d),
        Ty::Timestamp | Ty::TimestampTz => format!("{} 00:00:00", date(&d)),
        Ty::Time => format!(
            "{:02}:{:02}:{:02}",
            d.below(0, 24),
            d.below(4, 60),
            d.below(8, 60)
        ),
        Ty::Uuid => uuid(&d),
        Ty::Json => format!("\"redacted_{}\"", d.code(10 + 4 * usize::from(level))),
        Ty::Text { max } => words(&d, kind, max.map(|m| m as usize), level),
        _ => words(&d, None, None, level),
    })
}

fn words(d: &Draw, kind: Option<Kind>, max: Option<usize>, level: u8) -> String {
    let level = usize::from(level);
    let max = max.unwrap_or(usize::MAX);
    // 10 characters of 36 each: two of 50,000 values meeting by chance is
    // about one in three million copies.
    let n = 10 + 4 * level;
    match kind {
        Some(Kind::Email) => {
            const SHELL: usize = "user_@example.test".len();
            const HOST: usize = "@example.test".len();
            if max >= SHELL + 4 {
                format!("user_{}@example.test", d.code(n.min(max - SHELL)))
            } else if max >= HOST + 4 {
                format!("{}@example.test", d.code(n.min(max - HOST)))
            } else {
                d.code(n.min(max))
            }
        }
        Some(Kind::Phone) => {
            let ds = d.digits(6 + 6 * level);
            let groups = ds
                .as_bytes()
                .chunks(3)
                .map(|c| std::str::from_utf8(c).expect("digits"))
                .collect::<Vec<_>>();
            let full = format!("+00 555 {}", groups.join(" "));
            let tight = format!("+00555{ds}");
            if full.len() <= max {
                full
            } else if tight.len() <= max {
                tight
            } else {
                d.digits(max.min(38))
            }
        }
        Some(Kind::Person) => {
            let first = FIRST[d.below(0, 12) as usize];
            let last = LAST[d.below(4, 12) as usize];
            let name = format!("{first} {last}");
            if level == 0 {
                return if name.len() <= max {
                    name
                } else {
                    name.chars().take(max).collect::<String>().trim_end().into()
                };
            }
            let code = d.code((2 + 4 * level).min(max));
            let room = max.saturating_sub(code.len() + 1);
            let name: String = name.chars().take(room).collect();
            format!("{} {code}", name.trim_end()).trim_start().into()
        }
        _ => {
            const SHELL: usize = "redacted_".len();
            if max >= SHELL + 6 {
                format!("redacted_{}", d.code(n.min(max - SHELL)))
            } else {
                d.code(n.min(max))
            }
        }
    }
}

/// A number of the same length and sign that never exceeds what the original's
/// type could hold: every digit is replaced, and the first never grows.
fn number(d: &Draw, original: &str, ty: Ty) -> String {
    if ty == Ty::Bool {
        return (d.below(0, 2)).to_string();
    }
    if ty == (Ty::Int { digits: 2 }) {
        return d.below(0, 100).to_string();
    }
    let (body, exp) = match original.find(['e', 'E']) {
        Some(at) => original.split_at(at),
        None => (original, ""),
    };
    let mut draw = d.digits(38).into_bytes().into_iter().cycle();
    let mut first = true;
    let mut out = String::with_capacity(original.len());
    for c in body.chars() {
        let Some(old) = c.to_digit(10) else {
            out.push(c);
            continue;
        };
        let new = u32::from(draw.next().unwrap_or(b'0') - b'0');
        if first {
            first = false;
            out.push_str(
                &match old {
                    0 => 0,
                    1 => 1,
                    n => 1 + new % (n - 1),
                }
                .to_string(),
            );
        } else {
            out.push_str(&new.to_string());
        }
    }
    out + exp
}

/// A day between 1950 and 2004.
fn date(d: &Draw) -> String {
    let start = chrono::NaiveDate::from_ymd_opt(1950, 1, 1).expect("a real date");
    (start + chrono::Days::new(u64::from(d.below(0, 20_000))))
        .format("%Y-%m-%d")
        .to_string()
}

fn uuid(d: &Draw) -> String {
    let mut b: [u8; 16] = d.0[..16].try_into().expect("16 bytes");
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(b).to_string()
}

fn bytes(d: &Draw, len: usize) -> String {
    let out: Vec<u8> = d.0.iter().copied().cycle().take(len).collect();
    debug_assert!(unhex(&hex(&out)).is_some());
    hex(&out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::engine::Engine;

    const KEY: &[u8] = b"0123456789abcdef0123456789abcdef";

    fn col(ty: &str) -> Col {
        Col {
            name: "c".into(),
            data_type: ty.into(),
            ty: Ty::parse(Engine::Postgres, ty),
            pk: false,
            nullable: true,
            default: None,
            auto_increment: false,
        }
    }

    fn text(v: &str, kind: Kind, ty: &str, level: u8) -> String {
        match fake(KEY, &Cell::Text(v.into()), Some(kind), &col(ty), level) {
            Cell::Text(s) => s,
            other => panic!("not text: {other:?}"),
        }
    }

    #[test]
    fn the_same_value_is_stable_and_another_installation_differs() {
        let a = text("ada@byteshop.io", Kind::Email, "text", 0);
        assert_eq!(a, text("ada@byteshop.io", Kind::Email, "varchar(120)", 0));
        assert_ne!(a, text("bob@byteshop.io", Kind::Email, "text", 0));
        let other = fake(
            b"another key",
            &Cell::Text("ada@byteshop.io".into()),
            Some(Kind::Email),
            &col("text"),
            0,
        );
        assert_ne!(other, Cell::Text(a));
    }

    #[test]
    fn shapes() {
        let re = |p: &str| regex::Regex::new(p).unwrap();
        assert!(re(r"^user_[0-9a-z]{10}@example\.test$").is_match(&text(
            "a@b.co",
            Kind::Email,
            "text",
            0
        )));
        assert!(re(r"^\+00 555 \d{3} \d{3}$").is_match(&text("+1 2", Kind::Phone, "text", 0)));
        assert!(re(r"^[A-Z][a-z]+ [A-Z][a-z]+$").is_match(&text("Ada", Kind::Person, "text", 0)));
        assert!(re(r"^redacted_[0-9a-z]{10}$").is_match(&text("x", Kind::Secret, "text", 0)));
    }

    #[test]
    fn a_made_up_value_fits_its_column() {
        for kind in [Kind::Email, Kind::Phone, Kind::Person, Kind::Secret] {
            for max in 1..40 {
                for level in 0..=MAX_LEVEL {
                    let v = text("ada@byteshop.io", kind, &format!("varchar({max})"), level);
                    assert!(
                        !v.is_empty() && v.len() <= max,
                        "{kind:?} {max} {level}: {v}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_higher_level_separates_what_a_lower_one_joined() {
        let distinct = |level| {
            (0..3000)
                .map(|i| text(&format!("person {i}"), Kind::Person, "text", level))
                .collect::<std::collections::HashSet<_>>()
                .len()
        };
        assert!(distinct(0) <= 144);
        assert_eq!(distinct(2), 3000);
    }

    #[test]
    fn typed_columns_get_values_of_their_type() {
        let c =
            |v: &str, ty: &str| fake(KEY, &Cell::Text(v.into()), Some(Kind::Person), &col(ty), 0);
        let Cell::Text(d) = c("1990-05-04", "date") else {
            panic!()
        };
        assert!(chrono::NaiveDate::parse_from_str(&d, "%Y-%m-%d").is_ok());
        let Cell::Text(u) = c("x", "uuid") else {
            panic!()
        };
        assert!(uuid::Uuid::parse_str(&u).is_ok());
        for n in ["2147483647", "-32768", "0.50", "9", "1.5e+20"] {
            let Cell::Num(out) = fake(KEY, &Cell::Num(n.into()), None, &col("integer"), 0) else {
                panic!()
            };
            assert_eq!(out.len(), n.len());
            assert!(out.parse::<f64>().unwrap().abs() <= n.parse::<f64>().unwrap().abs() * 2.0);
            if n == "2147483647" {
                assert!(out.parse::<i32>().is_ok());
            }
        }
    }

    #[test]
    fn null_and_empty_stay() {
        assert_eq!(
            fake(KEY, &Cell::Null, Some(Kind::Email), &col("text"), 0),
            Cell::Null
        );
        let empty = Cell::Text(String::new());
        assert_eq!(fake(KEY, &empty, Some(Kind::Email), &col("text"), 0), empty);
    }
}
