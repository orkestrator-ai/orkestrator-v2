import type { Plugin } from "vite";
import { RENDERER_ENTRY_MODULE } from "./vite-plugin-renderer-preload";

/**
 * UI-performance item 3003 (LA-8a). A cold load over HTTP/1.1 is bound by
 * round trips: the default split shipped the startup closure as about 140
 * chunks. This plugin groups the modules already in that closure into a few
 * chunks, and fails the build if anything else lands in one.
 *
 * Membership is derived from the module graph of the build itself, never from
 * a list: once every module is loaded, the plugin walks static imports (never
 * `import()`) from the two places a launch starts.
 *
 * - The boot closure: from the HTML entry (`main.tsx` and what it imports).
 *   It runs before the desktop connection list answers, so it must not
 *   evaluate App's modules early. Its modules stay out of the renderer groups.
 * - The renderer closure: from `renderer-entry.tsx`, which `main.tsx` imports
 *   unconditionally once the connection is ready.
 *
 * The groups, highest priority first:
 *
 * - `startup-shared`: modules in both closures (the boot entry imports this
 *   chunk, so it holds nothing only the renderer needs: App's modules and
 *   stores still evaluate after the connection is ready);
 * - `startup-vendor`: renderer-only modules under `node_modules`;
 * - `startup-app`: the other renderer-only modules.
 *
 * Entry modules keep their own chunks. A module only reached through
 * `import()` is in neither closure, so it keeps Vite's default chunking and
 * still loads on demand.
 *
 * Set `ORKESTRATOR_STARTUP_CHUNK_GROUPS=off` to build the default split (for
 * measurement); the guard then checks only that nothing on demand loads at
 * startup, since the default split is over the chunk and byte limits.
 */

export const STARTUP_GROUPS = ["startup-shared", "startup-vendor", "startup-app"] as const;
export type StartupGroup = (typeof STARTUP_GROUPS)[number];

/**
 * The most chunks the startup closure may ship as: the HTML entry, the
 * renderer entry, the three groups and Rolldown's runtime helper (which
 * Rolldown 1.2 always emits as a chunk of its own; no group can capture it).
 * A new chunk here is a new round trip on every cold load.
 */
export const STARTUP_CHUNK_LIMIT = 6;

/**
 * The most JavaScript the startup closure may ship, in bytes before
 * compression. Measured at 2,668,570 bytes when the groups shipped (3003);
 * like the source budget in `src/startup-closure.test.ts`, it only goes down.
 */
export const STARTUP_OUTPUT_BUDGET = 2_700_000;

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
  /** The entry modules themselves, which keep their own chunks. */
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
  return {
    boot: staticClosure(bootEntries, getModuleInfo),
    renderer: staticClosure([rendererEntry], getModuleInfo),
    entries: new Set([...bootEntries, rendererEntry]),
  };
}

/** The startup group a module belongs to, or null when it keeps default chunking. */
export function startupGroupOf(id: string, closures: StartupClosures): StartupGroup | null {
  if (closures.entries.has(id) || !closures.renderer.has(id)) return null;
  if (closures.boot.has(id)) return "startup-shared";
  return normalize(id).includes("/node_modules/") ? "startup-vendor" : "startup-app";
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
export type StartupBundleEntry = StartupBundleChunk | { type: "asset"; fileName: string };

export interface StartupBundleReport {
  /** File names of the chunks a launch loads: both entries and their static imports. */
  files: string[];
  bytes: number;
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
  } = {},
): StartupBundleReport {
  const {
    root = "",
    grouped = true,
    chunkLimit = STARTUP_CHUNK_LIMIT,
    byteBudget = STARTUP_OUTPUT_BUDGET,
    rendererEntryModule = RENDERER_ENTRY_MODULE,
  } = options;
  const display = (id: string) => {
    const path = normalize(id);
    const prefix = `${normalize(root).replace(/\/$/, "")}/`;
    return root && path.startsWith(prefix) ? path.slice(prefix.length) : path;
  };
  const violations: string[] = [];
  const chunks = new Map<string, StartupBundleChunk>();
  const roots: string[] = [];
  const groups: Partial<Record<StartupGroup, string[]>> = {};
  const suffix = `/${rendererEntryModule}`;
  for (const item of Object.values(bundle)) {
    if (item.type !== "chunk") continue;
    chunks.set(item.fileName, item);
    if (item.isEntry || normalize(item.facadeModuleId ?? "").endsWith(suffix)) {
      roots.push(item.fileName);
    }
    const group = STARTUP_GROUPS.find((name) => name === item.name);
    if (!group) continue;
    (groups[group] ??= []).push(item.fileName);
    for (const id of item.moduleIds) {
      const belongs = startupGroupOf(id, closures);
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

  const files: string[] = [];
  const visit = (fileName: string) => {
    if (files.includes(fileName)) return;
    files.push(fileName);
    for (const imported of chunks.get(fileName)?.imports ?? []) visit(imported);
  };
  for (const fileName of roots) visit(fileName);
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
  return { files, bytes, groups, violations };
}

/** Whether this build groups the startup closure (on unless the variable says `off`). */
export function startupChunkGroupsEnabled(env: Record<string, string | undefined> = process.env) {
  return env[STARTUP_CHUNK_GROUPS_ENV]?.trim().toLowerCase() !== "off";
}

export function startupChunksPlugin(
  options: { enabled?: boolean; onReport?: (report: StartupBundleReport) => void } = {},
): Plugin {
  const enabled = options.enabled ?? startupChunkGroupsEnabled();
  let closures: StartupClosures | undefined;
  let root = "";
  const groupOf = (id: string) => (closures ? startupGroupOf(id, closures) : null);
  return {
    name: "orkestrator-startup-chunks",
    apply: "build",
    config() {
      if (!enabled) return;
      return {
        build: {
          rolldownOptions: {
            output: {
              codeSplitting: {
                // Higher priority claims first; a captured module's static
                // dependencies are in its closure too, so recursive capture
                // stays inside the startup closure.
                groups: STARTUP_GROUPS.map((name, index) => ({
                  name,
                  priority: (STARTUP_GROUPS.length - index) * 10,
                  test: (id: string) => groupOf(id) === name,
                })),
              },
            },
          },
        },
      };
    },
    configResolved(config) {
      root = config.root;
    },
    buildStart() {
      closures = undefined;
    },
    buildEnd(error) {
      if (error) return;
      closures = startupClosures(this.getModuleIds(), (id) => this.getModuleInfo(id));
    },
    generateBundle: {
      order: "post",
      handler(_output, bundle) {
        if (!closures) this.error("The startup closure was not computed before chunking");
        const report = inspectStartupBundle(
          bundle as unknown as Record<string, StartupBundleEntry>,
          closures,
          { root, grouped: enabled },
        );
        options.onReport?.(report);
        if (report.violations.length > 0) {
          this.error(
            `The startup chunks (plan item 3003) fail their guard:\n- ${report.violations.join("\n- ")}`,
          );
        }
      },
    },
  };
}
