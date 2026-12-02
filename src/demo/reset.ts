// Starting over. The backends live in page memory, so a reload resets the
// data; the app also restores its open workspaces and tabs from localStorage,
// so that session state is cleared first. Appearance (theme, layout widths,
// editor font size) is the visitor's own choice and survives.

const KEEP = /^bytetable\.(settings\.|splash-|sidebar\.|structureRail\.|sqlEditorFontPx)/;
const QUIT_FLAG = "bytetable-demo.quit";

function clearSession(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("bytetable") && !KEEP.test(key)) localStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable: a plain reload still resets the data */
  }
}

/** "Reset demo": fresh data, and the app relaunches straight away. */
export function resetDemo(): void {
  clearSession();
  window.location.reload();
}

/** "Quit ByteTable": fresh data, and the app stays quit until the dock relaunches it. */
export function quitApp(): void {
  clearSession();
  try {
    sessionStorage.setItem(QUIT_FLAG, "1");
  } catch {
    /* without sessionStorage, quitting behaves like a reset */
  }
  window.location.reload();
}

/** True (once) when this page load follows a quit: don't auto-launch the app. */
export function takeQuitFlag(): boolean {
  try {
    const quit = sessionStorage.getItem(QUIT_FLAG) === "1";
    sessionStorage.removeItem(QUIT_FLAG);
    return quit;
  } catch {
    return false;
  }
}
