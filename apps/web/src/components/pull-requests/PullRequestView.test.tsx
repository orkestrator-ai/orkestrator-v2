import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { GitHubPullRequestDetail } from "@orkestrator/protocol/github-pull-requests";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import type { Environment } from "@/types";
import { uiStore } from "@/stores/uiStore";
import { mockWriteText } from "../../../../../tests/mocks/clipboard";
import { mockToastSuccess } from "../../../../../tests/mocks/sonner";
import { PullRequestView } from "./PullRequestView";
import { mergeBlockedReason, mergeWarning } from "./pull-request-format";
import {
  callsFor,
  installBackend,
  makeDetail,
  makeFiles,
  prRef,
  resetBackend,
  resetPullRequestsStore,
} from "./pull-request-test-fixtures";
import { appCommandStore } from "@/test/app-command-store";

function renderView(
  detail: GitHubPullRequestDetail,
  props: { onSummaryLoaded?: () => void; projectId?: string } = {},
) {
  installBackend({
    get_github_pull_request: () => detail,
    get_github_pull_request_timeline: () => ({ ref: prRef, items: [], truncated: false }),
    get_github_pull_request_files: () => makeFiles(),
    merge_github_pull_request: () => ({
      merged: true,
      sha: "merged-sha",
      branchDeleted: !detail.isCrossRepository,
    }),
  });
  return renderInAppCommandScope(
    <PullRequestView
      pullRequest={prRef}
      layout="sidebar"
      headerActions={<button type="button">Host action</button>}
      {...props}
    />,
  );
}

const originalConfig = appCommandStore(configStore).getState().config;

let restoreDomains: () => void;
beforeEach(() => {
  const domains = spyOn(getWindowScope().commandScope().client.domains, "get").mockReturnValue({
    "pull-requests": { min: 1, max: 4 },
  });
  restoreDomains = () => domains.mockRestore();
  resetPullRequestsStore();
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(projectStore).setState({ projects: [] });
  appCommandStore(configStore).setState({ config: originalConfig });
});

/** A project tracking acme/widget whose settings name `prBaseBranch` as the PR target. */
function trackWidgetProject(prBaseBranch: string, defaultBranch = "main") {
  appCommandStore(projectStore).setState({
    projects: [
      {
        id: "project-widget",
        name: "widget",
        gitUrl: "git@github.com:acme/widget.git",
        localPath: null,
        addedAt: "2026-11-01T00:00:00.000Z",
        order: 0,
      },
    ],
  });
  appCommandStore(configStore).setState({
    config: {
      ...originalConfig,
      repositories: {
        ...originalConfig.repositories,
        "project-widget": {
          ...originalConfig.repositories["project-widget"],
          defaultBranch,
          prBaseBranch,
        },
      },
    },
  });
}

afterEach(() => {
  restoreDomains();
  cleanup();
  resetBackend();
});

describe("PullRequestView", () => {
  test("renders the summary header, metadata and comments", async () => {
    const onSummaryLoaded = mock(() => undefined);
    renderView(makeDetail(), { onSummaryLoaded });

    expect(await screen.findByText("feat: add usage history tab")).toBeTruthy();
    expect(screen.getByText("acme/widget")).toBeTruthy();
    expect(screen.getByText("#42")).toBeTruthy();
    expect(screen.getByTestId("pull-request-state-badge").textContent).toBe("Open");
    expect(screen.getByText("gh pr checkout 42 --repo acme/widget")).toBeTruthy();
    expect(screen.getByText("main")).toBeTruthy();
    expect(screen.getByText("feature/usage")).toBeTruthy();
    expect(screen.getByText("56 files")).toBeTruthy();
    expect(screen.getByText("+3,831")).toBeTruthy();
    expect(screen.getByText("Host action")).toBeTruthy();
    expect(screen.getByTestId("checks-summary").textContent).toBe("1 failing");

    const reviewers = screen.getAllByTestId("pull-request-reviewer");
    expect(reviewers.map((item) => item.getAttribute("title"))).toEqual([
      "grace: approved",
      "linus: review requested",
    ]);
    expect(screen.getByText("enhancement")).toBeTruthy();
    expect(screen.getByText("usage")).toBeTruthy(); // markdown body rendered
    expect(screen.getByText("Comments (1)")).toBeTruthy();
    expect(screen.getByText("This is great.")).toBeTruthy();
    expect(onSummaryLoaded).toHaveBeenCalledWith({
      title: "feat: add usage history tab",
      state: "open",
      isDraft: false,
    });
    // Timeline and files are lazy.
    expect(callsFor("get_github_pull_request_timeline")).toHaveLength(0);
    expect(callsFor("get_github_pull_request_files")).toHaveLength(0);
  });

  test("loads the timeline and files only when their tabs open", async () => {
    renderView(makeDetail());
    await screen.findByText("feat: add usage history tab");

    fireEvent.click(screen.getByRole("tab", { name: "Timeline" }));
    await waitFor(() => expect(callsFor("get_github_pull_request_timeline")).toHaveLength(1));
    expect(await screen.findByText("No activity yet.")).toBeTruthy();
    expect(callsFor("get_github_pull_request_files")).toHaveLength(0);

    fireEvent.click(screen.getByRole("tab", { name: "Code" }));
    await waitFor(() => expect(callsFor("get_github_pull_request_files")).toHaveLength(1));
    expect(await screen.findByText("0 / 1 viewed")).toBeTruthy();
  });

  test("shows an inline credential hint and retries a failed load", async () => {
    let fail = true;
    installBackend({
      get_github_pull_request: () =>
        fail
          ? Promise.reject(new Error("GitHub authentication failed. Check the GitHub credentials."))
          : makeDetail(),
    });
    renderInAppCommandScope(<PullRequestView pullRequest={prRef} layout="page" />);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(/Settings → Version control/)).toBeTruthy();
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("feat: add usage history tab")).toBeTruthy();
  });

  test.each([
    [{ mergeability: "dirty" } as const, /conflicts/],
    [{ mergeability: "behind" } as const, /out of date/],
    [{ mergeability: "blocked" } as const, /required reviews or status checks/],
    [{ mergeability: "unknown" } as const, /still checking/],
    [{ isDraft: true, mergeability: "unavailable" } as const, /Draft pull requests/],
    [
      { viewerPermissions: { canWrite: true, canMerge: false, isAuthor: false } },
      /permission to merge/,
    ],
  ])("disables Merge with a reason (%o)", async (overrides, reason) => {
    renderView(makeDetail(overrides));
    await screen.findByText("feat: add usage history tab");
    const merge = screen.getByRole("button", { name: "Merge" });
    expect(merge.hasAttribute("disabled")).toBe(true);
    expect(screen.getByTestId("merge-reason").textContent).toMatch(reason);
  });

  test("an unstable branch can still merge, with a warning", async () => {
    renderView(makeDetail({ mergeability: "unstable" }));
    await screen.findByText("feat: add usage history tab");
    const merge = screen.getByRole("button", { name: "Merge" });
    expect(merge.hasAttribute("disabled")).toBe(false);
    expect(screen.getByTestId("merge-reason").textContent).toMatch(/failing or still running/);
  });

  test("merging confirms the method and pins the head sha", async () => {
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "01234567-89ab-4000-8000-000000000000",
          branch: "usage-history-0123456789ab",
          prUrl: "https://github.com/acme/widget/pull/42",
        } as Environment,
      ],
    });
    renderView(makeDetail({ headRef: "usage-history-0123456789ab" }));
    await screen.findByText("feat: add usage history tab");
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/will be deleted after merging/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Squash and merge" }));
    await waitFor(() => expect(callsFor("merge_github_pull_request")).toHaveLength(1));
    expect(callsFor("merge_github_pull_request")[0]).toEqual({
      owner: "acme",
      repo: "widget",
      number: 42,
      method: "squash",
      deleteBranch: true,
      expectedHeadSha: "abc1234def5678",
      expectedBaseRef: "main",
      expectedTargetBranch: null,
    });
  });

  test("a branch not created for an environment is kept, such as a release from dev", async () => {
    renderView(makeDetail({ headRef: "dev", baseRef: "main" }));
    await screen.findByText("feat: add usage history tab");
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText(
        "The dev branch will be kept: environment ownership could not be verified.",
      ),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Squash and merge" }));
    await waitFor(() => expect(callsFor("merge_github_pull_request")).toHaveLength(1));
    expect(callsFor("merge_github_pull_request")[0]).toMatchObject({ deleteBranch: false });
  });

  test("merge options truncate visually but keep the full labels and branch explanation", async () => {
    renderView(makeDetail());
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Merge options" }), {
      button: 0,
      ctrlKey: false,
    });
    const content = screen.getByRole("menu");
    // Wide enough for the explanations at desktop sizes, never wider than the
    // space Radix reports beside the trigger. e2e/PullRequestMergeMenu.spec.ts
    // measures the rendered width and the ellipsis in a real browser.
    expect(content.classList.contains("w-96")).toBe(true);
    expect(
      content.classList.contains("max-w-(--radix-dropdown-menu-content-available-width)"),
    ).toBe(true);
    expect(content.classList.contains("w-60")).toBe(false);
    const menu = within(content);
    for (const label of ["Create a merge commit", "Delete branch after merge"]) {
      expect(menu.getByText(label).classList.contains("truncate")).toBe(true);
    }
    const reason = menu.getByText("Only branches created for an environment can be deleted.");
    expect(reason.classList.contains("truncate")).toBe(true);
    expect(reason.title).toBe(reason.textContent);
    fireEvent.keyDown(content, { key: "Escape" });
  });

  test("a fork's merge options truncate its branch explanation but keep the full text", async () => {
    renderView(makeDetail({ isCrossRepository: true, headRepositoryFullName: "grace/widget" }));
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Merge options" }), {
      button: 0,
      ctrlKey: false,
    });
    const menu = within(screen.getByRole("menu"));
    expect(
      menu
        .getByRole("menuitemcheckbox", { name: "Delete branch after merge" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    const reason = menu.getByTestId("merge-keeps-branch-reason");
    expect(reason.textContent).toBe("Branches in a fork are never deleted.");
    expect(reason.classList.contains("truncate")).toBe(true);
    expect(reason.title).toBe("Branches in a fork are never deleted.");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  });

  for (const headRef of ["release-202611091405", "hotfix-deadbeefcafe"]) {
    test(`keeps handwritten matching branch ${headRef} without ownership`, async () => {
      renderView(makeDetail({ headRef }));
      await screen.findByText("feat: add usage history tab");
      fireEvent.pointerDown(screen.getByRole("button", { name: "Merge options" }), {
        button: 0,
        ctrlKey: false,
      });
      expect(
        screen
          .getByRole("menuitemcheckbox", { name: "Delete branch after merge" })
          .getAttribute("aria-disabled"),
      ).toBe("true");
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      fireEvent.click(screen.getByRole("button", { name: "Merge" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).getByText(/ownership could not be verified/)).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Squash and merge" }));
      await waitFor(() =>
        expect(callsFor("merge_github_pull_request")[0]).toMatchObject({ deleteBranch: false }),
      );
    });
  }

  test("a base other than the project's target branch is red and the merge asks first", async () => {
    trackWidgetProject("main");
    renderView(makeDetail({ baseRef: "dev" }));
    await screen.findByText("feat: add usage history tab");

    const base = screen.getByTestId("pull-request-base-ref");
    expect(base.getAttribute("data-target-mismatch")).toBe("true");
    expect(base.className).toContain("text-failure");

    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Merge into non-target branch?")).toBeTruthy();
    expect(within(dialog).getByTestId("merge-target-mismatch").textContent).toContain(
      "targets dev, but the target branch set in this project's settings is main. Do you wish to accept?",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Accept and merge" }));
    await waitFor(() => expect(callsFor("merge_github_pull_request")).toHaveLength(1));
  });

  test("a base matching the project's target branch keeps its usual colour and dialog", async () => {
    trackWidgetProject("main");
    renderView(makeDetail({ baseRef: "main" }));
    await screen.findByText("feat: add usage history tab");
    expect(
      screen.getByTestId("pull-request-base-ref").getAttribute("data-target-mismatch"),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Merge pull request #42?")).toBeTruthy();
    expect(within(dialog).queryByTestId("merge-target-mismatch") === null).toBe(true);
  });

  test("a repository-wide merge confirms the observed base against the project default", async () => {
    trackWidgetProject("", "dev");
    renderView(makeDetail({ baseRef: "main" }));
    await screen.findByText("feat: add usage history tab");
    expect(screen.getByTestId("pull-request-base-ref").dataset.targetMismatch).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByTestId("merge-target-mismatch").textContent).toContain(
      "targets main, but the target branch set in this project's settings is dev",
    );
    expect(callsFor("merge_github_pull_request")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Accept and merge" }));
    await waitFor(() =>
      expect(callsFor("merge_github_pull_request")[0]).toMatchObject({
        expectedBaseRef: "main",
        expectedTargetBranch: "dev",
      }),
    );
  });

  test("a pull request in a repository no project tracks is never flagged", async () => {
    renderView(makeDetail({ baseRef: "dev" }));
    await screen.findByText("feat: add usage history tab");
    expect(
      screen.getByTestId("pull-request-base-ref").getAttribute("data-target-mismatch"),
    ).toBeNull();
  });

  test("hides the Merge button once the pull request is merged", async () => {
    renderView(makeDetail({ state: "merged", mergeability: "unavailable" }));
    await screen.findByText("feat: add usage history tab");
    expect(screen.queryByRole("button", { name: "Merge" }) === null).toBe(true);
    expect(screen.getByTestId("pull-request-state-badge").textContent).toBe("Merged");
  });

  test("authors can only comment in a review", async () => {
    renderView(
      makeDetail({ viewerPermissions: { canWrite: true, canMerge: true, isAuthor: true } }),
    );
    await screen.findByText("feat: add usage history tab");
    fireEvent.click(screen.getByRole("button", { name: "Review…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: "Approve" }) === null).toBe(true);
    expect(within(dialog).queryByRole("button", { name: "Request changes" }) === null).toBe(true);
    expect(within(dialog).getByText(/you can only comment/)).toBeTruthy();
  });
});

describe("merge rules", () => {
  test("clean branches merge without a warning", () => {
    expect(mergeBlockedReason(makeDetail())).toBeNull();
    expect(mergeWarning(makeDetail())).toBeNull();
  });

  test("a repository without merge methods blocks merging", () => {
    expect(mergeBlockedReason(makeDetail({ allowedMergeMethods: [] }))).toMatch(/merge method/);
  });
});

test("fork merges keep the head branch and never report skipped deletion as a failure", async () => {
  mockToastSuccess.mockClear();
  renderView(makeDetail({ isCrossRepository: true, headRepositoryFullName: "fork/widget" }));
  await screen.findByText("feat: add usage history tab");
  fireEvent.click(screen.getByRole("button", { name: "Merge" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText("The head branch will be kept.")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Squash and merge" }));
  await waitFor(() => expect(callsFor("merge_github_pull_request")).toHaveLength(1));
  expect(callsFor("merge_github_pull_request")[0]).toMatchObject({ deleteBranch: false });
  expect(JSON.stringify(mockToastSuccess.mock.calls)).not.toContain("could not be deleted");
});

test("both checkout actions copy the viewed repository regardless of project selection", async () => {
  mockWriteText.mockClear();
  appCommandStore(uiStore).setState({ selectedProjectId: "unrelated-project" });
  renderView(makeDetail());
  const command = "gh pr checkout 42 --repo acme/widget";
  fireEvent.click(await screen.findByTitle("Copy checkout command"));
  await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(command));
  mockWriteText.mockClear();
  fireEvent.pointerDown(screen.getByRole("button", { name: "More actions" }), {
    button: 0,
    ctrlKey: false,
  });
  const item = await screen.findByRole("menuitem", { name: `Copy ${command}` });
  fireEvent.click(item);
  await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(command));
});

test("a capped summary clearly identifies missing newer comments and links to the full conversation", async () => {
  renderView(makeDetail({ commentsTruncated: true }));
  expect(await screen.findByText(/Newer comments are omitted/)).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Read the full conversation on GitHub" }).getAttribute("href"),
  ).toBe("https://github.com/acme/widget/pull/42");
});

test("the label picker sends one change from a stale detail without replacing other labels", async () => {
  let detail = makeDetail();
  installBackend({
    get_github_pull_request: () => detail,
    list_github_repository_labels: () => [{ name: "bug", color: "ff0000" }],
    change_github_pull_request_label: () => {
      detail = makeDetail({
        labels: [
          { name: "externally-added", color: "aaaaaa" },
          { name: "bug", color: "ff0000" },
        ],
      });
      return detail.labels;
    },
  });
  renderInAppCommandScope(<PullRequestView pullRequest={prRef} layout="page" />);
  await screen.findByText("feat: add usage history tab");
  fireEvent.pointerDown(screen.getByRole("button", { name: "Edit labels" }), {
    button: 0,
    ctrlKey: false,
  });
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "bug" }));
  await waitFor(() => expect(callsFor("change_github_pull_request_label")).toHaveLength(1));
  expect(callsFor("change_github_pull_request_label")[0]).toEqual({
    ...prRef,
    name: "bug",
    present: true,
  });
  expect(callsFor("set_github_pull_request_labels")).toHaveLength(0);
  expect(await screen.findByText("externally-added")).toBeTruthy();
});

test("uses the originating project when repository matches disagree", async () => {
  trackWidgetProject("main");
  const project = appCommandStore(projectStore).getState().projects[0]!;
  appCommandStore(projectStore).setState({
    projects: [project, { ...project, id: "other", gitUrl: "https://github.com/acme/widget.git" }],
  });
  const config = appCommandStore(configStore).getState().config;
  const original = config.repositories[project.id]!;
  appCommandStore(configStore).setState({
    config: {
      ...config,
      repositories: { ...config.repositories, other: { ...original, prBaseBranch: "dev" } },
    },
  });
  renderView(makeDetail({ baseRef: "dev" }), { projectId: project.id });
  await screen.findByText("feat: add usage history tab");
  expect(screen.getByTestId("pull-request-base-ref").dataset.targetMismatch).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Merge" }));
  expect(await screen.findByText("Merge into non-target branch?")).toBeTruthy();
});

test("refreshes a rejected destination and asks for fresh consent on the same head", async () => {
  trackWidgetProject("main");
  let liveBase = "main";
  const completed: string[] = [];
  installBackend({
    get_github_pull_request: () => makeDetail({ baseRef: liveBase }),
    merge_github_pull_request: (args) => {
      if (args.expectedBaseRef !== liveBase)
        throw new Error("The pull request destination changed");
      completed.push(liveBase);
      return { merged: true };
    },
  });
  renderInAppCommandScope(<PullRequestView pullRequest={prRef} layout="sidebar" />);
  await screen.findByText("feat: add usage history tab");
  const merge = screen.getByRole("button", { name: "Merge" });
  fireEvent.click(merge);
  liveBase = "release";
  fireEvent.click(screen.getByRole("button", { name: "Squash and merge" }));
  await waitFor(() =>
    expect(screen.getByTestId("pull-request-base-ref").textContent).toBe("release"),
  );
  expect(completed).toEqual([]);
  expect(screen.queryByRole("alertdialog") === null).toBe(true);

  fireEvent.click(merge);
  expect(await screen.findByText("Merge into non-target branch?")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Accept and merge" }));
  await waitFor(() => expect(completed).toEqual(["release"]));
  expect(callsFor("merge_github_pull_request").map((args) => args.expectedHeadSha)).toEqual([
    "abc1234def5678",
    "abc1234def5678",
  ]);
});
