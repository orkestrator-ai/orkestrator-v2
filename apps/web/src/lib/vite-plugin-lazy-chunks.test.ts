import { describe, expect, test } from "bun:test";
import {
  LAZY_CHUNK_FLOOR,
  MONACO_LANGUAGES,
  lazyChunkGroupsEnabled,
  mergeableSmallModules,
} from "../../vite-plugin-lazy-chunks";
import type { ReferenceChunk, StartupReference } from "../../vite-plugin-startup-chunks";

function chunk(fileName: string, overrides: Partial<ReferenceChunk> = {}): ReferenceChunk {
  return {
    fileName,
    isEntry: false,
    isDynamicEntry: false,
    imports: [],
    moduleIds: [`/m/${fileName}`],
    size: 1_000,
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

test("the Monaco grammar pattern matches tokenizer definitions only", () => {
  const root = "/n/node_modules/monaco-editor/esm/vs/languages";
  expect(MONACO_LANGUAGES.test(`${root}/definitions/yaml/yaml.js`)).toBe(true);
  expect(MONACO_LANGUAGES.test(`${root}/features/css/cssMode.js`)).toBe(false);
});

test("the groups are on unless the environment turns them off", () => {
  expect(lazyChunkGroupsEnabled({})).toBe(true);
  expect(lazyChunkGroupsEnabled({ ORKESTRATOR_LAZY_CHUNK_GROUPS: " OFF " })).toBe(false);
});
