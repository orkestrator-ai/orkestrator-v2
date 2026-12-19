import type {
  GitHubPullRequestDetail,
  GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import { MergeButton } from "@/components/pull-requests/PullRequestHeader";

/**
 * The pull request viewer's Merge split button, right-aligned in a header bar
 * as `PullRequestHeader` places it, for `e2e/PullRequestMergeMenu.spec.ts`.
 * No environment owns the head branch, so the menu always explains why the
 * branch is kept; `?fork` makes it a cross-repository pull request.
 */
const ref: GitHubPullRequestRef = { owner: "acme", repo: "widget", number: 42 };

function detail(fork: boolean): GitHubPullRequestDetail {
  return {
    ref,
    nodeId: "PR_node",
    title: "feat: add usage history tab",
    body: "",
    htmlUrl: "https://github.com/acme/widget/pull/42",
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
    headRepositoryFullName: fork ? "grace/widget" : null,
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
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="truncate text-sm">feat: add usage history tab</span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <MergeButton pullRequest={ref} detail={detail(fork)} />
        </div>
      </header>
    </main>
  );
}
