import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesPanelViewDigest } from "@orkestrator/protocol/files-panel-poll";
import type { CommandContext } from "./context.js";
import {
  answerFilesPanelPoll,
  BoundedDigestCache,
  resetFilesPanelPollCaches,
} from "./files-panel-poll.js";

/**
 * Network-bytes 2014: one poll reads the tree, the status and each grafted
 * directory, answers `unchanged` when the panel holds all of them, and sends
 * only the parts that differ from the answer it last gave.
 */

let root: string;
let reads: { tree: number; list: number };
let treeValue: unknown[];
let listDigest: string;

function context(): CommandContext {
  return {
    runtime: {
      diffStats: {
        service: {
          readTree: async () => {
            reads.tree += 1;
            return { tree: treeValue, view: undefined };
          },
          readFileList: async () => {
            reads.list += 1;
            return { changes: [], digest: listDigest, view: undefined };
          },
        },
      },
    },
  } as unknown as CommandContext;
}

function digestOf(answer: Awaited<ReturnType<typeof answerFilesPanelPoll>>): string {
  if (answer.status === "view-unknown") throw new Error("expected a digest");
  return answer.digest;
}

const expandedPaths = ["src"];
const directories = ["src/deep"];
const viewDigest = filesPanelViewDigest(expandedPaths, directories);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "files-panel-poll-"));
  await mkdir(join(root, "src", "deep"), { recursive: true });
  await writeFile(join(root, "src", "deep", "a.ts"), "a");
  reads = { tree: 0, list: 0 };
  treeValue = [{ name: "src", path: "src", isDirectory: true, children: [] }];
  listDigest = "status-1";
});

afterEach(async () => {
  resetFilesPanelPollCaches();
  await rm(root, { recursive: true, force: true });
});

describe("get_files_panel_snapshot", () => {
  test("a first poll answers every part, and its digest then answers unchanged", async () => {
    const first = await answerFilesPanelPoll(
      { worktreePath: root, targetBranch: "main", viewDigest, expandedPaths, directories },
      context(),
    );
    if (first.status !== "changed") throw new Error(`expected changed, got ${first.status}`);
    expect(first.tree?.value).toEqual(treeValue as never);
    expect(first.changes?.digest).toBe("status-1");
    expect(first.subtrees?.map(({ directory }) => directory)).toEqual(["src/deep"]);
    expect(first.subtrees?.[0]?.value.children.map(({ path }) => path)).toEqual(["src/deep/a.ts"]);

    // The view is remembered: the digest alone names it.
    const second = await answerFilesPanelPoll(
      { worktreePath: root, targetBranch: "main", viewDigest, knownDigest: first.digest },
      context(),
    );
    expect(second).toEqual({ status: "unchanged", digest: first.digest });
  });

  test("a view the backend does not hold is answered view-unknown without reading", async () => {
    const answer = await answerFilesPanelPoll(
      { worktreePath: root, targetBranch: "main", viewDigest: "never-sent" },
      context(),
    );
    expect(answer).toEqual({ status: "view-unknown" });
    expect(reads).toEqual({ tree: 0, list: 0 });
  });

  test("a change in one directory answers that directory alone", async () => {
    const first = await answerFilesPanelPoll(
      { worktreePath: root, targetBranch: "main", viewDigest, expandedPaths, directories },
      context(),
    );
    await writeFile(join(root, "src", "deep", "b.ts"), "b");

    const next = await answerFilesPanelPoll(
      { worktreePath: root, targetBranch: "main", viewDigest, knownDigest: digestOf(first) },
      context(),
    );
    if (next.status !== "changed") throw new Error(`expected changed, got ${next.status}`);
    expect(next.tree).toBeUndefined();
    expect(next.changes).toBeUndefined();
    expect(next.subtrees?.map(({ directory }) => directory)).toEqual(["src/deep"]);
    expect(next.subtrees?.[0]?.value.children.map(({ path }) => path)).toEqual([
      "src/deep/a.ts",
      "src/deep/b.ts",
    ]);
  });

  test("a status change answers the status alone", async () => {
    const first = await answerFilesPanelPoll(
      { worktreePath: root, targetBranch: "main", viewDigest, expandedPaths, directories },
      context(),
    );
    listDigest = "status-2";
    const next = await answerFilesPanelPoll(
      { worktreePath: root, targetBranch: "main", viewDigest, knownDigest: digestOf(first) },
      context(),
    );
    if (next.status !== "changed") throw new Error(`expected changed, got ${next.status}`);
    expect(next.changes?.digest).toBe("status-2");
    expect(next.tree).toBeUndefined();
    expect(next.subtrees).toBeUndefined();
  });

  test("a directory that cannot be read is named, not dropped", async () => {
    const answer = await answerFilesPanelPoll(
      {
        worktreePath: root,
        targetBranch: "main",
        viewDigest: "client-claim",
        expandedPaths,
        directories: ["missing", "../escape"],
      },
      context(),
    );
    if (answer.status !== "changed") throw new Error(`expected changed, got ${answer.status}`);
    expect(answer.failedDirectories).toEqual(["missing", "../escape"]);
  });

  test("a poll names exactly one workspace", async () => {
    await expect(
      answerFilesPanelPoll(
        { containerId: "c", worktreePath: root, targetBranch: "main", viewDigest },
        context(),
      ),
    ).rejects.toThrow("exactly one");
  });
});

describe("BoundedDigestCache", () => {
  test("drops the least recently used entry past its count bound", () => {
    const cache = new BoundedDigestCache<number>(2, 1_000);
    cache.set("a", 1, 10);
    cache.set("b", 2, 10);
    cache.get("a");
    cache.set("c", 3, 10);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.size).toBe(2);
  });

  test("drops entries past its byte bound and refuses one too large to keep", () => {
    const cache = new BoundedDigestCache<number>(10, 100);
    cache.set("huge", 0, 26);
    expect(cache.size).toBe(0);
    for (const key of ["a", "b", "c", "d", "e"]) cache.set(key, 1, 25);
    expect(cache.size).toBe(4);
    expect(cache.get("a")).toBeUndefined();
  });
});
