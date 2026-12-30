/**
 * The pull request header's environment line: which environments it names, on
 * which machine, and what a click, Enter and an environment that cannot be
 * opened do.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import { toNodeEnvironmentSummary, type NodeSummary } from "@orkestrator/protocol/node-summaries";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { invoke } from "@/lib/native/backend";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { portalStore } from "@/lib/portal/portal-store";
import { environmentStore } from "@/stores/environmentStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { filesPanelStore } from "@/stores/filesPanelStore";
import { projectStore } from "@/stores/projectStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { clientEnvironmentFixture } from "@/test/environments-results";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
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

function show(props: Partial<Parameters<typeof PullRequestEnvironments>[0]> = {}) {
  return renderInAppCommandScope(
    <FederationProvider>
      <PullRequestEnvironments
        pullRequest={prRef}
        detail={makeDetail()}
        layout="sidebar"
        view="code"
        {...props}
      />
    </FederationProvider>,
  );
}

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

  test("owner and repository match without regard to case; another number does not", () => {
    setOwn(
      own("cased", { prUrl: "https://github.com/ACME/Widget/pull/42" }),
      own("other", { prUrl: "https://github.com/acme/widget/pull/43" }),
    );
    setNodes(machine([{ id: "far", name: "far", prRef: { ...prRef, owner: "Acme" } }]));
    show();
    expect(links()).toHaveLength(2);
    expect(line()!.textContent).not.toContain("other");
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

  test("the link is a focusable button, which Enter and Space press", () => {
    setOwn(own("env-1"));
    show();
    const link = screen.getByRole("link");
    expect(link.tagName).toBe("BUTTON");
    link.focus();
    expect(document.activeElement).toBe(link);
  });

  test("on a phone the panel closes, as it covers the environment", () => {
    window.matchMedia = (query) =>
      ({
        matches: true,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as never;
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
});
