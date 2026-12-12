import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Manifest } from "vite";
import {
  buildRenderer,
  lazyClosureFigures,
  readManifest,
  staticClosure,
} from "../../scripts/build-size-report";

/**
 * What a production build of the renderer ships (network-bytes plan, renderer
 * build batch). One build serves every check; the figures each ticket records
 * come from `scripts/build-size-report.ts`, which this test shares.
 */

let out = "";
let build = "";
let manifest: Manifest;

beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "ork-renderer-build-"));
  build = join(out, "build");
  const built = await buildRenderer(build);
  if (built.exit !== 0) throw new Error(built.output);
  manifest = await readManifest(build);
}, 180_000);

afterAll(async () => {
  if (out) await rm(out, { recursive: true, force: true });
});

const web = resolve(import.meta.dir, "../..");
const SETTINGS_PAGE = "src/components/settings/SettingsPage.tsx";

/** The modules `lazy-settings-sections.tsx` imports on demand, as manifest keys. */
async function lazySettingsSectionModules(): Promise<string[]> {
  const source = await readFile(
    join(web, "src/components/settings/lazy-settings-sections.tsx"),
    "utf8",
  );
  const modules = [...source.matchAll(/import\("([^"]+)"\)/g)].map(([, path]) =>
    path!.startsWith("@/")
      ? `src/${path!.slice(2)}.tsx`
      : `src/components/settings/${path!.replace(/^\.\//, "")}.tsx`,
  );
  expect(modules.length).toBeGreaterThan(10);
  return modules;
}

describe("Settings (ticket 2021)", () => {
  /** Measured at 177,662 B brotli in 43 requests; 498,633 B in 81 before the split. */
  const SETTINGS_PRELOAD_BROTLI_BUDGET = 200_000;

  test("the idle Settings preload is the shell and the default section only", async () => {
    const preload = await lazyClosureFigures(build, manifest, SETTINGS_PAGE);
    expect(preload.brotli).toBeLessThan(SETTINGS_PRELOAD_BROTLI_BUDGET);
    const shell = staticClosure(manifest, [SETTINGS_PAGE]);
    for (const section of await lazySettingsSectionModules()) {
      expect(manifest[section]?.isDynamicEntry, section).toBe(true);
      expect(shell.has(section), section).toBe(false);
    }
  });
});
