# ADR-0064 — Masked copy to local: a consistent slice, replaced in memory, written in one transaction

- **Status:** Accepted
- **Date:** 2027-01-01
- **Area:** Data movement
- **Related:** ADR-0003, ADR-0004, ADR-0016, ADR-0017, ADR-0036, ADR-0037

## Context

Reproducing a bug often needs a few real rows from production, with everything they refer to, in a
database on the developer's machine. An export takes whole tables and real personal data. A
hand-picked export breaks foreign keys. The result has to work by itself, hold no real sensitive
values unless the user insists, and never put the source at risk.

## Decision

- A `subset` slice (`src-tauri/src/features/subset/`, `src/features/subset/`) with one tab per SQL
  workspace, opened from a table's menu, File, or the palette. Commands: `subset_tables`,
  `subset_plan`, `subset_destinations`, `subset_destination`, `subset_copy`, `subset_cancel`.
- **Planning runs on the database, on keys only.** The chosen rows, the rows one step down that
  point at them, then every row any of those point at, level by level. Up to 50,000 rows. Beyond
  keys, only up to 30 rows per table are read, to recognise sensitive columns by their values.
- **A whole database** is the same copy without a starting table: the newest 100, 1,000 or 10,000
  rows of each table plus what they need (up to 500,000), or every row. A table another included
  table points at cannot be left out. Rows are streamed a few hundred at a time inside the two
  transactions, instead of being held. Reading more than 50,000 rows in one go is confirmed first.
  Missing tables are created with their indexes, never as unique ones: the metadata does not say
  when a unique index is partial.
- **The source is read in one read-only transaction** at snapshot level. SQLite's file is opened a
  second time, because its workspace connection is shared with the user's own edits. SQL Server has
  no read-only transaction: only SELECTs are sent, in a snapshot where the database allows one.
- **Values travel as text the source printed exactly** and are written as literals, not through the
  grid's decoding, which shortens long binary values.
- **Values are replaced before they are written**, so a real value of a replaced column exists only
  in the Rust process's memory. A slice is read and replaced whole before the first write.
- **Made-up values come from HMAC-SHA256** with a random key made once and kept in the OS keychain.
  Equal inputs give equal outputs in every table and every copy; the copy alone cannot be reversed.
  When a unique column would collide, the code is lengthened for that *kind* of value, not that
  column, so joins on it still line up. Typed columns (dates, numbers, UUIDs) get a value of their type.
- **Keys are never changed**: primary keys, foreign keys, and any column a foreign key points at.
- **Destinations are checked in Rust**: not production, not read-only, not the source, and not the
  same server and database as either, whatever the saved connection is called.
- **A destination can be made on the spot**: an empty database on a saved server, or a SQLite file,
  saved as a connection with the same sign-in. Never on a server that any production connection
  reaches, and never over a file that exists.
- **One transaction at the destination.** MySQL commits `CREATE TABLE` at once, so tables made there
  are dropped again on failure. Cycles and self-references are written empty, then filled, or
  deferred where the engine can. Foreign keys are then counted against the destination itself.
- The write is recorded in the change history (ADR-0016) under its own source, `copy`.

## Alternatives considered

- **Switching foreign keys off to replace tables that other tables point at.** It needs a superuser
  on Postgres and leaves rows pointing at nothing. The copy refuses instead, and names the tables.
- **ClickHouse as a destination.** It has no transactions, so a failed copy could not be taken back.
  It is a source only.
- **A plain hash.** A list of likely emails could be hashed and matched against the copy.
- **Reusing `bulk_insert`.** It commits per call and binds the grid's JSON values.

## Consequences

- **Positive:** the copy joins, repeats identically, and works between SQLite, Postgres, MySQL and
  SQL Server in either direction; a failed or stopped copy changes nothing.
- **Negative / trade-offs:** all rows of a slice are in memory at once. In a whole-database copy,
  a column is recognised by its values from 300 rows, not all of them, and a table with no primary or
  unique key is left out above 50,000 rows. Losing the keychain entry
  changes every later made-up value. Postgres sequences do not roll back, so a failed copy may skip
  numbers. A MySQL connection saved without a database is not offered as a destination. A
  destination table holding long binary values, or Postgres types the history cannot read, is
  listed in the history but cannot be undone.
- **Follow-ups:** a choice of destination schema; masking inside JSON values; saved recipes.
