// A release's markdown changelog rendered as headings / bullets / rules —
// shared by the Update modal (the incoming release) and the About modal (the
// latest release).

import { parseNotes } from "../releaseNotes";
import "./ReleaseNotes.css";

export function ReleaseNotes({ body }: { body: string }) {
  return (
    <>
      {parseNotes(body).map((b, i) => {
        if (b.kind === "ul") {
          return (
            <ul className="rel-ul" key={i}>
              {b.items.map((it, j) => (
                <li key={j}>{it}</li>
              ))}
            </ul>
          );
        }
        if (b.kind === "hr") {
          return <hr className="rel-hr" key={i} />;
        }
        return (
          <div className={b.kind === "h" ? "rel-h" : "rel-p"} key={i}>
            {b.text}
          </div>
        );
      })}
    </>
  );
}
