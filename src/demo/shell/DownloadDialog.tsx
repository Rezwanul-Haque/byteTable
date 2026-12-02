// Download dialog: the terminal one-liners per OS, opened on the visitor's own
// OS, each with a copy button. Installer files live on the GitHub release page,
// which the footer links to.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  closeDownload,
  getDownloadOpen,
  getDownloadSession,
  getRequestedOs,
  subscribeDownload,
} from "../downloadDialog";
import {
  detectOs,
  DOWNLOADS,
  OS_LABEL,
  RELEASES_URL,
  type InstallCommand,
  type Os,
} from "../downloads";
import { featureHtml } from "../features/catalog";
import { LINKS } from "../links";
import "./DownloadDialog.css";

declare const __DEMO_VERSION__: string;
declare const __DEMO_RELEASE__: { version: string } | null;

/** The latest release's version when the build knew it, else this build's. */
const VERSION =
  (typeof __DEMO_RELEASE__ !== "undefined" && __DEMO_RELEASE__?.version) || __DEMO_VERSION__;

const ORDER: Os[] = ["macos", "windows", "linux"];

export function DownloadDialog() {
  const open = useSyncExternalStore(subscribeDownload, getDownloadOpen);
  const session = useSyncExternalStore(subscribeDownload, getDownloadSession);
  const [os, setOs] = useState<Os>(() => getRequestedOs() ?? detectOs(navigator));
  // Each opening starts on the tab its opener asked for (the desktop's
  // Windows / Linux icons), else the visitor's own OS — reset during render.
  const [seenSession, setSeenSession] = useState(session);
  if (seenSession !== session) {
    setSeenSession(session);
    setOs(getRequestedOs() ?? detectOs(navigator));
  }
  const dialog = useRef<HTMLDivElement>(null);

  // Focus into the dialog on open, back to where it came from on close; Esc
  // closes.
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && closeDownload();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      before?.focus?.();
    };
  }, [open]);

  if (!open) return null;
  const options = DOWNLOADS[os];

  return (
    <div
      className="dl-scrim"
      onPointerDown={(e) => e.target === e.currentTarget && closeDownload()}
    >
      <div
        className="dl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dl-title"
        tabIndex={-1}
        ref={dialog}
      >
        <header className="dl-head">
          <img src={LINKS.icon} alt="" className="dl-icon" />
          <div>
            <h2 id="dl-title">Download ByteTable</h2>
            <p>v{VERSION} · free and open source · no sign-up</p>
          </div>
          <button type="button" className="dl-close" aria-label="Close" onClick={closeDownload}>
            <span className="msym" aria-hidden>
              close
            </span>
          </button>
        </header>

        <div className="dl-tabs" role="tablist" aria-label="Operating system">
          {ORDER.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={os === id}
              className={"dl-tab" + (os === id ? " is-active" : "")}
              onClick={() => setOs(id)}
            >
              {OS_LABEL[id]}
            </button>
          ))}
        </div>

        <section className="dl-section" role="tabpanel" aria-label={OS_LABEL[os]}>
          <h3>Install from your terminal</h3>
          {options.commands.map((c) => (
            <Command key={c.command} cmd={c} />
          ))}
          {options.note && (
            <p
              className="dl-note"
              dangerouslySetInnerHTML={{ __html: featureHtml(options.note) }}
            />
          )}
        </section>

        <footer className="dl-foot">
          <a href={RELEASES_URL} target="_blank" rel="noopener">
            Prefer an installer (.dmg, .exe, .deb…)? Get it from GitHub Releases
            <span className="msym" aria-hidden>
              open_in_new
            </span>
          </a>
        </footer>
      </div>
    </div>
  );
}

function Command({ cmd }: { cmd: InstallCommand }) {
  const [copied, setCopied] = useState(false);
  const code = useRef<HTMLElement>(null);
  const copy = async () => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(cmd.command);
      ok = true;
    } catch {
      ok = legacyCopy(cmd.command);
    }
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } else if (code.current) {
      // Clipboard refused outright: select the command so ⌘C / Ctrl+C works.
      window.getSelection()?.selectAllChildren(code.current);
    }
  };
  return (
    <div className="dl-cmd">
      <div className="dl-cmd-label">
        {cmd.label}
        {cmd.recommended && <span className="dl-badge">Recommended</span>}
      </div>
      <div className="dl-cmd-box">
        <code>
          <span className="dl-prompt" aria-hidden>
            {cmd.prompt}
          </span>
          <span ref={code}>{cmd.command}</span>
        </code>
        <button
          type="button"
          className="dl-copy"
          onClick={() => void copy()}
          aria-label={copied ? "Copied" : `Copy ${cmd.label} command`}
        >
          <span className="msym" aria-hidden>
            {copied ? "check" : "content_copy"}
          </span>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

/** Pre-Clipboard-API copy via a throwaway textarea; works where writeText is refused. */
function legacyCopy(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.cssText = "position:fixed;opacity:0;pointer-events:none";
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
  }
}
