/**
 * Opens what an unread failure happened in: the failed tab with its error in
 * view, the build, or the review. `openCoordinatorWorkTarget` loads this on
 * the first click on a failure; the environment is selected by then.
 *
 * It runs on the environment's own node, so another machine's failure is
 * resolved from that machine's records, exactly as this window's own.
 */
import { newestFailuresFirst, type UnreadFailure } from "@orkestrator/protocol/attention-list";
import { recordUnreadFailures } from "@orkestrator/protocol/node-summaries";
import { showFailedTabClosedToast } from "@/components/environments/environmentUnreadToast";
import { getPaneLayout } from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createFilesSessionsApi } from "@/lib/backend/files-sessions";
import { backendForScope } from "@/lib/backend/scope-backend";
import { hydrateBuildPipelinesForProject } from "@/lib/build-pipeline-persistence";
import { activateTab, settingUp, showTabWhenOpen } from "@/lib/coordinator-work-navigation";
import type { WorkspaceWorkTarget } from "@/lib/federation/workspace-request";
import { createLogger, formatLogError } from "@/lib/logger";
import { ensureMultiReviewWorkflowsForEnvironment } from "@/lib/multi-review-persistence";
import { requestComposerFocus, requestErrorView } from "@/lib/native-interaction-navigation";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { isPaneNode } from "@/lib/pane-layout-merge";
import { applyUnreadRecord, clearUnreadSessions } from "@/lib/unread-clearing";
import { createSessionKey } from "@/lib/utils";
import { buildPipelineStore, type BuildPipeline } from "@/stores/buildPipelineStore";
import { environmentStore } from "@/stores/environmentStore";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { getAllLeaves, paneLayoutStore } from "@/stores/paneLayoutStore";
import type { Environment } from "@/types";
import type { TabInfo } from "@/types/paneLayout";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";

const log = createLogger("web.environment");

/**
 * How far a build's or a review's own time may be from the time of a failure
 * nobody attributed, for the click to open it. Further apart it would be a
 * guess at some older run.
 */
export const UNATTRIBUTED_FAILURE_SLACK_MS = 2 * 60_000;

/** A failed turn in the session that addresses a review's findings, which has no tab key. */
interface ReviewFailure {
  review: { workflowId: string; tabId: string };
  sessionKey: string;
  at: string;
}

type Failure = UnreadFailure | ReviewFailure;

const isReviewFailure = (failure: Failure): failure is ReviewFailure => "review" in failure;

const REVIEW_SESSION_KEY = /^multi-review:([^:]+):interactive(?::([^:]+))?$/;

function reviewFailures(environment: Environment | undefined): ReviewFailure[] {
  return (environment?.unreadSessionEntries ?? []).flatMap(({ sessionKey, reason, activityAt }) => {
    const [, workflowId, launchId] =
      (reason === "agent_failed" && REVIEW_SESSION_KEY.exec(sessionKey)) || [];
    if (!workflowId) return [];
    const tabId = `multi-review-fix:${workflowId}${launchId ? `:${launchId}` : ""}`;
    return [{ review: { workflowId, tabId }, sessionKey, at: activityAt }];
  });
}

/**
 * The failures the user clicked. A machine on an older version, and a failure
 * in a review's own session, say only that one happened; what it was then
 * comes from the environment's record.
 */
function knownFailures(
  shown: readonly UnreadFailure[],
  environment: Environment | undefined,
): Failure[] {
  if (!environment || shown.some(({ tabId, at }) => tabId || at)) return newestFailuresFirst(shown);
  const recorded: Failure[] = [
    ...recordUnreadFailures(environment as unknown as Record<string, unknown>).filter(
      ({ tabId, at }) => tabId || at,
    ),
    ...reviewFailures(environment),
  ];
  return newestFailuresFirst(recorded.length ? recorded : shown);
}

/**
 * The tab ids of the environment's saved layout, or `null` while it cannot
 * decide: the read failed, this client cannot read it, or the environment is
 * still being set up. The window's own layout is not enough, since it loads
 * only once the environment runs.
 */
async function savedTabIds(scope: NodeScope, environmentId: string): Promise<Set<string> | null> {
  const environment = () =>
    scope.store(environmentStore).getState().getEnvironmentById(environmentId);
  try {
    const layout = await backendApiForScope(scope, createFilesSessionsApi, {
      getPaneLayout,
    }).getPaneLayout(environmentId);
    const current = environment();
    if (!current || settingUp(current)) return null;
    if (!layout) return new Set();
    if (!isPaneNode(layout.root)) return null;
    return new Set(getAllLeaves(layout.root).flatMap((leaf) => leaf.tabs.map(({ id }) => id)));
  } catch (error) {
    log.warn("failure.open-failed", { environmentId, error: formatLogError(error) });
    return null;
  }
}

/** Runs once the environment's layout is in this window; ends with `signal`. */
function whenLayoutReady(
  scope: NodeScope,
  environmentId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const layouts = scope.store(paneLayoutStore);
  const ready = () => layouts.getState().hydration.get(environmentId) === "done";
  if (signal.aborted) return Promise.resolve(false);
  if (ready()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const settle = (value: boolean) => {
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => settle(false);
    const unsubscribe = layouts.subscribe(() => {
      if (ready()) settle(true);
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Shows the workflow's own tab, opening it again when it was closed. */
async function showWorkflowTab(
  scope: NodeScope,
  environmentId: string,
  signal: AbortSignal,
  tab: TabInfo,
  isTab: (tab: TabInfo) => boolean,
): Promise<void> {
  if (!(await whenLayoutReady(scope, environmentId, signal))) return;
  const panes = scope.store(paneLayoutStore).getState();
  const existing = panes.getAllTabs(environmentId).find(isTab);
  const paneId = panes.getActivePaneId(environmentId);
  if (!existing && (!paneId || !panes.addTab(paneId, tab, environmentId))) return;
  activateTab(scope, environmentId, existing?.id ?? tab.id);
}

function showBuild(
  scope: NodeScope,
  environmentId: string,
  signal: AbortSignal,
  pipeline: BuildPipeline,
): Promise<void> {
  const environment = scope.store(environmentStore).getState().getEnvironmentById(environmentId);
  return showWorkflowTab(
    scope,
    environmentId,
    signal,
    {
      id: `build-${pipeline.id}`,
      type: "claude-build",
      buildTabData: {
        environmentId,
        pipelineId: pipeline.id,
        taskId: pipeline.taskId,
        isLocal: environment?.environmentType === "local",
      },
    },
    (tab) => tab.type === "claude-build" && tab.buildTabData?.pipelineId === pipeline.id,
  );
}

function showReview(
  scope: NodeScope,
  environmentId: string,
  signal: AbortSignal,
  workflowId: string,
): Promise<void> {
  return showWorkflowTab(
    scope,
    environmentId,
    signal,
    {
      id: `multi-review:${workflowId}`,
      type: "multi-review",
      multiReviewTabData: { environmentId, workflowId },
    },
    (tab) =>
      tab.type === "multi-review" &&
      tab.multiReviewTabData?.workflowId === workflowId &&
      !tab.multiReviewTabData.reviewerId,
  );
}

/** When a build last did something, by the times its record keeps. */
function buildTime(pipeline: BuildPipeline): number {
  return Math.max(
    ...[
      pipeline.createdAt,
      ...pipeline.sessions.flatMap(({ startedAt, completedAt }) => [startedAt, completedAt]),
    ]
      .map((at) => Date.parse(at ?? ""))
      .filter(Number.isFinite),
    0,
  );
}

/** The environment's failed builds, newest first, read from its node when none is held here. */
async function failedBuilds(
  scope: NodeScope,
  projectId: string,
  environmentId: string,
): Promise<BuildPipeline[]> {
  const held = () =>
    Array.from(scope.store(buildPipelineStore).getState().pipelines.values())
      .filter((pipeline) => pipeline.environmentId === environmentId && pipeline.phase === "failed")
      .sort((a, b) => buildTime(b) - buildTime(a));
  const builds = held();
  if (builds.length) return builds;
  await hydrateBuildPipelinesForProject(projectId, undefined, scope);
  return held();
}

/** Whether the review's own record says it failed (the backend's `workflowCompletionOutcome`). */
function reviewFailed(workflow: MultiReviewWorkflow): boolean {
  return (
    workflow.phase === "failed" ||
    (workflow.phase === "interactive" && workflow.addressFindingsSession?.status === "failed") ||
    ((workflow.phase === "ready" || workflow.phase === "interactive") &&
      workflow.testing?.outcome === "blocked")
  );
}

/** Shows the build or review a failure without a tab came from; false when none is known. */
async function showWorkflowFailure(
  scope: NodeScope,
  { projectId, environmentId }: { projectId: string; environmentId: string },
  failure: UnreadFailure,
  signal: AbortSignal,
): Promise<boolean> {
  const fromBuild = failure.source === "build-pipeline";
  const reads = await Promise.allSettled([
    failedBuilds(scope, projectId, environmentId),
    fromBuild ? undefined : ensureMultiReviewWorkflowsForEnvironment(environmentId, scope),
  ]);
  for (const read of reads)
    if (read.status === "rejected")
      log.warn("failure.open-failed", { environmentId, error: formatLogError(read.reason) });
  if (signal.aborted) return true;
  const builds = reads[0].status === "fulfilled" ? reads[0].value : [];
  if (fromBuild) {
    if (!builds[0]) return false;
    await showBuild(scope, environmentId, signal, builds[0]);
    return true;
  }
  const environment = scope.store(environmentStore).getState().getEnvironmentById(environmentId);
  const at = Date.parse(failure.at ?? environment?.lastActivityAt ?? "");
  const [nearest] = [
    ...builds.map((pipeline) => ({
      time: buildTime(pipeline),
      show: () => showBuild(scope, environmentId, signal, pipeline),
    })),
    ...Array.from(scope.store(multiReviewStore).getState().workflows.values())
      .filter((workflow) => workflow.environmentId === environmentId && reviewFailed(workflow))
      .map((workflow) => ({
        time: Date.parse(workflow.updatedAt),
        show: () => showReview(scope, environmentId, signal, workflow.id),
      })),
  ]
    .map((run) => ({ ...run, distance: Math.abs(run.time - at) }))
    .filter(({ distance }) => distance <= UNATTRIBUTED_FAILURE_SLACK_MS)
    .sort((a, b) => a.distance - b.distance);
  if (!nearest) return false;
  await nearest.show();
  return true;
}

/** Clears failures whose own tab will not show them, on every client. */
async function clearSessions(
  scope: NodeScope,
  environmentId: string,
  sessions: readonly { sessionKey: string; at?: string }[],
): Promise<void> {
  try {
    const record = await clearUnreadSessions(backendForScope(scope), environmentId, sessions);
    if (!scope.disposed) applyUnreadRecord(scope, record);
  } catch (error) {
    log.warn("unread.clear-failed", { environmentId, error: formatLogError(error) });
  }
}

/**
 * Brings the newest failure still there to the front. A failed tab that was
 * closed is said to be gone and its failure is cleared: nothing else could.
 * A failure whose build or review cannot be told leaves the environment as it
 * opened, on the tab it was last on.
 */
export async function openFailure(
  target: Extract<WorkspaceWorkTarget, { type: "failure" }>,
  scope: NodeScope,
  signal: AbortSignal,
): Promise<void> {
  const { environmentId } = target;
  const environment = scope.store(environmentStore).getState().getEnvironmentById(environmentId);
  const failures = knownFailures(target.failures, environment);
  const inWindow = (tabId: string) =>
    scope.store(paneLayoutStore).getState().findPaneWithTab(tabId, environmentId) !== null;
  const tabIdOf = (failure: Failure) =>
    isReviewFailure(failure) ? failure.review.tabId : failure.tabId;
  const saved = failures.some((failure) => {
    const tabId = tabIdOf(failure);
    return tabId !== undefined && !inWindow(tabId);
  })
    ? await savedTabIds(scope, environmentId)
    : null;
  if (signal.aborted) return;
  // Undecided is not closed: such a tab is shown if it arrives.
  const closed = (tabId: string) => saved !== null && !saved.has(tabId) && !inWindow(tabId);

  const gone = failures.filter(
    (failure): failure is UnreadFailure & { tabId: string } =>
      !isReviewFailure(failure) && failure.tabId !== undefined && closed(failure.tabId),
  );
  if (gone.length && environment) {
    showFailedTabClosedToast(environment, gone, failures[0]?.at, scope);
    void clearSessions(
      scope,
      environmentId,
      gone.map(({ tabId, at }) => ({ sessionKey: createSessionKey(environmentId, tabId), at })),
    );
  }

  for (const failure of failures) {
    const tabId = tabIdOf(failure);
    if (tabId !== undefined && !closed(tabId)) {
      requestErrorView(scope, { environmentId, tabId });
      requestComposerFocus(scope, target.focusComposer ? { environmentId, tabId } : null);
      showTabWhenOpen(scope, environmentId, tabId);
    } else if (isReviewFailure(failure)) {
      await showReview(scope, environmentId, signal, failure.review.workflowId);
    } else if (tabId !== undefined || !(await showWorkflowFailure(scope, target, failure, signal)))
      continue;
    // No tab reports having shown a review's session, so showing it clears it here.
    if (isReviewFailure(failure) && !signal.aborted)
      await clearSessions(scope, environmentId, [failure]);
    return;
  }
}
