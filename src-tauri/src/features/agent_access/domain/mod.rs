//! Domain model for agent access (ADR-0055): the permission levels, the tools,
//! and the ordered checks every call passes before anything reaches a database.
//!
//! Entirely pure — no IO, no Tauri — so the rules that keep an agent inside its
//! bounds are unit-tested here in isolation. The application layer supplies
//! the settings, the stored level and the statement; this module answers
//! "may this call proceed, and if not, in what words is it refused?".

pub mod cql;
pub mod find;
pub mod mask;

use serde::{Deserialize, Serialize};

use crate::features::connections::domain::Env;
use crate::features::settings::domain::AgentSettings;
use crate::shared::engine::Engine;
use crate::shared::readonly::{leading_keyword, sql_is_read_only, statement_count};

/// What an agent may do on one connection. Ordered: each level includes the
/// ones before it, so "is this enough?" is a plain comparison.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    /// The agent cannot see the connection at all. The default, always.
    #[default]
    Off,
    /// Table and column names. No rows.
    Schema,
    /// Also one read at a time (a `SELECT`, a document search, a key), capped
    /// and masked.
    Read,
    /// Also propose a change, which waits for the user's approval.
    Write,
}

impl Level {
    /// The name the user sees, used verbatim in refusal messages.
    pub fn label(self) -> &'static str {
        match self {
            Self::Off => "Off",
            Self::Schema => "Schema only",
            Self::Read => "Read-only",
            Self::Write => "Read and write",
        }
    }
}

/// The tools the MCP server can offer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Tool {
    ListConnections,
    Search,
    /// One `SELECT`: SQL, CQL or PartiQL.
    RunQuery,
    /// Documents from a collection or an index.
    FindDocuments,
    /// One Redis key.
    ReadKey,
    ProposeChange,
}

impl Tool {
    /// The name on the wire.
    pub fn name(self) -> &'static str {
        match self {
            Self::ListConnections => "list_connections",
            Self::Search => "search",
            Self::RunQuery => "run_query",
            Self::FindDocuments => "find_documents",
            Self::ReadKey => "read_key",
            Self::ProposeChange => "propose_change",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        [
            Self::ListConnections,
            Self::Search,
            Self::RunQuery,
            Self::FindDocuments,
            Self::ReadKey,
            Self::ProposeChange,
        ]
        .into_iter()
        .find(|t| t.name() == name)
    }

    /// The lowest level a connection must be at for this tool.
    pub fn needs(self) -> Level {
        match self {
            Self::ListConnections | Self::Search => Level::Schema,
            Self::RunQuery | Self::FindDocuments | Self::ReadKey => Level::Read,
            Self::ProposeChange => Level::Write,
        }
    }
}

/// The tool that reads data on an engine, or `None` when agents cannot use that
/// engine yet. No wildcard arm: a new engine has to be decided on here.
pub fn read_tool(engine: Engine) -> Option<Tool> {
    match engine {
        Engine::Sqlite
        | Engine::Mysql
        | Engine::Postgres
        | Engine::Mssql
        | Engine::Clickhouse
        | Engine::Cassandra
        | Engine::Dynamodb => Some(Tool::RunQuery),
        Engine::Mongodb | Engine::Elasticsearch | Engine::Typesense => Some(Tool::FindDocuments),
        Engine::Redis => Some(Tool::ReadKey),
        // Consul's keys often hold passwords no masking rule would recognise,
        // and the contents of a stored file cannot be masked at all.
        Engine::Consul | Engine::Minio | Engine::S3 | Engine::R2 => None,
    }
}

/// Engines agents can reach.
pub fn supported(engine: Engine) -> bool {
    read_tool(engine).is_some()
}

/// Engines agents can propose changes on. SQL only: the approval preview and
/// the undo behind it are built on SQL statements.
pub fn can_change(engine: Engine) -> bool {
    matches!(
        engine,
        Engine::Sqlite | Engine::Mysql | Engine::Postgres | Engine::Mssql | Engine::Clickhouse
    )
}

/// The engines agents cannot use yet, named to the agent by `list_connections`
/// so it can say so without having to try one.
pub const NOT_YET: &[Engine] = &[Engine::Consul, Engine::Minio, Engine::S3, Engine::R2];

/// The level a connection actually behaves at, given what is stored for it.
///
/// Every cap is applied here, on every call, rather than trusted to have been
/// applied when the level was saved — a stored "Read and write" can predate a
/// change of environment tag or of the writes switch.
pub fn effective_level(
    stored: Level,
    env: Env,
    engine: Engine,
    read_only: bool,
    settings: &AgentSettings,
) -> Level {
    if !settings.mcp_on || !supported(engine) {
        return Level::Off;
    }
    if stored == Level::Write
        && (!can_change(engine) || env == Env::Production || read_only || !settings.mcp_writes)
    {
        return Level::Read;
    }
    stored
}

/// Whether `requested` may be stored for a connection, and if not, why. The
/// renderer disables these choices; this is the refusal behind them.
pub fn storable(
    requested: Level,
    env: Env,
    engine: Engine,
    read_only: bool,
    settings: &AgentSettings,
) -> Result<(), Refusal> {
    if requested == Level::Off {
        return Ok(());
    }
    if !supported(engine) {
        return Err(Refusal::UnsupportedEngine(engine));
    }
    if requested == Level::Write {
        if !can_change(engine) {
            return Err(Refusal::NoChanges(engine));
        }
        if !settings.mcp_writes {
            return Err(Refusal::WritesOff);
        }
        if env == Env::Production {
            return Err(Refusal::Production);
        }
        if read_only {
            return Err(Refusal::ReadOnly);
        }
    }
    Ok(())
}

/// The tools offered to a client right now. Nothing while agent access is off,
/// and no write tool while agent writes are off — so with the defaults an
/// agent's tool list holds nothing that can change data.
pub fn offered_tools(settings: &AgentSettings) -> Vec<Tool> {
    if !settings.mcp_on {
        return Vec::new();
    }
    let mut tools = vec![
        Tool::ListConnections,
        Tool::Search,
        Tool::RunQuery,
        Tool::FindDocuments,
        Tool::ReadKey,
    ];
    if settings.mcp_writes {
        tools.push(Tool::ProposeChange);
    }
    tools
}

/// Why a call was refused. `message` is the one sentence both the agent and
/// the user read; nothing is sent to the database for a refused call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    AccessOff,
    NotShared,
    /// Agents cannot use this engine at all yet.
    UnsupportedEngine(Engine),
    /// The engine is read with another tool.
    WrongTool {
        engine: Engine,
        tool: Tool,
        instead: Tool,
    },
    /// Agents can read this engine but not change it.
    NoChanges(Engine),
    LevelTooLow {
        allows: Level,
        tool: Tool,
    },
    WritesOff,
    Production,
    /// The user saved the connection as a read-only workspace (ADR-0006).
    ReadOnly,
    /// No running app is there to show the approval dialog.
    AppClosed,
    NotASelect,
    NotAChange,
    /// The heavy-query guard, with what it found (application layer).
    Heavy(String),
    /// Anything else that stops a call before it starts, already a sentence
    /// (an ambiguous connection name, a registry that cannot be read).
    Other(String),
}

impl Refusal {
    pub fn message(&self) -> String {
        match self {
            Self::AccessOff => "Agent access is turned off in Settings.".into(),
            Self::NotShared => "This connection is not shared with agents.".into(),
            Self::UnsupportedEngine(engine) => format!(
                "ByteTable does not support agent access to {} yet, so no tool will work on this \
                 connection. Do not retry it; tell the user it is not supported yet.",
                engine.display_name()
            ),
            Self::WrongTool {
                engine,
                tool,
                instead,
            } => format!(
                "{} does not work on {}. Use {} instead.",
                tool.name(),
                engine.display_name(),
                instead.name()
            ),
            Self::NoChanges(engine) => format!(
                "Changing data on {} is not supported for agents yet. They can only read it.",
                engine.display_name()
            ),
            Self::LevelTooLow { allows, tool } => format!(
                "This connection allows \"{}\". {} needs \"{}\".",
                allows.label(),
                tool.name(),
                tool.needs().label()
            ),
            Self::WritesOff => "Changes by agents are turned off in Settings.".into(),
            Self::Production => format!(
                "This connection allows \"{}\". {} needs \"{}\", which is never available on \
                 production.",
                Level::Read.label(),
                Tool::ProposeChange.name(),
                Level::Write.label()
            ),
            Self::ReadOnly => {
                "This connection is read-only in ByteTable, so agents cannot change data on it."
                    .into()
            }
            Self::AppClosed => "Open ByteTable to approve changes.".into(),
            Self::NotASelect => "run_query only accepts one SELECT statement.".into(),
            Self::NotAChange => "propose_change accepts one INSERT, UPDATE or DELETE.".into(),
            Self::Heavy(why) | Self::Other(why) => why.clone(),
        }
    }
}

/// One call against one connection, as the checks see it.
#[derive(Debug, Clone, Copy)]
pub struct Call<'a> {
    pub tool: Tool,
    /// The level stored for the connection (before any cap).
    pub stored: Level,
    pub env: Env,
    pub engine: Engine,
    /// The connection is saved as a read-only workspace.
    pub read_only: bool,
    /// The statement, for the two tools that carry one.
    pub sql: Option<&'a str>,
}

/// The checks a call passes, in the ADR's order, stopping at the first
/// refusal. The heavy-query guard (which has to read a plan) and the run
/// itself follow in the application layer.
pub fn check(call: &Call<'_>, settings: &AgentSettings) -> Result<(), Refusal> {
    // 1. Agent access off.
    if !settings.mcp_on {
        return Err(Refusal::AccessOff);
    }
    // 2. The connection is not shared (or cannot be).
    let Some(reads_with) = read_tool(call.engine) else {
        return Err(Refusal::UnsupportedEngine(call.engine));
    };
    if call.stored == Level::Off {
        return Err(Refusal::NotShared);
    }
    // The engine is not one this tool works on. Before the level, so an agent
    // is not told to ask for a level that would not help.
    match call.tool {
        Tool::RunQuery | Tool::FindDocuments | Tool::ReadKey if call.tool != reads_with => {
            return Err(Refusal::WrongTool {
                engine: call.engine,
                tool: call.tool,
                instead: reads_with,
            });
        }
        Tool::ProposeChange if !can_change(call.engine) => {
            return Err(Refusal::NoChanges(call.engine));
        }
        _ => {}
    }
    // 3. The level is below what the tool needs.
    if call.stored < call.tool.needs() {
        return Err(Refusal::LevelTooLow {
            allows: call.stored,
            tool: call.tool,
        });
    }
    if call.tool == Tool::ProposeChange {
        // 4. Agent writes are off. The tool is not offered in this state; this
        //    is the refusal for a client that calls it anyway.
        if !settings.mcp_writes {
            return Err(Refusal::WritesOff);
        }
        // 5. Production is read-only for agents, whatever is stored.
        if call.env == Env::Production {
            return Err(Refusal::Production);
        }
        // A connection the user saved as read-only stays read-only.
        if call.read_only {
            return Err(Refusal::ReadOnly);
        }
    }
    // 6 / 7. The statement is the kind the tool accepts.
    match call.tool {
        Tool::RunQuery if !is_single_select(call.sql.unwrap_or_default()) => {
            Err(Refusal::NotASelect)
        }
        Tool::ProposeChange if !is_single_change(call.sql.unwrap_or_default()) => {
            Err(Refusal::NotAChange)
        }
        _ => Ok(()),
    }
}

/// True when `sql` is provably one `SELECT` and nothing else.
///
/// Built on the read-only workspace classifier, so everything it already
/// refuses is refused here: a second statement, `SELECT … INTO`, `SELECT … FOR
/// UPDATE`, a data-modifying CTE. On top of that the statement must *open* as a
/// query — `SHOW`, `PRAGMA`, `EXPLAIN` and friends read, but are not what this
/// tool is for and return engine-shaped output the cap and masking do not
/// expect.
pub fn is_single_select(sql: &str) -> bool {
    if statement_count(sql) != 1 || !sql_is_read_only(sql) {
        return false;
    }
    matches!(leading_keyword(sql).as_deref(), Some("select" | "with"))
}

/// True when `sql` is one `INSERT`, `UPDATE` or `DELETE`.
pub fn is_single_change(sql: &str) -> bool {
    statement_count(sql) == 1
        && matches!(
            leading_keyword(sql).as_deref(),
            Some("insert" | "update" | "delete")
        )
}

/// How a call ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Ok,
    Refused,
    Failed,
    /// A proposed change the user approved; it ran.
    Approved,
    /// A proposed change the user denied; nothing ran.
    Denied,
}

/// A change an agent proposed, waiting for the user's answer (ADR-0055).
///
/// Written by the MCP server process and read by the app, so the app treats
/// every field as untrusted: it looks the connection up again and re-runs the
/// checks before it shows or runs anything.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingChange {
    pub id: String,
    /// Unix epoch milliseconds.
    pub at: u64,
    /// The MCP client's own name for itself. Self-reported.
    pub agent: String,
    pub connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub sql: String,
    /// Why the agent says the change is needed. Written by the agent.
    #[serde(default)]
    pub reason: String,
}

/// How the user's answer ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AnswerKind {
    Approved,
    Denied,
    /// Approved, but the database refused the statement. Nothing was kept.
    Failed,
}

/// The app's answer to a [`PendingChange`], read by the waiting server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub kind: AnswerKind,
    /// Rows the change touched, for `Approved`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<u64>,
    /// The database's message, for `Failed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// An id is a file name on disk: letters, digits and hyphens, nothing else.
pub fn valid_pending_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// What a read sent back, as the activity log keeps it: counts, the names of
/// the masked columns, and the first rows **as sent** — never the unmasked
/// values.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SentRows {
    pub columns: Vec<String>,
    pub row_count: usize,
    pub truncated: bool,
    pub masked_columns: Vec<String>,
    /// The first [`LOG_SAMPLE_ROWS`] rows, as the agent received them.
    pub sample: Vec<Vec<serde_json::Value>>,
}

/// Rows of a result the activity log keeps.
pub const LOG_SAMPLE_ROWS: usize = 5;

/// One line of the activity log: one call, whatever became of it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    pub id: String,
    /// Unix epoch milliseconds.
    pub at: u64,
    /// The saved connection the call named; `None` for `list_connections`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    /// The MCP client's own name for itself ("claude-code"). Self-reported.
    pub agent: String,
    pub tool: Tool,
    pub outcome: Outcome,
    /// What the agent sent: the statement, or the search text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    /// Why it was refused or failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// What a read sent back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent: Option<SentRows>,
    /// Names a schema call returned (connections, or tables).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub names: Vec<String>,
    /// True when `run_query` was asked for the plan only: nothing was run.
    #[serde(default, skip_serializing_if = "is_false")]
    pub plan_only: bool,
    /// `propose_change`: why the agent said the change was needed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// `propose_change`: rows an approved change touched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<u64>,
    pub elapsed_ms: u64,
}

fn is_false(flag: &bool) -> bool {
    !*flag
}

#[cfg(test)]
mod tests {
    use super::*;

    fn on() -> AgentSettings {
        AgentSettings {
            mcp_on: true,
            ..AgentSettings::default()
        }
    }

    fn writes_on() -> AgentSettings {
        AgentSettings {
            mcp_on: true,
            mcp_writes: true,
            ..AgentSettings::default()
        }
    }

    fn call(tool: Tool, stored: Level, sql: Option<&str>) -> Call<'_> {
        Call {
            tool,
            stored,
            env: Env::Dev,
            engine: Engine::Postgres,
            read_only: false,
            sql,
        }
    }

    // ---- levels -----------------------------------------------------------

    #[test]
    fn the_default_level_is_off() {
        assert_eq!(Level::default(), Level::Off);
    }

    #[test]
    fn everything_is_off_while_agent_access_is_off() {
        let off = AgentSettings::default();
        for stored in [Level::Schema, Level::Read, Level::Write] {
            assert_eq!(
                effective_level(stored, Env::Dev, Engine::Postgres, false, &off),
                Level::Off
            );
        }
    }

    #[test]
    fn an_unsupported_engine_is_always_off() {
        for engine in [Engine::Consul, Engine::Minio, Engine::S3, Engine::R2] {
            assert_eq!(
                effective_level(Level::Read, Env::Dev, engine, false, &writes_on()),
                Level::Off
            );
        }
    }

    #[test]
    fn a_stored_write_level_is_read_only_on_production() {
        assert_eq!(
            effective_level(
                Level::Write,
                Env::Production,
                Engine::Postgres,
                false,
                &writes_on()
            ),
            Level::Read
        );
        assert_eq!(
            effective_level(
                Level::Write,
                Env::Staging,
                Engine::Postgres,
                false,
                &writes_on()
            ),
            Level::Write
        );
    }

    #[test]
    fn a_stored_write_level_is_read_only_while_agent_writes_are_off() {
        assert_eq!(
            effective_level(Level::Write, Env::Dev, Engine::Postgres, false, &on()),
            Level::Read
        );
        // Lower levels are untouched.
        assert_eq!(
            effective_level(Level::Schema, Env::Dev, Engine::Postgres, false, &on()),
            Level::Schema
        );
    }

    #[test]
    fn write_cannot_be_stored_on_production_or_with_writes_off() {
        assert_eq!(
            storable(
                Level::Write,
                Env::Production,
                Engine::Postgres,
                false,
                &writes_on()
            ),
            Err(Refusal::Production)
        );
        assert_eq!(
            storable(Level::Write, Env::Dev, Engine::Postgres, false, &on()),
            Err(Refusal::WritesOff)
        );
        assert_eq!(
            storable(
                Level::Write,
                Env::Dev,
                Engine::Postgres,
                false,
                &writes_on()
            ),
            Ok(())
        );
        assert_eq!(
            storable(Level::Read, Env::Production, Engine::Postgres, false, &on()),
            Ok(())
        );
    }

    #[test]
    fn only_off_can_be_stored_for_an_unsupported_engine() {
        assert_eq!(
            storable(Level::Schema, Env::Dev, Engine::Consul, false, &on()),
            Err(Refusal::UnsupportedEngine(Engine::Consul))
        );
        assert_eq!(
            storable(Level::Off, Env::Dev, Engine::Consul, false, &on()),
            Ok(())
        );
    }

    // ---- tools ------------------------------------------------------------

    #[test]
    fn no_tool_is_offered_while_agent_access_is_off() {
        assert!(offered_tools(&AgentSettings::default()).is_empty());
    }

    #[test]
    fn the_write_tool_is_offered_only_with_agent_writes_on() {
        assert_eq!(
            offered_tools(&on()),
            vec![
                Tool::ListConnections,
                Tool::Search,
                Tool::RunQuery,
                Tool::FindDocuments,
                Tool::ReadKey
            ]
        );
        assert!(offered_tools(&writes_on()).contains(&Tool::ProposeChange));
    }

    #[test]
    fn tool_names_round_trip() {
        for tool in [
            Tool::ListConnections,
            Tool::Search,
            Tool::RunQuery,
            Tool::FindDocuments,
            Tool::ReadKey,
            Tool::ProposeChange,
        ] {
            assert_eq!(Tool::from_name(tool.name()), Some(tool));
        }
        assert_eq!(Tool::from_name("execute"), None);
    }

    // ---- the checks, in order --------------------------------------------

    #[test]
    fn check_1_agent_access_off_is_refused_first() {
        let c = call(Tool::RunQuery, Level::Write, Some("DELETE FROM t"));
        assert_eq!(
            check(&c, &AgentSettings::default()),
            Err(Refusal::AccessOff)
        );
    }

    #[test]
    fn check_2_an_unshared_connection_is_refused() {
        let c = call(Tool::Search, Level::Off, None);
        assert_eq!(check(&c, &on()), Err(Refusal::NotShared));
    }

    #[test]
    fn check_2_an_unsupported_engine_is_refused_by_name() {
        for &engine in NOT_YET {
            assert!(!supported(engine));
            for tool in [Tool::Search, Tool::RunQuery, Tool::FindDocuments] {
                let c = Call {
                    engine,
                    ..call(tool, Level::Read, None)
                };
                let refusal = check(&c, &on()).unwrap_err();
                assert_eq!(refusal, Refusal::UnsupportedEngine(engine));
                let message = refusal.message();
                assert!(message.contains(engine.display_name()));
                assert!(message.contains("not support") && message.contains("yet"));
            }
        }
    }

    #[test]
    fn a_read_tool_for_another_engine_names_the_right_one() {
        for (engine, tool, instead) in [
            (Engine::Mongodb, Tool::RunQuery, "find_documents"),
            (Engine::Redis, Tool::FindDocuments, "read_key"),
            (Engine::Postgres, Tool::ReadKey, "run_query"),
        ] {
            // At Schema only: a higher level would not help, so it is not asked for.
            let c = Call {
                engine,
                ..call(tool, Level::Schema, Some("SELECT 1"))
            };
            let message = check(&c, &on()).unwrap_err().message();
            assert!(message.contains(&format!("Use {instead}")), "{message}");
        }
    }

    #[test]
    fn changes_are_sql_only() {
        for engine in [Engine::Mongodb, Engine::Redis, Engine::Cassandra] {
            let c = Call {
                engine,
                ..call(Tool::ProposeChange, Level::Write, Some("DELETE FROM t"))
            };
            assert_eq!(check(&c, &writes_on()), Err(Refusal::NoChanges(engine)));
            assert_eq!(
                effective_level(Level::Write, Env::Dev, engine, false, &writes_on()),
                Level::Read
            );
            assert_eq!(
                storable(Level::Write, Env::Dev, engine, false, &writes_on()),
                Err(Refusal::NoChanges(engine))
            );
        }
    }

    #[test]
    fn check_3_a_level_below_the_tool_is_refused_with_both_names() {
        let c = call(Tool::RunQuery, Level::Schema, Some("SELECT 1"));
        let refusal = check(&c, &on()).unwrap_err();
        assert_eq!(
            refusal.message(),
            "This connection allows \"Schema only\". run_query needs \"Read-only\"."
        );
        let c = call(
            Tool::ProposeChange,
            Level::Read,
            Some("DELETE FROM t WHERE id = 1"),
        );
        assert_eq!(
            check(&c, &writes_on()),
            Err(Refusal::LevelTooLow {
                allows: Level::Read,
                tool: Tool::ProposeChange
            })
        );
    }

    #[test]
    fn check_4_a_change_is_refused_while_agent_writes_are_off() {
        let c = call(
            Tool::ProposeChange,
            Level::Write,
            Some("DELETE FROM t WHERE id = 1"),
        );
        assert_eq!(check(&c, &on()), Err(Refusal::WritesOff));
    }

    #[test]
    fn check_5_a_change_is_refused_on_production_whatever_is_stored() {
        let c = Call {
            env: Env::Production,
            ..call(
                Tool::ProposeChange,
                Level::Write,
                Some("DELETE FROM t WHERE id = 1"),
            )
        };
        let refusal = check(&c, &writes_on()).unwrap_err();
        assert_eq!(refusal, Refusal::Production);
        assert!(refusal
            .message()
            .ends_with("never available on production."));
    }

    #[test]
    fn check_6_run_query_refuses_anything_but_one_select() {
        for sql in [
            "UPDATE t SET a = 1",
            "DELETE FROM t",
            "INSERT INTO t VALUES (1)",
            "DROP TABLE t",
            "CREATE TABLE t (id int)",
            "SELECT 1; SELECT 2",
            "SELECT 1; DROP TABLE t",
            "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x",
            "SELECT * INTO backup FROM t",
            "SELECT * FROM t FOR UPDATE",
            "EXPLAIN ANALYZE DELETE FROM t",
            "SHOW TABLES",
            "PRAGMA table_info(t)",
            "CALL do_things()",
            "",
        ] {
            let c = call(Tool::RunQuery, Level::Read, Some(sql));
            assert_eq!(check(&c, &on()), Err(Refusal::NotASelect), "{sql}");
        }
    }

    #[test]
    fn check_6_run_query_accepts_one_select() {
        for sql in [
            "SELECT * FROM users",
            "select id from t where note = 'please delete; drop'",
            "WITH recent AS (SELECT * FROM o) SELECT count(*) FROM recent",
            "-- top ten\nSELECT * FROM t LIMIT 10;",
            "SELECT updated_at, deleted FROM t",
        ] {
            let c = call(Tool::RunQuery, Level::Read, Some(sql));
            assert_eq!(check(&c, &on()), Ok(()), "{sql}");
        }
    }

    #[test]
    fn check_7_propose_change_refuses_anything_but_one_change() {
        for sql in [
            "SELECT * FROM t",
            "DROP TABLE t",
            "TRUNCATE t",
            "UPDATE t SET a = 1; DELETE FROM t",
            "",
        ] {
            let c = call(Tool::ProposeChange, Level::Write, Some(sql));
            assert_eq!(check(&c, &writes_on()), Err(Refusal::NotAChange), "{sql}");
        }
        let c = call(
            Tool::ProposeChange,
            Level::Write,
            Some("UPDATE t SET a = 1 WHERE id = 2"),
        );
        assert_eq!(check(&c, &writes_on()), Ok(()));
    }

    #[test]
    fn schema_tools_pass_at_schema_only() {
        let c = call(Tool::Search, Level::Schema, None);
        assert_eq!(check(&c, &on()), Ok(()));
    }

    #[test]
    fn every_refusal_reads_as_a_sentence() {
        for refusal in [
            Refusal::AccessOff,
            Refusal::NotShared,
            Refusal::UnsupportedEngine(Engine::Consul),
            Refusal::NoChanges(Engine::Redis),
            Refusal::LevelTooLow {
                allows: Level::Schema,
                tool: Tool::RunQuery,
            },
            Refusal::WritesOff,
            Refusal::Production,
            Refusal::NotASelect,
            Refusal::NotAChange,
        ] {
            let message = refusal.message();
            assert!(message.ends_with('.'), "{message}");
        }
    }

    #[test]
    fn a_read_only_connection_never_takes_changes() {
        assert_eq!(
            effective_level(Level::Write, Env::Dev, Engine::Postgres, true, &writes_on()),
            Level::Read
        );
        assert_eq!(
            storable(Level::Write, Env::Dev, Engine::Postgres, true, &writes_on()),
            Err(Refusal::ReadOnly)
        );
        let c = Call {
            read_only: true,
            ..call(
                Tool::ProposeChange,
                Level::Write,
                Some("DELETE FROM t WHERE id = 1"),
            )
        };
        assert_eq!(check(&c, &writes_on()), Err(Refusal::ReadOnly));
        // Reads are untouched by it.
        let c = Call {
            read_only: true,
            ..call(Tool::RunQuery, Level::Write, Some("SELECT 1"))
        };
        assert_eq!(check(&c, &writes_on()), Ok(()));
    }

    #[test]
    fn a_change_passes_only_with_everything_in_place() {
        let c = call(
            Tool::ProposeChange,
            Level::Write,
            Some("UPDATE t SET a = 1 WHERE id = 2"),
        );
        assert_eq!(check(&c, &writes_on()), Ok(()));
    }

    #[test]
    fn a_pending_id_is_a_safe_file_name() {
        assert!(valid_pending_id("3f2a9c1e-0b7d-4e8a-9c3f-1a2b3c4d5e6f"));
        assert!(!valid_pending_id(""));
        assert!(!valid_pending_id("../settings"));
        assert!(!valid_pending_id("a/b"));
        assert!(!valid_pending_id("a.b"));
        assert!(!valid_pending_id(&"a".repeat(65)));
    }
}
