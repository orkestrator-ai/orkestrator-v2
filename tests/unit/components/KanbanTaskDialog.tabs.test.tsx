import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { BUILD_PIPELINE_VERSION } from "@orkestrator/protocol/build-pipeline";
import { omitBuildPipelineListDetail } from "@orkestrator/protocol/build-pipeline-detail";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import {
  cleanupNodeScopes,
  FakeNodeClient,
  renderInNodeScope,
  renderInAppCommandScope,
} from "@/test/render-in-node-scope";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import type { ListKeptTestResults } from "@orkestrator/protocol/kept-test-results";
import type { KanbanTask } from "@/stores/kanbanStore";
import {
  mockToastError as toastErrorMock,
  mockToastSuccess as toastSuccessMock,
  mockToastWarning as toastWarningMock,
} from "../../mocks/sonner";

/**
 * The ticket view's tabs (`KanbanTaskDialog`, `ticket-view/`): which tab a
 * ticket opens on, the Notes tab's availability, each tab's section index and
 * its action bar that stays above the scrolling column, and which actions
 * that bar enables. The ticket text, editing, comments, images and the build
 * launcher are covered in `KanbanTaskDialog.test.tsx`.
 */

const startBuildMock = mock(async () => "pipeline-1" as string | undefined);
const navigateToBuildMock = mock(() => {});
const openInBrowserMock = mock(async (_url: string) => {});
const mergeEnvironmentPrMock = mock(async () => ({ outcome: "merged" as const }));
const setEnvironmentAutoMergeMock = mock(
  async (id: string, enabled: boolean, cleanupAfterMerge?: boolean) => ({
    id,
    autoMerge: enabled,
    autoMergeCleanup: enabled && cleanupAfterMerge === true,
  }),
);

import * as realUseBuildPipeline from "@/hooks/useBuildPipeline";
import * as realBackend from "@/lib/backend";
import * as realKeptTestResults from "@/lib/backend/kept-test-results";
import {
  earlierKeptTestResults,
  keptTestResults,
} from "@/components/kanban/ticket-view/kept-test-results-fixture";
import { kanbanTask } from "../../../apps/web/src/test/kanban-task";
const realUseBuildPipelineSnapshot = { ...realUseBuildPipeline };
const realBackendSnapshot = { ...realBackend };
const realKeptTestResultsSnapshot = { ...realKeptTestResults };

mock.module("@/hooks/useBuildPipeline", () => ({
  ...realUseBuildPipelineSnapshot,
  useBuildPipeline: () => ({ startBuild: startBuildMock, navigateToBuild: navigateToBuildMock }),
}));
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getKanbanImageData: mock(async () => ""),
  getEnvironmentHead: mock(async () => null),
  getCachedOpenCodeModelCatalog: mock(async () => null),
  mergeEnvironmentPr: mergeEnvironmentPrMock,
  openInBrowser: openInBrowserMock,
  setEnvironmentAutoMerge: setEnvironmentAutoMergeMock,
}));

const listKeptTestResults = mock(
  async (
    _projectId: string,
    _ticketId: string,
    _before?: string,
  ): Promise<ListKeptTestResults> => ({
    results: [],
    retentionDays: 90,
  }),
);
mock.module("@/lib/backend/kept-test-results", () => ({
  ...realKeptTestResultsSnapshot,
  listKeptTestResults,
}));

const { KanbanTaskDialog } = await import("@/components/kanban/KanbanTaskDialog");
const { kanbanStore } = await import("@/stores/kanbanStore");
const { environmentStore } = await import("@/stores/environmentStore");
const { buildPipelineStore } = await import("@/stores/buildPipelineStore");
const { configStore } = await import("@/stores/configStore");
const { prMonitorStore } = await import("@/stores/prMonitorStore");
const { buildPipelineFixture } = await import("@/test/build-pipeline-fixture");
const { keyInformation } = await import("@/components/build-pipeline/key-information-test-fixture");

const initialEnvironmentState = appCommandStore(environmentStore).getState();
const initialKanbanState = appCommandStore(kanbanStore).getState();
const initialConfig = appCommandStore(configStore).getState().config;
const PR_URL = "https://github.com/o/r/pull/42";
const PR_DESTINATION = {
  expectedPrUrl: PR_URL,
  expectedBaseRef: "dev",
  expectedTargetBranch: "dev",
};

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return kanbanTask({
    id: "task-1",
    projectId: "project-1",
    title: "Tabbed ticket",
    description: "A description",
    acceptanceCriteria: "- Works",
    status: "backlog",
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    comments: [{ id: "c1", text: "🔨 Build started", createdAt: "2026-01-01T00:00:00.000Z" }],
    images: [],
    ...overrides,
  } as KanbanTask);
}

/** A finished build of task-1 with Notes, in env-1. */
function withNotes() {
  appCommandStore(buildPipelineStore)
    .getState()
    .replacePipeline(
      buildPipelineFixture({
        id: "pipeline-1",
        taskId: "task-1",
        phase: "complete",
        backendRevision: 3,
        keyInformation,
      }),
    );
}

/** env-1's pull request, open, as GitHub reports it; `ready` makes it mergeable now. */
function withPullRequest(ready: boolean) {
  appCommandStore(configStore).setState({
    config: {
      ...initialConfig,
      repositories: {
        ...initialConfig.repositories,
        "project-1": {
          ...initialConfig.repositories["project-1"],
          defaultBranch: "dev",
          prBaseBranch: "",
        },
      },
    },
  });
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: "env-1",
        projectId: "project-1",
        name: "build",
        branch: "build",
        status: "running",
        environmentType: "local",
        prUrl: PR_URL,
        prState: "open",
        prBaseBranch: "dev",
        hasMergeConflicts: false,
        prMergeability: ready ? "clean" : "unavailable",
      } as never,
    ],
  });
  const store = appCommandStore(prMonitorStore);
  store.setState({
    syncStatus: "current",
    states: new Map([
      [
        "env-1",
        {
          environmentId: "env-1",
          mode: "normal",
          checkInProgress: false,
          consecutiveErrors: 0,
          lastCheckAt: "2026-01-01T00:00:00.000Z",
          lastSuccessfulCheckAt: "2026-01-01T00:00:00.000Z",
          prUrl: PR_URL,
          prState: "open",
          hasMergeConflicts: false,
          checkSummary: { passed: 3, total: 3, pending: 0 },
          prTitle: "fix: a title",
        } as never,
      ],
    ]),
  });
}

/** The ticket bar's Merge options, opened from its Merge button. */
function openMergeOptions(bar: HTMLElement) {
  fireEvent.click(within(bar).getByRole("button", { name: "Merge" }));
  const dialog = screen.getByRole("alertdialog", { name: "Merge pull request" });
  return { dialog, options: within(within(dialog).getByRole("group", { name: "Merge options" })) };
}

function tab(name: "Ticket" | "Notes") {
  return screen.getByRole("tab", { name });
}

describe("the ticket view's tabs", () => {
  let logs: LogCapture;

  beforeEach(() => {
    logs = captureLogs();
    cleanup();
    startBuildMock.mockClear();
    navigateToBuildMock.mockClear();
    mergeEnvironmentPrMock.mockClear();
    openInBrowserMock.mockClear();
    setEnvironmentAutoMergeMock.mockClear();
    toastErrorMock.mockClear();
    toastSuccessMock.mockClear();
    toastWarningMock.mockClear();
    appCommandStore(kanbanStore).setState({ ...initialKanbanState, tasks: [] });
    appCommandStore(environmentStore).setState({ ...initialEnvironmentState, environments: [] });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
    });
    appCommandStore(prMonitorStore).setState({ states: new Map(), syncStatus: "idle" });
    appCommandStore(configStore).setState({ config: initialConfig });
  });

  afterEach(() => {
    cleanup();
    cleanupNodeScopes();
    logs.restore();
  });

  afterAll(() => {
    mock.module("@/hooks/useBuildPipeline", () => realUseBuildPipelineSnapshot);
    mock.module("@/lib/backend", () => realBackendSnapshot);
    mock.module("@/lib/backend/kept-test-results", () => realKeptTestResultsSnapshot);
    mock.restore();
  });

  test("a body-free board row reads the ticket whole on open and offers no edit until then (network-bytes 2002)", async () => {
    const refreshTask = mock(async () => true);
    appCommandStore(kanbanStore).setState({ refreshTask });
    const row = makeTask({
      description: "",
      acceptanceCriteria: "",
      sections: { summary: "A short excerpt" },
      comments: [],
      commentCount: 1,
      bodyOmitted: true,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const view = renderInAppCommandScope(
      <KanbanTaskDialog task={row} open onOpenChange={() => {}} />,
    );
    await waitFor(() => expect(refreshTask).toHaveBeenCalledWith("project-1", "task-1"));
    expect(screen.getByRole("status", { name: "Loading the ticket" })).toBeTruthy();
    const edit = screen.getByRole("button", { name: "Edit" }) as HTMLButtonElement;
    expect(edit.disabled).toBe(true);
    // The same version is read once, not on every render.
    view.rerender(<KanbanTaskDialog task={{ ...row }} open onOpenChange={() => {}} />);
    expect(refreshTask).toHaveBeenCalledTimes(1);

    // The whole ticket arrives.
    view.rerender(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    expect(screen.queryByRole("status", { name: "Loading the ticket" }) === null).toBe(true);
    expect((screen.getByRole("button", { name: "Edit" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(refreshTask).toHaveBeenCalledTimes(1);
  });

  test("retries the same body-free ticket after failed and superseded reads", async () => {
    const refreshTask = mock(async () => true)
      .mockRejectedValueOnce(new Error("read failed"))
      .mockResolvedValueOnce(false);
    appCommandStore(kanbanStore).setState({ refreshTask });
    const row = makeTask({ bodyOmitted: true });
    const dialog = (open: boolean, task = row) => (
      <KanbanTaskDialog task={task} open={open} onOpenChange={() => {}} />
    );
    const view = renderInAppCommandScope(dialog(true));

    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(refreshTask).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    });
    expect((screen.getByRole("button", { name: "Edit" }) as HTMLButtonElement).disabled).toBe(true);
    view.rerender(dialog(false));
    view.rerender(dialog(true));
    await waitFor(() => expect(refreshTask).toHaveBeenCalledTimes(3));

    view.rerender(dialog(true, makeTask()));
    expect((screen.getByRole("button", { name: "Edit" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  test("are a tablist, Ticket first and Notes second", () => {
    withNotes();
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    const list = screen.getByRole("tablist", { name: "Ticket view" });
    // Keyboard users start on the selected tab, never on Delete.
    expect(document.activeElement).toBe(tab("Ticket"));
    expect(
      within(list)
        .getAllByRole("tab")
        .map((node) => node.textContent),
    ).toEqual(["Ticket", "Notes"]);
  });

  test("a ticket opened from Review with Notes opens on Notes", () => {
    withNotes();
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ status: "review", buildPipelineId: "pipeline-1" })}
        open
        onOpenChange={() => {}}
        openedFrom="review"
      />,
    );
    expect(tab("Notes").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("ticket-notes-tab")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Key information sections" })).toBeTruthy();
  });

  test("Notes offers retry after a summary-backed pipeline read fails", async () => {
    const full = buildPipelineFixture({
      id: "pipeline-1",
      taskId: "task-1",
      phase: "complete",
      backendRevision: 3,
      keyInformation,
    });
    const summary = { ...omitBuildPipelineListDetail(full), detailOmitted: true };
    const client = new FakeNodeClient();
    const first = Promise.withResolvers<never>();
    client.respond("get_build_pipeline", () => first.promise);
    const { scope } = renderInNodeScope(
      <KanbanTaskDialog
        task={makeTask({ status: "review", buildPipelineId: full.id })}
        open
        openedFrom="review"
        onOpenChange={() => {}}
      />,
      { client },
    );
    act(() => scope.store(buildPipelineStore).getState().replacePipeline(summary));
    expect(screen.getByText("Loading Notes…")).toBeTruthy();
    expect(tab("Notes").hasAttribute("disabled")).toBe(true);
    // Fail the read the Notes tab issued, once it has been issued: rejecting
    // the response before anything awaits it is an unhandled rejection.
    await waitFor(() =>
      expect(client.invocations.some(({ command }) => command === "get_build_pipeline")).toBe(true),
    );
    await act(async () => first.reject(new Error("offline")));
    expect(screen.getByText("Could not load Notes.")).toBeTruthy();
    client.respond("get_build_pipeline", {
      version: BUILD_PIPELINE_VERSION,
      id: full.id,
      projectId: full.projectId,
      environmentId: full.environmentId,
      revision: full.backendRevision,
      updatedAt: full.createdAt,
      snapshot: full,
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByTestId("ticket-notes-tab")).toBeTruthy());
    expect(tab("Notes").hasAttribute("disabled")).toBe(false);
  });

  test("any other ticket opens on Ticket, and Notes is a click away", () => {
    withNotes();
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ status: "in-progress" })}
        open
        onOpenChange={() => {}}
        openedFrom="in-progress"
      />,
    );
    expect(tab("Ticket").getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByTestId("ticket-notes-tab") === null).toBe(true);
    // Radix tabs select on mouse down; keyboard users arrow across the list.
    fireEvent.mouseDown(tab("Notes"), { button: 0 });
    expect(tab("Notes").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("ticket-notes-tab")).toBeTruthy();
  });

  test("a Review ticket without Notes opens on Ticket, with Notes disabled and the reason shown", () => {
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ status: "review" })}
        open
        onOpenChange={() => {}}
        openedFrom="review"
      />,
    );
    expect(tab("Ticket").getAttribute("aria-selected")).toBe("true");
    expect((tab("Notes") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("ticket-notes-unavailable").textContent).toBe(
      "No build has run for this ticket yet.",
    );
  });

  test("a ticket whose environment was deleted still gives its test results", async () => {
    listKeptTestResults.mockResolvedValueOnce(keptTestResults());
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    fireEvent.mouseDown(await screen.findByRole("tab", { name: "Test results" }), { button: 0 });
    const results = within(await screen.findByTestId("ticket-test-results-tab"));
    expect(listKeptTestResults).toHaveBeenCalledWith("project-1", "task-1");
    expect(results.getByText("46 tests passed, 0 failed, 1 skipped.")).toBeTruthy();
    expect(results.getByText("Exit code 101", { exact: false }).textContent).toBe(
      "44 tests passed, 2 failed, 1 skipped · Exit code 101 · 61 seconds",
    );
    expect(results.getByLabelText("Output").textContent).toContain("46 passed; 0 failed");
    expect(results.getByText(/newer runs used the room/)).toBeTruthy();
    // A check has no tests to count.
    expect(results.getByText("Exit code 0 · 12 seconds")).toBeTruthy();
    expect(screen.getByTestId("ticket-notes-unavailable").textContent).toBe(
      "Its build was deleted. Its test results are kept.",
    );
  });

  test("earlier results load below the newest, and a failed read can be tried again", async () => {
    listKeptTestResults.mockResolvedValueOnce({ ...keptTestResults(), nextBefore: "earlier" });
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    fireEvent.mouseDown(await screen.findByRole("tab", { name: "Test results" }), { button: 0 });
    const results = within(await screen.findByTestId("ticket-test-results-tab"));
    const more = () => results.queryByRole("button", { name: "Load earlier results" });

    listKeptTestResults.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(more()!);
    expect((await results.findByRole("alert")).textContent).toContain("could not be loaded");

    listKeptTestResults.mockResolvedValueOnce(earlierKeptTestResults());
    fireEvent.click(more()!);
    expect(await results.findByText("31 tests passed, 0 failed, 0 skipped.")).toBeTruthy();
    expect(results.getByText("46 tests passed, 0 failed, 1 skipped.")).toBeTruthy();
    expect(listKeptTestResults).toHaveBeenLastCalledWith("project-1", "task-1", "earlier");
    expect(results.queryByRole("alert") === null).toBe(true);
    expect(more() === null).toBe(true);
  });

  test("a ticket without kept results, or an older backend, has no Test results tab", async () => {
    listKeptTestResults.mockRejectedValueOnce(new Error("Unknown command"));
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    await waitFor(() => expect(listKeptTestResults).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole("tab", { name: "Test results" }) === null).toBe(true);
  });

  test("the header shows when the ticket was created and last updated", () => {
    // Past the whole minute, as the header's clock reads time to the minute.
    const createdAt = new Date(Date.now() - 2 * 86400 * 1000 - 120_000).toISOString();
    const updatedAt = new Date(Date.now() - 5 * 60_000 - 120_000).toISOString();
    renderInAppCommandScope(
      <KanbanTaskDialog task={makeTask({ createdAt, updatedAt })} open onOpenChange={() => {}} />,
    );
    const created = screen.getByTestId("ticket-created-at");
    expect(created.textContent).toBe("Created 2d ago");
    expect(created.getAttribute("title")).toStartWith("Created ");
    expect(created.getAttribute("datetime")).toBe(createdAt);
    const updated = screen.getByTestId("ticket-updated-at");
    expect(updated.textContent).toMatch(/^Updated [56]m ago$/);
    expect(updated.getAttribute("datetime")).toBe(updatedAt);
    cleanup();

    // Never edited, or from a backend without updatedAt: Created alone.
    renderInAppCommandScope(
      <KanbanTaskDialog task={makeTask({ createdAt })} open onOpenChange={() => {}} />,
    );
    expect(screen.getByTestId("ticket-times").textContent).toBe("Created 2d ago");
    expect(screen.queryByTestId("ticket-updated-at") === null).toBe(true);
  });

  test("the Ticket tab indexes every section as a link and jumps to it", () => {
    renderInAppCommandScope(
      <KanbanTaskDialog task={makeTask({ prUrl: PR_URL })} open onOpenChange={() => {}} />,
    );
    const index = screen.getByRole("navigation", { name: "Ticket sections" });
    const links = within(index).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      "Summary",
      "Acceptance criteria",
      "Delivery",
      "Images",
      "Comments and activity",
      "Pull request",
    ]);
    const column = screen.getByTestId("ticket-view-scroll");
    const scrollTo = mock(() => {});
    column.scrollTo = scrollTo as never;
    Object.defineProperty(column, "scrollHeight", { configurable: true, value: 4000 });
    Object.defineProperty(column, "clientHeight", { configurable: true, value: 400 });
    const target = screen.getByRole("region", { name: "Comments and activity" });
    target.getBoundingClientRect = () => ({ top: 900 }) as DOMRect;
    const link = within(index).getByRole("link", { name: "Comments and activity" });
    expect(link.getAttribute("href")).toBe(`#${target.id}`);
    fireEvent.click(link);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(link.getAttribute("aria-current")).toBe("location");
    // One column: every section is in it, none beside another.
    const flow = screen.getByTestId("ticket-document-column");
    expect(flow.className).toContain("flex-col");
    expect(screen.queryByTestId("ticket-sections-grid") === null).toBe(true);
    expect(flow.contains(screen.getByTestId("ticket-tile-acceptanceCriteria"))).toBe(true);
  });

  test("the Ticket tab's bar stays outside its scrolling column, with working Build and Edit", () => {
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    const bar = screen.getByRole("toolbar", { name: "Ticket actions" });
    const column = screen.getByTestId("ticket-view-scroll");
    expect(column.contains(bar)).toBe(false);
    expect(bar.className).toContain("sticky");
    column.scrollTop = 600;
    fireEvent.scroll(column);
    expect(screen.getByRole("toolbar", { name: "Ticket actions" })).toBe(bar);

    const edit = within(bar).getByRole("button", { name: "Edit" }) as HTMLButtonElement;
    fireEvent.click(edit);
    expect(screen.getByLabelText("Ticket text")).toBeTruthy();
    expect(edit.disabled).toBe(true);

    const build = within(bar).getByRole("button", { name: "Build…" }) as HTMLButtonElement;
    expect(build.disabled).toBe(false);
    fireEvent.click(build);
    expect(screen.getByRole("button", { name: "Start build" })).toBeTruthy();
  });

  test("Build is disabled while a build of the ticket runs", () => {
    appCommandStore(buildPipelineStore)
      .getState()
      .replacePipeline(buildPipelineFixture({ taskId: "task-1", phase: "building" }));
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    const bar = screen.getByRole("toolbar", { name: "Ticket actions" });
    expect(
      (within(bar).getByRole("button", { name: "Build…" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("the Notes tab's bar shows the PR state, and its merge options hold merging until it is ready", () => {
    withNotes();
    withPullRequest(false);
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ status: "review", environmentId: "env-1" })}
        open
        onOpenChange={() => {}}
        openedFrom="review"
      />,
    );
    const bar = screen.getByRole("toolbar", { name: "Pull request actions" });
    const column = screen.getByTestId("ticket-notes-scroll");
    expect(column.contains(bar)).toBe(false);
    expect(within(bar).getByTestId("ticket-pr-state").textContent).toBe("Draft");
    expect(within(bar).getByTestId("ticket-pr-checks").textContent).toBe("3 checks passed");
    expect(within(bar).getByRole("button", { name: "Auto-merge" })).toBeTruthy();
    expect(within(bar).queryByRole("button", { name: /Integrate/ }) === null).toBe(true);
    // Merge opens the options while checks are pending; merging now waits.
    const merge = within(bar).getByRole("button", { name: "Merge" }) as HTMLButtonElement;
    expect(merge.disabled).toBe(false);
    const { options } = openMergeOptions(bar);
    expect((options.getByRole("button", { name: "Merge PR" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(options.getAllByText(/The pull request is a draft\./).length > 0).toBe(true);
    expect(options.getByRole("note").textContent).toBe(
      "Auto-merge will wait: The pull request is a draft.",
    );
    expect(
      (options.getByRole("button", { name: "Auto-merge & Cleanup" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    // The ticket view cannot launch Resolve or retry a failed cleanup.
    expect(options.queryByRole("button", { name: "Resolve" }) === null).toBe(true);
    expect(options.queryByRole("button", { name: "Merge & Cleanup" }) === null).toBe(true);
    expect(mergeEnvironmentPrMock).not.toHaveBeenCalled();
  });

  test("Auto-merge & Cleanup is offered from the ticket bar while checks are pending", async () => {
    withNotes();
    withPullRequest(false);
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ status: "review", environmentId: "env-1" })}
        open
        onOpenChange={() => {}}
        openedFrom="review"
      />,
    );
    const bar = screen.getByRole("toolbar", { name: "Pull request actions" });
    const { options } = openMergeOptions(bar);
    await act(async () => {
      fireEvent.click(options.getByRole("button", { name: "Auto-merge & Cleanup" }));
    });
    expect(screen.queryByRole("alertdialog", { name: "Merge pull request" }) === null).toBe(true);
    await waitFor(() =>
      expect(setEnvironmentAutoMergeMock).toHaveBeenCalledWith("env-1", true, true, PR_DESTINATION),
    );
    expect(mergeEnvironmentPrMock).not.toHaveBeenCalled();
    // A draft needs someone to act, so the toast warns what it waits for.
    await waitFor(() =>
      expect(toastWarningMock).toHaveBeenCalledWith("Auto-merge & Cleanup is on", {
        description: "Waiting: The pull request is a draft.",
        id: "auto-merge-cleanup-env-1",
      }),
    );
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("the Notes tab's bar says in full what the tests before a merge wait for", () => {
    withNotes();
    withPullRequest(true);
    const { config } = appCommandStore(configStore).getState();
    appCommandStore(configStore).setState({
      config: { ...config, global: { ...config.global, autoMergeRequireChecks: false } },
    });
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((environment) => ({
        ...environment,
        prPipelineResult: {
          status: "running" as const,
          prUrl: PR_URL,
          source: "merge-check" as const,
          held: true,
          reason: "The machine has no room for the tests.",
        },
      })),
    }));
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ status: "review", environmentId: "env-1" })}
        open
        onOpenChange={() => {}}
        openedFrom="review"
      />,
    );
    const bar = screen.getByRole("toolbar", { name: "Pull request actions" });
    // Once: the shortened detail beside the state steps aside.
    expect(within(bar).getAllByText(/The machine has no room for the tests\./)).toHaveLength(1);
    expect(within(bar).getByTestId("merge-check-note").textContent).toContain("on hold");
  });

  test("Merge is enabled when the PR is ready, and merges only after the click is confirmed", async () => {
    withNotes();
    withPullRequest(true);
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ status: "review", environmentId: "env-1" })}
        open
        onOpenChange={() => {}}
        openedFrom="review"
      />,
    );
    const bar = screen.getByRole("toolbar", { name: "Pull request actions" });
    expect(within(bar).getByTestId("ticket-pr-state").textContent).toBe("Ready to merge");
    const merge = within(bar).getByRole("button", { name: "Merge" }) as HTMLButtonElement;
    expect(merge.disabled).toBe(false);
    const { dialog, options } = openMergeOptions(bar);
    const link = within(dialog).getByRole("link", {
      name: "#42 fix: a title (opens the pull request on GitHub)",
    });
    fireEvent.click(link);
    expect(openInBrowserMock).toHaveBeenCalledWith(PR_URL);
    expect(screen.getByRole("alertdialog", { name: "Merge pull request" })).toBeTruthy();
    expect(mergeEnvironmentPrMock).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(options.getByRole("button", { name: "Merge PR" }));
    });
    await waitFor(() =>
      expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
        "env-1",
        "squash",
        true,
        false,
        PR_DESTINATION,
      ),
    );
  });

  test("clicking the title on Notes edits on the Ticket tab, where Save and Cancel are", () => {
    withNotes();
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ status: "review", buildPipelineId: "pipeline-1" })}
        open
        onOpenChange={() => {}}
        openedFrom="review"
      />,
    );
    expect(tab("Notes").getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("heading", { name: "Tabbed ticket" }));
    expect(tab("Ticket").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByLabelText("Ticket title")).toBeTruthy();
    expect(screen.getByLabelText("Ticket text")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  test("a merge that fails says so, and the PR is left for another try", async () => {
    withNotes();
    withPullRequest(true);
    mergeEnvironmentPrMock.mockImplementationOnce(async () => {
      throw new Error("Base branch was modified");
    });
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ status: "review", environmentId: "env-1" })}
        open
        onOpenChange={() => {}}
        openedFrom="review"
      />,
    );
    const bar = screen.getByRole("toolbar", { name: "Pull request actions" });
    const { options } = openMergeOptions(bar);
    await act(async () => {
      fireEvent.click(options.getByRole("button", { name: "Merge PR" }));
    });
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("The pull request could not be merged", {
        description: "Base branch was modified",
      }),
    );
    expect(logs.records()).toContainEqual(
      expect.objectContaining({ level: "error", area: "web.kanban", event: "pr.merge-failed" }),
    );
    await waitFor(() =>
      expect(
        (within(bar).getByRole("button", { name: "Merge" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
  });

  test("Merge says why it is disabled when the build's environment is not on this machine", () => {
    withNotes();
    renderInAppCommandScope(
      <KanbanTaskDialog
        task={makeTask({ status: "review", buildPipelineId: "pipeline-1" })}
        open
        onOpenChange={() => {}}
        openedFrom="review"
      />,
    );
    const bar = screen.getByRole("toolbar", { name: "Pull request actions" });
    const merge = within(bar).getByRole("button", { name: "Merge" }) as HTMLButtonElement;
    expect(merge.disabled).toBe(true);
    expect(merge.getAttribute("aria-description")).toBe(
      "The build's environment is not on this machine",
    );
    expect(merge.parentElement?.getAttribute("title")).toBe(
      "The build's environment is not on this machine",
    );
  });
});
