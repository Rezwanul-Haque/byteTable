// Demo stand-in for `@tauri-apps/plugin-opener`.
export async function openUrl(url: string | URL): Promise<void> {
  window.open(String(url), "_blank", "noopener");
}

export async function openPath(): Promise<void> {}

export async function revealItemInDir(): Promise<void> {}
