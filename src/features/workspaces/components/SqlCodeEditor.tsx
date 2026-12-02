// CodeMirror 6 SQL editor (spec §3.7), themed to match the prototype's
// highlighted-textarea look byte-for-byte: transparent --bg0 background, mono
// 13px / line-height 1.65, accent caret, 12px/16px padding, Tab inserts two
// spaces, ⌘/Ctrl+Enter runs. The highlight palette is the §3.7 normative one:
//   keyword  → var(--accent)  (weight 500)
//   string   → #e5c07b
//   number   → #7fb8e8
//   function → #c678dd  (builtin/standard function names)
//   comment  → var(--text-faint), italic
//
// WHY CodeMirror over the prototype's regex-highlighted textarea: the spec
// recommends CM6, it parses SQL properly (no regex false-positives on e.g.
// `select` inside a string), and gives us bracket matching / undo for free.
// The visual is matched via a custom theme + HighlightStyle so the editor
// area looks like the prototype.
//
// MULTI-CURSOR (Sublime / VS Code style): ⌥-click adds a cursor, ⌥-drag selects
// a rectangular block, ⌘/Ctrl+⌥+↑/↓ stacks cursors by line, Escape collapses
// back to one. See the `allowMultipleSelections` block in the extensions below
// for the Linux Alt+click caveat.
//
// VIM MODE is opt-in via Settings ▸ Behavior ▸ SQL editor ▸ Keybindings, and
// lives in a Compartment so toggling it reconfigures a live view instead of
// re-mounting one (the same trick the font size uses). See `vimFor` below for
// why the compartment sits FIRST in the extension list.
//
// React integration is imperative (the documented CM pattern): one EditorView
// instance per mount, created in a layout effect. The buffer is controlled by
// the parent (the SQL tab's store-backed `text`): `value` prop changes that
// did NOT originate from typing (snippet/history/saved load) are reconciled
// into the view via a dispatched transaction. `onChange` fires on user edits.

import {
  acceptCompletion,
  autocompletion,
  closeCompletion,
  completionKeymap,
  snippet,
  startCompletion,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { sql } from "@codemirror/lang-sql";
import {
  bracketMatching,
  HighlightStyle,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, Prec } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  crosshairCursor,
  drawSelection,
  keymap,
  lineNumbers,
  rectangularSelection,
  tooltips,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { vim } from "@replit/codemirror-vim";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { useT } from "../../../shared/i18n/useT";
import type { Engine } from "../../../shared/types";
import { clearActiveCodeEditor, setActiveCodeEditor } from "../../../shared/ui/activeCodeEditor";

import type { EditorKeymap } from "../../settings/api";
import { useSettingsStore } from "../../settings/state";
import type { Snippet } from "../../snippets/api";

import {
  completionAddToOptions,
  completionOptionClass,
  completionTooltipClass,
  makeSqlCompletionSource,
  sqlDialectFor,
  type EditorSchema,
} from "../sqlCompletion";
import { makeSnippetCompletionSource } from "../snippetCompletion";
import { statementRangeAt } from "../sqlStatement";
import "./SqlCodeEditor.css";

/**
 * Resolve what ⌘/Ctrl+Enter (or the Run/Explain buttons) should execute from
 * the current editor state: an explicit selection wins; otherwise the single
 * statement the caret sits in. The matched range is selected in the view so
 * the user sees exactly what ran. Falls back to the whole buffer only if no
 * statement can be resolved. Returns the SQL string to run.
 */
function pickAndSelect(view: EditorView): string {
  const sel = view.state.selection.main;
  const doc = view.state.doc.toString();
  if (!sel.empty) return doc.slice(sel.from, sel.to);
  const range = statementRangeAt(doc, sel.head);
  if (!range) return doc;
  view.dispatch({ selection: { anchor: range.from, head: range.to } });
  return doc.slice(range.from, range.to);
}

/** Imperative handle: lets the toolbar's Run/Explain buttons resolve the same
 *  statement-at-cursor the keyboard shortcut uses. */
export interface SqlCodeEditorHandle {
  /** Select and return the statement at the caret (or the selection). */
  pickStatement: () => string;
  /** Dismiss the open autocomplete popup, if any (used when loading a file). */
  dismissCompletion: () => void;
  /**
   * Put the caret on `[from, to)`, select it, scroll it into view and focus the
   * editor — the results pane's "Go to statement", which walks the user from a
   * failed result tab back to the SQL that produced it. Offsets outside the
   * current document are ignored.
   */
  revealRange: (from: number, to: number) => void;
  /**
   * Expand a snippet `template` at the caret, tab stops and all, and focus the
   * editor. Returns false before the view exists, so a caller that must know
   * whether it landed can retry.
   *
   * Distinct from `insertSnippetIntoActiveEditor`, which targets the
   * LAST-FOCUSED editor wherever it is: this one targets THIS editor, which is
   * what a tab opened specifically to receive a snippet needs — on mount it has
   * never been focused, so the registry does not know about it yet.
   */
  insertSnippet: (template: string) => boolean;
}

/** §3.7 highlight palette, mapped onto lezer tags. Colors are literal where
 *  the spec gives a hex; the keyword color reads the live --accent token. */
const sqlHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--accent)", fontWeight: "500" },
  { tag: [tags.operatorKeyword, tags.modifier], color: "var(--accent)", fontWeight: "500" },
  { tag: [tags.string, tags.special(tags.string)], color: "#e5c07b" },
  { tag: [tags.number, tags.bool, tags.null], color: "#7fb8e8" },
  { tag: [tags.function(tags.variableName), tags.standard(tags.name)], color: "#c678dd" },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: "var(--text-faint)",
    fontStyle: "italic",
  },
  // Identifiers / punctuation fall back to the editor's default --text color.
]);

/** Editor chrome theme — matches the prototype's .sql-input / .sql-highlight
 *  rules (transparent bg over --bg0, mono 13px/1.65, 12px 16px padding, accent
 *  caret, no outline). */
const sqlTheme = EditorView.theme(
  {
    "&": {
      height: "100%",
      backgroundColor: "var(--bg0)",
      color: "var(--text)",
    },
    ".cm-scroller": {
      fontFamily: "var(--mono)",
      lineHeight: "1.65",
      overflow: "auto",
    },
    ".cm-content": {
      padding: "12px 0",
      caretColor: "var(--accent)",
    },
    ".cm-line": { padding: "0 16px" },
    "&.cm-focused": { outline: "none" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "color-mix(in oklab, var(--accent) 24%, transparent)",
    },
    // Line-number gutter: blends into the editor bg, faint digits, no border,
    // right-aligned with a small gap before the code.
    ".cm-gutters": {
      backgroundColor: "var(--bg0)",
      color: "var(--text-faint)",
      border: "none",
    },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 12px" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text)" },
    // ---- vim mode chrome (only rendered when the vim extension is active) ----
    // These live here rather than in the CSS file because the vim package ships
    // its own look as a CodeMirror BASE theme, and CM layers plain themes above
    // base themes — so these win without specificity games. The block cursor is
    // the exception (a Prec.highest theme) and is overridden in the CSS file.
    ".cm-panels": {
      backgroundColor: "var(--bg1)",
      color: "var(--text-dim)",
    },
    ".cm-panels-bottom": { borderTop: "1px solid var(--border)" },
    // The mode indicator (--NORMAL--) and the `:`/`/` prompt share this panel.
    ".cm-vim-panel": {
      fontFamily: "var(--mono)",
      fontSize: "11.5px",
      padding: "2px 16px",
      minHeight: "18px",
      alignItems: "center",
      gap: "8px",
    },
    ".cm-vim-panel input": {
      fontFamily: "var(--mono)",
      fontSize: "11.5px",
      color: "var(--text)",
      flex: "1",
      caretColor: "var(--accent)",
    },
    // `/` search hits — the package defaults to a cyan that fights the theme.
    ".cm-searchMatch": {
      backgroundColor: "color-mix(in oklab, var(--accent) 28%, transparent)",
      outline: "1px solid color-mix(in oklab, var(--accent) 45%, transparent)",
    },
  },
  { dark: true },
);

// Editor font zoom (Mod-+/Mod-=/Mod--/Mod-0). The size lives in a compartment
// so the keymap can reconfigure it live, and is persisted so it survives tab
// switches and restarts. Owns `fontSize` (removed from sqlTheme above).
const FONT_MIN = 9;
const FONT_MAX = 28;
const FONT_DEFAULT = 13;
const FONT_STORE_KEY = "bytetable.sqlEditorFontPx";

function readStoredFontPx(): number {
  const raw = Number(localStorage.getItem(FONT_STORE_KEY));
  return Number.isFinite(raw) && raw >= FONT_MIN && raw <= FONT_MAX ? raw : FONT_DEFAULT;
}

function fontSizeTheme(px: number) {
  return EditorView.theme({ "&": { fontSize: px + "px" } });
}

/**
 * The extension for a keybinding preference — vim's, or nothing at all.
 *
 * `status: true` is not cosmetic: it adds the panel under the editor that shows
 * the mode (`--NORMAL--`) AND hosts the `:`/`/` prompt. Without it, ex commands
 * and searches are typed blind. The panel is themed in SqlCodeEditor.css.
 *
 * Goes FIRST in the extension list. CodeMirror runs same-precedence DOM
 * handlers in extension order, and vim's key handling is a view plugin rather
 * than a keymap — put it after `defaultKeymap` and bindings like Escape
 * (simplifySelection) would be consumed before vim ever sees them, leaving
 * insert mode impossible to exit from a visual selection.
 */
function vimFor(mode: EditorKeymap) {
  return mode === "vim" ? vim({ status: true }) : [];
}

/** macOS shows ⌘/⌥ glyphs in the context-menu shortcut hints; other platforms
 *  show Ctrl/Alt words. Best-effort — hints are cosmetic. */
const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
const RUN_HINT = IS_MAC ? "⌘↵" : "Ctrl+↵";
const FORMAT_HINT = IS_MAC ? "⇧⌥F" : "Shift+Alt+F";

/** An open editor context menu: viewport coords + whether a selection exists
 *  (drives the Copy/Cut enablement). */
interface CtxMenu {
  x: number;
  y: number;
  hasSelection: boolean;
}

interface SqlCodeEditorProps {
  value: string;
  onChange: (value: string) => void;
  /**
   * ⌘/Ctrl+Enter handler. Receives the SQL to run: the active selection if
   * one exists, otherwise the single statement the caret sits in (see
   * statementRangeAt). Called with no argument from elsewhere means "run the
   * whole buffer" — the caller decides.
   */
  onRun: (sql?: string) => void;
  /**
   * "Run as Batch" handler — same SQL resolution as {@link onRun} (selection,
   * else the caret's statement), but forces the session-pinned batch path so
   * the statements share ONE connection (transactions / savepoints /
   * `SET SESSION` span them). Optional; the menu item hides when absent.
   */
  onRunBatch?: (sql?: string) => void;
  /** Shift+Alt+F handler — beautify the buffer (also bound to the wand FAB). */
  onFormat?: () => void;
  /** Caret offset, reported on every selection / document change (for the
   *  cursor-aware clause minimap). */
  onCaret?: (pos: number) => void;
  /** Reports whether the WHOLE buffer is selected (Mod-A / drag-select-all),
   *  so the toolbar can show "Run All". Fires on every selection change. */
  onAllSelected?: (all: boolean) => void;
  /**
   * Schema metadata (tables + each table's cached columns) for the
   * context-aware autocomplete. Read live on every keystroke via a ref, so the
   * editor never re-mounts as columns stream into the cache. Defaults to empty.
   */
  schema?: EditorSchema;
  /**
   * Engine this buffer targets. Picks the autocomplete's keyword/function
   * vocabulary (sqlKeywords) AND the parser dialect used for highlighting.
   * Omitted (or a non-SQL engine) falls back to the ANSI core / StandardSQL.
   */
  engine?: Engine;
  /**
   * The user's snippet library, already narrowed to this engine. Offered in the
   * completion list beside the schema rows and expanded with tab stops. Read
   * live via a ref like `schema`, so saving a snippet in the manager makes it
   * available in an open editor without re-mounting. Defaults to none.
   */
  snippets?: Snippet[];
  /**
   * Make the buffer inert: no typing and no text caret (query debug mode,
   * where the steps are cut from this exact text). Scrolling still works.
   */
  readOnly?: boolean;
  /**
   * Highlight `[from, to)` with `.dbg-mark` and keep it in view — the clause
   * the current debug step is about. Null for none.
   */
  mark?: readonly [number, number] | null;
  /** Line numbers in the gutter (default on). A notebook cell is a short
   *  snippet in a document, where a gutter is noise. Fixed at mount. */
  lineNumbers?: boolean;
  /** ⇧↩ handler — a notebook cell's "run, then move to the next query". The
   *  key keeps inserting a newline when this is absent. */
  onShiftEnter?: () => void;
  /** ⌥↩ / Alt+↩ handler — a notebook cell's "run, then insert a cell below".
   *  The key does nothing special when this is absent. */
  onAltEnter?: () => void;
  /** Focus the editor once it mounts (a notebook cell just added). */
  autoFocus?: boolean;
  /** The editable area's accessible name ("SQL for query 2"). Fixed at mount. */
  ariaLabel?: string;
  /**
   * Draw tooltips (the autocomplete list) on the page body instead of inside
   * the editor, so a host that clips its overflow — a notebook cell — cannot
   * cut them off. Fixed at mount.
   */
  floatingTooltips?: boolean;
}

/** Read-only: no edits, and not contenteditable, so no caret is drawn. */
function readOnlyExt(on: boolean) {
  return on ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : [];
}

export const SqlCodeEditor = forwardRef<SqlCodeEditorHandle, SqlCodeEditorProps>(
  function SqlCodeEditor(
    {
      value,
      onChange,
      onRun,
      onRunBatch,
      onFormat,
      onCaret,
      onAllSelected,
      schema,
      engine,
      snippets,
      readOnly = false,
      mark = null,
      lineNumbers: showLineNumbers = true,
      onShiftEnter,
      onAltEnter,
      autoFocus = false,
      ariaLabel,
      floatingTooltips = false,
    },
    ref,
  ) {
    const t = useT();
    const hostRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    // Live editor font size (px) + the compartment that applies it, so Mod-+/-
    // can reconfigure the font without re-mounting the view.
    const fontCompartmentRef = useRef(new Compartment());
    const fontPxRef = useRef(readStoredFontPx());
    // Keybinding set (default / vim), read straight from the settings store
    // rather than threaded through as a prop: it is a global user choice, and
    // every caller of this editor would otherwise have to forward it. Lives in
    // a compartment so flipping the setting reconfigures the open view.
    const editorKeymap = useSettingsStore((state) => state.settings.editorKeymap);
    const vimCompartmentRef = useRef(new Compartment());
    // Debug mode's read-only switch and clause highlight, reconfigured live.
    const readOnlyCompartmentRef = useRef(new Compartment());
    const markCompartmentRef = useRef(new Compartment());
    // What the view was built with, so the swap effect below can skip the
    // mount pass (where the state is already seeded with the right value).
    const mountedKeymapRef = useRef(editorKeymap);
    // Keep the latest callbacks reachable from the (mount-once) CM extensions
    // without re-creating the EditorView on every parent render.
    const onChangeRef = useRef(onChange);
    const onRunRef = useRef(onRun);
    const onRunBatchRef = useRef(onRunBatch);
    const onFormatRef = useRef(onFormat);
    const onCaretRef = useRef(onCaret);
    const onAllSelectedRef = useRef(onAllSelected);
    const onShiftEnterRef = useRef(onShiftEnter);
    const onAltEnterRef = useRef(onAltEnter);
    // Latest schema, read by the completion source on each keystroke (so columns
    // streaming into the cache appear without re-mounting the editor).
    const schemaRef = useRef<EditorSchema>(schema ?? { tables: [] });
    // Engine backing the completion vocabulary. Also read live — the prop is
    // fixed for a mounted tab in practice, but a ref keeps the source honest
    // without re-creating the extensions.
    const engineRef = useRef<Engine | undefined>(engine);
    // Live snippet library, read by its completion source per keystroke.
    const snippetsRef = useRef<Snippet[]>(snippets ?? []);
    onChangeRef.current = onChange;
    onRunRef.current = onRun;
    onRunBatchRef.current = onRunBatch;
    onFormatRef.current = onFormat;
    onCaretRef.current = onCaret;
    onAllSelectedRef.current = onAllSelected;
    onShiftEnterRef.current = onShiftEnter;
    onAltEnterRef.current = onAltEnter;
    schemaRef.current = schema ?? { tables: [] };
    engineRef.current = engine;
    snippetsRef.current = snippets ?? [];

    // The Run/Explain buttons resolve the statement at the caret through this
    // handle — the same logic as ⌘/Ctrl+Enter. Falls back to the buffer (or "")
    // before the view exists.
    useImperativeHandle(ref, () => ({
      pickStatement: () => {
        const view = viewRef.current;
        return view ? pickAndSelect(view) : value;
      },
      dismissCompletion: () => {
        const view = viewRef.current;
        if (view) closeCompletion(view);
      },
      revealRange: (from, to) => {
        const view = viewRef.current;
        if (!view || from < 0 || to > view.state.doc.length || from > to) return;
        view.dispatch({
          selection: { anchor: from, head: to },
          // `center` rather than the default nearest: the statement is being
          // jumped to from elsewhere in the UI, so it should land somewhere
          // obvious instead of just barely on screen.
          effects: EditorView.scrollIntoView(EditorSelection.range(from, to), { y: "center" }),
        });
        view.focus();
      },
      insertSnippet: (template) => {
        const view = viewRef.current;
        if (!view) return false;
        const { from, to } = view.state.selection.main;
        // `snippet()` dispatches its own change; the null is the completion it
        // would annotate the transaction with, and this is not a completion.
        snippet(template)(view, null, from, to);
        view.focus();
        return true;
      },
    }));

    useLayoutEffect(() => {
      // Apply a new font size: clamp, persist, and live-reconfigure the
      // compartment. Returns true so the binding swallows the native zoom.
      const setFontPx = (view: EditorView, px: number) => {
        const next = Math.max(FONT_MIN, Math.min(FONT_MAX, px));
        fontPxRef.current = next;
        try {
          localStorage.setItem(FONT_STORE_KEY, String(next));
        } catch {
          // Private mode / blocked storage — zoom still works for this session.
        }
        view.dispatch({
          effects: fontCompartmentRef.current.reconfigure(fontSizeTheme(next)),
        });
        return true;
      };
      const runKeymap = keymap.of([
        // Editor font zoom. Both "Mod-=" (unshifted +) and "Mod-+" (shifted)
        // grow; "Mod--" shrinks; "Mod-0" resets. preventDefault stops the
        // webview's own Ctrl/Cmd +/- page zoom from firing too.
        {
          key: "Mod-=",
          preventDefault: true,
          run: (view) => setFontPx(view, fontPxRef.current + 1),
        },
        {
          key: "Mod-+",
          preventDefault: true,
          run: (view) => setFontPx(view, fontPxRef.current + 1),
        },
        {
          key: "Mod--",
          preventDefault: true,
          run: (view) => setFontPx(view, fontPxRef.current - 1),
        },
        {
          key: "Mod-0",
          preventDefault: true,
          run: (view) => setFontPx(view, FONT_DEFAULT),
        },
        {
          key: "Mod-Enter",
          preventDefault: true,
          run: (view) => {
            onRunRef.current(pickAndSelect(view));
            return true;
          },
        },
        // Format (⇧⌥F) is handled via a physical-key dom handler below, NOT a
        // keymap binding: on macOS Option+F yields a special char as event.key,
        // so a key-based binding never matches and the char gets inserted.
        // ⇧↩: the host's "run and move on", when it has one. Returning false
        // otherwise lets the key insert its newline as before.
        {
          key: "Shift-Enter",
          run: () => {
            const handler = onShiftEnterRef.current;
            if (!handler) return false;
            handler();
            return true;
          },
        },
        {
          key: "Alt-Enter",
          preventDefault: true,
          run: () => {
            const handler = onAltEnterRef.current;
            if (!handler) return false;
            handler();
            return true;
          },
        },
        // Tab accepts the highlighted completion when the popup is open;
        // acceptCompletion returns false otherwise, so Tab falls through to
        // indentWithTab (two-space indent) below.
        { key: "Tab", run: acceptCompletion },
        // Ctrl/Cmd+Space triggers the popup manually (spec). Mod = Cmd on macOS,
        // Ctrl elsewhere; the default completionKeymap also binds Ctrl-Space.
        { key: "Mod-Space", preventDefault: true, run: startCompletion },
      ]);
      const view = new EditorView({
        parent: hostRef.current!,
        state: EditorState.create({
          doc: value,
          extensions: [
            // First, deliberately — see vimFor's comment on handler ordering.
            vimCompartmentRef.current.of(vimFor(editorKeymap)),
            showLineNumbers ? lineNumbers() : [],
            ariaLabel ? EditorView.contentAttributes.of({ "aria-label": ariaLabel }) : [],
            floatingTooltips ? tooltips({ parent: document.body, position: "fixed" }) : [],
            history(),
            drawSelection(),
            bracketMatching(),
            // Multi-cursor (Sublime / VS Code style). CodeMirror collapses a
            // multi-range selection to its main range unless this facet opts in
            // — which is why `defaultKeymap`'s ⌘/Ctrl+⌥+↑/↓ (addCursorAbove /
            // addCursorBelow) and Escape (simplifySelection) already existed but
            // did nothing. `drawSelection` above is what paints the extra
            // cursors; the browser only ever renders one.
            EditorState.allowMultipleSelections.of(true),
            // ⌥/Alt-click drops an extra cursor — the VS Code / Sublime binding.
            // NOTE for Linux: several window managers swallow Alt+click to drag
            // windows, so it may never reach us there (VS Code has the same
            // caveat and makes the modifier configurable). Nothing else in the
            // editor claims Alt+click — the ⇧⌥F format shortcut is a keydown.
            EditorView.clickAddsSelectionRange.of((event) => event.altKey),
            // ⌥/Alt-drag selects a rectangular block (one cursor per line);
            // crosshairCursor swaps the pointer while Alt is held so the mode is
            // visible before the drag starts.
            rectangularSelection(),
            crosshairCursor(),
            // Mod-Enter must win over any default binding; indentWithTab makes
            // Tab insert indentation (configured to two spaces below).
            // Prec.highest so the app's own shortcuts (Run, zoom, completion)
            // outrank vim mode: vim only swallows keys it has a mapping for, so
            // this is belt-and-braces, but "⌘↵ runs the query" should not
            // depend on vim's mapping table staying free of those keys.
            Prec.highest(runKeymap),
            // Format shortcut (⇧⌥F) by PHYSICAL key — event.code is layout- and
            // Option-char-independent, so it fires on macOS where Option+F would
            // otherwise insert a special char instead of triggering the keymap.
            // Also Prec.highest, for the same reason as runKeymap above.
            Prec.highest(
              EditorView.domEventHandlers({
                focus: (_e, v) => {
                  setActiveCodeEditor(v);
                  return false;
                },
                keydown: (e) => {
                  if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === "KeyF") {
                    e.preventDefault();
                    onFormatRef.current?.();
                    return true;
                  }
                  return false;
                },
              }),
            ),
            // Context-aware SQL autocomplete. The source reads the live schema
            // ref; CM owns caret-positioning, ↑/↓, hover/click, and blur-dismiss.
            // closeOnBlur (default) dismisses on blur; activateOnTyping pops it as
            // the user types (and right after FROM/JOIN/INTO/UPDATE).
            autocompletion({
              // Two sources, both reading live refs: the schema/keyword engine
              // and the user's snippet library. Snippets go FIRST so a matched
              // abbreviation heads the list — it is the more specific match
              // (the user named it) where a keyword row is generic.
              override: [
                makeSnippetCompletionSource(() => snippetsRef.current),
                makeSqlCompletionSource(
                  () => schemaRef.current,
                  () => engineRef.current,
                ),
              ],
              icons: false,
              tooltipClass: completionTooltipClass,
              optionClass: completionOptionClass,
              addToOptions: completionAddToOptions,
            }),
            // completionKeymap binds ↑/↓ (when open), Enter/Tab accept, Esc close,
            // Ctrl-Space trigger. Before defaultKeymap so Enter accepts (and only
            // inserts a newline when the popup is closed).
            keymap.of(completionKeymap),
            keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
            // Parser dialect for HIGHLIGHTING (completions come from the source
            // above). Resolved at mount: a tab's engine never changes, so there
            // is nothing to reconfigure.
            sql({ dialect: sqlDialectFor(engineRef.current) }),
            syntaxHighlighting(sqlHighlight),
            sqlTheme,
            // Font size lives in a compartment so Mod-+/- can reconfigure it
            // live; seeded from the persisted value. Placed after sqlTheme so
            // its `&` fontSize wins.
            fontCompartmentRef.current.of(fontSizeTheme(fontPxRef.current)),
            readOnlyCompartmentRef.current.of(readOnlyExt(readOnly)),
            markCompartmentRef.current.of([]),
            EditorState.tabSize.of(2),
            // Tab inserts two spaces (spec §3.7), via indentWithTab + a 2-space
            // indent unit (so Tab/Shift-Tab indent in two-space steps).
            indentUnit.of("  "),
            // No lineWrapping: the prototype's editor scrolls horizontally
            // (white-space: pre), so long lines extend rather than wrap.
            EditorView.updateListener.of((update) => {
              if (update.docChanged) {
                onChangeRef.current(update.state.doc.toString());
              }
              // Report caret moves (click / key / select / typing) so the
              // clause minimap can follow the cursor across statements, and
              // whether the whole buffer is selected (Mod-A) so the toolbar can
              // show "Run All".
              if (update.docChanged || update.selectionSet) {
                const sel = update.state.selection.main;
                const len = update.state.doc.length;
                onCaretRef.current?.(sel.head);
                onAllSelectedRef.current?.(len > 0 && sel.from === 0 && sel.to === len);
              }
            }),
          ],
        }),
      });
      viewRef.current = view;
      if (autoFocus) view.focus();
      // Register as the editor window-level commands act on (title bar
      // Edit ▸ Undo / Redo) — by the time a menu item runs, focus has left the
      // editor, so those commands need a handle rather than document.focus.
      if (view.hasFocus) setActiveCodeEditor(view);
      return () => {
        clearActiveCodeEditor(view);
        view.destroy();
        viewRef.current = null;
      };
      // Mount once; the buffer is reconciled via the effect below.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Swap the keybinding set when the preference changes. Reconfiguring the
    // compartment is enough to clean up after vim: its view plugin's destroy()
    // calls Vim.leaveVimMode and drops the status panel with the extension.
    // Skips the mount pass (the state is seeded with the right value above).
    useEffect(() => {
      const view = viewRef.current;
      if (!view || mountedKeymapRef.current === editorKeymap) return;
      mountedKeymapRef.current = editorKeymap;
      view.dispatch({
        effects: vimCompartmentRef.current.reconfigure(vimFor(editorKeymap)),
      });
    }, [editorKeymap]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ effects: readOnlyCompartmentRef.current.reconfigure(readOnlyExt(readOnly)) });
    }, [readOnly]);

    // The clause highlight follows the step; a range past the end of the
    // document (the text changed under a stale plan) is dropped, not clamped.
    const markFrom = mark?.[0] ?? -1;
    const markTo = mark?.[1] ?? -1;
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const valid = markFrom >= 0 && markTo > markFrom && markTo <= view.state.doc.length;
      view.dispatch({
        effects: [
          markCompartmentRef.current.reconfigure(
            valid
              ? EditorView.decorations.of(
                  Decoration.set([Decoration.mark({ class: "dbg-mark" }).range(markFrom, markTo)]),
                )
              : [],
          ),
          ...(valid
            ? [EditorView.scrollIntoView(EditorSelection.range(markFrom, markTo), { y: "nearest" })]
            : []),
        ],
      });
    }, [markFrom, markTo]);

    // Reconcile external `value` changes (snippet / history / saved-query load)
    // into the view. Skip when the doc already matches — typing updates `value`
    // through onChange, so without this guard we would dispatch a redundant
    // (cursor-resetting) transaction on every keystroke.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const current = view.state.doc.toString();
      if (current === value) return;
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
    }, [value]);

    // ---- right-click context menu (Run Selected / Run All / Format / clipboard) ----
    const [menu, setMenu] = useState<CtxMenu | null>(null);
    const closeMenu = () => setMenu(null);

    const openMenu = (e: React.MouseEvent) => {
      const view = viewRef.current;
      if (!view) return;
      e.preventDefault();
      // Point the caret at the click when there is no selection, or the click
      // lands outside the current selection — so "Run Selected" resolves to the
      // statement the user pointed at (matching native right-click behaviour).
      const sel = view.state.selection.main;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos != null && (sel.empty || pos < sel.from || pos > sel.to)) {
        view.dispatch({ selection: { anchor: pos } });
      }
      view.focus();
      // Clamp so the menu stays on screen (approx menu box ~190×230).
      const x = Math.min(e.clientX, window.innerWidth - 196);
      const y = Math.min(e.clientY, window.innerHeight - 236);
      setMenu({ x, y, hasSelection: !view.state.selection.main.empty });
    };

    // Dismiss on Escape, scroll, or window resize while the menu is open.
    useEffect(() => {
      if (!menu) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        closeMenu();
      };
      window.addEventListener("keydown", onKey);
      window.addEventListener("resize", closeMenu);
      window.addEventListener("scroll", closeMenu, true);
      return () => {
        window.removeEventListener("keydown", onKey);
        window.removeEventListener("resize", closeMenu);
        window.removeEventListener("scroll", closeMenu, true);
      };
    }, [menu]);

    const runSelected = () => {
      const view = viewRef.current;
      if (view) onRunRef.current(pickAndSelect(view));
      closeMenu();
    };
    const runSelectedAsBatch = () => {
      const view = viewRef.current;
      if (view) onRunBatchRef.current?.(pickAndSelect(view));
      closeMenu();
    };
    const runAll = () => {
      onRunRef.current();
      closeMenu();
    };
    const format = () => {
      onFormatRef.current?.();
      closeMenu();
    };
    const copySelection = async () => {
      const view = viewRef.current;
      const sel = view?.state.selection.main;
      if (view && sel && !sel.empty) {
        try {
          await navigator.clipboard.writeText(view.state.sliceDoc(sel.from, sel.to));
        } catch {
          // Clipboard blocked (permissions) — nothing to do.
        }
      }
      closeMenu();
    };
    const cutSelection = async () => {
      const view = viewRef.current;
      const sel = view?.state.selection.main;
      if (view && sel && !sel.empty) {
        try {
          await navigator.clipboard.writeText(view.state.sliceDoc(sel.from, sel.to));
          view.dispatch({ changes: { from: sel.from, to: sel.to, insert: "" } });
          view.focus();
        } catch {
          // Clipboard blocked — leave the buffer untouched.
        }
      }
      closeMenu();
    };
    const pasteAtCursor = async () => {
      const view = viewRef.current;
      if (view) {
        try {
          const text = await navigator.clipboard.readText();
          const sel = view.state.selection.main;
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert: text },
            selection: { anchor: sel.from + text.length },
          });
          view.focus();
        } catch {
          // Clipboard read blocked — nothing pasted.
        }
      }
      closeMenu();
    };

    return (
      <>
        <div className="sql-cm" ref={hostRef} onContextMenu={openMenu} />
        {menu
          ? createPortal(
              <div
                className="sql-ctx-overlay"
                onMouseDown={closeMenu}
                onContextMenu={(e) => {
                  e.preventDefault();
                  closeMenu();
                }}
              >
                <div
                  className="sql-ctx-menu"
                  role="menu"
                  style={{ left: menu.x, top: menu.y }}
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <button className="sql-ctx-item" role="menuitem" onClick={runSelected}>
                    <span>{t("ws.ctx.runSelected")}</span>
                    <span className="sql-ctx-key">{RUN_HINT}</span>
                  </button>
                  <button className="sql-ctx-item" role="menuitem" onClick={runAll}>
                    <span>{t("ws.ctx.runAll")}</span>
                  </button>
                  {onRunBatchRef.current ? (
                    <button className="sql-ctx-item" role="menuitem" onClick={runSelectedAsBatch}>
                      <span>{t("ws.ctx.runBatch")}</span>
                    </button>
                  ) : null}
                  <button className="sql-ctx-item" role="menuitem" onClick={format}>
                    <span>{t("ws.ctx.format")}</span>
                    <span className="sql-ctx-key">{FORMAT_HINT}</span>
                  </button>
                  <div className="sql-ctx-sep" />
                  <button
                    className="sql-ctx-item"
                    role="menuitem"
                    onClick={copySelection}
                    disabled={!menu.hasSelection}
                  >
                    <span>{t("menu.edit.copy")}</span>
                  </button>
                  <button
                    className="sql-ctx-item"
                    role="menuitem"
                    onClick={cutSelection}
                    disabled={!menu.hasSelection}
                  >
                    <span>{t("menu.edit.cut")}</span>
                  </button>
                  <button className="sql-ctx-item" role="menuitem" onClick={pasteAtCursor}>
                    <span>{t("menu.edit.paste")}</span>
                  </button>
                </div>
              </div>,
              document.body,
            )
          : null}
      </>
    );
  },
);
