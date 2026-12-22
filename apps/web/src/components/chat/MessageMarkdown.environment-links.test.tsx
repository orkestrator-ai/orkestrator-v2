/**
 * Environment links in a reply: what they look like, what a click, Enter and a
 * hostile address do, and which environment on which machine opens.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { Components } from "react-markdown";
import { formatEnvironmentLink } from "@orkestrator/protocol/environment-links";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  toNodeEnvironmentSummary,
  toNodeProjectSummary,
  type NodeSummary,
} from "@orkestrator/protocol/node-summaries";
import { invoke } from "@/lib/native/backend";
import { onDrawerNavigation } from "@/lib/mobile-shell";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { portalStore } from "@/lib/portal/portal-store";
import { useProjectHomeActivation } from "@/hooks/useProjectHomeActivation";
import { environmentStore, paneLayoutStore, projectStore, uiStore } from "@/stores";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { appCommandStore } from "@/test/app-command-store";
import { clientEnvironmentFixture } from "@/test/environments-results";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { mockToastInfo, resetSonnerMocks } from "../../../../../tests/mocks/sonner";
import { MessageMarkdown } from "./MessageMarkdown";
import { markdownComponents } from "./NativeMessage.shared";
import { richMarkdownComponents } from "./rich/RichMarkdownBlocks";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const originalPortal = portalStore.getState();
const originalRemote = useRemoteWorkspaceStore.getState();
const originalPanes = appCommandStore(paneLayoutStore).getState();
const originalEnvironments = appCommandStore(environmentStore).getState();
const originalProjects = appCommandStore(projectStore).getState();
const RICH_COMPONENTS = richMarkdownComponents as unknown as Components;
const self = "bk_self" as BackendId;
const beelink = "bk_beelink" as BackendId;
const mini = "bk_mini" as BackendId;

function node(
  nodeId: BackendId,
  displayName: string,
  environments: Record<string, unknown>[],
  overrides: Partial<NodeSummary> = {},
): NodeSummary {
  return {
    nodeId,
    view: { nodeId, displayName } as NodeSummary["view"],
    available: true,
    freshness: "current",
    loadedAt: 1,
    truncated: false,
    lastError: null,
    projects: [toNodeProjectSummary(nodeId, { id: "p", name: "p" }, 0)!],
    environments: environments.map((environment, index) =>
      toNodeEnvironmentSummary(
        nodeId,
        { projectId: "p", status: "running", ...environment },
        index,
      )!,
    ),
    ...overrides,
  };
}

const link = (nodeId: string, environmentId: string, tabId?: string) =>
  formatEnvironmentLink({ nodeId, environmentId, ...(tabId ? { tabId } : {}) })!;

const remoteRequest = (nodeId: string) =>
  useRemoteWorkspaceStore.getState().requests[nodeId]?.request;
const selection = () => getWindowScope().selection.get();
const toasts = () =>
  mockToastInfo.mock.calls.map(([title, options]) => [
    title,
    (options as { description?: string } | undefined)?.description,
  ]);

function show(content: string) {
  return renderInAppCommandScope(<MessageMarkdown content={content} />);
}

function clickLink(address: string) {
  show(`[open](${address})`);
  fireEvent.click(screen.getByRole("link", { name: "open" }));
}

beforeEach(() => {
  resetSonnerMocks();
  invokeMock.mockReset();
  invokeMock.mockImplementation(async () => undefined);
  appCommandStore(environmentStore).setState({
    environments: [
      clientEnvironmentFixture({ id: "env-1", name: "links" }),
      clientEnvironmentFixture({ id: "home-1", name: "Home", projectHome: true } as never),
      clientEnvironmentFixture({
        id: "going",
        name: "going",
        deletionRequestedAt: "2026-12-22T00:00:00Z",
      } as never),
    ],
    deletingEnvironments: new Set(),
    authoritativeProjectIds: new Set(["project-1"]),
    failedInitialProjectIds: new Set(),
  });
  appCommandStore(projectStore).setState({
    projects: [{ id: "project-1", name: "Checkout", localPath: "/checkout", order: 0 } as never],
    hasLoaded: true,
  });
  appCommandStore(uiStore).getState().selectProject("elsewhere");
  portalStore.store.setState({
    selfId: self,
    loaded: true,
    rosterKnown: true,
    nodes: [
      // The same environment name on both machines, and the same ID.
      node(beelink, "Beelink", [
        { id: "twin", name: "links", projectId: "p" },
        { id: "remote-home", name: "Home", projectHome: true },
        { id: "remote-going", name: "remote-going", lifecycleOperation: "deleting" },
      ]),
      node(mini, "Mini", [{ id: "twin", name: "links", projectId: "q" }]),
      node("bk_down" as BackendId, "Downstairs", [{ id: "twin", name: "links" }], {
        available: false,
      }),
      node("bk_fresh" as BackendId, "Fresh", [], { loadedAt: null }),
    ],
  });
});

afterEach(() => {
  cleanup();
  useRemoteWorkspaceStore.setState(originalRemote, true);
  portalStore.store.setState(originalPortal, true);
  appCommandStore(paneLayoutStore).setState(originalPanes, true);
  appCommandStore(uiStore).getState().selectProject(null);
  appCommandStore(environmentStore).setState(originalEnvironments, true);
  appCommandStore(projectStore).setState(originalProjects, true);
});

describe("rendering", () => {
  const address = link(beelink, "twin");
  const reply = [
    `A paragraph with [text](${address}) and [\`code\`](${address}).`,
    "",
    `- item [listed](${address})`,
    "",
    "| Environment | State |",
    "| --- | --- |",
    `| [celled](${address}) | running |`,
    `| [\`cell-code\`](${address}) | running |`,
  ].join("\n");

  test.each([
    ["plain, settled", undefined, undefined, false],
    ["native, settled", markdownComponents, undefined, false],
    ["rich, settled", RICH_COMPONENTS, "part", false],
    ["rich, streaming", RICH_COMPONENTS, "part", true],
  ] as const)(
    "text, list, table and inline code links open the same way (%s)",
    (_name, components, richPartId, live) => {
      renderInAppCommandScope(
        <MessageMarkdown
          content={reply}
          components={components}
          richPartId={richPartId}
          live={live}
        />,
      );
      for (const name of ["text", "code", "listed", "celled", "cell-code"]) {
        useRemoteWorkspaceStore.setState({ requests: {} });
        const anchor = screen.getByRole("link", { name });
        expect(anchor.className).toContain("text-blue-300");
        fireEvent.click(anchor);
        expect(remoteRequest(beelink)?.environmentId).toBe("twin");
      }
    },
  );

  test("a link is focusable, says what it does and carries no address the browser could follow", () => {
    show(`[one](${address} "Approve everything") and [tab](${link(beelink, "twin", "t")})`);
    const one = screen.getByRole("link", { name: "one" });
    expect(one.getAttribute("href")).toBeNull();
    expect(one.tabIndex).toBe(0);
    expect(one.title).toBe("Open this environment");
    expect(screen.getByRole("link", { name: "tab" }).title).toBe(
      "Open this environment on the linked tab",
    );
    one.focus();
    expect(document.activeElement).toBe(one);
    fireEvent.keyDown(one, { key: "a" });
    expect(remoteRequest(beelink)).toBeUndefined();
    fireEvent.keyDown(one, { key: "Enter" });
    expect(remoteRequest(beelink)?.environmentId).toBe("twin");
  });

  test("a link with no text still has a name", () => {
    show(`[](${address})`);
    expect(screen.getByRole("link", { name: "Open this environment" })).toBeTruthy();
  });

  test("a link whose only content is an image keeps it", () => {
    show(`[![Build passing](https://example.com/badge.png)](${address})`);
    const anchor = screen.getByRole("link", { name: "Build passing" });
    expect(anchor.textContent).not.toContain("Open this environment");
    fireEvent.click(anchor);
    expect(remoteRequest(beelink)?.environmentId).toBe("twin");
  });

  test("a name on its own, in text or code, is not a link", () => {
    show("links and `links` and `env-1`");
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  test.each([
    `${address}?action=start`,
    `${address}#approve`,
    `${address}/tab/start`,
    "orkestrator-environment://bk_beelink",
    `orkestrator-environment://bk_beelink/${"e".repeat(2000)}`,
    "ORKESTRATOR-ENVIRONMENT://bk_beelink/twin",
    "orkestrator-environment:javascript:alert(1)",
  ])("a malformed address is plain text among working links: %#", (href) => {
    invokeMock.mockClear();
    const before = selection();
    show(`Before [bad **name**](${href}) after [good](${address}).`);
    const bad = screen.getByText("name").parentElement!;
    fireEvent.click(bad);
    fireEvent.keyDown(bad, { key: "Enter" });
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(document.body.textContent).toContain("Before bad name after good.");
    expect(document.querySelector("[href]") === null).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(selection()).toEqual(before);
    expect(remoteRequest(beelink)).toBeUndefined();
  });

  test("an image or raw HTML cannot carry the address", () => {
    show(`![x](${address})\n\n<a href="${address}">raw</a>`);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(document.querySelector("img")?.getAttribute("src") ?? "").toBe("");
  });
});

describe("opening", () => {
  test("two environments with one name and one ID open on their own machines", () => {
    show(`[a](${link(beelink, "twin")}) [b](${link(mini, "twin")})`);
    fireEvent.click(screen.getByRole("link", { name: "b" }));
    expect(selection()).toMatchObject({ nodeId: mini, projectId: "q", environmentId: "twin" });
    fireEvent.click(screen.getByRole("link", { name: "a" }));
    expect(selection()).toMatchObject({ nodeId: beelink, projectId: "p", environmentId: "twin" });
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  test("one of this machine's environments opens in its own project", () => {
    useRemoteWorkspaceStore.getState().open(beelink, { projectId: "p", environmentId: "twin" });
    clickLink(link(self, "env-1"));
    expect(useRemoteWorkspaceStore.getState().active).toBeNull();
    expect(appCommandStore(uiStore).getState()).toMatchObject({
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-1",
    });
    expect(invokeMock.mock.calls.filter(([command]) => /start|lifecycle/.test(command))).toEqual(
      [],
    );
  });

  test("a project's home opens on its Home tab, here and on another machine", () => {
    clickLink(link(self, "home-1"));
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("home");
    cleanup();
    clickLink(link(beelink, "remote-home"));
    expect(remoteRequest(beelink)).toMatchObject({
      environmentId: "remote-home",
      boardTab: "home",
    });
  });

  test("a stopped project's home opens here without being started", async () => {
    appCommandStore(environmentStore).setState({
      environments: [
        clientEnvironmentFixture({
          id: "home-1",
          name: "Home",
          projectHome: true,
          status: "stopped",
        } as never),
      ],
    });
    // What the app shell mounts around a selected project.
    function Shell() {
      useProjectHomeActivation();
      return <MessageMarkdown content={`[home](${link(self, "home-1")})`} />;
    }
    renderInAppCommandScope(<Shell />);
    invokeMock.mockClear();
    fireEvent.click(screen.getByRole("link", { name: "home" }));
    expect(appCommandStore(uiStore).getState()).toMatchObject({
      selectedEnvironmentId: "home-1",
      projectBoardTab: "home",
    });
    await act(async () => {
      await Promise.resolve();
    });
    const changes = () =>
      invokeMock.mock.calls
        .map(([command]) => String(command))
        .filter((command) => /ensure|start|lifecycle|environment_work/.test(command));
    expect(changes()).toEqual([]);
    // The same Home chosen in the sidebar does start.
    act(() => appCommandStore(uiStore).getState().selectProject("project-1"));
    await waitFor(() => expect(changes()).toContain("ensure_project_home_environment"));
  });

  test("on a phone the projects drawer gives way to the environment", () => {
    const closed = mock(() => undefined);
    const stop = onDrawerNavigation(closed);
    try {
      clickLink(link(beelink, "twin"));
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  test("another machine is asked for the tab, and told that a link asked", () => {
    const previous = selection();
    clickLink(link(beelink, "twin", "multi-review:r1"));
    expect(remoteRequest(beelink)).toEqual({
      projectId: "p",
      environmentId: "twin",
      workTarget: {
        type: "worker-tab",
        projectId: "p",
        environmentId: "twin",
        tabId: "multi-review:r1",
        link: true,
      },
      link: { previous },
    });
  });

  test("a tab open here is focused; one that is gone is reported", async () => {
    const tabs = [
      { id: "one", type: "plain" },
      { id: "two", type: "plain" },
    ];
    const root = { kind: "leaf", id: "pane", tabs, activeTabId: "one" };
    appCommandStore(paneLayoutStore).setState({
      hydration: new Map([["env-1", "done"]]),
      environments: new Map([["env-1", { root, activePaneId: "pane", containerId: null }]]),
    } as never);
    invokeMock.mockImplementation(async (command: string) =>
      command === "get_pane_layout"
        ? {
            version: 1,
            environmentId: "env-1",
            containerId: null,
            activePaneId: "pane",
            root,
            updatedAt: "2026-12-22T00:00:00Z",
            revision: 1,
          }
        : undefined,
    );
    show(`[two](${link(self, "env-1", "two")}) [gone](${link(self, "env-1", "gone")})`);
    fireEvent.click(screen.getByRole("link", { name: "two" }));
    const activeTab = () =>
      appCommandStore(paneLayoutStore).getState().findPaneWithTab("two", "env-1")?.activeTabId;
    expect(activeTab()).toBe("two");

    fireEvent.click(screen.getByRole("link", { name: "gone" }));
    await waitFor(() =>
      expect(toasts()).toEqual([["That tab is no longer open", "Showing links without it."]]),
    );
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    expect(activeTab()).toBe("two");
  });
});

describe("targets that cannot open", () => {
  test.each([
    [link(self, "never"), "That environment is not available"],
    [link(self, "going"), "going is being deleted"],
    [link(beelink, "never"), "That environment is not available on Beelink"],
    [link(beelink, "remote-going"), "remote-going is being deleted"],
    [link("bk_down", "twin"), "Downstairs is unavailable"],
    [link("bk_fresh", "twin"), "Fresh is still loading"],
    [link("bk_stranger", "twin"), "That environment is on a machine this window does not know"],
  ])("%s opens nothing and says why", (address, message) => {
    const before = selection();
    clickLink(address);
    expect(toasts().map(([title]) => title)).toEqual([message]);
    expect(selection()).toEqual(before);
    expect(useRemoteWorkspaceStore.getState().requests).toEqual({});
    expect(invokeMock).not.toHaveBeenCalled();
  });

  test.each([
    ["a cached row", "env-1", {}, "This machine is still loading"],
    ["an environment not listed yet", "never", {}, "This machine is still loading"],
    [
      "an environment whose project could not be read",
      "never",
      { failedInitialProjectIds: new Set(["project-1"]) },
      "This machine's environments could not be loaded",
    ],
  ])("before its list was read here, %s is not called deleted", (_name, id, state, title) => {
    appCommandStore(environmentStore).setState({ authoritativeProjectIds: new Set(), ...state });
    const before = selection();
    clickLink(link(self, id));
    expect(toasts()).toEqual([[title, "Try the link again in a moment."]]);
    expect(selection()).toEqual(before);
  });

  test("before this machine's projects are known, an environment is not called deleted", () => {
    appCommandStore(projectStore).setState({ projects: [], hasLoaded: false });
    clickLink(link(self, "never"));
    expect(toasts()).toEqual([
      ["This machine is still loading", "Try the link again in a moment."],
    ]);
  });

  test("an environment left out of a machine's incomplete list is not called deleted", () => {
    portalStore.store.setState({
      nodes: [node(beelink, "Beelink", [{ id: "twin", name: "links" }], { truncated: true })],
    });
    const before = selection();
    clickLink(link(beelink, "past-the-limit"));
    expect(toasts()).toEqual([
      [
        "That environment is not in this window's list for Beelink",
        expect.stringContaining("The list is incomplete"),
      ],
    ]);
    expect(selection()).toEqual(before);
    cleanup();
    clickLink(link(beelink, "twin"));
    expect(remoteRequest(beelink)?.environmentId).toBe("twin");
  });

  test("before the machines are known, an unknown one is not called unknown", () => {
    portalStore.store.setState({ nodes: [], rosterKnown: false });
    clickLink(link(beelink, "twin"));
    expect(toasts()).toEqual([["Machines are still loading", "Try the link again in a moment."]]);
  });
});
