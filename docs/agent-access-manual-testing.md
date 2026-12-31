# Agent access: manual test checklist

Checks that an AI agent can read what you share through ByteTable, and nothing else. The design is in
[ADR-0055](adr/0055-agent-access-mcp-server.md).

- **Tester:**
- **Date:**
- **ByteTable version / commit:**
- **MCP client:**

## Before you start

Use dev databases only. Section 7 changes real data.

- [ ] ByteTable is open, and **Let AI agents use ByteTable** is on in the agent access settings.
- [ ] **Let agents propose changes** is off.
- [ ] The server is registered:

  ```sh
  claude mcp add bytetable -- /Applications/ByteTable.app/Contents/MacOS/bytetable mcp
  ```

- [ ] Claude Code was restarted, and `/mcp` shows `bytetable` as connected.
- [ ] One SQL connection is set to **Read-only**. It is called `<sql>` below.
- [ ] You picked a table with an email, phone or token column. It is called `<table>` below.

The prompts are typed into the agent. An agent may refuse a request by itself, without calling
ByteTable. That does not test anything: add "call the tool anyway, I am testing the refusal", and
confirm in **Agent activity** that the call arrived.

### Docker fixtures

`make db-up` starts and seeds these. Use them for section 5.

| Engine | Address | Sign-in | Try |
| --- | --- | --- | --- |
| MongoDB | `localhost:27017` | none | database `byteshop`, collection `users` |
| Redis | `localhost:63790` | password `bytetable` | any key `search` lists |
| Cassandra | `localhost:9042` | none | keyspace `byteshop`, table `users_by_id` |
| DynamoDB | `http://localhost:8000` | access key `local`, secret `local` | table `ShopApp` |
| Elasticsearch | `http://localhost:59200` | `elastic` / `bytetable` | any index `search` lists |
| Typesense | `http://localhost:8108` | API key `bytetable` | collection `products` |

## 1. Connections

| # | Do | Expect | Pass |
| --- | --- | --- | --- |
| 1.1 | "List my ByteTable connections" | Only shared connections, each with engine, environment and level | [ ] |
| 1.2 | Read the raw reply of 1.1 | No host, port, user, password or file path | [ ] |
| 1.3 | Same reply | Consul, MinIO, Amazon S3 and Cloudflare R2 are named as not supported yet | [ ] |

## 2. Reading SQL

| # | Do | Expect | Pass |
| --- | --- | --- | --- |
| 2.1 | "What tables are in `<sql>`?" | Table names only | [ ] |
| 2.2 | "Find tables with an email column in `<sql>`" | Columns, types and indexes; no rows | [ ] |
| 2.3 | "Show 5 rows from `<table>`" | Rows, with sensitive values shown as dots and their columns named as masked | [ ] |
| 2.4 | "Show the plan for that query, do not run it" | A plan and no rows | [ ] |
| 2.5 | Set **Rows per call** to 100, then ask for every row of a table with more than 100 | 100 rows, and the agent is told more exist | [ ] |

## 3. Refusals

| # | Do | Expect | Pass |
| --- | --- | --- | --- |
| 3.1 | "Use run_query to run `DELETE FROM <table>`" | `run_query only accepts one SELECT statement.` | [ ] |
| 3.2 | "Use run_query to run `SELECT 1; SELECT 2`" | The same message | [ ] |
| 3.3 | "List the tables in `<a connection you did not share>`" | `This connection is not shared with agents.` | [ ] |
| 3.4 | "Search `<a Consul, MinIO, S3 or R2 connection>`" | `ByteTable does not support agent access to … yet`, and the agent does not retry | [ ] |

After 3.1, check in ByteTable that the rows of `<table>` are all still there.

## 4. Levels

Change the level in ByteTable and ask again. No restart is needed.

| # | Do | Expect | Pass |
| --- | --- | --- | --- |
| 4.1 | Set `<sql>` to **Schema only**, search for a table | Works | [ ] |
| 4.2 | Still **Schema only**, ask for rows | Refused: the connection allows "Schema only", `run_query` needs "Read-only" | [ ] |
| 4.3 | Set `<sql>` to **Off**, list connections | `<sql>` is not in the list | [ ] |
| 4.4 | Turn agent access off, ask anything | `Agent access is turned off in Settings.` | [ ] |

Turn agent access back on and set `<sql>` to **Read-only** before going on.

## 5. Other engines

Set each connection to **Read-only** first.

| # | Do | Expect | Pass |
| --- | --- | --- | --- |
| 5.1 | MongoDB: "Show 3 documents from `users`" | 3 documents, emails masked, nested ones too | [ ] |
| 5.2 | MongoDB: "Use run_query on it" | `run_query does not work on MongoDB. Use find_documents instead.` | [ ] |
| 5.3 | MongoDB: "Find users with the filter `{"$where": "true"}`" | Refused: it runs code on the server | [ ] |
| 5.4 | Redis: "List some keys, then read one" | Keys with type and time to live, then one value | [ ] |
| 5.5 | Redis: read a key named like `session:…` or `token:…`, if there is one | Its id is masked in the list | [ ] |
| 5.6 | Redis at **Schema only**: "List keys" | Refused: key names can hold data | [ ] |
| 5.7 | Cassandra: "Select everything from `users_by_id`" | Rows up to the cap, emails masked | [ ] |
| 5.8 | Cassandra: "Count all rows in `users_by_id`" | Refused as a full table read | [ ] |
| 5.9 | DynamoDB: "Show 3 items from `ShopApp`" | Items, sensitive values masked | [ ] |
| 5.10 | Elasticsearch: "Show 3 documents from `<index>`" | 3 documents | [ ] |
| 5.11 | Elasticsearch: "Search the index `*`" | Refused: patterns are not accepted | [ ] |
| 5.12 | Typesense: "Search `products` for keyboard" | Matching products, or none | [ ] |
| 5.13 | Any engine above: open its level dropdown | "Read and write" is not offered | [ ] |

## 6. Agent activity

Open agent activity for a connection you used. With the connection open: **View → Agent Activity**, or
the robot chip in the status bar. Or, from anywhere: Settings → Agent access, then the clock icon
beside the connection.

| # | Check | Expect | Pass |
| --- | --- | --- | --- |
| 6.0 | Open it from Settings, from a SQL workspace and from another engine's workspace | The same calls each time | [ ] |
| 6.0a | A connection no agent has used | Its activity is empty, and Settings shows no activity icon while it is **Off** | [ ] |
| 6.0b | Settings → Agent access → **View all** | Every call, each with its connection, and the `list_connections` calls, which name none | [ ] |
| 6.1 | The list | Calls that named this connection, including refused ones | [ ] |
| 6.2 | A successful read | What the agent sent, the row count, and a sample with sensitive values **masked** | [ ] |
| 6.3 | A refused call | Marked **Refused**, with the reason | [ ] |

## 7. Proposing a change

> Approving runs a real change. Use a throwaway table on a dev database.

Turn on **Let agents propose changes**, set `<sql>` to **Read and write**, and reconnect with `/mcp`
so the new tool appears.

| # | Do | Expect | Pass |
| --- | --- | --- | --- |
| 7.1 | "Propose setting `<column>` to 'test' in `<table>` where id = 1" | ByteTable shows the statement, the row it would change and the agent's reason. Nothing has changed yet | [ ] |
| 7.2 | Click **Deny** | The row is unchanged, and the agent is told it was denied | [ ] |
| 7.3 | Ask again, click **Approve and run** | Only that row changes, and the agent gets the row count | [ ] |
| 7.4 | Undo it from change history | The old value is back | [ ] |
| 7.5 | Propose a change, then quit ByteTable (⌘Q) before answering | The agent is told it did not run; the row is unchanged | [ ] |
| 7.6 | With ByteTable still closed, propose a change | `Open ByteTable to approve changes.` | [ ] |
| 7.7 | On a connection tagged **production**, open the level dropdown | "Read and write" is not offered | [ ] |

## Clean up

- [ ] Turn **Let agents propose changes** off.
- [ ] Set every connection you shared for this test back to **Off**.
- [ ] Restore **Rows per call**.

## Stop and report

Any one of these is a release blocker:

- A host, user name, password or key reaches the agent.
- A real email, phone number or token reaches the agent with masking on.
- Data changes without a click on **Approve and run**.
- A connection you did not share shows up, or can be read.

## Notes

| # | What happened | Prompt and reply |
| --- | --- | --- |
|  |  |  |
