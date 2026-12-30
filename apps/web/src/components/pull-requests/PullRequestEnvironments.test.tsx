/**
 * The pull request header's environment line: which environments it names, on
 * which machine, and what a click and an environment that cannot be opened do.
 * Enter and Space are pressed in a browser (`e2e/PullRequestEnvironments.spec.ts`).
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import { toNodeEnvironmentSummary, type NodeSummary } from "@orkestrator/protocol/node-summaries";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { invoke } from "@/lib/native/backend";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { NodeScopeProvider } from "@/lib/node-scope/providers";
import { returnFromEnvironmentLink } from "@/lib/open-environment-link";
import { portalStore } from "@/lib/portal/portal-store";
import { environmentStore } from "@/stores/environmentStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { filesPanelStore, MAX_PULL_REQUEST_TABS_PER_TARGET } from "@/stores/filesPanelStore";
import { projectStore } from "@/stores/projectStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { clientEnvironmentFixture } from "@/test/environments-results";
import { FakeNodeClient, renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Environment } from "@/types";
import { mockToastInfo, resetSonnerMocks } from "../../../../../tests/mocks/sonner";
import { PullRequestEnvironments } from "./PullRequestEnvironments";
import { makeDetail, prRef } from "./pull-request-test-fixtures";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const originalMatchMedia = window.matchMedia;
const originalPortal = portalStore.getState();
const originalRemote = useRemoteWorkspaceStore.getState();
const originalEnvironments = appCommandStore(environmentStore).getState();
const originalProjects = appCommandStore(projectStore).getState();
const originalPanel = appCommandStore(filesPanelStore).getState();
const originalChrome = useFilesPanelChromeStore.getState();
const leaf = "bk_leaf" as BackendId;
const URL_42 = "https://github.com/acme/widget/pull/42";
const TAB = "pull-request:acme/widget#42" as const;

const own = (id: string, extra: Partial<Environment> = {}) =>
  clientEnvironmentFixture({ id, name: id, prUrl: URL_42, ...extra } as never);

/** A row as a machine's summary read answers it. */
function machine(
  rows: Record<string, unknown>[],
  overrides: Partial<NodeSummary> = {},
  displayName = "Build machine",
): NodeSummary {
  const nodeId = overrides.nodeId ?? leaf;
  return {
    nodeId,
    view: { nodeId, displayName } as NodeSummary["view"],
    available: true,
    freshness: "current",
    loadedAt: 1,
    truncated: false,
    lastError: null,
    projects: [],
    environments: rows.map((row, index) =>
      toNodeEnvironmentSummary(nodeId, { projectId: "p", status: "stopped", ...row }, index)!,
    ),
    ...overrides,
  };
}

const setOwn = (...environments: Environment[]) =>
  appCommandStore(environmentStore).setState({ environments });
const setNodes = (...nodes: NodeSummary[]) => portalStore.store.setState({ nodes });

/** The other machine's scope, while a test shows the header in its workspace. */
let leafScope: NodeScope | null = null;

function show(props: Partial<Parameters<typeof PullRequestEnvironments>[0]> = {}) {
  const header = (
    <PullRequestEnvironments
      pullRequest={prRef}
      detail={makeDetail()}
      layout="sidebar"
      view="code"
      {...props}
    />
  );
  return renderInAppCommandScope(
    <FederationProvider>
      {leafScope ? <NodeScopeProvider scope={leafScope}>{header}</NodeScopeProvider> : header}
    </FederationProvider>,
  );
}

/** Shows the window in the other machine's workspace, where `show` then draws the header. */
function enterLeaf(environmentId: string): NodeScope {
  const windowScope = getWindowScope();
  leafScope = windowScope.open({ role: "leaf", client: new FakeNodeClient({ nodeId: leaf }) });
  windowScope.select({ nodeId: leaf, projectId: "p", environmentId });
  return leafScope;
}

/** What the window asked the other machine to open, which its workspace confirms or refuses. */
const askedLink = () => useRemoteWorkspaceStore.getState().requests[leaf]!.request.link!;

const onPhone = () => {
  window.matchMedia = (query) =>
    ({
      matches: true,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }) as never;
};

const line = () => screen.queryByTestId("pull-request-environments");
const links = () => screen.queryAllByRole("link").map((item) => item.textContent);
const selection = () => getWindowScope().selection.get();
const panel = () => appCommandStore(filesPanelStore).getState();
/** Commands that could change an environment or ask GitHub. */
const effects = () =>
  invokeMock.mock.calls
    .map(([command]) => String(command))
    .filter((command) => /start|stop|ensure|lifecycle|recreate|github/.test(command));

beforeEach(() => {
  resetSonnerMocks();
  invokeMock.mockReset();
  invokeMock.mockImplementation(async () => undefined);
  appCommandStore(environmentStore).setState({
    environments: [],
    deletingEnvironments: new Set(),
    authoritativeProjectIds: new Set(["project-1"]),
  });
  appCommandStore(projectStore).setState({
    projects: [{ id: "project-1", name: "Widget", localPath: "/widget", order: 0 } as never],
    hasLoaded: true,
  });
  appCommandStore(uiStore).getState().selectProject("elsewhere");
  portalStore.store.setState({
    selfId: getWindowScope().commandScope().nodeId,
    loaded: true,
    rosterKnown: true,
    nodes: [],
  });
});

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
  useRemoteWorkspaceStore.setState(originalRemote, true);
  portalStore.store.setState(originalPortal, true);
  useFilesPanelChromeStore.setState(originalChrome, true);
  appCommandStore(filesPanelStore).setState(originalPanel, true);
  appCommandStore(uiStore).getState().selectProject(null);
  appCommandStore(environmentStore).setState(originalEnvironments, true);
  appCommandStore(projectStore).setState(originalProjects, true);
  // Its panel is saved by machine, so the next test would read these tabs.
  leafScope?.store(filesPanelStore).setState({ pullRequestTabs: {} });
  leafScope?.dispose();
  leafScope = null;
  invokeMock.mockReset().mockResolvedValue(undefined);
});

describe("which environments are named", () => {
  test("one on this machine, without a machine name while there is only one machine", () => {
    setOwn(own("usage-tab"));
    show();
    expect(links()).toEqual(["Environment usage-tab"]);
  });

  test("one on another machine, with its machine; this machine is then named too", () => {
    setOwn(own("here"));
    setNodes(machine([{ id: "far", name: "far", prRef }]));
    show();
    expect(links()).toEqual([
      "Environment here on ·This machine",
      "Environment far on ·Build machine",
    ]);
  });

  test("owner and repository match without regard to case", () => {
    setOwn(own("cased", { prUrl: "https://github.com/ACME/Widget/pull/42" }));
    setNodes(machine([{ id: "far", name: "far", prRef: { ...prRef, owner: "Acme" } }]));
    show();
    expect(links()).toHaveLength(2);
  });

  test.each([
    ["number", { ...prRef, number: 43 }],
    ["owner", { ...prRef, owner: "other" }],
    ["repository", { ...prRef, repo: "other" }],
  ])("another %s does not match, here or on another machine", (_part, other) => {
    const prUrl = `https://github.com/${other.owner}/${other.repo}/pull/${other.number}`;
    setOwn(own("here", { prUrl }));
    setNodes(machine([{ id: "far", name: "far", prRef: other }]));
    show();
    expect(line()).toBeNull();
  });

  test("a branch name or title that matches is not enough", () => {
    setOwn(own("feature/usage", { prUrl: null, branch: "feature/usage" }));
    setNodes(machine([{ id: "f", name: "feature/usage", branch: "feature/usage" }]));
    show();
    expect(line()).toBeNull();
  });

  test("a machine on an older version sends no reference, so nothing is shown for it", () => {
    setNodes(machine([{ id: "old", name: "old", prUrl: URL_42, prState: "open" }]));
    show();
    expect(line()).toBeNull();
  });

  test("a reference that is not one is ignored", () => {
    setNodes(
      machine([
        { id: "a", name: "a", prRef: "acme/widget#42" },
        { id: "b", name: "b", prRef: { ...prRef, number: "42" } },
      ]),
    );
    show();
    expect(line()).toBeNull();
  });

  test("a cached row of a project that was not read yet waits for the read", () => {
    setOwn(own("cached"));
    appCommandStore(environmentStore).setState({ authoritativeProjectIds: new Set() });
    show();
    expect(line()).toBeNull();
    act(() =>
      appCommandStore(environmentStore).setState({
        authoritativeProjectIds: new Set(["project-1"]),
      }),
    );
    expect(links()).toEqual(["Environment cached"]);
  });

  test("the line comes and goes by itself with what the window knows", () => {
    show();
    expect(line()).toBeNull();
    act(() => setNodes(machine([{ id: "far", name: "far", prRef }])));
    expect(links()).toEqual(["Environment far on ·Build machine"]);
    act(() => setNodes(machine([])));
    expect(line()).toBeNull();
  });

  test("a name is plain, bounded text", () => {
    setNodes(machine([{ id: "x", name: `<b>x</b>${"y".repeat(5000)}`, prRef }]));
    show();
    const link = screen.getByRole("link");
    expect(link.querySelector("b") === null).toBe(true);
    expect(link.textContent).toContain("<b>x</b>");
    expect(link.textContent!.length).toBeLessThan(1000);
  });
});

describe("opening", () => {
  test("a click goes to this machine's environment, starts nothing and keeps the pull request", () => {
    setOwn(own("env-1", { status: "stopped" }));
    show();
    fireEvent.click(screen.getByRole("link"));
    expect(selection()).toMatchObject({
      projectId: "project-1",
      environmentId: "env-1",
      navigationOnly: true,
    });
    expect(panel().activeTab).toBe(TAB);
    expect(panel().pullRequestTabs["env-1"]).toMatchObject([
      { ref: prRef, view: "code", title: "feat: add usage history tab", state: "open" },
    ]);
    expect(effects()).toEqual([]);
  });

  test("a pull request tab the environment already has is shown as it was", () => {
    setOwn(own("env-1"));
    panel().openPullRequest("env-1", prRef, "timeline");
    panel().setActiveTab("changes");
    show();
    fireEvent.click(screen.getByRole("link"));
    expect(panel().activeTab).toBe(TAB);
    expect(panel().pullRequestTabs["env-1"]).toMatchObject([{ view: "timeline" }]);
  });

  test("a click goes to another machine's environment there", () => {
    setNodes(machine([{ id: "far", name: "far", prRef }]));
    show();
    fireEvent.click(screen.getByRole("link"));
    expect(selection()).toMatchObject({ nodeId: leaf, projectId: "p", environmentId: "far" });
    expect(panel().pullRequestTabs.far).toBeUndefined();
    expect(effects()).toEqual([]);
  });

  test("the link is a focusable button", () => {
    setOwn(own("env-1"));
    show();
    const link = screen.getByRole("link");
    expect(link.tagName).toBe("BUTTON");
    link.focus();
    expect(document.activeElement).toBe(link);
  });

  test("on a phone the panel closes, as it covers the environment", () => {
    onPhone();
    useFilesPanelChromeStore.getState().openPanel();
    setOwn(own("env-1"));
    show();
    fireEvent.click(screen.getByRole("link"));
    expect(selection()).toMatchObject({ environmentId: "env-1" });
    expect(useFilesPanelChromeStore.getState().isOpen).toBe(false);
  });

  test("a full page has no panel to keep the pull request in", () => {
    setOwn(own("env-1"));
    show({ layout: "page" });
    fireEvent.click(screen.getByRole("link"));
    expect(selection()).toMatchObject({ environmentId: "env-1" });
    expect(panel().pullRequestTabs["env-1"]).toBeUndefined();
  });

  test("the environment already on show is named without a link", () => {
    setOwn(own("env-1"));
    appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-1", "env-1");
    show();
    expect(links()).toEqual([]);
    expect(line()!.textContent).toContain("env-1");
  });

  test("the same ID on another machine is still a link", () => {
    setNodes(machine([{ id: "env-1", name: "far", prRef }]));
    appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-1", "env-1");
    show();
    expect(links()).toEqual(["Environment far on ·Build machine"]);
  });
});

describe("opening on another machine, which confirms the environment first", () => {
  const isPanelOpen = () => useFilesPanelChromeStore.getState().isOpen;

  test("on a phone the panel stays until the machine confirms", () => {
    onPhone();
    useFilesPanelChromeStore.getState().openPanel();
    setNodes(machine([{ id: "far", name: "far", prRef }]));
    show();
    fireEvent.click(screen.getByRole("link"));
    expect(isPanelOpen()).toBe(true);
    act(() => askedLink().onOpened!());
    expect(isPanelOpen()).toBe(false);
  });

  test("on a phone a refused environment leaves the selection and the panel as they were", () => {
    onPhone();
    useFilesPanelChromeStore.getState().openPanel();
    setNodes(machine([{ id: "gone", name: "gone", prRef }]));
    const before = selection();
    show();
    fireEvent.click(screen.getByRole("link"));
    act(() => returnFromEnvironmentLink(askedLink(), { reason: "gone" }));
    expect(selection()).toEqual(before);
    expect(isPanelOpen()).toBe(true);
  });

  test("in that machine's workspace a refused environment changes none of its tabs", () => {
    const leafPanel = enterLeaf("shown").store(filesPanelStore);
    setNodes(machine([{ id: "gone", name: "gone", prRef }]));
    // Full, so opening one more would close the oldest.
    for (let number = 1; number <= MAX_PULL_REQUEST_TABS_PER_TARGET; number++)
      leafPanel.getState().openPullRequest("gone", { ...prRef, number });
    leafPanel.getState().setActiveTab("changes");
    const { pullRequestTabs } = leafPanel.getState();
    const before = selection();
    show();
    fireEvent.click(screen.getByRole("link"));
    act(() => returnFromEnvironmentLink(askedLink(), { reason: "gone" }));
    expect(selection()).toEqual(before);
    expect(leafPanel.getState().pullRequestTabs).toEqual(pullRequestTabs);
    expect(leafPanel.getState().activeTab).toBe("changes");
  });
});

describe("in another machine's workspace", () => {
  test("this machine's environments still come from this machine", () => {
    enterLeaf("shown")
      .store(environmentStore)
      .setState({
        environments: [own("not-ours")],
        authoritativeProjectIds: new Set(["project-1"]),
      });
    setOwn(own("here"));
    setNodes(machine([{ id: "far", name: "far", prRef }]));
    show();
    expect(links()).toEqual([
      "Environment here on ·This machine",
      "Environment far on ·Build machine",
    ]);
  });

  test("another environment there keeps the pull request in that machine's panel", () => {
    const leafPanel = enterLeaf("shown").store(filesPanelStore);
    setNodes(machine([{ id: "far", name: "far", prRef }]));
    show();
    fireEvent.click(screen.getByRole("link"));
    expect(leafPanel.getState().pullRequestTabs.far).toBeUndefined();
    act(() => askedLink().onOpened!());
    expect(selection()).toMatchObject({ nodeId: leaf, environmentId: "far" });
    expect(leafPanel.getState().activeTab).toBe(TAB);
    expect(leafPanel.getState().pullRequestTabs.far).toMatchObject([{ ref: prRef, view: "code" }]);
    expect(panel().pullRequestTabs.far).toBeUndefined();
  });

  test("going back to this machine opens the pull request in neither panel", () => {
    const leafPanel = enterLeaf("shown").store(filesPanelStore);
    setOwn(own("here"));
    show();
    fireEvent.click(screen.getByRole("link"));
    expect(selection()).toMatchObject({ projectId: "project-1", environmentId: "here" });
    expect(panel().pullRequestTabs.here).toBeUndefined();
    expect(leafPanel.getState().pullRequestTabs.here).toBeUndefined();
  });

  test("only the environment on show there is named without a link", () => {
    enterLeaf("far");
    // The same ID on this machine is another environment.
    setOwn(own("far"));
    setNodes(
      machine([
        { id: "far", name: "far", prRef },
        { id: "near", name: "near", prRef },
      ]),
    );
    show();
    expect(links()).toEqual([
      "Environment far on ·This machine",
      "Environment near on ·Build machine",
    ]);
    expect(line()!.querySelector("[aria-current]")!.textContent).toContain("far on ·Build machine");
  });
});

describe("an environment that cannot be opened", () => {
  const expectClosed = (reason: string) => {
    const link = screen.getByRole("link");
    expect(link.getAttribute("aria-disabled")).toBe("true");
    expect(link.tabIndex).toBe(0);
    expect(link.textContent).toContain(reason);
    const before = selection();
    fireEvent.click(link);
    fireEvent.keyDown(link, { key: "Enter" });
    expect(selection()).toEqual(before);
    expect(mockToastInfo).not.toHaveBeenCalled();
  };

  test("being deleted here", () => {
    setOwn(own("going"));
    appCommandStore(environmentStore).setState({ deletingEnvironments: new Set(["going"]) });
    show();
    expectClosed("It is being deleted, so it cannot be opened.");
  });

  test("being deleted on another machine", () => {
    setNodes(machine([{ id: "g", name: "g", prRef, lifecycleOperation: "deleting" }]));
    show();
    expectClosed("It is being deleted, so it cannot be opened.");
  });

  const failed = { deletionRequestedAt: "2026-12-05T00:00:00.000Z", deletionError: "disk busy" };

  test("whose deletion failed here, until it is tried again", () => {
    setOwn(own("stuck", failed));
    show();
    expectClosed("Its deletion failed, so it cannot be opened.");
    expect(line()!.textContent).not.toContain("being deleted");
    act(() =>
      appCommandStore(environmentStore).setState({ deletingEnvironments: new Set(["stuck"]) }),
    );
    expectClosed("It is being deleted, so it cannot be opened.");
  });

  test("whose deletion failed on another machine", () => {
    setNodes(machine([{ id: "stuck", name: "stuck", prRef, ...failed }]));
    show();
    expectClosed("Its deletion failed, so it cannot be opened.");
    expect(line()!.textContent).not.toContain("being deleted");
  });

  test("the one on show says so, and why", () => {
    setOwn(own("env-1", { deletionRequestedAt: failed.deletionRequestedAt }));
    appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-1", "env-1");
    show();
    expect(links()).toEqual([]);
    expect(line()!.querySelector("[aria-current]")!.textContent).toContain(
      "You are in this environment. It is being deleted.",
    );
  });

  test("on a machine that is not connected", () => {
    setNodes(machine([{ id: "far", name: "far", prRef }], { available: false }));
    show();
    expectClosed("Build machine is not connected, so it cannot be opened.");
  });
});

describe("several environments", () => {
  const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`;

  test("newest activity first, and a count opens the rest", async () => {
    setOwn(
      own("oldest", { lastActivityAt: at(1) }),
      own("newest", { lastActivityAt: at(5) }),
      own("middle", { lastActivityAt: at(3) }),
    );
    setNodes(
      machine([{ id: "far", name: "far", prRef, lastActivityAt: at(4) }], { available: false }),
    );
    show();
    // A wide header names three; CSS leaves a narrow one with the first.
    expect(links().map((text) => /Environment (\w+?) on/.exec(text!)?.[1])).toEqual([
      "newest",
      "far",
      "middle",
    ]);
    const narrow = screen.getByRole("button", { name: "3 more environments" });
    expect(screen.getByRole("button", { name: "1 more environment" })).toBeTruthy();
    fireEvent.pointerDown(narrow, { button: 0, ctrlKey: false });
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "far · Build machineBuild machine is not connected, so it cannot be opened.",
      "middle · This machine",
      "oldest · This machine",
    ]);
    expect(items[0]!.getAttribute("aria-disabled")).toBe("true");
    const before = selection();
    fireEvent.click(items[0]!);
    expect(selection()).toEqual(before);
    fireEvent.click(items[2]!);
    expect(selection()).toMatchObject({ environmentId: "oldest" });
  });

  test("the list says that the one on show is being deleted", async () => {
    setOwn(
      own("newest", { lastActivityAt: at(5) }),
      own("env-1", { lastActivityAt: at(1), deletionRequestedAt: at(6) }),
    );
    appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-1", "env-1");
    show();
    fireEvent.pointerDown(screen.getByRole("button", { name: "1 more environment" }), {
      button: 0,
      ctrlKey: false,
    });
    const item = within(await screen.findByRole("menu")).getByRole("menuitem");
    expect(item.textContent).toBe("env-1You are in this environment. It is being deleted.");
    expect(item.getAttribute("aria-disabled")).toBe("true");
  });
});
