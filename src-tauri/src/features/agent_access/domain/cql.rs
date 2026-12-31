//! Bounding a CQL `SELECT` before it reaches Cassandra.
//!
//! The shared CQL runner reads a result unpaged, which is fine for a person at
//! a prompt and not for an agent: `SELECT * FROM events` would pull the whole
//! table into memory before the row cap applied. So the cap goes into the
//! statement itself, as its `LIMIT`.
//!
//! The scan knows CQL's quoting and nothing more. Comments and `$$` strings
//! are refused rather than understood: a `LIMIT` hidden in one would read as a
//! bound that Cassandra never sees.

/// One word outside quotes, with where it sits and how deeply nested it is.
struct Word {
    text: String,
    start: usize,
    end: usize,
    depth: usize,
}

fn scan(cql: &str) -> Result<Vec<Word>, String> {
    let bytes = cql.as_bytes();
    let mut words = Vec::new();
    let mut depth = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        let c = bytes[i];
        let next = bytes.get(i + 1).copied();
        match c {
            b'\'' | b'"' => {
                i += 1;
                loop {
                    match bytes.get(i) {
                        None => return Err("A quoted value in this statement never ends.".into()),
                        Some(b) if *b == c && bytes.get(i + 1) == Some(&c) => i += 2,
                        Some(b) if *b == c => break,
                        Some(_) => i += 1,
                    }
                }
                i += 1;
            }
            b'-' if next == Some(b'-') => return Err(NO_COMMENTS.into()),
            b'/' if matches!(next, Some(b'/' | b'*')) => return Err(NO_COMMENTS.into()),
            b'$' if next == Some(b'$') => return Err(NO_COMMENTS.into()),
            b'(' | b'[' | b'{' => {
                depth += 1;
                i += 1;
            }
            b')' | b']' | b'}' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            _ if c.is_ascii_alphanumeric() || c == b'_' || c >= 0x80 => {
                let start = i;
                while i < bytes.len()
                    && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] >= 0x80)
                {
                    i += 1;
                }
                words.push(Word {
                    text: cql[start..i].to_ascii_lowercase(),
                    start,
                    end: i,
                    depth,
                });
            }
            _ => i += 1,
        }
    }
    Ok(words)
}

const NO_COMMENTS: &str = "Send the CQL statement without comments or $$ strings.";

/// The statement with its `LIMIT` at most `max`, added when there is none, and
/// its table named in `keyspace` when it names no keyspace itself.
///
/// `Err` is a sentence for the agent.
pub fn bounded(cql: &str, keyspace: Option<&str>, max: usize) -> Result<String, String> {
    let cql = cql.trim().trim_end_matches(';').trim_end();
    let words = scan(cql)?;
    let top: Vec<&Word> = words.iter().filter(|w| w.depth == 0).collect();

    // Edits by position, applied last to first so offsets stay true.
    let mut edits: Vec<(usize, usize, String)> = Vec::new();

    let from = top
        .iter()
        .find(|w| w.text == "from")
        .ok_or("This statement reads from no table.")?;
    let at = from.end + cql[from.end..].len() - cql[from.end..].trim_start().len();
    let (first, dotted) = table_path(&cql[at..]);
    let named = if dotted {
        Some(first.as_str())
    } else {
        keyspace
    };
    // `system_auth` holds every role's password hash, and none of the system
    // keyspaces is listed by search.
    if named.is_some_and(|k| k.to_ascii_lowercase().starts_with("system")) {
        return Err("Cassandra's system keyspaces are not available to agents.".into());
    }
    if let (false, Some(keyspace)) = (dotted, keyspace) {
        edits.push((at, at, format!("\"{}\".", keyspace.replace('"', "\"\""))));
    }

    let limit = top
        .iter()
        .enumerate()
        .find(|(i, w)| w.text == "limit" && !(*i > 0 && top[i - 1].text == "partition"));
    match limit {
        Some((i, word)) => {
            let value = top
                .get(i + 1)
                .filter(|w| cql[word.end..w.start].trim().is_empty());
            let n = value
                .and_then(|w| w.text.parse::<u64>().ok())
                .ok_or("LIMIT needs a number.")?;
            if n > max as u64 {
                let value = value.expect("parsed above");
                edits.push((value.start, value.end, max.to_string()));
            }
        }
        None => {
            // `ALLOW FILTERING` closes a statement; LIMIT goes before it.
            let at = top
                .windows(2)
                .find(|w| w[0].text == "allow" && w[1].text == "filtering")
                .map_or(cql.len(), |w| w[0].start);
            edits.push((at, at, format!(" LIMIT {max} ")));
        }
    }

    let mut out = cql.to_string();
    edits.sort_by_key(|(start, _, _)| std::cmp::Reverse(*start));
    for (start, end, text) in edits {
        out.replace_range(start..end, &text);
    }
    Ok(out.trim_end().to_string())
}

/// The first part of a table path, unquoted, and whether a dot follows it.
fn table_path(rest: &str) -> (String, bool) {
    let (name, after) = if let Some(quoted) = rest.strip_prefix('"') {
        let end = quoted.find('"').unwrap_or(quoted.len());
        (&quoted[..end], quoted.get(end + 1..).unwrap_or(""))
    } else {
        let end = rest
            .find(|c: char| !(c.is_alphanumeric() || c == '_'))
            .unwrap_or(rest.len());
        (&rest[..end], &rest[end..])
    };
    (name.to_string(), after.trim_start().starts_with('.'))
}

/// Why the heavy-query guard refuses a statement, judged from its text: there
/// is no plan to read, and these two shapes read a table end to end whatever
/// their `LIMIT` says.
pub fn heavy(cql: &str) -> Option<String> {
    let words = scan(cql).ok()?;
    let top: Vec<&Word> = words.iter().filter(|w| w.depth == 0).collect();
    let has = |text: &str| top.iter().any(|w| w.text == text);
    if top
        .windows(2)
        .any(|w| w[0].text == "allow" && w[1].text == "filtering")
    {
        return Some(
            "ALLOW FILTERING can read every partition of the table. Filter on the partition key \
             or an indexed column instead (search shows them)."
                .into(),
        );
    }
    let aggregate = top.iter().any(|w| {
        matches!(w.text.as_str(), "count" | "sum" | "avg" | "min" | "max")
            && cql[w.end..].trim_start().starts_with('(')
    });
    (aggregate && !has("where")).then(|| {
        "An aggregate without a WHERE reads the whole table. Restrict it to a partition key and \
         try again."
            .into()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_is_added_when_there_is_none() {
        assert_eq!(
            bounded("SELECT * FROM shop.users;", None, 11).unwrap(),
            "SELECT * FROM shop.users LIMIT 11"
        );
        assert_eq!(
            bounded(
                "SELECT * FROM shop.users WHERE a = 1 ALLOW FILTERING",
                None,
                11
            )
            .unwrap(),
            "SELECT * FROM shop.users WHERE a = 1  LIMIT 11 ALLOW FILTERING"
        );
    }

    #[test]
    fn a_larger_limit_is_lowered_and_a_smaller_one_kept() {
        assert_eq!(
            bounded("select * from s.t limit 900000", None, 11).unwrap(),
            "select * from s.t limit 11"
        );
        assert_eq!(
            bounded("select * from s.t limit 3", None, 11).unwrap(),
            "select * from s.t limit 3"
        );
        assert!(bounded("select * from s.t limit ?", None, 11).is_err());
    }

    #[test]
    fn a_per_partition_limit_is_not_a_limit() {
        assert_eq!(
            bounded("SELECT * FROM s.t PER PARTITION LIMIT 2", None, 11).unwrap(),
            "SELECT * FROM s.t PER PARTITION LIMIT 2 LIMIT 11"
        );
    }

    #[test]
    fn a_limit_inside_a_string_or_comment_does_not_count() {
        for (cql, bound) in [
            ("SELECT * FROM s.t WHERE a = 'x LIMIT 5'", true),
            ("SELECT * FROM s.t WHERE a = 'it''s LIMIT 5'", true),
            ("SELECT * FROM s.t WHERE a = ['x] LIMIT 5']", true),
            ("SELECT * FROM s.t // LIMIT 5", false),
            ("SELECT * FROM s.t -- LIMIT 5", false),
            ("SELECT * FROM s.t /* LIMIT 5 */", false),
            ("SELECT * FROM s.t WHERE a = $$ LIMIT 5 $$", false),
        ] {
            match bounded(cql, None, 11) {
                Ok(out) => assert!(bound && out.ends_with("LIMIT 11"), "{cql} -> {out}"),
                Err(_) => assert!(!bound, "{cql} was refused"),
            }
        }
    }

    #[test]
    fn a_bare_table_gets_the_keyspace() {
        assert_eq!(
            bounded("SELECT * FROM users LIMIT 1", Some("shop"), 11).unwrap(),
            "SELECT * FROM \"shop\".users LIMIT 1"
        );
        assert_eq!(
            bounded("SELECT * FROM \"Other\".users LIMIT 1", Some("shop"), 11).unwrap(),
            "SELECT * FROM \"Other\".users LIMIT 1"
        );
    }

    #[test]
    fn system_keyspaces_are_refused() {
        assert!(bounded("SELECT * FROM system_auth.roles", None, 11).is_err());
        assert!(bounded("SELECT * FROM \"system_auth\" . roles", None, 11).is_err());
        assert!(bounded("SELECT * FROM roles", Some("System_Auth"), 11).is_err());
    }

    #[test]
    fn full_reads_are_called_heavy() {
        assert!(heavy("SELECT * FROM t WHERE a = 1 ALLOW FILTERING").is_some());
        assert!(heavy("SELECT count(*) FROM t").is_some());
        assert!(heavy("SELECT count(*) FROM t WHERE id = 1").is_none());
        assert!(heavy("SELECT max, count FROM t").is_none());
        assert!(heavy("SELECT * FROM t WHERE a = 'allow filtering'").is_none());
    }
}
