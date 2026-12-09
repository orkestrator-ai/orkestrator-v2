import { RELEASES_REPOSITORY_URL } from "./releases-data";

export const ALL_RELEASES_URL = `${RELEASES_REPOSITORY_URL}/releases`;
export const LATEST_RELEASE_URL = `${ALL_RELEASES_URL}/latest`;
const LATEST_RELEASE_API =
  "https://api.github.com/repos/orkestrator-ai/orkestrator-v2/releases/latest";

interface DesktopDownload {
  id: string;
  label: string;
  requirement: string;
  format: string;
  asset: string;
  updates: string;
}

export const DESKTOP_DOWNLOADS = [
  {
    id: "mac-arm64",
    label: "macOS",
    requirement: "Apple Silicon · macOS 13 or later",
    format: ".dmg",
    asset: "orkestrator-v2-mac-arm64.dmg",
    updates: "Signed and notarized. Updates itself.",
  },
  {
    id: "linux-x64-appimage",
    label: "Linux",
    requirement: "x86-64 · most distributions",
    format: ".AppImage",
    asset: "orkestrator-v2-linux-x86_64.AppImage",
    updates: "Updates itself.",
  },
  {
    id: "linux-arm64-appimage",
    label: "Linux",
    requirement: "ARM64 · most distributions",
    format: ".AppImage",
    asset: "orkestrator-v2-linux-arm64.AppImage",
    updates: "Updates itself.",
  },
  {
    id: "linux-x64-pacman",
    label: "Arch / Omarchy",
    requirement: "x86-64 · pacman package",
    format: ".pacman",
    asset: "orkestrator-v2-linux-x64.pacman",
    updates: "Reinstall to update.",
  },
] as const satisfies readonly DesktopDownload[];

type DownloadId = (typeof DESKTOP_DOWNLOADS)[number]["id"];
export type DownloadPlatform = Extract<DownloadId, `linux-${string}-appimage`>;
export type PublishedDownload = DesktopDownload & { id: DownloadId; href: string };

interface LatestRelease {
  tag_name?: unknown;
  assets?: Array<{ name?: unknown; state?: unknown } | null>;
}

/** Only link uploaded assets, pinned to the release that listed them. */
export async function loadLatestDesktopDownloads(
  signal: AbortSignal,
): Promise<PublishedDownload[]> {
  const response = await fetch(LATEST_RELEASE_API, { signal, credentials: "omit" });
  if (!response.ok) throw new Error("Could not load the latest Stable release.");
  const release: LatestRelease | null = await response.json();
  if (
    typeof release?.tag_name !== "string" ||
    !release.tag_name ||
    !Array.isArray(release.assets)
  ) {
    throw new Error("The latest Stable release has invalid asset metadata.");
  }

  const uploaded = new Set(
    release.assets.filter((asset) => asset?.state === "uploaded").map((asset) => asset?.name),
  );
  const base = `${ALL_RELEASES_URL}/download/${encodeURIComponent(release.tag_name)}`;
  return DESKTOP_DOWNLOADS.filter((download) => uploaded.has(download.asset)).map((download) => ({
    ...download,
    href: `${base}/${download.asset}`,
  }));
}

interface NavigatorLike {
  userAgent?: string;
  platform?: string;
  userAgentData?: { platform?: string; mobile?: boolean };
}

/** Identify an installer only when the browser gives a usable architecture hint. */
export function detectDownloadPlatform(nav: NavigatorLike | undefined): DownloadPlatform | null {
  if (!nav || nav.userAgentData?.mobile) return null;
  const hint = `${nav.userAgentData?.platform ?? ""} ${nav.platform ?? ""} ${nav.userAgent ?? ""}`;
  if (/android|iphone|ipad|ipod|windows|win32|win64|cros|macintosh|macintel|macos/i.test(hint)) {
    return null;
  }
  if (!/linux/i.test(hint)) return null;
  if (/\b(aarch64|arm64|armv8)\b/i.test(hint)) return "linux-arm64-appimage";
  // Chromium's reduced desktop UA and platform can say x86_64 on ARM Linux.
  if (/\b(?:Chrome|Chromium|HeadlessChrome)\/\d+\.0\.0\.0\b/i.test(nav.userAgent ?? "")) {
    return null;
  }
  if (/\b(x86_64|x86-64|amd64|x64)\b/i.test(hint)) return "linux-x64-appimage";
  return null;
}
