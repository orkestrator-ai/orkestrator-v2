import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import type { UnreadFailure } from "@orkestrator/protocol/attention-list";
import type { BackendId } from "@orkestrator/protocol/federation";
import { invoke } from "@/lib/native/backend";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import {
  BUILD_PIPELINE_VERSION,
  buildPipelineStore,
  type BuildPipeline,
} from "@/stores/buildPipelineStore";
import { environmentStore } from "@/stores/environmentStore";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { useShownFailureStore } from "@/stores/shownFailureStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import { clientEnvironmentFixture } from "@/test/environments-results";
import type { Environment } from "@/types";
import { mockToast, resetSonnerMocks } from "../../../../tests/mocks/sonner";
import { openCoordinatorWorkTarget } from "./coordinator-work-navigation";
import { UNATTRIBUTED_FAILURE_SLACK_MS } from "./failure-navigation";
import {
  resetMultiReviewPersistenceForTests,
  trackMultiReviewEnvironmentList,
} from "./multi-review-persistence";
import { composerFocusStore, errorViewStore } from "./native-interaction-navigation";

const T1 = "2026-12-22T10:00:00.000Z";
const T2 = "2026-12-22T11:00:00.000Z";
const environments = appCommandStore(environmentStore);
const panes = appCommandStore(paneLayoutStore);
const nativeInvoke = invoke as unknown as ReturnType<typeof mock>;

const leaf = (...ids: string[]) => ({
  kind: "leaf" as const,
  id: "pane",
  tabs: ids.map((id) => ({ id, type: "agent-native" as const })),
  activeTabId: ids[0] ?? null,
});
const install = (...ids: string[]) => {
  panes.setState(panes.getInitialState());
  panes.getState().finishHydration("env-1", {
    root: leaf(...ids),
    activePaneId: "pane",
    containerId: null,
  });
};
const shownTab = () => panes.getState().getPane("pane", "env-1")?.activeTabId;
const key = (tabId: string) => `env-env-1:${tabId}`;
const entry = (sessionKey: string, activityAt: string) => ({
  sessionKey,
  reason: "agent_failed" as const,
  activityAt,
});

/** Backend answers; the record is the one the clear is decided from. */
let saved: unknown;
let clears: Record<string, unknown>[] = [];
function setRecord(fields: Partial<Environment> = {}) {
  environments.setState({
    environments: [
      clientEnvironmentFixture({
        id: "env-1",
        projectId: "project-1",
        name: "feature",
        status: "running",
        hasUnreadWork: true,
        unreadReason: "agent_failed",
        lastActivityAt: T2,
        ...fields,
      }),
    ],
  });
}
const record = () => environments.getState().getEnvironmentById("env-1")!;
const openSeen = (seenAt: string | undefined, ...failures: UnreadFailure[]) =>
  openCoordinatorWorkTarget({
    type: "failure",
    projectId: "project-1",
    environmentId: "env-1",
    failures,
    seenAt,
  });
const open = (...failures: UnreadFailure[]) => openSeen(undefined, ...failures);

/** The builds the backend has, whatever the window holds of them. */
let backendBuilds: BuildPipeline[] = [];
const buildRecord = (pipeline: BuildPipeline) => ({
  version: BUILD_PIPELINE_VERSION,
  id: pipeline.id,
  projectId: pipeline.projectId,
  environmentId: pipeline.environmentId,
  snapshot: pipeline,
  revision: pipeline.backendRevision,
  updatedAt: T2,
});
const buildList = (pipelines: BuildPipeline[], fields: object = {}) => ({
  ids: pipelines.map(({ id }) => id),
  records: pipelines.map((pipeline) => ({ ...buildRecord(pipeline), ...fields })),
});

/** Whether the user is in this window; a review's failure is cleared only then. */
let foreground = true;
let hasFocus: ReturnType<typeof spyOn<Document, "hasFocus">>;

beforeEach(() => {
  resetSonnerMocks();
  foreground = true;
  hasFocus = spyOn(document, "hasFocus").mockImplementation(() => foreground);
  backendBuilds = [];
  clears = [];
  saved = { version: 1, environmentId: "env-1", activePaneId: "pane", root: leaf("first") };
  setRecord();
  install("first", "failed", "older");
  appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-1", "env-1");
  nativeInvoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "get_pane_layout") return saved;
    if (command === "get_environment") return record();
    if (command === "set_environment_unread") {
      clears.push(args);
      const keys = args.sessionKeys as string[];
      const left = record().unreadSessionEntries?.filter(
        ({ sessionKey }) => !keys.includes(sessionKey),
      );
      return {
        ...record(),
        hasUnreadWork: !!left?.length,
        unreadSessionEntries: left,
        unreadSessionKeys: left?.map(({ sessionKey }) => sessionKey),
        unreadRevision: (record().unreadRevision ?? 0) + 1,
      };
    }
    if (command === "list_multi_review_workflows") return [];
    if (command === "list_build_pipelines") return buildList(backendBuilds);
    return undefined;
  });
});
afterEach(() => {
  appCommandStore(uiStore).getState().selectProject(null);
  hasFocus.mockRestore();
  nativeInvoke.mockReset();
  environments.setState({ environments: [] });
  panes.setState(panes.getInitialState());
  appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
  appCommandStore(multiReviewStore).setState({ workflows: new Map() });
  resetMultiReviewPersistenceForTests();
  appCommandStore(errorViewStore).setState({ target: null });
  appCommandStore(composerFocusStore).setState({ target: null });
  useShownFailureStore.setState({ shown: {} });
});

describe("a failed tab", () => {
  test("the newest one comes to the front and is asked to show its error", async () => {
    open({ tabId: "older", at: T1 }, { tabId: "failed", at: T2 });
    await waitFor(() => expect(shownTab()).toBe("failed"));
    expect(appCommandStore(errorViewStore).getState().target).toMatchObject({
      environmentId: "env-1",
      tabId: "failed",
    });
    expect(mockToast).not.toHaveBeenCalled();
  });

  test("a stopped environment's tab waits for its layout and is not called closed", async () => {
    panes.setState(panes.getInitialState());
    saved = { ...(saved as object), root: leaf("first", "failed") };
    open({ tabId: "failed", at: T2 });
    await waitFor(() => expect(appCommandStore(errorViewStore).getState().target).not.toBeNull());
    expect(mockToast).not.toHaveBeenCalled();
    install("first", "failed");
    expect(shownTab()).toBe("failed");
  });

  test("a closed one is said to be closed and cleared, and only it", async () => {
    setRecord({ unreadSessionEntries: [entry(key("closed"), T2), entry(key("older"), T1)] });
    open({ tabId: "closed", at: T2 }, { tabId: "older", at: T1 });
    await waitFor(() => expect(clears).toHaveLength(1));
    expect(clears[0]).toMatchObject({ sessionKeys: [key("closed")], expectedLastActivityAt: T2 });
    expect(mockToast.mock.calls[0]).toMatchObject([
      "Agent failed",
      { id: "environment-unread:env-1", description: "feature: The tab that failed was closed." },
    ]);
    // What failed and is still there is shown.
    expect(shownTab()).toBe("older");
    await waitFor(() => expect(record().unreadSessionEntries).toHaveLength(1));
  });

  test("an older one that is closed is cleared without a word when a newer one opens", async () => {
    setRecord({ unreadSessionEntries: [entry(key("failed"), T2), entry(key("closed"), T1)] });
    open({ tabId: "failed", at: T2 }, { tabId: "closed", at: T1 });
    await waitFor(() => expect(clears).toHaveLength(1));
    expect(clears[0]).toMatchObject({ sessionKeys: [key("closed")] });
    await waitFor(() => expect(shownTab()).toBe("failed"));
    expect(mockToast).not.toHaveBeenCalled();
  });

  test.each<[string, () => Promise<unknown>, object]>([
    ["the saved layout cannot be read", () => Promise.reject(new Error("offline")), {}],
    ["it is unknown to this version", async () => ({ root: { kind: "new" } }), {}],
    ["the environment is being set up", async () => null, { setupPhase: "running" }],
  ])("is not called closed when %s", async (_name, read, fields) => {
    setRecord({ ...fields, unreadSessionEntries: [entry(key("closed"), T2)] });
    nativeInvoke.mockImplementation(async (command: string) =>
      command === "get_pane_layout" ? read() : undefined,
    );
    open({ tabId: "closed", at: T2 });
    await waitFor(() => expect(appCommandStore(errorViewStore).getState().target).not.toBeNull());
    expect(mockToast).not.toHaveBeenCalled();
    expect(shownTab()).toBe("first");
  });

  test("leaving the environment, or opening something else, ends it", async () => {
    let answer = (_layout: unknown) => {};
    nativeInvoke.mockImplementation((command: string) =>
      command === "get_pane_layout"
        ? new Promise((resolve) => (answer = resolve))
        : Promise.resolve(undefined),
    );
    for (const leave of [
      () => appCommandStore(uiStore).getState().selectProject("project-1"),
      () =>
        openCoordinatorWorkTarget({
          type: "worker-tab",
          projectId: "project-1",
          environmentId: "env-1",
          tabId: "older",
        }),
    ]) {
      const reads = nativeInvoke.mock.calls.length;
      appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-1", "env-1");
      open({ tabId: "closed", at: T2 });
      await waitFor(() => expect(nativeInvoke.mock.calls.length).toBeGreaterThan(reads));
      leave();
      answer({ root: leaf("first") });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockToast).not.toHaveBeenCalled();
    }
    expect(shownTab()).toBe("older");
  });

  test("an older machine that names no tab is resolved from the environment's record", async () => {
    setRecord({ unreadSessionEntries: [entry(key("failed"), T2)] });
    open({});
    await waitFor(() => expect(shownTab()).toBe("failed"));
  });
});

test("another machine's failure is resolved and cleared on that machine alone", async () => {
  const windowScope = new WindowScope();
  const client = new FakeNodeClient({ nodeId: "bk_leaf" as BackendId });
  const leaf = windowScope.open({ role: "leaf", client });
  const theirs = {
    ...record(),
    unreadSessionEntries: [entry(key("failed"), T2)],
    unreadSessionKeys: [key("failed")],
  };
  leaf.store(environmentStore).setState({ environments: [theirs] });
  leaf.store(uiStore).getState().selectProjectAndEnvironment("project-1", "env-1");
  client
    .respond("get_pane_layout", saved)
    .respond("get_environment", theirs)
    .respond("set_environment_unread", {
      ...theirs,
      hasUnreadWork: false,
      unreadSessionEntries: undefined,
      unreadSessionKeys: undefined,
      unreadRevision: 1,
    });
  try {
    // This window's own environment of the same id still has the tab.
    openCoordinatorWorkTarget(
      {
        type: "failure",
        projectId: "project-1",
        environmentId: "env-1",
        failures: [{ tabId: "failed", at: T2 }],
      },
      undefined,
      leaf,
    );
    await waitFor(() =>
      expect(
        leaf.store(environmentStore).getState().getEnvironmentById("env-1")?.hasUnreadWork,
      ).toBe(false),
    );
    expect(client.invocations.map(({ command }) => command)).toContain("set_environment_unread");
    expect(clears).toEqual([]);
    expect(shownTab()).toBe("first");
    expect(record().hasUnreadWork).toBe(true);
  } finally {
    windowScope.dispose();
  }
});

const build = (id: string, overrides: Partial<BuildPipeline> = {}) =>
  buildPipelineFixture({ id, phase: "failed", createdAt: T1, ...overrides });

test("another machine's build is read from that machine when its window holds none", async () => {
  const windowScope = new WindowScope();
  const client = new FakeNodeClient({ nodeId: "bk_leaf" as BackendId });
  const theirs = windowScope.open({ role: "leaf", client });
  const failed = build("theirs", { projectId: "their-project", createdAt: T2 });
  client.respond("list_build_pipelines", buildList([failed]));
  theirs
    .store(environmentStore)
    .setState({ environments: [{ ...record(), projectId: "their-project" }] });
  theirs.store(uiStore).getState().selectProjectAndEnvironment("their-project", "env-1");
  theirs
    .store(paneLayoutStore)
    .getState()
    .finishHydration("env-1", { root: leaf("first"), activePaneId: "pane", containerId: null });
  try {
    openCoordinatorWorkTarget(
      {
        type: "failure",
        projectId: "their-project",
        environmentId: "env-1",
        failures: [{ at: T2, source: "build-pipeline" }],
      },
      undefined,
      theirs,
    );
    await waitFor(() =>
      expect(theirs.store(paneLayoutStore).getState().getPane("pane", "env-1")?.activeTabId).toBe(
        "build-theirs",
      ),
    );
    expect(
      client.invocations.find(({ command }) => command === "list_build_pipelines")?.args,
    ).toMatchObject({ projectId: "their-project" });
    expect(nativeInvoke.mock.calls.map(([command]) => command)).not.toContain(
      "list_build_pipelines",
    );
    expect(shownTab()).toBe("first");
  } finally {
    windowScope.dispose();
  }
});

describe("a failure no tab owns", () => {
  const hold = (...pipelines: BuildPipeline[]) =>
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(pipelines.map((pipeline) => [pipeline.id, pipeline])),
    });
  /** The window holds the builds exactly as the backend has them. */
  const setBuilds = (...pipelines: BuildPipeline[]) => {
    backendBuilds = pipelines;
    hold(...pipelines);
  };
  const review = (id: string, updatedAt: string, fields: object = { phase: "failed" }) =>
    [id, { id, environmentId: "env-1", updatedAt, ...fields }] as const;
  /** This window holds the environment's reviews already, so none are read. */
  const setReviews = (...reviews: (readonly [string, unknown])[]) => {
    trackMultiReviewEnvironmentList("env-1", Promise.resolve());
    appCommandStore(multiReviewStore).setState({ workflows: new Map(reviews) as never });
  };
  const tab = () =>
    panes
      .getState()
      .getAllTabs("env-1")
      .find(({ id }) => id === shownTab());

  test("a build's opens its newest failed build, again when its tab was closed", async () => {
    setBuilds(
      build("old"),
      build("other-environment", { environmentId: "env-2", createdAt: T2 }),
      build("new", { createdAt: T2 }),
      build("running", { phase: "building", createdAt: "2026-12-22T12:00:00.000Z" }),
    );
    open({ at: T2, source: "build-pipeline" });
    await waitFor(() => expect(shownTab()).toBe("build-new"));
    expect(tab()).toMatchObject({ type: "claude-build", buildTabData: { pipelineId: "new" } });
    // An open tab is found by its build, whatever its id.
    panes.getState().setActiveTab("pane", "first", "env-1");
    open({ at: T2, source: "build-pipeline" });
    await waitFor(() => expect(shownTab()).toBe("build-new"));
    expect(
      panes
        .getState()
        .getAllTabs("env-1")
        .filter(({ type }) => type === "claude-build"),
    ).toHaveLength(1);
  });

  test("a build cancelled since is not taken for the one that failed", async () => {
    setBuilds(
      build("failed"),
      build("cancelled", { createdAt: T2, cancelledAt: T2, error: "Build cancelled" }),
    );
    open({ at: T1, source: "build-pipeline" });
    await waitFor(() => expect(shownTab()).toBe("build-failed"));
    install("first");
    open({ at: T2, source: "build-pipeline" });
    await waitFor(() => expect(shownTab()).toBe("build-failed"));
  });

  test("an earlier notification opens the build it was about, not a later one", async () => {
    setBuilds(build("earlier"), build("later", { createdAt: T2 }));
    open({ at: T1, source: "build-pipeline" });
    await waitFor(() => expect(shownTab()).toBe("build-earlier"));
  });

  test("a build this window does not hold is read from its project", async () => {
    backendBuilds = [build("unheld", { createdAt: T2 })];
    open({ at: T2, source: "build-pipeline" });
    await waitFor(() => expect(shownTab()).toBe("build-unheld"));
    expect(nativeInvoke).toHaveBeenCalledWith(
      "list_build_pipelines",
      expect.objectContaining({ projectId: "project-1" }),
    );
  });

  // A list row that leaves out detail this window holds does not replace the build.
  test.each([
    ["whole", {}],
    ["without its detail", { detailOmitted: true, detailFingerprint: "f".repeat(64) }],
  ])("a build held as still running is read again when listed %s", async (_name, fields) => {
    const old = build("old");
    hold(old, build("late", { phase: "building", createdAt: T2 }));
    const late = build("late", { createdAt: T2, backendRevision: 2 });
    nativeInvoke.mockImplementation(async (command: string) => {
      if (command === "list_build_pipelines") return buildList([old, late], fields);
      if (command === "get_build_pipeline") return buildRecord(late);
      return undefined;
    });
    open({ at: T2, source: "build-pipeline" });
    await waitFor(() => expect(shownTab()).toBe("build-late"));
  });

  test("the builds this window holds do when they cannot be read", async () => {
    hold(build("held", { createdAt: T2 }));
    nativeInvoke.mockImplementation(async (command: string) => {
      if (command === "list_build_pipelines") throw new Error("offline");
      return undefined;
    });
    open({ at: T2, source: "build-pipeline" });
    await waitFor(() => expect(shownTab()).toBe("build-held"));
  });

  test("an unattributed one opens the review or build that failed then, not an older one", async () => {
    const near = new Date(Date.parse(T2) - UNATTRIBUTED_FAILURE_SLACK_MS / 2).toISOString();
    setBuilds(build("old"));
    setReviews(review("review-1", near), review("passed", T2, { phase: "ready" }));
    open({ at: T2 });
    await waitFor(() => expect(shownTab()).toBe("multi-review:review-1"));
    expect(tab()).toMatchObject({ multiReviewTabData: { workflowId: "review-1" } });
  });

  test("one nothing explains leaves the environment as it opened", async () => {
    setBuilds(build("old"));
    setReviews(review("review-1", T1));
    open({ at: T2 }, { tabId: "failed", at: T1 });
    // The next failure it knows about still opens.
    await waitFor(() => expect(shownTab()).toBe("failed"));
  });

  test("a review's own session opens its fix tab, or the review, and is cleared by it", async () => {
    const sessionKey = "multi-review:review-1:interactive:launch-1";
    setRecord({ unreadSessionEntries: [entry(sessionKey, T2)] });
    install("first", "multi-review-fix:review-1:launch-1");
    open({});
    await waitFor(() => expect(shownTab()).toBe("multi-review-fix:review-1:launch-1"));
    await waitFor(() => expect(clears.at(-1)).toMatchObject({ sessionKeys: [sessionKey] }));

    setRecord({ unreadSessionEntries: [entry(sessionKey, T2)] });
    install("first");
    open({});
    await waitFor(() => expect(shownTab()).toBe("multi-review:review-1"));
    await waitFor(() => expect(clears).toHaveLength(2));
  });

  describe("in a review's own session", () => {
    const sessionKey = "multi-review:review-1:interactive:launch-1";
    const fixTab = "multi-review-fix:review-1:launch-1";
    beforeEach(() => {
      setRecord({ unreadSessionEntries: [entry(sessionKey, T2), entry(key("failed"), T1)] });
      install("first", "failed", fixTab);
    });

    test("opens for a click on the whole row, over an older failed tab", async () => {
      openSeen(T2, { tabId: "failed", at: T1 });
      await waitFor(() => expect(shownTab()).toBe(fixTab));
      await waitFor(() => expect(clears).toHaveLength(1));
      expect(clears[0]).toMatchObject({ sessionKeys: [sessionKey] });
    });

    test("does not take over an alert about another tab, or a row from before it", async () => {
      open({ tabId: "failed", at: T1 });
      await waitFor(() => expect(shownTab()).toBe("failed"));
      install("first", "failed", fixTab);
      openSeen(T1, { tabId: "failed", at: T1 });
      await waitFor(() => expect(shownTab()).toBe("failed"));
      expect(clears).toEqual([]);
    });

    test("opens for a click on a row that gives its time beside an older tab's", async () => {
      open({ tabId: "failed", at: T1 }, { at: T2, reason: "interrupted-update" });
      await waitFor(() => expect(shownTab()).toBe(fixTab));
      await waitFor(() => expect(clears.at(-1)).toMatchObject({ sessionKeys: [sessionKey] }));
    });

    test("opens for its own notification, which gives only the time", async () => {
      open({ at: T2 });
      await waitFor(() => expect(shownTab()).toBe(fixTab));
      await waitFor(() => expect(clears.at(-1)).toMatchObject({ sessionKeys: [sessionKey] }));
    });

    test("stays unread until its tab is in front of the user", async () => {
      foreground = false;
      install("first");
      const answer = nativeInvoke.getMockImplementation()!;
      nativeInvoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
        if (command === "get_pane_layout") throw new Error("offline");
        return answer(command, args);
      });
      open({ at: T2 });
      await waitFor(() =>
        expect(appCommandStore(errorViewStore).getState().target).toMatchObject({ tabId: fixTab }),
      );
      expect(shownTab()).toBe("first");
      expect(clears).toEqual([]);

      // It arrives while the user is in another application.
      install("first", fixTab);
      await waitFor(() => expect(shownTab()).toBe(fixTab));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(clears).toEqual([]);

      foreground = true;
      window.dispatchEvent(new Event("focus"));
      await waitFor(() => expect(clears).toHaveLength(1));
      expect(clears[0]).toMatchObject({ sessionKeys: [sessionKey] });
    });

    test("stays unread when its review could not be shown", async () => {
      panes.setState(panes.getInitialState());
      open({ at: T2 });
      await waitFor(() =>
        expect(nativeInvoke.mock.calls.map(([command]) => command)).toContain("get_pane_layout"),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(clears).toEqual([]);
      // Leaving ends the wait; a layout that arrives later clears nothing.
      appCommandStore(uiStore).getState().selectProject("project-1");
      install("first");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(clears).toEqual([]);
    });
  });
});
