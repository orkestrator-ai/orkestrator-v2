import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Manifest } from "vite";
import {
  buildRenderer,
  chunkCounts,
  lazyClosureFigures,
  readManifest,
  releaseComparison,
  SETTINGS_PAGE,
  settingsPreloadFigures,
  startupKeys,
  staticClosure,
  wideStartupKeys,
  workerFigures,
} from "../../scripts/build-size-report";
import { STARTUP_CHUNK_LIMIT, WIDE_STARTUP_CHUNK_LIMIT } from "../../vite-plugin-startup-chunks";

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
  /**
   * 498,633 B brotli in 81 requests before the split; 177,662 B in 43 after
   * it; 216,639 B in 10 once ticket 2022 merged the small on-demand chunks,
   * because the merged chunks carry modules other views share. The toolbar and
   * workspace are left out: they were startup code until ticket 3005, and every
   * window fetches them before Settings (`STARTUP_IDLE_PRELOADS`). Counting
   * them it would be about 270,000 B; without them it is 197,104 B.
   */
  const SETTINGS_PRELOAD_BROTLI_BUDGET = 235_000;

  test("the idle Settings preload is the shell and the default section only", async () => {
    const shell = staticClosure(manifest, [SETTINGS_PAGE]);
    const preload = await settingsPreloadFigures(build, manifest);
    expect(preload.brotli).toBeLessThan(SETTINGS_PRELOAD_BROTLI_BUDGET);
    for (const section of await lazySettingsSectionModules()) {
      expect(manifest[section]?.isDynamicEntry, section).toBe(true);
      expect(shell.has(section), section).toBe(false);
    }
  });
});

describe("on-demand chunks (ticket 2022)", () => {
  /**
   * 318 chunks, 232 under 10 KB, before the merge; 141 and 48 after it.
   * Features took that to 176 and 64; folding small chunks into the larger
   * one they import (`foldedSmallChunks`) left 163 and 51.
   * Features took that to 170 and 55; small dialogs that open from one place
   * now share a chunk (`action-request-editors.ts`, `sidebar-dialogs.ts`,
   * `text-comparisons.ts`) or join the view that opens them: 165 and 49.
   * The toolbar and workspace moving out of startup (ticket 3005) added six;
   * the window's observers now share one chunk (`window-observers.ts`) and
   * three small workspace modules load with the workspace: 169 and 47.
   * The workspace and the renderer entry in one chunk each, and the Settings
   * libraries back in its page: 165 and 45.
   * Features, the last of them the MCP contract leaving startup, took that to
   * 170 and 49; the small domain contracts now share one chunk
   * (`smallContractModules`): 167 and 45.
   * Features took that to 169 and 47. Monaco's language features share one
   * chunk (`monacoLanguageFeatureModules`), the action request dialog holds
   * the watcher it always starts, and a row's Restart dialog loads with the
   * shell features, which already had it: 162 and 42.
   */
  const CHUNK_BUDGET = 170;
  const SMALL_CHUNK_BUDGET = 60;
  /** The largest lazy closure took 135 requests before the merge, 44 after it and 46 now. */
  const LAZY_REQUEST_BUDGET = 55;

  test("few on-demand chunks are under 10 KB and no lazy view loads in over fifty requests", async () => {
    const counts = await chunkCounts(build, manifest);
    expect(counts.chunks).toBeLessThan(CHUNK_BUDGET);
    expect(counts.under10k).toBeLessThan(SMALL_CHUNK_BUDGET);
    const names = Object.values(manifest).map((chunk) => chunk.name);
    for (const group of [
      "monaco-languages",
      "monaco-language-features",
      "lazy-small-vendor",
      "lazy-small-app",
      "domain-contracts",
    ]) {
      expect(names).toContain(group);
    }
    for (const key of Object.keys(manifest).filter((k) => manifest[k]?.isDynamicEntry)) {
      const closure = await lazyClosureFigures(build, manifest, key);
      expect(closure.requests, key).toBeLessThan(LAZY_REQUEST_BUDGET);
    }
  });
});

describe("the transcript highlight worker (ticket 2023)", () => {
  /**
   * One 1,479,656 B file (265,017 B brotli) with every grammar inlined
   * before; 115,336 B (32,477 B brotli) once it became an ES worker.
   */
  const WORKER_BYTES_BUDGET = 150_000;
  const WORKER_BROTLI_BUDGET = 45_000;

  test("the worker entry is small and fetches each grammar, theme and the engine on demand", async () => {
    const [worker, ...others] = await workerFigures(build, /^highlight\.worker-[\w-]+\.js$/);
    expect(others).toEqual([]);
    expect(worker!.firstDownload.requests).toBe(1);
    expect(worker!.firstDownload.bytes).toBeLessThan(WORKER_BYTES_BUDGET);
    expect(worker!.firstDownload.brotli).toBeLessThan(WORKER_BROTLI_BUDGET);
    const onDemand = worker!.onDemand.map(({ file }) =>
      file.replace(/^assets\/|-[\w-]{8}\.js$/g, ""),
    );
    for (const name of [
      "typescript",
      "python",
      "rust",
      "diff",
      "github-dark",
      "github-light",
      "wasm",
    ]) {
      expect(onDemand).toContain(name);
    }
    // Eighteen grammars, two themes and the Oniguruma engine.
    expect(worker!.onDemandChunks).toBeGreaterThanOrEqual(21);
  });
});

describe("a release renames only what it changed (ticket 3006)", () => {
  let versionOnly = "";
  let startupEdit = "";

  beforeAll(async () => {
    versionOnly = join(out, "version-only");
    const version = await buildRenderer(versionOnly, { version: "99.0.0-release-test" });
    if (version.exit !== 0) throw new Error(version.output);
    startupEdit = join(out, "startup-edit");
    const edit = await buildRenderer(startupEdit, { edit: "release-test-edit" });
    if (edit.exit !== 0) throw new Error(edit.output);
  }, 400_000);

  test("startup is at most six script chunks, and seven in a wide window", () => {
    const scripts = (keys: ReadonlySet<string>) =>
      new Set([...keys].map((key) => manifest[key]!.file).filter((file) => file.endsWith(".js")));
    expect([STARTUP_CHUNK_LIMIT, WIDE_STARTUP_CHUNK_LIMIT]).toEqual([6, 7]);
    expect(scripts(startupKeys(manifest)).size).toBeLessThanOrEqual(STARTUP_CHUNK_LIMIT);
    expect(scripts(wideStartupKeys(manifest)).size).toBeLessThanOrEqual(WIDE_STARTUP_CHUNK_LIMIT);
  });

  test("a version-only release renames no chunk; the version is in index.html", async () => {
    // 133 chunks renamed for 2,810,210 B brotli before (the version lived in startup-app).
    const comparison = await releaseComparison(build, versionOnly);
    expect(comparison.renamedButEqual).toEqual([]);
    expect(comparison.changed).toEqual([]);
    const html = await readFile(join(versionOnly, "index.html"), "utf8");
    expect(html).toContain('<meta name="orkestrator-version" content="99.0.0-release-test">');
    // `app-version.ts` keeps `package.json` out of a production build.
    const assets = join(versionOnly, "assets");
    for (const name of await readdir(assets)) {
      if (!name.endsWith(".js")) continue;
      expect(await readFile(join(assets, name), "utf8"), name).not.toContain("99.0.0-release-test");
    }
  });

  test("a first-party startup change renames no third-party chunk", async () => {
    const comparison = await releaseComparison(build, startupEdit);
    expect(comparison.changed.map(({ key }) => key)).toEqual(["_startup-app.js"]);
    const thirdParty = (chunk: { key: string; after: string }) =>
      chunk.key.includes("node_modules") ||
      /(?:^|\/)(?:[\w.-]+-vendor|monaco-languages|monaco-language-features|editor\.api)-[\w-]{8}\.js$/.test(
        chunk.after,
      );
    expect(comparison.renamedButEqual.filter(thirdParty)).toEqual([]);
    // The rest is first-party code that imports startup-app.
    expect(comparison.renamedButEqual.length).toBeGreaterThan(0);
  });
});
