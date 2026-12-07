import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { requestAppShortcut } from "@/lib/app-shortcuts";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { LazyProjectSearchBar, preloadProjectSearch } from "./LazyProjectSearchBar";

// Plan item 2003: the shell ships the search trigger and the ⌘K handler; the
// palette's code loads on the first activation and takes over from there.

const initialChrome = useUIChromeStore.getState();

function renderSearch() {
  return renderInAppCommandScope(
    <div>
      <button type="button">Elsewhere</button>
      <LazyProjectSearchBar
        projects={[]}
        environments={[]}
        onSelectProject={() => undefined}
        onSelectEnvironment={() => undefined}
      />
    </div>,
  );
}

const PALETTE = { name: "Search projects and environments" } as const;

beforeEach(() => {
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  useUIChromeStore.setState(initialChrome, true);
});

describe("LazyProjectSearchBar", () => {
  test("renders the trigger alone until activated", () => {
    renderSearch();
    expect(screen.getByRole("button", PALETTE)).toBeTruthy();
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);
  });

  // Plan item 1001 (LZ-2). Runs before any test here loads the palette's code.
  test("keys typed while the palette loads appear in its field once it mounts", async () => {
    renderSearch();
    screen.getByRole("button", { name: "Elsewhere" }).focus();
    act(() => requestAppShortcut("search-projects"));
    const loading = screen.getByTestId("lazy-dialog-loading");
    expect(document.activeElement).toBe(loading);
    for (const key of ["d", "e", "x", "Backspace", "v"]) {
      fireEvent.keyDown(document.activeElement!, { key });
    }

    await screen.findByRole("dialog", PALETTE);
    const field = screen.getByRole("combobox", PALETTE) as HTMLInputElement;
    expect(field.value).toBe("dev");
    await waitFor(() => expect(document.activeElement).toBe(field));
    // The caret follows what was typed; nothing is selected for replacement.
    expect([field.selectionStart, field.selectionEnd]).toEqual([3, 3]);
  });

  test("a click on the trigger opens the palette, and dismissing returns focus to the trigger", async () => {
    renderSearch();
    const trigger = screen.getByTestId("project-search-trigger");
    trigger.focus();
    fireEvent.click(trigger);

    const palette = await screen.findByRole("dialog", PALETTE);
    fireEvent.keyDown(palette, { key: "Escape" });
    await waitFor(() => expect(screen.queryAllByRole("dialog")).toHaveLength(0));

    // The palette's own trigger replaced the shell's; focus is on it, not lost.
    const current = screen.getByTestId("project-search-trigger");
    expect(document.activeElement).toBe(current);
  });

  test("the shortcut opens the palette before its code has loaded and returns focus where it was", async () => {
    renderSearch();
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    act(() => requestAppShortcut("search-projects"));
    const palette = await screen.findByRole("dialog", PALETTE);
    fireEvent.keyDown(palette, { key: "Escape" });
    await waitFor(() => expect(screen.queryAllByRole("dialog")).toHaveLength(0));
    expect(document.activeElement).toBe(elsewhere);

    // Loaded: the palette's own handler answers the next press.
    act(() => requestAppShortcut("search-projects"));
    expect(await screen.findByRole("dialog", PALETTE)).toBeTruthy();
  });

  test("the shortcut opens a closed desktop sidebar on its first press", async () => {
    useUIChromeStore.setState({ sidebarOpen: false });
    renderSearch();
    act(() => requestAppShortcut("search-projects"));
    expect(useUIChromeStore.getState().sidebarOpen).toBe(true);
    expect(await screen.findByRole("dialog", PALETTE)).toBeTruthy();
  });

  test("once hover has fetched the palette, activating it renders no loading fallback", async () => {
    renderSearch();
    const trigger = screen.getByTestId("project-search-trigger");
    fireEvent.pointerEnter(trigger);
    await preloadProjectSearch();
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", PALETTE)).toBeTruthy();
    expect(screen.queryByTestId("lazy-dialog-loading") === null).toBe(true);
  });
});
