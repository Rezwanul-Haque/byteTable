//! The change history for document stores — DynamoDB items now, MongoDB
//! documents next. Pure; no IO.
//!
//! An item is a JSON object. To reuse the SQL history's model unchanged (the
//! check, its verdicts, the previews), each item is flattened into a `Change`:
//! the key attributes first, then every other top-level attribute, a missing
//! one reading as null; nested maps / lists stay whole and compare by their
//! JSON (key order does not matter — `serde_json` keeps objects sorted). The
//! item itself is kept too (`before_doc` / `after_doc`): undo writes THAT back,
//! so an attribute that was absent stays absent and every type survives.
//!
//! Undo is a write with a condition, so the server — not a re-read — decides
//! whether the item is still what the user reviewed (`DocOp`, `Expect`).

use serde_json::{Map, Value};

use super::{same, Change, Kind, Rows};

/// A top-level attribute's value, or null when the item lacks it.
fn attr(item: Option<&Value>, name: &str) -> Value {
    item.and_then(|v| v.get(name))
        .cloned()
        .unwrap_or(Value::Null)
}

/// Whether two items differ in `name` — present vs absent counts, even when the
/// present value is null.
fn differs(before: &Value, after: &Value, name: &str) -> bool {
    match (before.get(name), after.get(name)) {
        (None, None) => false,
        (Some(a), Some(b)) => !same(a, b),
        _ => true,
    }
}

/// The attribute names of some items: the key first, then the rest in the
/// order first seen.
fn columns_of(pk: &[String], items: &[&Value]) -> Vec<String> {
    let mut cols: Vec<String> = pk.to_vec();
    for item in items {
        if let Some(obj) = item.as_object() {
            for k in obj.keys() {
                if !cols.contains(k) {
                    cols.push(k.clone());
                }
            }
        }
    }
    cols
}

/// One item's change, from its state before and after a write. `None` when
/// nothing changed (no item either side, or the same item both sides).
pub fn doc_change(
    schema: &str,
    table: &str,
    pk: &[String],
    before: Option<&Value>,
    after: Option<&Value>,
) -> Option<Change> {
    let either = after.or(before)?;
    let kind = match (before, after) {
        (None, Some(_)) => Kind::Insert,
        (Some(_), None) => Kind::Delete,
        _ => Kind::Update,
    };
    let both: Vec<&Value> = before.into_iter().chain(after).collect();
    let columns = columns_of(pk, &both);
    let cols: Vec<String> = match (before, after) {
        (Some(b), Some(a)) => columns
            .iter()
            .filter(|c| differs(b, a, c))
            .cloned()
            .collect(),
        _ => Vec::new(),
    };
    if kind == Kind::Update && cols.is_empty() {
        return None;
    }
    let row =
        |item: Option<&Value>| item.map(|v| columns.iter().map(|c| attr(Some(v), c)).collect());
    Some(Change {
        schema: schema.into(),
        table: table.into(),
        pk: pk.to_vec(),
        key: pk.iter().map(|k| attr(Some(either), k)).collect(),
        kind,
        before: row(before),
        after: row(after),
        columns,
        cols,
        before_doc: before.cloned(),
        after_doc: after.cloned(),
    })
}

/// Items as they are now, as the rows the shared `check` reads.
pub fn doc_rows(pk: &[String], items: &[Value]) -> Rows {
    let refs: Vec<&Value> = items.iter().collect();
    let columns = columns_of(pk, &refs);
    let rows = items
        .iter()
        .map(|item| columns.iter().map(|c| attr(Some(item), c)).collect())
        .collect();
    Rows { columns, rows }
}

/// The key of a change's item, as the JSON object a GetItem / DeleteItem takes.
pub fn key_object(c: &Change) -> Value {
    let mut m = Map::new();
    for (name, value) in c.pk.iter().zip(&c.key) {
        m.insert(name.clone(), value.clone());
    }
    Value::Object(m)
}

/// What the item must look like for an undo's write to go ahead.
#[derive(Debug, Clone, PartialEq)]
pub enum Expect {
    /// No item with this key: it was deleted, and nothing has taken its place.
    Absent,
    /// The item exists and these attributes hold these values; `None` = the
    /// attribute must be absent.
    Holds(Vec<(String, Option<Value>)>),
}

/// One undo write.
#[derive(Debug, Clone, PartialEq)]
pub enum DocOp {
    /// Write this whole item back.
    Put {
        table: String,
        item: Value,
        expect: Expect,
    },
    /// Remove the item with this key.
    Delete {
        table: String,
        key: Value,
        expect: Expect,
    },
}

/// The attributes of `doc` named in `names`, as an `Expect::Holds`.
fn holds(doc: Option<&Value>, names: &[String]) -> Expect {
    Expect::Holds(
        names
            .iter()
            .map(|n| (n.clone(), doc.and_then(|d| d.get(n)).cloned()))
            .collect(),
    )
}

/// The write that puts `c` back (pass a flipped change for redo), with the
/// condition that keeps it from overwriting anything changed since:
///
/// - an insert is deleted only while the item is still exactly as added;
/// - an update is reverted only while the attributes it changed still hold the
///   values it left (a later edit to OTHER attributes does not block it — the
///   same rule as the SQL check);
/// - a delete is re-created only while no item has taken its key.
///
/// `None` when the change has no whole item to write back (recorded without
/// one), which the caller treats as not undoable.
pub fn undo_op(c: &Change) -> Option<DocOp> {
    match c.kind {
        Kind::Insert => {
            let after = c.after_doc.as_ref()?;
            let names: Vec<String> = after.as_object()?.keys().cloned().collect();
            Some(DocOp::Delete {
                table: c.table.clone(),
                key: key_object(c),
                expect: holds(Some(after), &names),
            })
        }
        Kind::Update => Some(DocOp::Put {
            table: c.table.clone(),
            item: c.before_doc.clone()?,
            expect: holds(c.after_doc.as_ref(), &c.cols),
        }),
        Kind::Delete => Some(DocOp::Put {
            table: c.table.clone(),
            item: c.before_doc.clone()?,
            expect: Expect::Absent,
        }),
    }
}

/// The write as the review shows it, one line: `DeleteItem Orders {"PK":…}` /
/// `PutItem Orders {…}`.
pub fn op_text(op: &DocOp) -> String {
    match op {
        DocOp::Put { table, item, .. } => format!("PutItem {table} {item}"),
        DocOp::Delete { table, key, .. } => format!("DeleteItem {table} {key}"),
    }
}

/// The write as MongoDB's review shows it, in mongosh's words:
/// `db.orders.insertOne({…})`, `db.orders.replaceOne({"_id":…}, {…})`,
/// `db.orders.deleteOne({"_id":…})`.
pub fn mongo_op_text(op: &DocOp, id: &Value) -> String {
    match op {
        DocOp::Put {
            table,
            item,
            expect: Expect::Absent,
        } => format!("db.{table}.insertOne({item})"),
        DocOp::Put { table, item, .. } => {
            format!("db.{table}.replaceOne({{\"_id\":{id}}}, {item})")
        }
        DocOp::Delete { table, .. } => format!("db.{table}.deleteOne({{\"_id\":{id}}})"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::change_history::domain::{check, flip, Current, Entry, Source, State};
    use serde_json::json;

    fn pk() -> Vec<String> {
        vec!["PK".into(), "SK".into()]
    }

    #[test]
    fn an_edit_records_only_the_attributes_it_changed_key_first() {
        let before = json!({"status": "PENDING", "PK": "U#1", "SK": "O#1", "total": 10});
        let after = json!({"status": "PAID", "PK": "U#1", "SK": "O#1", "total": 10, "paidAt": "t"});
        let c = doc_change("", "Orders", &pk(), Some(&before), Some(&after)).unwrap();
        assert_eq!(c.kind, Kind::Update);
        assert_eq!(&c.columns[..2], &["PK".to_string(), "SK".to_string()]);
        assert_eq!(c.key, vec![json!("U#1"), json!("O#1")]);
        let mut changed = c.cols.clone();
        changed.sort();
        assert_eq!(changed, vec!["paidAt".to_string(), "status".to_string()]);
        assert_eq!(c.before_doc, Some(before));
    }

    #[test]
    fn an_unchanged_write_records_nothing_and_nested_order_does_not_matter() {
        let a = json!({"PK": "a", "SK": "b", "m": {"x": 1, "y": 2}});
        let b = json!({"SK": "b", "m": {"y": 2, "x": 1}, "PK": "a"});
        assert!(doc_change("", "T", &pk(), Some(&a), Some(&b)).is_none());
    }

    #[test]
    fn adding_an_attribute_that_holds_null_is_a_change() {
        let a = json!({"PK": "a", "SK": "b"});
        let b = json!({"PK": "a", "SK": "b", "note": null});
        assert_eq!(
            doc_change("", "T", &pk(), Some(&a), Some(&b)).unwrap().cols,
            vec!["note"]
        );
    }

    #[test]
    fn undoing_an_add_deletes_it_only_while_it_is_exactly_as_added() {
        let item = json!({"PK": "a", "SK": "b", "n": 1});
        let c = doc_change("", "T", &pk(), None, Some(&item)).unwrap();
        let DocOp::Delete { key, expect, .. } = undo_op(&c).unwrap() else {
            panic!("insert undoes as a delete");
        };
        assert_eq!(key, json!({"PK": "a", "SK": "b"}));
        let Expect::Holds(h) = expect else { panic!() };
        assert!(h.contains(&("n".to_string(), Some(json!(1)))));
    }

    #[test]
    fn undoing_an_edit_writes_the_old_item_while_the_edited_attributes_hold() {
        let before = json!({"PK": "a", "SK": "b", "s": "old"});
        let after = json!({"PK": "a", "SK": "b", "s": "new", "added": true});
        let c = doc_change("", "T", &pk(), Some(&before), Some(&after)).unwrap();
        let DocOp::Put { item, expect, .. } = undo_op(&c).unwrap() else {
            panic!()
        };
        // The OLD item, whole — `added` is not in it, so it goes away.
        assert_eq!(item, before);
        let Expect::Holds(mut h) = expect else {
            panic!()
        };
        h.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(
            h,
            vec![
                ("added".to_string(), Some(json!(true))),
                ("s".to_string(), Some(json!("new"))),
            ]
        );
    }

    #[test]
    fn undoing_a_delete_recreates_it_only_while_the_key_is_free() {
        let before = json!({"PK": "a", "SK": "b"});
        let c = doc_change("", "T", &pk(), Some(&before), None).unwrap();
        assert_eq!(
            undo_op(&c),
            Some(DocOp::Put {
                table: "T".into(),
                item: before,
                expect: Expect::Absent
            })
        );
    }

    #[test]
    fn redo_of_an_edit_writes_the_new_item_while_the_old_values_hold() {
        let before = json!({"PK": "a", "SK": "b", "s": "old"});
        let after = json!({"PK": "a", "SK": "b", "s": "new"});
        let c = doc_change("", "T", &pk(), Some(&before), Some(&after)).unwrap();
        let DocOp::Put { item, expect, .. } = undo_op(&flip(&c)).unwrap() else {
            panic!()
        };
        assert_eq!(item, after);
        assert_eq!(
            expect,
            Expect::Holds(vec![("s".into(), Some(json!("old")))])
        );
    }

    #[test]
    fn the_shared_check_reads_items_through_doc_rows() {
        let before = json!({"PK": "a", "SK": "b", "s": "old"});
        let after = json!({"PK": "a", "SK": "b", "s": "new"});
        let c = doc_change("", "T", &pk(), Some(&before), Some(&after)).unwrap();
        let entry = Entry {
            id: "e".into(),
            connection_id: "c".into(),
            at: 0,
            source: Source::Grid,
            schema_name: String::new(),
            sql: String::new(),
            verb: String::new(),
            changes: vec![c],
            rows: Some(1),
            cant: None,
            limit: None,
            tables: vec!["T".into()],
            side_effects: false,
            undone: Vec::new(),
            history: Vec::new(),
        };
        let mut current = Current::new();
        // Still as edited: OK to undo.
        current.insert(
            (String::new(), "T".into()),
            Some(doc_rows(&pk(), std::slice::from_ref(&after))),
        );
        assert_eq!(check(&entry, &current, false)[0].state, State::Ok);
        // Edited again since: a conflict.
        let again = json!({"PK": "a", "SK": "b", "s": "newer"});
        current.insert((String::new(), "T".into()), Some(doc_rows(&pk(), &[again])));
        assert_eq!(check(&entry, &current, false)[0].state, State::Conflict);
        // Gone: a conflict too (row gone).
        current.insert((String::new(), "T".into()), Some(doc_rows(&pk(), &[])));
        assert_eq!(check(&entry, &current, false)[0].state, State::Conflict);
    }

    #[test]
    fn mongo_review_lines_read_as_mongosh() {
        let id = json!({"$oid": "abc"});
        let pk = vec!["_id".to_string()];
        let doc = json!({"_id": {"$oid": "abc"}, "s": 1});
        let del = doc_change("shop", "orders", &pk, Some(&doc), None).unwrap();
        assert_eq!(
            mongo_op_text(&undo_op(&del).unwrap(), &id),
            r#"db.orders.insertOne({"_id":{"$oid":"abc"},"s":1})"#
        );
        let add = doc_change("shop", "orders", &pk, None, Some(&doc)).unwrap();
        assert_eq!(
            mongo_op_text(&undo_op(&add).unwrap(), &id),
            r#"db.orders.deleteOne({"_id":{"$oid":"abc"}})"#
        );
        let edited = json!({"_id": {"$oid": "abc"}, "s": 2});
        let upd = doc_change("shop", "orders", &pk, Some(&doc), Some(&edited)).unwrap();
        assert!(mongo_op_text(&undo_op(&upd).unwrap(), &id)
            .starts_with(r#"db.orders.replaceOne({"_id":{"$oid":"abc"}}, "#));
    }

    #[test]
    fn the_review_line_names_the_operation_and_table() {
        let op = DocOp::Delete {
            table: "Orders".into(),
            key: json!({"PK": "a"}),
            expect: Expect::Absent,
        };
        assert_eq!(op_text(&op), r#"DeleteItem Orders {"PK":"a"}"#);
    }
}
