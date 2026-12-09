/**
 * Desktop downloads offered on the landing page.
 *
 * Release assets carry no version in their names, so GitHub's
 * `releases/latest/download/<asset>` always serves the newest Stable build
 * (docs/development/releasing.md, "Artifacts"). Rename an asset there and the
 * matching `asset` here must change with it.
 */

export const RELEASE_DOWNLOAD_BASE =
  "https://github.com/orkestrator-ai/orkestrator-v2/releases/latest/download";

export const ALL_RELEASES_URL = "https://github.com/orkestrator-ai/orkestrator-v2/releases";

export type DownloadPlatform = "mac" | "linux";

export interface DesktopDownload {
  id: "mac-arm64" | "linux-x64-appimage" | "linux-x64-pacman";
  platform: DownloadPlatform;
  /** Shown on the download card. */
  label: string;
  /** Hardware and OS the build runs on. */
  requirement: string;
  /** File type, shown as a small tag. */
  format: string;
  asset: string;
  /** One line on how the installed app stays current. */
  updates: string;
}

export const DESKTOP_DOWNLOADS: readonly DesktopDownload[] = [
  {
    id: "mac-arm64",
    platform: "mac",
    label: "macOS",
    requirement: "Apple Silicon · macOS 13 or later",
    format: ".dmg",
    asset: "orkestrator-v2-mac-arm64.dmg",
    updates: "Signed and notarized. Updates itself.",
  },
  {
    id: "linux-x64-appimage",
    platform: "linux",
    label: "Linux",
    requirement: "x86-64 · most distributions",
    format: ".AppImage",
    asset: "orkestrator-v2-linux-x86_64.AppImage",
    updates: "Updates itself.",
  },
  {
    id: "linux-x64-pacman",
    platform: "linux",
    label: "Arch / Omarchy",
    requirement: "x86-64 · pacman package",
    format: ".pacman",
    asset: "orkestrator-v2-linux-x64.pacman",
    updates: "Reinstall to update.",
  },
];

export function downloadUrl(download: Pick<DesktopDownload, "asset">): string {
  return `${RELEASE_DOWNLOAD_BASE}/${download.asset}`;
}

/** The build the hero's primary button offers on each platform. */
export const PRIMARY_DOWNLOADS: Record<DownloadPlatform, DesktopDownload> = {
  mac: DESKTOP_DOWNLOADS[0]!,
  linux: DESKTOP_DOWNLOADS[1]!,
};

interface NavigatorLike {
  userAgent?: string;
  platform?: string;
  userAgentData?: { platform?: string };
  maxTouchPoints?: number;
}

/**
 * The visitor's desktop platform, or `null` when Orkestrator has no build for
 * it (Windows, phones, tablets). Intel Macs cannot be told apart from Apple
 * Silicon in a browser, so the card states the requirement instead.
 */
export function detectDownloadPlatform(nav: NavigatorLike | undefined): DownloadPlatform | null {
  if (!nav) return null;
  const hint = `${nav.userAgentData?.platform ?? ""} ${nav.platform ?? ""} ${nav.userAgent ?? ""}`;
  if (/android|iphone|ipad|ipod|windows|win32|win64|cros/i.test(hint)) return null;
  // iPadOS Safari reports itself as a Mac; only the touch screen gives it away.
  if (/mac/i.test(hint)) return (nav.maxTouchPoints ?? 0) > 1 ? null : "mac";
  if (/linux|x11/i.test(hint)) return "linux";
  return null;
}
