import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, screen, within } from "@testing-library/react";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { FileNode } from "@/lib/backend";
import { filesPanelStore } from "@/stores";
import { appCommandStore } from "@/test/app-command-store";
import { setFilesPanelTestState } from "@/test/files-panel-state";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { FileTreeList } from "./FileTreeList";

// The view's position is measured in `e2e/FilesLongFolder.spec.ts`; nothing is
// laid out here, so the list draws what it draws before the first measurement.

const FILES = 5_000;
const longFolder: FileNode = {
  name: "build",
  path: "build",
  isDirectory: true,
  children: Array.from({ length: FILES }, (_, index) => ({
    name: `${index}.o`,
    path: `build/${index}.o`,
    isDirectory: false,
  })),
};
const nodes: FileNode[] = [longFolder, { name: "last.md", path: "last.md", isDirectory: false }];

const row = (name: string) => screen.queryByRole("button", { name });
const renderList = (props: { selectedPath?: string } = {}) =>
  renderInAppCommandScope(
    <ScrollArea>
      <FileTreeList nodes={nodes} {...props} />
    </ScrollArea>,
  );

describe("FileTreeList", () => {
  beforeEach(() => setFilesPanelTestState({ expandedFolders: ["build"] }));
  afterEach(cleanup);

  test("draws a part of a long folder, with gaps as tall as the rows left out", () => {
    const { container } = renderList();
    const drawn = screen.getAllByRole("button").length;
    expect(drawn).toBeGreaterThan(10);
    expect(drawn).toBeLessThan(60);
    const gaps = [...container.querySelectorAll<HTMLElement>("[data-file-tree-gap]")].reduce(
      (sum, gap) => sum + Number.parseFloat(gap.style.height),
      0,
    );
    expect(gaps).toBe((FILES + 2 - drawn) * 28);
  });

  test("closing and opening the folder draws the same part again", () => {
    renderList();
    const drawn = screen.getAllByRole("button").length;
    const folder = row("build")!;
    expect(folder.getAttribute("aria-expanded")).toBe("true");
    act(() => folder.click());
    expect(folder.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getAllByRole("button")).toHaveLength(2);
    act(() => folder.click());
    expect(screen.getAllByRole("button")).toHaveLength(drawn);
  });

  test("says where each row stands in its folder, whichever rows are drawn", () => {
    renderList({ selectedPath: "build/4000.o" });
    const place = (name: string) => {
      const item = row(name)!.closest('[role="listitem"]')!;
      return [item.getAttribute("aria-posinset"), item.getAttribute("aria-setsize")];
    };
    expect(place("build")).toEqual(["1", "2"]);
    expect(place("3.o")).toEqual(["4", String(FILES)]);
    expect(place("4000.o")).toEqual(["4001", String(FILES)]);
    // The folder's button names the element that holds its contents.
    const contents = document.getElementById(row("build")!.getAttribute("aria-controls")!)!;
    expect(within(contents).getByRole("list", { name: "build" })).toBeTruthy();
  });

  test("keeps the focused row's neighbours for Tab, and the selected row", () => {
    renderList({ selectedPath: "build/4000.o" });
    expect(row("3999.o") === null).toBe(true);
    act(() => row("4000.o")!.focus());
    expect(row("3999.o")).toBeTruthy();
    expect(row("4001.o")).toBeTruthy();
    expect(row("4002.o") === null).toBe(true);
  });

  test("a folder's notice names its state without drawing more rows", () => {
    renderList();
    act(() => appCommandStore(filesPanelStore).setState({ failedFolders: ["build"] }));
    expect(screen.getByRole("button", { name: "Retry loading build" })).toBeTruthy();
    expect(screen.getAllByRole("button").length).toBeLessThan(60);
  });
});
