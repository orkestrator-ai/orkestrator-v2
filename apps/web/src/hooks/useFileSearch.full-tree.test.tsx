/**
 * File search (quick open) and @-mentions read the whole bounded tree, never
 * the files panel's expanded-only view (plan item 2005, PL-6c).
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import * as realBackend from "@/lib/backend";
import type { BackendClient } from "@/lib/backend/client";
import { createFilesSessionsApi } from "@/lib/backend/files-sessions";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";

const realBackendSnapshot = { ...realBackend };

// A tree whose only file is two collapsed folders deep.
const wholeTree: realBackend.FileNode[] = [
  {
    name: "src",
    path: "src",
    isDirectory: true,
    children: [
      {
        name: "lib",
        path: "src/lib",
        isDirectory: true,
        children: [
          { name: "deep.ts", path: "src/lib/deep.ts", isDirectory: false, extension: ".ts" },
        ],
      },
    ],
  },
];

const getFileTreeMock = mock(async (_containerId: string) => wholeTree);
const getLocalFileTreeMock = mock(async (_worktreePath: string) => wholeTree);
const getFileTreeSnapshotMock = mock(
  async (_containerId: string, _digest?: string, _options?: realBackend.FileTreeReadOptions) => ({
    unchanged: false,
    digest: "whole",
    value: wholeTree,
  }),
);
const getLocalFileTreeSnapshotMock = mock(
  async (_worktreePath: string, _digest?: string, _options?: realBackend.FileTreeReadOptions) => ({
    unchanged: false,
    digest: "whole",
    value: wholeTree,
  }),
);

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getFileTree: getFileTreeMock,
  getLocalFileTree: getLocalFileTreeMock,
  getFileTreeSnapshot: getFileTreeSnapshotMock,
  getLocalFileTreeSnapshot: getLocalFileTreeSnapshotMock,
}));

const { useFileSearch } = await import("./useFileSearch");

beforeEach(() => {
  cleanup();
  for (const fn of [
    getFileTreeMock,
    getLocalFileTreeMock,
    getFileTreeSnapshotMock,
    getLocalFileTreeSnapshotMock,
  ]) {
    fn.mockClear();
  }
});

afterAll(() => {
  cleanup();
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

const sentExpandedPaths = (calls: unknown[][]) =>
  calls.some((call) => (call[2] as realBackend.FileTreeReadOptions | undefined)?.expandedPaths);

describe("file search and mentions read the whole tree", () => {
  test("quick open finds a file inside collapsed folders", async () => {
    const { result } = renderHookInAppCommandScope(() => useFileSearch("container-1", undefined));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(getFileTreeMock.mock.calls).toEqual([["container-1"]]);
    expect(result.current.searchFiles("deep").map((file) => file.relativePath)).toEqual([
      "src/lib/deep.ts",
    ]);
  });

  test("the composer's @-mention index reads without expandedPaths", async () => {
    const { result } = renderHookInAppCommandScope(() =>
      useFileSearch(undefined, "/worktree-mentions", true, "composer"),
    );
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(getLocalFileTreeSnapshotMock).toHaveBeenCalled();
    expect(sentExpandedPaths(getLocalFileTreeSnapshotMock.mock.calls)).toBe(false);
    await act(async () => undefined);
    expect(result.current.searchFiles("deep").map((file) => file.relativePath)).toEqual([
      "src/lib/deep.ts",
    ]);
  });
});

describe("tree read arguments", () => {
  function api() {
    // A conditional read answers `unchanged`; a bare read the bare tree.
    const invokeRaw = mock(
      async (_command: string, args?: unknown) =>
        (Object.hasOwn(args as object, "knownDigest")
          ? { unchanged: true, digest: "digest" }
          : []) as never,
    );
    return {
      files: createFilesSessionsApi({ invokeRaw } as unknown as BackendClient),
      sent: () => invokeRaw.mock.calls.map((call) => call[1] as Record<string, unknown>),
    };
  }

  test("a read without expandedPaths sends none (the whole tree)", async () => {
    const { files, sent } = api();
    await files.getFileTree("container-1");
    await files.getFileTreeSnapshot("container-1", "digest", { refresh: true });
    await files.getLocalFileTreeSnapshot("/worktree", "digest");
    for (const args of sent()) expect(Object.hasOwn(args, "expandedPaths")).toBe(false);
  });

  test("the panel's read carries its expanded folders", async () => {
    const { files, sent } = api();
    await files.getLocalFileTreeSnapshot("/worktree", "digest", { expandedPaths: ["src"] });
    expect(sent()[0]).toMatchObject({ worktreePath: "/worktree", expandedPaths: ["src"] });
  });
});
