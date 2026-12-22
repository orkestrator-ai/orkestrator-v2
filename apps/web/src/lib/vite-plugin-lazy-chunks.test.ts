import { describe, expect, test } from "bun:test";
import {
  LAZY_CHUNK_FLOOR,
  LAZY_LIBRARY_FLOOR,
  MONACO_LANGUAGES,
  hostedSmallModules,
  imageViewerModules,
  lazyChunkGroupsEnabled,
  lazyChunksPlugin,
  lazyLibraryChunks,
  mergeableSmallModules,
} from "../../vite-plugin-lazy-chunks";
import type { ReferenceChunk, StartupReference } from "../../vite-plugin-startup-chunks";

function chunk(fileName: string, overrides: Partial<ReferenceChunk> = {}): ReferenceChunk {
  return {
    fileName,
    isEntry: false,
    isDynamicEntry: false,
    facadeModuleId: null,
    imports: [],
    moduleIds: [`/m/${fileName}`],
    size: 1_000,
    moduleSizes: {},
    ...overrides,
  };
}

function reference(chunks: ReferenceChunk[]): StartupReference {
  return {
    retained: { boot: new Set(["/m/boot.js"]), renderer: new Set(["/m/app.js"]) },
    chunks,
  } as StartupReference;
}

describe("mergeableSmallModules", () => {
  test("merges small shared chunks that import only startup code or each other", () => {
    const plan = mergeableSmallModules(
      reference([
        chunk("index.js", { isEntry: true, moduleIds: ["/m/boot.js"] }),
        chunk("app.js", { moduleIds: ["/m/app.js"], size: 400_000 }),
        chunk("icon.js", { imports: ["app.js"] }),
        chunk("helper.js", { imports: ["icon.js", "index.js"] }),
      ]),
    );
    expect([...plan].sort()).toEqual(["/m/helper.js", "/m/icon.js"]);
  });

  test("never merges entries, startup chunks, large chunks or a chunk that pulls in a large one", () => {
    const plan = mergeableSmallModules(
      reference([
        chunk("app.js", { moduleIds: ["/m/app.js", "/m/tiny.js"] }),
        chunk("view.js", { isDynamicEntry: true }),
        chunk("big.js", { size: LAZY_CHUNK_FLOOR }),
        chunk("uses-big.js", { imports: ["big.js"] }),
        chunk("uses-uses-big.js", { imports: ["uses-big.js"] }),
        chunk("uses-view.js", { imports: ["view.js"] }),
        chunk("ok.js"),
      ]),
    );
    expect([...plan]).toEqual(["/m/ok.js"]);
  });
});

describe("hostedSmallModules", () => {
  const large = LAZY_CHUNK_FLOOR * 4;
  const plan = (chunks: ReferenceChunk[]) =>
    Object.fromEntries(hostedSmallModules(reference(chunks)));

  test("merges a small chunk, and one that imports it, into the large chunk they load", () => {
    expect(
      plan([
        chunk("app.js", { moduleIds: ["/m/app.js"] }),
        chunk("library.js", { size: large }),
        chunk("assets/panel-AbCd1234.js", {
          moduleIds: ["/m/panel"],
          size: large,
          imports: ["library.js"],
        }),
        // Everything else it imports is startup code or loaded by the host.
        chunk("a.js", { imports: ["assets/panel-AbCd1234.js", "library.js", "app.js"] }),
        chunk("b.js", { imports: ["a.js"] }),
      ]),
    ).toEqual({ "/m/panel": "panel", "/m/a.js": "panel", "/m/b.js": "panel" });
  });

  test("leaves a chunk alone when merging would load something new or move a boundary", () => {
    expect(
      plan([
        chunk("one.js", { size: large }),
        chunk("two.js", { size: large }),
        chunk("view.js", { size: large, isDynamicEntry: true }),
        chunk("needs-both.js", { imports: ["one.js", "two.js"] }),
        chunk("needs-view.js", { imports: ["view.js"] }),
        chunk("dialog.js", { isDynamicEntry: true, imports: ["one.js"] }),
        // The general small-chunk groups take this one.
        chunk("plain.js"),
      ]),
    ).toEqual({});
  });

  test("never closes a cycle with a host that imports the chunk", () => {
    expect(
      plan([
        chunk("host.js", { size: large, imports: ["loop.js"] }),
        chunk("loop.js", { imports: ["host.js"] }),
      ]),
    ).toEqual({});
  });

  test("keeps hosts with the same base name apart", () => {
    expect(
      plan([
        chunk("assets/hooks-AbCd1234.js", { moduleIds: ["/m/h1"], size: large }),
        chunk("assets/hooks-EfGh5678.js", { moduleIds: ["/m/h2"], size: large }),
        chunk("a.js", { imports: ["assets/hooks-AbCd1234.js"] }),
        chunk("b.js", { imports: ["assets/hooks-EfGh5678.js"] }),
      ]),
    ).toEqual({ "/m/h1": "hooks", "/m/a.js": "hooks", "/m/h2": "hooks-2", "/m/b.js": "hooks-2" });
  });

  test("does not use a chunk another group claims as a host", () => {
    const chunks = reference([
      chunk("viewer.js", { size: large }),
      chunk("a.js", { imports: ["viewer.js"] }),
    ]);
    expect(hostedSmallModules(chunks).size).toBe(2);
    expect(hostedSmallModules(chunks, new Set(), new Set(["/m/viewer.js"])).size).toBe(0);
  });
});

describe("lazyLibraryChunks (ticket 3006)", () => {
  const NM = "/n/node_modules";
  const big = LAZY_LIBRARY_FLOOR;

  test("moves a library out of an on-demand chunk it shares with first-party code", () => {
    const plan = lazyLibraryChunks(
      reference([
        chunk("assets/MarkdownEditorTab-AbCd1234.js", {
          isDynamicEntry: true,
          facadeModuleId: "/m/MarkdownEditorTab.tsx",
          moduleIds: [
            "/m/MarkdownEditorTab.tsx",
            `${NM}/@tiptap/core/index.js`,
            "\0commonjs-helper",
          ],
          moduleSizes: { [`${NM}/@tiptap/core/index.js`]: big - 10, "\0commonjs-helper": 10 },
        }),
      ]),
    );
    expect(Object.fromEntries(plan)).toEqual({
      [`${NM}/@tiptap/core/index.js`]: "MarkdownEditorTab-vendor",
      "\0commonjs-helper": "MarkdownEditorTab-vendor",
    });
  });

  test("leaves small libraries, entry modules, pure chunks, grammars and startup chunks alone", () => {
    const plan = lazyLibraryChunks(
      reference([
        chunk("assets/index-AbCd1234.js", {
          isEntry: true,
          moduleIds: ["/m/index.ts", `${NM}/entry-dependency/index.js`],
          moduleSizes: { [`${NM}/entry-dependency/index.js`]: big },
        }),
        chunk("assets/Small-AbCd1234.js", {
          moduleIds: ["/m/Small.tsx", `${NM}/tiny/index.js`],
          moduleSizes: { [`${NM}/tiny/index.js`]: big - 1 },
        }),
        chunk("assets/mermaid-AbCd1234.js", {
          isDynamicEntry: true,
          facadeModuleId: `${NM}/mermaid/index.js`,
          moduleIds: [`${NM}/mermaid/index.js`, "/m/mermaid-theme.ts"],
          moduleSizes: { [`${NM}/mermaid/index.js`]: big * 10 },
        }),
        chunk("assets/xterm-AbCd1234.js", {
          moduleIds: [`${NM}/@xterm/xterm/index.js`],
          moduleSizes: { [`${NM}/@xterm/xterm/index.js`]: big * 10 },
        }),
        chunk("assets/editor-AbCd1234.js", {
          moduleIds: [
            "/m/editor.ts",
            `${NM}/monaco-editor/esm/vs/languages/definitions/yaml/yaml.js`,
          ],
          moduleSizes: { [`${NM}/monaco-editor/esm/vs/languages/definitions/yaml/yaml.js`]: big },
        }),
        chunk("assets/startup-AbCd1234.js", {
          moduleIds: ["/m/app.js", `${NM}/react/index.js`],
          moduleSizes: { [`${NM}/react/index.js`]: big * 10 },
        }),
      ]),
    );
    expect([...plan]).toEqual([]);
  });
});

test("the Monaco grammar pattern matches tokenizer definitions only", () => {
  const root = "/n/node_modules/monaco-editor/esm/vs/languages";
  expect(MONACO_LANGUAGES.test(`${root}/definitions/yaml/yaml.js`)).toBe(true);
  expect(MONACO_LANGUAGES.test(`${root}/features/css/cssMode.js`)).toBe(false);
});

describe("imageViewerModules", () => {
  const gallery = "/m/components/chat/rich/MediaGallery.tsx";
  const viewer = "/m/components/chat/rich/useImageViewer.tsx";
  const icon = "/n/node_modules/icons/zoom.js";
  const pair = (
    galleryOverrides: Partial<ReferenceChunk> = {},
    viewerOverrides: Partial<ReferenceChunk> = {},
  ) => [
    chunk("gallery.js", { moduleIds: [gallery], imports: ["viewer.js"], ...galleryOverrides }),
    chunk("viewer.js", { moduleIds: [viewer, icon], ...viewerOverrides }),
    chunk("other.js", { moduleIds: ["/m/other.tsx"], imports: ["viewer.js"] }),
  ];

  test("groups the gallery with the viewer it imports, and nothing else", () => {
    expect([...imageViewerModules(reference(pair()))].sort()).toEqual(
      [gallery, viewer, icon].sort(),
    );
  });

  test("matches Windows module paths", () => {
    const winGallery = "C:\\m\\components\\chat\\rich\\MediaGallery.tsx";
    const winViewer = "C:\\m\\components\\chat\\rich\\useImageViewer.tsx";
    const plan = imageViewerModules(
      reference(pair({ moduleIds: [winGallery] }, { moduleIds: [winViewer] })),
    );
    expect([...plan].sort()).toEqual([winGallery, winViewer].sort());
  });

  test("groups nothing when the gallery does not import the viewer chunk", () => {
    expect(imageViewerModules(reference(pair({ imports: [] })))).toEqual(new Set());
    expect(imageViewerModules(reference(pair({ imports: ["other.js"] })))).toEqual(new Set());
  });

  test("groups nothing when either chunk is an entry or a dynamic entry", () => {
    for (const overrides of [{ isEntry: true }, { isDynamicEntry: true }]) {
      expect(imageViewerModules(reference(pair(overrides)))).toEqual(new Set());
      expect(imageViewerModules(reference(pair({}, overrides)))).toEqual(new Set());
    }
  });

  test("groups nothing when either chunk holds startup code", () => {
    for (const retained of ["/m/boot.js", "/m/app.js"]) {
      expect(imageViewerModules(reference(pair({ moduleIds: [gallery, retained] })))).toEqual(
        new Set(),
      );
      expect(imageViewerModules(reference(pair({}, { moduleIds: [viewer, retained] })))).toEqual(
        new Set(),
      );
    }
  });

  test("groups nothing when the gallery or the viewer is absent", () => {
    const [galleryChunk, viewerChunk, other] = pair();
    expect(imageViewerModules(reference([viewerChunk!, other!]))).toEqual(new Set());
    expect(imageViewerModules(reference([{ ...galleryChunk!, imports: [] }, other!]))).toEqual(
      new Set(),
    );
    expect(imageViewerModules(reference([]))).toEqual(new Set());
  });
});

test("the groups are on unless the environment turns them off", () => {
  expect(lazyChunkGroupsEnabled({})).toBe(true);
  expect(lazyChunkGroupsEnabled({ ORKESTRATOR_LAZY_CHUNK_GROUPS: " OFF " })).toBe(false);
});

test("the lazy plugin preserves startup groups and assigns only matching on-demand modules", () => {
  const vendor = "/n/node_modules/icons/index.js";
  const library = "/n/node_modules/editor/index.js";
  const grammar = "/n/node_modules/monaco-editor/esm/vs/languages/definitions/yaml/yaml.js";
  const app = "/m/helper.js";
  let split: StartupReference | undefined;
  const plugin = lazyChunksPlugin({ enabled: true, reference: () => split });
  const outputOptions = plugin.outputOptions as (output: object) => {
    codeSplitting: {
      groups: {
        name: string | ((id: string) => string | null);
        priority: number;
        includeDependenciesRecursively: boolean;
        test: (id: string) => boolean;
      }[];
    };
  };
  const startup = {
    name: "startup-app",
    priority: 10,
    includeDependenciesRecursively: false,
    test: (id: string) => id === "/m/app.js",
  };
  const [preserved, ...groups] = outputOptions({
    codeSplitting: { groups: [startup] },
  }).codeSplitting.groups;
  expect(preserved).toBe(startup);
  expect(groups.map((group) => group.priority)).toEqual([3, 3, 2, 1, 1, 0]);
  expect(groups.every((group) => !group.includeDependenciesRecursively)).toBe(true);

  const matches = (id: string) =>
    groups
      .filter((group) => group.test(id))
      .map(({ name }) => (typeof name === "function" ? name(id) : name));
  expect(matches(grammar)).toEqual([]);
  const gallery = "/m/components/chat/rich/MediaGallery.tsx";
  const viewer = "/m/components/chat/rich/useImageViewer.tsx";
  const icon = "/n/node_modules/icons/zoom.js";
  split = reference([
    chunk("gallery.js", { moduleIds: [gallery], imports: ["viewer.js"] }),
    chunk("viewer.js", { moduleIds: [viewer, icon], size: LAZY_CHUNK_FLOOR + 1 }),
    chunk("icons.js", { moduleIds: [vendor] }),
    chunk("helper.js", { moduleIds: [app] }),
    chunk("grammar.js", { isDynamicEntry: true, moduleIds: [grammar] }),
    chunk("panel.js", { moduleIds: ["/m/Panel.tsx"], size: LAZY_CHUNK_FLOOR }),
    chunk("badge.js", { moduleIds: ["/m/Badge.tsx"], imports: ["panel.js"] }),
    chunk("Editor-AbCd1234.js", {
      isDynamicEntry: true,
      moduleIds: ["/m/Editor.tsx", library],
      moduleSizes: { [library]: LAZY_LIBRARY_FLOOR },
    }),
  ]);
  expect(matches(gallery)).toEqual(["image-viewer"]);
  expect(matches(viewer)).toEqual(["image-viewer"]);
  expect(matches(icon)).toEqual(["image-viewer"]);
  expect(matches(grammar)).toEqual(["monaco-languages"]);
  expect(matches(vendor)).toEqual(["lazy-small-vendor"]);
  expect(matches(app)).toEqual(["lazy-small-app"]);
  expect(matches(library)).toEqual(["Editor-vendor"]);
  expect(matches("/m/Badge.tsx")).toEqual(matches("/m/Panel.tsx"));
  expect(matches("/m/Badge.tsx")).toHaveLength(1);
  expect(matches("/m/app.js")).toEqual([]);
});
