/**
 * `scripts/playwright-browsers-env.ts` chooses the `PLAYWRIGHT_BROWSERS_PATH`
 * of a WebKit browser run. The choice is pure: these tests hand it fake
 * machines, so nothing downloads, launches a browser or reads the browser cache.
 */
import { describe, expect, test } from "bun:test";
import {
  chooseBrowsersPath,
  exportLine,
  shellQuote,
  WebkitLibrariesUnavailableError,
  type BrowsersPathDependencies,
} from "../../scripts/playwright-browsers-env";

function machine(overrides: Partial<BrowsersPathDependencies> = {}) {
  const calls = { installed: 0, missing: 0, prepare: 0 };
  const dependencies: BrowsersPathDependencies = {
    env: { ORKESTRATOR_E2E_BROWSER: "webkit" },
    platform: "linux",
    arch: "x64",
    installedWebkit: async () => {
      calls.installed += 1;
      return "/cache/webkit-1";
    },
    missing: async () => {
      calls.missing += 1;
      return ["libicuuc.so.74", "libxml2.so.2"];
    },
    prepare: async () => {
      calls.prepare += 1;
      return "/cache/private";
    },
    ...overrides,
  };
  return { dependencies, calls };
}

describe("chooseBrowsersPath", () => {
  test("uses a private copy when WebKit lacks libraries", async () => {
    const { dependencies, calls } = machine();
    const decision = await chooseBrowsersPath(dependencies);
    expect(decision).toEqual({
      kind: "private-copy",
      path: "/cache/private",
      missing: ["libicuuc.so.74", "libxml2.so.2"],
    });
    expect(calls.prepare).toBe(1);
    expect(exportLine(decision)).toBe("export PLAYWRIGHT_BROWSERS_PATH='/cache/private'");
  });

  test("changes nothing when WebKit can start", async () => {
    const { dependencies, calls } = machine({ missing: async () => [] });
    const decision = await chooseBrowsersPath(dependencies);
    expect(decision.kind).toBe("not-needed");
    expect(calls.prepare).toBe(0);
    expect(exportLine(decision)).toBe("");
  });

  test("changes nothing when WebKit is not installed", async () => {
    const { dependencies, calls } = machine({ installedWebkit: async () => null });
    expect((await chooseBrowsersPath(dependencies)).kind).toBe("not-needed");
    expect(calls.missing).toBe(0);
    expect(calls.prepare).toBe(0);
  });

  test("keeps a path the caller set, without looking at the machine", async () => {
    const { dependencies, calls } = machine({
      env: { ORKESTRATOR_E2E_BROWSER: "webkit", PLAYWRIGHT_BROWSERS_PATH: "/mine" },
    });
    const decision = await chooseBrowsersPath(dependencies);
    expect(decision).toEqual({ kind: "already-set", path: "/mine" });
    expect(exportLine(decision)).toBe("");
    expect(calls).toEqual({ installed: 0, missing: 0, prepare: 0 });
  });

  test.each([
    ["Chromium by default", { env: {} }],
    ["Chromium by name", { env: { ORKESTRATOR_E2E_BROWSER: "chromium" } }],
    ["Firefox", { env: { ORKESTRATOR_E2E_BROWSER: "firefox" } }],
    ["macOS", { platform: "darwin" }],
    ["another processor", { arch: "arm64" }],
    ["CI", { env: { ORKESTRATOR_E2E_BROWSER: "webkit", CI: "true" } }],
  ] as const)("changes nothing for %s", async (_name, overrides) => {
    const { dependencies, calls } = machine(overrides);
    expect((await chooseBrowsersPath(dependencies)).kind).toBe("not-needed");
    expect(calls).toEqual({ installed: 0, missing: 0, prepare: 0 });
  });

  test("fails naming the missing libraries and the helper's command when the copy cannot be made", async () => {
    const { dependencies } = machine({
      prepare: async () => {
        throw new Error("the download failed");
      },
    });
    const error = await chooseBrowsersPath(dependencies).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WebkitLibrariesUnavailableError);
    const message = (error as Error).message;
    expect(message).toContain("libicuuc.so.74, libxml2.so.2");
    expect(message).toContain("the download failed");
    expect(message).toContain("mise run test:preview:webkit-libs");
  });
});

describe("shellQuote", () => {
  test("keeps a path with spaces and quotes as one word", () => {
    expect(shellQuote("/a b/it's")).toBe(`'/a b/it'\\''s'`);
  });
});
