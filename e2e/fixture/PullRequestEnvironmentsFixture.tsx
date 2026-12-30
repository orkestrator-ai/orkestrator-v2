import { useState } from "react";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { GitHubPullRequestDetail } from "@orkestrator/protocol/github-pull-requests";
import { toNodeEnvironmentSummary, type NodeSummary } from "@orkestrator/protocol/node-summaries";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { PullRequestHeader } from "@/components/pull-requests/PullRequestHeader";
import { Button } from "@/components/ui/button";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import { useWindowSelection } from "@/stores/windowSelectionStore";
import type { Environment } from "@/types";
import { getWindowScope } from "../../apps/web/src/lib/node-scope/app-window-scope";
import { portalStore } from "../../apps/web/src/lib/portal/portal-store";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";

/**
 * The pull request header with the environments that recorded it, for
 * `e2e/PullRequestEnvironments.spec.ts`. `?case=` chooses them: `one`, `long`
 * (a long name on a machine with a long name), `many`, `closed` (one being
 * deleted, one whose deletion failed, one on a machine that is not connected)
 * or `none`.
 *
 * `e2e/PullRequestHeaderRow.spec.ts` measures the header's first row with
 * `?number=`, `?state=` (`open`, `draft`, `merged` or `closed`), `?refreshing`
 * and `?expand`, which adds the right panel's "Open in main area" button.
 */
const ref = { owner: "acme", repo: "widget-dashboard", number: 42 };
const LONG = "usage-history-tab-with-daily-weekly-and-monthly-totals-for-every-workspace";

const detail: GitHubPullRequestDetail = {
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
  headRepositoryFullName: null,
  isCrossRepository: false,
  additions: 120,
  deletions: 14,
  changedFiles: 6,
  commitsCount: 3,
  commentsCount: 0,
  reviewCommentsCount: 0,
  labels: [],
  assignees: [],
  reviewers: [],
  checks: [],
  checksState: "success",
  comments: [],
  mergeability: "clean",
  allowedMergeMethods: ["squash"],
  viewer: { login: "ada" },
  viewerPermissions: { canWrite: true, canMerge: true, isAuthor: false },
};

function machine(id: string, name: string, available: boolean, environments: string[]) {
  const nodeId = id as BackendId;
  return {
    nodeId,
    view: { nodeId, displayName: name } as NodeSummary["view"],
    available,
    freshness: available ? "current" : "stale",
    loadedAt: 1,
    truncated: false,
    lastError: null,
    projects: [],
    environments: environments.map((environment, index) =>
      toNodeEnvironmentSummary(
        nodeId,
        {
          id: environment,
          name: environment,
          projectId: "p",
          status: "stopped",
          prRef: ref,
          lastActivityAt: `2026-12-0${5 - index}T00:00:00.000Z`,
        },
        index,
      )!,
    ),
  } satisfies NodeSummary;
}

function own(name: string, day: number, extra: Partial<Environment> = {}) {
  return {
    id: name,
    name,
    projectId: "p",
    branch: name,
    status: "stopped",
    environmentType: "local",
    prUrl: detail.htmlUrl,
    createdAt: `2026-12-0${day}T00:00:00.000Z`,
    order: 0,
    ...extra,
  } as unknown as Environment;
}

const CASES: Record<string, { environments: Environment[]; nodes: NodeSummary[] }> = {
  one: { environments: [own("usage-tab", 4)], nodes: [] },
  long: { environments: [], nodes: [machine("bk_build", `Build ${LONG}`, true, [LONG])] },
  many: {
    environments: [own("usage-tab", 9), own("usage-tab-review", 1)],
    nodes: [
      machine("bk_build", "Build machine", true, ["usage-api", "usage-docs"]),
      machine("bk_spare", "Spare machine", false, [LONG]),
    ],
  },
  closed: {
    environments: [
      own("usage-tab", 9),
      own("usage-tab-review", 7, {
        deletionRequestedAt: "2026-12-08T00:00:00.000Z",
        deletionError: "The worktree is in use",
      }),
    ],
    nodes: [machine("bk_spare", "Spare machine", false, ["usage-api"])],
  },
  none: { environments: [], nodes: [machine("bk_build", "Build machine", true, [])] },
};

function install(name: string) {
  const { environments, nodes } = CASES[name] ?? CASES.one!;
  appCommandStore(projectStore).setState({
    projects: [
      {
        id: "p",
        name: "widget-dashboard",
        gitUrl: "git@github.com:acme/widget-dashboard.git",
        localPath: null,
        addedAt: "2026-11-01T00:00:00.000Z",
        order: 0,
      },
    ],
    hasLoaded: true,
  });
  appCommandStore(environmentStore).setState({
    environments,
    authoritativeProjectIds: new Set(["p"]),
    deletingEnvironments: new Set(name === "closed" ? ["usage-tab"] : []),
  });
  portalStore.store.setState({
    selfId: getWindowScope().commandScope().nodeId,
    loaded: true,
    rosterKnown: true,
    nodes,
  });
  return true;
}

export function PullRequestEnvironmentsFixture() {
  useState(() => install(new URLSearchParams(window.location.search).get("case") ?? "one"));
  const selection = useWindowSelection();
  const params = new URLSearchParams(window.location.search);
  const number = Number(params.get("number") ?? ref.number);
  const state = params.get("state") ?? "open";
  const pullRequest = { ...ref, number };
  return (
    <FederationProvider>
      <main className="h-dvh bg-background text-foreground">
        <PullRequestHeader
          pullRequest={pullRequest}
          detail={{
            ...detail,
            ref: pullRequest,
            htmlUrl: `https://github.com/acme/widget-dashboard/pull/${number}`,
            state: state === "draft" ? "open" : (state as GitHubPullRequestDetail["state"]),
            isDraft: state === "draft",
          }}
          layout="sidebar"
          headerActions={
            params.has("expand") ? (
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                aria-label="Open in main area"
              >
                <span aria-hidden>⤢</span>
              </Button>
            ) : undefined
          }
          onRefresh={() => {}}
          refreshing={params.has("refreshing")}
        />
        <output className="sr-only" data-testid="selected-environment">
          {selection?.environmentId ?? ""}
        </output>
      </main>
    </FederationProvider>
  );
}
