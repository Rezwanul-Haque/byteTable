// The CodeMirror view the user was last editing, so window-level commands can
// reach it after focus has moved away.
//
// WHY: the title bar's Edit ▸ Undo ran `document.execCommand("undo")`, which
// acts on the FOCUSED element. Clicking a menu item takes focus out of the
// editor first, so by the time the command runs there is nothing to undo —
// the item looked like it did one step and then stopped working. CodeMirror
// owns its own history anyway (`@codemirror/commands`), and its `undo`/`redo`
// take a view rather than reading focus, so all we need is a handle on the
// right view.
//
// The registry holds the LAST-FOCUSED view, not the currently-focused one:
// that is exactly the view the user means when they reach for the menu.
// SqlCodeEditor registers on focus and clears on unmount (a destroyed view
// would throw if a command reached it).

import { snippet } from "@codemirror/autocomplete";
import { redo, undo } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";

let active: EditorView | null = null;

/** Remember `view` as the editor the user is working in (called on focus). */
export function setActiveCodeEditor(view: EditorView): void {
  active = view;
}

/** Forget `view` if it is still the registered one (called on unmount). */
export function clearActiveCodeEditor(view: EditorView): void {
  if (active === view) active = null;
}

/**
 * Run undo / redo against the last-focused editor. Returns false when there is
 * no editor to act on, so the caller can fall back to `execCommand` for plain
 * inputs and textareas.
 */
export function runCodeEditorHistory(cmd: "undo" | "redo"): boolean {
  if (!active) return false;
  const ran = cmd === "undo" ? undo(active) : redo(active);
  // Keep the caret where the user can see it — the menu click blurred it.
  active.focus();
  // `undo`/`redo` return false with an empty history; the command still
  // "belongs" to the editor, so report handled either way rather than letting
  // execCommand loose on a contenteditable CodeMirror manages.
  return ran || true;
}

/**
 * Insert a snippet `template` at the caret of the last-focused editor,
 * replacing the selection if there is one. Returns false when there is no
 * editor to insert into, so the caller can say so instead of silently doing
 * nothing.
 *
 * Goes through the registry for the same reason undo/redo does: the snippet
 * library is a DRAWER, so clicking a snippet has already moved focus out of
 * the editor by the time this runs — "the view the user means" is the
 * last-focused one, not the focused one.
 *
 * Uses CodeMirror's own `snippet()`, so `#{1:label}` fields become real tab
 * stops (Tab / Shift-Tab between them, `#{0}` for the final caret) rather than
 * literal text the user has to clean up.
 */
export function insertSnippetIntoActiveEditor(
  template: string,
  opts?: { visibleOnly?: boolean },
): boolean {
  if (!active) return false;
  // A workspace that keeps hidden tabs mounted (the NoSQL ones, under
  // `display: none`) can leave the last-focused editor on a tab nobody can
  // see; inserting there would be invisible. Such a caller asks for a visible
  // editor and falls back to something else.
  if (opts?.visibleOnly && active.dom.offsetParent === null) return false;
  const { from, to } = active.state.selection.main;
  // `snippet()` dispatches the change itself; the `completion` argument is only
  // used to annotate the transaction as a completion pick, which this is not.
  snippet(template)(active, null, from, to);
  active.focus();
  return true;
}
