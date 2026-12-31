// Build config for the landing page's live demo (`pnpm build:demo` →
// `landing/v2/`). Same renderer as the desktop app; the only difference is that
// every `@tauri-apps/*` module the renderer imports is aliased to a browser
// stub in `src/demo/tauri/`, which routes `invoke` to in-browser fake backends.
// Production builds never see these aliases.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import { FEATURE_GROUPS, featureHtml } from "./src/demo/features/catalog";

/**
 * The app window's splash: the desktop app paints an inline splash from
 * `index.html` before any JS loads, then `main.tsx` fades it out. The demo's
 * window page (`demo-app.html`) gets the very same markup, lifted from
 * `index.html` at build time so the two never drift; `appMain.tsx` dismisses it.
 */
function appSplash(): Plugin {
  const index = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const head = /<!-- Tint the splash[\s\S]*?<\/style>/.exec(index)?.[0];
  const body = /<div id="bt-splash">[\s\S]*?\n {4}<\/div>\n/.exec(index)?.[0];
  if (!head || !body) throw new Error("index.html splash markup not found");
  return {
    name: "bytetable:demo-app-splash",
    transformIndexHtml: (page, ctx) =>
      ctx.filename.endsWith("demo-app.html")
        ? page.replace("</head>", `${head}\n  </head>`).replace("<body>", `<body>\n${body}`)
        : page,
  };
}

const stub = (name: string): string =>
  fileURLToPath(new URL(`./src/demo/tauri/${name}.ts`, import.meta.url));

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

// The HTML entry is `demo.html` (so it can sit next to the app's index.html);
// GitHub Pages serves `/v2/` from `index.html`, so rename it on the way out.
function renameEntry(): Plugin {
  return {
    name: "bytetable:demo-entry-name",
    enforce: "post",
    generateBundle(_options, bundle) {
      const entry = bundle["demo.html"];
      if (entry) entry.fileName = "index.html";
    },
  };
}

// Write the full feature list into the static page, so crawlers and phones get
// every feature as plain HTML. Same data as the desktop's Features window.
function featureList(): Plugin {
  const html = FEATURE_GROUPS.map(
    (g, i) =>
      `<details${i === 0 ? " open" : ""}><summary>${featureHtml(g.title)}<span>${g.items.length}</span></summary><ul>` +
      g.items.map((item) => `<li>${featureHtml(item.text)}</li>`).join("") +
      "</ul></details>",
  ).join("");
  return {
    name: "bytetable:demo-feature-list",
    transformIndexHtml: (page) => page.replace("<!--FEATURE_LIST-->", html),
  };
}

/** GET a GitHub API path for the repo, or null on any failure (offline,
 *  rate-limited). Uses GITHUB_TOKEN when present — CI passes it. */
async function github<T>(path: string): Promise<T | null> {
  try {
    const token = process.env.GITHUB_TOKEN;
    const res = await fetch(`https://api.github.com/repos/rezwanul-Haque/byteTable${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(5000),
    });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

/**
 * Repo facts baked into the build as fallbacks for visitors whose own GitHub
 * request is rate-limited: the star count (menu bar) and the latest release
 * (About → What's new). Null when unavailable; skipped for the dev server.
 */
async function repoSnapshot(): Promise<{
  stars: number | null;
  release: { version: string; notes: string; date: string | null } | null;
}> {
  const [repo, rel] = await Promise.all([
    github<{ stargazers_count?: unknown }>(""),
    github<{ tag_name?: unknown; body?: unknown; published_at?: unknown }>("/releases/latest"),
  ]);
  const stars = typeof repo?.stargazers_count === "number" ? repo.stargazers_count : null;
  const release =
    rel && typeof rel.tag_name === "string"
      ? {
          version: rel.tag_name.replace(/^v/, ""),
          notes: typeof rel.body === "string" ? rel.body : "",
          date: typeof rel.published_at === "string" ? rel.published_at : null,
        }
      : null;
  return { stars, release };
}

export default defineConfig(async ({ command }) => {
  const snapshot = command === "build" ? await repoSnapshot() : { stars: null, release: null };
  return {
    plugins: [react(), renameEntry(), featureList(), appSplash()],
    base: "./",
    // Its own dep cache: sharing the app's `node_modules/.vite` would let a demo
    // server overwrite the files a running `make dev` is still serving.
    cacheDir: "node_modules/.vite-demo",
    define: {
      __DEMO_VERSION__: JSON.stringify(pkg.version),
      __DEMO_STARS__: JSON.stringify(snapshot.stars),
      __DEMO_RELEASE__: JSON.stringify(snapshot.release),
    },
    resolve: {
      alias: [
        { find: /^@tauri-apps\/api\/core$/, replacement: stub("core") },
        { find: /^@tauri-apps\/api\/window$/, replacement: stub("window") },
        { find: /^@tauri-apps\/api\/app$/, replacement: stub("app") },
        { find: /^@tauri-apps\/api\/path$/, replacement: stub("path") },
        { find: /^@tauri-apps\/api\/event$/, replacement: stub("event") },
        { find: /^@tauri-apps\/api\/webview$/, replacement: stub("webview") },
        { find: /^@tauri-apps\/api\/webviewWindow$/, replacement: stub("webviewWindow") },
        { find: /^@tauri-apps\/plugin-os$/, replacement: stub("os") },
        { find: /^@tauri-apps\/plugin-dialog$/, replacement: stub("dialog") },
        { find: /^@tauri-apps\/plugin-opener$/, replacement: stub("opener") },
        { find: /^@tauri-apps\/plugin-process$/, replacement: stub("process") },
        { find: /^@tauri-apps\/plugin-updater$/, replacement: stub("updater") },
      ],
    },
    server: { port: 1421, strictPort: true, open: "/demo.html" },
    build: {
      outDir: "landing/v2",
      emptyOutDir: true,
      rollupOptions: {
        input: {
          // The page: static content + the desktop shell.
          demo: fileURLToPath(new URL("./demo.html", import.meta.url)),
          // The ByteTable window's iframe: the real app.
          app: fileURLToPath(new URL("./demo-app.html", import.meta.url)),
        },
      },
    },
  };
});
