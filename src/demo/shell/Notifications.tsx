// Top-right notification stack: the welcome note, and a "needs the desktop
// app" notice each time the demo hits a command it doesn't fake.

import { useEffect, useRef, useState } from "react";

import { UNAVAILABLE_EVENT } from "../bridge";
import { LINKS } from "../links";
import { openDownload } from "../downloadDialog";
import "./Notifications.css";

interface Note {
  id: number;
  title: string;
  body: string;
  download?: boolean;
}

const WELCOME_DELAY_MS = 2200;
const AUTO_DISMISS_MS = 7000;

export function Notifications() {
  const [notes, setNotes] = useState<Note[]>([]);
  const nextId = useRef(1);
  const seen = useRef(new Set<string>());

  const push = (note: Omit<Note, "id">) => {
    const id = nextId.current++;
    setNotes((list) => [...list.slice(-2), { ...note, id }]);
    window.setTimeout(() => dismiss(id), AUTO_DISMISS_MS);
  };
  const dismiss = (id: number) => setNotes((list) => list.filter((n) => n.id !== id));

  useEffect(() => {
    const timer = window.setTimeout(
      () =>
        push({
          title: "Live demo",
          body: "ByteTable's own interface, running in your browser on sample data. No real database is connected. Explore it, or press ▶ in Features to see one in action.",
        }),
      WELCOME_DELAY_MS,
    );
    const onUnavailable = (event: Event) => {
      const { cmd, message } = (event as CustomEvent<{ cmd: string; message: string }>).detail;
      if (seen.current.has(cmd)) return;
      seen.current.add(cmd);
      push({ title: "Desktop only", body: message, download: true });
    };
    window.addEventListener(UNAVAILABLE_EVENT, onUnavailable);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener(UNAVAILABLE_EVENT, onUnavailable);
    };
    // push/dismiss only touch refs and the state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="demo-notes" aria-live="polite">
      {notes.map((note) => (
        <div key={note.id} className="demo-note" role="status">
          <img className="demo-note-icon" src={LINKS.icon} alt="" />
          <div className="demo-note-text">
            <strong>{note.title}</strong>
            <p>{note.body}</p>
          </div>
          <div className="demo-note-actions">
            {note.download && (
              <button type="button" className="is-primary" onClick={() => openDownload()}>
                Download
              </button>
            )}
            <button type="button" onClick={() => dismiss(note.id)}>
              Close
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
