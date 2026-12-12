import { describe, expect, test } from "bun:test";
import {
  LAZY_CHUNK_FLOOR,
  LAZY_LIBRARY_FLOOR,
  MONACO_LANGUAGES,
  lazyChunkGroupsEnabled,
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

test("the groups are on unless the environment turns them off", () => {
  expect(lazyChunkGroupsEnabled({})).toBe(true);
  expect(lazyChunkGroupsEnabled({ ORKESTRATOR_LAZY_CHUNK_GROUPS: " OFF " })).toBe(false);
});
