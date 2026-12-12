import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  filesPanelKnownDigest,
  filesPanelViewDigest,
  MAX_FILES_PANEL_DIRECTORIES,
} from "@orkestrator/protocol/files-panel-poll";
import * as backend from "@/lib/backend";
import type { FileNode } from "@/lib/backend";
import { loadFileSubtree } from "@/lib/file-subtree-loads";
import { appCommandScope } from "@/lib/node-scope-slots";
import { filesPanelStore } from "@/stores/filesPanelStore";
import { appCommandStore } from "@/test/app-command-store";
import { pollFilesPanel, resetFilesPanelPollForTests } from "./files-panel-poll";

/**
 * Network-bytes 2014: the All files tick is one request, `unchanged` when
 * nothing moved, carrying the expanded set's digest and its lists only when
 * they changed, and answering a changed directory alone.
 */

const KEY = "env-1\0local";
const tree: FileNode[] = [
  {
    name: "src",
    path: "src",
    isDirectory: true,
    children: [{ name: "deep", path: "src/deep", isDirectory: true, truncated: true }],
  },
];

function seedPanel(): void {
  appCommandStore(filesPanelStore).setState({
    fileSubtreeKey: KEY,
    fileTree: tree,
    fileTreeDigest: { value: "tree-digest", of: tree },
    changes: [],
    changesDigest: null,
    expandedFolders: ["src", "src/deep"],
    fileSubtrees: { "src/deep": { children: [], truncated: false } },
    fileSubtreeDigests: { "src/deep": "deep-1" },
    loadingFolders: [],
    folderLoadTokens: new Map(),
    failedFolders: [],
  });
}

function sinks() {
  const state = () => appCommandStore(filesPanelStore).getState();
  return {
    knownTreeDigest: () =>
      state().fileTreeDigest?.of === state().fileTree ? state().fileTreeDigest?.value : undefined,
    knownChangesDigest: () =>
      state().changesDigest?.of === state().changes ? state().changesDigest?.value : undefined,
    isCurrent: () => true,
    recordView: mock(() => undefined),
    publishFileTree: mock((_key: string, value: FileNode[], digest: string) =>
      state().setFileTree(value, digest),
    ),
    publishChanges: mock(() => undefined),
  };
}

const target = { key: KEY, containerId: null, worktreePath: "/worktree", comparisonRef: "main" };

describe("files panel combined poll", () => {
  beforeEach(() => {
    resetFilesPanelPollForTests(appCommandScope());
    seedPanel();
  });
  afterEach(() => {
    mock.restore();
  });

  test("a quiet tick is one request answered unchanged, with the view sent once", async () => {
    const poll = spyOn(backend, "getFilesPanelSnapshot").mockImplementation(async (request) => ({
      status: "unchanged",
      digest: request.knownDigest ?? "",
    }));
    const handlers = sinks();

    expect(await pollFilesPanel(appCommandScope(), target, handlers)).toBe(true);
    expect(await pollFilesPanel(appCommandScope(), target, handlers)).toBe(true);

    expect(poll).toHaveBeenCalledTimes(2);
    const viewDigest = filesPanelViewDigest(["src", "src/deep"], ["src/deep"]);
    expect(poll.mock.calls[0]![0]).toEqual({
      worktreePath: "/worktree",
      targetBranch: "main",
      viewDigest,
      knownDigest: filesPanelKnownDigest({
        viewDigest,
        tree: "tree-digest",
        status: undefined,
        directories: ["deep-1"],
      }),
      expandedPaths: ["src", "src/deep"],
      directories: ["src/deep"],
    });
    // The second tick names the view by its digest alone.
    expect(poll.mock.calls[1]![0]).not.toHaveProperty("expandedPaths");
    expect(poll.mock.calls[1]![0]).not.toHaveProperty("directories");
    expect(handlers.publishFileTree).not.toHaveBeenCalled();
    expect(handlers.publishChanges).not.toHaveBeenCalled();
  });

  test("expanding a directory sends the new set once", async () => {
    const poll = spyOn(backend, "getFilesPanelSnapshot").mockImplementation(async (request) => ({
      status: "unchanged",
      digest: request.knownDigest ?? "",
    }));
    const handlers = sinks();
    await pollFilesPanel(appCommandScope(), target, handlers);
    appCommandStore(filesPanelStore).setState({ expandedFolders: ["src", "src/deep", "docs"] });
    await pollFilesPanel(appCommandScope(), target, handlers);
    await pollFilesPanel(appCommandScope(), target, handlers);

    expect(poll.mock.calls.map(([request]) => request.expandedPaths)).toEqual([
      ["src", "src/deep"],
      ["docs", "src", "src/deep"],
      undefined,
    ]);
  });

  test("a view the backend forgot is resent in the same tick", async () => {
    let calls = 0;
    const poll = spyOn(backend, "getFilesPanelSnapshot").mockImplementation(async (request) => {
      calls += 1;
      if (calls === 2) return { status: "view-unknown" };
      return { status: "unchanged", digest: request.knownDigest ?? "" };
    });
    await pollFilesPanel(appCommandScope(), target, sinks());
    await pollFilesPanel(appCommandScope(), target, sinks());

    expect(poll).toHaveBeenCalledTimes(3);
    expect(poll.mock.calls[1]![0].directories).toBeUndefined();
    expect(poll.mock.calls[2]![0].directories).toEqual(["src/deep"]);
  });

  test("a change in one directory installs that directory alone", async () => {
    spyOn(backend, "getFilesPanelSnapshot").mockResolvedValue({
      status: "changed",
      digest: "next",
      subtrees: [
        {
          directory: "src/deep",
          digest: "deep-2",
          value: {
            children: [{ name: "new.ts", path: "src/deep/new.ts", isDirectory: false }],
            truncated: false,
          },
        },
      ],
    });
    const handlers = sinks();

    expect(await pollFilesPanel(appCommandScope(), target, handlers)).toBe(true);

    const state = appCommandStore(filesPanelStore).getState();
    expect(state.fileSubtreeDigests["src/deep"]).toBe("deep-2");
    expect(state.fileSubtrees["src/deep"]?.children.map(({ path }) => path)).toEqual([
      "src/deep/new.ts",
    ]);
    expect(handlers.publishFileTree).not.toHaveBeenCalled();
    expect(handlers.publishChanges).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "ignores a stale poll when the direct read completed first: %s",
    async (directFirst) => {
      const response =
        Promise.withResolvers<Awaited<ReturnType<typeof backend.getFilesPanelSnapshot>>>();
      spyOn(backend, "getFilesPanelSnapshot").mockReturnValue(response.promise);
      const scope = appCommandScope();
      const poll = pollFilesPanel(scope, target, sinks());
      const direct = Promise.withResolvers<{
        unchanged: false;
        digest: string;
        value: { children: FileNode[]; truncated: boolean };
      }>();
      const read = loadFileSubtree(scope, KEY, "src/deep", true, () => direct.promise);
      const newest = {
        children: [{ name: "new.ts", path: "src/deep/new.ts", isDirectory: false }],
        truncated: false,
      };
      const finishRead = async () => {
        direct.resolve({ unchanged: false, digest: "direct", value: newest });
        await read;
      };
      if (directFirst) await finishRead();
      response.resolve({
        status: "changed",
        digest: "combined",
        subtrees: [
          { directory: "src/deep", digest: "old", value: { children: [], truncated: false } },
        ],
      });
      await poll;
      if (!directFirst) await finishRead();
      const state = appCommandStore(filesPanelStore).getState();
      expect(state.fileSubtreeDigests["src/deep"]).toBe("direct");
      expect(state.fileSubtrees["src/deep"]).toEqual(newest);
    },
  );

  test("requests independent reads when the grafted directory set exceeds the cap", async () => {
    const poll = spyOn(backend, "getFilesPanelSnapshot");
    const fileTree = Array.from({ length: MAX_FILES_PANEL_DIRECTORIES + 1 }, (_, index) => ({
      name: `dir-${index}`,
      path: `dir-${index}`,
      isDirectory: true,
      truncated: true,
    }));
    appCommandStore(filesPanelStore).setState({
      fileTree,
      expandedFolders: fileTree.map(({ path }) => path),
      fileSubtrees: Object.fromEntries(
        fileTree.map(({ path }) => [path, { children: [], truncated: true }]),
      ),
    });

    expect(await pollFilesPanel(appCommandScope(), target, sinks())).toBe(false);
    expect(poll).not.toHaveBeenCalled();
  });

  test("an older node is asked once, then the panel reads separately", async () => {
    const poll = spyOn(backend, "getFilesPanelSnapshot").mockResolvedValue("unsupported");

    expect(await pollFilesPanel(appCommandScope(), target, sinks())).toBe(false);
    expect(await pollFilesPanel(appCommandScope(), target, sinks())).toBe(false);
    expect(poll).toHaveBeenCalledTimes(1);
  });
});
