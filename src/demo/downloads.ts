// What the Download dialog offers per OS: the terminal one-liners. Installer
// files (.dmg, .exe, .deb, …) are not linked here; the dialog points to the
// GitHub release page for those. Same commands as the v1 landing page's
// download section. Pure data + helpers (no DOM), so it is unit-tested.
//
// Chocolatey is deliberately absent: the v1 page has it disabled while the
// package clears moderation on the community repo. Add it to WINDOWS.commands
// once `choco install bytetable` works.

export type Os = "macos" | "windows" | "linux";

export const OS_LABEL: Record<Os, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

export interface InstallCommand {
  label: string;
  /** Shell prompt shown before the command. */
  prompt: "$" | ">";
  command: string;
  recommended?: boolean;
}

export interface OsDownloads {
  commands: InstallCommand[];
  note?: string;
}

const RAW = "https://raw.githubusercontent.com/rezwanul-Haque/byteTable/main";
const REPO = "https://github.com/rezwanul-Haque/byteTable";

export const RELEASES_URL = `${REPO}/releases/latest`;

export const DOWNLOADS: Record<Os, OsDownloads> = {
  macos: {
    commands: [
      {
        label: "Install script",
        prompt: "$",
        command: `curl -fsSL ${RAW}/install.sh | sh`,
        recommended: true,
      },
      {
        label: "Homebrew",
        prompt: "$",
        command: "brew install --cask rezwanul-haque/tap/bytetable",
      },
    ],
    note:
      "ByteTable isn't notarized yet, so a Homebrew or .dmg install needs one extra step on " +
      "first launch: System Settings → Privacy & Security → Open Anyway, or run " +
      "`xattr -dr com.apple.quarantine /Applications/ByteTable.app`. The install script " +
      "skips this for you.",
  },
  windows: {
    commands: [
      {
        label: "PowerShell",
        prompt: ">",
        command: `irm ${RAW}/install.ps1 | iex`,
        recommended: true,
      },
    ],
  },
  linux: {
    commands: [
      {
        label: "Install script",
        prompt: "$",
        command: `curl -fsSL ${RAW}/install.sh | sh`,
        recommended: true,
      },
    ],
    note: "The script picks .deb via apt where it can, else the AppImage (which needs `libfuse2`).",
  },
};

/** Best guess at the visitor's OS; macOS when nothing says otherwise. */
export function detectOs(nav: { userAgent?: string; platform?: string } | undefined): Os {
  const hint = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`.toLowerCase();
  // Whole tokens only: a bare "win" would also match "darwin".
  if (/\bwin(dows|32|64)\b/.test(hint)) return "windows";
  // Android also says "Linux"; it can't run ByteTable, but the Linux commands are the
  // closest honest default and the tabs are one click away.
  if (hint.includes("linux") || hint.includes("x11") || hint.includes("cros")) return "linux";
  return "macos";
}
