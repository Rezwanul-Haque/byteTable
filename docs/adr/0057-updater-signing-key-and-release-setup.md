# ADR-0057 — One updater signing key, held as GitHub secrets, and the one-time setup around it

- **Status:** Accepted (retroactive — documented 2026-12-21 from the shipped implementation and the former setup guide)
- **Date:** 2026-06-15 (`281d37f feat: updater & landing page added`)
- **Area:** App shell
- **Related:** ADR-0052

## Context

ADR-0052 records how updates are delivered: the Tauri updater reads `latest.json` from GitHub
Releases and installs a build only if its signature verifies against a public key compiled into
the app. That leaves a set of things the code cannot do for itself, because they live outside the
repository or must never enter it:

- a signing key pair has to exist, and its private half has to reach the release build;
- the public half has to be in the app before the first release, since every later update is
  checked against it;
- the update endpoint and the repository slug are written in more than one place and must agree;
- GitHub Pages has to be told to deploy from a workflow before the landing page appears.

These steps are done once per repository (or per fork that wants its own releases). Getting one
wrong fails late: the release builds, but installed apps never see it or refuse it.

## Decision

- **One minisign key pair for the updater, generated once** with the Tauri CLI:

  ```sh
  # from the repo root (where src-tauri/ lives)
  pnpm tauri signer generate -w ~/.tauri/bytetable-updater.key
  ```

  The key is protected by a password chosen at generation.

- **The public key is committed.** It goes in `src-tauri/tauri.conf.json` →
  `plugins.updater.pubkey`. `bundle.createUpdaterArtifacts: true` in the same file makes every
  bundle build produce the signed updater artifacts.

- **The private key and its password are GitHub Actions secrets and nothing else.** They are set
  under Repo → Settings → Secrets and variables → Actions:

  | Secret                               | Value                                                |
  | ------------------------------------ | ---------------------------------------------------- |
  | `TAURI_SIGNING_PRIVATE_KEY`          | the **contents** of `~/.tauri/bytetable-updater.key` |
  | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | the password set when generating it                  |

  `.github/workflows/release.yml` passes both to `tauri-action` in the `build` job. Neither is
  ever committed.

- **One endpoint, one repository slug.** `plugins.updater.endpoints` holds a single URL:

  ```
  https://github.com/rezwanul-Haque/byteTable/releases/latest/download/latest.json
  ```

  It resolves to the newest **published** release; a draft is invisible to it. The slug in this
  URL must match `UPDATE_REPO` in `src/features/updater/api.ts`, and the `github.repository`
  check that gates `release.yml`.

- **The version the updater compares is the committed one.** It is `version` in
  `src-tauri/tauri.conf.json`. `make tag VERSION=x.y.z` bumps it (with the other manifests),
  commits, tags and pushes; the release workflow then builds, signs, and publishes the release
  itself. No hand tagging and no manual un-drafting is part of the process (ADR-0052).

- **The landing page deploys through GitHub Actions.** Repo → Settings → Pages → Build and
  deployment → Source is set to **GitHub Actions** once; `.github/workflows/pages.yml` does the
  rest. `landing/index.html` reads the latest release tag from the GitHub API at view time and
  keeps a static fallback for when the call fails or is rate-limited.

## Alternatives considered

- **Keep the private key in the repository, encrypted.** Rejected: the former setup guide states
  the key and password "are secrets; never commit them". Inferred: a leaked key lets anyone sign
  an update every installed app would accept.
- **A key without a password.** Not chosen; the workflow carries a separate password secret.
  Inferred: the key file alone is then not enough to sign.
- **A separate key per platform.** Not considered in the code. Inferred: the updater config holds
  one `pubkey`, so one pair signs all four build targets.
- **Rely on OS code signing alone.** Not an option with the Tauri updater, which requires its own
  signature whatever the platform's signing state.

## Consequences

- **Positive:** The setup is four settings, done once. Nothing secret is in the repository, and a
  fork cannot publish updates to existing installs because it has neither the key nor the slug.
- **Negative / trade-offs:** The private key and its password exist only in the maintainer's
  keeping and in GitHub secrets. Losing them strands installed apps on a public key no new build
  can satisfy; replacing the key means users reinstall by hand. Because `createUpdaterArtifacts`
  is on, a local `tauri build` without the key fails at the signing step unless that setting is
  overridden for the build.
- **Follow-ups:** There is no documented key-rotation path and no backup procedure for the key.
  The repository slug is still repeated in `tauri.conf.json`, `updater/api.ts` and `release.yml`
  with nothing checking that the three agree.
