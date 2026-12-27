/**
 * Renderer build sizes (network-bytes plan, renderer build batch: 2020-2023,
 * 3006, 3012).
 *
 * Builds the renderer into a temporary directory with a Vite manifest and
 * reports what a client downloads: the startup closure, the idle preloads the
 * plan measures, chunk counts and the workers. With `--compare-version` it
 * builds a second time with only the bundled version changed and lists the
 * chunks whose name changed although their content did not (ticket 3006).
 * `--compare-edit` does the same for one changed statement in a first-party
 * startup module, the smallest release that touches startup code.
 *
 *   bun scripts/build-size-report.ts                 # one build, JSON report
 *   bun scripts/build-size-report.ts --compare-version --compare-edit
 *   bun scripts/build-size-report.ts --dist <dir>    # report an existing build made with --manifest
 *
 * The integration test `src/lib/renderer-build-output.integration.test.ts`
 * pins the same figures.
 */
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { brotliCompressSync, constants as zlib } from "node:zlib";
import type { Manifest } from "vite";
import { RENDERER_ENTRY_MODULE, WORKSPACE_SHELL_MODULE } from "../vite-plugin-renderer-preload";

export const WEB_ROOT = resolve(import.meta.dir, "..");

export interface BuildOptions {
  /** Replaces the version `apps/web/package.json` gives the bundle. */
  version?: string;
  /**
   * Appends a statement holding this marker to a first-party startup module
   * (`src/App.tsx`), the smallest release that changes startup code.
   */
  edit?: string;
  env?: Record<string, string>;
}

/**
 * A production build of the renderer with a manifest, into `outDir`. With a
 * version, a wrapper config swaps the version `index.html` carries
 * (`vite-plugin-bundled-version.ts`) and the one any module imports from
 * `package.json`, and changes nothing else.
 */
export async function buildRenderer(outDir: string, options: BuildOptions = {}) {
  const args = [
    "build",
    "--bypass-lock",
    "--outDir",
    outDir,
    "--emptyOutDir",
    "--manifest",
    "--logLevel",
    "error",
  ];
  let wrapper: string | undefined;
  if (options.version || options.edit) {
    wrapper = join(outDir + "-config.mjs");
    const base = JSON.stringify(join(WEB_ROOT, "vite.config.ts"));
    const pkg = JSON.stringify(join(WEB_ROOT, "package.json"));
    const versionPlugin = JSON.stringify(join(WEB_ROOT, "vite-plugin-bundled-version.ts"));
    await writeFile(
      wrapper,
      `import base from ${base};
import { bundledVersionPlugin } from ${versionPlugin};
import { readFileSync } from "node:fs";
const pkg = ${pkg};
const version = ${JSON.stringify(options.version ?? null)};
const edit = ${JSON.stringify(options.edit ?? null)};
const editModule = ${JSON.stringify(join(WEB_ROOT, "src/App.tsx"))};
const swapVersion = {
  name: "orkestrator-build-size-version",
  enforce: "pre",
  load(id) {
    if (!version || id.replaceAll("\\\\", "/") !== pkg.replaceAll("\\\\", "/")) return null;
    return JSON.stringify({ ...JSON.parse(readFileSync(pkg, "utf8")), version });
  },
};
const editStartup = {
  name: "orkestrator-build-size-edit",
  transform(code, id) {
    if (!edit || id.replaceAll("\\\\", "/") !== editModule.replaceAll("\\\\", "/")) return null;
    return code + "\\nif (globalThis.__orkestratorSizeReport) console.info(" + JSON.stringify(edit) + ");\\n";
  },
};
export default async (env) => {
  const config = await (typeof base === "function" ? base(env) : base);
  const plugins = config.plugins.map((plugin) =>
    version && plugin?.name === "orkestrator-bundled-version" ? bundledVersionPlugin({ version }) : plugin,
  );
  return { ...config, root: ${JSON.stringify(WEB_ROOT)}, plugins: [...plugins, swapVersion, editStartup] };
};
`,
    );
    args.push("--config", wrapper);
  }
  const child = Bun.spawn(
    [process.execPath, join(WEB_ROOT, "node_modules/vite/bin/vite.js"), ...args],
    {
      cwd: WEB_ROOT,
      env: { ...process.env, NODE_ENV: "production", ...options.env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (wrapper) await rm(wrapper, { force: true });
  return { exit, output: [stdout, stderr].join("\n") };
}

export async function readManifest(outDir: string): Promise<Manifest> {
  return JSON.parse(await readFile(join(outDir, ".vite/manifest.json"), "utf8")) as Manifest;
}

const brotliCache = new Map<string, number>();
export async function brotliBytes(path: string): Promise<number> {
  const cached = brotliCache.get(path);
  if (cached !== undefined) return cached;
  const size = brotliCompressSync(await readFile(path), {
    params: { [zlib.BROTLI_PARAM_QUALITY]: 11 },
  }).byteLength;
  brotliCache.set(path, size);
  return size;
}

/** Manifest keys reached from `roots` through static imports. */
export function staticClosure(manifest: Manifest, roots: readonly string[]): Set<string> {
  const closure = new Set<string>();
  const visit = (key: string) => {
    if (closure.has(key)) return;
    if (!manifest[key]) throw new Error(`The manifest has no entry for ${key}`);
    closure.add(key);
    for (const imported of manifest[key].imports ?? []) visit(imported);
  };
  for (const root of roots) visit(root);
  return closure;
}

/**
 * Manifest key of the chunk that holds an `import()` target: the module's own,
 * or that of the chunk group it ships in, which leaves the module no key.
 */
function chunkKeyOf(manifest: Manifest, module: string, group: string): string {
  if (manifest[module]) return module;
  const key = Object.keys(manifest).find((candidate) => manifest[candidate]?.name === group);
  if (!key) throw new Error(`The manifest has no chunk for ${module}`);
  return key;
}

export const rendererEntryKey = (manifest: Manifest) =>
  chunkKeyOf(manifest, RENDERER_ENTRY_MODULE, "startup-app");
export const workspaceShellKey = (manifest: Manifest) =>
  chunkKeyOf(manifest, WORKSPACE_SHELL_MODULE, "workspace-shell");

/** Manifest keys a launch loads: the HTML entry, the renderer entry and their static imports. */
export function startupKeys(manifest: Manifest): Set<string> {
  return staticClosure(manifest, ["index.html", rendererEntryKey(manifest)]);
}

/** What a wide window loads before its first render: the workspace shell as well. */
export function wideStartupKeys(manifest: Manifest): Set<string> {
  return new Set([
    ...startupKeys(manifest),
    ...staticClosure(manifest, [workspaceShellKey(manifest)]),
  ]);
}

export interface FileFigures {
  files: string[];
  requests: number;
  bytes: number;
  brotli: number;
}

/** The JavaScript and CSS files of a set of manifest keys, with their sizes. */
export async function keyFigures(
  outDir: string,
  manifest: Manifest,
  keys: Iterable<string>,
): Promise<FileFigures> {
  const files = new Set<string>();
  for (const key of keys) {
    const entry = manifest[key];
    if (!entry) continue;
    if (entry.file.endsWith(".js")) files.add(entry.file);
    for (const css of entry.css ?? []) files.add(css);
  }
  return filesFigures(outDir, [...files]);
}

export async function filesFigures(outDir: string, files: readonly string[]): Promise<FileFigures> {
  let bytes = 0;
  let brotli = 0;
  for (const file of files) {
    const path = join(outDir, file);
    bytes += (await stat(path)).size;
    brotli += /\.(woff2?|png|jpe?g|webp)$/.test(file)
      ? (await stat(path)).size
      : await brotliBytes(path);
  }
  return { files: [...files].sort(), requests: files.length, bytes, brotli };
}

/**
 * What opening an on-demand module downloads after startup: its chunk and
 * every chunk it imports statically that the startup closure did not load.
 */
export async function lazyClosureFigures(
  outDir: string,
  manifest: Manifest,
  key: string,
): Promise<FileFigures> {
  const startup = startupKeys(manifest);
  const keys = [...staticClosure(manifest, [key])].filter((k) => !startup.has(k));
  return keyFigures(outDir, manifest, keys);
}

export const SETTINGS_PAGE = "src/components/settings/SettingsPage.tsx";

/**
 * What the idle Settings preload downloads. The toolbar and workspace are left
 * out: every window fetches them first (`STARTUP_IDLE_PRELOADS`).
 */
export async function settingsPreloadFigures(
  outDir: string,
  manifest: Manifest,
): Promise<FileFigures> {
  const loaded = wideStartupKeys(manifest);
  const keys = [...staticClosure(manifest, [SETTINGS_PAGE])].filter((key) => !loaded.has(key));
  return keyFigures(outDir, manifest, keys);
}

/** Manifest key of the chunk a dynamic `import()` of `source` loads. */
export function keyForSource(manifest: Manifest, source: string): string {
  const key = Object.keys(manifest).find((candidate) => candidate === source);
  if (!key) throw new Error(`The manifest has no entry for ${source}`);
  return key;
}

export interface ChunkCounts {
  chunks: number;
  under10k: number;
}

/** The page's own chunks. Vite's manifest lists each worker's too since 8.4; `workerFigures` has those. */
export async function chunkCounts(outDir: string, manifest: Manifest): Promise<ChunkCounts> {
  const files = new Set(
    Object.values(manifest)
      .filter((entry) => !entry.isWorker)
      .map((entry) => entry.file)
      .filter((file) => file.endsWith(".js")),
  );
  let under10k = 0;
  for (const file of files) if ((await stat(join(outDir, file))).size < 10_240) under10k += 1;
  return { chunks: files.size, under10k };
}

/** Files under `assets/` whose name matches, with their sizes. */
export async function assetFiles(outDir: string, pattern: RegExp): Promise<FileFigures> {
  const names = (await readdir(join(outDir, "assets")))
    .filter((name) => pattern.test(name) && !/\.(br|gz)$/.test(name))
    .map((name) => `assets/${name}`);
  return filesFigures(outDir, names);
}

/**
 * A worker's own file and the chunks it imports statically, read from the
 * emitted code.
 */
export async function workerFigures(outDir: string, worker: RegExp) {
  const names = (await readdir(join(outDir, "assets"))).filter(
    (name) => worker.test(name) && name.endsWith(".js"),
  );
  const results = [];
  for (const name of names) {
    const code = await readFile(join(outDir, "assets", name), "utf8");
    const statics = new Set<string>();
    for (const [, file] of code.matchAll(
      /(?:^|[;}\n])\s*import\s*(?:[^"'();]*?from\s*)?["']\.\/([^"']+\.js)["']/g,
    )) {
      if (file) statics.add(`assets/${file}`);
    }
    const dynamic = new Set<string>();
    for (const [, file] of code.matchAll(/import\(\s*["'`]\.\/([^"'`]+\.js)["'`]\s*\)/g)) {
      if (file) dynamic.add(`assets/${file}`);
    }
    const first = await filesFigures(outDir, [`assets/${name}`, ...statics]);
    const onDemand = await Promise.all(
      [...dynamic].sort().map(async (file) => ({ file, ...(await filesFigures(outDir, [file])) })),
    );
    results.push({
      file: `assets/${name}`,
      firstDownload: first,
      onDemandChunks: dynamic.size,
      onDemand: onDemand.map(({ file, bytes, brotli }) => ({ file, bytes, brotli })),
    });
  }
  return results;
}

/** The startup closure, the figures each ticket in the batch measures, and chunk counts. */
export async function sizeReport(outDir: string) {
  const manifest = await readManifest(outDir);
  return {
    startup: await keyFigures(outDir, manifest, startupKeys(manifest)),
    wideStartup: await keyFigures(outDir, manifest, wideStartupKeys(manifest)),
    counts: await chunkCounts(outDir, manifest),
    // 2020: the terminal font files.
    fonts: await assetFiles(outDir, /^FiraCode.*\.woff2$/),
    // 2021: what the idle Settings preload downloads.
    settingsPreload: await settingsPreloadFigures(outDir, manifest),
    // 2022: the first project screen after startup.
    projectWorkspace: await lazyClosureFigures(
      outDir,
      manifest,
      "src/components/projects/ProjectWorkspace.tsx",
    ),
    // 2023: the transcript highlighter's worker.
    highlightWorker: await workerFigures(outDir, /^highlight\.worker-/),
    // 3012: Monaco's TypeScript worker.
    typescriptWorker: await assetFiles(outDir, /^ts\.worker-.*\.js$/),
  };
}

export interface RenamedChunk {
  key: string;
  before: string;
  after: string;
  brotli: number;
}

const HASHED_NAME = /([\w.-]+)-[\w-]{8}(\.(?:js|css|woff2|ttf|svg|png))/g;

/** Sets aside the content hash in every emitted file name, so only content differs. */
function withoutHashes(text: string): string {
  return text.replace(HASHED_NAME, "$1$2");
}

/**
 * Manifest entries by a key that survives a rename: a module's own key, or
 * for a shared chunk (`_name-HASH.js`) its name without the hash. A name two
 * shared chunks share is left out rather than guessed.
 */
function stableEntries(manifest: Manifest): Map<string, string> {
  const files = new Map<string, string>();
  const collisions = new Set<string>();
  for (const [key, entry] of Object.entries(manifest)) {
    if (!entry.file.endsWith(".js")) continue;
    const stable = withoutHashes(key);
    if (files.has(stable)) collisions.add(stable);
    files.set(stable, entry.file);
  }
  for (const stable of collisions) files.delete(stable);
  return files;
}

/**
 * Chunks present in both builds under a different file name whose content is
 * the same once the hashed names they import are set aside (ticket 3006).
 */
export async function renamedButEqual(
  beforeDir: string,
  afterDir: string,
): Promise<{ renamed: RenamedChunk[]; changed: RenamedChunk[] }> {
  const [before, after] = await Promise.all([readManifest(beforeDir), readManifest(afterDir)]);
  const beforeFiles = stableEntries(before);
  const renamed: RenamedChunk[] = [];
  const changed: RenamedChunk[] = [];
  for (const [key, file] of stableEntries(after)) {
    const old = beforeFiles.get(key);
    if (!old || old === file) continue;
    const [a, b] = await Promise.all([
      readFile(join(beforeDir, old), "utf8"),
      readFile(join(afterDir, file), "utf8"),
    ]);
    const chunk = {
      key,
      before: old,
      after: file,
      brotli: await brotliBytes(join(afterDir, file)),
    };
    (withoutHashes(a) === withoutHashes(b) ? renamed : changed).push(chunk);
  }
  const bySize = (x: RenamedChunk, y: RenamedChunk) => y.brotli - x.brotli;
  return { renamed: renamed.sort(bySize), changed: changed.sort(bySize) };
}

/** What a client re-downloads after a release, split by whether the bytes changed. */
export async function releaseComparison(beforeDir: string, afterDir: string) {
  const { renamed, changed } = await renamedButEqual(beforeDir, afterDir);
  const total = (chunks: RenamedChunk[]) => chunks.reduce((sum, chunk) => sum + chunk.brotli, 0);
  return {
    renamedButEqual: renamed,
    renamedButEqualBrotli: total(renamed),
    changed,
    changedBrotli: total(changed),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const distIndex = args.indexOf("--dist");
  if (distIndex >= 0) {
    console.log(JSON.stringify(await sizeReport(resolve(args[distIndex + 1]!)), null, 2));
    return;
  }
  const out = await mkdtemp(join(tmpdir(), "ork-build-size-"));
  try {
    const first = join(out, "a");
    const built = await buildRenderer(first);
    if (built.exit !== 0) throw new Error(built.output);
    const report: Record<string, unknown> = { report: await sizeReport(first) };
    const comparisons = [
      ["--compare-version", "versionOnly", { version: "99.0.0-size-report" }],
      ["--compare-edit", "startupEdit", { edit: "size-report-edit" }],
    ] as const;
    for (const [flag, name, options] of comparisons) {
      if (!args.includes(flag)) continue;
      const second = join(out, name);
      const rebuilt = await buildRenderer(second, options);
      if (rebuilt.exit !== 0) throw new Error(rebuilt.output);
      report[name] = await releaseComparison(first, second);
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
