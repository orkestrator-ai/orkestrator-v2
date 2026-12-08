import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  awaitComposeDraftWrites,
  composeDraftKey,
  loadComposeDraft,
} from "@/lib/compose-draft-persistence";
import {
  NATIVE_COMPOSE_DRAFT_SAVE_DEBOUNCE_MS,
  useNativeComposeDraftPersistence,
} from "@/hooks/useNativeComposeDraftPersistence";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { useNodeScope } from "@/lib/node-scope/providers";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { setTransportDisconnected } from "@/lib/transport-connectivity";
import { createSessionKey } from "@/lib/utils";
import { fileDirtyStore } from "@/stores/fileDirtyStore";
import { nativeComposePersistence, nativeComposeStore } from "@/stores/nativeComposeStore";
import { paneLayoutStore, usePaneLayoutStore } from "@/stores/paneLayoutStore";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { createPaneTabElementId, type TabInfo } from "@/types/paneLayout";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import { DraggableTabBar } from "./DraggableTabBar";

const environmentId = "environment";
const key = (tabId: string, namespace = "claude") =>
  composeDraftKey(namespace, environmentId, createSessionKey(environmentId, tabId));

function agent(tabId: string, platform: AgentPlatform | null = "claude"): TabInfo {
  return {
    id: tabId,
    displayTitle: tabId,
    type: "agent-native",
    nativeAgentData: { platform: platform ?? undefined, environmentId, containerId: "container" },
  };
}

function Composer({ tabId }: { tabId: string }) {
  const scope = useNodeScope();
  const store = scope.store(nativeComposeStore);
  const layout = scope.store(paneLayoutStore);
  useNativeComposeDraftPersistence(
    "claude",
    environmentId,
    createSessionKey(environmentId, tabId),
    nativeComposePersistence(store),
    "agent-native",
    scope,
    undefined,
    () => Boolean(layout.getState().findPaneWithTab(tabId, environmentId)),
  );
  return <div data-testid="composer" />;
}

function Strip({ paneId = "default" }: { paneId?: string }) {
  const scope = useNodeScope();
  const pane = usePaneLayoutStore((state) => state.getPane(paneId, environmentId));
  if (!pane) return null;
  return (
    <DraggableTabBar
      pane={pane}
      environmentId={environmentId}
      onTabSelect={(tabId) =>
        scope.store(paneLayoutStore).getState().setActiveTab(pane.id, tabId, environmentId)
      }
    />
  );
}

function MountedStrip({ composer, paneId }: { composer?: string; paneId?: string }) {
  const stillOwned = usePaneLayoutStore((state) =>
    composer ? Boolean(state.findPaneWithTab(composer, environmentId)) : false,
  );
  return (
    <DndContext>
      <Strip paneId={paneId} />
      {stillOwned && composer && <Composer tabId={composer} />}
    </DndContext>
  );
}

function deferredDelete() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function tab(tabId: string, paneId = "default") {
  return document.getElementById(createPaneTabElementId(environmentId, paneId, tabId));
}

function close(tabId: string, paneId = "default") {
  const button = tab(tabId, paneId)?.querySelector("button");
  expect(button).toBeTruthy();
  fireEvent.click(button!);
}

describe("closing an agent tab", () => {
  let windowScope: WindowScope;
  let scope: NodeScope;
  let client: FakeNodeClient;

  beforeEach(() => {
    windowScope = new WindowScope();
    client = new FakeNodeClient({
      invoke: {
        get_compose_draft: null,
        delete_compose_draft: undefined,
        delete_file_draft: undefined,
        teardown_tab: undefined,
      },
    });
    scope = windowScope.open({ role: "leaf", client });
  });

  afterEach(() => {
    cleanupNodeScopes();
    windowScope.dispose();
  });

  const layout = () => scope.store(paneLayoutStore).getState();
  const ids = (paneId = "default") =>
    layout()
      .getPane(paneId, environmentId)
      ?.tabs.map(({ id }) => id);
  const deletes = () => client.calls("delete_compose_draft").map(({ args }) => args.draftKey);

  function seed(tabs: TabInfo[], activeId?: string) {
    layout().initialize("container", environmentId);
    for (const entry of tabs) layout().addTab("default", entry, environmentId);
    if (activeId) layout().setActiveTab("default", activeId, environmentId);
  }

  function render(composer?: string, paneId?: string) {
    return renderInNodeScope(<MountedStrip composer={composer} paneId={paneId} />, {
      client,
      role: "leaf",
      windowScope,
    });
  }

  function hold(keyToHold: string) {
    const deferred = deferredDelete();
    client.respond("delete_compose_draft", ({ draftKey }: Readonly<Record<string, unknown>>) =>
      draftKey === keyToHold ? deferred.promise : undefined,
    );
    return deferred;
  }

  test("hides the tab immediately, then tears down exactly once after draft deletion succeeds", async () => {
    const pending = hold(key("agent"));
    seed([{ id: "before", type: "plain" }, agent("agent")], "agent");
    render("agent");
    close("agent");

    expect(tab("agent") === null).toBe(true);
    expect(screen.getByTestId("composer")).toBeTruthy();
    expect(ids()).toEqual(["before", "agent"]);
    expect(client.calls("teardown_tab")).toEqual([]);
    await waitFor(() => expect(deletes()).toEqual([key("agent", "agent-native"), key("agent")]));
    await act(async () => pending.resolve());
    await waitFor(() => expect(ids()).toEqual(["before"]));
    expect(screen.queryByTestId("composer") === null).toBe(true);
    expect(client.calls("teardown_tab")).toHaveLength(1);
    expect(deletes()).toHaveLength(2);
  });

  test("a conflict preserves the real persistence hook's local input, newer revision and close action", async () => {
    const clock = installControlledTimeout(NATIVE_COMPOSE_DRAFT_SAVE_DEBOUNCE_MS);
    const pending = hold(key("agent"));
    let saved = { revision: 1, value: { text: "original", mentions: [], attachments: [] } };
    client.respond("get_compose_draft", ({ draftKey }: Readonly<Record<string, unknown>>) =>
      draftKey === key("agent") ? saved : null,
    );
    seed([agent("agent"), { id: "other", type: "plain" }], "agent");
    const drafts = scope.store(nativeComposeStore);
    const sessionKey = createSessionKey(environmentId, "agent");
    drafts.getState().updateDraft(sessionKey, { text: "my unsent text" });
    const view = render("agent");
    try {
      await waitFor(() => expect(clock.pendingCount()).toBe(1));
      close("agent");
      await waitFor(() => expect(deletes()).toContain(key("agent")));
      saved = { revision: 2, value: { ...saved.value, text: "other window" } };
      await act(async () => pending.reject(new Error("Compose draft revision conflict")));
      expect(tab("agent")).toBeTruthy();
      expect(client.calls("teardown_tab")).toEqual([]);
      expect(drafts.getState().drafts.get(sessionKey)?.text).toBe("my unsent text");

      // Visibility may still unmount the composer (for example switching workspaces).
      view.unmount();
      render("agent");
      await waitFor(() => expect(clock.pendingCount()).toBe(1));
      await act(async () => {
        clock.advance();
        await awaitComposeDraftWrites(key("agent"), scope);
      });
      expect(client.calls("save_compose_draft")).toEqual([]);
      expect(saved).toMatchObject({ revision: 2, value: { text: "other window" } });
      const [message, options] = mockToastError.mock.calls.at(-1)!;
      expect(message).toBe("Draft changed in another window");
      expect(options).toMatchObject({ action: { label: "Discard saved draft" } });

      client.respond("delete_compose_draft", undefined);
      act(() => (options as { action: { onClick: () => void } }).action.onClick());
      await waitFor(() => expect(ids()).toEqual(["other"]));
      expect(client.calls("delete_compose_draft").at(-1)?.args).toMatchObject({
        draftKey: key("agent"),
        expectedRevision: 2,
      });
      expect(client.calls("teardown_tab")).toHaveLength(1);
    } finally {
      cleanupNodeScopes();
      clock.restore();
    }
  });

  test("a rejected delete never retries after reconnect or a fresh draft read", async () => {
    const pending = hold(key("agent"));
    client.respond("get_compose_draft", ({ draftKey }: Readonly<Record<string, unknown>>) =>
      draftKey === key("agent") ? { revision: 1, value: { text: "saved" } } : null,
    );
    await loadComposeDraft(key("agent"), undefined, scope);
    seed([agent("agent"), { id: "other", type: "plain" }], "agent");
    render();
    close("agent");
    await waitFor(() => expect(deletes()).toContain(key("agent")));
    await act(async () => {
      setTransportDisconnected("desktop-connection", true, scope);
      pending.reject(new Error("backend offline"));
    });
    expect(tab("agent")).toBeTruthy();
    await act(async () => {
      setTransportDisconnected("desktop-connection", false, scope);
      await loadComposeDraft(key("agent"), undefined, scope);
    });
    expect(deletes()).toEqual([key("agent", "agent-native"), key("agent")]);
    expect(client.calls("teardown_tab")).toEqual([]);
  });

  test.each([null, "cursor", "grok", "antigravity"] as const)(
    "tracks the exact draft namespaces for platform %s",
    async (platform) => {
      const pending = hold(key("agent", platform ?? "agent-native"));
      seed([agent("agent", platform)]);
      expect(layout().getPane("default", environmentId)?.tabs[0]?.nativeAgentData?.platform).toBe(
        platform ?? undefined,
      );
      render();
      close("agent");
      expect(tab("agent") === null).toBe(true);
      await waitFor(() =>
        expect(deletes()).toEqual([
          key("agent", "agent-native"),
          ...(platform ? [key("agent", platform)] : []),
        ]),
      );
      await act(async () => pending.reject(new Error("Compose draft revision conflict")));
      expect(tab("agent")).toBeTruthy();
      expect(client.calls("teardown_tab")).toEqual([]);
    },
  );

  test("a design and its embedded agent stay in the same pane on a conflict", async () => {
    const pending = hold(key("embedded"));
    seed(
      [
        { id: "design", type: "design-canvas", displayTitle: "Design" },
        { ...agent("embedded"), embeddedIn: "design" },
      ],
      "design",
    );
    render();
    close("design");
    expect(tab("design") === null).toBe(true);
    expect(ids()).toEqual(["design", "embedded"]);
    await waitFor(() => expect(deletes()).toContain(key("embedded")));
    await act(async () => pending.reject(new Error("Compose draft revision conflict")));
    expect(tab("design")).toBeTruthy();
    expect(ids()).toEqual(["design", "embedded"]);
    expect(layout().getPane("default", environmentId)?.tabs[1]?.embeddedIn).toBe("design");
    expect(client.calls("teardown_tab")).toEqual([]);
  });

  test("out-of-order batch failures preserve strip order and a more recent selection", async () => {
    const a = deferredDelete();
    const b = deferredDelete();
    const c = deferredDelete();
    client.respond("delete_compose_draft", ({ draftKey }: Readonly<Record<string, unknown>>) => {
      if (draftKey === key("a")) return a.promise;
      if (draftKey === key("b")) return b.promise;
      if (draftKey === key("c")) return c.promise;
    });
    seed([agent("a"), agent("b"), agent("c"), { id: "d", type: "plain" }], "a");
    render();
    fireEvent.contextMenu(tab("d")!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Close others" }));
    expect(tab("a") === null).toBe(true);
    expect(tab("c") === null).toBe(true);
    fireEvent.click(tab("d")!);
    await waitFor(() => expect(deletes()).toHaveLength(6));
    await act(async () => c.reject(new Error("Compose draft revision conflict")));
    await act(async () => b.resolve());
    await act(async () => a.reject(new Error("Compose draft revision conflict")));

    expect(ids()).toEqual(["a", "c", "d"]);
    expect(tab("d")?.getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("tab").map((element) => element.id)).toEqual(
      ["a", "c", "d"].map((id) => createPaneTabElementId(environmentId, "default", id)),
    );
  });

  test("a pending close follows its tab when moving it closes its original pane", async () => {
    const pending = hold(key("agent"));
    seed([{ id: "other", type: "plain" }, agent("agent")]);
    layout().splitPane("default", "horizontal", "agent", environmentId);
    const agentPane = layout().findPaneWithTab("agent", environmentId)!.id;
    expect(agentPane).not.toBe("default");
    const view = render(undefined, agentPane);
    close("agent", agentPane);
    await waitFor(() => expect(deletes()).toContain(key("agent")));
    act(() => layout().moveTab(agentPane, "default", "agent", 0, environmentId));
    expect(ids(agentPane)).toBeUndefined();
    view.rerender(<MountedStrip />);
    expect(tab("agent") === null).toBe(true);

    await act(async () => pending.reject(new Error("Compose draft revision conflict")));
    expect(tab("agent")).toBeTruthy();
    expect(ids()).toEqual(["agent", "other"]);
  });

  test("confirming a mixed dirty-file close discards both native keys on the pane's node", async () => {
    seed([
      agent("agent", "grok"),
      {
        id: "file",
        type: "file",
        fileData: { filePath: "/workspace/dirty.ts", isLocalEnvironment: true },
      },
    ]);
    scope.store(fileDirtyStore).setState({
      dirtyFiles: new Map([["file", { content: "new", originalContent: "old" }]]),
    });
    render();
    fireEvent.contextMenu(tab("file")!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Close all" }));
    expect(deletes()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Close without saving" }));
    await waitFor(() => expect(ids()).toEqual([]));
    expect(deletes()).toEqual([key("agent", "agent-native"), key("agent", "grok")]);
    expect(client.calls("delete_file_draft")).toHaveLength(1);
  });

  test("a failure after node disposal does not report a conflict or tear down the session", async () => {
    const pending = hold(key("agent"));
    seed([agent("agent")]);
    const view = render();
    close("agent");
    await waitFor(() => expect(deletes()).toContain(key("agent")));
    view.unmount();
    windowScope.dispose();
    await act(async () => pending.reject(new Error("Compose draft revision conflict")));
    expect(mockToastError).not.toHaveBeenCalled();
    expect(client.calls("teardown_tab")).toEqual([]);
  });
});
