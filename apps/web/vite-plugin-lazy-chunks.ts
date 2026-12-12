import type { Plugin } from "vite";
import type { ReferenceChunk, StartupReference } from "./vite-plugin-startup-chunks";

/**
 * Network-bytes ticket 2022 (finding A-6). Rolldown's default split gives
 * every distinct set of importers its own chunk, so the on-demand code came
 * out as hundreds of chunks, most under 10 KB and many a single icon, and a
 * lazy view loaded in over a hundred requests. Two groups merge them:
 *
 * - `monaco-languages`: Monaco's tokenizer definitions, about eighty grammars
 *   of 1 to 10 KB each, become one chunk that the first file editor loads.
 * - `lazy-small-vendor` and `lazy-small-app`: the on-demand shared chunks the
 *   default split makes under {@link LAZY_CHUNK_FLOOR}, third-party and
 *   first-party apart, each merged into one chunk. A small chunk joins only
 *   when everything it imports is startup code or another merged chunk, so
 *   loading a merged chunk never pulls in a large on-demand library.
 *
 * The plan comes from the startup plugin's default-split reference build
 * (`vite-plugin-startup-chunks.ts`), which already holds every chunk the
 * default split makes, tree-shaken. Startup modules never join: they belong to
 * the startup groups, which also have a higher priority. Entry chunks (every
 * `import()` target and worker) are never merged except the Monaco grammars,
 * so every other lazy boundary is still a chunk of its own.
 *
 * Set `ORKESTRATOR_LAZY_CHUNK_GROUPS=off` to build without them (for
 * measurement). Without the startup reference (startup groups off) the
 * plugin does nothing.
 */

/** On-demand shared chunks smaller than this, in minified bytes, are merged. */
export const LAZY_CHUNK_FLOOR = 10 * 1024;

export const LAZY_CHUNK_GROUPS_ENV = "ORKESTRATOR_LAZY_CHUNK_GROUPS";

export const LAZY_CHUNK_GROUPS = [
  "monaco-languages",
  "lazy-small-vendor",
  "lazy-small-app",
] as const;

export const MONACO_LANGUAGES =
  /[\\/]monaco-editor[\\/]esm[\\/]vs[\\/]languages[\\/]definitions[\\/]/;
const NODE_MODULES = /[\\/]node_modules[\\/]/;

export function lazyChunkGroupsEnabled(env: Record<string, string | undefined> = process.env) {
  return env[LAZY_CHUNK_GROUPS_ENV]?.trim().toLowerCase() !== "off";
}

/**
 * The modules of the default split's small on-demand shared chunks that can
 * be merged: no entry, nothing a launch loads, under the floor, and importing
 * only startup chunks or other mergeable chunks (checked to a fixed point).
 */
export function mergeableSmallModules(
  reference: StartupReference,
  floor: number = LAZY_CHUNK_FLOOR,
): Set<string> {
  const startupModules = new Set([...reference.retained.boot, ...reference.retained.renderer]);
  const isStartup = (chunk: ReferenceChunk) => chunk.moduleIds.some((id) => startupModules.has(id));
  const byFile = new Map(reference.chunks.map((chunk) => [chunk.fileName, chunk]));
  const startupFiles = new Set(
    reference.chunks.filter((chunk) => chunk.isEntry || isStartup(chunk)).map((c) => c.fileName),
  );
  const candidates = new Set(
    reference.chunks
      .filter(
        (chunk) =>
          !chunk.isEntry &&
          !chunk.isDynamicEntry &&
          chunk.size < floor &&
          !isStartup(chunk) &&
          chunk.moduleIds.length > 0,
      )
      .map((chunk) => chunk.fileName),
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const fileName of Array.from(candidates)) {
      const chunk = byFile.get(fileName)!;
      if (chunk.imports.every((file) => startupFiles.has(file) || candidates.has(file))) continue;
      candidates.delete(fileName);
      changed = true;
    }
  }
  return new Set([...candidates].flatMap((fileName) => byFile.get(fileName)!.moduleIds));
}

export function lazyChunksPlugin(options: {
  enabled?: boolean;
  reference: () => StartupReference | undefined;
}): Plugin {
  const enabled = options.enabled ?? lazyChunkGroupsEnabled();
  let small: ReadonlySet<string> = new Set();
  return {
    name: "orkestrator-lazy-chunks",
    apply: "build",
    buildStart() {
      small = new Set();
    },
    outputOptions(output) {
      if (!enabled) return;
      const splitting = typeof output.codeSplitting === "object" ? output.codeSplitting : undefined;
      // Read once chunking starts: the startup plugin makes its reference in
      // `buildStart`, before any group test runs.
      const plan = () => {
        const reference = options.reference();
        if (reference && small.size === 0) small = mergeableSmallModules(reference);
        return reference;
      };
      return {
        ...output,
        codeSplitting: {
          ...splitting,
          groups: [
            ...(splitting?.groups ?? []),
            {
              name: "monaco-languages",
              priority: 3,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && MONACO_LANGUAGES.test(id),
            },
            {
              name: "lazy-small-vendor",
              priority: 2,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && small.has(id) && NODE_MODULES.test(id),
            },
            {
              name: "lazy-small-app",
              priority: 1,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && small.has(id) && !NODE_MODULES.test(id),
            },
          ],
        },
      };
    },
  };
}
