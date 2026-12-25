//! Use-cases for the export slice (M15): build the CSV / SQL text for a table
//! or a whole schema, and write generated text to a user-chosen path.
//!
//! # Generation approach — application-layer paging (not a per-engine method)
//!
//! Export needs ALL rows, but the engine port has no "give me every row" call;
//! `fetch_rows` is page-limited (each adapter clamps to its `MAX_PAGE_ROWS`).
//! Rather than add a new per-engine streaming method to `EngineConnection`
//! (which would duplicate the SELECT/value-mapping logic three times), the
//! export use-cases page through the EXISTING `fetch_rows` in batches until the
//! table is exhausted, and read the `CREATE TABLE` DDL from `table_meta`. The
//! only engine-specific need left — quoting identifiers for the `INSERT`
//! statements — is satisfied by the small `EngineConnection::quote_identifier`
//! hook (double quotes for SQLite/Postgres, backticks for MySQL), so no engine
//! SQL leaks into this layer. Value→CSV/SQL formatting lives in `domain` as
//! pure helpers.
//!
//! # Schema portability — dumps name tables UNqualified
//!
//! A dump is meant to restore into a different schema than it came from, so both
//! the `CREATE TABLE` and the `INSERT`s name the table without its schema and
//! let the import session decide the destination (`execute_script` runs `USE` /
//! `SET search_path` first). Qualifying with the SOURCE schema would send the
//! rows back to the table they were read from — which surfaces as a duplicate-key
//! error instead of an import. `EngineConnection::dump_qualifies_schema` opts an
//! engine out where there is no session schema to point (MSSQL, ClickHouse).
//!
//! Perf/cap note (M15, documented backlog): the text is accumulated into one
//! `String` in memory. For very large tables this is a large allocation;
//! streaming straight to the destination file is a future enhancement. The
//! batch size below bounds peak row buffering, not the final string.

use std::collections::{HashMap, HashSet};

use crate::features::connections::application::{ConnectionHandleId, ConnectionManager};
use crate::shared::engine::{
    EngineConnection, FetchRowsRequest, ImportResult, ProgressCallback, TableMeta,
};
use crate::shared::error::AppError;

use super::domain::{csv_value, sql_value, ExportFormat, ExportScope};

/// Rows pulled per `fetch_rows` page during export. Each adapter clamps a
/// request to its own `MAX_PAGE_ROWS` (10k for SQLite); 1000 is comfortably
/// under every adapter's ceiling and keeps per-batch buffering small.
const EXPORT_BATCH_ROWS: u32 = 1000;

/// Generate the export text for one table in the chosen format.
pub async fn export_table(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
    schema: &str,
    table: &str,
    format: ExportFormat,
    // SQL only: structure-only / data-only / both. CSV is always data, so it
    // ignores the scope.
    scope: ExportScope,
    on_progress: ProgressCallback<'_>,
) -> Result<String, AppError> {
    let connection = manager.get_sql(handle).await?;
    match format {
        ExportFormat::Csv => {
            export_table_csv(connection.as_ref(), schema, table, on_progress).await
        }
        ExportFormat::Sql => {
            export_table_sql(connection.as_ref(), schema, table, scope, on_progress).await
        }
    }
}

/// Generate a SQL dump (DDL + data) for every base table in a schema,
/// separated by blank lines, under a header comment.
///
/// Tables are emitted in **foreign-key dependency order** (a referenced/parent
/// table before any table whose FK points at it), so the dump restores cleanly
/// into another tool/database without disabling FK checks. The order is a
/// topological sort of the in-schema FK graph (see [`topo_order`]); when a
/// circular reference makes a full ordering impossible, the tables in that
/// cycle fall back to listing order and the header notes that a restore of that
/// group may still need FK checks disabled.
pub async fn export_schema_sql(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
    schema: &str,
    scope: ExportScope,
    on_progress: ProgressCallback<'_>,
) -> Result<String, AppError> {
    let connection = manager.get_sql(handle).await?;
    let tables = connection.list_tables(schema).await?;
    let total = tables.len() as u64;
    let names: Vec<String> = tables.iter().map(|t| t.name.clone()).collect();

    // Fetch every table's meta up front: it supplies BOTH the FK edges used to
    // order the dump AND the DDL/columns each table's dump needs, so the
    // per-table generation below reuses it instead of re-querying `table_meta`.
    let mut metas: HashMap<String, TableMeta> = HashMap::with_capacity(names.len());
    for name in &names {
        metas.insert(name.clone(), connection.table_meta(schema, name).await?);
    }
    // A table depends on each in-schema table its foreign keys reference.
    let deps: HashMap<String, Vec<String>> = names
        .iter()
        .map(|name| {
            let refs = metas[name]
                .foreign_keys
                .iter()
                .map(|fk| fk.ref_table.clone())
                .collect();
            (name.clone(), refs)
        })
        .collect();
    let (ordered, had_cycle) = topo_order(&names, &deps);

    let contents = match scope {
        ExportScope::Schema => "structure only",
        ExportScope::Data => "data only",
        ExportScope::Both => "structure + data",
    };
    let mut out = String::new();
    out.push_str("-- ByteTable schema dump\n");
    out.push_str(&format!("-- schema: {schema}\n"));
    out.push_str(&format!("-- contents: {contents}\n"));
    out.push_str(&format!("-- {} tables\n", names.len()));
    if had_cycle {
        out.push_str(
            "-- NOTE: tables are ordered by foreign-key dependency where possible, but a \
             circular foreign-key reference was found; the tables in that cycle are dumped in \
             listing order, so a restore may need FK checks disabled.\n\n",
        );
    } else {
        out.push_str("-- tables ordered by foreign-key dependency (referenced tables first)\n\n");
    }

    // Progress is reported per table dumped (each table's own row paging uses a
    // no-op callback — the schema-level unit is tables).
    let noop = |_: u64, _: u64| {};
    for (index, name) in ordered.iter().enumerate() {
        if index > 0 {
            out.push('\n');
        }
        out.push_str(&format!("-- ===== Table: {name} =====\n"));
        let meta = &metas[name];
        let dump =
            export_table_sql_with_meta(connection.as_ref(), schema, name, meta, scope, &noop)
                .await?;
        out.push_str(&dump);
        if !dump.ends_with('\n') {
            out.push('\n');
        }
        on_progress(index as u64 + 1, total);
    }
    Ok(out)
}

/// Order `tables` so a referenced (parent) table is emitted before any table
/// whose foreign keys point at it — a stable topological sort (Kahn's, with
/// listing order as the tiebreaker). `deps[t]` lists the tables `t` references;
/// references to itself or to tables outside `tables` are ignored, and multiple
/// FKs to the same parent count once.
///
/// Returns the ordering plus whether a cycle was detected. On a cycle the nodes
/// that cannot be ordered are appended in listing order (their relative FK order
/// can't be honoured), and the caller notes that a restore may need FK checks
/// disabled.
fn topo_order(tables: &[String], deps: &HashMap<String, Vec<String>>) -> (Vec<String>, bool) {
    let present: HashSet<&str> = tables.iter().map(String::as_str).collect();

    // indegree[t] = number of distinct in-set, non-self parents t depends on;
    // children[p] = tables that depend on p (edges to decrement as p is emitted).
    let mut indegree: HashMap<&str, usize> = tables.iter().map(|t| (t.as_str(), 0)).collect();
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for table in tables {
        let mut parents: HashSet<&str> = HashSet::new();
        for parent in deps.get(table).map(Vec::as_slice).unwrap_or(&[]) {
            let parent = parent.as_str();
            if parent == table.as_str() || !present.contains(parent) || !parents.insert(parent) {
                continue;
            }
            *indegree.get_mut(table.as_str()).expect("seeded") += 1;
            children.entry(parent).or_default().push(table.as_str());
        }
    }

    let mut order: Vec<String> = Vec::with_capacity(tables.len());
    let mut emitted: HashSet<&str> = HashSet::new();
    // Repeatedly take the first listing-order table with no unmet dependency.
    // O(n^2), but schema table counts are small and this keeps the output
    // deterministic and as close to listing order as the FK graph allows.
    while let Some(next) = tables
        .iter()
        .map(String::as_str)
        .find(|t| !emitted.contains(t) && indegree[t] == 0)
    {
        order.push(next.to_string());
        emitted.insert(next);
        for child in children.get(next).map(Vec::as_slice).unwrap_or(&[]) {
            *indegree.get_mut(child).expect("seeded") -= 1;
        }
    }

    let had_cycle = order.len() < tables.len();
    if had_cycle {
        // Append the cyclic remainder in listing order.
        for table in tables {
            if !emitted.contains(table.as_str()) {
                order.push(table.clone());
            }
        }
    }
    (order, had_cycle)
}

/// Write generated export text to a user-chosen path (create/truncate). The
/// path comes from the native save dialog, so the user's choice is the consent
/// — no scope check (mirrors `schema_map::diagram_export`). Any IO failure
/// surfaces a §5 human sentence naming the path.
pub fn export_save(path: &str, contents: &str) -> Result<(), AppError> {
    std::fs::write(path, contents)
        .map_err(|err| AppError::Io(format!("Could not write {path}: {err}")))
}

/// Write BINARY export bytes, handed over IPC as base64, to a user-chosen path.
///
/// The text sibling above covers everything the app generates itself (CSV, SQL,
/// SVG). This one exists for an export that is already rasterized in the
/// renderer — the M37 brainstorm board serializes its HTML canvas to a PNG data
/// URL, so there is nothing left for the backend to render, only bytes to place.
/// (Contrast `schema_map::diagram_export`, which receives SVG text and
/// rasterizes it here with resvg.)
///
/// Base64 rather than a JSON array of numbers: ~1.33× the raw size instead of
/// ~10×. A malformed payload is a §5 error rather than a silently truncated
/// file — half a PNG looks like a corrupt disk, not like a bad request.
pub fn export_save_bytes(path: &str, base64: &str) -> Result<(), AppError> {
    use base64::Engine as _;

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64.as_bytes())
        .map_err(|err| {
            AppError::Serialization(format!("Export image data could not be decoded: {err}"))
        })?;
    std::fs::write(path, &bytes)
        .map_err(|err| AppError::Io(format!("Could not write {path}: {err}")))
}

/// Overwrite an EXISTING file the user is editing (the M35 data-file editor's
/// save), durably: write a sibling temp file, flush it to disk, then rename it
/// over the target.
///
/// `export_save`'s plain create/truncate is fine for writing a NEW export, but
/// not for a file the user already has: a crash or a full disk between truncate
/// and write leaves them with a truncated or half-written source file. Rename
/// is atomic on every platform we ship, so the target is either the old bytes
/// or the new ones and never a mix.
///
/// The temp file is created beside the target (not in the system temp dir) so
/// the rename stays within one filesystem — across devices it would fail, or
/// silently degrade to a copy.
///
/// When `backup` is set, the previous contents are kept alongside as
/// `<name>.bak` before the rename.
pub fn save_text_file_atomic(path: &str, contents: &str, backup: bool) -> Result<(), AppError> {
    use std::io::Write;

    let target = std::path::Path::new(path);
    let dir = target.parent().unwrap_or_else(|| std::path::Path::new("."));
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data-file");

    if backup && target.exists() {
        let bak = dir.join(format!("{name}.bak"));
        std::fs::copy(target, &bak).map_err(|err| {
            AppError::Io(format!(
                "Could not back up {path} to {}: {err}",
                bak.display()
            ))
        })?;
    }

    let tmp = dir.join(format!(".{name}.bytetable-tmp"));
    // Scoped so the handle is closed before the rename — Windows refuses to
    // replace a file that is still open.
    {
        let mut file = std::fs::File::create(&tmp).map_err(|err| {
            AppError::Io(format!(
                "Could not write near {path}: {err} ({})",
                tmp.display()
            ))
        })?;
        file.write_all(contents.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|err| {
                // Do not leave the scratch file behind on a failed write.
                let _ = std::fs::remove_file(&tmp);
                AppError::Io(format!("Could not write {path}: {err}"))
            })?;
    }

    std::fs::rename(&tmp, target).map_err(|err| {
        let _ = std::fs::remove_file(&tmp);
        AppError::Io(format!("Could not save {path}: {err}"))
    })
}

/// Read a user-picked text file (CSV or `.sql`) into a `String` for the
/// renderer to preview/parse. The `path` comes from the native open dialog, so
/// the user's choice is the consent — no scope check (mirrors `export_save`'s
/// path handling). A missing / unreadable file is a §5 IO error naming the
/// path (the same shape `import_sql`'s read used).
pub fn read_text_file(path: &str) -> Result<String, AppError> {
    std::fs::read_to_string(path)
        .map_err(|err| AppError::Io(format!("Could not read {path}: {err}")))
}

/// Run a multi-statement SQL script given as TEXT (not a file path) into
/// `schema` via the engine's `execute_script`. This is the in-memory
/// counterpart of `import_sql`: the renderer can hand over generated SQL (e.g.
/// `INSERT`s built from a parsed CSV) without round-tripping through a temp
/// file. Engine-aware atomicity is the engine's (atomic for SQLite/Postgres,
/// non-atomic for MySQL — see `EngineConnection::execute_script`); any SQL
/// failure surfaces its §5 message. Returns the number of statements executed.
pub async fn execute_script_text(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
    schema: &str,
    sql: &str,
    on_progress: ProgressCallback<'_>,
) -> Result<ImportResult, AppError> {
    let connection = manager.get_sql(handle).await?;
    connection.execute_script(schema, sql, on_progress).await
}

/// Import a `.sql` dump: read the file at `path` (the path comes from the
/// renderer's native open dialog, so the user's choice is the consent — no
/// scope check, mirroring `export_save`'s write side), then run the whole
/// multi-statement script into `schema` via the engine's `execute_script`.
///
/// Composed from `read_text_file` + `execute_script_text` so the file-path
/// import and the text import share one code path. The read is the I/O
/// counterpart of `export_save`'s write: a missing / unreadable file is a §5 IO
/// error naming the path. The script itself runs engine-aware (atomic for
/// SQLite/Postgres, non-atomic for MySQL — see
/// `EngineConnection::execute_script`); any SQL failure surfaces its §5 message.
/// Returns the number of statements executed.
pub async fn import_sql(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
    schema: &str,
    path: &str,
    on_progress: ProgressCallback<'_>,
) -> Result<ImportResult, AppError> {
    let contents = read_text_file(path)?;
    execute_script_text(manager, handle, schema, &contents, on_progress).await
}

// ---------------------------------------------------------------------------
// CSV / SQL generation (engine-agnostic; pages via fetch_rows)
// ---------------------------------------------------------------------------

/// CSV: a header row of column names, then one line per row, every field
/// formatted by `csv_value` (the prototype's `csvVal`). Lines are joined by
/// `\n`, matching `toCSV`.
async fn export_table_csv(
    connection: &dyn EngineConnection,
    schema: &str,
    table: &str,
    on_progress: ProgressCallback<'_>,
) -> Result<String, AppError> {
    // First page also gives us the column metadata for the header. An unknown
    // schema/table surfaces here as the adapter's §5 error.
    let first = fetch_page(connection, schema, table, 0).await?;
    let columns: Vec<String> = first.columns.iter().map(|c| c.name.clone()).collect();
    // Total rows for the progress denominator (best-effort; `null` → use the
    // running count so the bar still completes).
    let total = first.total_rows;

    let mut lines: Vec<String> = Vec::new();
    lines.push(
        columns
            .iter()
            .map(|name| csv_value(&serde_json::Value::String(name.clone())))
            .collect::<Vec<_>>()
            .join(","),
    );

    let mut offset = 0u64;
    let mut written = 0u64;
    let mut page = first;
    loop {
        for row in &page.rows {
            lines.push(row.iter().map(csv_value).collect::<Vec<_>>().join(","));
        }
        written += page.rows.len() as u64;
        on_progress(written, total.unwrap_or(written));
        let fetched = page.rows.len() as u64;
        if fetched < u64::from(EXPORT_BATCH_ROWS) {
            break; // last (short) page
        }
        offset += fetched;
        page = fetch_page(connection, schema, table, offset).await?;
        if page.rows.is_empty() {
            break;
        }
    }

    Ok(lines.join("\n"))
}

/// SQL: the table's `CREATE TABLE` DDL (from `table_meta.ddl`) followed by one
/// `INSERT INTO "schema"."table" (cols) VALUES (...);` per row, every value
/// formatted by `sql_value` (the prototype's `sqlVal`). Identifiers are quoted
/// per engine via `connection.quote_identifier`.
async fn export_table_sql(
    connection: &dyn EngineConnection,
    schema: &str,
    table: &str,
    scope: ExportScope,
    on_progress: ProgressCallback<'_>,
) -> Result<String, AppError> {
    // table_meta validates existence (§5) and supplies the DDL + column order.
    let meta = connection.table_meta(schema, table).await?;
    export_table_sql_with_meta(connection, schema, table, &meta, scope, on_progress).await
}

/// The body of [`export_table_sql`] against an ALREADY-fetched `meta`. The
/// schema dump prefetches every table's meta (to order tables by FK
/// dependency) and reuses it here, so the per-table dump does not re-query
/// `table_meta`.
async fn export_table_sql_with_meta(
    connection: &dyn EngineConnection,
    schema: &str,
    table: &str,
    meta: &TableMeta,
    scope: ExportScope,
    on_progress: ProgressCallback<'_>,
) -> Result<String, AppError> {
    let columns: Vec<String> = meta.columns.iter().map(|c| c.name.clone()).collect();
    // Per-column "is binary" flags: binary columns export as an engine hex
    // literal (X'..' / bytea) so they round-trip, instead of a quoted string.
    let binary_cols: Vec<bool> = meta
        .columns
        .iter()
        .map(|c| crate::shared::engine::is_binary_type(&c.data_type))
        .collect();

    // How the dump names this table. Unqualified by default so the dump can be
    // re-imported into ANY schema — `execute_script` points the import session
    // at the target first (MySQL `USE`, Postgres `search_path`), and a
    // schema-qualified name would ignore that and write back into the source
    // schema (a duplicate-key error, not an import). Engines with no
    // session-schema mechanism keep the qualified form — see
    // `EngineConnection::dump_qualifies_schema`.
    let quoted_table = connection.quote_identifier(table);
    let target = if connection.dump_qualifies_schema() {
        format!("{}.{}", connection.quote_identifier(schema), quoted_table)
    } else {
        quoted_table.clone()
    };
    let quoted_cols = columns
        .iter()
        .map(|c| connection.quote_identifier(c))
        .collect::<Vec<_>>()
        .join(", ");

    let mut out = String::new();

    // --- structure (DDL) — emitted for Schema / Both ---
    if scope.includes_schema() {
        match &meta.ddl {
            Some(ddl) => {
                // The `CREATE TABLE` has to agree with the INSERTs about where
                // the table lives, or the dump creates it in the target schema
                // and then fills the source one. SQLite/MySQL report the DDL
                // verbatim and unqualified already; Postgres assembles
                // `CREATE TABLE "schema"."table"`, so drop that prefix when this
                // engine's dumps are meant to be schema-portable.
                let ddl = if connection.dump_qualifies_schema() {
                    ddl.clone()
                } else {
                    unqualify_create(ddl, schema, table, connection)
                };
                out.push_str(&ddl);
                // Terminate the CREATE statement so the dump is a valid,
                // re-importable multi-statement script. Engines report the DDL
                // verbatim WITHOUT a trailing `;` (SQLite's `sqlite_schema.sql`,
                // MySQL's `SHOW CREATE TABLE`); Postgres's assembled DDL already
                // ends `);`. Append `;` only when the DDL does not already end
                // with one — so `import_sql` (and any external psql/sqlite3
                // restore) does not glue the first INSERT onto the CREATE.
                if !ddl.trim_end().ends_with(';') {
                    out.push(';');
                }
                if !out.ends_with('\n') {
                    out.push('\n');
                }
            }
            None => out.push_str(&format!("-- (no DDL available for {target})\n")),
        }
        out.push('\n');
    }

    // --- data (INSERTs) — emitted for Data / Both ---
    if scope.includes_data() {
        let mut wrote_any = false;
        let mut offset = 0u64;
        let mut written = 0u64;
        let mut total: Option<u64> = None;
        loop {
            let page = fetch_page(connection, schema, table, offset).await?;
            if total.is_none() {
                total = page.total_rows;
            }
            if page.rows.is_empty() {
                break;
            }
            for row in &page.rows {
                let values = row
                    .iter()
                    .enumerate()
                    .map(|(i, v)| {
                        if binary_cols.get(i).copied().unwrap_or(false) {
                            binary_sql_value(connection, v)
                        } else {
                            sql_value(v, &|s| connection.string_literal(s))
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                out.push_str(&format!(
                    "INSERT INTO {target} ({quoted_cols}) VALUES ({values});\n"
                ));
                wrote_any = true;
            }
            written += page.rows.len() as u64;
            on_progress(written, total.unwrap_or(written));
            let fetched = page.rows.len() as u64;
            if fetched < u64::from(EXPORT_BATCH_ROWS) {
                break;
            }
            offset += fetched;
        }
        if !wrote_any {
            out.push_str("-- (no rows)\n");
        }
    }

    Ok(out.trim_end().to_string() + "\n")
}

/// Drop the source schema from a `CREATE TABLE`'s table name so the statement
/// lands wherever the import session points (see
/// [`EngineConnection::dump_qualifies_schema`]). Postgres assembles
/// `CREATE TABLE "public"."users" (…)`; this rewrites it to
/// `CREATE TABLE "users" (…)`. SQLite/MySQL report the DDL unqualified already,
/// so they pass through untouched.
///
/// Deliberately conservative: it replaces the FIRST `schema.table` occurrence,
/// and only when that occurrence sits in the statement's header (before the
/// column list's opening parenthesis). Anything else — a schema name inside the
/// body, a DDL shape we do not recognise — is left exactly as the engine
/// reported it. Both the engine-quoted and the bare spelling of the prefix are
/// accepted, since an engine may or may not quote what it reports.
fn unqualify_create(
    ddl: &str,
    schema: &str,
    table: &str,
    connection: &dyn EngineConnection,
) -> String {
    let quoted_schema = connection.quote_identifier(schema);
    let quoted_table = connection.quote_identifier(table);
    let header_end = ddl.find('(').unwrap_or(ddl.len());
    // Longest spellings first so a quoted prefix is never half-matched.
    let candidates = [
        format!("{quoted_schema}.{quoted_table}"),
        format!("{quoted_schema}.{table}"),
        format!("{schema}.{quoted_table}"),
        format!("{schema}.{table}"),
    ];
    for prefix in &candidates {
        if let Some(at) = ddl.find(prefix.as_str()) {
            if at < header_end {
                return format!("{}{quoted_table}{}", &ddl[..at], &ddl[at + prefix.len()..]);
            }
        }
    }
    ddl.to_string()
}

/// Render one cell of a binary column for the SQL dump. A `0x`-hex value (from
/// `binary_to_json`) becomes an engine binary literal (`X'..'` / bytea) so it
/// round-trips; NULL stays NULL. A large-blob placeholder ("[N bytes]") — whose
/// bytes were never loaded — cannot be reconstructed, so it exports as NULL (a
/// documented loss; ByteTable does not yet stream full blobs).
fn binary_sql_value(connection: &dyn EngineConnection, value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Null => "NULL".to_string(),
        serde_json::Value::String(s) => {
            match s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
                Some(hex)
                    if hex.len().is_multiple_of(2)
                        && hex.bytes().all(|b| b.is_ascii_hexdigit()) =>
                {
                    connection.binary_literal(&hex.to_ascii_lowercase())
                }
                _ => "NULL".to_string(),
            }
        }
        other => sql_value(other, &|s| connection.string_literal(s)),
    }
}

/// Fetch one export-sized page (no sort, no filter) at `offset`.
async fn fetch_page(
    connection: &dyn EngineConnection,
    schema: &str,
    table: &str,
    offset: u64,
) -> Result<crate::shared::engine::RowsPage, AppError> {
    connection
        .fetch_rows(FetchRowsRequest {
            skip_count: false,
            schema: schema.to_string(),
            table: table.to_string(),
            sort: None,
            filter: None,
            offset,
            limit: EXPORT_BATCH_ROWS,
        })
        .await
}

#[cfg(test)]
mod atomic_save_tests {
    use super::*;

    #[test]
    fn replaces_the_target_and_leaves_no_scratch_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("data.csv");
        std::fs::write(&path, "a,b\n1,2\n").expect("seed");

        save_text_file_atomic(path.to_str().unwrap(), "a,b\n1,9\n", false).expect("save");

        assert_eq!(std::fs::read_to_string(&path).unwrap(), "a,b\n1,9\n");
        // The sibling temp file must be gone, not left beside the user's data.
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n != "data.csv")
            .collect();
        assert!(leftovers.is_empty(), "left behind {leftovers:?}");
    }

    #[test]
    fn keeps_the_previous_contents_when_a_backup_is_asked_for() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("data.csv");
        std::fs::write(&path, "old\n").expect("seed");

        save_text_file_atomic(path.to_str().unwrap(), "new\n", true).expect("save");

        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new\n");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("data.csv.bak")).unwrap(),
            "old\n"
        );
    }

    #[test]
    fn creates_a_file_that_does_not_exist_yet() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("fresh.csv");
        save_text_file_atomic(path.to_str().unwrap(), "a\n", true).expect("save");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "a\n");
        assert!(!dir.path().join("fresh.csv.bak").exists());
    }

    #[test]
    fn an_unwritable_directory_is_a_human_error_naming_the_path() {
        let path = "/definitely/not/a/directory/data.csv";
        let err = save_text_file_atomic(path, "x", false).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert!(err.to_string().contains(path), "got {err}");
    }
}

#[cfg(test)]
mod tests {
    use async_trait::async_trait;

    use super::*;
    use crate::shared::engine::{
        ColumnInfo, ColumnMeta, Engine, EngineInfo, OpenConnection, QueryOptions, QueryResult,
        RowsPage, SchemaInfo, TableInfo, TableMeta, UpdateCellRequest, UpdateResult,
    };

    /// A fake connection backed by an in-memory table: fixed columns + rows,
    /// with a DDL string. `fetch_rows` honours offset/limit so the paging loop
    /// is exercised. Other methods are stubs.
    struct FakeTable {
        columns: Vec<String>,
        rows: Vec<Vec<serde_json::Value>>,
        ddl: Option<String>,
    }

    #[async_trait]
    impl EngineConnection for FakeTable {
        fn engine_info(&self) -> EngineInfo {
            EngineInfo {
                engine: Engine::Sqlite,
                server_version: "fake".into(),
            }
        }
        async fn list_schemas(&self) -> Result<Vec<SchemaInfo>, AppError> {
            Ok(vec![])
        }
        async fn list_tables(&self, _schema: &str) -> Result<Vec<TableInfo>, AppError> {
            Ok(vec![TableInfo {
                name: "t".into(),
                approx_row_count: Some(self.rows.len() as u64),
                ..Default::default()
            }])
        }
        async fn table_meta(&self, _schema: &str, _table: &str) -> Result<TableMeta, AppError> {
            Ok(TableMeta {
                columns: self
                    .columns
                    .iter()
                    .map(|name| ColumnInfo {
                        name: name.clone(),
                        data_type: "TEXT".into(),
                        nullable: true,
                        pk: false,
                        default_value: None,
                        fk: None,
                        comment: None,
                        auto_increment: false,
                    })
                    .collect(),
                ddl: self.ddl.clone(),
                ..Default::default()
            })
        }
        async fn run_query(
            &self,
            _sql: &str,
            _options: QueryOptions,
        ) -> Result<QueryResult, AppError> {
            unreachable!()
        }
        async fn fetch_rows(&self, req: FetchRowsRequest) -> Result<RowsPage, AppError> {
            let start = req.offset as usize;
            let end = (start + req.limit as usize).min(self.rows.len());
            let slice = if start >= self.rows.len() {
                Vec::new()
            } else {
                self.rows[start..end].to_vec()
            };
            Ok(RowsPage {
                columns: self
                    .columns
                    .iter()
                    .map(|name| ColumnMeta {
                        name: name.clone(),
                        type_hint: "TEXT".into(),
                    })
                    .collect(),
                rows: slice,
                offset: req.offset,
                limit: req.limit,
                total_rows: Some(self.rows.len() as u64),
                elapsed_ms: 0,
            })
        }
        async fn update_cell(&self, _req: UpdateCellRequest) -> Result<UpdateResult, AppError> {
            unreachable!()
        }
        async fn close(&self) -> Result<(), AppError> {
            Ok(())
        }
    }

    async fn manager_with(conn: FakeTable) -> (ConnectionManager, ConnectionHandleId) {
        let manager = ConnectionManager::new();
        let handle = manager.insert(OpenConnection::sql(conn)).await;
        (manager, handle)
    }

    #[test]
    fn binary_sql_value_emits_hex_literal_else_null() {
        // FakeTable inherits the default `X'..'` binary literal.
        let conn = FakeTable {
            columns: vec![],
            rows: vec![],
            ddl: None,
        };
        assert_eq!(
            binary_sql_value(&conn, &serde_json::json!("0xC0FFEE")),
            "X'c0ffee'"
        );
        assert_eq!(binary_sql_value(&conn, &serde_json::json!("0x")), "X''");
        assert_eq!(binary_sql_value(&conn, &serde_json::Value::Null), "NULL");
        // A large-blob placeholder can't be reconstructed → NULL.
        assert_eq!(
            binary_sql_value(&conn, &serde_json::json!("[4096 bytes]")),
            "NULL"
        );
        // Odd-length / non-hex strings are not treated as binary literals.
        assert_eq!(binary_sql_value(&conn, &serde_json::json!("0xABC")), "NULL");
    }

    #[tokio::test]
    async fn csv_has_header_then_one_line_per_row_with_escaping() {
        let conn = FakeTable {
            columns: vec!["id".into(), "name".into()],
            rows: vec![
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("a,\"b\"")],
                vec![serde_json::json!(3), serde_json::json!(null)],
            ],
            ddl: None,
        };
        let (manager, handle) = manager_with(conn).await;
        let csv = export_table(
            &manager,
            &handle,
            "main",
            "t",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        assert_eq!(csv, "id,name\n1,Ada\n2,\"a,\"\"b\"\"\"\n3,");
    }

    #[tokio::test]
    async fn sql_has_ddl_then_one_insert_per_row() {
        let conn = FakeTable {
            columns: vec!["id".into(), "name".into()],
            rows: vec![
                vec![serde_json::json!(1), serde_json::json!("O'Brien")],
                vec![serde_json::json!(2), serde_json::json!(null)],
            ],
            ddl: Some("CREATE TABLE t (id INTEGER, name TEXT)".into()),
        };
        let (manager, handle) = manager_with(conn).await;
        let sql = export_table(
            &manager,
            &handle,
            "main",
            "t",
            ExportFormat::Sql,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        // The DDL is terminated with `;` so the dump re-imports cleanly.
        assert!(sql.starts_with("CREATE TABLE t (id INTEGER, name TEXT);\n\n"));
        // Unqualified table name: the import session decides the schema.
        assert!(sql.contains("INSERT INTO \"t\" (\"id\", \"name\") VALUES (1, 'O''Brien');"));
        assert!(sql.contains("INSERT INTO \"t\" (\"id\", \"name\") VALUES (2, NULL);"));
        assert!(
            !sql.contains("\"main\".\"t\""),
            "the source schema must not be baked into the dump: {sql}"
        );
    }

    /// A dump must be re-importable into a DIFFERENT schema, so neither the DDL
    /// nor the INSERTs may name the schema they were read from — that is what
    /// made an import write back into the source table.
    #[tokio::test]
    async fn sql_dump_never_names_the_source_schema() {
        let conn = FakeTable {
            columns: vec!["id".into()],
            rows: vec![vec![serde_json::json!(1)]],
            // A Postgres-shaped assembled DDL: schema-qualified.
            ddl: Some("CREATE TABLE \"forestmw\".\"t\" (\n    \"id\" integer\n);".into()),
        };
        let (manager, handle) = manager_with(conn).await;
        let sql = export_table(
            &manager,
            &handle,
            "forestmw",
            "t",
            ExportFormat::Sql,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        assert!(
            sql.starts_with("CREATE TABLE \"t\" ("),
            "the CREATE must be unqualified: {sql}"
        );
        assert!(sql.contains("INSERT INTO \"t\" (\"id\") VALUES (1);"));
        assert!(
            !sql.contains("forestmw"),
            "no trace of the source schema: {sql}"
        );
    }

    /// The engines with no session schema to point an import at keep the
    /// qualified form (see `EngineConnection::dump_qualifies_schema`).
    #[tokio::test]
    async fn sql_dump_keeps_the_schema_when_the_engine_needs_it() {
        struct SchemaBound(FakeTable);
        #[async_trait]
        impl EngineConnection for SchemaBound {
            fn engine_info(&self) -> EngineInfo {
                self.0.engine_info()
            }
            fn dump_qualifies_schema(&self) -> bool {
                true
            }
            async fn list_schemas(&self) -> Result<Vec<SchemaInfo>, AppError> {
                self.0.list_schemas().await
            }
            async fn list_tables(&self, schema: &str) -> Result<Vec<TableInfo>, AppError> {
                self.0.list_tables(schema).await
            }
            async fn table_meta(&self, schema: &str, table: &str) -> Result<TableMeta, AppError> {
                self.0.table_meta(schema, table).await
            }
            async fn run_query(
                &self,
                sql: &str,
                options: QueryOptions,
            ) -> Result<QueryResult, AppError> {
                self.0.run_query(sql, options).await
            }
            async fn fetch_rows(&self, req: FetchRowsRequest) -> Result<RowsPage, AppError> {
                self.0.fetch_rows(req).await
            }
            async fn update_cell(&self, req: UpdateCellRequest) -> Result<UpdateResult, AppError> {
                self.0.update_cell(req).await
            }
            async fn close(&self) -> Result<(), AppError> {
                self.0.close().await
            }
        }

        let conn = SchemaBound(FakeTable {
            columns: vec!["id".into()],
            rows: vec![vec![serde_json::json!(1)]],
            ddl: Some("CREATE TABLE \"dbo\".\"t\" (\"id\" int)".into()),
        });
        let manager = ConnectionManager::new();
        let handle = manager.insert(OpenConnection::sql(conn)).await;
        let sql = export_table(
            &manager,
            &handle,
            "dbo",
            "t",
            ExportFormat::Sql,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        assert!(sql.starts_with("CREATE TABLE \"dbo\".\"t\""));
        assert!(sql.contains("INSERT INTO \"dbo\".\"t\" (\"id\") VALUES (1);"));
    }

    #[test]
    fn unqualify_create_rewrites_only_the_header_prefix() {
        let conn = FakeTable {
            columns: vec![],
            rows: vec![],
            ddl: None,
        };
        // Quoted prefix (Postgres's assembled DDL).
        assert_eq!(
            unqualify_create("CREATE TABLE \"s\".\"t\" (\"id\" int);", "s", "t", &conn),
            "CREATE TABLE \"t\" (\"id\" int);"
        );
        // Bare prefix (an engine that reports its DDL unquoted).
        assert_eq!(
            unqualify_create("CREATE TABLE s.t (id int)", "s", "t", &conn),
            "CREATE TABLE \"t\" (id int)"
        );
        // Already unqualified (SQLite / MySQL verbatim) — untouched.
        assert_eq!(
            unqualify_create("CREATE TABLE `t` (`id` int)", "s", "t", &conn),
            "CREATE TABLE `t` (`id` int)"
        );
        // A `schema.table` inside the BODY is not the header — left alone.
        assert_eq!(
            unqualify_create(
                "CREATE TABLE t (x int DEFAULT nextval('s.t'))",
                "s",
                "t",
                &conn
            ),
            "CREATE TABLE t (x int DEFAULT nextval('s.t'))"
        );
    }

    #[tokio::test]
    async fn sql_scope_schema_only_has_ddl_no_inserts() {
        let conn = FakeTable {
            columns: vec!["id".into()],
            rows: vec![vec![serde_json::json!(1)], vec![serde_json::json!(2)]],
            ddl: Some("CREATE TABLE t (id INTEGER)".into()),
        };
        let (manager, handle) = manager_with(conn).await;
        let sql = export_table(
            &manager,
            &handle,
            "main",
            "t",
            ExportFormat::Sql,
            ExportScope::Schema,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        assert!(sql.contains("CREATE TABLE t"));
        assert!(
            !sql.contains("INSERT INTO"),
            "schema-only must emit no rows"
        );
        assert!(!sql.contains("-- (no rows)"));
    }

    #[tokio::test]
    async fn sql_scope_data_only_has_inserts_no_ddl() {
        let conn = FakeTable {
            columns: vec!["id".into()],
            rows: vec![vec![serde_json::json!(1)], vec![serde_json::json!(2)]],
            ddl: Some("CREATE TABLE t (id INTEGER)".into()),
        };
        let (manager, handle) = manager_with(conn).await;
        let sql = export_table(
            &manager,
            &handle,
            "main",
            "t",
            ExportFormat::Sql,
            ExportScope::Data,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        assert!(!sql.contains("CREATE TABLE"), "data-only must emit no DDL");
        assert_eq!(sql.matches("INSERT INTO").count(), 2);
    }

    // --- topo_order (FK dependency ordering for schema dumps) -------------

    /// Build a `deps` map from `(table, &[refs])` pairs.
    fn deps_of(pairs: &[(&str, &[&str])]) -> HashMap<String, Vec<String>> {
        pairs
            .iter()
            .map(|(t, refs)| {
                (
                    (*t).to_string(),
                    refs.iter().map(|r| (*r).to_string()).collect(),
                )
            })
            .collect()
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn topo_puts_referenced_table_before_its_child() {
        // `orders` references `users`; listed child-first to prove reordering.
        let tables = names(&["orders", "users"]);
        let deps = deps_of(&[("orders", &["users"]), ("users", &[])]);
        let (order, cycle) = topo_order(&tables, &deps);
        assert!(!cycle);
        assert_eq!(order, names(&["users", "orders"]));
    }

    #[test]
    fn topo_orders_a_dependency_chain_parents_first() {
        // a → b → c (a depends on b, b depends on c); deepest parent first.
        let tables = names(&["a", "b", "c"]);
        let deps = deps_of(&[("a", &["b"]), ("b", &["c"]), ("c", &[])]);
        let (order, cycle) = topo_order(&tables, &deps);
        assert!(!cycle);
        assert_eq!(order, names(&["c", "b", "a"]));
    }

    #[test]
    fn topo_keeps_listing_order_for_independent_tables() {
        let tables = names(&["b", "a", "c"]);
        let deps = deps_of(&[("b", &[]), ("a", &[]), ("c", &[])]);
        let (order, cycle) = topo_order(&tables, &deps);
        assert!(!cycle);
        assert_eq!(order, names(&["b", "a", "c"]));
    }

    #[test]
    fn topo_ignores_self_reference_and_out_of_set_refs() {
        // `node` references itself and a table not in the dump set; neither
        // creates an unmet dependency, so it orders cleanly with no cycle.
        let tables = names(&["node"]);
        let deps = deps_of(&[("node", &["node", "external"])]);
        let (order, cycle) = topo_order(&tables, &deps);
        assert!(!cycle);
        assert_eq!(order, names(&["node"]));
    }

    #[test]
    fn topo_flags_a_cycle_and_falls_back_to_listing_order() {
        // a ↔ b mutual reference: unorderable, so listing order + cycle flag.
        let tables = names(&["a", "b"]);
        let deps = deps_of(&[("a", &["b"]), ("b", &["a"])]);
        let (order, cycle) = topo_order(&tables, &deps);
        assert!(cycle);
        assert_eq!(order, names(&["a", "b"]));
    }

    #[test]
    fn topo_orders_acyclic_tables_even_when_a_separate_cycle_exists() {
        // `child` → `parent` is orderable; `x ↔ y` is a cycle. The acyclic pair
        // sorts (parent before child); the cyclic pair appends in listing order.
        let tables = names(&["child", "parent", "x", "y"]);
        let deps = deps_of(&[
            ("child", &["parent"]),
            ("parent", &[]),
            ("x", &["y"]),
            ("y", &["x"]),
        ]);
        let (order, cycle) = topo_order(&tables, &deps);
        assert!(cycle);
        assert_eq!(order, names(&["parent", "child", "x", "y"]));
    }

    #[tokio::test]
    async fn empty_table_csv_is_just_the_header() {
        let conn = FakeTable {
            columns: vec!["id".into()],
            rows: vec![],
            ddl: None,
        };
        let (manager, handle) = manager_with(conn).await;
        let csv = export_table(
            &manager,
            &handle,
            "main",
            "t",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        assert_eq!(csv, "id");
    }

    #[tokio::test]
    async fn empty_table_sql_notes_no_rows() {
        let conn = FakeTable {
            columns: vec!["id".into()],
            rows: vec![],
            ddl: Some("CREATE TABLE t (id INTEGER)".into()),
        };
        let (manager, handle) = manager_with(conn).await;
        let sql = export_table(
            &manager,
            &handle,
            "main",
            "t",
            ExportFormat::Sql,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        assert!(sql.contains("-- (no rows)"));
    }

    #[tokio::test]
    async fn paging_crosses_batch_boundary() {
        // More rows than one export batch → the loop must page until exhausted.
        let n = (EXPORT_BATCH_ROWS as usize) + 5;
        let rows: Vec<Vec<serde_json::Value>> =
            (0..n).map(|i| vec![serde_json::json!(i as i64)]).collect();
        let conn = FakeTable {
            columns: vec!["id".into()],
            rows,
            ddl: Some("CREATE TABLE t (id INTEGER)".into()),
        };
        let (manager, handle) = manager_with(conn).await;
        let csv = export_table(
            &manager,
            &handle,
            "main",
            "t",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        // header + every row present
        assert_eq!(csv.lines().count(), n + 1);
        assert!(csv.lines().last().unwrap().ends_with(&(n - 1).to_string()));

        let sql = export_table(
            &manager,
            &handle,
            "main",
            "t",
            ExportFormat::Sql,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        assert_eq!(sql.matches("INSERT INTO").count(), n);
    }

    #[tokio::test]
    async fn schema_dump_has_header_and_each_table() {
        let conn = FakeTable {
            columns: vec!["id".into()],
            rows: vec![vec![serde_json::json!(1)]],
            ddl: Some("CREATE TABLE t (id INTEGER)".into()),
        };
        let (manager, handle) = manager_with(conn).await;
        let dump = export_schema_sql(
            &manager,
            &handle,
            "main",
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap();
        assert!(dump.starts_with("-- ByteTable schema dump"));
        assert!(dump.contains("-- schema: main"));
        assert!(dump.contains("-- ===== Table: t ====="));
        assert!(dump.contains("CREATE TABLE t (id INTEGER)"));
        assert!(dump.contains("INSERT INTO"));
    }

    #[test]
    fn export_save_writes_then_reads_back_identical() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("out.csv");
        let contents = "id,name\n1,Ada\n";
        export_save(&path.to_string_lossy(), contents).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), contents);
    }

    #[test]
    fn export_save_bytes_writes_the_decoded_payload() {
        use base64::Engine as _;

        let dir = tempfile::tempdir().expect("tempdir");
        let out = dir.path().join("board.png");
        // A PNG magic number is enough to prove the bytes land verbatim.
        let bytes: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        export_save_bytes(&out.to_string_lossy(), &encoded).expect("save bytes");
        assert_eq!(std::fs::read(&out).expect("read back"), bytes);
    }

    #[test]
    fn export_save_bytes_rejects_a_malformed_payload_rather_than_truncating() {
        let dir = tempfile::tempdir().expect("tempdir");
        let out = dir.path().join("board.png");
        let err = export_save_bytes(&out.to_string_lossy(), "not base64!!")
            .expect_err("malformed base64 must fail");
        assert!(matches!(err, AppError::Serialization(_)), "got {err:?}");
        assert!(
            !out.exists(),
            "nothing should be written on a decode failure"
        );
    }

    #[test]
    fn export_save_to_a_bad_path_is_an_io_error_naming_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let bad = dir.path().join("no/such/dir/out.csv");
        let err = export_save(&bad.to_string_lossy(), "x").unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert!(err.to_string().contains("Could not write"));
    }

    #[test]
    fn read_text_file_round_trips_a_tempdir_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("in.csv");
        let contents = "id,name\n1,Ada\n2,O'Brien\n";
        std::fs::write(&path, contents).unwrap();
        assert_eq!(read_text_file(&path.to_string_lossy()).unwrap(), contents);
    }

    #[test]
    fn read_text_file_on_a_missing_path_is_an_io_error_naming_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("nope.csv");
        let err = read_text_file(&missing.to_string_lossy()).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert!(err.to_string().contains("Could not read"));
    }

    #[tokio::test]
    async fn closed_handle_is_a_not_found() {
        let manager = ConnectionManager::new();
        let handle = ConnectionHandleId("ghost".into());
        let err = export_table(
            &manager,
            &handle,
            "main",
            "t",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AppError::NotFound(_)));
    }

    #[tokio::test]
    async fn unknown_table_csv_is_a_human_error() {
        let conn = FakeUnknownTable;
        let manager = ConnectionManager::new();
        let handle = manager.insert(OpenConnection::sql(conn)).await;
        let err = export_table(
            &manager,
            &handle,
            "main",
            "ghost",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AppError::Database(_)));
        assert!(err.to_string().contains("does not exist"));
    }

    /// A fake whose `fetch_rows` / `table_meta` reject any table as missing —
    /// to prove an unknown table surfaces the adapter's §5 error through both
    /// export paths.
    struct FakeUnknownTable;

    #[async_trait]
    impl EngineConnection for FakeUnknownTable {
        fn engine_info(&self) -> EngineInfo {
            EngineInfo {
                engine: Engine::Sqlite,
                server_version: "fake".into(),
            }
        }
        async fn list_schemas(&self) -> Result<Vec<SchemaInfo>, AppError> {
            Ok(vec![])
        }
        async fn list_tables(&self, _schema: &str) -> Result<Vec<TableInfo>, AppError> {
            Ok(vec![])
        }
        async fn table_meta(&self, _schema: &str, table: &str) -> Result<TableMeta, AppError> {
            Err(AppError::Database(format!(
                "Table '{table}' does not exist. Available tables: (none)."
            )))
        }
        async fn run_query(
            &self,
            _sql: &str,
            _options: QueryOptions,
        ) -> Result<QueryResult, AppError> {
            unreachable!()
        }
        async fn fetch_rows(&self, req: FetchRowsRequest) -> Result<RowsPage, AppError> {
            Err(AppError::Database(format!(
                "Table '{}' does not exist. Available tables: (none).",
                req.table
            )))
        }
        async fn update_cell(&self, _req: UpdateCellRequest) -> Result<UpdateResult, AppError> {
            unreachable!()
        }
        async fn close(&self) -> Result<(), AppError> {
            Ok(())
        }
    }
}

/// SQLite-backed export integration tests: the REAL `engines::sqlite` adapter
/// against a tempdir database file, exercised through the export use-cases. No
/// env gating — a tempdir SQLite file is always available (mirrors the M15
/// task's "tempdir SQLite" requirement). The Postgres/MySQL equivalents live in
/// their own adapter modules behind `BYTETABLE_TEST_*_URL`.
#[cfg(test)]
mod sqlite_integration {
    use super::*;
    use crate::engines::sqlite::SqliteConnector;
    use crate::shared::engine::{ConnectionParams, Connector};

    async fn open_fixture(dir: &tempfile::TempDir) -> (ConnectionManager, ConnectionHandleId) {
        let path = dir.path().join("export_fixture.db");
        {
            let conn = rusqlite::Connection::open(&path).expect("create db");
            conn.execute_batch(
                "CREATE TABLE users (
                     id INTEGER PRIMARY KEY,
                     name TEXT NOT NULL,
                     note TEXT
                 );
                 INSERT INTO users (id, name, note) VALUES
                     (1, 'Ada', 'has, comma'),
                     (2, 'O''Brien', NULL),
                     (3, 'multi\nline', 'has \"quote\"');
                 CREATE TABLE empties (id INTEGER PRIMARY KEY);",
            )
            .expect("seed db");
        }
        let params = ConnectionParams::Sqlite {
            path: path.to_string_lossy().into_owned(),
        };
        let open = SqliteConnector.open(&params).await.expect("open fixture");
        let manager = ConnectionManager::new();
        let handle = manager.insert(open).await;
        (manager, handle)
    }

    #[tokio::test]
    async fn csv_export_header_rows_and_escaping_against_real_sqlite() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (manager, handle) = open_fixture(&dir).await;
        let csv = export_table(
            &manager,
            &handle,
            "main",
            "users",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("export csv");
        let lines: Vec<&str> = csv.lines().collect();
        assert_eq!(lines[0], "id,name,note");
        // header + 3 rows, but row 3's name contains a literal newline inside a
        // quoted field, so a naive line split sees 5 physical lines — that is
        // correct, RFC-4180 CSV (a quoted field may span lines).
        assert_eq!(lines.len(), 5);
        // Comma-bearing field is quoted.
        assert!(csv.contains("1,Ada,\"has, comma\""));
        // Apostrophe is NOT special in CSV; null note → empty trailing field.
        assert!(csv.contains("2,O'Brien,"));
        // Embedded quote doubled + whole field quoted.
        assert!(csv.contains("\"has \"\"quote\"\"\""));
    }

    #[tokio::test]
    async fn sql_export_has_ddl_and_one_insert_per_row_against_real_sqlite() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (manager, handle) = open_fixture(&dir).await;
        let sql = export_table(
            &manager,
            &handle,
            "main",
            "users",
            ExportFormat::Sql,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("export sql");
        assert!(sql.contains("CREATE TABLE users"));
        assert_eq!(sql.matches("INSERT INTO").count(), 3);
        assert!(sql.contains("INSERT INTO \"users\" (\"id\", \"name\", \"note\")"));
        // Apostrophe doubled in the SQL string literal.
        assert!(sql.contains("'O''Brien'"));
        // NULL note rendered as NULL.
        assert!(sql.contains(", NULL);"));
    }

    #[tokio::test]
    async fn empty_table_exports_against_real_sqlite() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (manager, handle) = open_fixture(&dir).await;
        let csv = export_table(
            &manager,
            &handle,
            "main",
            "empties",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("export csv");
        assert_eq!(csv, "id");
        let sql = export_table(
            &manager,
            &handle,
            "main",
            "empties",
            ExportFormat::Sql,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("export sql");
        assert!(sql.contains("-- (no rows)"));
    }

    #[tokio::test]
    async fn schema_dump_covers_all_tables_against_real_sqlite() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (manager, handle) = open_fixture(&dir).await;
        let dump = export_schema_sql(
            &manager,
            &handle,
            "main",
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("export schema");
        assert!(dump.contains("-- ByteTable schema dump"));
        assert!(dump.contains("-- ===== Table: empties ====="));
        assert!(dump.contains("-- ===== Table: users ====="));
        assert!(dump.contains("CREATE TABLE users"));
    }

    #[tokio::test]
    async fn schema_dump_orders_parent_before_child_by_foreign_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("fk_order.db");
        {
            let conn = rusqlite::Connection::open(&path).expect("create db");
            // `orders` references `users`. Create the child FIRST so listing
            // order would put it before its parent — the dump must reorder it.
            conn.execute_batch(
                "CREATE TABLE orders (
                     id INTEGER PRIMARY KEY,
                     user_id INTEGER REFERENCES users(id)
                 );
                 CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);",
            )
            .expect("seed db");
        }
        let params = ConnectionParams::Sqlite {
            path: path.to_string_lossy().into_owned(),
        };
        let open = SqliteConnector.open(&params).await.expect("open fixture");
        let manager = ConnectionManager::new();
        let handle = manager.insert(open).await;

        let dump = export_schema_sql(
            &manager,
            &handle,
            "main",
            ExportScope::Schema,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("export schema");

        let users_at = dump.find("CREATE TABLE users").expect("users DDL");
        let orders_at = dump.find("CREATE TABLE orders").expect("orders DDL");
        assert!(
            users_at < orders_at,
            "referenced table `users` must be dumped before `orders`"
        );
        assert!(
            dump.contains("ordered by foreign-key dependency"),
            "header should note FK ordering for an acyclic schema"
        );
    }

    #[tokio::test]
    async fn export_then_save_round_trips_to_a_tempdir_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (manager, handle) = open_fixture(&dir).await;
        let csv = export_table(
            &manager,
            &handle,
            "main",
            "users",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("export csv");
        let out = dir.path().join("users.csv");
        export_save(&out.to_string_lossy(), &csv).expect("save");
        assert_eq!(std::fs::read_to_string(&out).expect("read back"), csv);
    }

    /// Open a FRESH (empty) tempdir SQLite database for import targets.
    async fn open_empty(dir: &tempfile::TempDir) -> (ConnectionManager, ConnectionHandleId) {
        let path = dir.path().join("import_target.db");
        // Create an empty but valid database (the adapter opens READ_WRITE, no
        // CREATE, so the file must already exist and be a real db).
        {
            let conn = rusqlite::Connection::open(&path).expect("create db");
            conn.execute_batch("CREATE TABLE _seed (x INTEGER); DROP TABLE _seed;")
                .expect("init db");
        }
        let params = ConnectionParams::Sqlite {
            path: path.to_string_lossy().into_owned(),
        };
        let open = SqliteConnector.open(&params).await.expect("open target");
        let manager = ConnectionManager::new();
        let handle = manager.insert(open).await;
        (manager, handle)
    }

    #[tokio::test]
    async fn import_round_trips_an_exported_table_against_real_sqlite() {
        // Export a table from the seeded fixture, then import its dump into a
        // fresh database and verify the table + every row landed.
        let src_dir = tempfile::tempdir().expect("tempdir");
        let (src_mgr, src_handle) = open_fixture(&src_dir).await;
        let dump = export_table(
            &src_mgr,
            &src_handle,
            "main",
            "users",
            ExportFormat::Sql,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("export sql");
        let path = src_dir.path().join("users.sql");
        export_save(&path.to_string_lossy(), &dump).expect("save dump");

        let dst_dir = tempfile::tempdir().expect("tempdir");
        let (dst_mgr, dst_handle) = open_empty(&dst_dir).await;
        let result = import_sql(
            &dst_mgr,
            &dst_handle,
            "main",
            &path.to_string_lossy(),
            &|_: u64, _: u64| {},
        )
        .await
        .expect("import");
        // DDL + 3 INSERTs.
        assert_eq!(result.statements, 4);

        // The table exists with all three rows.
        let conn = dst_mgr.get_sql(&dst_handle).await.unwrap();
        let meta = conn.table_meta("main", "users").await.expect("meta");
        assert!(meta.columns.iter().any(|c| c.name == "name"));
        let page = export_table(
            &dst_mgr,
            &dst_handle,
            "main",
            "users",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("read back");
        assert!(page.contains("Ada"));
        assert!(page.contains("O'Brien"));
        assert_eq!(page.lines().count(), 5); // header + 3 rows (one spans lines)
    }

    #[tokio::test]
    async fn import_hand_written_multi_statement_against_real_sqlite() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mgr, handle) = open_empty(&dir).await;
        let script = "CREATE TABLE widgets (id INTEGER PRIMARY KEY, label TEXT);\n\
                      INSERT INTO widgets (id, label) VALUES (1, 'one');\n\
                      INSERT INTO widgets (id, label) VALUES (2, 'two');\n";
        let path = dir.path().join("widgets.sql");
        export_save(&path.to_string_lossy(), script).expect("write script");

        let result = import_sql(
            &mgr,
            &handle,
            "main",
            &path.to_string_lossy(),
            &|_: u64, _: u64| {},
        )
        .await
        .expect("import");
        assert_eq!(result.statements, 3);

        let conn = mgr.get_sql(&handle).await.unwrap();
        let tables = conn.list_tables("main").await.unwrap();
        assert!(tables.iter().any(|t| t.name == "widgets"));
        let widgets = tables.iter().find(|t| t.name == "widgets").unwrap();
        assert_eq!(widgets.approx_row_count, Some(2));
    }

    #[tokio::test]
    async fn import_with_error_in_second_statement_rolls_back_against_real_sqlite() {
        // SQLite import is atomic (BEGIN/COMMIT): a failure in statement 2 must
        // leave the table from statement 1 NOT created.
        let dir = tempfile::tempdir().expect("tempdir");
        let (mgr, handle) = open_empty(&dir).await;
        let script = "CREATE TABLE good (id INTEGER);\n\
                      INSERT INTO nonexistent_table (id) VALUES (1);\n";
        let path = dir.path().join("bad.sql");
        export_save(&path.to_string_lossy(), script).expect("write script");

        let err = import_sql(
            &mgr,
            &handle,
            "main",
            &path.to_string_lossy(),
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AppError::Database(_)));

        // Rolled back: `good` was NOT created.
        let conn = mgr.get_sql(&handle).await.unwrap();
        let tables = conn.list_tables("main").await.unwrap();
        assert!(
            !tables.iter().any(|t| t.name == "good"),
            "statement 1's table must have rolled back; tables: {:?}",
            tables.iter().map(|t| &t.name).collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn import_a_bad_file_path_is_an_io_error_naming_the_path() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mgr, handle) = open_empty(&dir).await;
        let missing = dir.path().join("does_not_exist.sql");
        let err = import_sql(
            &mgr,
            &handle,
            "main",
            &missing.to_string_lossy(),
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert!(err.to_string().contains("Could not read"));
    }

    #[tokio::test]
    async fn execute_script_text_runs_a_multi_statement_string_against_real_sqlite() {
        // The text counterpart of import_sql: hand the engine generated SQL
        // (no temp file) and verify the rows landed.
        let dir = tempfile::tempdir().expect("tempdir");
        let (mgr, handle) = open_empty(&dir).await;
        let sql = "CREATE TABLE gadgets (id INTEGER PRIMARY KEY, label TEXT);\n\
                   INSERT INTO gadgets (id, label) VALUES (1, 'one');\n\
                   INSERT INTO gadgets (id, label) VALUES (2, 'O''Brien');\n";
        let result = execute_script_text(&mgr, &handle, "main", sql, &|_: u64, _: u64| {})
            .await
            .expect("execute_script_text");
        assert_eq!(result.statements, 3);

        let conn = mgr.get_sql(&handle).await.unwrap();
        let tables = conn.list_tables("main").await.unwrap();
        let gadgets = tables
            .iter()
            .find(|t| t.name == "gadgets")
            .expect("gadgets table created");
        assert_eq!(gadgets.approx_row_count, Some(2));
        // The apostrophe-bearing row round-trips through the SQL string literal.
        let csv = export_table(
            &mgr,
            &handle,
            "main",
            "gadgets",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("read back");
        assert!(csv.contains("O'Brien"));
    }

    #[tokio::test]
    async fn execute_script_text_insert_only_into_a_seeded_table() {
        // The CSV-import code path: INSERTs (no DDL) into a table that already
        // exists, the way ImportModal generates them.
        let dir = tempfile::tempdir().expect("tempdir");
        let (mgr, handle) = open_fixture(&dir).await;
        let sql = "INSERT INTO \"main\".\"users\" (\"id\", \"name\", \"note\") \
                   VALUES (10, 'Imported', 'via text');\n";
        let result = execute_script_text(&mgr, &handle, "main", sql, &|_: u64, _: u64| {})
            .await
            .expect("execute_script_text");
        assert_eq!(result.statements, 1);
        let csv = export_table(
            &mgr,
            &handle,
            "main",
            "users",
            ExportFormat::Csv,
            ExportScope::Both,
            &|_: u64, _: u64| {},
        )
        .await
        .expect("read back");
        assert!(csv.contains("Imported"));
    }

    #[tokio::test]
    async fn execute_script_text_with_a_bad_statement_is_a_human_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mgr, handle) = open_empty(&dir).await;
        let err = execute_script_text(
            &mgr,
            &handle,
            "main",
            "INSERT INTO ghost (id) VALUES (1);",
            &|_: u64, _: u64| {},
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AppError::Database(_)));
    }
}
