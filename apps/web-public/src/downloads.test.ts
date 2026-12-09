import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DESKTOP_DOWNLOADS, detectDownloadPlatform, downloadUrl } from "./downloads";

describe("detectDownloadPlatform", () => {
  test("offers the macOS build on a Mac", () => {
    expect(
      detectDownloadPlatform({
        platform: "MacIntel",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      }),
    ).toBe("mac");
    expect(detectDownloadPlatform({ userAgentData: { platform: "macOS" } })).toBe("mac");
  });

  test("offers the Linux build on desktop Linux", () => {
    expect(
      detectDownloadPlatform({
        platform: "Linux x86_64",
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      }),
    ).toBe("linux");
  });

  test("offers nothing where there is no build", () => {
    expect(detectDownloadPlatform({ platform: "Win32", userAgent: "Windows NT 10.0" })).toBeNull();
    expect(
      detectDownloadPlatform({ platform: "Linux armv8l", userAgent: "Linux; Android 15" }),
    ).toBeNull();
    expect(detectDownloadPlatform({ platform: "iPhone", userAgent: "iPhone OS 19_0" })).toBeNull();
    // iPadOS Safari reports a Mac; its touch screen gives it away.
    expect(
      detectDownloadPlatform({
        platform: "MacIntel",
        userAgent: "Macintosh; Intel Mac OS X",
        maxTouchPoints: 5,
      }),
    ).toBeNull();
    expect(detectDownloadPlatform(undefined)).toBeNull();
  });
});

describe("DESKTOP_DOWNLOADS", () => {
  test("names only assets the release process publishes", () => {
    // releasing.md's Artifacts table is where the asset names are documented.
    const releasing = readFileSync(
      new URL("../../../docs/development/releasing.md", import.meta.url),
      "utf8",
    );
    for (const download of DESKTOP_DOWNLOADS) {
      expect(releasing).toContain(`\`${download.asset}\``);
      expect(downloadUrl(download)).toBe(
        `https://github.com/orkestrator-ai/orkestrator-v2/releases/latest/download/${download.asset}`,
      );
    }
  });
});
