// Reasons a workspace should not close yet. A slice that has one registers a
// guard; `guardWorkspaceClose` asks them all before it closes anything.

/** Return true to take the close over: ask the user, then call `close`. */
export type CloseGuard = (workspaceId: string, close: () => void) => boolean;

const guards: CloseGuard[] = [];

export function registerCloseGuard(guard: CloseGuard): void {
  guards.push(guard);
}

/** Close, unless a guard takes it over. */
export function closeWhenClear(workspaceId: string, close: () => void): void {
  if (!guards.some((g) => g(workspaceId, close))) close();
}
