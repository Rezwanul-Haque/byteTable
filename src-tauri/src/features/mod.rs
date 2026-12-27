//! Vertical slices. One module per user-facing capability; each slice owns
//! its domain, application, ports, infrastructure, and command layers.

pub mod app_metrics;
pub mod assistant;
pub mod browse;
pub mod cassandra;
pub mod change_history;
pub mod connection_bundle;
pub mod connections;
pub mod dynamo;
pub mod explain;
pub mod export;
pub mod file_open;
pub mod generate;
pub mod insights;
pub mod introspection;
pub mod keyvalue;
pub mod mongo;
pub mod mutate;
pub mod notebooks;
pub mod object_store;
pub mod preferences;
pub mod privileges;
pub mod processes;
pub mod query_debug;
pub mod registry;
pub mod release_notes;
pub mod result_compare;
pub mod saved_queries;
pub mod schedules;
pub mod schema_diff;
pub mod schema_map;
pub mod search;
pub mod settings;
pub mod snippets;
pub mod structure;
pub mod value_search;
