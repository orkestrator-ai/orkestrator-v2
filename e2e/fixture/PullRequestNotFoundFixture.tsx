import {
  GITHUB_NOT_FOUND_MESSAGE_PREFIX,
  gitHubPullRequestKey,
} from "@orkestrator/protocol/github-pull-requests";
import { PullRequestView } from "@/components/pull-requests/PullRequestView";
import { projectStore } from "@/stores/projectStore";
import { pullRequestsStore, resourceKey } from "@/stores/pullRequestsStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";

/**
 * A pull request GitHub could not find, for `e2e/PullRequestNotFound.spec.ts`.
 * By default the link names the project's repository under another owner;
 * `?other` links a different repository, which keeps the ordinary error.
 */
const other = new URLSearchParams(window.location.search).has("other");
const ref = {
  owner: "ada",
  repo: other ? "another-repository" : "widget-dashboard",
  number: 2992,
};

appCommandStore(projectStore).setState({
  projects: [
    {
      id: "project-widget",
      name: "widget-dashboard",
      gitUrl: "git@github.com:acme-industries/widget-dashboard.git",
      localPath: null,
      addedAt: "2026-11-01T00:00:00.000Z",
      order: 0,
    },
  ],
});
appCommandStore(pullRequestsStore).setState({
  errors: new Map([
    [
      resourceKey("detail", gitHubPullRequestKey(ref)),
      `${GITHUB_NOT_FOUND_MESSAGE_PREFIX}, pull request, or comment while trying to load pull request #2992. It may have been deleted, or the token may not have access.`,
    ],
  ]),
});

export function PullRequestNotFoundFixture() {
  return (
    <main className="h-dvh bg-background text-foreground">
      {/* Inactive, so nothing is fetched and the seeded error stays. */}
      <PullRequestView
        pullRequest={ref}
        projectId="project-widget"
        layout="sidebar"
        active={false}
      />
    </main>
  );
}
