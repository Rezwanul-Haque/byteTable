// Demo stand-in for `@tauri-apps/api/app`. The version is the package.json one,
// injected at build time by vite.demo.config.ts.
declare const __DEMO_VERSION__: string;

export async function getVersion(): Promise<string> {
  return __DEMO_VERSION__;
}

export async function getName(): Promise<string> {
  return "ByteTable";
}
