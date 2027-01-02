import type { Plugin } from "vite";
import { WORKSPACE_SHELL_MODULE } from "./vite-plugin-renderer-preload";
import type { ReferenceChunk, StartupReference } from "./vite-plugin-startup-chunks";

/**
 * Network-bytes ticket 2022 (finding A-6). Rolldown's default split gives
 * every distinct set of importers its own chunk, so the on-demand code came
 * out as hundreds of chunks, most under 10 KB and many a single icon, and a
 * lazy view loaded in over a hundred requests. These groups merge them:
 *
 * - `monaco-languages`: Monaco's tokenizer definitions, about eighty grammars
 *   of 1 to 10 KB each, become one chunk that the first file editor loads.
 * - `monaco-language-features`: Monaco's CSS, HTML, JSON and TypeScript support
 *   and the code they share ({@link monacoLanguageFeatureModules}). Each loaded
 *   in two or three requests of its own, next to an editor of several megabytes;
 *   now the first file of any of them loads all in one.
 * - `image-viewer`: the gallery and the shared image controls ship together.
 * - `workspace-shell`: the workspace shell and everything it loads beyond the
 *   startup chunks ({@link workspaceChunkFiles}). A wide window fetches it at
 *   startup, so it must not share a chunk with code that window may never use,
 *   and it is one file, its few libraries included, because the limit on
 *   startup scripts has room for one (`WIDE_STARTUP_CHUNK_LIMIT`).
 *   `lazy-small-workspace` merges the small chunks that import it, which would
 *   otherwise make every view that loads `lazy-small-app` load it.
 * - `lazy-small-vendor` and `lazy-small-app`: the on-demand shared chunks the
 *   default split makes under {@link LAZY_CHUNK_FLOOR}, third-party and
 *   first-party apart, each merged into one chunk. A small chunk joins only
 *   when everything it imports is startup code or another merged chunk, so
 *   loading a merged chunk never pulls in a large on-demand library.
 * - `domain-contracts`: the backend domain contracts under the same floor
 *   ({@link smallContractModules}). Each is an `import()` target that loads with
 *   its domain's first call, too little for a request of its own.
 * - A small shared chunk left out of those because it imports larger on-demand
 *   code folds into the chunk it imports ({@link foldedSmallChunks}), when
 *   that chunk already loads everything else it imports, the merged chunks
 *   above included, so no view gains a request.
 *
 * - `<chunk>-vendor` (network-bytes ticket 3006): where the default split
 *   put a library in the same on-demand chunk as first-party code (Tiptap
 *   in the Markdown editor, xterm in the terminal, xyflow in the graph
 *   designer), the library moves to a chunk of its own, named after that
 *   chunk. Rolldown writes the hashed names a chunk imports into its own
 *   hash, so every release renamed the mixed chunk, and the library's bytes
 *   were downloaded again with it. A library chunk imports only other
 *   third-party chunks, so its name changes only when the library does. One
 *   that imports a library kept in a workspace chunk would not, so it stays
 *   with its first-party code.
 *
 * The plan comes from the startup plugin's default-split reference build
 * (`vite-plugin-startup-chunks.ts`), which already holds every chunk the
 * default split makes, tree-shaken. Startup modules never join: they belong to
 * the startup groups, which also have a higher priority. Entry chunks (every
 * `import()` target and worker) are never merged except the Monaco grammars
 * and language features, the workspace shell and the small domain contracts,
 * so every other lazy boundary is still a chunk of its own.
 *
 * Set `ORKESTRATOR_LAZY_CHUNK_GROUPS=off` to build without them (for
 * measurement). Without the startup reference (startup groups off) the
 * plugin does nothing.
 */

/**
 * On-demand shared chunks smaller than this, in minified bytes, are merged.
 *
 * Several shared chunks sit close to it. It was 10,240 until Vite 8.4's
 * slightly smaller output took the attachment menu, the design frame and the
 * image viewer's modules under that, and every view that loads the merged
 * chunk (Settings among them) downloaded them. When a toolchain update moves
 * the Settings figure, compare the default split's sizes around the floor first.
 */
export const LAZY_CHUNK_FLOOR = 10_000;

export const LAZY_CHUNK_GROUPS_ENV = "ORKESTRATOR_LAZY_CHUNK_GROUPS";

export const LAZY_CHUNK_GROUPS = [
  "monaco-languages",
  "monaco-language-features",
  "image-viewer",
  "workspace-shell",
  "lazy-small-vendor",
  "lazy-small-app",
  "lazy-small-workspace",
  "domain-contracts",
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
/** The module Monaco imports on demand for a language's editor features (`css/cssMode.js`). */
export const MONACO_LANGUAGE_MODE =
  /[\\/]monaco-editor[\\/]esm[\\/]vs[\\/]languages[\\/]features[\\/][^\\/]+[\\/]\w+Mode\.js$/;
/** A backend domain's contract module: its schemas, commands and client definition. */
export const DOMAIN_CONTRACT =
  /[\\/]packages[\\/]protocol[\\/]src[\\/]contract[\\/]domains[\\/][^\\/]+[\\/]index\.ts$/;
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
 * The modules of the small domain contracts that load on demand. A contract
 * joins under the same rule as a small shared chunk: it is under the floor and
 * imports only startup code or what {@link mergeableSmallModules} merges
 * (`small`), so the first call to one domain never downloads a large library
 * another domain needs.
 */
export function smallContractModules(
  reference: StartupReference,
  small: ReadonlySet<string>,
  floor: number = LAZY_CHUNK_FLOOR,
): Set<string> {
  const loaded = new Set([...reference.retained.boot, ...reference.retained.renderer]);
  const byFile = new Map(reference.chunks.map((chunk) => [chunk.fileName, chunk]));
  const isStartup = (chunk: ReferenceChunk) => chunk.moduleIds.some((id) => loaded.has(id));
  const allowed = (file: string) => {
    const chunk = byFile.get(file);
    return (
      !!chunk && (chunk.isEntry || isStartup(chunk) || chunk.moduleIds.every((id) => small.has(id)))
    );
  };
  return new Set(
    reference.chunks
      .filter(
        (chunk) =>
          chunk.isDynamicEntry &&
          !chunk.isEntry &&
          DOMAIN_CONTRACT.test(chunk.facadeModuleId ?? "") &&
          chunk.size < floor &&
          !isStartup(chunk) &&
          chunk.imports.every(allowed),
      )
      .flatMap((chunk) => chunk.moduleIds),
  );
}

/**
 * The modules of Monaco's language features ({@link MONACO_LANGUAGE_MODE}) with
 * the chunks only they import. A chunk the editor itself imports stays out, so
 * opening a file in any other language never downloads these.
 */
export function monacoLanguageFeatureModules(reference: StartupReference): Set<string> {
  const features = new Set(
    reference.chunks.filter(
      (chunk) => chunk.isDynamicEntry && MONACO_LANGUAGE_MODE.test(chunk.facadeModuleId ?? ""),
    ),
  );
  // Until nothing joins: a chunk may be listed before the one that imports it.
  let changed = true;
  while (changed) {
    changed = false;
    for (const chunk of reference.chunks) {
      if (chunk.isEntry || chunk.isDynamicEntry || features.has(chunk)) continue;
      const importers = reference.chunks.filter(({ imports }) => imports.includes(chunk.fileName));
      if (importers.length === 0 || !importers.every((importer) => features.has(importer)))
        continue;
      features.add(chunk);
      changed = true;
    }
  }
  return new Set([...features].flatMap((chunk) => chunk.moduleIds));
}

/** The modules of the workspace groups; empty when the build has no workspace shell. */
export interface WorkspaceModules {
  /** `workspace-shell`. */
  shell: ReadonlySet<string>;
  /** `lazy-small-workspace`. */
  users: ReadonlySet<string>;
}

const NO_WORKSPACE: WorkspaceModules = { shell: new Set(), users: new Set() };

/** The shared chunk a merged module ends up in, by the groups' priorities. */
function mergedGroup(
  id: string,
  viewer: ReadonlySet<string>,
  workspace: WorkspaceModules,
): (typeof LAZY_CHUNK_GROUPS)[number] {
  if (workspace.shell.has(id)) return "workspace-shell";
  if (viewer.has(id)) return "image-viewer";
  if (workspace.users.has(id)) return "lazy-small-workspace";
  return NODE_MODULES.test(id) ? "lazy-small-vendor" : "lazy-small-app";
}

/**
 * The small on-demand shared chunks {@link mergeableSmallModules} leaves out
 * because they import larger on-demand code, folded into a chunk they import.
 *
 * A chunk folds into an import (its host) only when the host's static closure
 * already holds everything else on demand it imports. An import merged into a
 * shared chunk counts as that whole chunk ({@link mergedGroup}), because that is
 * what a view then downloads. Whatever loads the small chunk loads the host
 * anyway, and the host gains no import, so no view makes another request and no
 * cycle can form. A view that loads only the host pays the bytes of every chunk
 * folded into it, each under the floor. A host is never an entry or an
 * `import()` target, so every lazy boundary keeps its chunk; when it folds
 * itself, both go to its own host.
 *
 * Maps each folded chunk's file name to its host's.
 */
export function foldedSmallChunks(
  reference: StartupReference,
  floor: number = LAZY_CHUNK_FLOOR,
  workspace: WorkspaceModules = NO_WORKSPACE,
): Map<string, string> {
  const startupModules = new Set([...reference.retained.boot, ...reference.retained.renderer]);
  const merged = mergeableSmallModules(reference, floor)
    .union(workspace.shell)
    .union(workspace.users);
  const viewer = imageViewerModules(reference);
  // The chunks a fold must account for: those loaded on demand, either kept as
  // they are or merged into one of the shared groups.
  const onDemand = new Map<string, ReferenceChunk>();
  const groupsOf = new Map<string, Set<string>>();
  const groupMembers = new Map<string, ReferenceChunk[]>();
  for (const chunk of reference.chunks) {
    if (chunk.isEntry || chunk.moduleIds.some((id) => startupModules.has(id))) continue;
    if (chunk.moduleIds.length === 0 || !chunk.moduleIds.every((id) => merged.has(id))) {
      onDemand.set(chunk.fileName, chunk);
      continue;
    }
    const groups = new Set(chunk.moduleIds.map((id) => mergedGroup(id, viewer, workspace)));
    groupsOf.set(chunk.fileName, groups);
    for (const group of groups) {
      groupMembers.set(group, [...(groupMembers.get(group) ?? []), chunk]);
    }
  }
  const folds = new Map<string, string>();
  /** What a chunk imports on demand: file names, and the names of merged groups. */
  const importsOf = (chunk: ReferenceChunk) =>
    new Set(
      chunk.imports.flatMap((file) =>
        onDemand.has(file) ? [folds.get(file) ?? file] : [...(groupsOf.get(file) ?? [])],
      ),
    );
  const closureOf = (root: string) => {
    const closure = new Set<string>();
    const pending = [root];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (closure.has(node)) continue;
      closure.add(node);
      const chunks = groupMembers.get(node) ?? [onDemand.get(node)!];
      for (const chunk of chunks) pending.push(...importsOf(chunk));
    }
    return closure;
  };
  const visited = new Set<string>();
  // Imports first, so a chunk sees where each of its imports ended up.
  const visit = (fileName: string) => {
    const chunk = onDemand.get(fileName);
    if (!chunk || visited.has(fileName)) return;
    visited.add(fileName);
    for (const file of chunk.imports) visit(file);
    if (chunk.isDynamicEntry || chunk.size >= floor || chunk.moduleIds.length === 0) return;
    const imports = importsOf(chunk);
    for (const host of imports) {
      // A merged group is never a host, and neither is a lazy boundary.
      if (onDemand.get(host)?.isDynamicEntry !== false) continue;
      const closure = closureOf(host);
      if (closure.has(fileName) || !imports.isSubsetOf(closure)) continue;
      folds.set(fileName, host);
      return;
    }
  };
  for (const fileName of onDemand.keys()) visit(fileName);
  return folds;
}

/**
 * The modules of every host and the chunks folded into it, each mapped to the
 * host's chunk name. Names are unique per host: two hosts whose files share a
 * name would otherwise become one chunk.
 */
export function foldedChunkNames(
  reference: StartupReference,
  workspace?: WorkspaceModules,
): Map<string, string> {
  const byFile = new Map(reference.chunks.map((chunk) => [chunk.fileName, chunk]));
  const names = new Map<string, string>();
  const hostNames = new Map<string, string>();
  const taken = new Set<string>();
  for (const [fileName, host] of foldedSmallChunks(reference, LAZY_CHUNK_FLOOR, workspace)) {
    let name = hostNames.get(host);
    if (!name) {
      const base = chunkName(host);
      name = base;
      for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;
      taken.add(name);
      hostNames.set(host, name);
      for (const id of byFile.get(host)!.moduleIds) names.set(id, name);
    }
    for (const id of byFile.get(fileName)!.moduleIds) names.set(id, name);
  }
  return names;
}

const thirdParty = (id: string) => NODE_MODULES.test(id) || id.startsWith("\0");

/** A reference chunk's name: its file name without directory, hash and extension. */
function chunkName(fileName: string): string {
  return fileName.replace(/^.*\//, "").replace(/-[\w-]{8}\.js$/, "");
}

const renderedBytes = (chunk: ReferenceChunk, ids: readonly string[]) =>
  ids.reduce((sum, id) => sum + (chunk.moduleSizes[id] ?? 0), 0);

/**
 * Third-party modules the default split put in an on-demand chunk together
 * with first-party code, each mapped to the library chunk it moves to:
 * `<chunk>-vendor`, when that part reaches the floor. A chunk's own entry
 * module stays, so every `import()` boundary keeps its chunk.
 *
 * `firstParty` names the modules that ship in the workspace's chunks, which
 * first-party changes rename. A library that imports one of them, directly or
 * through another library that stays, would be renamed as well, so it stays.
 */
export function lazyLibraryChunks(
  reference: StartupReference,
  floor: number = LAZY_LIBRARY_FLOOR,
  firstParty: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const startupModules = new Set([...reference.retained.boot, ...reference.retained.renderer]);
  const plans: { chunk: ReferenceChunk; vendor: string[] }[] = [];
  for (const chunk of reference.chunks) {
    if (chunk.isEntry || chunk.moduleIds.some((id) => startupModules.has(id))) continue;
    const vendor = chunk.moduleIds.filter(
      (id) => thirdParty(id) && id !== chunk.facadeModuleId && !MONACO_LANGUAGES.test(id),
    );
    if (vendor.length === 0 || !chunk.moduleIds.some((id) => !thirdParty(id))) continue;
    if (renderedBytes(chunk, vendor) >= floor) plans.push({ chunk, vendor });
  }
  const stays = new Set(firstParty);
  let changed = true;
  while (changed) {
    changed = false;
    for (const plan of plans) {
      const { chunk, vendor } = plan;
      const moves = vendor.filter(
        (id) => !chunk.moduleImports[id]?.some((imported) => stays.has(imported)),
      );
      if (moves.length === vendor.length) continue;
      plan.vendor = renderedBytes(chunk, moves) < floor ? [] : moves;
      for (const id of vendor) if (!plan.vendor.includes(id)) stays.add(id);
      changed = true;
    }
  }
  const libraries = new Map<string, string>();
  for (const { chunk, vendor } of plans) {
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

/** The on-demand chunks the workspace shell imports statically, itself included. */
export function workspaceChunkFiles(reference: StartupReference): Set<string> {
  const startupModules = new Set([...reference.retained.boot, ...reference.retained.renderer]);
  const byFile = new Map(reference.chunks.map((chunk) => [chunk.fileName, chunk]));
  const files = new Set<string>();
  const pending = reference.chunks
    .filter((chunk) =>
      chunk.facadeModuleId?.replaceAll("\\", "/").endsWith(`/${WORKSPACE_SHELL_MODULE}`),
    )
    .map((chunk) => chunk.fileName);
  while (pending.length > 0) {
    const file = pending.pop()!;
    const chunk = byFile.get(file);
    if (!chunk || files.has(file) || chunk.isEntry) continue;
    if (chunk.moduleIds.some((id) => startupModules.has(id))) continue;
    files.add(file);
    pending.push(...chunk.imports);
  }
  return files;
}

export function lazyChunksPlugin(options: {
  enabled?: boolean;
  reference: () => StartupReference | undefined;
}): Plugin {
  const enabled = options.enabled ?? lazyChunkGroupsEnabled();
  let small: ReadonlySet<string> = new Set();
  let libraries: ReadonlyMap<string, string> = new Map();
  let viewer = new Set<string>();
  let workspace = new Set<string>();
  let usesWorkspace: ReadonlySet<string> = new Set();
  let contracts: ReadonlySet<string> = new Set();
  let languageFeatures: ReadonlySet<string> = new Set();
  let folded: ReadonlyMap<string, string> = new Map();
  let planned = false;
  return {
    name: "orkestrator-lazy-chunks",
    apply: "build",
    buildStart() {
      small = new Set();
      libraries = new Map();
      viewer = new Set();
      workspace = new Set();
      usesWorkspace = new Set();
      contracts = new Set();
      languageFeatures = new Set();
      folded = new Map();
      planned = false;
    },
    outputOptions(output) {
      if (!enabled) return;
      const splitting = typeof output.codeSplitting === "object" ? output.codeSplitting : undefined;
      // Read once chunking starts: the startup plugin makes its reference in
      // `buildStart`, before any group test runs.
      const plan = () => {
        const reported = options.reference();
        if (reported && !planned) {
          const workspaceFiles = workspaceChunkFiles(reported);
          // Marked as lazy boundaries, so nothing else merges or folds into them.
          const reference = {
            ...reported,
            chunks: reported.chunks.map((chunk) =>
              workspaceFiles.has(chunk.fileName) ? { ...chunk, isDynamicEntry: true } : chunk,
            ),
          };
          workspace = new Set(
            reference.chunks
              .filter((chunk) => workspaceFiles.has(chunk.fileName))
              .flatMap((chunk) => chunk.moduleIds),
          );
          small = mergeableSmallModules(reference);
          contracts = smallContractModules(reference, small);
          languageFeatures = monacoLanguageFeatureModules(reference);
          usesWorkspace = mergeableSmallModules({
            ...reported,
            retained: {
              ...reported.retained,
              renderer: reported.retained.renderer.union(workspace),
            },
          }).difference(small);
          libraries = lazyLibraryChunks(
            reference,
            LAZY_LIBRARY_FLOOR,
            workspace.union(usesWorkspace),
          );
          viewer = imageViewerModules(reference);
          const names = foldedChunkNames(reference, { shell: workspace, users: usesWorkspace });
          // The viewer has a group of its own, so what folds into it joins there.
          const viewerNames = new Set([...viewer].map((id) => names.get(id)));
          for (const [id, name] of Array.from(names)) {
            if (!viewerNames.has(name)) continue;
            viewer.add(id);
            names.delete(id);
          }
          folded = names;
          planned = true;
        }
        return reported;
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
              name: "monaco-language-features",
              priority: 3,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && languageFeatures.has(id),
            },
            {
              name: "image-viewer",
              priority: 3,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && viewer.has(id),
            },
            {
              name: "workspace-shell",
              priority: 4,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && workspace.has(id),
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
              name: "lazy-small-workspace",
              priority: 1,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && usesWorkspace.has(id),
            },
            {
              name: "domain-contracts",
              priority: 1,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && contracts.has(id),
            },
            {
              name: (id: string) => libraries.get(id) ?? null,
              priority: 1,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && libraries.has(id),
            },
            {
              // Below the library group: a host's library keeps its own chunk.
              name: (id: string) => folded.get(id) ?? null,
              priority: 0,
              includeDependenciesRecursively: false,
              test: (id: string) => !!plan() && folded.has(id),
            },
          ],
        },
      };
    },
  };
}
