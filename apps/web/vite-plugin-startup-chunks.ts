import { build, type Plugin, type ResolvedConfig } from "vite";
import { RENDERER_ENTRY_MODULE } from "./vite-plugin-renderer-preload";

/**
 * UI-performance item 3003 (LA-8a). A cold load over HTTP/1.1 is bound by
 * round trips: the default split shipped the startup closure as about 140
 * chunks. This plugin groups the modules already in that closure into a few
 * chunks, and fails the build if anything else lands in one.
 *
 * Membership comes from retained modules in an in-memory default-split
 * build. Follow static chunk imports (never `import()`) from the two places
 * a launch starts. A source-level walk also checks for on-demand code in
 * either build.
 *
 * - The boot closure: from the HTML entry (`main.tsx` and what it imports).
 *   It runs before the desktop connection list answers, so it must not
 *   evaluate App's modules early. Its modules stay out of the renderer groups.
 * - The renderer closure: from `renderer-entry.tsx`, which `main.tsx` imports
 *   unconditionally once the connection is ready.
 *
 * The groups, highest priority first:
 *
 * - `startup-shared-vendor`: modules in both closures that are third-party
 *   (under `node_modules`) or tool-generated (a `\0` id, such as Vite's
 *   preload helper);
 * - `startup-shared`: the other modules in both closures (the boot entry
 *   imports these two chunks, so they hold nothing only the renderer needs:
 *   App's modules and stores still evaluate after the connection is ready);
 * - `startup-vendor`: renderer-only modules under `node_modules`;
 * - `startup-app`: the other renderer-only modules, `renderer-entry.tsx`
 *   included: on its own it was a one-kilobyte round trip, and Rolldown lets
 *   `import()` load the group's chunk in its place.
 *
 * The shared modules are split by origin so that no third-party chunk
 * imports a first-party one (network-bytes ticket 3006). Rolldown writes the
 * hashed names a chunk imports into its own hash, so a vendor chunk that
 * imported `startup-shared` (whose preload map names `startup-app`) was
 * renamed by every first-party change, and with it Monaco and every other
 * library chunk that imports it.
 *
 * Build entries stay out of the groups, including the module scripts an
 * HTML entry loads (`main.tsx`), so the document keeps starting from its own
 * entry chunk. Vite may still replace an HTML entry chunk that Rolldown
 * empties with module scripts, and the guard follows those. A module that tree-shaking leaves solely
 * in a lazy chunk keeps Vite's default chunking, even when a startup barrel
 * re-exports it.
 *
 * Set `ORKESTRATOR_STARTUP_CHUNK_GROUPS=off` to build the default split (for
 * measurement); the guard then checks only that nothing on demand loads at
 * startup, since the default split is over the chunk and byte limits.
 */

export const STARTUP_GROUPS = [
  "startup-shared-vendor",
  "startup-shared",
  "startup-vendor",
  "startup-app",
] as const;
export type StartupGroup = (typeof STARTUP_GROUPS)[number];

/**
 * The most chunks the startup closure may ship as: the HTML entry, the four
 * groups and Rolldown's runtime helper (which Rolldown always emits as a chunk
 * of its own; no group can capture it). A new chunk here is a new round trip on
 * every cold load.
 */
export const STARTUP_CHUNK_LIMIT = 6;

/**
 * The same limit for a wide window, which also fetches the workspace shell's
 * one chunk before its first render (`vite-plugin-renderer-preload.ts`). It is
 * the limit every window had while startup held the toolbar and workspace.
 */
export const WIDE_STARTUP_CHUNK_LIMIT = 7;

/**
 * The most JavaScript the startup closure may ship, in bytes before
 * compression. Measured at 2,314,758 bytes once the toolbar and workspace left
 * it (network-bytes ticket 3005); like the source budget in
 * `src/startup-closure.test.ts`, it only goes down.
 */
export const STARTUP_OUTPUT_BUDGET = 2_400_000;

/**
 * The same limit for a wide window, which also preloads the toolbar and
 * workspace (`vite-plugin-renderer-preload.ts`). It is the budget the startup
 * closure had while it held them; measured at 2,580,869 bytes.
 */
export const WIDE_STARTUP_OUTPUT_BUDGET = 2_700_000;

export const STARTUP_CHUNK_GROUPS_ENV = "ORKESTRATOR_STARTUP_CHUNK_GROUPS";

/** The parts of Rolldown's module info the closure walk reads. */
export interface StartupModuleInfo {
  isEntry: boolean;
  importedIds: readonly string[];
}

export interface StartupClosures {
  /** Static closure of the HTML entry. */
  boot: ReadonlySet<string>;
  /** Static closure of the renderer entry. */
  renderer: ReadonlySet<string>;
  /**
   * The modules that keep the entry chunk: each build entry and the module
   * scripts an HTML entry loads.
   */
  entries: ReadonlySet<string>;
}

const normalize = (id: string) => id.replaceAll("\\", "/");

function staticClosure(
  roots: readonly string[],
  getModuleInfo: (id: string) => StartupModuleInfo | null,
): Set<string> {
  const closure = new Set<string>();
  const pending = [...roots];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (closure.has(id)) continue;
    closure.add(id);
    for (const imported of getModuleInfo(id)?.importedIds ?? []) pending.push(imported);
  }
  return closure;
}

/**
 * Both startup closures from the finished module graph. Throws when the
 * graph has no renderer entry, so a rename cannot silently ship no groups.
 */
export function startupClosures(
  moduleIds: Iterable<string>,
  getModuleInfo: (id: string) => StartupModuleInfo | null,
  rendererEntryModule: string = RENDERER_ENTRY_MODULE,
): StartupClosures {
  const suffix = `/${rendererEntryModule}`;
  const bootEntries: string[] = [];
  let rendererEntry: string | undefined;
  for (const id of moduleIds) {
    if (getModuleInfo(id)?.isEntry) bootEntries.push(id);
    if (normalize(id).endsWith(suffix)) rendererEntry = id;
  }
  if (!rendererEntry) throw new Error(`The build has no module for ${rendererEntryModule}`);
  if (bootEntries.length === 0) throw new Error("The build has no entry module");
  // An HTML entry is a proxy whose only code imports its module scripts
  // (`main.tsx`). Those scripts are the entry's real code, so they stay in the
  // entry chunk too. The default-split reference keeps shared modules in that
  // chunk and the renderer imports it, so the script would otherwise count as
  // renderer-retained and be pulled into `startup-shared`, emptying the HTML
  // entry chunk: the document would then start from a group chunk and the
  // manifest would have no `index.html` entry.
  const htmlScripts = bootEntries
    .filter((id) => normalize(id).endsWith(".html"))
    .flatMap((id) => getModuleInfo(id)?.importedIds ?? []);
  return {
    boot: staticClosure(bootEntries, getModuleInfo),
    renderer: staticClosure([rendererEntry], getModuleInfo),
    entries: new Set([...bootEntries, ...htmlScripts]),
  };
}

/** The startup group a module belongs to, or null when it keeps default chunking. */
export function startupGroupOf(id: string, closures: StartupClosures): StartupGroup | null {
  if (closures.entries.has(id) || !closures.renderer.has(id)) return null;
  const thirdParty = normalize(id).includes("/node_modules/");
  if (closures.boot.has(id)) {
    return thirdParty || id.startsWith("\0") ? "startup-shared-vendor" : "startup-shared";
  }
  return thirdParty ? "startup-vendor" : "startup-app";
}

/** The parts of a Rolldown output chunk the guard reads. */
export interface StartupBundleChunk {
  type: "chunk";
  fileName: string;
  name: string;
  isEntry: boolean;
  facadeModuleId: string | null;
  imports: readonly string[];
  moduleIds: readonly string[];
  code: string;
}
export type StartupBundleEntry =
  StartupBundleChunk | { type: "asset"; fileName: string; source?: string | Uint8Array };

export interface StartupBundleReport {
  /** File names of the chunks a launch loads: both entries and their static imports. */
  files: string[];
  bytes: number;
  retained: Pick<StartupClosures, "boot" | "renderer">;
  /** Group chunk file names by group. */
  groups: Partial<Record<StartupGroup, string[]>>;
  /** Each problem, naming the module or chunk at fault. Empty when the bundle is sound. */
  violations: string[];
}

/**
 * Checks a finished bundle against the closures: every module in a group
 * chunk belongs to that group, every module a launch loads is in a startup
 * closure (so nothing on demand ships at startup), and the closure stays
 * within its chunk and byte limits.
 */
export function inspectStartupBundle(
  bundle: Readonly<Record<string, StartupBundleEntry>>,
  closures: StartupClosures,
  options: {
    root?: string;
    grouped?: boolean;
    chunkLimit?: number;
    byteBudget?: number;
    rendererEntryModule?: string;
    reference?: StartupBundleReport["retained"];
    base?: string;
  } = {},
): StartupBundleReport {
  const {
    root = "",
    grouped = true,
    chunkLimit = STARTUP_CHUNK_LIMIT,
    byteBudget = STARTUP_OUTPUT_BUDGET,
    rendererEntryModule = RENDERER_ENTRY_MODULE,
    reference,
    base = "./",
  } = options;
  const display = (id: string) => {
    const path = normalize(id);
    const prefix = `${normalize(root).replace(/\/$/, "")}/`;
    return root && path.startsWith(prefix) ? path.slice(prefix.length) : path;
  };
  const violations: string[] = [];
  const chunks = new Map<string, StartupBundleChunk>();
  const bootRoots: string[] = [];
  const rendererRoots: string[] = [];
  const groups: Partial<Record<StartupGroup, string[]>> = {};
  const eligible = reference ? { ...reference, entries: closures.entries } : closures;
  const suffix = `/${rendererEntryModule}`;
  for (const item of Object.values(bundle)) {
    if (item.type !== "chunk") continue;
    chunks.set(item.fileName, item);
    if (item.isEntry) bootRoots.push(item.fileName);
    if (item.moduleIds.some((id) => normalize(id).endsWith(suffix))) {
      rendererRoots.push(item.fileName);
    }
    const group = STARTUP_GROUPS.find((name) => name === item.name);
    if (!group) continue;
    (groups[group] ??= []).push(item.fileName);
    for (const id of item.moduleIds) {
      const belongs = startupGroupOf(id, eligible);
      if (belongs !== group) {
        violations.push(
          `${display(id)} is in the ${group} chunk but ${
            belongs ? `belongs to ${belongs}` : "is not in the startup closure"
          }`,
        );
      }
    }
  }
  for (const [group, files] of Object.entries(groups)) {
    if (files.length > 1) violations.push(`${group} shipped as ${files.length} chunks`);
  }

  // Vite replaces import-only HTML facades with module script tags.
  // Preload links only fetch the code and are deliberately excluded.
  for (const id of closures.entries) {
    const file = display(id);
    if (!file.endsWith(".html")) continue;
    const html = bundle[file];
    if (html?.type !== "asset" || typeof html.source !== "string") continue;
    for (const [, src] of html.source.matchAll(
      /<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/g,
    )) {
      if (!src) continue;
      const path =
        base.startsWith("/") && src.startsWith(base)
          ? src.slice(base.length)
          : new URL(src, `https://renderer.invalid/${file}`).pathname.slice(1);
      if (chunks.has(path)) bootRoots.push(path);
    }
  }
  const chunkClosure = (roots: string[]) => {
    const files = new Set<string>();
    const modules = new Set<string>();
    const visit = (fileName: string) => {
      const chunk = chunks.get(fileName);
      if (!chunk || files.has(fileName)) return;
      files.add(fileName);
      for (const id of chunk.moduleIds) modules.add(id);
      for (const imported of chunk.imports) visit(imported);
    };
    for (const fileName of roots) visit(fileName);
    return { files, modules };
  };
  if (bootRoots.length === 0) violations.push("The build has no boot entry chunk");
  if (rendererRoots.length === 0)
    violations.push(`The build has no chunk for ${rendererEntryModule}`);
  const boot = chunkClosure(bootRoots);
  const renderer = chunkClosure(rendererRoots);
  const retained = { boot: boot.modules, renderer: renderer.modules };
  const files = [...boot.files.union(renderer.files)];
  if (reference) {
    for (const id of retained.boot.difference(reference.boot)) {
      violations.push(`${display(id)} loads before connection readiness only in the grouped build`);
    }
    for (const id of retained.renderer.difference(reference.boot.union(reference.renderer))) {
      violations.push(
        `${display(id)} loads at startup but is absent from the default startup chunks`,
      );
    }
  }
  let bytes = 0;
  for (const fileName of files) {
    const chunk = chunks.get(fileName);
    if (!chunk) continue;
    bytes += Buffer.byteLength(chunk.code);
    for (const id of chunk.moduleIds) {
      if (!closures.boot.has(id) && !closures.renderer.has(id) && !id.startsWith("\0")) {
        violations.push(
          `${display(id)} loads at startup in ${fileName} but is only imported on demand`,
        );
      }
    }
  }
  if (grouped && files.length > chunkLimit) {
    violations.push(
      `the startup closure is ${files.length} chunks, over its limit of ${chunkLimit}: ${files.join(", ")}`,
    );
  }
  if (grouped && bytes > byteBudget) {
    violations.push(`the startup closure is ${bytes} bytes, over its budget of ${byteBudget}`);
  }
  return { files, bytes, groups, violations, retained };
}

/** Whether this build groups the startup closure (on unless the variable says `off`). */
export function startupChunkGroupsEnabled(env: Record<string, string | undefined> = process.env) {
  return env[STARTUP_CHUNK_GROUPS_ENV]?.trim().toLowerCase() !== "off";
}

const DEFAULT_SPLIT_PLUGIN = "orkestrator-startup-default-split";

/** A chunk of the default-split reference build, as other build plugins read it. */
export interface ReferenceChunk {
  fileName: string;
  isEntry: boolean;
  isDynamicEntry: boolean;
  facadeModuleId: string | null;
  imports: readonly string[];
  moduleIds: readonly string[];
  /** Bytes of the rendered (minified) code. */
  size: number;
  /** Rendered bytes of each module, before minification. */
  moduleSizes: Readonly<Record<string, number>>;
  /** What each module imports statically, as its source names it. */
  moduleImports: Readonly<Record<string, readonly string[]>>;
}

/** The default-split reference: what a launch retains, and every chunk it made. */
export interface StartupReference {
  retained: StartupBundleReport["retained"];
  chunks: readonly ReferenceChunk[];
}

/** What `startupChunksPlugin` shares with other build plugins through its `api`. */
export interface StartupChunksApi {
  /** The default-split reference of the current build, once `buildStart` has made it. */
  reference(): StartupReference | undefined;
}

async function defaultSplit(config: ResolvedConfig): Promise<StartupReference> {
  let retained: StartupBundleReport["retained"] | undefined;
  let chunks: ReferenceChunk[] = [];
  const capture: Plugin = {
    name: DEFAULT_SPLIT_PLUGIN,
    outputOptions: {
      order: "post",
      handler(output) {
        // Drop all grouping rules from the reference, including custom rules.
        return { ...output, codeSplitting: undefined };
      },
    },
    generateBundle: {
      order: "post",
      handler(_output, bundle) {
        const closures = startupClosures(this.getModuleIds(), (id) => this.getModuleInfo(id));
        const report = inspectStartupBundle(bundle, closures, {
          root: config.root,
          base: config.base,
          grouped: false,
        });
        if (report.violations.length > 0) this.error(report.violations.join("\n"));
        retained = report.retained;
        chunks = Object.values(bundle).flatMap((item) =>
          item.type === "chunk"
            ? [
                {
                  fileName: item.fileName,
                  isEntry: item.isEntry,
                  isDynamicEntry: item.isDynamicEntry,
                  facadeModuleId: item.facadeModuleId,
                  imports: item.imports,
                  moduleIds: item.moduleIds,
                  size: Buffer.byteLength(item.code),
                  moduleSizes: Object.fromEntries(
                    Object.entries(item.modules).map(([id, info]) => [id, info.renderedLength]),
                  ),
                  moduleImports: Object.fromEntries(
                    item.moduleIds.map((id) => [id, this.getModuleInfo(id)?.importedIds ?? []]),
                  ),
                },
              ]
            : [],
        );
      },
    },
  };
  // Reload the same config and mode so the reference sees the same transforms.
  // Only the grouped pass writes artifacts.
  await build({
    ...config.inlineConfig,
    configFile: config.configFile ?? false,
    root: config.root,
    mode: config.mode,
    logLevel: "error",
    plugins: [...(config.inlineConfig.plugins ?? []), capture],
    build: { ...config.inlineConfig.build, watch: null, write: false },
  });
  if (!retained) throw new Error("The default-split build produced no startup report");
  return { retained, chunks };
}

export function startupChunksPlugin(options: { enabled?: boolean } = {}): Plugin<StartupChunksApi> {
  const enabled = options.enabled ?? startupChunkGroupsEnabled();
  let closures: StartupClosures | undefined;
  let referenceSplit: StartupReference | undefined;
  let reference: StartupBundleReport["retained"] | undefined;
  let eligible: StartupClosures | undefined;
  let config: ResolvedConfig;
  return {
    name: "orkestrator-startup-chunks",
    api: { reference: () => referenceSplit },
    apply(config, { command }) {
      return (
        command === "build" &&
        !config.plugins?.some(
          (plugin) => plugin && "name" in plugin && plugin.name === DEFAULT_SPLIT_PLUGIN,
        )
      );
    },
    outputOptions(output) {
      if (!enabled) return;
      const splitting = typeof output.codeSplitting === "object" ? output.codeSplitting : undefined;
      return {
        ...output,
        codeSplitting: {
          ...splitting,
          groups: [
            ...(splitting?.groups ?? []),
            ...STARTUP_GROUPS.map((name, index) => ({
              name,
              priority: (STARTUP_GROUPS.length - index) * 10,
              includeDependenciesRecursively: false,
              test: (id: string) => !!eligible && startupGroupOf(id, eligible) === name,
            })),
          ],
        },
      };
    },
    configResolved(resolved) {
      config = resolved;
    },
    async buildStart() {
      closures = undefined;
      eligible = undefined;
      referenceSplit = enabled ? await defaultSplit(config) : undefined;
      reference = referenceSplit?.retained;
    },
    buildEnd(error) {
      if (error) return;
      closures = startupClosures(this.getModuleIds(), (id) => this.getModuleInfo(id));
      if (reference) eligible = { ...reference, entries: closures.entries };
    },
    generateBundle: {
      order: "post",
      handler(_output, bundle) {
        if (!closures) this.error("The startup closure was not computed before chunking");
        const report = inspectStartupBundle(bundle, closures, {
          root: config.root,
          base: config.base,
          grouped: enabled,
          reference,
        });
        if (report.violations.length > 0) {
          this.error(
            `The startup chunks (plan item 3003) fail their guard:\n- ${report.violations.join("\n- ")}`,
          );
        }
      },
    },
  };
}
