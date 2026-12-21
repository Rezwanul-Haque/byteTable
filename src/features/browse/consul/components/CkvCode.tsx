// The Consul value editor: CodeMirror 6 with line numbers, colours for JSON,
// YAML and HCL, and folding.
//
// The folding and language rules are the slice's own (`../kvText.ts`), handed
// to CodeMirror as a fold service and stream tokenizers, so the editor needs no
// language package and the rules stay testable without a DOM.
//
// Tab indents by two spaces. Shift+Tab is left alone, so it still moves focus
// out of the editor: a keyboard user is never trapped in it.

import { defaultKeymap, history, historyKeymap, indentMore } from "@codemirror/commands";
import {
  codeFolding,
  foldEffect,
  foldGutter,
  foldService,
  foldedRanges,
  HighlightStyle,
  indentUnit,
  StreamLanguage,
  syntaxHighlighting,
  unfoldAll,
  unfoldEffect,
  type StreamParser,
} from "@codemirror/language";
import { Compartment, EditorState, RangeSet, type Text } from "@codemirror/state";
import {
  EditorView,
  GutterMarker,
  drawSelection,
  gutterLineClass,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef } from "react";

import { t as translate } from "../../../../shared/i18n";
import { foldAllStarts, foldEnd, type KvLang } from "../kvText";

export interface CkvCodeHandle {
  /** Fold every block except one that wraps the whole value. */
  foldAll: () => void;
  unfoldAll: () => void;
  focus: () => void;
}

interface CkvCodeProps {
  value: string;
  onChange: (value: string) => void;
  lang: KvLang;
  /** 1-based line of a problem, marked in the gutter. */
  errLine?: number | null;
  readOnly?: boolean;
  /** Accessible name of the text area. */
  label: string;
  /** Told how many blocks are folded, whenever that changes. */
  onFoldCount?: (count: number) => void;
  /** A range to select and scroll into view (a search match), or null. */
  reveal?: { from: number; to: number } | null;
  /** Names the match being shown (the text and which one). The editor jumps
   *  when this changes, and not when typing merely moves the range. */
  revealKey?: string;
}

// -- language ---------------------------------------------------------------

interface LineState {
  /** Still before the first word of the line. */
  start: boolean;
  /** The previous character was whitespace (or the line start). */
  gap: boolean;
}

const jsonParser: StreamParser<null> = {
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) {
      return stream.match(/^\s*:/, false) ? "propertyName" : "string";
    }
    if (stream.match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/)) return "number";
    if (stream.match(/^(?:true|false)\b/)) return "bool";
    if (stream.match(/^null\b/)) return "null";
    if (stream.match(/^[{}[\],:]/)) return "punctuation";
    stream.next();
    return null;
  },
};

/** YAML and HCL: a name before `:` or `=`, comments, strings, words that read
 *  as booleans, numbers. Enough to read a config by eye. */
const configParser = (comment: RegExp): StreamParser<LineState> => ({
  startState: () => ({ start: true, gap: true }),
  token(stream, state) {
    if (stream.sol()) {
      state.start = true;
      state.gap = true;
    }
    if (stream.eatSpace()) {
      state.gap = true;
      return null;
    }
    if (state.start && stream.match(/^- /)) return null;
    const wasStart = state.start;
    const wasGap = state.gap;
    state.start = false;
    state.gap = false;
    if (wasGap && stream.match(comment)) {
      stream.skipToEnd();
      return "comment";
    }
    if (wasStart && stream.match(/^[\w.-]+(?=[ \t]*[:=])/)) return "propertyName";
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/) || stream.match(/^'(?:[^'\\]|\\.)*'?/)) return "string";
    if (stream.match(/^(?:true|false|null|yes|no|on|off)\b/)) return "bool";
    if (stream.match(/^-?\d+(?:\.\d+)?\b/)) return "number";
    if (!stream.match(/^[\w.-]+/)) stream.next();
    return null;
  },
});

const LANGUAGE: Record<KvLang, StreamLanguage<unknown> | null> = {
  json: StreamLanguage.define(jsonParser),
  yaml: StreamLanguage.define(configParser(/^#/)),
  hcl: StreamLanguage.define(configParser(/^(?:#|\/\/)/)),
  text: null,
};

/** The same colours JSON cells use elsewhere in ByteTable (`.jx-*`). */
const highlight = HighlightStyle.define([
  { tag: tags.propertyName, color: "#61afef" },
  { tag: tags.string, color: "#98c379" },
  { tag: tags.number, color: "#d19a66" },
  { tag: tags.bool, color: "#c678dd" },
  { tag: tags.null, color: "#e06c75" },
  { tag: tags.punctuation, color: "var(--text-dim)" },
  { tag: tags.comment, color: "var(--text-dim)", fontStyle: "italic" },
]);

// -- folding ----------------------------------------------------------------

/** A document's lines, split once per document rather than once per line the
 *  fold gutter asks about. */
const lineCache = new WeakMap<Text, string[]>();
const linesOf = (doc: Text): string[] => {
  let lines = lineCache.get(doc);
  if (!lines) {
    lines = doc.toString().split("\n");
    lineCache.set(doc, lines);
  }
  return lines;
};

const folding = (lang: KvLang) =>
  foldService.of((state, lineStart) => {
    const line = state.doc.lineAt(lineStart);
    const end = foldEnd(linesOf(state.doc), line.number - 1, lang);
    if (end < line.number) return null;
    // From the end of the opening line to the end of the closing one, so the
    // folded block reads as one line.
    return { from: line.to, to: state.doc.line(end + 1).to };
  });

/** What stands in for a folded block: how many lines it hides, and how it
 *  closes. */
interface Placeholder {
  lines: number;
  closer: string;
}

const foldChrome = codeFolding({
  preparePlaceholder(state, range): Placeholder {
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to);
    return { lines: last.number - first, closer: last.text.trim() };
  },
  placeholderDOM(_view, onclick, prepared: Placeholder) {
    const chip = document.createElement("span");
    chip.className = "ckv-fold-chip";
    chip.textContent =
      " " +
      translate("consul.kv.ed.foldedLines", { count: prepared.lines }) +
      (prepared.closer && /^[}\]]/.test(prepared.closer) ? " " + prepared.closer : "");
    chip.title = translate("consul.kv.ed.unfold");
    chip.onclick = onclick;
    return chip;
  },
});

const foldArrows = foldGutter({
  markerDOM(open) {
    const el = document.createElement("span");
    el.className = "msym ckv-fold-arrow" + (open ? "" : " folded");
    el.textContent = open ? "expand_more" : "chevron_right";
    el.title = translate(open ? "consul.kv.ed.fold" : "consul.kv.ed.unfold");
    return el;
  },
});

// -- the error line ----------------------------------------------------------

class ErrLineMarker extends GutterMarker {
  elementClass = "ckv-err-line";
}
const errMarker = new ErrLineMarker();

const errLineExt = (doc: Text, line: number | null | undefined) => {
  if (!line || line < 1 || line > doc.lines) return [];
  return gutterLineClass.of(RangeSet.of([errMarker.range(doc.line(line).from)]));
};

// -- chrome -----------------------------------------------------------------

const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--bg0)", color: "var(--text)", fontSize: "13px" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.65", overflow: "auto" },
  ".cm-content": { padding: "12px 0", caretColor: "var(--accent)", tabSize: "2" },
  ".cm-line": { padding: "0 16px 0 10px" },
  "&.cm-focused": { outline: "none" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "color-mix(in oklab, var(--accent) 30%, transparent)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--bg1)",
    color: "var(--text-dim)",
    border: "none",
    borderRight: "1px solid var(--border)",
  },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 2px 0 12px", minWidth: "28px" },
  ".cm-foldGutter .cm-gutterElement": { padding: "0 3px 0 0", width: "20px" },
  ".cm-activeLineGutter": { backgroundColor: "transparent" },
  ".cm-foldPlaceholder": { background: "none", border: "none", padding: "0", margin: "0" },
});

const insertTwoSpaces = (view: EditorView): boolean => {
  if (view.state.readOnly) return false;
  // With a selection, Tab indents the selected lines; otherwise it types.
  if (!view.state.selection.main.empty) return indentMore(view);
  view.dispatch(view.state.replaceSelection("  "), { scrollIntoView: true, userEvent: "input" });
  return true;
};

export const CkvCode = forwardRef<CkvCodeHandle, CkvCodeProps>(function CkvCode(
  { value, onChange, lang, errLine, readOnly = false, label, onFoldCount, reveal, revealKey },
  ref,
) {
  const host = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langSlot = useRef(new Compartment());
  const readOnlySlot = useRef(new Compartment());
  const errSlot = useRef(new Compartment());
  const labelSlot = useRef(new Compartment());
  // The latest callbacks, so the editor is built once and never re-created
  // because a parent re-rendered.
  const onChangeRef = useRef(onChange);
  const onFoldCountRef = useRef(onFoldCount);
  const lastFoldCount = useRef(0);
  useLayoutEffect(() => {
    onChangeRef.current = onChange;
    onFoldCountRef.current = onFoldCount;
  });

  const langExt = (l: KvLang) => [LANGUAGE[l] ?? [], folding(l)];
  const readOnlyExt = (ro: boolean) => [EditorState.readOnly.of(ro), EditorView.editable.of(!ro)];
  const labelExt = (text: string) => EditorView.contentAttributes.of({ "aria-label": text });

  useEffect(() => {
    if (!host.current) return;
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          foldChrome,
          foldArrows,
          history(),
          drawSelection(),
          indentUnit.of("  "),
          EditorState.tabSize.of(2),
          syntaxHighlighting(highlight),
          keymap.of([{ key: "Tab", run: insertTwoSpaces }, ...defaultKeymap, ...historyKeymap]),
          theme,
          langSlot.current.of(langExt(lang)),
          readOnlySlot.current.of(readOnlyExt(readOnly)),
          labelSlot.current.of(labelExt(label)),
          errSlot.current.of([]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) onChangeRef.current(update.state.doc.toString());
            const count = foldedRanges(update.state).size;
            if (count !== lastFoldCount.current) {
              lastFoldCount.current = count;
              onFoldCountRef.current?.(count);
            }
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Built once. Later prop changes are applied by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A value set from outside (Format, Use their value, Discard) replaces the
  // document in one transaction, which is also one undo step.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.doc.toString() === value) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: langSlot.current.reconfigure(langExt(lang)) });
  }, [lang]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: readOnlySlot.current.reconfigure(readOnlyExt(readOnly)) });
  }, [readOnly]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: labelSlot.current.reconfigure(labelExt(label)) });
  }, [label]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: errSlot.current.reconfigure(errLineExt(view.state.doc, errLine)) });
    // Re-anchored whenever the text changes, since the line may have moved.
  }, [errLine, value]);

  // Jump to a search match: unfold whatever hides it, select it, centre it.
  // Keyed on where the match is, so typing elsewhere does not pull the caret back.
  const revealFrom = reveal?.from;
  const revealTo = reveal?.to;
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (revealFrom === undefined || revealTo === undefined) {
      // Nothing to show any more: drop the selection the last match left.
      const head = view.state.selection.main.head;
      if (!view.hasFocus) view.dispatch({ selection: { anchor: head } });
      return;
    }
    if (revealTo > view.state.doc.length) return;
    const hiding: { from: number; to: number }[] = [];
    foldedRanges(view.state).between(revealFrom, revealTo, (from, to) => {
      hiding.push({ from, to });
    });
    view.dispatch({
      effects: [
        ...hiding.map((r) => unfoldEffect.of(r)),
        EditorView.scrollIntoView(revealFrom, { y: "center" }),
      ],
      selection: { anchor: revealFrom, head: revealTo },
    });
    // Only when the target moves or the user asks for the next one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealFrom === undefined, revealKey]);

  useImperativeHandle(
    ref,
    () => ({
      foldAll() {
        const view = viewRef.current;
        if (!view) return;
        const doc = view.state.doc;
        const lines = linesOf(doc);
        unfoldAll(view);
        const effects = foldAllStarts(doc.toString(), lang).flatMap((i) => {
          const end = foldEnd(lines, i, lang);
          if (end <= i) return [];
          return [foldEffect.of({ from: doc.line(i + 1).to, to: doc.line(end + 1).to })];
        });
        if (effects.length) view.dispatch({ effects });
      },
      unfoldAll() {
        if (viewRef.current) unfoldAll(viewRef.current);
      },
      focus() {
        viewRef.current?.focus();
      },
    }),
    [lang],
  );

  return <div className="ckv-code" ref={host} />;
});
