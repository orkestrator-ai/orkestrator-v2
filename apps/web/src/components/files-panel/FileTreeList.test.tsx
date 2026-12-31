import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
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
type ListProps = Partial<ComponentProps<typeof FileTreeList>>;
const list = (props: ListProps = {}) => (
  <ScrollArea>
    <FileTreeList nodes={nodes} {...props} />
  </ScrollArea>
);
const renderList = (props?: ListProps) => renderInAppCommandScope(list(props));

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

  test("lets the neighbours go once the focus leaves the list", () => {
    renderList({ selectedPath: "build/4000.o" });
    act(() => row("4000.o")!.focus());
    expect(row("3999.o")).toBeTruthy();
    act(() => row("4000.o")!.blur());
    expect(row("3999.o") === null).toBe(true);
    expect(row("4000.o")).toBeTruthy();
  });

  test("keeps the files open in tabs, however far down they are", () => {
    renderList({ openPaths: ["build/3000.o", "build/4000.o", "not/listed.o"] });
    expect(row("3000.o")).toBeTruthy();
    expect(row("4000.o")).toBeTruthy();
    expect(screen.getAllByRole("button").length).toBeLessThan(60);
  });

  test("keeps a row while it is dragged, and no longer", () => {
    const { rerender } = renderList({ openPaths: ["build/4000.o"], onMove: () => undefined });
    const start = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(start, "dataTransfer", { value: { setData: () => undefined } });
    fireEvent(row("4000.o")!, start);
    rerender(list({ onMove: () => undefined }));
    expect(row("4000.o")).toBeTruthy();
    fireEvent.dragEnd(row("4000.o")!);
    expect(row("4000.o") === null).toBe(true);
  });

  test("keeps a row while its menu is open, and no longer", async () => {
    const { rerender } = renderList({ openPaths: ["build/4000.o"] });
    fireEvent.contextMenu(row("4000.o")!);
    const item = await screen.findByRole("menuitem", { name: "Copy path" });
    rerender(list());
    // The open menu hides the page behind it from role queries.
    const drawn = () => document.querySelector('[data-file-tree-path="build/4000.o"]');
    expect(drawn() === null).toBe(false);
    fireEvent.keyDown(item, { key: "Escape" });
    await waitFor(() => expect(drawn() === null).toBe(true));
  });

  test("keeps both ends of the list, where Tab enters it", () => {
    // The last row is inside the last folder, and the top level is too long to keep.
    const folder = (name: string): FileNode => ({
      ...longFolder,
      name,
      path: name,
      children: longFolder.children!.map((file) => ({ ...file, path: `${name}/${file.name}` })),
    });
    const files = Array.from({ length: 60 }, (_, index) => ({
      name: `top-${index}.md`,
      path: `top-${index}.md`,
      isDirectory: false,
    }));
    act(() => appCommandStore(filesPanelStore).setState({ expandedFolders: ["a", "z"] }));
    renderList({ nodes: [folder("a"), ...files, folder("z")] });
    expect(row("a")).toBeTruthy();
    expect(row("top-30.md") === null).toBe(true);
    const buttons = screen.getAllByRole("button");
    expect(buttons.at(-1)!.textContent).toBe(`${FILES - 1}.o`);
    expect(buttons.length).toBeLessThan(60);
  });

  test("keeps a short top level, so what follows a long open folder is reachable", () => {
    const after = ["src", "tests", "tools"].map((name) => ({
      name,
      path: name,
      isDirectory: true,
      children: [],
    }));
    renderList({ nodes: [longFolder, ...after] });
    for (const { name } of after) expect(row(name)).toBeTruthy();
  });

  test("a folder's notice names its state without drawing more rows", () => {
    renderList();
    act(() => appCommandStore(filesPanelStore).setState({ failedFolders: ["build"] }));
    expect(screen.getByRole("button", { name: "Retry loading build" })).toBeTruthy();
    expect(screen.getAllByRole("button").length).toBeLessThan(60);
  });
});
