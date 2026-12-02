// ByteTable's menu-bar extra (the macOS tray icon), mirroring the desktop
// tray: Show ByteTable, a Workspaces submenu of saved connections (open ones
// checked), and Quit. The item list and labels come from the app itself via
// `tray_update`; picking a workspace goes back as `tray://select-workspace`,
// exactly the event the Rust tray emits.

import { useState, useSyncExternalStore } from "react";

import { quitApp } from "../reset";
import { emitFromNative } from "../tauri/event";
import { getTrayState, subscribeTrayState } from "../trayState";
import { setWindowState } from "../windowState";
import "./TrayMenu.css";

interface Props {
  open: boolean;
  onToggle: () => void;
  onHover: () => void;
  onClose: () => void;
}

export function TrayMenu({ open, onToggle, onHover, onClose }: Props) {
  const { items, labels } = useSyncExternalStore(subscribeTrayState, getTrayState);
  const [sub, setSub] = useState(false);

  const show = () => {
    onClose();
    setWindowState({ mode: "open" });
  };
  const pick = (id: string) => {
    onClose();
    setWindowState({ mode: "open" });
    emitFromNative("tray://select-workspace", id);
  };

  return (
    <div className="demo-menu demo-tray">
      <button
        type="button"
        className={"demo-menu-title demo-tray-icon" + (open ? " is-open" : "")}
        aria-label="ByteTable"
        aria-expanded={open}
        onClick={onToggle}
        onPointerEnter={onHover}
      >
        {/* The ByteTable mark, in brand green. */}
        <svg viewBox="0 0 24 24" aria-hidden>
          <rect x="3" y="4" width="8.5" height="4" rx="1.6" />
          <rect x="13.5" y="4" width="7.5" height="4" rx="1.6" opacity="0.55" />
          <rect x="3" y="10" width="18" height="4" rx="1.6" opacity="0.8" />
          <rect x="3" y="16" width="11" height="4" rx="1.6" opacity="0.55" />
          <rect x="16.5" y="16" width="4.5" height="4" rx="1.2" />
        </svg>
      </button>
      {open && (
        <ul className="demo-menu-list" role="menu" onPointerLeave={() => setSub(false)}>
          <li role="none">
            <button
              type="button"
              role="menuitem"
              onClick={show}
              onPointerEnter={() => setSub(false)}
            >
              <span>{labels.show}</span>
            </button>
          </li>
          <li role="none" className="demo-tray-sub">
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={sub}
              className={sub ? "is-active" : ""}
              onPointerEnter={() => setSub(true)}
              onClick={() => setSub((v) => !v)}
            >
              <span>{labels.workspaces}</span>
              <span className="msym" aria-hidden>
                chevron_right
              </span>
            </button>
            {sub && (
              <ul className="demo-menu-list demo-tray-submenu" role="menu">
                {items.length === 0 ? (
                  <li role="none">
                    <button type="button" role="menuitem" disabled>
                      <span>{labels.noConnections}</span>
                    </button>
                  </li>
                ) : (
                  items.map((item) => (
                    <li key={item.id} role="none">
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={item.open}
                        onClick={() => pick(item.id)}
                      >
                        <span className="demo-tray-check" aria-hidden>
                          {item.open ? "✓" : ""}
                        </span>
                        <span className="demo-tray-name">{item.name}</span>
                      </button>
                    </li>
                  ))
                )}
              </ul>
            )}
          </li>
          <li className="demo-menu-sep" role="separator" />
          <li role="none">
            <button
              type="button"
              role="menuitem"
              onClick={quitApp}
              onPointerEnter={() => setSub(false)}
            >
              <span>{labels.quit}</span>
            </button>
          </li>
        </ul>
      )}
    </div>
  );
}
