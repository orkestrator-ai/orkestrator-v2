import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type {
  GitHubPullRequestCheck,
  GitHubPullRequestDetail,
  GitHubPullRequestListItem,
} from "@orkestrator/protocol/github-pull-requests";
import type { GitHubCheckFixResult } from "@orkestrator/protocol/github-pull-request-checks";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import { pullRequestsStore } from "@/stores/pullRequestsStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  mockToastError,
  mockToastInfo,
  mockToastSuccess,
  mockToastWarning,
} from "../../../../../tests/mocks/sonner";
import { PullRequestList } from "./PullRequestList";
import { PullRequestView } from "./PullRequestView";
import {
  callsFor,
  deferred,
  installBackend,
  makeDetail,
  makeFiles,
  makeList,
  makeListItem,
  prRef,
  resetBackend,
  resetPullRequestsStore,
} from "./pull-request-test-fixtures";

const jobUrl = (run: number, job: number) =>
  `https://github.com/acme/widget/actions/runs/${run}/job/${job}`;
const unit: GitHubPullRequestCheck = {
  name: "unit",
  context: "GitHub Actions",
  conclusion: "failure",
  detailsUrl: jobUrl(50, 11),
  githubActions: true,
};
const deploy: GitHubPullRequestCheck = {
  name: "deploy",
  context: "Vercel",
  conclusion: "failure",
  detailsUrl: "https://vercel.example/d/1",
  summary: "Deployment failed",
};
const failing = (overrides: Partial<GitHubPullRequestDetail> = {}) =>
  makeDetail({ checks: [unit, deploy], ...overrides });

const started: GitHubCheckFixResult = {
  outcome: "started",
  headSha: "abc",
  projectId: "project-1",
  environment: { id: "env-fix", name: "fix-checks-pr-42" },
  otherEnvironments: [],
};
const jobLog = {
  jobId: 11,
  jobName: "unit",
  htmlUrl: jobUrl(50, 11),
  failedSteps: ["Run tests"],
  annotations: [{ level: "failure", message: "expected 1", path: "a.test.ts", line: 4 }],
  log: "expected 1, got 2",
  truncated: true,
};

function trackProject(gitUrl = "git@github.com:acme/widget.git") {
  appCommandStore(projectStore).setState({
    projects: [{ id: "project-1", name: "widget", gitUrl, localPath: null, addedAt: "", order: 0 }],
  });
}

const openExternal = mock(async (_url: string) => undefined);
const originalOrkestrator = window.orkestrator;
let restoreDomains: () => void;
beforeEach(() => {
  openExternal.mockClear();
  window.orkestrator = {
    ...originalOrkestrator,
    shell: { openExternal },
  } as typeof window.orkestrator;
  const domains = spyOn(getWindowScope().commandScope().client.domains, "get").mockReturnValue({
    "pull-requests": { min: 1, max: 4 },
  });
  restoreDomains = () => domains.mockRestore();
  resetPullRequestsStore();
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(uiStore).setState({ selectedProjectId: null, selectedEnvironmentId: null });
  trackProject();
  for (const toast of [mockToastError, mockToastInfo, mockToastSuccess, mockToastWarning]) {
    toast.mockClear();
  }
});
afterEach(() => {
  window.orkestrator = originalOrkestrator;
  restoreDomains();
  cleanup();
  resetBackend();
});

function backend(
  detail: () => GitHubPullRequestDetail,
  handlers: Parameters<typeof installBackend>[0] = {},
) {
  installBackend({
    get_github_pull_request: detail,
    get_github_pull_request_files: () => makeFiles(),
    get_github_pull_request_timeline: () => ({ ref: prRef, items: [], truncated: false }),
    fix_github_pull_request_checks: () => started,
    get_github_failed_check_log: () => jobLog,
    ...handlers,
  });
}

function renderView(initialView?: "code") {
  return renderInAppCommandScope(
    <PullRequestView pullRequest={prRef} layout="sidebar" initialView={initialView} />,
  );
}

async function openMarker() {
  const marker = await screen.findByTestId("checks-summary");
  fireEvent.keyDown(marker, { key: "Enter" });
  return screen.findByTestId("failed-checks-menu");
}

const item = (menu: HTMLElement, name: string) =>
  within(menu).getByText(name).closest<HTMLElement>('[role="menuitem"]')!;
const isDisabled = (element: HTMLElement) => element.getAttribute("aria-disabled") === "true";

describe("the failing marker", () => {
  test("lists the failed checks and both actions, on another tab too", async () => {
    backend(() => failing({ checks: [unit, deploy, { name: "ok", conclusion: "success" }] }));
    renderView("code");
    const menu = await openMarker();
    expect(within(menu).getByText("unit")).toBeTruthy();
    expect(within(menu).getByText("Deployment failed")).toBeTruthy();
    expect(within(menu).queryByText("ok") === null).toBe(true);
    expect(isDisabled(item(menu, "Fix with agent"))).toBe(false);
    expect(isDisabled(item(menu, "Re-run failed jobs"))).toBe(false);
  });

  test("is plain text when nothing has failed", async () => {
    backend(() =>
      failing({ checks: [{ name: "ok", conclusion: "pending" }], checksState: "pending" }),
    );
    renderView();
    const marker = await screen.findByTestId("checks-summary");
    expect(marker.tagName).toBe("SPAN");
    expect(marker.textContent).toBe("1 pending");
  });

  test("a failed job opens its log in the summary; another system's check opens its link", async () => {
    backend(() => failing());
    renderView("code");
    fireEvent.click(item(await openMarker(), "unit"));
    const log = await screen.findByLabelText("End of the log of unit");
    expect(log.textContent).toBe("expected 1, got 2");
    expect(callsFor("get_github_failed_check_log")).toEqual([
      { owner: "acme", repo: "widget", jobId: 11, runId: 50, headSha: "abc1234def5678" },
    ]);

    fireEvent.click(item(await openMarker(), "deploy"));
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://vercel.example/d/1"));
  });

  test("starts an environment and opens it", async () => {
    backend(() => failing());
    renderView();
    fireEvent.click(item(await openMarker(), "Fix with agent"));
    await waitFor(() =>
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-fix"),
    );
    expect(callsFor("fix_github_pull_request_checks")).toEqual([
      { owner: "acme", repo: "widget", number: 42 },
    ]);
  });

  test("says which other environments will need the fix", async () => {
    backend(() => failing(), {
      fix_github_pull_request_checks: () => ({
        ...started,
        otherEnvironments: [{ id: "env-a", name: "author-work" }],
      }),
    });
    renderView();
    fireEvent.click(item(await openMarker(), "Fix with agent"));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
    const options = mockToastSuccess.mock.calls.at(-1)?.[1] as { description: string };
    expect(options.description).toContain("“author-work” also works on this branch");
  });

  test("offers the environment that already fixes this commit instead of opening it", async () => {
    backend(() => failing(), {
      fix_github_pull_request_checks: () => ({ ...started, outcome: "existing" }),
    });
    renderView();
    fireEvent.click(item(await openMarker(), "Fix with agent"));
    await waitFor(() => expect(mockToastInfo).toHaveBeenCalled());
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
    const { action } = mockToastInfo.mock.calls.at(-1)![1] as {
      action: { label: string; onClick: () => void };
    };
    expect(action.label).toBe("Open environment");
    act(() => action.onClick());
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-fix");
  });

  test("says so when nothing fails by the time it is asked", async () => {
    backend(() => failing(), {
      fix_github_pull_request_checks: () => ({
        ...started,
        outcome: "not-failing",
        environment: undefined,
      }),
    });
    renderView();
    fireEvent.click(item(await openMarker(), "Fix with agent"));
    await waitFor(() =>
      expect(mockToastInfo.mock.calls.at(-1)?.[0]).toBe("The latest commit has no failing checks"),
    );
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
  });

  test("reports why an environment could not start, and can be tried again", async () => {
    backend(() => failing(), {
      fix_github_pull_request_checks: () => {
        throw new Error("The GitHub credential can't read this repository's checks.");
      },
    });
    renderView();
    fireEvent.click(item(await openMarker(), "Fix with agent"));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    const [title, options] = mockToastError.mock.calls.at(-1) as [string, { description: string }];
    expect(title).toBe("Could not start an environment for these checks");
    expect(options.description).toContain("can't read this repository's checks");
    expect(isDisabled(item(await openMarker(), "Fix with agent"))).toBe(false);
  });

  test("cannot start twice while a launch is running", async () => {
    const launch = deferred<GitHubCheckFixResult>();
    backend(() => failing(), { fix_github_pull_request_checks: () => launch.promise });
    renderView();
    fireEvent.click(item(await openMarker(), "Fix with agent"));
    const again = item(await openMarker(), "Fix with agent");
    expect(isDisabled(again)).toBe(true);
    expect(again.textContent).toContain("Starting an environment…");
    await act(async () => launch.resolve(started));
  });

  test.each([
    ["a fork", failing({ isCrossRepository: true }), undefined, "comes from a fork"],
    ["no project", failing(), "https://github.com/acme/other", "isn't a project in Orkestrator"],
  ])("disables Fix with agent for %s and says why", async (_label, detail, gitUrl, reason) => {
    if (gitUrl) trackProject(gitUrl);
    backend(() => detail);
    renderView();
    const fix = item(await openMarker(), "Fix with agent");
    expect(isDisabled(fix)).toBe(true);
    expect(fix.textContent).toContain(reason);
  });

  test("offers no re-run when only another CI system failed", async () => {
    backend(() => failing({ checks: [deploy] }));
    renderView();
    const menu = await openMarker();
    expect(isDisabled(item(menu, "Re-run failed jobs"))).toBe(true);
    expect(isDisabled(item(menu, "Fix with agent"))).toBe(false);
  });

  test("re-run shows the jobs as running although GitHub still reports the old attempt", async () => {
    let checks = [unit];
    backend(() => failing({ checks }), {
      rerun_github_pull_request_failed_checks: () => ({
        runIds: [50],
        attempts: [jobUrl(50, 11)],
        failures: [],
      }),
    });
    renderView();
    fireEvent.click(item(await openMarker(), "Re-run failed jobs"));
    await waitFor(() => expect(screen.getByTestId("checks-summary").textContent).toBe("1 pending"));
    await waitFor(() => expect(callsFor("get_github_pull_request")).toHaveLength(2));
    expect(screen.getByTestId("checks-summary").textContent).toBe("1 pending");

    // The new attempt has its own job, so its result is shown as reported.
    checks = [{ ...unit, detailsUrl: jobUrl(50, 12) }];
    await act(() => appCommandStore(pullRequestsStore).getState().loadDetail(prRef));
    expect(screen.getByTestId("checks-summary").textContent).toBe("1 failing");
  });

  test("warns when only some workflows were re-run, and keeps the others failed", async () => {
    const lint: GitHubPullRequestCheck = { ...unit, name: "lint", detailsUrl: jobUrl(51, 12) };
    let checks = [unit, lint];
    backend(() => failing({ checks }), {
      rerun_github_pull_request_failed_checks: () => ({
        runIds: [50],
        attempts: [jobUrl(50, 11)],
        failures: [{ runId: 51, message: "This workflow is already running" }],
      }),
    });
    renderView();
    fireEvent.click(item(await openMarker(), "Re-run failed jobs"));
    await waitFor(() => expect(mockToastWarning).toHaveBeenCalled());
    expect(mockToastWarning.mock.calls.at(-1)).toEqual([
      "Some failed jobs could not be re-run",
      { description: "This workflow is already running" },
    ]);
    const menu = await openMarker();
    expect(within(menu).getByText("lint")).toBeTruthy();
    expect(within(menu).queryByText("unit") === null).toBe(true);

    // Its new attempt passed: that ends the wait, which outlives this test's store reset.
    checks = [{ ...unit, conclusion: "success", detailsUrl: jobUrl(50, 13) }, lint];
    await act(() => appCommandStore(pullRequestsStore).getState().loadDetail(prRef));
    expect(screen.getByTestId("checks-summary").textContent).toContain("1 failing");
  });

  test("offers no re-run for another CI system that links to an Actions job", async () => {
    backend(() => failing({ checks: [{ ...unit, githubActions: undefined }] }));
    renderView();
    expect(isDisabled(item(await openMarker(), "Re-run failed jobs"))).toBe(true);
  });

  test("reports a refused re-run and leaves the checks failed", async () => {
    backend(() => failing({ checks: [unit] }), {
      rerun_github_pull_request_failed_checks: () => {
        throw new Error("This workflow is already running");
      },
    });
    renderView();
    fireEvent.click(item(await openMarker(), "Re-run failed jobs"));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(screen.getByTestId("checks-summary").textContent).toBe("1 failing");
  });
});

describe("a failed check in the summary", () => {
  const checks = () => screen.findByTestId("pull-request-checks");

  test("expands to its failed steps, annotations, log and full-log link", async () => {
    backend(() => failing());
    renderView();
    const row = within(await checks()).getByRole("button", { name: /^Failed ?unit/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(row);
    const panel = await screen.findByTestId("failed-check-log");
    expect(await within(panel).findByText("Run tests")).toBeTruthy();
    expect(panel.textContent).toContain("a.test.ts:4 expected 1");
    expect(panel.textContent).toContain("expected 1, got 2");
    fireEvent.click(within(panel).getByRole("button", { name: "Open the full log on GitHub" }));
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(jobUrl(50, 11)));
  });

  test("says a log is cut only when part of the failure is missing", async () => {
    let truncated = false;
    backend(() => failing(), {
      get_github_failed_check_log: () => ({ ...jobLog, truncated }),
    });
    const notice = () => screen.queryByText("Only the end of the failed steps is shown.");
    const view = renderView();
    fireEvent.click(within(await checks()).getByRole("button", { name: /^Failed ?unit/ }));
    expect(await screen.findByLabelText("End of the log of unit")).toBeTruthy();
    expect(notice() === null).toBe(true);

    truncated = true;
    view.unmount();
    renderView();
    fireEvent.click(within(await checks()).getByRole("button", { name: /^Failed ?unit/ }));
    expect(await screen.findByLabelText("End of the log of unit")).toBeTruthy();
    expect(notice() === null).toBe(false);
  });

  test("another system's check shows its summary and link, but no log", async () => {
    backend(() => failing());
    renderView();
    const list = within(await checks());
    expect(list.getByText("Deployment failed")).toBeTruthy();
    expect(list.queryByRole("button", { name: /^Failed ?deploy/ }) === null).toBe(true);
    expect(list.getByRole("button", { name: "Open details for deploy" })).toBeTruthy();
  });

  test("an unreadable log says why, links to it and can be read again", async () => {
    let reads = 0;
    backend(() => failing(), {
      get_github_failed_check_log: () =>
        reads++ === 0
          ? { ...jobLog, log: undefined, unavailableReason: "The log has expired." }
          : jobLog,
    });
    renderView();
    fireEvent.click(within(await checks()).getByRole("button", { name: /^Failed ?unit/ }));
    expect(await screen.findByText("The log has expired.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open the full log on GitHub" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByLabelText("End of the log of unit")).toBeTruthy();
    expect(screen.queryByText("The log has expired.") === null).toBe(true);
  });
});

describe("a pull request in the list", () => {
  async function openRowMenu(overrides: Partial<GitHubPullRequestListItem>) {
    let opened = 0;
    installBackend({
      list_github_pull_requests: () => makeList([makeListItem(42, overrides)]),
      fix_github_pull_request_checks: () => started,
    });
    renderInAppCommandScope(
      <PullRequestList
        projectId="project-1"
        layout="sidebar"
        onOpenPullRequest={() => {
          opened += 1;
        }}
      />,
    );
    const row = await screen.findByTestId("pull-request-row");
    return { row, opened: () => opened };
  }

  test("right-click offers Fix with agent when checks are failing", async () => {
    const { row } = await openRowMenu({ checksState: "failure", isCrossRepository: false });
    fireEvent.contextMenu(row);
    const fix = item(await screen.findByTestId("pull-request-context-menu"), "Fix with agent");
    expect(isDisabled(fix)).toBe(false);
    fireEvent.click(fix);
    await waitFor(() =>
      expect(callsFor("fix_github_pull_request_checks")).toEqual([
        { owner: "acme", repo: "widget", number: 42, projectId: "project-1" },
      ]),
    );
  });

  test.each([
    ["passing", { checksState: "success" }, "No checks are failing."],
    ["still running", { checksState: "pending" }, "No checks are failing."],
    ["from a fork", { checksState: "failure", isCrossRepository: true }, "comes from a fork"],
    ["closed", { checksState: "failure", state: "closed" }, "is not open"],
  ] as const)("is disabled for one that is %s, with the reason", async (_l, overrides, reason) => {
    const { row } = await openRowMenu(overrides);
    fireEvent.contextMenu(row);
    const fix = item(await screen.findByTestId("pull-request-context-menu"), "Fix with agent");
    expect(isDisabled(fix)).toBe(true);
    expect(fix.textContent).toContain(reason);
  });

  test("lifting the finger after press and hold does not also open the pull request", async () => {
    const { row, opened } = await openRowMenu({ checksState: "failure" });
    fireEvent.contextMenu(row);
    await screen.findByTestId("pull-request-context-menu");
    fireEvent.click(row);
    expect(opened()).toBe(0);
    expect(screen.getByTestId("pull-request-context-menu")).toBeTruthy();
  });
});
