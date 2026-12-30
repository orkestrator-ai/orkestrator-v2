/**
 * Overlapping closes of one finished Multi Review tab, from the tab strip, the
 * keyboard shortcut and the menu: a failed attempt is reported only while the
 * tab is still open.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { DraggableTabBar } from "@/components/pane-layout/DraggableTabBar";
import { TerminalProvider } from "@/contexts";
import * as realBackend from "@/lib/backend";
import * as realNativeEvents from "@/lib/native/events";
import { environmentStore } from "@/stores/environmentStore";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { paneLayoutStore, usePaneLayoutStore } from "@/stores/paneLayoutStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Environment } from "@/types";
import {
  mockToastDismiss,
  mockToastError,
  resetSonnerMocks,
} from "../../../../../tests/mocks/sonner";

const ENVIRONMENT_ID = "env-close-review";
const realBackendSnapshot = { ...realBackend };
const realNativeEventsSnapshot = { ...realNativeEvents };

type Attempt = ReturnType<typeof Promise.withResolvers<void>>;
/** One held delete per close attempt, in the order they were asked for. */
let attempts: Attempt[] = [];
let menuCloseTab: (() => void) | undefined;

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getSetupCommands: async () => [],
  getEnvironmentSetupSession: async () => null,
  getSessionsByEnvironment: async () => [],
  getPaneLayout: async () => null,
  savePaneLayout: async () => undefined,
  listMultiReviewWorkflows: async () => [],
  getBuildPipelineConditional: async () => null,
  deleteMultiReviewWorkflow: () => {
    const attempt = Promise.withResolvers<void>();
    attempts.push(attempt);
    return attempt.promise;
  },
}));
mock.module("@/lib/native/events", () => ({
  ...realNativeEventsSnapshot,
  listen: async (event: string, handler: () => void) => {
    if (event === "menu-close-tab") menuCloseTab = handler;
    return () => undefined;
  },
}));
mock.module("./TerminalPortalHost", () => ({ TerminalPortalHost: () => null }));
mock.module("./InitializationLogs", () => ({ InitializationLogs: () => null }));
// The strip alone: the tab contents play no part in a close.
mock.module("@/components/pane-layout", () => ({
  PaneTree: function Strip() {
    const pane = usePaneLayoutStore((state) => state.getPane("default", ENVIRONMENT_ID));
    return pane ? (
      <DraggableTabBar pane={pane} environmentId={ENVIRONMENT_ID} onTabSelect={() => undefined} />
    ) : null;
  },
}));

const { TerminalContainer } = await import("./TerminalContainer");

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
  mock.module("@/lib/native/events", () => realNativeEventsSnapshot);
});

let warn: ReturnType<typeof spyOn<Console, "warn">>;

beforeEach(() => {
  attempts = [];
  menuCloseTab = undefined;
  resetSonnerMocks();
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: ENVIRONMENT_ID,
        projectId: "project-1",
        name: "close review",
        branch: "main",
        containerId: "container-1",
        status: "running",
        createdAt: "2026-12-08T00:00:00.000Z",
        environmentType: "containerized",
        setupPhase: "ready",
        setupScriptsComplete: true,
      } as Environment,
    ],
  });
  appCommandStore(paneLayoutStore).setState({
    environments: new Map([
      [
        ENVIRONMENT_ID,
        {
          root: {
            kind: "leaf",
            id: "default",
            tabs: [
              { id: "terminal", type: "plain" },
              {
                id: "review",
                type: "multi-review",
                multiReviewTabData: { environmentId: ENVIRONMENT_ID, workflowId: "workflow-1" },
              },
            ],
            activeTabId: "review",
          },
          activePaneId: "default",
          containerId: "container-1",
        },
      ],
    ]),
    hydration: new Map([[ENVIRONMENT_ID, "done"]]),
    activeEnvironmentId: ENVIRONMENT_ID,
  });
  appCommandStore(multiReviewStore).setState({
    workflows: new Map([["workflow-1", { phase: "completed" } as never]]),
  });
});

afterEach(() => {
  cleanup();
  warn.mockRestore();
  appCommandStore(multiReviewStore).setState({ workflows: new Map() });
});

type Source = "close button" | "shortcut" | "menu";

const tabIds = () =>
  appCommandStore(paneLayoutStore)
    .getState()
    .getAllTabs(ENVIRONMENT_ID)
    .map((tab) => tab.id);

const failuresReported = () =>
  warn.mock.calls.filter((call) => String(call[0]).includes("multi-review.close-failed")).length;

async function renderReviewTab() {
  renderInAppCommandScope(
    <TerminalProvider>
      <TerminalContainer
        environmentId={ENVIRONMENT_ID}
        containerId="container-1"
        isContainerRunning
        isActive
      />
    </TerminalProvider>,
  );
  await waitFor(() => {
    expect(menuCloseTab).toBeDefined();
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });
}

function requestClose(source: Source) {
  if (source === "menu") act(() => menuCloseTab!());
  else if (source === "shortcut") fireEvent.keyDown(window, { key: "w", metaKey: true });
  else fireEvent.click(within(screen.getAllByRole("tab")[1]!).getByRole("button"));
}

/** Asks for a close and returns once its delete is held. */
async function close(source: Source) {
  const index = attempts.length;
  requestClose(source);
  await waitFor(() => expect(attempts).toHaveLength(index + 1));
}

async function succeed(index: number) {
  await act(async () => attempts[index]!.resolve());
  await waitFor(() => expect(tabIds()).toEqual(["terminal"]));
}

/** Fails an attempt and returns once the app has handled that failure. */
async function fail(index: number) {
  const before = failuresReported();
  await act(async () => attempts[index]!.reject(new Error(`attempt ${index + 1} failed`)));
  await waitFor(() => expect(failuresReported()).toBe(before + 1));
}

const errorShown = (attempt: number): [string, object] => [
  "Could not close Multi Review",
  { id: "multi-review-close-failed:review", description: `attempt ${attempt} failed` },
];

const PAIRS: [Source, Source][] = [
  ["close button", "close button"],
  ["shortcut", "shortcut"],
  ["menu", "menu"],
  ["shortcut", "close button"],
  ["menu", "close button"],
  ["close button", "shortcut"],
  ["close button", "menu"],
];

describe("closing a finished Multi Review tab", () => {
  test.each<Source>(["close button", "shortcut", "menu"])(
    "the only attempt, from the %s, fails: one message, and the tab stays open",
    async (source) => {
      await renderReviewTab();
      await close(source);
      await fail(0);

      expect(mockToastError.mock.calls).toEqual([errorShown(1)]);
      expect(tabIds()).toEqual(["terminal", "review"]);
    },
  );

  test.each(PAIRS)(
    "a %s close that fails after a %s close succeeded shows no message",
    async (first, second) => {
      await renderReviewTab();
      await close(first);
      await close(second);
      await succeed(1);
      await fail(0);

      expect(mockToastError).not.toHaveBeenCalled();
      expect(tabIds()).toEqual(["terminal"]);
    },
  );

  test.each(PAIRS)(
    "a %s close and a %s close that both fail show the message and keep the tab",
    async (first, second) => {
      await renderReviewTab();
      await close(first);
      await close(second);
      await fail(1);
      await fail(0);

      // One id, so the second failure updates the message instead of adding one.
      expect(mockToastError.mock.calls).toEqual([errorShown(2), errorShown(1)]);
      expect(mockToastDismiss).not.toHaveBeenCalled();
      expect(tabIds()).toEqual(["terminal", "review"]);
    },
  );

  test.each(PAIRS)(
    "a message from a failed %s close goes away once a %s close closes the tab",
    async (first, second) => {
      await renderReviewTab();
      await close(first);
      await close(second);
      await fail(0);
      expect(mockToastError.mock.calls).toEqual([errorShown(1)]);

      await succeed(1);
      expect(mockToastDismiss.mock.calls).toEqual([["multi-review-close-failed:review"]]);
    },
  );

  test.each<Source>(["close button", "shortcut", "menu"])(
    "a message goes away when a retry from the %s only hides the tab, its review being gone",
    async (source) => {
      await renderReviewTab();
      await close(source);
      await fail(0);
      expect(mockToastError.mock.calls).toEqual([errorShown(1)]);

      act(() => appCommandStore(multiReviewStore).getState().removeWorkflow("workflow-1"));
      requestClose(source);
      await waitFor(() => expect(tabIds()).toEqual(["terminal"]));

      expect(attempts).toHaveLength(1);
      expect(mockToastDismiss.mock.calls).toEqual([["multi-review-close-failed:review"]]);
    },
  );

  describe.each<Source>(["close button", "shortcut", "menu"])(
    "from the %s, when the tab moves to another pane during its delete",
    (source) => {
      async function closeThenMove() {
        await renderReviewTab();
        await close(source);
        const layout = appCommandStore(paneLayoutStore).getState();
        act(() => layout.splitPane("default", "horizontal", "review", ENVIRONMENT_ID));
        expect(layout.findPaneWithTab("review", ENVIRONMENT_ID)?.id).not.toBe("default");
      }

      test("a delete that succeeds closes the tab", async () => {
        await closeThenMove();
        await succeed(0);
        expect(mockToastError).not.toHaveBeenCalled();
      });

      test("a delete that fails shows the message and keeps the tab", async () => {
        await closeThenMove();
        await fail(0);
        expect(mockToastError.mock.calls).toEqual([errorShown(1)]);
        expect(tabIds()).toEqual(["terminal", "review"]);
      });
    },
  );
});
