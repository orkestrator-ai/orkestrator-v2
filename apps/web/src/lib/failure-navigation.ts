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
import {
  hydrateBuildPipeline,
  hydrateBuildPipelinesForProject,
} from "@/lib/build-pipeline-persistence";
import { activateTab, settingUp, showTabWhenOpen } from "@/lib/coordinator-work-navigation";
import type { WorkspaceWorkTarget } from "@/lib/federation/workspace-request";
import { createLogger, formatLogError } from "@/lib/logger";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { ensureMultiReviewWorkflowsForEnvironment } from "@/lib/multi-review-persistence";
import { requestComposerFocus, requestErrorView } from "@/lib/native-interaction-navigation";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { isPaneNode } from "@/lib/pane-layout-merge";
import { onScreenTabIds } from "@/lib/unread-acknowledgement";
import { applyUnreadRecord, clearUnreadSessions, coveredBy } from "@/lib/unread-clearing";
import { createSessionKey } from "@/lib/utils";
import { isWindowForeground, subscribeWindowForeground } from "@/lib/window-foreground";
import { buildPipelineStore, type BuildPipeline } from "@/stores/buildPipelineStore";
import { environmentStore } from "@/stores/environmentStore";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { getAllLeaves, paneLayoutStore } from "@/stores/paneLayoutStore";
import { uiStore } from "@/stores/uiStore";
import type { Environment } from "@/types";
import type { TabInfo } from "@/types/paneLayout";
import { isCancelledBuildPipeline } from "@orkestrator/protocol/build-pipeline";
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

type FailureTarget = Extract<WorkspaceWorkTarget, { type: "failure" }>;

const timeOf = (at: string | undefined): number => Date.parse(at ?? "");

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
 * The failures the user clicked. A machine on an older version says only that
 * one happened; what it was then comes from the environment's record.
 *
 * So does a failure in a review's own session, which a row or event gives only
 * the time of. It was clicked when the whole row was and it had happened by
 * then (`seenAt`), or when what was clicked gives its exact time. An alert or
 * a notification about another failure leaves it alone.
 */
function knownFailures(
  { failures: shown, seenAt }: FailureTarget,
  environment: Environment | undefined,
): Failure[] {
  if (!environment) return newestFailuresFirst(shown);
  const reviews = reviewFailures(environment);
  const isReviews = (failure: UnreadFailure, review: ReviewFailure) =>
    !failure.tabId && !failure.source && timeOf(failure.at) === timeOf(review.at);
  const reviewOwned = (failure: UnreadFailure) =>
    reviews.some((review) => isReviews(failure, review));
  const told = shown.filter(({ tabId, at }) => tabId || at);
  if (!told.length) {
    const recorded: Failure[] = [
      ...recordUnreadFailures(environment as unknown as Record<string, unknown>).filter(
        (failure) => (failure.tabId || failure.at) && !reviewOwned(failure),
      ),
      ...reviews,
    ];
    return newestFailuresFirst(recorded.length ? recorded : shown);
  }
  return newestFailuresFirst<Failure>([
    ...told.filter((failure) => !reviewOwned(failure)),
    ...reviews.filter(
      (review) =>
        coveredBy(review.at, seenAt ?? null) || told.some((failure) => isReviews(failure, review)),
    ),
  ]);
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

/** Waits until `ready`, asked again whenever a source changes; false once `signal` ends it. */
function when(
  ready: () => boolean,
  sources: readonly ((listener: () => void) => () => void)[],
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ready()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const settle = (value: boolean) => {
      for (const stop of stops) stop();
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => settle(false);
    const stops = sources.map((subscribe) =>
      subscribe(() => {
        if (ready()) settle(true);
      }),
    );
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Runs once the environment's layout is in this window; ends with `signal`. */
function whenLayoutReady(
  scope: NodeScope,
  environmentId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const layouts = scope.store(paneLayoutStore);
  return when(
    () => layouts.getState().hydration.get(environmentId) === "done",
    [layouts.subscribe],
    signal,
  );
}

/** Runs once the user has the tab in front of them, in a window they are using. */
function whenTabSeen(
  scope: NodeScope,
  environmentId: string,
  tabId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const layouts = scope.store(paneLayoutStore);
  const ui = scope.store(uiStore);
  const seen = () => {
    const layout = layouts.getState().environments.get(environmentId);
    if (!layout || layouts.getState().hydration.get(environmentId) !== "done") return false;
    const { selectedEnvironmentId, projectBoardTab } = ui.getState();
    const environment = scope.store(environmentStore).getState().getEnvironmentById(environmentId);
    return (
      isWindowForeground() &&
      selectedEnvironmentId === environmentId &&
      // A project's home is on show only on its own tab of the project page.
      (!environment?.projectHome || projectBoardTab === "home") &&
      onScreenTabIds(layout, window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches).has(tabId)
    );
  };
  return when(seen, [layouts.subscribe, ui.subscribe, subscribeWindowForeground], signal);
}

/**
 * Shows the workflow's own tab, opening it again when it was closed. The tab's
 * id, or `null` when it could not be shown.
 */
async function showWorkflowTab(
  scope: NodeScope,
  environmentId: string,
  signal: AbortSignal,
  tab: TabInfo,
  isTab: (tab: TabInfo) => boolean,
): Promise<string | null> {
  if (!(await whenLayoutReady(scope, environmentId, signal))) return null;
  const panes = scope.store(paneLayoutStore).getState();
  const existing = panes.getAllTabs(environmentId).find(isTab);
  const paneId = panes.getActivePaneId(environmentId);
  if (!existing && (!paneId || !panes.addTab(paneId, tab, environmentId))) return null;
  const tabId = existing?.id ?? tab.id;
  return activateTab(scope, environmentId, tabId) ? tabId : null;
}

function showBuild(
  scope: NodeScope,
  environmentId: string,
  signal: AbortSignal,
  pipeline: BuildPipeline,
): Promise<string | null> {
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
): Promise<string | null> {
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

const near = (time: number, at: number) => Math.abs(time - at) <= UNATTRIBUTED_FAILURE_SLACK_MS;

/**
 * The environment's failed builds, newest first, as its node has them now: a
 * window that was hidden holds them as they were, and may not know of the
 * failure at `at` yet. What the window holds has to do when the read fails. A
 * cancelled build also ends as `failed`, but it rang nothing.
 */
async function failedBuilds(
  scope: NodeScope,
  { projectId, environmentId }: FailureTarget,
  at: number,
): Promise<BuildPipeline[]> {
  const held = () =>
    Array.from(scope.store(buildPipelineStore).getState().pipelines.values()).filter(
      (pipeline) => pipeline.environmentId === environmentId,
    );
  const failed = () =>
    held()
      .filter((pipeline) => pipeline.phase === "failed" && !isCancelledBuildPipeline(pipeline))
      .sort((a, b) => buildTime(b) - buildTime(a));
  try {
    await hydrateBuildPipelinesForProject(projectId, undefined, scope);
    // The list leaves a build whose tab is open as it was, until its own read.
    if (!failed().some((pipeline) => near(buildTime(pipeline), at)))
      await Promise.all(
        held()
          .filter(({ phase }) => phase !== "failed" && phase !== "complete")
          .map(({ id }) => hydrateBuildPipeline(id, undefined, undefined, scope)),
      );
  } catch (error) {
    log.warn("failure.open-failed", { environmentId, error: formatLogError(error) });
  }
  return failed();
}

/**
 * The build that failed at `at`, from `builds`, newest first: the one whose
 * record ends nearest to it, else the last to have done anything by then (a
 * build can fail long after its last session), else one run again since.
 */
function buildFailedAt(builds: readonly BuildPipeline[], at: number): BuildPipeline | undefined {
  if (!Number.isFinite(at)) return builds[0];
  const distance = (pipeline: BuildPipeline) => Math.abs(buildTime(pipeline) - at);
  const nearest = [...builds].sort((a, b) => distance(a) - distance(b))[0];
  if (!nearest || near(buildTime(nearest), at)) return nearest;
  return builds.find((pipeline) => buildTime(pipeline) <= at) ?? nearest;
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
  target: FailureTarget,
  failure: UnreadFailure,
  signal: AbortSignal,
): Promise<boolean> {
  const { environmentId } = target;
  const fromBuild = failure.source === "build-pipeline";
  const environment = scope.store(environmentStore).getState().getEnvironmentById(environmentId);
  const at = timeOf(failure.at ?? environment?.lastActivityAt);
  const [builds] = await Promise.all([
    failedBuilds(scope, target, at),
    fromBuild
      ? undefined
      : ensureMultiReviewWorkflowsForEnvironment(environmentId, scope).catch((error: unknown) =>
          log.warn("failure.open-failed", { environmentId, error: formatLogError(error) }),
        ),
  ]);
  if (signal.aborted) return true;
  if (fromBuild) {
    const build = buildFailedAt(builds, at);
    if (!build) return false;
    await showBuild(scope, environmentId, signal, build);
    return true;
  }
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
    .filter(({ time }) => near(time, at))
    .sort((a, b) => Math.abs(a.time - at) - Math.abs(b.time - at));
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
 * Brings the newest failure still there to the front. The failure of a tab
 * that was closed is cleared, since nothing else could, and the tab is said to
 * be gone unless a newer failure opened instead.
 * A failure whose build or review cannot be told leaves the environment as it
 * opened, on the tab it was last on.
 */
export async function openFailure(
  target: FailureTarget,
  scope: NodeScope,
  signal: AbortSignal,
): Promise<void> {
  const { environmentId } = target;
  const environment = scope.store(environmentStore).getState().getEnvironmentById(environmentId);
  const failures = knownFailures(target, environment);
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
  if (gone.length)
    void clearSessions(
      scope,
      environmentId,
      gone.map(({ tabId, at }) => ({ sessionKey: createSessionKey(environmentId, tabId), at })),
    );

  // No tab reports having shown a review's session, so seeing it clears it here.
  const clearOnceSeen = async (failure: ReviewFailure, tabId: string) => {
    if (await whenTabSeen(scope, environmentId, tabId, signal))
      await clearSessions(scope, environmentId, [failure]);
  };
  let saidClosed = false;
  for (const failure of failures) {
    const tabId = tabIdOf(failure);
    if (tabId !== undefined && !closed(tabId)) {
      requestErrorView(scope, { environmentId, tabId });
      requestComposerFocus(scope, target.focusComposer ? { environmentId, tabId } : null);
      showTabWhenOpen(scope, environmentId, tabId);
      if (isReviewFailure(failure)) await clearOnceSeen(failure, tabId);
      return;
    }
    if (isReviewFailure(failure)) {
      const reviewTabId = await showReview(scope, environmentId, signal, failure.review.workflowId);
      if (reviewTabId) await clearOnceSeen(failure, reviewTabId);
      return;
    }
    if (tabId === undefined) {
      if (await showWorkflowFailure(scope, target, failure, signal)) return;
    } else if (!saidClosed && environment) {
      // Reached only while nothing newer opened, so this message is the click's answer.
      saidClosed = true;
      showFailedTabClosedToast(environment, gone, failures[0]?.at, scope);
    }
  }
}
