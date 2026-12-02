// Desktop icons along the right edge: Windows and Linux. The demo is dressed
// as macOS, so these say plainly that ByteTable runs on all three; a click
// opens the Download dialog on that OS's tab.

import { siLinux } from "simple-icons";

import { openDownload } from "../downloadDialog";
import "./DesktopIcons.css";

export function DesktopIcons() {
  return (
    <nav className="demo-desk-icons" aria-label="Also on Windows and Linux">
      <button
        type="button"
        className="demo-desk-icon"
        title="ByteTable for Windows"
        onClick={() => openDownload("windows")}
      >
        <span className="demo-desk-tile tone-win" aria-hidden>
          {/* The four-pane window mark. */}
          <svg viewBox="0 0 24 24">
            <rect x="3" y="3" width="8.4" height="8.4" rx="0.6" />
            <rect x="12.6" y="3" width="8.4" height="8.4" rx="0.6" />
            <rect x="3" y="12.6" width="8.4" height="8.4" rx="0.6" />
            <rect x="12.6" y="12.6" width="8.4" height="8.4" rx="0.6" />
          </svg>
        </span>
        <span className="demo-desk-label">Windows</span>
      </button>
      <button
        type="button"
        className="demo-desk-icon"
        title="ByteTable for Linux"
        onClick={() => openDownload("linux")}
      >
        <span className="demo-desk-tile tone-linux" aria-hidden>
          <svg viewBox="0 0 24 24">
            <path d={siLinux.path} />
          </svg>
        </span>
        <span className="demo-desk-label">Linux</span>
      </button>
    </nav>
  );
}
