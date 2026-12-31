// What every Elasticsearch view needs from its workspace: the cluster as last
// read, what may be changed, and one way to make a change and say how it went.

import { createContext, useContext } from "react";

import type { Overview } from "./api";
import type { SignIn } from "./request";
import type { EsView } from "./workspaceTabs";

/** A kind of change. Each needs its own privilege in Elasticsearch. */
export type Action = "write" | "create" | "delete" | "close" | "settings" | "mapping" | "alias";

export interface EsContextValue {
  workspaceId: string;
  handleId: string;
  production: boolean;
  signIn: SignIn;
  all: Overview;
  /** Bumped after every change; views read again when it moves. */
  rev: number;
  /** Why `action` cannot be used on `target` now, or null: the workspace is
   *  read-only, or this sign-in was refused it before. */
  blocked: (action: Action, target?: string) => string | null;
  /** Remember that the sign-in was refused `action`. */
  refuse: (action: Action, target: string, why: string) => void;
  /** Make a change: say how it went, turn the action off when the privilege is
   *  missing, and have the views read again. Resolves true when it worked. */
  attempt: (
    action: Action,
    target: string,
    change: () => Promise<unknown>,
    said: string,
  ) => Promise<boolean>;
  changed: () => void;
  open: (name: string, view?: EsView) => void;
  copy: (text: string, said: string) => void;
}

export const EsContext = createContext<EsContextValue | null>(null);

export function useEs(): EsContextValue {
  const value = useContext(EsContext);
  if (!value) throw new Error("useEs outside an Elasticsearch workspace");
  return value;
}
