import { afterEach, describe, expect, test, type Mock } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { KEYBOARD_SHORTCUTS_EVENT } from "@orkestrator/protocol/keyboard-shortcuts";
import { listen } from "@/lib/native/events";
import { expectDomAbsent } from "../../../../../tests/bounded-test-diagnostics";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";

/** ⌘⇧/ reports "/" on macOS; browsers report Ctrl+Shift+/ as "?". */
function pressShortcut(init: KeyboardEventInit = { metaKey: true }) {
  fireEvent.keyDown(window, {
    key: init.ctrlKey ? "?" : "/",
    code: "Slash",
    shiftKey: true,
    ...init,
  });
}

/**
 * The handler the dialog subscribed for Electron main's View menu event. The
 * browser client's transport never emits it. `listen` is the shared mock from
 * tests/setup.ts.
 */
function desktopMenuEvent(): (payload: unknown) => void {
  const calls = (listen as unknown as Mock<typeof listen>).mock.calls;
  const handler = calls.findLast(([event]) => event === KEYBOARD_SHORTCUTS_EVENT)?.[1];
  expect(handler).toBeDefined();
  return (payload) =>
    act(() => {
      handler?.({ payload });
    });
}

afterEach(() => {
  cleanup();
});

describe("KeyboardShortcutsDialog", () => {
  test("Cmd+Shift+/ opens the dialog with the search focused, and toggles it closed", async () => {
    render(<KeyboardShortcutsDialog platform="mac" />);
    expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog"));

    pressShortcut();

    const search = await screen.findByRole("textbox", {
      name: "Search keyboard shortcuts",
    });
    await waitFor(() => expect(document.activeElement).toBe(search));
    expect(screen.getByTestId("keyboard-shortcut-search-projects").textContent).toContain("⌘");

    pressShortcut();
    await waitFor(() => expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog")));
  });

  test.each(["Escape", "toggle"])("restores the editing surface after %s", async (dismiss) => {
    render(
      <>
        <textarea aria-label="Composer" />
        <KeyboardShortcutsDialog />
      </>,
    );
    const composer = screen.getByRole("textbox", { name: "Composer" });
    composer.focus();
    pressShortcut();
    const search = await screen.findByRole("textbox", { name: "Search keyboard shortcuts" });
    await waitFor(() => expect(document.activeElement).toBe(search));
    if (dismiss === "Escape") fireEvent.keyDown(search, { key: "Escape" });
    else pressShortcut();
    await waitFor(() => expect(document.activeElement).toBe(composer));
  });

  test("consumes repeats without toggling and claims the chord before editor handlers", async () => {
    const { container } = render(
      <>
        <textarea aria-label="Editor" />
        <KeyboardShortcutsDialog />
      </>,
    );
    let editorCalls = 0;
    container.addEventListener("keydown", () => {
      editorCalls++;
    });
    const editor = screen.getByRole("textbox", { name: "Editor" });
    fireEvent.keyDown(editor, { key: "/", code: "Slash", metaKey: true, shiftKey: true });
    await screen.findByRole("dialog");
    for (let i = 0; i < 3; i++) pressShortcut({ metaKey: true, repeat: true });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(editorCalls).toBe(0);
    pressShortcut();
    await waitFor(() => expectDomAbsent(screen.queryByRole("dialog")));
    pressShortcut({ metaKey: true, repeat: true });
    expectDomAbsent(screen.queryByRole("dialog"));
  });

  test("does not try to restore a removed editing surface", async () => {
    render(<KeyboardShortcutsDialog />);
    const editor = document.createElement("textarea");
    document.body.append(editor);
    editor.focus();
    pressShortcut();
    await screen.findByRole("dialog");
    editor.remove();
    pressShortcut();
    await waitFor(() => expectDomAbsent(screen.queryByRole("dialog")));
    expect(document.activeElement === editor).toBe(false);
  });

  test("Cmd+K alone does not open it", () => {
    render(<KeyboardShortcutsDialog platform="mac" />);
    fireEvent.keyDown(window, { key: "k", code: "KeyK", metaKey: true });
    expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog"));
  });

  test("filters shortcuts as you type and shows an empty state", async () => {
    render(<KeyboardShortcutsDialog platform="mac" />);
    pressShortcut();
    const search = await screen.findByRole("textbox", {
      name: "Search keyboard shortcuts",
    });

    fireEvent.change(search, { target: { value: "files panel" } });
    expect(screen.getByTestId("keyboard-shortcut-toggle-files-panel")).toBeTruthy();
    expectDomAbsent(screen.queryByTestId("keyboard-shortcut-search-projects"));

    fireEvent.change(search, { target: { value: "zzz no match" } });
    expect(screen.getByText("No shortcuts match that search.")).toBeTruthy();
  });

  test("uses Ctrl labels and hides macOS-only shortcuts elsewhere", async () => {
    render(<KeyboardShortcutsDialog platform="other" />);
    pressShortcut({ ctrlKey: true });

    const row = await screen.findByTestId("keyboard-shortcut-search-projects");
    expect(row.textContent).toContain("Ctrl");
    expectDomAbsent(screen.queryByTestId("keyboard-shortcut-new-terminal-tab"));
    // Close Tab is ⌘W only: Windows and Linux have no key for it.
    expectDomAbsent(screen.queryByTestId("keyboard-shortcut-close-tab"));
    // A tab focused in the strip closes with Delete on every platform.
    expect(screen.getByTestId("keyboard-shortcut-close-focused-tab").textContent).toContain(
      "Delete",
    );
    expect(screen.getByTestId("keyboard-shortcut-show-shortcuts").textContent).toBe(
      "Show keyboard shortcutsCtrlShift/",
    );
    const dialog = screen.getByTestId("keyboard-shortcuts-dialog");
    // The footer's toggle hint names the Windows/Linux chord, too.
    expect(dialog.textContent).toContain("CtrlShift/Toggle");
    expect(dialog.textContent).not.toMatch(/[⌘⌥]/);
  });

  test.each([
    ["mac", "Send and go to next⌘↵"],
    ["other", "Send and go to nextCtrlEnter"],
  ] as const)("lists Send and go to next with its key on %s", async (platform, text) => {
    render(<KeyboardShortcutsDialog platform={platform} />);
    pressShortcut();
    const row = await screen.findByTestId("keyboard-shortcut-chat-send-next");
    expect(row.textContent).toBe(text);
  });

  test("clears the search when reopened", async () => {
    render(<KeyboardShortcutsDialog platform="mac" />);
    pressShortcut();
    const search = await screen.findByRole("textbox", {
      name: "Search keyboard shortcuts",
    });
    fireEvent.change(search, { target: { value: "zoom" } });

    pressShortcut();
    await waitFor(() => expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog")));
    pressShortcut();

    const reopened = await screen.findByRole("textbox", {
      name: "Search keyboard shortcuts",
    });
    expect((reopened as HTMLInputElement).value).toBe("");
  });

  test("opens on a layout whose Slash key types no ASCII character", async () => {
    render(<KeyboardShortcutsDialog platform="mac" />);
    // A layout that types a non-ASCII character on the Slash key: the
    // physical key position decides.
    pressShortcut({ metaKey: true, key: "ю" });
    expect(await screen.findByTestId("keyboard-shortcuts-dialog")).toBeTruthy();
    pressShortcut({ metaKey: true, key: "ю" });
    await waitFor(() => expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog")));
  });

  test("opens before a focused surface's own handlers can stop or claim the key", async () => {
    render(
      <>
        <div aria-label="Composer" contentEditable role="textbox" tabIndex={0} />
        <KeyboardShortcutsDialog />
      </>,
    );
    const composer = screen.getByRole("textbox", { name: "Composer" });
    // A rich editor's keymap, xterm and Monaco all handle keys at or below the
    // document; none of them may hide the chord from the window listener.
    const stopAtDocument = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener("keydown", stopAtDocument, true);
    composer.addEventListener("keydown", stopAtDocument);
    try {
      composer.focus();
      fireEvent.keyDown(composer, { key: "/", code: "Slash", metaKey: true, shiftKey: true });
      expect(await screen.findByTestId("keyboard-shortcuts-dialog")).toBeTruthy();
    } finally {
      document.removeEventListener("keydown", stopAtDocument, true);
    }
  });

  describe("Ctrl+Shift+/ and Cmd+Shift+/", () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
    afterEach(() => {
      if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
      else delete (navigator as { platform?: string }).platform;
    });

    test.each([
      ["MacIntel", "metaKey"],
      ["MacIntel", "ctrlKey"],
      ["Win32", "ctrlKey"],
      ["Win32", "metaKey"],
    ] as const)(
      "on %s, %s toggles it from the composer and a terminal",
      async (platform, modifier) => {
        Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
        render(
          <>
            <textarea aria-label="Composer" />
            <div className="xterm">
              <textarea aria-label="Terminal input" />
            </div>
            <KeyboardShortcutsDialog />
          </>,
        );
        for (const name of ["Composer", "Terminal input"]) {
          const surface = screen.getByRole("textbox", { name });
          surface.focus();
          fireEvent.keyDown(surface, {
            key: modifier === "ctrlKey" ? "?" : "/",
            code: "Slash",
            shiftKey: true,
            [modifier]: true,
          });
          expect(await screen.findByTestId("keyboard-shortcuts-dialog")).toBeTruthy();
          pressShortcut({ [modifier]: true });
          await waitFor(() => expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog")));
        }
      },
    );
  });

  test("a View menu click opens the dialog and never closes it", async () => {
    render(<KeyboardShortcutsDialog platform="mac" />);
    const emit = desktopMenuEvent();

    emit("open");
    const search = await screen.findByRole("textbox", { name: "Search keyboard shortcuts" });
    await waitFor(() => expect(document.activeElement).toBe(search));
    fireEvent.change(search, { target: { value: "zoom" } });
    search.blur();

    // A second click keeps the dialog and its search, and refocuses the search.
    emit("open");
    expect(screen.getByTestId("keyboard-shortcuts-dialog")).toBeTruthy();
    expect((search as HTMLInputElement).value).toBe("zoom");
    expect(document.activeElement).toBe(search);

    pressShortcut();
    await waitFor(() => expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog")));
  });

  test("a chord forwarded from a native preview view toggles like a key press", async () => {
    render(<KeyboardShortcutsDialog platform="mac" />);
    const emit = desktopMenuEvent();

    emit("toggle");
    expect(await screen.findByTestId("keyboard-shortcuts-dialog")).toBeTruthy();
    emit("toggle");
    await waitFor(() => expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog")));
    emit("unknown");
    expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog"));
  });

  test("a distinct quick renderer press after a forwarded toggle closes the dialog", async () => {
    render(<KeyboardShortcutsDialog platform="mac" />);
    desktopMenuEvent()("toggle");
    expect(await screen.findByTestId("keyboard-shortcuts-dialog")).toBeTruthy();
    pressShortcut();
    await waitFor(() => expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog")));
  });

  test.each(["Escape", "toggle", "outside pointer"])(
    "desktop dismissal notifies native focus restoration after %s",
    async (dismiss) => {
      const transport = window.orkestrator;
      let closed = 0;
      window.orkestrator = {
        ...transport,
        keyboardShortcuts: {
          closed: async () => {
            closed++;
          },
        },
      } as Window["orkestrator"];
      try {
        render(<KeyboardShortcutsDialog />);
        const emit = desktopMenuEvent();
        emit("toggle");
        const search = await screen.findByRole("textbox", { name: "Search keyboard shortcuts" });
        if (dismiss === "Escape") fireEvent.keyDown(search, { key: "Escape" });
        else if (dismiss === "toggle") emit("toggle");
        else {
          // DismissableLayer subscribes after the opening pointer has finished.
          await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
          fireEvent.pointerDown(document.body, { pointerType: "mouse", button: 0 });
          fireEvent.pointerUp(document.body, { pointerType: "mouse", button: 0 });
          fireEvent.click(document.body, { button: 0 });
        }
        await waitFor(() => expect(closed).toBe(1));
        expectDomAbsent(screen.queryByRole("dialog"));
      } finally {
        cleanup();
        window.orkestrator = transport;
      }
    },
  );

  test("the browser client, with no native menu, still toggles from the keyboard", async () => {
    render(<KeyboardShortcutsDialog platform="other" />);
    pressShortcut({ ctrlKey: true });
    expect(await screen.findByTestId("keyboard-shortcuts-dialog")).toBeTruthy();
    pressShortcut({ ctrlKey: true });
    await waitFor(() => expectDomAbsent(screen.queryByTestId("keyboard-shortcuts-dialog")));
  });
});
