# ADR-0058 — Design system: CSS custom-property tokens, in-house UI primitives, bundled fonts and icons

- **Status:** Accepted (retroactive — documented 2026-12-21 from the shipped implementation)
- **Date:** 2026-06-12 (`0de3ded feat(styles): add design tokens, bundled fonts, and global base CSS`)
- **Area:** Architecture
- **Related:** ADR-0001, ADR-0002, ADR-0049, ADR-0050, `docs/M0-scaffold-design-system.md`

## Context

ByteTable is a dense desktop tool: grids, trees, editors and tab bars that must look the same in
every feature slice and stay legible across several themes, accents and two densities. It runs
inside a Tauri webview, often with no network, so nothing visual may depend on a CDN. The slices
are built independently (ADR-0002), so the shared look has to come from somewhere all of them
import, not from convention.

## Decision

- **Tokens are CSS custom properties in one file.** `src/shared/styles/tokens.css` defines
  surfaces (`--bg0`…`--bg3`, `--border`), text (`--text`, `--text-dim`, `--text-faint`), the
  accent, semantic colours (`--success`, `--info`, `--warn`, `--change`, `--error`), per-engine
  identity colours, environment-tag colours and the eight workspace colours. Components read
  tokens; they do not hard-code colours.
- **Theming switches attributes on `<html>`, not stylesheets.** `data-darkness`, `data-accent`
  and `data-density` re-bind the same token names. What sets those attributes, and the theme list
  itself, is ADR-0049.
- **Plain CSS, co-located.** Each component sits next to its own stylesheet (`Btn.tsx` +
  `Btn.css`). `src/shared/styles/global.css` holds the base rules; `glass.css` and `liquid.css`
  hold the material themes. There is no CSS framework, CSS-in-JS runtime or component library in
  `package.json`.
- **UI primitives are written in-house** in `src/shared/ui/`: `Btn`, `IconBtn`, `Icon`, `Modal`,
  `Select`, `Checkbox`, `SegSwitch`, `Kbd`, `Toast` (`ToastProvider` + `toastContext`), `EnvTag`,
  `ReadOnlyTag`, `EngineMark`, `InfoHint`, `CopyButton` and the title bar. Feature slices compose
  these rather than restyling native controls.
- **Fonts and icons ship in the bundle.** `src/main.tsx` imports IBM Plex Sans and JetBrains Mono
  from `@fontsource/*` and the rounded Material Symbols face from the `material-symbols` package.
  `Icon.tsx` renders a glyph by name and marks the direction-pointing ones (chevrons, back and
  forward arrows) centrally so they alone mirror in right-to-left locales (ADR-0050).
- **A dev-only gallery** (`src/dev/Gallery.tsx`) renders the primitives and tokens in one place.
  `App.tsx` lazy-imports it only when `import.meta.env.DEV` is set, so it is not in release builds.

## Alternatives considered

- **A utility CSS framework or a component library.** Not recorded. Inferred: the app's compact,
  custom look would mean overriding most of a library's defaults, and custom properties already
  give theming for free.
- **CSS-in-JS.** Not recorded. Inferred: it adds a runtime and style injection for no gain over
  static stylesheets Vite already bundles.
- **Icon and font CDNs.** Ruled out by the desktop constraint: the app must render offline.
- **SVG icon components instead of an icon font.** Not recorded. Inferred: a font gives one
  dependency and a name-based API; the cost is listed below.

## Consequences

- **Positive:** A theme, accent or density change is an attribute flip with no re-render of
  component styles. The app renders fully offline. New slices get the look by importing
  primitives.
- **Negative / trade-offs:** Nothing enforces token use; a hard-coded colour in a slice
  stylesheet compiles fine. Class names are global, so components rely on prefixes to avoid
  collisions. The icon font ships every glyph, not only the ones used, and an icon name is an
  unchecked string.
- **Follow-ups:** The primitives have no automated tests (the Vitest suites are pure logic only),
  and there is no lint rule against raw colour values outside `tokens.css`.
