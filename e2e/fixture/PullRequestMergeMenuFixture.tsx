import type {
  GitHubPullRequestDetail,
  GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import { PullRequestHeader } from "@/components/pull-requests/PullRequestHeader";

/**
 * The pull request header with both its Merge and More actions menus
 * for `e2e/PullRequestMergeMenu.spec.ts`.
 * No environment owns the head branch, so the menu always explains why the
 * branch is kept; `?fork` makes it a cross-repository pull request.
 */
const ref: GitHubPullRequestRef = { owner: "acme", repo: "widget-dashboard", number: 42 };

function detail(fork: boolean): GitHubPullRequestDetail {
  return {
    ref,
    nodeId: "PR_node",
    title: "feat: add usage history tab",
    body: "",
    htmlUrl: "https://github.com/acme/widget-dashboard/pull/42",
    state: "open",
    isDraft: false,
    author: { login: "ada" },
    createdAt: "2026-10-20T10:00:00.000Z",
    updatedAt: "2026-10-23T10:00:00.000Z",
    mergedAt: null,
    closedAt: null,
    mergedBy: null,
    baseRef: "main",
    headRef: "feature/usage",
    headSha: "abc1234def5678",
    headRepositoryFullName: fork ? "grace/widget-dashboard" : null,
    isCrossRepository: fork,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commitsCount: 1,
    commentsCount: 0,
    reviewCommentsCount: 0,
    labels: [],
    assignees: [],
    reviewers: [],
    checks: [],
    checksState: "success",
    comments: [],
    mergeability: "clean",
    allowedMergeMethods: ["merge", "squash", "rebase"],
    viewer: { login: "ada" },
    viewerPermissions: { canWrite: true, canMerge: true, isAuthor: false },
  };
}

export function PullRequestMergeMenuFixture() {
  const fork = new URLSearchParams(window.location.search).has("fork");
  return (
    <main className="min-h-dvh bg-background text-foreground">
      <PullRequestHeader
        pullRequest={ref}
        detail={detail(fork)}
        onRefresh={() => {}}
        refreshing={false}
      />
    </main>
  );
}
