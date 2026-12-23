import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FileMentionMenu } from "./FileMentionMenu";
import type { FileCandidate } from "@/types";

const files: FileCandidate[] = [
  { filename: "Button.tsx", relativePath: "src/components/Button.tsx", isDirectory: false },
  { filename: "hooks", relativePath: "src/hooks", isDirectory: true },
];

describe("FileMentionMenu", () => {
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

  afterEach(() => {
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    cleanup();
  });

  test("renders an empty state when no files match", () => {
    render(<FileMentionMenu files={[]} selectedIndex={0} onSelect={() => {}} onClose={() => {}} />);

    expect(screen.getByRole("status").textContent).toBe("No files or folders found");
  });

  test("updates a persistent loading status outside the busy listbox", () => {
    const props = { files: [], selectedIndex: 0, onSelect: () => {}, onClose: () => {} };
    const { container, rerender } = render(<FileMentionMenu {...props} open={false} />);
    const liveRegion = () => container.querySelector('[aria-live="polite"]')!;
    const status = liveRegion();
    expect(status.textContent).toBe("");

    rerender(<FileMentionMenu {...props} open loading />);
    const listbox = screen.getByRole("listbox", { name: "File and folder suggestions" });
    expect(listbox.getAttribute("aria-busy")).toBe("true");
    expect(listbox.contains(status)).toBe(false);
    expect(liveRegion()).toBe(status);
    expect(status.textContent).toBe("Loading workspace files…");

    rerender(<FileMentionMenu {...props} open files={files} />);
    expect(listbox.hasAttribute("aria-busy")).toBe(false);
    expect(liveRegion()).toBe(status);
    expect(status.textContent).toBe("");
  });

  test("keeps home directory entries selectable across file loading, failure and recovery", () => {
    const identity = { name: "org/app", key: "github.com/org/app" };
    const project = {
      filename: identity.name,
      relativePath: "",
      project: { ...identity, machines: [{ name: "Mini", nodeId: "bk_mini" }] },
    };
    const worker = {
      filename: "build",
      relativePath: "",
      environment: {
        id: "env",
        name: "build",
        project: identity,
        nodeName: "Mini",
        nodeId: "bk_mini",
      },
    };
    const onSelect = mock(() => {});
    const props = {
      homeDirectory: true,
      files: [project, worker],
      selectedIndex: 0,
      onSelect,
      onClose: () => {},
    };
    const { rerender } = render(<FileMentionMenu {...props} loading />);
    expect(screen.getByText("Projects")).toBeTruthy();
    expect(screen.getByText("Environments")).toBeTruthy();
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("Mini");
    fireEvent.mouseDown(screen.getByRole("option", { name: "Project org/app on Mini" }), {
      button: 0,
    });
    expect(onSelect).toHaveBeenCalledWith(project);

    rerender(<FileMentionMenu {...props} onRetry={() => {}} selectedIndex={1} />);
    expect(screen.getByRole("button", { name: "Retry" }).title).toBe("Retry");
    const selected = screen.getByRole("option", { selected: true });
    expect(selected.textContent).toContain("org/app · Mini");
    fireEvent.click(selected);
    expect(onSelect).toHaveBeenCalledWith(worker);

    rerender(<FileMentionMenu {...props} files={[project, worker, ...files]} selectedIndex={2} />);
    expect(screen.getByText("Files & Folders")).toBeTruthy();
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("Button.tsx");
  });

  test("lists machines where the search put them, with matching keyboard offsets", () => {
    const machine = {
      filename: "Studio",
      relativePath: "",
      machine: { nodeId: "bk_s", name: "Studio" },
    };
    const worker = { filename: "build", relativePath: "", environment: { id: "e", name: "build" } };
    const onSelect = mock(() => {});
    const props = { onSelect, onClose: () => {} };
    const { rerender } = render(
      <FileMentionMenu {...props} files={[worker, machine, ...files]} selectedIndex={1} />,
    );
    const names = () =>
      screen.getAllByRole("option").map((option) => option.getAttribute("data-mention-kind"));
    expect(
      screen.getByRole("listbox", { name: "Environment, machine, file and folder suggestions" }),
    ).toBeTruthy();
    expect(screen.getByText("Machines")).toBeTruthy();
    expect(names()).toEqual(["environment", "machine", "file", "file"]);
    const selected = screen.getByRole("option", { selected: true });
    expect(selected.getAttribute("aria-label")).toBe("Machine Studio");
    fireEvent.mouseDown(selected, { button: 0 });
    expect(onSelect).toHaveBeenCalledWith(machine);

    rerender(<FileMentionMenu {...props} files={[machine, worker, ...files]} selectedIndex={1} />);
    expect(names()).toEqual(["machine", "environment", "file", "file"]);
    expect(screen.getByRole("option", { selected: true }).getAttribute("aria-label")).toBe(
      "Environment build",
    );
  });

  test("tells same-name directory entries apart by sight and by accessible name", () => {
    const tools = (projectId: string) => ({
      filename: "Tools",
      relativePath: "",
      project: {
        key: `["bk_s","project","${projectId}"]`,
        name: "Tools",
        machines: [{ name: "Studio", nodeId: "bk_s" }],
        hint: `project ${projectId}`,
      },
    });
    const build = (id: string, branch: string, hint?: string) => ({
      filename: "Tools",
      relativePath: "",
      environment: {
        id,
        name: "Tools",
        branch,
        nodeId: "bk_s",
        nodeName: "Studio",
        project: { key: "k", name: "Tools" },
        ...(hint ? { hint } : {}),
      },
    });
    const rows = [
      tools("a"),
      tools("b"),
      build("w1", "main", "id w1"),
      build("w2", "main", "id w2"),
      build("w3", "fix/x"),
      {
        ...build("w4", "old"),
        environment: { ...build("w4", "old").environment, status: "unconfirmed" as const },
      },
    ];
    render(
      <FileMentionMenu
        homeDirectory
        files={rows}
        selectedIndex={0}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.getAttribute("aria-label"))).toEqual([
      "Project Tools on Studio (project a)",
      "Project Tools on Studio (project b)",
      "Environment Tools in Tools on Studio (branch main, id w1)",
      "Environment Tools in Tools on Studio (branch main, id w2)",
      "Environment Tools in Tools on Studio (branch fix/x)",
      "Environment Tools in Tools on Studio (branch old, last known)",
    ]);
    expect(options.map((option) => option.textContent)).toEqual([
      "ToolsStudio · project a",
      "ToolsStudio · project b",
      "ToolsTools · Studio · main · id w1",
      "ToolsTools · Studio · main · id w2",
      "ToolsTools · Studio · fix/x",
      "ToolsTools · Studio · old · last known",
    ]);
  });

  test("selects a file on left mouse down without waiting for blur-prone click", () => {
    const onSelect = mock(() => {});

    render(
      <FileMentionMenu files={files} selectedIndex={0} onSelect={onSelect} onClose={() => {}} />,
    );

    fireEvent.mouseDown(screen.getByRole("option", { name: /Button.tsx/ }), { button: 0 });

    expect(onSelect).toHaveBeenCalledWith(files[0]);
  });

  test("ignores non-left mouse down (e.g. right click)", () => {
    const onSelect = mock(() => {});

    render(
      <FileMentionMenu files={files} selectedIndex={0} onSelect={onSelect} onClose={() => {}} />,
    );

    fireEvent.mouseDown(screen.getByRole("option", { name: /Button.tsx/ }), { button: 2 });

    expect(onSelect).not.toHaveBeenCalled();
  });

  test("supports keyboard-originated button activation", () => {
    const onSelect = mock(() => {});

    render(
      <FileMentionMenu files={files} selectedIndex={1} onSelect={onSelect} onClose={() => {}} />,
    );

    fireEvent.click(screen.getByRole("option", { name: /hooks/ }), { detail: 0 });

    expect(onSelect).toHaveBeenCalledWith(files[1]);
  });

  test("highlights the selected option with the input-bar popup treatment", () => {
    render(
      <FileMentionMenu files={files} selectedIndex={0} onSelect={() => {}} onClose={() => {}} />,
    );

    const selectedOption = screen.getByRole("option", { name: /Button.tsx/ });
    const unselectedOption = screen.getByRole("option", { name: /hooks/ });

    expect(selectedOption.className).toContain("bg-zinc-800/80");
    expect(selectedOption.className).toContain("text-foreground");
    expect(unselectedOption.className).not.toContain("bg-zinc-800/80");
  });

  test("closes when clicking outside the menu", () => {
    const onClose = mock(() => {});

    render(
      <FileMentionMenu files={files} selectedIndex={0} onSelect={() => {}} onClose={onClose} />,
    );

    fireEvent.mouseDown(document.body);

    expect(onClose).toHaveBeenCalled();
  });

  test("keeps the selected option scrolled into view", () => {
    const scrollIntoView = mock(() => {});
    HTMLElement.prototype.scrollIntoView = scrollIntoView;

    const { rerender } = render(
      <FileMentionMenu files={files} selectedIndex={0} onSelect={() => {}} onClose={() => {}} />,
    );

    rerender(
      <FileMentionMenu files={files} selectedIndex={1} onSelect={() => {}} onClose={() => {}} />,
    );

    expect(scrollIntoView).toHaveBeenCalled();
  });

  test("bounds its height by the visible viewport above the composer", () => {
    const originalVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
    // Mobile keyboard open: 200px of visible viewport above the composer.
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: Object.assign(new EventTarget(), { offsetTop: 100, height: 300 }),
    });

    try {
      render(
        <div
          ref={(node) => {
            if (node) node.getBoundingClientRect = () => ({ top: 300, bottom: 360 }) as DOMRect;
          }}
        >
          <FileMentionMenu files={files} selectedIndex={0} onSelect={() => {}} onClose={() => {}} />
        </div>,
      );

      const menu = screen.getByRole("listbox", { name: "File and folder suggestions" });
      expect(menu.dataset.side).toBe("top");
      expect(menu.style.maxHeight).toBe("188px");
      expect(menu.className).toContain("overflow-y-auto");
    } finally {
      if (originalVisualViewport) {
        Object.defineProperty(window, "visualViewport", originalVisualViewport);
      } else {
        delete (window as { visualViewport?: unknown }).visualViewport;
      }
    }
  });

  test("flips below the composer when the top edge is cramped", () => {
    const originalVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: Object.assign(new EventTarget(), { offsetTop: 0, height: 400 }),
    });

    try {
      render(
        <div
          ref={(node) => {
            if (node) node.getBoundingClientRect = () => ({ top: 30, bottom: 80 }) as DOMRect;
          }}
        >
          <FileMentionMenu files={files} selectedIndex={0} onSelect={() => {}} onClose={() => {}} />
        </div>,
      );

      const menu = screen.getByRole("listbox", { name: "File and folder suggestions" });
      expect(menu.dataset.side).toBe("bottom");
      expect(menu.style.top).toBe("100%");
      expect(menu.style.maxHeight).toBe("308px");
    } finally {
      if (originalVisualViewport) {
        Object.defineProperty(window, "visualViewport", originalVisualViewport);
      } else {
        delete (window as { visualViewport?: unknown }).visualViewport;
      }
    }
  });

  test("lists environments in their own section ahead of files and selects them", () => {
    HTMLElement.prototype.scrollIntoView = () => {};
    const environment: FileCandidate = {
      filename: "checkout-fix",
      relativePath: "",
      environment: { id: "env-1", name: "checkout-fix", branch: "fix/checkout" },
    };
    const onSelect = mock(() => {});

    render(
      <FileMentionMenu
        files={[environment, ...files]}
        selectedIndex={1}
        onSelect={onSelect}
        onClose={() => {}}
      />,
    );

    const menu = screen.getByRole("listbox", { name: "Environment, file and folder suggestions" });
    expect(menu.textContent).toMatch(/^Environments.*checkout-fix.*Files & Folders/);
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.getAttribute("aria-selected"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    const environmentOption = screen.getByRole("option", { name: "Environment checkout-fix" });
    expect(environmentOption.textContent).toContain("fix/checkout");
    fireEvent.mouseDown(environmentOption, { button: 0 });
    expect(onSelect).toHaveBeenCalledWith(environment);
  });

  test("keeps environments selectable while files load or fail", () => {
    HTMLElement.prototype.scrollIntoView = () => {};
    const environment: FileCandidate = {
      filename: "web-app",
      relativePath: "",
      environment: { id: "env-2", name: "web-app" },
    };
    const props = { selectedIndex: 0, onSelect: () => {}, onClose: () => {} };
    const { rerender } = render(<FileMentionMenu {...props} files={[environment]} loading />);
    expect(screen.getByRole("option", { name: "Environment web-app" })).toBeTruthy();

    rerender(<FileMentionMenu {...props} files={[environment]} />);
    expect(screen.getByRole("option", { name: "Environment web-app" })).toBeTruthy();
    expect(screen.getByText("No files or folders found")).toBeTruthy();

    const retry = mock(() => {});
    rerender(<FileMentionMenu {...props} files={[environment]} onRetry={retry} />);
    const listbox = screen.getByRole("listbox", {
      name: "Environment, file and folder suggestions",
    });
    expect(listbox.contains(screen.getByRole("option", { name: "Environment web-app" }))).toBe(
      true,
    );
    const retryButton = screen.getByRole("button", { name: "Retry" });
    expect(listbox.contains(retryButton)).toBe(false);
    fireEvent.click(retryButton);
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
