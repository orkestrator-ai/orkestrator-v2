/**
 * The files panel's tree read (plan item 2005, PL-6c): with `expandedPaths`
 * the root level plus the expanded directories, every other directory an
 * unloaded (`truncated`) node; without it the whole bounded tree, unchanged.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { Result } from "effect";
import { decodeCommandArgs } from "@orkestrator/protocol/contract/command";
import {
  getFileTreeCommand,
  getLocalFileTreeCommand,
  MAX_FILE_TREE_EXPANDED_PATHS,
} from "@orkestrator/protocol/contract/domains/files";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandContext } from "../src/core/commands/context";
import {
  CONTAINER_FILE_TREE_LISTER,
  parseContainerFileSubtree,
  pruneFileTreeToExpanded,
  type FileTreeNode,
} from "../src/core/commands/files";
import { createCommandRegistry } from "../src/core/commands/registry";
import { BackendRuntime } from "../src/core/backend-runtime";

const tempDirs: string[] = [];
const runtimes: BackendRuntime[] = [];

function createContext(): CommandContext {
  const context = {
    appRoot: "",
    resourceRoot: "",
    emit: mock(() => undefined),
    storage: {
      getEnvironment: mock(async () => null),
      loadEnvironments: mock(async () => []),
      getDataDir: () => os.tmpdir(),
    },
  } as unknown as CommandContext;
  context.runtime = new BackendRuntime({ emit: (event, payload) => context.emit(event, payload) });
  runtimes.push(context.runtime);
  return context;
}

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) runtime.shutdown();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-tree-expanded-"));
  tempDirs.push(root);
  for (const dir of ["src/lib/deep", "src/app", "docs", "empty"]) {
    await fs.mkdir(path.join(root, dir), { recursive: true });
  }
  for (const file of [
    "README.md",
    "src/index.ts",
    "src/lib/util.ts",
    "src/lib/deep/inner.ts",
    "src/app/main.ts",
    "docs/guide.md",
  ]) {
    await fs.writeFile(path.join(root, file), "");
  }
  return root;
}

const dir = (name: string, filePath: string, children: unknown[] = [], truncated = false) => ({
  name,
  path: filePath,
  isDirectory: true,
  children,
  ...(truncated ? { truncated: true } : {}),
});
const file = (name: string, filePath: string) => ({
  name,
  path: filePath,
  isDirectory: false,
  extension: path.extname(name),
});
const unloaded = (name: string, filePath: string) => dir(name, filePath, [], true);

describe("pruneFileTreeToExpanded", () => {
  const tree: FileTreeNode[] = [
    dir("a", "a", [dir("b", "a/b", [file("x.ts", "a/b/x.ts")]), file("y.ts", "a/y.ts")]),
    dir("c", "c", [file("z.ts", "c/z.ts")]),
    dir("big", "big", [file("1.ts", "big/1.ts")], true),
    file("root.ts", "root.ts"),
  ] as FileTreeNode[];

  test("keeps the root level and only the expanded directories' contents", () => {
    expect(pruneFileTreeToExpanded(tree, new Set(["a"]))).toEqual([
      dir("a", "a", [unloaded("b", "a/b"), file("y.ts", "a/y.ts")]),
      unloaded("c", "c"),
      unloaded("big", "big"),
      file("root.ts", "root.ts"),
    ] as FileTreeNode[]);
  });

  test("skips an expanded directory under a collapsed one and keeps walk truncation", () => {
    expect(pruneFileTreeToExpanded(tree, new Set(["a/b", "big"]))).toEqual([
      unloaded("a", "a"),
      unloaded("c", "c"),
      dir("big", "big", [file("1.ts", "big/1.ts")], true),
      file("root.ts", "root.ts"),
    ] as FileTreeNode[]);
  });

  test("leaves the input tree untouched", () => {
    const before = JSON.stringify(tree);
    pruneFileTreeToExpanded(tree, new Set());
    expect(JSON.stringify(tree)).toBe(before);
  });
});

describe("get_local_file_tree with expandedPaths", () => {
  test("without the argument the answer is the whole bounded tree, as before", async () => {
    const root = await workspace();
    const commands = createCommandRegistry();
    const context = createContext();
    const tree = await commands.get("get_local_file_tree")?.({ worktreePath: root }, context);
    expect(tree).toEqual([
      dir("docs", "docs", [file("guide.md", "docs/guide.md")]),
      dir("empty", "empty"),
      dir("src", "src", [
        dir("app", "src/app", [file("main.ts", "src/app/main.ts")]),
        dir("lib", "src/lib", [
          dir("deep", "src/lib/deep", [file("inner.ts", "src/lib/deep/inner.ts")]),
          file("util.ts", "src/lib/util.ts"),
        ]),
        file("index.ts", "src/index.ts"),
      ]),
      file("README.md", "README.md"),
    ]);
    // The conditional answer keeps the whole tree's digest.
    const conditional = (await commands.get("get_local_file_tree")?.(
      { worktreePath: root, knownDigest: "" },
      context,
    )) as { digest: string; value: unknown };
    expect(conditional.value).toEqual(tree);
  });

  test("with the argument the answer is the root plus the expanded directories", async () => {
    const root = await workspace();
    const commands = createCommandRegistry();
    const context = createContext();
    expect(
      await commands.get("get_local_file_tree")?.(
        { worktreePath: root, expandedPaths: ["src", "src/lib/deep", "missing"] },
        context,
      ),
    ).toEqual([
      unloaded("docs", "docs"),
      unloaded("empty", "empty"),
      dir("src", "src", [
        unloaded("app", "src/app"),
        // `src/lib/deep` is expanded but `src/lib` is not: nothing is shown.
        unloaded("lib", "src/lib"),
        file("index.ts", "src/index.ts"),
      ]),
      file("README.md", "README.md"),
    ]);
    expect(
      await commands.get("get_local_file_tree")?.(
        { worktreePath: root, expandedPaths: [] },
        context,
      ),
    ).toEqual([
      unloaded("docs", "docs"),
      unloaded("empty", "empty"),
      unloaded("src", "src"),
      file("README.md", "README.md"),
    ]);
  });

  test("a change inside a collapsed directory answers unchanged; a visible one does not", async () => {
    const root = await workspace();
    const commands = createCommandRegistry();
    const context = createContext();
    const read = async (knownDigest: string) =>
      (await commands.get("get_local_file_tree")?.(
        { worktreePath: root, knownDigest, expandedPaths: ["src"], refresh: true },
        context,
      )) as { unchanged: boolean; digest: string; value?: FileTreeNode[] };
    const first = await read("");
    expect(first.unchanged).toBe(false);
    expect(first.value?.find((node) => node.path === "src")?.children).toHaveLength(3);

    await fs.writeFile(path.join(root, "docs", "added.md"), "");
    await fs.writeFile(path.join(root, "src", "lib", "added.ts"), "");
    const hidden = await read(first.digest);
    expect(hidden).toMatchObject({ unchanged: true, digest: first.digest });
    expect(hidden.value).toBeUndefined();

    await fs.writeFile(path.join(root, "src", "added.ts"), "");
    const shown = await read(first.digest);
    expect(shown.unchanged).toBe(false);
    expect(shown.value?.find((node) => node.path === "src")?.children).toHaveLength(4);
  });
});

test.each(["local", "container lister"])(
  "%s expansion returns only one directory level",
  async (target) => {
    const root = await workspace();
    const context = createContext();
    const commands = createCommandRegistry();
    const expand = async (directory: string) => {
      if (target === "local") {
        return commands.get("get_local_file_subtree")!(
          { worktreePath: root, directory, directChildren: true },
          context,
        );
      }
      const process = Bun.spawn([
        "node",
        "-e",
        CONTAINER_FILE_TREE_LISTER,
        "--",
        root,
        "100",
        directory,
        "[]",
        "direct",
      ]);
      const listing = await new Response(process.stdout).text();
      expect(await process.exited).toBe(0);
      return parseContainerFileSubtree(listing, directory);
    };
    expect(await expand("src")).toEqual({
      children: [
        unloaded("app", "src/app"),
        unloaded("lib", "src/lib"),
        file("index.ts", "src/index.ts"),
      ],
      truncated: false,
    });
    expect(await expand("src/lib")).toEqual({
      children: [unloaded("deep", "src/lib/deep"), file("util.ts", "src/lib/util.ts")],
      truncated: false,
    });
  },
);

describe("expandedPaths contract", () => {
  test("is an optional, bounded string list on both tree reads", () => {
    for (const def of [getFileTreeCommand, getLocalFileTreeCommand]) {
      const base = def === getFileTreeCommand ? { containerId: "c" } : { worktreePath: "/w" };
      expect(Result.isSuccess(decodeCommandArgs(def, base))).toBe(true);
      expect(Result.isSuccess(decodeCommandArgs(def, { ...base, expandedPaths: ["src"] }))).toBe(
        true,
      );
      expect(Result.isFailure(decodeCommandArgs(def, { ...base, expandedPaths: "src" }))).toBe(
        true,
      );
      const tooMany = Array.from({ length: MAX_FILE_TREE_EXPANDED_PATHS + 1 }, (_, i) => `d${i}`);
      expect(Result.isFailure(decodeCommandArgs(def, { ...base, expandedPaths: tooMany }))).toBe(
        true,
      );
    }
  });
});
