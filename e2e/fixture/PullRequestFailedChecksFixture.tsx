import type {
  GitHubPullRequestDetail,
  GitHubPullRequestListItem,
  GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import type { GitHubFailedCheckLog } from "@orkestrator/protocol/github-pull-request-checks";
import { PullRequestList } from "@/components/pull-requests/PullRequestList";
import { PullRequestView } from "@/components/pull-requests/PullRequestView";
import { projectStore } from "@/stores/projectStore";
import { appCommandStore } from "@/test/app-command-store";
import { Toaster } from "../../apps/web/src/components/ui/sonner";

/**
 * Failing checks in the pull request list (`?surface=list`) and the pull
 * request view, for `e2e/PullRequestFailedChecks.spec.ts`. Everything GitHub
 * would answer comes from here. `?state=` picks what differs: `fork`,
 * `no-project`, `unreadable` (the log), `existing` (a fix environment already
 * runs) and `shared` (another environment works on the branch).
 */
declare global {
  interface Window {
    failedChecksFixtureCalls?: Array<{ command: string; args: unknown }>;
  }
}

const params = new URLSearchParams(window.location.search);
const state = params.get("state");
const projectId = "project-widget";
const repositoryUrl = "https://github.com/acme/widget-dashboard";
const ref: GitHubPullRequestRef = { owner: "acme", repo: "widget-dashboard", number: 42 };
const job = (run: number, id: number) => `${repositoryUrl}/actions/runs/${run}/job/${id}`;

let rerun = false;

function detail(): GitHubPullRequestDetail {
  return {
    ref,
    nodeId: "PR_node",
    title: "feat: add usage history tab",
    body: "Adds a tab that charts usage for the last 30 days.",
    htmlUrl: `${repositoryUrl}/pull/42`,
    state: "open",
    isDraft: false,
    author: { login: "ada" },
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-22T10:00:00.000Z",
    mergedAt: null,
    closedAt: null,
    mergedBy: null,
    baseRef: "main",
    headRef: "feature/usage",
    headSha: "abc1234def5678",
    headRepositoryFullName: state === "fork" ? "grace/widget-dashboard" : null,
    isCrossRepository: state === "fork",
    additions: 210,
    deletions: 14,
    changedFiles: 6,
    commitsCount: 3,
    commentsCount: 0,
    reviewCommentsCount: 0,
    labels: [],
    assignees: [],
    reviewers: [],
    checks: [
      {
        name: "typecheck",
        context: "CI",
        conclusion: "success",
        detailsUrl: job(50, 10),
        githubActions: true,
      },
      rerun
        ? {
            name: "unit tests",
            context: "CI",
            conclusion: "pending",
            detailsUrl: job(50, 21),
            githubActions: true,
          }
        : {
            name: "unit tests",
            context: "CI",
            conclusion: "failure",
            detailsUrl: job(50, 11),
            githubActions: true,
          },
      {
        name: "preview deployment",
        context: "Vercel",
        conclusion: "failure",
        detailsUrl: "https://vercel.example/deployments/1",
        summary: "Build exceeded the memory limit",
      },
    ],
    checksState: "failure",
    comments: [],
    mergeability: "blocked",
    allowedMergeMethods: ["squash"],
    viewer: { login: "ada" },
    viewerPermissions: { canWrite: true, canMerge: true, isAuthor: true },
  };
}

function listItem(
  number: number,
  title: string,
  overrides: Partial<GitHubPullRequestListItem>,
): GitHubPullRequestListItem {
  return {
    number,
    title,
    htmlUrl: `${repositoryUrl}/pull/${number}`,
    state: "open",
    isDraft: false,
    author: { login: "ada" },
    headRef: `branch-${number}`,
    baseRef: "main",
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-22T10:00:00.000Z",
    commentsCount: 0,
    labels: [],
    isCrossRepository: false,
    ...overrides,
  };
}

function failedLog(): GitHubFailedCheckLog {
  const base = {
    jobId: 11,
    jobName: "unit tests",
    workflowName: "CI",
    htmlUrl: job(50, 11),
    failedSteps: ["Run bun test"],
    annotations: [
      {
        level: "failure",
        path: "src/usage/chart.test.ts",
        line: 48,
        message: "expected 30 buckets, received 29",
      },
    ],
    truncated: true,
  };
  if (state === "unreadable") {
    return { ...base, truncated: false, unavailableReason: "GitHub no longer has this log." };
  }
  const lines = Array.from({ length: 24 }, (_, index) => `✓ usage range ${index + 1} [0.4ms]`);
  return {
    ...base,
    log: [
      ...lines,
      "✗ groups usage by local day [3.1ms]",
      "  error: expect(received).toHaveLength(expected)",
      "  Expected length: 30",
      "  Received length: 29",
      "    at src/usage/chart.test.ts:48:25",
      "",
      " 211 pass",
      " 1 fail",
      "Process completed with exit code 1.",
    ].join("\n"),
  };
}

const answers: Record<string, () => unknown> = {
  get_github_pull_request: detail,
  get_github_pull_request_timeline: () => ({ ref, items: [], truncated: false }),
  get_github_pull_request_files: () => ({
    ref,
    headSha: "abc1234def5678",
    comparisonBase: { kind: "commit", sha: "base000" },
    files: [],
    threads: [],
    truncated: false,
  }),
  list_github_pull_requests: () => ({
    repository: {
      owner: ref.owner,
      repo: ref.repo,
      fullName: "acme/widget-dashboard",
      htmlUrl: repositoryUrl,
    },
    viewer: { login: "ada" },
    filter: "open",
    pullRequests: [
      listItem(42, "feat: add usage history tab", { checksState: "failure" }),
      listItem(41, "fix: keep the filter after a reload", {
        checksState: "failure",
        isCrossRepository: true,
      }),
      listItem(40, "docs: describe the export format", { checksState: "success" }),
    ],
    hasMore: false,
  }),
  get_github_failed_check_log: failedLog,
  rerun_github_pull_request_failed_checks: () => {
    rerun = true;
    return { runIds: [50], attempts: [job(50, 11)], failures: [] };
  },
  fix_github_pull_request_checks: () => ({
    outcome: state === "existing" ? "existing" : "started",
    headSha: "abc1234def5678",
    projectId,
    environment: { id: "env-fix", name: "fix-checks-pr-42" },
    otherEnvironments: state === "shared" ? [{ id: "env-usage", name: "usage-history" }] : [],
  }),
};

/** Installed before the fixture renders. */
export function installPullRequestFailedChecksFixture() {
  const calls: Array<{ command: string; args: unknown }> = [];
  window.failedChecksFixtureCalls = calls;
  window.orkestrator = {
    invoke: async <T,>(command: string, args?: unknown) => {
      calls.push({ command, args });
      const answer = answers[command];
      if (!answer) throw new Error(`Unknown command: ${command}`);
      return answer() as T;
    },
    shell: {
      openExternal: async (url: string) => {
        calls.push({ command: "openExternal", args: url });
      },
    },
  } as Window["orkestrator"];
  appCommandStore(projectStore).setState({
    projects:
      state === "no-project"
        ? []
        : [
            {
              id: projectId,
              name: "widget-dashboard",
              gitUrl: `${repositoryUrl}.git`,
              localPath: null,
              addedAt: "2026-12-01T00:00:00.000Z",
              order: 0,
            },
          ],
  });
}

export function PullRequestFailedChecksFixture() {
  return (
    <main className="h-dvh bg-background text-foreground">
      {params.get("surface") === "list" ? (
        <PullRequestList
          projectId={projectId}
          layout="page"
          onOpenPullRequest={(opened) =>
            window.failedChecksFixtureCalls?.push({ command: "openPullRequest", args: opened })
          }
        />
      ) : (
        <PullRequestView pullRequest={ref} layout="page" />
      )}
      <Toaster />
    </main>
  );
}
