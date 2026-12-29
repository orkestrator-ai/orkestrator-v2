/**
 * Opens a link to a coordinator's work: a worker named by a mail tile or a
 * waiting prompt, or the work target another node's workspace request
 * carries (`WorkspaceRequest.workTarget`). Every target reuses the path its own
 * surface already uses: the build tab activation the create
 * dialog uses, the graph run view request every launch surface uses, the PR
 * opener, and the machine-qualified workspace opener for another node's work.
 */
import { toast } from "sonner";
import { getPaneLayout } from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createFilesSessionsApi } from "@/lib/backend/files-sessions";
import { scheduleBuildPipelineTabActivation } from "@/lib/feature-build-activation";
import { portalStore } from "@/lib/portal/portal-store";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { openMachineWorkspace } from "@/lib/federation/open-workspace";
import { requestGraphRunView } from "@/lib/graph-run-navigation";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { appCommandScope, defineScopedSlot } from "@/lib/node-scope-slots";
import { requestPaneTabActivation } from "@/lib/pane-layout-authoritative";
import { isPaneNode } from "@/lib/pane-layout-merge";
import { openPullRequestUrl } from "@/lib/pull-request-opener";
import { requestComposerFocus, requestInteractionFocus } from "./native-interaction-navigation";
import { getAllLeaves, paneLayoutStore, type PaneLayoutState } from "@/stores/paneLayoutStore";
import { environmentStore } from "@/stores/environmentStore";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { hydrateBuildPipeline } from "./build-pipeline-persistence";
import {
  finishedUnreadTab,
  newerBuildNotesTab,
  notesPipelinesToRead,
  unreadResultTime,
  type UnreadResultTab,
} from "./unread-result-view";
import type { StoreApi } from "zustand/vanilla";
import { uiStore, type SelectEnvironmentOptions } from "@/stores/uiStore";
import type { CoordinatorWorkTarget } from "./coordinator-work-items";
import type { Environment } from "@/types";
import type { PersistedPaneLayout } from "@/types/paneLayout";
import { newestFailuresFirst } from "@orkestrator/protocol/attention-list";
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("web.environment");

export interface CoordinatorWorkNavigation {
  openPullRequest: (url: string) => void;
  openRemote: (target: Extract<CoordinatorWorkTarget, { type: "remote" }>) => void;
  openBuild: (
    projectId: string,
    pipelineId: string,
    environmentId: string | undefined,
    scope: NodeScope,
  ) => void;
}

const defaultNavigation: CoordinatorWorkNavigation = {
  openPullRequest: (url) => void openPullRequestUrl(url).catch(() => undefined),
  openRemote: (target) => {
    if (target.workTarget && target.nodeId === portalStore.getState().selfId) {
      useRemoteWorkspaceStore.getState().showLocal();
      // This window's own node: the command scope.
      openCoordinatorWorkTarget(target.workTarget);
      return;
    }
    openMachineWorkspace({
      connectionId: target.nodeId,
      projectId: target.projectId,
      environmentId: target.environmentId,
      title: target.title,
      workTarget: target.workTarget,
    });
  },
  openBuild: scheduleBuildPipelineTabActivation,
};

function selectEnvironment(
  scope: NodeScope,
  projectId: string,
  environmentId: string,
  options?: SelectEnvironmentOptions,
): void {
  const ui = scope.store(uiStore).getState();
  ui.setProjectCollapsed(projectId, false);
  ui.selectProjectAndEnvironment(projectId, environmentId, options);
}

/**
 * Selects `tabId` and its pane when the environment's layout has it. Local
 * rather than the web annotations' `openConversationTab` (the same steps), so
 * the sidebar does not bring the annotation client into the startup bundle
 * (plan item 3003).
 */
export function activateTab(scope: NodeScope, environmentId: string, tabId: string): boolean {
  const panes = scope.store(paneLayoutStore).getState();
  const pane = panes.findPaneWithTab(tabId, environmentId);
  if (!pane) return false;
  panes.setActiveTab(pane.id, tabId, environmentId);
  panes.setActivePane(pane.id, environmentId);
  return true;
}

/** Focuses a tab that is in the environment's layout, or asks for it once it arrives. */
function focusTab(scope: NodeScope, environmentId: string, tabId: string): void {
  if (!activateTab(scope, environmentId, tabId))
    requestPaneTabActivation(environmentId, tabId, scope);
}

type ReviewTarget = Extract<CoordinatorWorkTarget, { type: "review" }>;
type PendingTab =
  | { kind: "named"; tabId: string; link?: PendingLink }
  | { kind: "unread-result"; buildRead?: PendingBuildRead };

/** A read of the builds an unread result is compared with, before a tab is chosen. */
interface PendingBuildRead {
  /** The tab shown when the read began: choosing another meanwhile ends the request. */
  readonly shownTabId: string | null;
  /** The result the click was for: its tab may be on screen and clear it meanwhile. */
  readonly result: UnreadResultTab;
  settled: boolean;
}

/** A build's Notes an unread result gave way to. */
interface ShownNotes {
  /** `UnreadResultTab.token` */
  readonly result: string;
  /** `BuildNotesTab.completion` */
  readonly completion: string;
}

const MAX_SHOWN_NOTES = 256;

/** A tab a transcript link named: it lasts as long as the navigation that asked for it. */
interface PendingLink {
  /** The node's `projectSelectionRevision` for that navigation. */
  readonly revision: number;
  /** Looked up while the environment was being set up, so look again once it is. */
  awaitingSetup: boolean;
}

/**
 * One node's open requests still waiting for their environment's layout:
 * tab activations and reviews, by environment, and the layout subscriptions
 * while any is pending (plan item 3011). The layout they wait for is the
 * node's own pane-layout store (plan item 3013).
 */
interface CoordinatorNavigationState {
  readonly scope: NodeScope;
  readonly layouts: StoreApi<PaneLayoutState>;
  readonly pendingTabs: Map<string, PendingTab>;
  /**
   * The Notes last opened over an unread result, by environment. Showing them
   * does not clear that result, so without this every later click would pull
   * the user back to them.
   */
  readonly shownNotes: Map<string, ShownNotes>;
  offTabs: (() => void) | undefined;
  /** What ends or rechecks a pending link: the node's selection and environments. */
  offLinks: (() => void) | undefined;
  // The layout can still be hydrating when Open selects another environment.
  // Keep the intent outside React and let the normal layout persistence publish
  // a restored tab only after the authoritative snapshot has been installed.
  readonly pendingReviews: Map<string, ReviewTarget>;
  offReviews: (() => void) | undefined;
  /** The failure being opened; any later navigation ends it. */
  failure: AbortController | undefined;
}

const navigationState = defineScopedSlot<CoordinatorNavigationState>(
  "coordinator-work-navigation",
  (scope) => {
    const state: CoordinatorNavigationState = {
      scope,
      layouts: scope.store(paneLayoutStore),
      pendingTabs: new Map(),
      shownNotes: new Map(),
      offTabs: undefined,
      offLinks: undefined,
      pendingReviews: new Map(),
      offReviews: undefined,
      failure: undefined,
    };
    scope.onDispose("coordinator-work-navigation", () => {
      state.offTabs?.();
      state.offTabs = undefined;
      state.offLinks?.();
      state.offLinks = undefined;
      state.offReviews?.();
      state.offReviews = undefined;
      state.failure?.abort();
      state.failure = undefined;
      state.pendingTabs.clear();
      state.shownNotes.clear();
      state.pendingReviews.clear();
    });
    return state;
  },
);

function shownTabId(state: CoordinatorNavigationState, environmentId: string): string | null {
  const layout = state.layouts.getState().environments.get(environmentId);
  if (!layout) return null;
  return (
    getAllLeaves(layout.root).find(({ id }) => id === layout.activePaneId)?.activeTabId ?? null
  );
}

/**
 * `clicked` once its own tab, on screen during the build read, has shown and
 * cleared it. One cleared while hidden was read elsewhere and is not compared.
 */
function seenDuringRead(
  state: CoordinatorNavigationState,
  environment: Environment,
  clicked: UnreadResultTab | undefined,
): UnreadResultTab | undefined {
  if (!clicked || environment.unreadSessionKeys?.includes(clicked.sessionKey)) return;
  if (environment.unreadSessionEntries?.some((entry) => entry.sessionKey === clicked.sessionKey))
    return;
  const pane = state.layouts.getState().findPaneWithTab(clicked.tabId, environment.id);
  return pane?.activeTabId === clicked.tabId ? clicked : undefined;
}

/**
 * The tab with the environment's newest result: the unread one, or the Notes of
 * a build that finished after it. `null` while a build is still being read, and
 * `undefined` when the shown tab should stay.
 */
function unreadResultTab(
  state: CoordinatorNavigationState,
  environmentId: string,
  pending: Extract<PendingTab, { kind: "unread-result" }>,
): string | null | undefined {
  const { scope } = state;
  if (scope.store(uiStore).getState().selectedEnvironmentId !== environmentId) return;
  const { buildRead } = pending;
  if (buildRead && buildRead.shownTabId !== shownTabId(state, environmentId)) return;
  const environment = scope.store(environmentStore).getState().getEnvironmentById(environmentId);
  if (!environment) return;
  const tabs = state.layouts.getState().getAllTabs(environmentId);
  const unread = finishedUnreadTab(environment, tabs);
  const seen = seenDuringRead(state, environment, buildRead?.result);
  const result =
    seen && !(unread && unreadResultTime(unread) > unreadResultTime(seen)) ? seen : unread;
  if (!result) return;
  const { pipelines } = scope.store(buildPipelineStore).getState();
  if (!buildRead) {
    const unloaded = notesPipelinesToRead(tabs, pipelines);
    if (unloaded.length) {
      const read = { shownTabId: shownTabId(state, environmentId), result, settled: false };
      pending.buildRead = read;
      // A build that cannot be read does not hold back the unread result.
      void Promise.allSettled(
        unloaded.map((id) => hydrateBuildPipeline(id, undefined, { finishTime: true }, scope)),
      ).then(() => {
        read.settled = true;
        if (state.pendingTabs.get(environmentId) === pending) reconcileTabs(state);
      });
      return null;
    }
  } else if (!buildRead.settled) return null;
  const notes = newerBuildNotesTab(environmentId, result, tabs, pipelines);
  // A result already seen is on screen, so there is nothing to open for it.
  const resultTabId = result === seen ? undefined : result.tabId;
  if (!notes) return resultTabId;
  const { shownNotes } = state;
  const shown = shownNotes.get(environmentId);
  // One jump per completion: after it, the same result leaves the user's tab
  // alone, and another result opens its own.
  if (shown?.completion === notes.completion)
    return shown.result === result.token ? undefined : resultTabId;
  shownNotes.delete(environmentId);
  shownNotes.set(environmentId, { result: result.token, completion: notes.completion });
  while (shownNotes.size > MAX_SHOWN_NOTES) shownNotes.delete(shownNotes.keys().next().value!);
  return notes.tabId;
}

function reconcileTabs(state: CoordinatorNavigationState): void {
  const { pendingTabs } = state;
  for (const [environmentId, pending] of Array.from(pendingTabs)) {
    const store = state.layouts.getState();
    if (store.hydration.get(environmentId) !== "done") continue;
    if (pending.kind === "named" && !store.findPaneWithTab(pending.tabId, environmentId)) continue;
    if (pending.kind === "named") {
      pendingTabs.delete(environmentId);
      focusTab(state.scope, environmentId, pending.tabId);
      continue;
    }
    const tabId = unreadResultTab(state, environmentId, pending);
    if (tabId === null) continue;
    pendingTabs.delete(environmentId);
    if (tabId) focusTab(state.scope, environmentId, tabId);
  }
  releaseTabs(state);
}

/** Ends the subscriptions nothing pending needs any more. */
function releaseTabs(state: CoordinatorNavigationState): void {
  const pending = Array.from(state.pendingTabs.values());
  if (!pending.some((tab) => tab.kind === "named" && tab.link)) {
    state.offLinks?.();
    state.offLinks = undefined;
  }
  if (!pending.length) {
    state.offTabs?.();
    state.offTabs = undefined;
  }
}

/**
 * Drops each pending link the user has navigated away from, so it neither
 * takes focus nor reports over what is shown now, and looks again for the tab
 * of one whose environment has finished being set up.
 */
function reconcileLinks(state: CoordinatorNavigationState): void {
  const { projectSelectionRevision, selectedEnvironmentId } = state.scope.store(uiStore).getState();
  const { getEnvironmentById } = state.scope.store(environmentStore).getState();
  for (const [environmentId, pending] of Array.from(state.pendingTabs)) {
    if (pending.kind !== "named" || !pending.link) continue;
    const { link } = pending;
    if (selectedEnvironmentId !== environmentId || projectSelectionRevision !== link.revision) {
      state.pendingTabs.delete(environmentId);
      continue;
    }
    const environment = getEnvironmentById(environmentId);
    if (!link.awaitingSetup || !environment || settingUp(environment)) continue;
    link.awaitingSetup = false;
    void reportMissingTab(state, environmentId, pending);
  }
  releaseTabs(state);
}

function queueTabActivation(scope: NodeScope, environmentId: string, pending: PendingTab): void {
  const state = navigationState(scope);
  const { pendingTabs } = state;
  pendingTabs.set(environmentId, pending);
  while (pendingTabs.size > 64) pendingTabs.delete(pendingTabs.keys().next().value!);
  state.offTabs ??= state.layouts.subscribe(() => reconcileTabs(state));
  reconcileTabs(state);
  if (pending.kind !== "named" || !pending.link || pendingTabs.get(environmentId) !== pending)
    return;
  if (!state.offLinks) {
    const reconcile = () => reconcileLinks(state);
    const stops = [
      scope.store(uiStore).subscribe(reconcile),
      scope.store(environmentStore).subscribe(reconcile),
    ];
    state.offLinks = () => {
      for (const stop of stops) stop();
    };
  }
  void reportMissingTab(state, environmentId, pending);
}

/** Brings a tab to the front, once the environment's layout has it. */
export function showTabWhenOpen(scope: NodeScope, environmentId: string, tabId: string): void {
  queueTabActivation(scope, environmentId, { kind: "named", tabId });
}

/**
 * Opens what failed (`failure-navigation`, loaded on the first such click).
 * Leaving the environment or opening anything else meanwhile ends it.
 */
function openFailureTarget(
  scope: NodeScope,
  target: Extract<CoordinatorWorkTarget, { type: "failure" }>,
): void {
  const { environmentId, failures } = target;
  const state = navigationState(scope);
  const request = new AbortController();
  state.failure = request;
  const ui = scope.store(uiStore);
  const offSelection = ui.subscribe(({ selectedEnvironmentId }) => {
    if (selectedEnvironmentId !== environmentId) request.abort();
  });
  request.signal.addEventListener("abort", offSelection, { once: true });
  void import("./failure-navigation")
    .then(({ openFailure }) => openFailure(target, scope, request.signal))
    .catch((error: unknown) => {
      log.warn("failure.open-failed", { environmentId, error: formatLogError(error) });
      const tabId = newestFailuresFirst(failures)[0]?.tabId;
      if (tabId && !request.signal.aborted) showTabWhenOpen(scope, environmentId, tabId);
    })
    .finally(() => {
      request.abort();
      if (state.failure === request) state.failure = undefined;
    });
}

/** An environment still being set up can name a tab its layout does not hold yet. */
export function settingUp(environment: Environment): boolean {
  return (
    environment.pendingAgentLaunch === true ||
    environment.status === "creating" ||
    environment.setupPhase === "pending" ||
    environment.setupPhase === "running"
  );
}

/**
 * Drops an activation whose tab is gone and says so. The environment's saved
 * layout decides, read from its own node: the layout in this window hydrates
 * only once the environment runs, so a stopped one would wait forever. A
 * failed read claims nothing. While the environment is being set up the
 * question waits, and `reconcileLinks` asks it again.
 */
async function reportMissingTab(
  state: CoordinatorNavigationState,
  environmentId: string,
  pending: Extract<PendingTab, { kind: "named" }>,
): Promise<void> {
  const { link } = pending;
  if (!link) return;
  const currentEnvironment = () =>
    state.scope.store(environmentStore).getState().getEnvironmentById(environmentId);
  const before = currentEnvironment();
  if (before && settingUp(before)) {
    link.awaitingSetup = true;
    return;
  }
  let layout: PersistedPaneLayout | null;
  try {
    layout = await backendApiForScope(state.scope, createFilesSessionsApi, {
      getPaneLayout,
    }).getPaneLayout(environmentId);
  } catch {
    return;
  }
  // Opened meanwhile, or another click replaced it.
  if (state.pendingTabs.get(environmentId) !== pending) return;
  const environment = currentEnvironment();
  if (!environment) return;
  if (settingUp(environment)) {
    link.awaitingSetup = true;
    return;
  }
  if (state.layouts.getState().findPaneWithTab(pending.tabId, environmentId)) return;
  if (layout) {
    // A layout this client cannot read claims nothing either.
    if (!isPaneNode(layout.root)) return;
    const leaves = getAllLeaves(layout.root);
    if (leaves.some((leaf) => leaf.tabs.some((tab) => tab.id === pending.tabId))) return;
  }
  state.pendingTabs.delete(environmentId);
  reconcileTabs(state);
  toast.info("That tab is no longer open", {
    description: `Showing ${environment.name} without it.`,
  });
}

function reconcileReviews(state: CoordinatorNavigationState): void {
  const { pendingReviews } = state;
  for (const [environmentId, target] of Array.from(pendingReviews)) {
    const store = state.layouts.getState();
    if (store.hydration.get(environmentId) !== "done") continue;
    const paneId = store.getActivePaneId(environmentId);
    if (!paneId) continue;
    pendingReviews.delete(environmentId);
    const existing = store
      .getAllTabs(environmentId)
      .find(
        (tab) =>
          tab.type === "multi-review" &&
          tab.multiReviewTabData?.workflowId === target.workflowId &&
          !tab.multiReviewTabData.reviewerId,
      );
    const tabId = existing?.id ?? `multi-review:${target.workflowId}`;
    if (!existing)
      store.addTab(
        paneId,
        {
          id: tabId,
          type: "multi-review",
          multiReviewTabData: { environmentId, workflowId: target.workflowId },
        },
        environmentId,
      );
    focusTab(state.scope, environmentId, tabId);
  }
  if (!pendingReviews.size) {
    state.offReviews?.();
    state.offReviews = undefined;
  }
}

/**
 * Opens `target` on `scope`'s node (the app's command scope when omitted:
 * the mail tiles and prompts that call this name none yet).
 */
export function openCoordinatorWorkTarget(
  target: CoordinatorWorkTarget,
  navigation: CoordinatorWorkNavigation = defaultNavigation,
  scope: NodeScope = appCommandScope(),
): void {
  const navigating = navigationState(scope);
  navigating.failure?.abort();
  navigating.failure = undefined;
  switch (target.type) {
    case "failure":
      // As below: the environment is already selected.
      openFailureTarget(scope, target);
      return;
    case "unread-result":
      // Sidebar selection has already run. Read the owning scope after hydration
      // so a late clear or a closed tab cannot redirect the user.
      queueTabActivation(scope, target.environmentId, { kind: "unread-result" });
      return;
    case "worker-tab":
      requestInteractionFocus(
        scope,
        target.tabId && target.interactionId
          ? {
              environmentId: target.environmentId,
              tabId: target.tabId,
              interactionId: target.interactionId,
            }
          : null,
      );
      requestComposerFocus(
        scope,
        target.tabId && target.focusComposer
          ? {
              environmentId: target.environmentId,
              tabId: target.tabId,
              interactionId: target.interactionId,
            }
          : null,
      );
      selectEnvironment(
        scope,
        target.projectId,
        target.environmentId,
        target.link ? { navigationOnly: true } : undefined,
      );
      if (target.tabId) {
        const revision = scope.store(uiStore).getState().projectSelectionRevision;
        queueTabActivation(scope, target.environmentId, {
          kind: "named",
          tabId: target.tabId,
          ...(target.link ? { link: { revision, awaitingSetup: false } } : {}),
        });
      }
      return;
    case "build":
      navigation.openBuild(target.projectId, target.pipelineId, target.environmentId, scope);
      return;
    case "review": {
      selectEnvironment(scope, target.projectId, target.environmentId);
      const tab = scope
        .store(paneLayoutStore)
        .getState()
        .getAllTabs(target.environmentId)
        .find(
          (item) =>
            item.type === "multi-review" &&
            item.multiReviewTabData?.workflowId === target.workflowId &&
            !item.multiReviewTabData.reviewerId,
        );
      if (tab) focusTab(scope, target.environmentId, tab.id);
      else {
        const state = navigationState(scope);
        const { pendingReviews } = state;
        pendingReviews.set(target.environmentId, target);
        while (pendingReviews.size > 64) pendingReviews.delete(pendingReviews.keys().next().value!);
        state.offReviews ??= state.layouts.subscribe(() => reconcileReviews(state));
        reconcileReviews(state);
      }
      return;
    }
    case "graph-run":
      selectEnvironment(scope, target.projectId, target.environmentId);
      requestGraphRunView(
        {
          runId: target.runId,
          projectId: target.projectId,
          environmentId: target.environmentId,
          mock: false,
          ...(target.title ? { title: target.title } : {}),
        },
        scope,
      );
      return;
    case "pull-request":
      navigation.openPullRequest(target.url);
      return;
    case "remote":
      navigation.openRemote(target);
      return;
  }
}
