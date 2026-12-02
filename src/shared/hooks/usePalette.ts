// A workspace's command palette open state, and every way to open it: ⌘K
// (toggles), a double-tap of Shift, and View → Command Palette (the `palette`
// command). One hook so the routes cannot drift between workspaces.

import { useEffect, useState } from "react";

import { useBtCmd } from "../ui/btCmd";
import { useDoubleShift } from "./useDoubleShift";

export function usePalette(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  useBtCmd("palette", () => setOpen(true));
  useDoubleShift(!open, () => setOpen(true));
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      setOpen((o) => !o);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return [open, setOpen];
}
