import { describe, expect, test } from "bun:test";
import {
  DOMAIN_CONTRACT,
  LAZY_CHUNK_FLOOR,
  LAZY_LIBRARY_FLOOR,
  MONACO_LANGUAGE_MODE,
  MONACO_LANGUAGES,
  foldedChunkNames,
  foldedSmallChunks,
  imageViewerModules,
  lazyChunkGroupsEnabled,
  lazyChunksPlugin,
  lazyLibraryChunks,
  mergeableSmallModules,
  monacoLanguageFeatureModules,
  smallContractModules,
  workspaceChunkFiles,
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
    moduleImports: {},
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

describe("foldedSmallChunks", () => {
  const big = (fileName: string, overrides: Partial<ReferenceChunk> = {}) =>
    chunk(fileName, { size: 50_000, ...overrides });
  const folds = (chunks: ReferenceChunk[]) =>
    Object.fromEntries(foldedSmallChunks(reference(chunks)));

  test("folds a small chunk into the import whose closure holds its other imports", () => {
    expect(
      folds([
        chunk("app.js", { moduleIds: ["/m/app.js"], size: 400_000 }),
        chunk("icon.js"),
        big("library.js"),
        big("message.js", { imports: ["library.js", "icon.js"] }),
        // Startup code never stands in the way, nor a merged chunk the host loads.
        chunk("question.js", { imports: ["library.js", "message.js", "app.js", "icon.js"] }),
      ]),
    ).toEqual({ "question.js": "message.js" });
  });

  describe("imports merged into a shared chunk", () => {
    /** The output chunks an entry downloads, by the plugin's own plan. */
    const requests = (chunks: ReferenceChunk[], entry: string, folding: boolean) => {
      const plan = reference(chunks);
      const small = mergeableSmallModules(plan);
      const names = folding ? foldedChunkNames(plan) : new Map<string, string>();
      const outputsOf = (file: string) =>
        chunks
          .find((c) => c.fileName === file)!
          .moduleIds.map((id) =>
            small.has(id)
              ? id.includes("/node_modules/")
                ? "lazy-small-vendor"
                : "lazy-small-app"
              : (names.get(id) ?? file).replace(/\.js$/, ""),
          );
      const loaded = new Set<string>();
      const pending = outputsOf(entry);
      while (pending.length > 0) {
        const output = pending.pop()!;
        if (loaded.has(output)) continue;
        loaded.add(output);
        // Loading an output chunk loads what every chunk grouped into it imports.
        for (const c of chunks) {
          if (outputsOf(c.fileName).includes(output)) pending.push(...c.imports.flatMap(outputsOf));
        }
      }
      return [...loaded].sort();
    };
    const vendorIcon = chunk("vendor-icon.js", { moduleIds: ["/n/node_modules/icons/x.js"] });
    const view = (imports: string[]) =>
      big("view.js", { isDynamicEntry: true, imports: ["message.js", ...imports] });

    test("a chunk stays apart when only it needs the merged chunk", () => {
      const chunks = [
        chunk("icon.js"),
        big("message.js"),
        chunk("question.js", { imports: ["message.js", "icon.js"] }),
        view([]),
      ];
      expect(folds(chunks)).toEqual({});
      expect(requests(chunks, "view.js", true)).toEqual(["message", "view"]);
      expect(requests(chunks, "view.js", true)).toEqual(requests(chunks, "view.js", false));
    });

    test("a chunk folds when its host already loads that merged chunk through another module", () => {
      const chunks = [
        chunk("icon.js"),
        chunk("other-icon.js"),
        big("library.js", { imports: ["other-icon.js"] }),
        big("message.js", { imports: ["library.js"] }),
        chunk("question.js", { imports: ["message.js", "icon.js"] }),
        view([]),
      ];
      expect(folds(chunks)).toEqual({ "question.js": "message.js" });
      expect(requests(chunks, "view.js", true)).toEqual([
        "lazy-small-app",
        "library",
        "message",
        "view",
      ]);
      expect(requests(chunks, "view.js", true)).toEqual(requests(chunks, "view.js", false));
    });

    test("third-party and first-party merged chunks count apart", () => {
      const chunks = [
        chunk("icon.js"),
        vendorIcon,
        big("message.js", { imports: ["icon.js"] }),
        chunk("question.js", { imports: ["message.js", "vendor-icon.js"] }),
        view([]),
      ];
      expect(folds(chunks)).toEqual({});
    });

    test("a merged chunk brings the merged chunks its own modules import", () => {
      const chunks = [
        chunk("icon.js", { imports: ["vendor-icon.js"] }),
        vendorIcon,
        big("message.js", { imports: ["icon.js"] }),
        chunk("question.js", { imports: ["message.js", "vendor-icon.js"] }),
        view([]),
      ];
      expect(folds(chunks)).toEqual({ "question.js": "message.js" });
      expect(requests(chunks, "view.js", true)).toEqual(requests(chunks, "view.js", false));
    });

    test("the image viewer is a chunk of its own, not part of the first-party one", () => {
      const viewer = chunk("viewer.js", { moduleIds: ["/m/chat/rich/useImageViewer.tsx"] });
      const gallery = chunk("gallery.js", {
        moduleIds: ["/m/chat/rich/MediaGallery.tsx"],
        imports: ["viewer.js"],
      });
      const rest = [
        chunk("icon.js"),
        viewer,
        gallery,
        chunk("question.js", { imports: ["message.js", "viewer.js"] }),
      ];
      expect(folds([big("message.js", { imports: ["icon.js"] }), ...rest])).toEqual({});
      expect(folds([big("message.js", { imports: ["gallery.js"] }), ...rest])).toEqual({
        "question.js": "message.js",
      });
    });
  });

  test("counts the workspace's modules as the chunks they are merged into", () => {
    const chunks = [
      chunk("bar.js", { size: 200_000 }),
      chunk("panes.js", { size: 200_000 }),
      chunk("host.js", { size: 50_000, imports: ["bar.js"] }),
      chunk("small.js", { imports: ["host.js", "panes.js"] }),
    ];
    expect(folds(chunks)).toEqual({});
    const shell = new Set(["/m/bar.js", "/m/panes.js"]);
    const grouped = foldedSmallChunks(reference(chunks), LAZY_CHUNK_FLOOR, {
      shell,
      users: new Set(),
    });
    expect(Object.fromEntries(grouped)).toEqual({ "small.js": "host.js" });
  });

  test("follows a host that folds itself", () => {
    expect(
      folds([
        chunk("outer.js", { imports: ["inner.js", "message.js"] }),
        chunk("inner.js", { imports: ["message.js"] }),
        big("message.js"),
      ]),
    ).toEqual({ "inner.js": "message.js", "outer.js": "message.js" });
  });

  test("never makes a host load something new, and never folds or hosts a lazy boundary", () => {
    expect(
      folds([
        big("a.js"),
        big("b.js"),
        // Folding into either import would make its loaders fetch the other.
        chunk("both.js", { imports: ["a.js", "b.js"] }),
        chunk("lazy.js", { isDynamicEntry: true, imports: ["a.js"] }),
        big("view.js", { isDynamicEntry: true }),
        chunk("uses-view.js", { imports: ["view.js"] }),
        big("large.js", { imports: ["a.js"], size: LAZY_CHUNK_FLOOR }),
        // Merged by the small-chunk group instead.
        chunk("icon.js"),
      ]),
    ).toEqual({});
  });

  test("leaves chunks that import each other alone", () => {
    expect(
      folds([
        chunk("one.js", { imports: ["two.js", "library.js"] }),
        big("two.js", { imports: ["one.js"] }),
        big("library.js"),
      ]),
    ).toEqual({});
  });

  test("names each host's chunk after it, and apart from another host of the same name", () => {
    const names = foldedChunkNames(
      reference([
        big("assets/prompts-AbCd1234.js"),
        big("assets/prompts-EfGh5678.js"),
        chunk("assets/one-AbCd1234.js", { imports: ["assets/prompts-AbCd1234.js"] }),
        chunk("assets/two-AbCd1234.js", { imports: ["assets/prompts-EfGh5678.js"] }),
      ]),
    );
    expect(Object.fromEntries(names)).toEqual({
      "/m/assets/prompts-AbCd1234.js": "prompts",
      "/m/assets/one-AbCd1234.js": "prompts",
      "/m/assets/prompts-EfGh5678.js": "prompts-2",
      "/m/assets/two-AbCd1234.js": "prompts-2",
    });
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

  test("keeps a library that imports one from a first-party chunk, and what imports it, in place", () => {
    const plan = lazyLibraryChunks(
      reference([
        // Read before the chunk whose library turns out to stay.
        chunk("assets/Form-AbCd1234.js", {
          moduleIds: ["/m/Form.tsx", `${NM}/form/index.js`, `${NM}/dates/index.js`],
          moduleSizes: { [`${NM}/form/index.js`]: big, [`${NM}/dates/index.js`]: big },
          moduleImports: { [`${NM}/form/index.js`]: [`${NM}/slider/index.js`] },
        }),
        chunk("assets/SettingsPage-AbCd1234.js", {
          moduleIds: ["/m/SettingsPage.tsx", `${NM}/slider/index.js`, `${NM}/icon/index.js`],
          moduleSizes: { [`${NM}/slider/index.js`]: big, [`${NM}/icon/index.js`]: 10 },
          moduleImports: { [`${NM}/slider/index.js`]: [`${NM}/math/index.js`] },
        }),
      ]),
      big,
      new Set([`${NM}/math/index.js`]),
    );
    // What is left of the Settings libraries is under the floor.
    expect(Object.fromEntries(plan)).toEqual({ [`${NM}/dates/index.js`]: "Form-vendor" });
  });
});

test("the Monaco grammar pattern matches tokenizer definitions only", () => {
  const root = "/n/node_modules/monaco-editor/esm/vs/languages";
  expect(MONACO_LANGUAGES.test(`${root}/definitions/yaml/yaml.js`)).toBe(true);
  expect(MONACO_LANGUAGES.test(`${root}/features/css/cssMode.js`)).toBe(false);
});

describe("monacoLanguageFeatureModules", () => {
  const mode = (name: string) =>
    `/n/node_modules/monaco-editor/esm/vs/languages/features/${name}/${name}Mode.js`;
  const language = (name: string, imports: string[]) =>
    chunk(`${name}Mode.js`, {
      isDynamicEntry: true,
      facadeModuleId: mode(name),
      moduleIds: [mode(name)],
      imports,
    });

  test("groups the language features with the chunks only they import", () => {
    const plan = monacoLanguageFeatureModules(
      reference([
        chunk("editor.js", { size: 2_000_000 }),
        chunk("monaco.js", { isDynamicEntry: true, imports: ["editor.js", "theme.js"] }),
        language("css", ["lsp.js", "workers.js", "editor.js", "theme.js"]),
        language("ts", ["workers.js", "editor.js", "monaco.js"]),
        chunk("lsp.js", { size: 27_000, imports: ["editor.js"] }),
        chunk("workers.js", { imports: ["editor.js"] }),
        chunk("theme.js"),
        chunk("unused.js"),
      ]),
    );
    expect([...plan].sort()).toEqual(["/m/lsp.js", "/m/workers.js", mode("css"), mode("ts")]);
  });

  test("follows a chain of chunks only they import, in whatever order the chunks are listed", () => {
    const chunks = [
      chunk("editor.js", { size: 2_000_000, imports: ["theme.js"] }),
      // The editor view: what keeps the editor and its theme out of the group.
      chunk("monaco.js", { isDynamicEntry: true, imports: ["editor.js"] }),
      chunk("helper.js", { imports: ["editor.js"] }),
      chunk("theme.js"),
      chunk("adapter.js", { imports: ["helper.js", "theme.js"] }),
      language("css", ["adapter.js", "editor.js"]),
    ];
    for (const listed of [chunks, chunks.toReversed()]) {
      expect([...monacoLanguageFeatureModules(reference(listed))].sort()).toEqual([
        "/m/adapter.js",
        "/m/helper.js",
        mode("css"),
      ]);
    }
  });

  test("the pattern matches the modules Monaco imports on demand only", () => {
    expect(MONACO_LANGUAGE_MODE.test(mode("css"))).toBe(true);
    expect(MONACO_LANGUAGE_MODE.test(mode("css").replaceAll("/", "\\"))).toBe(true);
    for (const other of ["register", "css.worker", "workerManager"]) {
      expect(MONACO_LANGUAGE_MODE.test(mode("css").replace("cssMode", other)), other).toBe(false);
    }
  });
});

describe("smallContractModules", () => {
  const domain = (name: string) => `/w/packages/protocol/src/contract/domains/${name}/index.ts`;
  const contract = (name: string, overrides: Partial<ReferenceChunk> = {}) =>
    chunk(`${name}.js`, {
      isDynamicEntry: true,
      facadeModuleId: domain(name),
      moduleIds: [domain(name), domain(name).replace("index", "schemas")],
      ...overrides,
    });
  const shared = [
    chunk("app.js", { moduleIds: ["/m/app.js"] }),
    chunk("helper.js", { moduleIds: ["/m/helper.js"] }),
    chunk("library.js", { moduleIds: ["/m/library.js"], size: 90_000 }),
  ];
  const plan = (...contracts: ReferenceChunk[]) => {
    const split = reference([...shared, ...contracts]);
    return [...smallContractModules(split, mergeableSmallModules(split))].sort();
  };

  test("merges whole small contracts that import startup code or merged chunks", () => {
    const mcp = contract("mcp", { imports: ["app.js"] });
    const transcripts = contract("transcripts", { imports: ["app.js", "helper.js"] });
    expect(plan(mcp, transcripts)).toEqual([...mcp.moduleIds, ...transcripts.moduleIds].sort());
  });

  test("leaves a contract apart when it is large or would bring a large chunk with it", () => {
    expect(plan(contract("graphs", { size: LAZY_CHUNK_FLOOR }))).toEqual([]);
    expect(plan(contract("rich", { imports: ["app.js", "library.js"] }))).toEqual([]);
    expect(plan(contract("odd", { imports: ["missing.js"] }))).toEqual([]);
  });

  test("never takes startup code, an entry, a shared chunk or another lazy boundary", () => {
    expect(plan(contract("nodes", { moduleIds: [domain("nodes"), "/m/app.js"] }))).toEqual([]);
    expect(plan(contract("entry", { isEntry: true }))).toEqual([]);
    expect(plan(contract("shared", { isDynamicEntry: false }))).toEqual([]);
    expect(plan(contract("view", { facadeModuleId: "/w/apps/web/src/View.tsx" }))).toEqual([]);
  });

  test("the pattern matches a domain's own contract module only", () => {
    expect(DOMAIN_CONTRACT.test(domain("mcp"))).toBe(true);
    expect(DOMAIN_CONTRACT.test(domain("mcp").replaceAll("/", "\\"))).toBe(true);
    expect(DOMAIN_CONTRACT.test(domain("mcp").replace("index", "schemas"))).toBe(false);
    expect(DOMAIN_CONTRACT.test("/w/packages/protocol/src/contract/client.ts")).toBe(false);
  });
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

test("the workspace's chunks stop at startup code, and are none without its module", () => {
  const facadeModuleId = "C:\\w\\src\\components\\layout\\workspace-shell.ts";
  const chunks = [
    chunk("app.js", { moduleIds: ["/m/app.js"], imports: ["behind-app.js"] }),
    chunk("behind-app.js"),
    chunk("tabs.js", { imports: ["app.js"] }),
  ];
  const shell = chunk("shell.js", { facadeModuleId, isDynamicEntry: true, imports: ["tabs.js"] });
  expect([...workspaceChunkFiles(reference([...chunks, shell]))].sort()).toEqual([
    "shell.js",
    "tabs.js",
  ]);
  expect(workspaceChunkFiles(reference(chunks)).size).toBe(0);
});

test("the groups are on unless the environment turns them off", () => {
  expect(lazyChunkGroupsEnabled({})).toBe(true);
  expect(lazyChunkGroupsEnabled({ ORKESTRATOR_LAZY_CHUNK_GROUPS: " OFF " })).toBe(false);
});

test("the lazy plugin preserves startup groups and assigns only matching on-demand modules", () => {
  const vendor = "/n/node_modules/icons/index.js";
  const library = "/n/node_modules/editor/index.js";
  const grammar = "/n/node_modules/monaco-editor/esm/vs/languages/definitions/yaml/yaml.js";
  const cssMode = "/n/node_modules/monaco-editor/esm/vs/languages/features/css/cssMode.js";
  const app = "/m/helper.js";
  const workspaceEntry = "/w/apps/web/src/components/layout/workspace-shell.ts";
  const contract = "/w/packages/protocol/src/contract/domains/mcp/index.ts";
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
  expect(groups.map((group) => group.priority)).toEqual([3, 3, 3, 4, 2, 1, 1, 1, 1, 0]);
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
    chunk("cssMode.js", { isDynamicEntry: true, facadeModuleId: cssMode, moduleIds: [cssMode] }),
    chunk("mcp.js", {
      isDynamicEntry: true,
      facadeModuleId: contract,
      moduleIds: [contract],
      imports: ["app.js", "helper.js"],
    }),
    chunk("Editor-AbCd1234.js", {
      isDynamicEntry: true,
      moduleIds: ["/m/Editor.tsx", library],
      moduleSizes: { [library]: LAZY_LIBRARY_FLOOR },
    }),
    chunk("message-AbCd1234.js", { moduleIds: ["/m/message.tsx"], size: 50_000 }),
    chunk("question.js", { imports: ["message-AbCd1234.js"], moduleIds: ["/m/question.tsx"] }),
    chunk("video.js", { imports: ["viewer.js"], moduleIds: ["/m/video.ts"] }),
    chunk("workspace-shell.js", {
      isDynamicEntry: true,
      facadeModuleId: workspaceEntry,
      moduleIds: [workspaceEntry, "/m/toolbar.tsx"],
      imports: ["tabs.js", "app.js"],
    }),
    chunk("tabs.js", { moduleIds: ["/m/tabs.tsx", "/n/node_modules/dnd/index.js"] }),
    chunk("app.js", { moduleIds: ["/m/app.js"] }),
    chunk("uses-tabs.js", { imports: ["tabs.js", "helper.js"], moduleIds: ["/m/uses-tabs.ts"] }),
  ]);
  // One file, its entry and libraries included: startup has room for one.
  expect(matches(workspaceEntry)).toEqual(["workspace-shell"]);
  expect(matches("/m/toolbar.tsx")).toEqual(["workspace-shell"]);
  // Small enough to merge, but a wide window's startup must not load the rest.
  expect(matches("/m/tabs.tsx")).toEqual(["workspace-shell"]);
  expect(matches("/n/node_modules/dnd/index.js")).toEqual(["workspace-shell"]);
  // Merged apart, so `lazy-small-app` never brings the workspace with it.
  expect(matches("/m/uses-tabs.ts")).toEqual(["lazy-small-workspace"]);
  expect(matches("/m/message.tsx")).toEqual(["message"]);
  expect(matches("/m/question.tsx")).toEqual(["message"]);
  // What folds into the viewer joins its group rather than a second chunk.
  expect(matches("/m/video.ts")).toEqual(["image-viewer"]);
  expect(matches(gallery)).toEqual(["image-viewer"]);
  expect(matches(viewer)).toEqual(["image-viewer"]);
  expect(matches(icon)).toEqual(["image-viewer"]);
  expect(matches(grammar)).toEqual(["monaco-languages"]);
  expect(matches(cssMode)).toEqual(["monaco-language-features"]);
  expect(matches(vendor)).toEqual(["lazy-small-vendor"]);
  expect(matches(app)).toEqual(["lazy-small-app"]);
  expect(matches(contract)).toEqual(["domain-contracts"]);
  expect(matches(library)).toEqual(["Editor-vendor"]);
  expect(matches("/m/app.js")).toEqual([]);
});
