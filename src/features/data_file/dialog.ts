// Getting a data file's TEXT into the open sheet (M35 Task 4).
//
// Two sources, because the sheet must work in both shells:
//
//  - **Desktop (the real app).** The native picker returns a path and
//    `read_text_file` reads it. The webview also intercepts OS drag-and-drop
//    before the DOM sees it, so a drop arrives as Tauri's own event carrying
//    paths — never as `DataTransfer.files`.
//  - **Plain browser dev.** Neither plugin exists; a hidden `<input type=file>`
//    and `FileReader` cover both click-to-browse and HTML5 drop.
//
// Both paths produce the same {@link PickedFile}, so the sheet never branches.
//
// A third source needs neither: text PASTED from the clipboard. It has no path
// and no name of its own, so {@link pastedFile} gives it one.

import { readTextFile } from "../../shared/api/engine";
import { t } from "../../shared/i18n";
import { sniff } from "./core";

/** The extensions the picker filters to — delimited text, nothing binary. */
const EXTENSIONS = ["csv", "tsv", "txt", "tab", "psv"];

/** A file the user chose, decoded and ready to sniff. */
export interface PickedFile {
  name: string;
  /** Absolute path when it came from the desktop shell; null in browser dev. */
  path: string | null;
  size: number;
  text: string;
}

/** True when running inside the Tauri shell (so the plugins are reachable). */
export function hasDesktopShell(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

/** The last path segment, for the display name. */
function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/**
 * Show the native open dialog and read the chosen file. Resolves to null when
 * the user cancels; rejects when the shell is absent or the read fails.
 */
export async function pickDataFile(): Promise<PickedFile | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const chosen = await open({
    multiple: false,
    directory: false,
    filters: [
      { name: t("io.filterDelimited"), extensions: EXTENSIONS },
      { name: t("io.filterAllFiles"), extensions: ["*"] },
    ],
  });
  if (typeof chosen !== "string") return null;
  return readPath(chosen);
}

/** Read one absolute path (the native picker's, or a Tauri drop's). */
export async function readPath(path: string): Promise<PickedFile> {
  const text = await readTextFile(path);
  // The byte length, not the character count: this is what the OS reports and
  // what "3.4 MB" has to mean.
  return { name: baseName(path), path, size: new Blob([text]).size, text };
}

/** Read a browser `File` (hidden input, or an HTML5 drop in plain dev). */
export function readBrowserFile(file: File): Promise<PickedFile> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve({ name: file.name, path: null, size: file.size, text: String(reader.result) });
    reader.onerror = () => reject(new Error(t("io.readFailName", { name: file.name })));
    reader.readAsText(file);
  });
}

/**
 * Wrap pasted clipboard text as a file. It has no path, so the viewer treats it
 * like a sample: unsaved, with Save As as the only way to disk.
 *
 * The name follows the sniffed delimiter because a copy out of a spreadsheet is
 * tab-separated, and `pasted.csv` would be a lie about its contents. Throws
 * when there is nothing to parse — an empty clipboard is a user-facing error,
 * not an empty table.
 */
export function pastedFile(text: string): PickedFile {
  if (text.trim() === "") throw new Error(t("dfile.clipboardEmpty"));
  const name = sniff(text).delimiter === "\t" ? "pasted.tsv" : "pasted.csv";
  return { name, path: null, size: new Blob([text]).size, text };
}

/**
 * Read the clipboard as text and wrap it (the sheet's Paste button; ⌘V arrives
 * as a paste event carrying its own text and never comes through here).
 *
 * On the desktop the read goes through the OS, NOT `navigator.clipboard`: a
 * programmatic read from web content makes macOS show its own floating "Paste"
 * bubble that has to be clicked before the text is released — a second paste
 * button under the one just pressed. The web API is the plain-browser path only.
 */
export async function readClipboardFile(): Promise<PickedFile> {
  let text: string;
  try {
    if (hasDesktopShell()) {
      const { readText } = await import("@tauri-apps/plugin-clipboard-manager");
      text = await readText();
    } else {
      text = await navigator.clipboard.readText();
    }
  } catch {
    // Either API rejects when the clipboard holds no text (an image, say) as
    // well as when access is refused, and neither message is fit for a toast.
    throw new Error(t("dfile.clipboardBlocked"));
  }
  return pastedFile(text);
}
