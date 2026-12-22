import type { Plugin } from "vite";
import type { ReferenceChunk, StartupReference } from "./vite-plugin-startup-chunks";

/**
 * Network-bytes ticket 2022 (finding A-6). Rolldown's default split gives
 * every distinct set of importers its own chunk, so the on-demand code came
 * out as hundreds of chunks, most under 10 KB and many a single icon, and a
 * lazy view loaded in over a hundred requests. These groups merge them:
 *
 * - `monaco-languages`: Monaco's tokenizer definitions, about eighty grammars
 *   of 1 to 10 KB each, become one chunk that the first file editor loads.
 * - `image-viewer`: the gallery and the shared image controls ship together.
 * - `lazy-small-vendor` and `lazy-small-app`: the on-demand shared chunks the
 *   default split makes under {@link LAZY_CHUNK_FLOOR}, third-party and
 *   first-party apart, each merged into one chunk. A small chunk joins only
 *   when everything it imports is startup code or another merged chunk, so
 *   loading a merged chunk never pulls in a large on-demand library.
 *
 * - `<chunk>` (a large shared chunk's own name): a small shared chunk that
 *   cannot join those two, because it imports a large on-demand chunk, joins
 *   that large chunk instead. Whatever loads the small one already loads the
 *   large one, so the merge saves a request and pulls in nothing new.
 *
 * - `<chunk>-vendor` (network-bytes ticket 3006): where the default split
 *   put a library in the same on-demand chunk as first-party code (Tiptap
 *   in the Markdown editor, xterm in the terminal, xyflow in the graph
 *   designer), the library moves to a chunk of its own, named after that
 *   chunk. Rolldown writes the hashed names a chunk imports into its own
 *   hash, so every release renamed the mixed chunk, and the library's bytes
 *   were downloaded again with it. A library chunk imports only other
 *   third-party chunks, so its name changes only when the library does.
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
  "image-viewer",
  "lazy-small-vendor",
  "lazy-small-app",
] as const;

/** Suffix of the chunks `lazyLibraryChunks` names. */
export const LAZY_LIBRARY_SUFFIX = "-vendor";

/**
 * A chunk's third-party part moves out only from this many rendered bytes
 * (before minification): a smaller one costs a request for less than it
 * saves, and would undo the small-chunk merge.
 */
export const LAZY_LIBRARY_FLOOR = 20 * 1024;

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

/**
 * Small shared chunks {@link mergeableSmallModules} leaves out because they
 * import a large on-demand chunk, each merged into that one (the host). Maps
 * the modules of the host and of what joins it to the merged chunk's name.
 *
 * A chunk joins a host only when everything it imports on demand is the host,
 * already merged into it, or loaded by it anyway. So the merged chunk imports
 * nothing the host did not, and no import cycle can appear: every importer of
 * the small chunk already loaded the host through it. Hosts are shared chunks,
 * never an `import()` boundary, nor one that holds a module of `grouped`,
 * which another group already claims.
 */
export function hostedSmallModules(
  reference: StartupReference,
  small: ReadonlySet<string> = mergeableSmallModules(reference),
  grouped: ReadonlySet<string> = imageViewerModules(reference),
  floor: number = LAZY_CHUNK_FLOOR,
): Map<string, string> {
  const startupModules = new Set([...reference.retained.boot, ...reference.retained.renderer]);
  const byFile = new Map(reference.chunks.map((chunk) => [chunk.fileName, chunk]));
  const onDemand = (chunk: ReferenceChunk) =>
    !chunk.isEntry && !chunk.moduleIds.some((id) => startupModules.has(id) || small.has(id));
  const shared = reference.chunks.filter(
    (chunk) => onDemand(chunk) && !chunk.isDynamicEntry && chunk.moduleIds.length > 0,
  );
  /** The on-demand chunks a chunk imports that no other group already covers. */
  const imports = (chunk: ReferenceChunk) =>
    chunk.imports.filter((file) => {
      const imported = byFile.get(file);
      return !imported || onDemand(imported);
    });
  const closure = (chunk: ReferenceChunk) => {
    const reached = new Set<string>();
    const queue = [...chunk.imports];
    for (let file = queue.pop(); file; file = queue.pop()) {
      if (reached.has(file)) continue;
      reached.add(file);
      queue.push(...(byFile.get(file)?.imports ?? []));
    }
    return reached;
  };
  const free = shared.filter((chunk) => !chunk.moduleIds.some((id) => grouped.has(id)));
  const hosts = new Map(
    free
      .filter((chunk) => chunk.size >= floor)
      .map((chunk) => [chunk.fileName, closure(chunk)] as const),
  );
  /** Each merged small chunk's host. */
  const hostOf = new Map<string, string>();
  const candidates = new Set(free.filter((chunk) => chunk.size < floor));
  let changed = true;
  while (changed) {
    changed = false;
    for (const chunk of Array.from(candidates)) {
      const targets = imports(chunk).map((file) => hostOf.get(file) ?? file);
      const host = targets.find((file) => {
        const loaded = hosts.get(file);
        return loaded && targets.every((other) => other === file || loaded.has(other));
      });
      // A chunk its host already imports would close a cycle.
      if (!host || hosts.get(host)!.has(chunk.fileName)) continue;
      hostOf.set(chunk.fileName, host);
      candidates.delete(chunk);
      changed = true;
    }
  }
  const names = new Map<string, string>();
  const taken = new Set<string>(LAZY_CHUNK_GROUPS);
  const merged = new Map<string, string>();
  for (const [file, host] of hostOf) {
    let name = names.get(host);
    if (!name) {
      const base = chunkName(host);
      name = base;
      // Two chunks can share a base name; one group name would join them.
      for (let suffix = 2; taken.has(name); suffix += 1) name = `${base}-${suffix}`;
      taken.add(name);
      names.set(host, name);
      for (const id of byFile.get(host)!.moduleIds) merged.set(id, name);
    }
    for (const id of byFile.get(file)!.moduleIds) merged.set(id, name);
  }
  return merged;
}

const thirdParty = (id: string) => NODE_MODULES.test(id) || id.startsWith("\0");

/** A reference chunk's name: its file name without directory, hash and extension. */
function chunkName(fileName: string): string {
  return fileName.replace(/^.*\//, "").replace(/-[\w-]{8}\.js$/, "");
}

/**
 * Third-party modules the default split put in an on-demand chunk together
 * with first-party code, each mapped to the library chunk it moves to:
 * `<chunk>-vendor`, when that part reaches the floor. A chunk's own entry
 * module stays, so every `import()` boundary keeps its chunk.
 */
export function lazyLibraryChunks(
  reference: StartupReference,
  floor: number = LAZY_LIBRARY_FLOOR,
): Map<string, string> {
  const startupModules = new Set([...reference.retained.boot, ...reference.retained.renderer]);
  const libraries = new Map<string, string>();
  for (const chunk of reference.chunks) {
    if (chunk.isEntry || chunk.moduleIds.some((id) => startupModules.has(id))) continue;
    const vendor = chunk.moduleIds.filter(
      (id) => thirdParty(id) && id !== chunk.facadeModuleId && !MONACO_LANGUAGES.test(id),
    );
    if (vendor.length === 0 || !chunk.moduleIds.some((id) => !thirdParty(id))) continue;
    const bytes = vendor.reduce((sum, id) => sum + (chunk.moduleSizes[id] ?? 0), 0);
    if (bytes < floor) continue;
    const name = `${chunkName(chunk.fileName)}${LAZY_LIBRARY_SUFFIX}`;
    for (const id of vendor) libraries.set(id, name);
  }
  return libraries;
}

/**
 * The gallery always loads the viewer. Sharing the viewer with file tabs put
 * it just over the small-chunk floor, leaving the gallery in a separate 5 KB
 * request. Keep the pair together, including their icons, without making
 * unrelated lazy views download them through the general small-chunk group.
 */
export function imageViewerModules(reference: StartupReference): Set<string> {
  const shared = reference.chunks.filter(
    (chunk) =>
      !chunk.isEntry &&
      !chunk.isDynamicEntry &&
      !chunk.moduleIds.some(
        (id) => reference.retained.boot.has(id) || reference.retained.renderer.has(id),
      ),
  );
  const gallery = shared.find((chunk) =>
    chunk.moduleIds.some((id) => /[\\/]chat[\\/]rich[\\/]MediaGallery\.tsx$/.test(id)),
  );
  const viewer = shared.find((chunk) =>
    chunk.moduleIds.some((id) => /[\\/]chat[\\/]rich[\\/]useImageViewer\.tsx$/.test(id)),
  );
  if (!gallery || !viewer || !gallery.imports.includes(viewer.fileName)) return new Set();
  return new Set([...gallery.moduleIds, ...viewer.moduleIds]);
}

export function lazyChunksPlugin(options: {
  enabled?: boolean;
  reference: () => StartupReference | undefined;
}): Plugin {
  const enabled = options.enabled ?? lazyChunkGroupsEnabled();
  let small: ReadonlySet<string> = new Set();
  let libraries: ReadonlyMap<string, string> = new Map();
  let viewer = new Set<string>();
  let hosted: ReadonlyMap<string, string> = new Map();
  let planned = false;
  return {
    name: "orkestrator-lazy-chunks",
    apply: "build",
    buildStart() {
      small = new Set();
      libraries = new Map();
      viewer = new Set();
      hosted = new Map();
      planned = false;
    },
    outputOptions(output) {
      if (!enabled) return;
      const splitting = typeof output.codeSplitting === "object" ? output.codeSplitting : undefined;
      // Read once chunking starts: the startup plugin makes its reference in
      // `buildStart`, before any group test runs.
      const plan = () => {
        const reference = options.reference();
        if (reference && !planned) {
          small = mergeableSmallModules(reference);
          libraries = lazyLibraryChunks(reference);
          viewer = imageViewerModules(reference);
          hosted = hostedSmallModules(reference, small, viewer);
          planned = true;
        }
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
              name: "image-viewer",
              priority: 3,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && viewer.has(id),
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
            {
              name: (id: string) => libraries.get(id) ?? null,
              priority: 1,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && libraries.has(id),
            },
            {
              // Below the library groups, so a host's libraries still move out.
              name: (id: string) => hosted.get(id) ?? null,
              priority: 0,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && hosted.has(id),
            },
          ],
        },
      };
    },
  };
}
