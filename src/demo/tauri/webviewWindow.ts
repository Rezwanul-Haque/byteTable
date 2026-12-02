// Demo stand-in for `@tauri-apps/api/webviewWindow`. The desktop app scales
// its UI font size through webview zoom; the app's iframe is its webview here,
// so zooming its root element is the same thing.
export function getCurrentWebviewWindow() {
  return {
    setZoom: async (factor: number): Promise<void> => {
      document.documentElement.style.zoom = String(factor);
    },
  };
}
