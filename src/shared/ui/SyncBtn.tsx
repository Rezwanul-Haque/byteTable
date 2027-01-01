// The sidebar's sync button. A click always shows: the icon turns for at least
// one full turn, and until the work it started is done, so a fast reload does
// not look like a dead button. Clicks while it turns are ignored.

import { useEffect, useRef, useState } from "react";

import { IconBtn } from "./IconBtn";

/** One turn of the icon (`.sidebar-sync-spinning`). */
const TURN_MS = 700;

export function SyncBtn({
  title,
  onSync,
  busy,
}: {
  title: string;
  /** May return the work's promise; the icon turns until it settles. */
  onSync: () => unknown;
  /** Something else is refreshing (the auto-refresh, a first load). */
  busy?: boolean;
}) {
  const [turning, setTurning] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const sync = () => {
    if (turning) return;
    setTurning(true);
    const turn = new Promise((resolve) => setTimeout(resolve, TURN_MS));
    void Promise.allSettled([onSync(), turn]).then(() => {
      if (mounted.current) setTurning(false);
    });
  };

  return (
    <IconBtn
      icon="sync"
      title={title}
      onClick={sync}
      aria-busy={turning || busy || undefined}
      className={turning || busy ? "sidebar-sync-spinning" : undefined}
    />
  );
}
