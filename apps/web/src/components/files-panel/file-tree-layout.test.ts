import { describe, expect, test } from "bun:test";
import type { FileNode } from "@/lib/backend";
import { layoutFileTree, visibleRowShift } from "./file-tree-layout";

const file = (path: string): FileNode => ({
  name: path.split("/").at(-1)!,
  path,
  isDirectory: false,
});
const folder = (path: string, children: FileNode[], truncated?: boolean): FileNode => ({
  name: path.split("/").at(-1)!,
  path,
  isDirectory: true,
  children,
  truncated,
});

function layout(
  nodes: FileNode[],
  expandedFolders: string[],
  {
    loadingFolders = [],
    failedFolders = [],
    noticeHeights = new Map(),
  }: {
    loadingFolders?: string[];
    failedFolders?: string[];
    noticeHeights?: Map<string, number>;
  } = {},
) {
  return layoutFileTree(
    nodes,
    { expandedFolders, loadingFolders, failedFolders },
    { rowHeight: 10, noticeHeight: 8, noticeHeights },
  );
}

describe("layoutFileTree", () => {
  const nodes = [
    folder("a", [folder("a/b", [file("a/b/x")], true), file("a/y")]),
    folder("closed", [file("closed/z")]),
    file("last"),
  ];

  test("places open folders' contents and leaves closed ones out", () => {
    const { order, rows } = layout(nodes, ["a", "a/b"]);
    expect(order.map(({ item, depth, index, top }) => [item.path, depth, index, top])).toEqual([
      ["a", 0, 0, 0],
      ["a/b", 1, 1, 10],
      // The notice of `a/b` comes before its contents.
      ["a/b/x", 2, 2, 28],
      ["a/y", 1, 3, 38],
      ["closed", 0, 4, 48],
      ["last", 0, 5, 58],
    ]);
    expect(rows.map(({ height }) => height)).toEqual([48, 10, 10]);
    expect(rows[1]!.children).toBeNull();
  });

  test("loading comes before failed, failed before truncated, and a measured height wins", () => {
    const notice = (options: Parameters<typeof layout>[2]) => {
      const row = layout(nodes, ["a", "a/b"], options).byPath.get("a/b")!;
      return [row.notice, row.noticeHeight];
    };
    expect(notice({})).toEqual(["truncated", 8]);
    expect(notice({ failedFolders: ["a/b"] })).toEqual(["failed", 8]);
    expect(notice({ failedFolders: ["a/b"], loadingFolders: ["a/b"] })).toEqual(["loading", 8]);
    expect(notice({ noticeHeights: new Map([["a/b", 24]]) })).toEqual(["truncated", 24]);
    expect(layout(nodes, ["a"]).byPath.get("a/b")!.notice).toBeNull();
  });
});

describe("visibleRowShift", () => {
  const files = (...names: string[]) => layout(names.map(file), []);

  test("follows the first visible row when rows above it come or go", () => {
    const visible = { top: 25, bottom: 45 };
    expect(
      visibleRowShift(files("b", "c", "d", "e"), files("a", "b", "c", "d", "e"), visible),
    ).toBe(10);
    expect(visibleRowShift(files("b", "c", "d", "e"), files("c", "d", "e"), visible)).toBe(-10);
  });

  test("rows below the view do not count", () => {
    const visible = { top: 0, bottom: 20 };
    expect(visibleRowShift(files("a", "b", "z"), files("a", "b", "y", "z"), visible)).toBe(0);
  });

  test("the next listed row stands in for one that is gone, or nothing does", () => {
    const visible = { top: 10, bottom: 30 };
    expect(visibleRowShift(files("a", "b", "c", "d"), files("a", "c", "d"), visible)).toBe(-10);
    expect(visibleRowShift(files("a", "b", "c", "d"), files("a", "d"), visible)).toBe(0);
  });

  test("a folder that opens at the top of the view stays there", () => {
    const nodes = [file("a"), folder("b", [file("b/x"), file("b/y")]), file("c")];
    const visible = { top: 12, bottom: 40 };
    expect(visibleRowShift(layout(nodes, []), layout(nodes, ["b"]), visible)).toBe(0);
  });
});
