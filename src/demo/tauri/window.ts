// Demo stand-in for `@tauri-apps/api/window`. The app runs inside the shell's
// window iframe; its traffic lights and maximize state are the shell's, reached
// through the bridge.

import { shell } from "../bridge";

type Unlisten = () => void;

const demoWindow = {
  isMaximized: async (): Promise<boolean> => shell()?.getWindowState().zoomed ?? false,
  isFullscreen: async (): Promise<boolean> => false,
  onResized: async (handler: () => void): Promise<Unlisten> => {
    const off = shell()?.subscribeWindowState(handler);
    window.addEventListener("resize", handler);
    return () => {
      off?.();
      window.removeEventListener("resize", handler);
    };
  },
  toggleMaximize: async (): Promise<void> => {
    const s = shell();
    s?.setWindowState({ zoomed: !s.getWindowState().zoomed });
  },
  minimize: async (): Promise<void> => shell()?.setWindowState({ mode: "minimized" }),
  close: async (): Promise<void> => shell()?.setWindowState({ mode: "closed" }),
  hide: async (): Promise<void> => shell()?.setWindowState({ mode: "closed" }),
  show: async (): Promise<void> => shell()?.setWindowState({ mode: "open" }),
  setFocus: async (): Promise<void> => {},
  startDragging: async (): Promise<void> => {},
};

export function getCurrentWindow(): typeof demoWindow {
  return demoWindow;
}
