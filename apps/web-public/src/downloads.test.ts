import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DESKTOP_DOWNLOADS, detectDownloadPlatform, loadLatestDesktopDownloads } from "./downloads";

describe("detectDownloadPlatform", () => {
  test("leaves Macs to the download list when compatibility is uncertain", () => {
    expect(
      detectDownloadPlatform({
        platform: "MacIntel",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      }),
    ).toBeNull();
    expect(detectDownloadPlatform({ userAgentData: { platform: "macOS" } })).toBeNull();
  });

  test("distinguishes x86-64 and ARM64 on desktop Linux", () => {
    expect(detectDownloadPlatform({ platform: "Linux x86_64" })).toBe("linux-x64-appimage");
    for (const arch of ["aarch64", "arm64", "armv8"]) {
      expect(detectDownloadPlatform({ userAgent: `Mozilla/5.0 (X11; Linux ${arch})` })).toBe(
        "linux-arm64-appimage",
      );
    }
  });

  test("leaves ambiguous, reduced, and 32-bit Linux hints to the download list", () => {
    expect(detectDownloadPlatform({ userAgent: "Mozilla/5.0 (X11; Linux)" })).toBeNull();
    expect(detectDownloadPlatform({ platform: "Linux armv8l" })).toBeNull();
    expect(
      detectDownloadPlatform({
        platform: "Linux x86_64",
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/149.0.0.0",
      }),
    ).toBeNull();
  });

  test("leaves unsupported platforms to the download list", () => {
    expect(detectDownloadPlatform({ platform: "Win32", userAgent: "Windows NT 10.0" })).toBeNull();
    expect(
      detectDownloadPlatform({ platform: "Linux aarch64", userAgent: "Linux; Android 15" }),
    ).toBeNull();
    expect(detectDownloadPlatform({ platform: "iPhone", userAgent: "iPhone OS 19_0" })).toBeNull();
    expect(
      detectDownloadPlatform({
        userAgentData: { platform: "Linux", mobile: true },
        platform: "Linux aarch64",
      }),
    ).toBeNull();
    expect(detectDownloadPlatform(undefined)).toBeNull();
  });
});

describe("desktop release assets", () => {
  test("names only documented installers, including the Linux ARM64 AppImage", () => {
    const releasing = readFileSync(
      new URL("../../../docs/development/releasing.md", import.meta.url),
      "utf8",
    );
    expect(DESKTOP_DOWNLOADS.map((download) => download.asset)).toContain(
      "orkestrator-v2-linux-arm64.AppImage",
    );
    for (const download of DESKTOP_DOWNLOADS) {
      expect(releasing).toContain(`\`${download.asset}\``);
    }
  });

  test("links only supported, uploaded assets by release tag", async () => {
    const fetchRelease = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        tag_name: "v2.40.0",
        assets: [
          { name: "orkestrator-v2-linux-arm64.AppImage", state: "uploaded" },
          { name: "orkestrator-v2-linux-x86_64.AppImage", state: "starter" },
          { name: "latest-linux-arm64.yml", state: "uploaded" },
        ],
      }),
    );
    try {
      const downloads = await loadLatestDesktopDownloads(new AbortController().signal);
      expect(downloads.map(({ id, href }) => ({ id, href }))).toEqual([
        {
          id: "linux-arm64-appimage",
          href: "https://github.com/orkestrator-ai/orkestrator-v2/releases/download/v2.40.0/orkestrator-v2-linux-arm64.AppImage",
        },
      ]);
    } finally {
      fetchRelease.mockRestore();
    }
  });
});
