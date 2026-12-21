// JSON drawn with the value editor's colours, for read-only previews (the
// export dialog) where a whole editor would be more than the job needs.
// Every run is a React text node, so the text is never parsed as HTML.

import { jsonRuns } from "../kvText";

export function CkvJson({ text, className }: { text: string; className?: string }) {
  return (
    <pre className={className}>
      {jsonRuns(text).map((r, i) =>
        r.tok ? (
          <span key={i} className={"ckv-j-" + r.tok}>
            {r.text}
          </span>
        ) : (
          r.text
        ),
      )}
    </pre>
  );
}
