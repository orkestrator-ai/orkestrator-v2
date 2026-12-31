import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { DndContext, KeyboardSensor, useSensor, useSensors } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import type { PaneLeaf } from "@/types/paneLayout";
import { createPaneTabElementId } from "@/types/paneLayout";
import { fileDirtyStore } from "@/stores/fileDirtyStore";
import { paneLayoutStore, usePaneLayoutStore } from "@/stores/paneLayoutStore";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { tabLaunchStore } from "@/stores/tabLaunchStore";
import { agentActivityStore } from "@/stores/agentActivityStore";
import { claudeTmuxStore, createClaudeTmuxStateKey } from "@/stores/claudeTmuxStore";
import { createSessionKey } from "@/lib/utils";
import { invoke } from "@/lib/native/backend";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import { DraggableTabBar } from "./DraggableTabBar";
import { TAB_STRIP_CLASS, WORKSPACE_BAR_HEIGHT_CLASS } from "./TabShell";
import { appCommandStore } from "@/test/app-command-store";

beforeEach(() => {
  appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
    tabReselection: null,
  });
  appCommandStore(multiReviewStore).setState({ workflows: new Map() });
  mockToastError.mockClear();
  (invoke as unknown as { mockClear: () => void }).mockClear();
  (
    invoke as unknown as {
      mockImplementation: (implementation: () => Promise<unknown>) => void;
    }
  ).mockImplementation(() => Promise.resolve());
});

afterEach(() => {
  cleanup();
  appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
  appCommandStore(agentActivityStore).setState({ tabStates: {} });
  appCommandStore(claudeTmuxStore).setState({ tabs: new Map() });
});

describe("DraggableTabBar", () => {
  test("renders nothing for an empty pane", () => {
    const pane: PaneLeaf = { kind: "leaf", id: "pane", tabs: [], activeTabId: null };
    const { container } = renderInAppCommandScope(
      <DraggableTabBar pane={pane} environmentId="environment" onTabSelect={() => undefined} />,
    );
    expect(container.firstChild).toBeNull();
  });

  test("renders a horizontally scrollable touch-height tab bar and selects a tab", () => {
    const onTabSelect = mock(() => undefined);
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "pane",
      activeTabId: "terminal",
      tabs: [{ id: "terminal", type: "plain" }],
    };
    const { container } = renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId="environment" onTabSelect={onTabSelect} />
      </DndContext>,
    );

    const tabBar = container.querySelector(".overflow-x-auto");
    expect(TAB_STRIP_CLASS).toContain(WORKSPACE_BAR_HEIGHT_CLASS);
    for (const token of WORKSPACE_BAR_HEIGHT_CLASS.split(" ")) {
      expect(tabBar?.className).toContain(token);
    }
    expect(tabBar?.className).toContain("bg-background");
    // The rule below the strip is the same declaration the action bar uses
    // above it, so the row is bounded by one hairline on each side rather than
    // two that only look alike.
    expect(tabBar?.className).toContain("border-b");
    expect(tabBar?.className).toContain("border-border/80");
    fireEvent.click(screen.getByText("Terminal 1"));
    expect(onTabSelect).toHaveBeenCalledWith("terminal");
  });

  describe("tab semantics", () => {
    const environmentId = "environment";

    function renderStrip(ids: string[], activeTabId = ids[0]!) {
      appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
      for (const id of ids) {
        appCommandStore(paneLayoutStore)
          .getState()
          .addTab("default", { id, type: "plain" }, environmentId);
      }
      appCommandStore(paneLayoutStore)
        .getState()
        .setActiveTab("default", activeTabId, environmentId);
      function Strip() {
        const pane = usePaneLayoutStore((state) => state.getPane("default", environmentId))!;
        return (
          <DraggableTabBar
            pane={pane}
            environmentId={environmentId}
            onTabSelect={(tabId) =>
              appCommandStore(paneLayoutStore)
                .getState()
                .setActiveTab("default", tabId, environmentId)
            }
          />
        );
      }
      // The real sensors, so the keys below reach the drag the way the app's do.
      function Sensors({ children }: { children: ReactNode }) {
        const sensors = useSensors(
          useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
        );
        return (
          <DndContext sensors={sensors} onDragStart={onDragStart}>
            {children}
          </DndContext>
        );
      }
      return renderInAppCommandScope(
        <Sensors>
          <Strip />
        </Sensors>,
      );
    }

    const onDragStart = mock(() => undefined);
    const paneTabIds = () =>
      appCommandStore(paneLayoutStore)
        .getState()
        .getPane("default", environmentId)
        ?.tabs.map((tab) => tab.id);

    beforeEach(() => onDragStart.mockClear());

    test.each([1, 0.5])(
      "reveals an offscreen selection and reselection at zoom %s",
      async (scale) => {
        const { container } = renderStrip(["one", "two", "three"]);
        const strip = container.querySelector<HTMLElement>('[role="tablist"]')!;
        const box = (left: number, right: number) =>
          new DOMRect(left * scale, 0, (right - left) * scale, 30 * scale);
        Object.defineProperty(strip, "offsetWidth", { value: 100 });
        strip.getBoundingClientRect = () => box(0, 100);
        const tabs = strip.querySelectorAll<HTMLElement>('[role="tab"]');
        tabs.forEach((tab, index) => {
          tab.getBoundingClientRect = () =>
            box(index * 120 - strip.scrollLeft, index * 120 + 90 - strip.scrollLeft);
        });

        act(() => {
          appCommandStore(paneLayoutStore)
            .getState()
            .setActiveTab("default", "three", environmentId);
        });
        await waitFor(() => expect(strip.scrollLeft).toBe(230));

        strip.scrollLeft = 0;
        expect(strip.scrollLeft).toBe(0);
        act(() => {
          appCommandStore(paneLayoutStore)
            .getState()
            .setActiveTab("default", "three", environmentId);
        });
        await waitFor(() => expect(strip.scrollLeft).toBe(230));

        act(() => {
          appCommandStore(paneLayoutStore).getState().setActiveTab("default", "one", environmentId);
        });
        await waitFor(() => expect(strip.scrollLeft).toBe(0));
      },
    );

    test("exposes a tablist of one focusable tab per tab, with no other tab stops", () => {
      const { container } = renderStrip(["one", "two"], "two");

      const strip = screen.getByRole("tablist", { name: "Environment tabs" });
      const tabs = within(strip).getAllByRole("tab");
      expect(tabs.map((tab) => tab.getAttribute("aria-label"))).toEqual([
        "Terminal 1",
        "Terminal 2",
      ]);
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
      expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, 0]);
      const stops = Array.from(container.querySelectorAll<HTMLElement>("*")).filter(
        (element) => element.tabIndex === 0,
      );
      expect(stops).toEqual(tabs);
    });

    test("Delete closes the focused tab and hands focus to the one in its place", async () => {
      renderStrip(["one", "two", "three"]);
      const two = screen.getByRole("tab", { name: "Terminal 2" });
      two.focus();

      fireEvent.keyDown(two, { key: "Delete", code: "Delete" });

      await waitFor(() => expect(paneTabIds()).toEqual(["one", "three"]));
      await waitFor(() => {
        expect(document.activeElement?.getAttribute("aria-label")).toBe("Terminal 2");
      });
      // The first tab stays selected: closing another does not move the selection.
      expect(screen.getByRole("tab", { name: "Terminal 1" }).getAttribute("aria-selected")).toBe(
        "true",
      );
    });

    test("an agent embedded in a design is not in the strip and closes with the design", async () => {
      renderStrip(["one"]);
      const store = appCommandStore(paneLayoutStore).getState();
      store.addTab(
        "default",
        {
          id: "design",
          type: "design-canvas",
          designCanvasData: { canvasId: "00000000-0000-4000-8000-000000000001" },
        },
        environmentId,
      );
      store.addTab(
        "default",
        {
          id: "agent",
          type: "agent-native",
          nativeAgentData: { platform: "claude", environmentId },
        },
        environmentId,
      );
      expect(store.setTabEmbedding("agent", "design", environmentId)).toBe(true);

      const strip = await screen.findByRole("tablist", { name: "Environment tabs" });
      await waitFor(() =>
        expect(
          within(strip)
            .getAllByRole("tab")
            .map((tab) => tab.getAttribute("aria-label")),
        ).toEqual(["Terminal 1", "Design 2"]),
      );
      const design = screen.getByRole("tab", { name: "Design 2" });
      expect(design.getAttribute("aria-selected")).toBe("true");
      design.focus();
      fireEvent.keyDown(design, { key: "Delete", code: "Delete" });
      await waitFor(() => expect(paneTabIds()).toEqual(["one"]));
    });

    test("closing the last tab in the strip hands focus to the one before it", async () => {
      renderStrip(["one", "two"], "two");
      const two = screen.getByRole("tab", { name: "Terminal 2" });
      two.focus();

      fireEvent.keyDown(two, { key: "Delete", code: "Delete" });

      await waitFor(() => expect(paneTabIds()).toEqual(["one"]));
      await waitFor(() => {
        expect(document.activeElement?.getAttribute("aria-label")).toBe("Terminal 1");
      });
    });

    test("a surface that took focus while the tab closed keeps it", async () => {
      const { container } = renderStrip(["one", "two"]);
      const terminal = document.createElement("textarea");
      container.append(terminal);
      const two = screen.getByRole("tab", { name: "Terminal 2" });
      two.focus();

      fireEvent.keyDown(two, { key: "Delete", code: "Delete" });
      terminal.focus();

      await waitFor(() => expect(paneTabIds()).toEqual(["one"]));
      expect(document.activeElement).toBe(terminal);
    });

    test("Delete on a dirty file asks first, and Cancel leaves the tab open", async () => {
      appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab(
          "default",
          {
            id: "dirty-file",
            type: "file",
            fileData: { filePath: "src/dirty.ts", containerId: "container" },
          },
          environmentId,
        );
      appCommandStore(fileDirtyStore).getState().hydrateDraft("dirty-file", "changed", "disk");
      const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;
      renderInAppCommandScope(
        <DndContext>
          <DraggableTabBar
            pane={pane}
            environmentId={environmentId}
            onTabSelect={() => undefined}
          />
        </DndContext>,
      );

      fireEvent.keyDown(screen.getByRole("tab", { name: "dirty.ts, unsaved changes" }), {
        key: "Delete",
        code: "Delete",
      });
      fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

      expect(paneTabIds()).toEqual(["dirty-file"]);
    });

    for (const fromMenu of [false, true]) {
      test(`dirty keyboard close restores focus after async confirmation (${fromMenu ? "menu" : "Delete"})`, async () => {
        renderStrip(["one"]);
        appCommandStore(paneLayoutStore)
          .getState()
          .addTab(
            "default",
            {
              id: "dirty",
              type: "file",
              fileData: { filePath: "dirty.ts", containerId: "container" },
            },
            environmentId,
          );
        appCommandStore(fileDirtyStore).getState().hydrateDraft("dirty", "changed", "disk");
        const tab = await screen.findByRole("tab", { name: "dirty.ts, unsaved changes" });
        tab.focus();
        if (fromMenu) {
          fireEvent.keyDown(tab, { key: "ContextMenu" });
          const close = await screen.findByRole("menuitem", { name: /^Close$/ });
          close.focus();
          fireEvent.keyDown(close, { key: "Enter" });
        } else fireEvent.keyDown(tab, { key: "Delete" });
        let finish!: () => void;
        (
          invoke as unknown as { mockImplementation: (fn: () => Promise<unknown>) => void }
        ).mockImplementation(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        );
        const confirm = await screen.findByRole("button", { name: "Close without saving" });
        confirm.focus();
        fireEvent.click(confirm);
        await waitFor(() => expect(finish).toBeDefined());
        expect(paneTabIds()).toContain("dirty");
        finish();
        await waitFor(() => expect(paneTabIds()).toEqual(["one"]));
        await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
        await waitFor(() =>
          expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Terminal 1" })),
        );
      });
    }

    describe("a keyboard close whose discard is slow or fails", () => {
      type Kind = "file" | "review";
      type Discard = ReturnType<typeof Promise.withResolvers<void>>;

      /**
       * Opens "Terminal 1" and the tab to close, and holds every discard the closes ask for.
       * Settle each one before the test ends: discards of a draft queue in the app's scope,
       * which outlives the test, so one left pending blocks the next test that closes the file.
       */
      async function renderHeldClose(kind: Kind) {
        renderStrip(["one"]);
        appCommandStore(paneLayoutStore)
          .getState()
          .addTab(
            "default",
            {
              id: "closing",
              type: kind === "file" ? "file" : "multi-review",
              fileData:
                kind === "file" ? { filePath: "file.ts", containerId: "container" } : undefined,
              multiReviewTabData:
                kind === "review" ? { environmentId, workflowId: "failed-review" } : undefined,
            },
            environmentId,
          );
        appCommandStore(multiReviewStore).setState({
          workflows: new Map([["failed-review", { phase: "cancelled" } as never]]),
        });
        // Only these calls count: the strip also reads session activity when it mounts.
        const discardCommand =
          kind === "file" ? "delete_file_draft" : "delete_multi_review_workflow";
        const discards: Discard[] = [];
        (
          invoke as unknown as {
            mockImplementation: (fn: (command: string) => Promise<unknown>) => void;
          }
        ).mockImplementation((command) => {
          if (command !== discardCommand) return Promise.resolve();
          const discard = Promise.withResolvers<void>();
          discards.push(discard);
          return discard.promise;
        });
        await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(2));
        const tab = screen.getAllByRole("tab")[1]!;
        tab.focus();
        const discard = async (index: number) => {
          await waitFor(() => expect(discards.length).toBeGreaterThan(index));
          return discards[index]!;
        };
        return {
          discard,
          closeWithKeyboard: () => fireEvent.keyDown(tab, { key: "Delete" }),
          closeWithPointer: () => fireEvent.click(within(tab).getByRole("button")),
          succeed: async (index: number) => {
            const { resolve } = await discard(index);
            await act(async () => resolve());
          },
          /** Fails a discard and returns once the app has reported that failure. */
          fail: async (index: number) => {
            const { reject } = await discard(index);
            const warn = spyOn(console, "warn").mockImplementation(() => undefined);
            try {
              await act(async () => reject(new Error("discard unavailable")));
              await waitFor(() =>
                expect(String(warn.mock.calls[0]?.[0])).toContain(
                  kind === "file" ? "draft.discard-failed" : "multi-review.close-failed",
                ),
              );
            } finally {
              warn.mockRestore();
            }
          },
        };
      }

      const expectClosedWithoutMovingFocus = async () => {
        await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
        expect(paneTabIds()).toEqual(["one"]);
        expect(document.activeElement).toBe(document.body);
      };

      test.each<[Kind, "pointer close" | "close from elsewhere"]>([
        ["file", "pointer close"],
        ["review", "pointer close"],
        ["file", "close from elsewhere"],
        ["review", "close from elsewhere"],
      ])(
        "failed keyboard %s close cannot hand off focus after a later %s",
        async (kind, laterClose) => {
          const held = await renderHeldClose(kind);
          held.closeWithKeyboard();
          await held.fail(0);
          expect(paneTabIds()).toEqual(["one", "closing"]);

          if (laterClose === "pointer close") {
            held.closeWithPointer();
            await held.succeed(1);
          } else {
            act(() =>
              appCommandStore(paneLayoutStore)
                .getState()
                .removeTab("default", "closing", environmentId),
            );
          }

          await expectClosedWithoutMovingFocus();
        },
      );

      test("a pointer close of a review that finishes before the keyboard close fails keeps focus still", async () => {
        const held = await renderHeldClose("review");
        held.closeWithKeyboard();
        await held.discard(0);

        held.closeWithPointer();
        await held.succeed(1);
        await expectClosedWithoutMovingFocus();

        await held.fail(0);
        await expectClosedWithoutMovingFocus();
      });

      test("a pointer close of a file waiting for the keyboard close to fail keeps focus still", async () => {
        const held = await renderHeldClose("file");
        held.closeWithKeyboard();
        await held.discard(0);

        // Discards of one draft run in order, so the second starts after the failure.
        held.closeWithPointer();
        await held.fail(0);
        await held.succeed(1);

        await expectClosedWithoutMovingFocus();
      });

      test.each<Kind>(["file", "review"])(
        "a pointer close takes over from a slow keyboard %s close that succeeds",
        async (kind) => {
          const held = await renderHeldClose(kind);
          held.closeWithKeyboard();
          await held.discard(0);

          held.closeWithPointer();
          await held.succeed(0);
          await expectClosedWithoutMovingFocus();

          await held.succeed(1);
          await expectClosedWithoutMovingFocus();
        },
      );

      test("Close others takes over from a keyboard close still in progress", async () => {
        const held = await renderHeldClose("review");
        held.closeWithKeyboard();
        await held.discard(0);

        fireEvent.contextMenu(screen.getByRole("tab", { name: "Terminal 1" }));
        fireEvent.click(await screen.findByText("Close others"), { detail: 1 });
        await held.succeed(1);
        await expectClosedWithoutMovingFocus();

        await held.succeed(0);
        await expectClosedWithoutMovingFocus();
      });

      test("a late failure stays silent while Close all still waits for another review", async () => {
        const held = await renderHeldClose("review");
        act(() =>
          appCommandStore(paneLayoutStore)
            .getState()
            .addTab(
              "default",
              {
                id: "other-review",
                type: "multi-review",
                multiReviewTabData: { environmentId, workflowId: "other" },
              },
              environmentId,
            ),
        );
        appCommandStore(multiReviewStore).setState((state) => ({
          workflows: new Map(state.workflows).set("other", { phase: "cancelled" } as never),
        }));
        await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(3));
        held.closeWithPointer();
        await held.discard(0);

        fireEvent.contextMenu(screen.getByRole("tab", { name: "Terminal 1" }));
        fireEvent.click(await screen.findByText(/close all/i), { detail: 1 });
        await held.succeed(1);
        await held.discard(2);
        expect(paneTabIds()).toEqual(["one", "other-review"]);
        await held.fail(0);
        expect(mockToastError).not.toHaveBeenCalled();

        await held.succeed(2);
        await waitFor(() => expect(paneTabIds()).toEqual([]));
      });

      test("a late failure does not cancel the focus handoff of a newer keyboard close", async () => {
        const held = await renderHeldClose("review");
        held.closeWithKeyboard();
        await held.discard(0);
        held.closeWithKeyboard();
        await held.discard(1);

        await held.fail(0);
        await held.succeed(1);

        await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
        expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Terminal 1" }));
      });
    });

    test("arrow keys, Home and End move focus without selecting", () => {
      renderStrip(["one", "two", "three"]);
      const [one, two, three] = screen.getAllByRole("tab");
      one!.focus();

      fireEvent.keyDown(one!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(two!);
      fireEvent.keyDown(two!, { key: "End" });
      expect(document.activeElement).toBe(three!);
      fireEvent.keyDown(three!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(one!);
      fireEvent.keyDown(one!, { key: "ArrowLeft" });
      expect(document.activeElement).toBe(three!);
      fireEvent.keyDown(three!, { key: "Home" });
      expect(document.activeElement).toBe(one!);

      expect(one!.getAttribute("aria-selected")).toBe("true");
      expect(two!.getAttribute("aria-selected")).toBe("false");
    });

    test("a modified arrow key stays with whatever else owns it", () => {
      renderStrip(["one", "two"]);
      const one = screen.getByRole("tab", { name: "Terminal 1" });
      one.focus();

      fireEvent.keyDown(one, { key: "ArrowRight", altKey: true });

      expect(document.activeElement).toBe(one);
    });

    test("arrow keys stay with the drag while a tab is being dragged", () => {
      const pane: PaneLeaf = {
        kind: "leaf",
        id: "pane",
        activeTabId: "one",
        tabs: [
          { id: "one", type: "plain" },
          { id: "two", type: "plain" },
        ],
      };
      renderInAppCommandScope(
        <DndContext>
          <DraggableTabBar
            pane={pane}
            environmentId={environmentId}
            onTabSelect={() => undefined}
            activeDragId="tab:one:pane:pane"
          />
        </DndContext>,
      );
      const one = screen.getByRole("tab", { name: "Terminal 1" });
      one.focus();

      fireEvent.keyDown(one, { key: "ArrowRight" });

      expect(document.activeElement).toBe(one);
    });

    test("Space picks the tab up through the real sensor, and Enter selects instead", () => {
      renderStrip(["one", "two"]);
      const two = screen.getByRole("tab", { name: "Terminal 2" });
      two.focus();

      fireEvent.keyDown(two, { key: "Enter", code: "Enter" });
      expect(onDragStart).not.toHaveBeenCalled();
      expect(two.getAttribute("aria-selected")).toBe("true");

      fireEvent.keyDown(two, { key: " ", code: "Space" });
      expect(onDragStart).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    });
  });

  test("a launching tab joins the tablist as the selected tab and selects by keyboard", () => {
    const environmentId = "environment";
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab("default", { id: "terminal", type: "plain" }, environmentId);
    appCommandStore(tabLaunchStore).setState({
      launches: new Map([
        [
          environmentId,
          [{ tabId: "launch", title: "Claude", focused: true, arrived: false } as never],
        ],
      ]),
    });
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;
    try {
      renderInAppCommandScope(
        <DndContext>
          <DraggableTabBar
            pane={pane}
            environmentId={environmentId}
            onTabSelect={() => undefined}
            isPaneFocused
          />
        </DndContext>,
      );

      const tabs = within(screen.getByRole("tablist")).getAllByRole("tab");
      expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
      expect(tabs[1]?.getAttribute("tabindex")).toBe("0");
      expect(tabs[1]?.id).toBe(createPaneTabElementId(environmentId, "default", "launch"));

      for (const key of ["Enter", " "]) {
        appCommandStore(tabLaunchStore).setState({
          launches: new Map([
            [
              environmentId,
              [{ tabId: "launch", title: "Claude", focused: false, arrived: false } as never],
            ],
          ]),
        });
        fireEvent.keyDown(screen.getByTestId("tab-launch-placeholder"), { key });
        expect(
          appCommandStore(tabLaunchStore).getState().launches.get(environmentId)?.[0]?.focused,
        ).toBe(true);
      }
    } finally {
      appCommandStore(tabLaunchStore).setState({ launches: new Map() });
    }
  });

  test("requests refreshes only for server-backed tabs", () => {
    const onTabRefresh = mock(() => undefined);
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "pane",
      activeTabId: "claude",
      tabs: [
        {
          id: "claude",
          type: "agent-native",
          nativeAgentData: { platform: "claude", environmentId: "environment" },
        },
        {
          id: "codex",
          type: "agent-native",
          nativeAgentData: { platform: "codex", environmentId: "environment" },
        },
        {
          id: "opencode",
          type: "agent-native",
          nativeAgentData: { platform: "opencode", environmentId: "environment" },
        },
        {
          id: "tmux",
          type: "claude-tmux",
          claudeTmuxData: { environmentId: "environment" },
        },
        { id: "browser", type: "browser", browserData: { url: "http://localhost:3000/" } },
        {
          id: "multi-review",
          type: "multi-review",
          multiReviewTabData: {
            environmentId: "environment",
            workflowId: "workflow",
          },
        },
        { id: "terminal", type: "plain" },
      ],
    };

    renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar
          pane={pane}
          environmentId="environment"
          onTabSelect={() => undefined}
          onTabRefresh={onTabRefresh}
        />
      </DndContext>,
    );

    for (const [label, tabId] of [
      ["Claude 1", "claude"],
      ["Codex 2", "codex"],
      ["OpenCode 3", "opencode"],
      ["Claude 4", "tmux"],
      ["Browser 5", "browser"],
      ["Multi Review 6", "multi-review"],
    ] as const) {
      fireEvent.contextMenu(screen.getByText(label));
      fireEvent.click(screen.getByText("Refresh"));
      expect(onTabRefresh).toHaveBeenLastCalledWith(tabId);
    }

    expect(onTabRefresh).toHaveBeenCalledTimes(6);
    fireEvent.contextMenu(screen.getByText("Terminal 7"));
    expect(screen.queryByText("Refresh") === null).toBe(true);
  });

  test("tints the tabs whose agent has a turn in flight, from the backend's answer", async () => {
    const environmentId = "environment";
    (
      invoke as unknown as {
        mockImplementation: (
          implementation: (command: string, args?: { environmentId?: string }) => Promise<unknown>,
        ) => void;
      }
    ).mockImplementation(async (command, args) =>
      command === "list_native_agent_session_activity" && args?.environmentId === environmentId
        ? {
            sessions: {
              [createSessionKey(environmentId, "busy")]: "working",
              [createSessionKey(environmentId, "asking")]: "waiting",
            },
          }
        : undefined,
    );
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "pane",
      // The working tab is not the front one, so its view is not mounted.
      activeTabId: "idle",
      tabs: [
        {
          id: "idle",
          type: "agent-native",
          nativeAgentData: { platform: "claude", environmentId },
        },
        {
          id: "busy",
          type: "agent-native",
          nativeAgentData: { platform: "codex", environmentId },
        },
        {
          id: "asking",
          type: "agent-native",
          nativeAgentData: { platform: "claude", environmentId },
        },
        { id: "terminal", type: "plain" },
      ],
    };

    renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );

    const busy = await screen.findByRole("tab", { name: "Codex 2, working" });
    expect(busy.hasAttribute("data-working")).toBe(true);
    expect(busy.querySelector("[data-tab-working]")).toBeTruthy();
    const asking = screen.getByRole("tab", { name: "Claude 3, waiting for input" });
    expect(asking.querySelector(".text-amber-400")).toBeTruthy();
    expect(asking.hasAttribute("data-working")).toBe(false);
    for (const name of ["Claude 1", "Terminal 4"]) {
      const tab = screen.getByRole("tab", { name });
      expect(tab.hasAttribute("data-working")).toBe(false);
    }
  });

  test("only tints the owning tmux chat while a shared terminal signal is working", () => {
    const environmentId = "environment";
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "pane",
      activeTabId: "claude-chat",
      tabs: [
        { id: "shell", type: "plain" },
        { id: "claude-terminal", type: "claude" },
        { id: "codex-terminal", type: "codex" },
        { id: "claude-chat", type: "claude-tmux", claudeTmuxData: { environmentId } },
        { id: "other-chat", type: "claude-tmux", claudeTmuxData: { environmentId } },
      ],
    };
    const tmux = appCommandStore(claudeTmuxStore).getState();
    const chatKey = createClaudeTmuxStateKey(environmentId, "claude-chat");
    const renderBar = (activeTabId: string) => (
      <DndContext>
        <DraggableTabBar
          pane={{ ...pane, activeTabId }}
          environmentId={environmentId}
          onTabSelect={() => undefined}
        />
      </DndContext>
    );
    const { rerender } = renderInAppCommandScope(renderBar("claude-chat"));

    act(() => {
      // A container event fans out to every mounted PTY's activity entry.
      for (const tabId of ["shell", "claude-terminal", "codex-terminal"]) {
        appCommandStore(agentActivityStore).getState().setTabState(tabId, "working");
      }
      tmux.setBusy(createClaudeTmuxStateKey("another-env", "other-chat"), true);
      tmux.setBusy(chatKey, true);
    });
    rerender(renderBar("shell"));
    const chat = screen.getByRole("tab", { name: "Claude 4, working" });
    expect(chat.getAttribute("aria-selected")).toBe("false");
    expect(chat.hasAttribute("data-working")).toBe(true);
    for (const name of ["Terminal 1", "Claude 2", "Codex 3", "Claude 5"]) {
      expect(screen.getByRole("tab", { name }).hasAttribute("data-working")).toBe(false);
    }

    act(() => tmux.setBusy(chatKey, false));
    expect(screen.getByRole("tab", { name: "Claude 4" }).hasAttribute("data-working")).toBe(false);
  });

  test("clears a clean file buffer when the tab is explicitly closed", async () => {
    const environmentId = "environment";
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "file",
          type: "file",
          fileData: { filePath: "src/index.ts", containerId: "container" },
        },
        environmentId,
      );
    appCommandStore(fileDirtyStore).getState().setOriginalContent("file", "disk");
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

    const { container } = renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );
    const close = container.querySelector("button");
    if (!close) throw new Error("close button missing");
    fireEvent.click(close);

    await waitFor(() => {
      expect(appCommandStore(fileDirtyStore).getState().dirtyFiles.has("file")).toBe(false);
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
      ).toEqual([]);
    });
  });

  test("sends one backend teardown intent before closing a Multi Review parent tab", async () => {
    const environmentId = "environment";
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "multi-review",
          type: "multi-review",
          multiReviewTabData: {
            environmentId,
            workflowId: "workflow-1",
          },
        },
        environmentId,
      );
    appCommandStore(multiReviewStore).setState({
      workflows: new Map([["workflow-1", { phase: "cancelled" } as never]]),
    });
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

    const { container } = renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );
    const close = container.querySelector("button");
    if (!close) throw new Error("close button missing");
    fireEvent.click(close);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("delete_multi_review_workflow", {
        workflowId: "workflow-1",
      });
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
      ).toEqual([]);
    });
  });

  test.each(["reviewing", "failed"] as const)(
    "hides a %s Multi Review parent without tearing down its workflow",
    async (phase) => {
      const environmentId = "environment";
      appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab(
          "default",
          {
            id: "multi-review",
            type: "multi-review",
            multiReviewTabData: { environmentId, workflowId: "workflow-1" },
          },
          environmentId,
        );
      appCommandStore(multiReviewStore).setState({
        workflows: new Map([["workflow-1", { phase } as never]]),
      });
      const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

      const { container } = renderInAppCommandScope(
        <DndContext>
          <DraggableTabBar
            pane={pane}
            environmentId={environmentId}
            onTabSelect={() => undefined}
          />
        </DndContext>,
      );
      const close = container.querySelector("button");
      if (!close) throw new Error("close button missing");
      fireEvent.click(close);

      await waitFor(() => {
        expect(
          appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
        ).toEqual([]);
      });
      expect(invoke).not.toHaveBeenCalledWith("delete_multi_review_workflow", expect.anything());
    },
  );

  test("closing a reviewer tab never tears down its parent workflow", async () => {
    const environmentId = "environment";
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "multi-reviewer",
          type: "multi-review",
          multiReviewTabData: {
            environmentId,
            workflowId: "workflow-1",
            reviewerId: "reviewer-1",
          },
        },
        environmentId,
      );
    appCommandStore(multiReviewStore).setState({
      workflows: new Map([["workflow-1", { phase: "cancelled" } as never]]),
    });
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

    const { container } = renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );
    const close = container.querySelector("button");
    if (!close) throw new Error("close button missing");
    fireEvent.click(close);

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
      ).toEqual([]);
    });
    expect(invoke).not.toHaveBeenCalledWith("delete_multi_review_workflow", expect.anything());
  });

  test("clears a dirty file buffer after confirming discard", async () => {
    const environmentId = "environment";
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "dirty-file",
          type: "file",
          fileData: { filePath: "src/dirty.ts", containerId: "container" },
        },
        environmentId,
      );
    appCommandStore(fileDirtyStore).getState().hydrateDraft("dirty-file", "changed", "disk");
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

    const { container } = renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );
    const close = container.querySelector("button");
    if (!close) throw new Error("close button missing");
    fireEvent.click(close);
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close without saving" }));

    await waitFor(() => {
      expect(appCommandStore(fileDirtyStore).getState().dirtyFiles.has("dirty-file")).toBe(false);
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
      ).toEqual([]);
    });
  });

  test("deletes persisted Claude compose drafts when closing a native tab", async () => {
    const environmentId = "environment";
    const sessionKey = createSessionKey(environmentId, "claude-tab");
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "claude-tab",
          type: "agent-native",
          nativeAgentData: { platform: "claude", environmentId, containerId: "container" },
        },
        environmentId,
      );
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

    const { container } = renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );
    const close = container.querySelector("button");
    if (!close) throw new Error("close button missing");
    fireEvent.click(close);

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
      ).toEqual([]);
    });
    expect(invoke).toHaveBeenCalledWith("delete_compose_draft", {
      draftKey: `claude:${environmentId}:${encodeURIComponent(sessionKey)}`,
      expectedRevision: 0,
    });
  });

  test("deletes persisted Pi compose drafts when closing a native tab", async () => {
    const environmentId = "environment";
    const sessionKey = createSessionKey(environmentId, "pi-tab");
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "pi-tab",
          type: "agent-native",
          nativeAgentData: { platform: "pi", environmentId, containerId: "container" },
        },
        environmentId,
      );
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

    const { container } = renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );
    const close = container.querySelector("button");
    if (!close) throw new Error("close button missing");
    fireEvent.click(close);

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
      ).toEqual([]);
    });
    expect(invoke).toHaveBeenCalledWith("delete_compose_draft", {
      draftKey: `pi:${environmentId}:${encodeURIComponent(sessionKey)}`,
      expectedRevision: 0,
    });
  });

  test("close all confirms mixed dirty tabs before removing the complete set", async () => {
    const environmentId = "environment";
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "dirty-file",
          type: "file",
          fileData: { filePath: "src/dirty.ts", containerId: "container" },
        },
        environmentId,
      );
    appCommandStore(paneLayoutStore).getState().addTab(
      "default",
      {
        id: "terminal",
        type: "plain",
      },
      environmentId,
    );
    appCommandStore(fileDirtyStore).getState().hydrateDraft("dirty-file", "changed", "disk");
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

    renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );

    fireEvent.contextMenu(screen.getByText("Terminal 2"));
    fireEvent.click(await screen.findByText(/close all/i));
    expect(screen.getByText(/unsaved changes in dirty\.ts/i)).toBeTruthy();
    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
    ).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Close without saving" }));
    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
      ).toEqual([]);
      expect(appCommandStore(fileDirtyStore).getState().dirtyFiles.has("dirty-file")).toBe(false);
    });
  });

  test("a failed review teardown does not block other confirmed tabs from closing", async () => {
    const environmentId = "environment";
    (
      invoke as unknown as {
        mockImplementation: (implementation: (command: string) => Promise<unknown>) => void;
      }
    ).mockImplementation((command) =>
      command === "delete_multi_review_workflow"
        ? Promise.reject(new Error("bridge unavailable"))
        : Promise.resolve(),
    );
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "dirty-file",
          type: "file",
          fileData: { filePath: "src/dirty.ts", containerId: "container" },
        },
        environmentId,
      );
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "multi-review",
          type: "multi-review",
          multiReviewTabData: { environmentId, workflowId: "workflow-1" },
        },
        environmentId,
      );
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab("default", { id: "terminal", type: "plain" }, environmentId);
    appCommandStore(fileDirtyStore).getState().hydrateDraft("dirty-file", "changed", "disk");
    appCommandStore(multiReviewStore).setState({
      workflows: new Map([["workflow-1", { phase: "cancelled" } as never]]),
    });
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

    renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );
    fireEvent.contextMenu(screen.getByText("Terminal 3"));
    fireEvent.click(await screen.findByText(/close all/i));
    fireEvent.click(screen.getByRole("button", { name: "Close without saving" }));

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore)
          .getState()
          .getPane("default", environmentId)
          ?.tabs.map((tab) => tab.id),
      ).toEqual(["multi-review"]);
      expect(appCommandStore(fileDirtyStore).getState().dirtyFiles.has("dirty-file")).toBe(false);
      expect(screen.queryByText("Unsaved changes") === null).toBe(true);
    });
  });

  test.each([
    ["Close others", ["selected"]],
    ["Close to the right", ["left", "selected"]],
  ])("%s closes exactly its requested tab set", async (action, expectedIds) => {
    const environmentId = "environment";
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    for (const id of ["left", "selected", "right"]) {
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab("default", { id, type: "plain" }, environmentId);
    }
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

    renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );
    fireEvent.contextMenu(screen.getByText("Terminal 2"));
    fireEvent.click(await screen.findByText(action));

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore)
          .getState()
          .getPane("default", environmentId)
          ?.tabs.map((tab) => tab.id),
      ).toEqual(expectedIds);
    });
  });

  test("rechecks dirtiness after draft cleanup before closing all requested tabs", async () => {
    const environmentId = "environment";
    let resolveDelete!: () => void;
    const deletePending = new Promise<void>((resolve) => {
      resolveDelete = resolve;
    });
    (
      invoke as unknown as {
        mockImplementation: (implementation: (command: string) => Promise<unknown>) => void;
      }
    ).mockImplementation((command) =>
      command === "delete_file_draft" ? deletePending : Promise.resolve(),
    );
    appCommandStore(paneLayoutStore).getState().initialize("container", environmentId);
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "file",
          type: "file",
          fileData: { filePath: "src/racing.ts", containerId: "container" },
        },
        environmentId,
      );
    appCommandStore(paneLayoutStore).getState().addTab(
      "default",
      {
        id: "terminal",
        type: "plain",
      },
      environmentId,
    );
    appCommandStore(fileDirtyStore).getState().setOriginalContent("file", "disk");
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)!;

    renderInAppCommandScope(
      <DndContext>
        <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
      </DndContext>,
    );
    fireEvent.contextMenu(screen.getByText("Terminal 2"));
    fireEvent.click(await screen.findByText(/close all/i));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("delete_file_draft", expect.any(Object)),
    );

    appCommandStore(fileDirtyStore).getState().setContent("file", "changed while closing");
    resolveDelete();

    expect(await screen.findByText(/unsaved changes in racing\.ts/i)).toBeTruthy();
    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
    ).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Close without saving" }));
    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", environmentId)?.tabs,
      ).toEqual([]);
    });
  });
});
