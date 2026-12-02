// Demo stand-in for `@tauri-apps/api/webview`: no OS file drops in a browser
// tab (the page's own drop handling is untouched).
type Unlisten = () => void;

export function getCurrentWebview() {
  return {
    onDragDropEvent: async (): Promise<Unlisten> => () => {},
  };
}
