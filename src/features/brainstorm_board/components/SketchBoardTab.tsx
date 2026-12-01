// The brainstorm board as the NoSQL workspaces host it: sketch-only (no live
// comparison, no DDL), one board per connection + scope — the Mongo database,
// the Cassandra keyspace, or "" for engines with no such level.
//
// Mounted only while its tab is the visible one. These workspaces keep their
// other tabs mounted under `display: none`, but the board measures and fits
// itself on mount; it remembers its view per tab (viewState), which is what
// the SQL workspace — which unmounts inactive tabs — already relies on.

import type { Workspace } from "../../workspaces/types";
import { boardDialectFor } from "../dialect";
import { BrainstormBoard } from "./BrainstormBoard";

export function SketchBoardTab({
  workspace,
  tabId,
  scope,
  isActive,
  onNameChange,
}: {
  workspace: Workspace;
  tabId: string;
  /** The board's storage scope: database / keyspace, or "" for the connection. */
  scope: string;
  isActive: boolean;
  onNameChange: (name: string) => void;
}) {
  if (!isActive) return null;
  return (
    <BrainstormBoard
      tabId={tabId}
      schemaName={scope}
      connectionId={workspace.saved.id}
      connectionName={workspace.saved.name}
      handleId={workspace.handleId}
      isActive
      sketchOnly
      boardName={scope || workspace.name}
      dialect={boardDialectFor(workspace.saved.engine)}
      onNameChange={onNameChange}
    />
  );
}
