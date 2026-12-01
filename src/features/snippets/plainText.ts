// A snippet body as plain text, for somewhere that has no tab stops: a shell's
// single-line prompt. `#{1:table}` becomes `table`, a bare `#{2}` / `#{0}`
// becomes nothing — the same text CodeMirror would show before the first Tab.

/** The snippet's text with its tab stops filled by their placeholders. */
export function snippetPlainText(body: string): string {
  return body.replace(/#\{\d+(?::([^}]*))?\}/g, (_, label: string | undefined) => label ?? "");
}
