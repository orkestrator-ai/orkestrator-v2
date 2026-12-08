/**
 * An agent tab leaves the strip as it is closed, before its saved compose
 * draft is discarded (ui-performance plan item 2004, FB-5).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { invoke } from "@/lib/native/backend";
import { createSessionKey } from "@/lib/utils";
import { fileDirtyStore } from "@/stores/fileDirtyStore";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { nativeComposeStore } from "@/stores/nativeComposeStore";
import { paneLayoutStore, usePaneLayoutStore } from "@/stores/paneLayoutStore";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import { DraggableTabBar } from "./DraggableTabBar";

const environmentId = "environment";
type InvokeMock = {
  mockClear: () => void;
  mockImplementation: (
    implementation: (command: string, args?: unknown) => Promise<unknown>,
  ) => void;
  mock: { calls: Array<[string, unknown?]> };
};
const invokeMock = invoke as unknown as InvokeMock;

function Strip() {
  const pane = usePaneLayoutStore((state) => state.getPane("default", environmentId));
  if (!pane) return null;
  return (
    <DraggableTabBar
      pane={pane}
      environmentId={environmentId}
      onTabSelect={(tabId) =>
        appCommandStore(paneLayoutStore).getState().setActiveTab(pane.id, tabId, environmentId)
      }
    />
  );
}

/**
 * Seeds a plain terminal, then an agent tab (active) with a typed draft, then
 * another terminal. Without `platform`, the tab is one whose platform the
 * composer has not settled yet.
 */
function seed(agentTabId: string, platform: "claude" | undefined = "claude") {
  const store = appCommandStore(paneLayoutStore).getState();
  store.initialize("container", environmentId);
  store.addTab("default", { id: "before", type: "plain" }, environmentId);
  store.addTab(
    "default",
    {
      id: agentTabId,
      type: "agent-native",
      nativeAgentData: {
        ...(platform ? { platform } : {}),
        environmentId,
        containerId: "container",
      },
    },
    environmentId,
  );
  store.addTab("default", { id: "after", type: "plain" }, environmentId);
  store.setActiveTab("default", agentTabId, environmentId);
  appCommandStore(nativeComposeStore)
    .getState()
    .updateDraft(createSessionKey(environmentId, agentTabId), { text: "half-written prompt" });
  renderInAppCommandScope(
    <DndContext>
      <Strip />
    </DndContext>,
  );
}

function tabIds(): string[] {
  return (
    appCommandStore(paneLayoutStore)
      .getState()
      .getPane("default", environmentId)
      ?.tabs.map((tab) => tab.id) ?? []
  );
}

function closeButtonOf(tabName: RegExp): HTMLElement {
  return screen.getByRole("button", { name: tabName });
}

/** The draft keys `delete_compose_draft` was called with. */
function deletedDraftKeys(): string[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === "delete_compose_draft")
    .map(([, args]) => (args as { draftKey: string }).draftKey);
}

/** Holds every `delete_compose_draft` until the test settles it. */
function holdDraftDelete() {
  let settle!: { resolve: () => void; reject: (error: Error) => void };
  const pending = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject };
  });
  invokeMock.mockImplementation((command) =>
    command === "delete_compose_draft" ? pending : Promise.resolve(),
  );
  return settle;
}

beforeEach(() => {
  appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
    tabReselection: null,
  });
  appCommandStore(multiReviewStore).setState({ workflows: new Map() });
  invokeMock.mockClear();
  invokeMock.mockImplementation(() => Promise.resolve());
});

afterEach(() => {
  cleanup();
  appCommandStore(fileDirtyStore).setState({ dirtyFiles: new Map() });
  appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
});

describe("closing an agent tab", () => {
  test("leaves the strip before its saved draft is discarded", async () => {
    const settle = holdDraftDelete();
    seed("instant-tab");
    fireEvent.click(closeButtonOf(/^Close Claude/));

    // Gone at once, while the draft delete is still in flight.
    expect(tabIds()).toEqual(["before", "after"]);
    // The shared composer's key and the platform's older one.
    const sessionKey = encodeURIComponent(createSessionKey(environmentId, "instant-tab"));
    await waitFor(() =>
      expect(deletedDraftKeys()).toEqual(
        expect.arrayContaining([
          `agent-native:${environmentId}:${sessionKey}`,
          `claude:${environmentId}:${sessionKey}`,
        ]),
      ),
    );
    settle.resolve();
    await Promise.resolve();
    expect(tabIds()).toEqual(["before", "after"]);
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test("a revision conflict brings the tab and its draft back where they were, and says why", async () => {
    const settle = holdDraftDelete();
    seed("conflict-tab");
    fireEvent.click(closeButtonOf(/^Close Claude/));
    expect(tabIds()).toEqual(["before", "after"]);

    settle.reject(new Error("Compose draft revision conflict"));
    await waitFor(() => expect(tabIds()).toEqual(["before", "conflict-tab", "after"]));
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", environmentId);
    expect(pane?.activeTabId).toBe("conflict-tab");
    expect(
      appCommandStore(nativeComposeStore)
        .getState()
        .drafts.get(createSessionKey(environmentId, "conflict-tab"))?.text,
    ).toBe("half-written prompt");
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    const [message, options] = mockToastError.mock.calls.at(-1)!;
    expect(message).toBe("Draft changed in another window");
    expect((options as { description?: string }).description).toContain("The tab was reopened");
  });

  test("any other refused discard also reopens the tab", async () => {
    const settle = holdDraftDelete();
    seed("failed-tab");
    fireEvent.click(closeButtonOf(/^Close Claude/));
    expect(tabIds()).toEqual(["before", "after"]);

    settle.reject(new Error("storage unavailable"));
    await waitFor(() => expect(tabIds()).toEqual(["before", "failed-tab", "after"]));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(mockToastError.mock.calls.at(-1)?.[0]).toBe("The tab could not be closed");
  });

  test("a tab whose platform is not settled yet closes at once and comes back on a conflict", async () => {
    const settle = holdDraftDelete();
    seed("unsettled-tab", undefined);
    fireEvent.click(closeButtonOf(/^Close (?!Terminal)/));
    expect(tabIds()).toEqual(["before", "after"]);
    const sessionKey = encodeURIComponent(createSessionKey(environmentId, "unsettled-tab"));
    await waitFor(() =>
      expect(deletedDraftKeys()).toContain(`agent-native:${environmentId}:${sessionKey}`),
    );

    settle.reject(new Error("Compose draft revision conflict"));
    await waitFor(() => expect(tabIds()).toEqual(["before", "unsettled-tab", "after"]));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    const [message, options] = mockToastError.mock.calls.at(-1)!;
    expect(message).toBe("Draft changed in another window");
    expect((options as { id?: string }).id).toBe(
      `compose-draft-conflict:agent-native:${environmentId}:${sessionKey}`,
    );
  });
});
