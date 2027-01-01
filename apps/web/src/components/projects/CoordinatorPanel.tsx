import { coordinatorRuntimeId, ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { toast } from "sonner";
import { LazyRestartBackendDialog } from "@/components/layout/LazyConfirmationDialogs";
import { flushSync } from "react-dom";
import { useEffect, useMemo, useState } from "react";
import { AlertCircle, Loader2, Pause, Play, Plus, RotateCcw } from "lucide-react";
import { useCoordinatorActions } from "./useCoordinatorActions";
import { useCoordinatorActiveTurn } from "./useCoordinatorActiveTurn";
import { useCoordinatorGitActions } from "./useCoordinatorGitActions";
import { useCoordinatorLaunches } from "./useCoordinatorLaunches";
import { useCoordinatorSelection } from "./useCoordinatorSelection";
import { useCoordinatorPanelData } from "./useCoordinatorPanelData";
import { CoordinatorConversationPane } from "./CoordinatorConversationPane";
import { CoordinatorToolbar } from "./CoordinatorToolbar";
import { CoordinatorWorkerPrompts } from "./CoordinatorWorkerPrompts";
import { ProjectCheckoutNotice } from "./ProjectCheckoutNotice";
import { useProjectCheckout } from "./useProjectCheckout";
import { coordinatorPaneLayoutStore } from "@/stores/coordinatorPaneLayoutStore";
import {
  COORDINATOR_SIDE_AGENT_EXPLANATION,
  COORDINATOR_TIER_LABELS,
  COORDINATOR_TIER_MEANINGS,
  CoordinatorActionAlert,
  CoordinatorBanner,
  coordinatorReadOnlyTier,
} from "./CoordinatorPanelNotices";
import type { AgentPlatformBadge } from "@/components/chat/AgentModelPicker";
import { AGENT_PLATFORMS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { parseStandingInstruction } from "@orkestrator/protocol/coordinator-standing-instruction";
import { CoordinatorPaneTree } from "./CoordinatorPaneTree";
import { CoordinatorConversationTab } from "./CoordinatorConversationTab";
import { isCoordinatorTurnPhaseActive } from "@/lib/coordinator-active-turn";
import {
  collectCoordinatorLeaves,
  focusCoordinatorPane,
  focusedCoordinatorConversationId,
} from "@/lib/coordinator-pane-layout";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import {
  FLOATING_NOTICE_ACTION,
  FloatingNoticeAnchor,
  FloatingNoticeLayer,
} from "@/components/ui/floating-notice";
import { useNodeScope, useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { createSessionKey } from "@/lib/utils";
import { useNativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { nativeComposeStore } from "@/stores/nativeComposeStore";
import { useActiveCoordinatorConversationStore } from "@/stores/activeCoordinatorConversationStore";
import { unusedCoordinatorConversationIds } from "@/lib/coordinator-unused-conversations";
import { CoordinatorPullRequestWatchProvider } from "@/lib/coordinator-pull-request-watch";
import { useScopeBackend } from "@/hooks/useScopeBackend";

interface CoordinatorPanelProps {
  projectId: string;
}

export function CoordinatorPanel({ projectId }: CoordinatorPanelProps) {
  const nodeBackend = useScopeBackend();
  // The project is on the node of the scope this page renders in.
  const nodeId = useScopesWithCommandFallback().scope.nodeId;
  // This node's coordinator tab groups (plan item 3011).
  const paneLayouts = useNodeScope().store(coordinatorPaneLayoutStore);
  // The same node's compose drafts (plan item 3013).
  const composeDrafts = useNodeScope().store(nativeComposeStore);
  // Read from this node's own project list: a project id is per node.
  const checkout = useProjectCheckout(projectId);
  const {
    snapshot,
    snapshotConfirmed,
    git,
    loading,
    error: loadError,
    clearError: clearLoadError,
    freshness,
    load,
    applySnapshot: setSnapshot,
    applyGit: setGit,
    invalidateView,
    refreshView,
  } = useCoordinatorPanelData(projectId);
  const {
    runAction,
    actionError,
    setActionError: setError,
    gitBusy,
    fetching,
    conversationBusy,
  } = useCoordinatorActions();
  // Closing the main conversation is confirmed; side agents close at once.
  // Change agent can also keep the previous conversation as a side agent.
  const withBackendRestart = useNativeAgentProjectionStore((state) => state.withBackendRestart);
  const [restartId, setRestartId] = useState<string | null>(null);
  const [pendingMainClose, setPendingMainClose] = useState<{
    id: string;
    title: string;
    paneId: string;
    changeAgent: boolean;
    keepAsSide?: boolean;
  } | null>(null);
  const [replacement, setReplacement] = useState<{ projectId: string; id: string } | null>(null);
  const error = actionError ?? loadError;

  const { runGit, prepareSwitch, confirmUpstreamMerge } = useCoordinatorGitActions({
    projectId,
    snapshot,
    setGit,
    refreshView,
    runAction,
  });

  // The main coordinator first, then side agents in number order.
  const conversations = useMemo(
    () =>
      (snapshot?.workspace.conversations.filter((item) => !item.closedAt) ?? []).toSorted(
        (a, b) =>
          (a.role === "main" ? 0 : 1) - (b.role === "main" ? 0 : 1) ||
          (a.sideOrdinal ?? 0) - (b.sideOrdinal ?? 0),
      ),
    [snapshot],
  );
  const conversationIds = useMemo(() => {
    const ids = conversations.map((item) => item.id);
    if (replacement?.projectId === projectId && !ids.includes(replacement.id)) {
      ids.push(replacement.id);
    }
    return ids;
  }, [conversations, projectId, replacement]);
  const {
    layout,
    layoutStatus,
    retryLayout,
    backendSelectedId,
    updateLayout,
    changeLayout,
    selectConversation,
    selectionPending,
  } = useCoordinatorSelection({
    projectId,
    snapshot,
    snapshotConfirmed,
    conversationIds,
    setSnapshot,
    invalidateView,
    setError,
  });
  const hasMain = conversations.some((item) => item.role === "main");
  const newConversationLabel = hasMain ? "New side agent" : "Start Coordinator";
  const availablePlatforms = useMemo(
    () =>
      AGENT_PLATFORMS.filter(
        (platform) => snapshot?.providerAvailability[platform]?.available === true,
      ),
    [snapshot],
  );
  // Only the caveats that come with an *available* platform. A reason attached
  // to one the user cannot pick is an explanation of an absence, and belongs
  // nowhere near the picker. These are shown inside the model picker, so the
  // limitation is readable at the moment the platform is chosen — including a
  // mailbox that cannot deliver a worker's reply, and a read-only boundary
  // nothing outside the agent verifies. The reason is shown as the backend
  // wrote it: the tier pill beside it already says whether the boundary is
  // verified, so the note does not say so a second time.
  const { platformNotes, platformBadges } = useMemo(() => {
    const notes: Partial<Record<AgentPlatform, string>> = {};
    const badges: Partial<Record<AgentPlatform, AgentPlatformBadge>> = {};
    for (const platform of availablePlatforms) {
      const qualification = snapshot?.providerAvailability[platform];
      if (qualification?.reason) notes[platform] = qualification.reason;
      const tier = coordinatorReadOnlyTier(qualification?.tier);
      if (tier) {
        badges[platform] = {
          label: `Read-only · ${COORDINATOR_TIER_LABELS[tier]}`,
          description: COORDINATOR_TIER_MEANINGS[tier],
          tone: tier === "enforced" ? "positive" : "caution",
        };
      }
    }
    return { platformNotes: notes, platformBadges: badges };
  }, [availablePlatforms, snapshot]);
  const {
    pendingLaunches,
    launchErrors,
    startConversation,
    claimLaunch,
    settleLaunch,
    clearLaunchError,
  } = useCoordinatorLaunches({
    projectId,
    snapshot,
    setSnapshot,
    confirmUpstreamMerge,
  });
  // The conversation in the focused group; the backend's selection until the
  // layout has caught up with it.
  const focusedId = layout ? focusedCoordinatorConversationId(layout) : null;
  const selected =
    conversations.find((item) => item.id === focusedId) ??
    conversations.find((item) => item.id === backendSelectedId);
  // The window's agent information button reads the focused conversation as
  // its active tab, so its usage, limits and account show as for any agent tab.
  const workspaceId = snapshot?.workspace.id;
  const selectedId = selected?.id;
  const selectedTabId = selected?.tabId;
  const selectedAgent = selected?.agent;
  const selectedProviderSessionId = selected?.providerSessionId;
  useEffect(() => {
    if (!workspaceId || !selectedId || !selectedTabId) return;
    const store = useActiveCoordinatorConversationStore.getState();
    store.publish({
      nodeId,
      projectId,
      tabId: selectedTabId,
      data: {
        platform: selectedAgent,
        environmentId: coordinatorRuntimeId(workspaceId, selectedId),
        isLocal: true,
        sessionId: selectedProviderSessionId,
      },
    });
    return () => store.clear(nodeId, projectId, selectedTabId);
  }, [
    nodeId,
    projectId,
    selectedAgent,
    selectedId,
    selectedProviderSessionId,
    selectedTabId,
    workspaceId,
  ]);
  const selectedSessionKey =
    snapshot && selected
      ? createSessionKey(coordinatorRuntimeId(snapshot.workspace.id, selected.id), selected.tabId)
      : null;
  const selectedTurnPhase = useNativeAgentProjectionStore((state) =>
    selectedSessionKey ? state.projections.get(selectedSessionKey)?.turn.phase : undefined,
  );
  const selectedTurnActive = isCoordinatorTurnPhaseActive(selectedTurnPhase);

  // A settled turn may have changed delegations: one coalesced conditional read.
  useEffect(() => {
    if (!selectedSessionKey || selectedTurnActive) return;
    invalidateView();
  }, [invalidateView, selectedSessionKey, selectedTurnActive]);
  const mountedConversationIds = useMemo(
    () =>
      new Set(
        layout
          ? collectCoordinatorLeaves(layout.root).flatMap((pane) =>
              pane.activeConversationId ? [pane.activeConversationId] : [],
            )
          : [],
      ),
    [layout],
  );
  const activeTurn = useCoordinatorActiveTurn(
    projectId,
    snapshot?.workspace,
    mountedConversationIds,
  );

  if (projectId !== ORKESTRATOR_WORKSPACE_ID && checkout !== "ready") {
    return <ProjectCheckoutNotice projectId={projectId} state={checkout} />;
  }

  if (loading && !snapshot) {
    return (
      <div
        id="project-panel-coordinator"
        role="tabpanel"
        className="grid h-full place-items-center"
      >
        <div role="status">
          <Loader2 className="size-6 animate-spin text-muted-foreground" aria-hidden="true" />
          <span className="sr-only">Loading Coordinator</span>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div
        id="project-panel-coordinator"
        role="tabpanel"
        className="grid h-full place-items-center p-8"
      >
        <div className="max-w-lg rounded-xl border border-destructive/40 bg-card p-6 text-center">
          <AlertCircle className="mx-auto mb-3 size-8 text-failure" />
          <h2 className="font-semibold">Coordinator unavailable</h2>
          <p className="mt-2 text-sm text-muted-foreground">{error}</p>
          <Button className="mt-4" variant="outline" onClick={() => void load()}>
            <RotateCcw className="size-4" />
            Retry
          </Button>
        </div>
      </div>
    );
  }

  const conversationById = new Map(conversations.map((item) => [item.id, item]));
  /**
   * Opens a conversation: the main when none is open, else a side agent.
   * `replacingMain` closes or demotes that main, so the new one is a fresh,
   * unassigned main whose composer offers every qualified platform.
   */
  const createConversation = (replacingMain?: string, keepAsSide = false) => {
    // Empty, unassigned side agents close as the new one opens, so unused
    // composers cannot use up the open-conversation limit.
    const closeUnused = unusedCoordinatorConversationIds(
      snapshot.workspace,
      composeDrafts.getState().drafts,
      pendingLaunches,
    );
    void runAction(
      "conversation",
      async () => {
        const originalPane =
          replacingMain && layout
            ? collectCoordinatorLeaves(layout.root).find((pane) =>
                pane.conversationIds.includes(replacingMain),
              )
            : null;
        const originalIndex = originalPane?.conversationIds.indexOf(replacingMain!) ?? 0;
        let closedSnapshot = null;
        let createdSnapshot;
        setReplacement(replacingMain ? { projectId, id: replacingMain } : null);
        try {
          if (replacingMain && keepAsSide) {
            createdSnapshot = await nodeBackend.convertCoordinatorToSideAgent(
              projectId,
              replacingMain,
              closeUnused,
            );
          } else {
            closedSnapshot = replacingMain
              ? await nodeBackend.closeCoordinatorConversation(projectId, replacingMain)
              : null;
            createdSnapshot = await nodeBackend.createCoordinatorConversation(
              projectId,
              undefined,
              closeUnused,
            );
          }
        } catch (cause) {
          // Closing succeeded even though creation failed; never leave a
          // closed conversation visible as though it were still usable.
          if (closedSnapshot) setSnapshot(closedSnapshot);
          setReplacement(null);
          throw cause;
        }
        if (replacingMain) {
          // Mail can ensure a main between close and create. In that case
          // create returns a side: keep it, but replacement and focus belong
          // to the actual main, never to the API's selected side.
          const main = createdSnapshot.workspace.conversations.find(
            (item) => item.role === "main" && !item.closedAt,
          );
          if (!main) {
            setSnapshot(createdSnapshot);
            setReplacement(null);
            throw new Error("No open main conversation after changing agent");
          }
          createdSnapshot = {
            ...createdSnapshot,
            workspace: { ...createdSnapshot.workspace, selectedConversationId: main.id },
          };
        }
        // Read after the requests, before publishing the new open set can
        // reconcile away the placeholder. Keep moves and divider edits made
        // while the backend was busy.
        const latestLayout = paneLayouts.getState().entries[projectId]?.layout;
        const replacementLayout =
          replacingMain && latestLayout ? structuredClone(latestLayout) : null;
        const replacementId = createdSnapshot.workspace.selectedConversationId;
        if (replacementLayout && replacementId) {
          const panes = collectCoordinatorLeaves(replacementLayout.root);
          const target =
            panes.find((pane) => pane.conversationIds.includes(replacingMain!)) ??
            panes.find((pane) => pane.id === originalPane?.id) ??
            panes.find((pane) => pane.id === replacementLayout.activePaneId) ??
            panes[0];
          if (target) {
            // A newer snapshot may already have inserted the new ID.
            for (const pane of panes) {
              pane.conversationIds = pane.conversationIds.filter((id) => id !== replacementId);
            }
            const index = target.conversationIds.indexOf(replacingMain!);
            if (index >= 0) target.conversationIds.splice(index, keepAsSide ? 0 : 1, replacementId);
            else
              target.conversationIds.splice(
                Math.min(originalIndex, target.conversationIds.length),
                0,
                replacementId,
              );
            target.activeConversationId = replacementId;
            replacementLayout.activePaneId = target.id;
          }
        }
        // Publish the open set before the external layout store: a store
        // notification can synchronously render and reconcile the new ID.
        flushSync(() => {
          setSnapshot(createdSnapshot);
          setReplacement(null);
        });
        if (replacementLayout && replacementId) {
          paneLayouts.getState().setLayout(projectId, replacementLayout);
        }
        const createdId = createdSnapshot.workspace.selectedConversationId;
        if (createdId && (replacingMain || selectionPending())) selectConversation(createdId);
      },
      {
        failureMessage: replacingMain
          ? "Could not change the Coordinator's agent"
          : "Could not create conversation",
      },
    );
  };
  const paused = snapshot.workspace.lifecycleState === "paused";
  const setPaused = (pause: boolean) => {
    const action = pause
      ? nodeBackend.pauseProjectCoordinator
      : nodeBackend.resumeProjectCoordinator;
    void runAction("conversation", async () => setSnapshot(await action(projectId)), {
      failureMessage: "Could not update Coordinator",
    });
  };
  const closeConversation = (conversationId: string) => {
    void runAction(
      "conversation",
      async () =>
        setSnapshot(await nodeBackend.closeCoordinatorConversation(projectId, conversationId)),
      { failureMessage: "Could not close conversation" },
    );
  };
  const clearStandingInstruction = (conversationId: string, instructionId: string) => {
    void runAction(
      "conversation",
      async () => {
        const next = await nodeBackend.clearCoordinatorStandingInstruction(
          projectId,
          conversationId,
          instructionId,
        );
        setSnapshot(next);
        const standing = parseStandingInstruction(
          next.workspace.conversations.find(({ id }) => id === conversationId)?.standingInstruction,
        );
        if (standing && standing.id !== instructionId)
          throw new Error(
            "Nothing was cleared: a newer standing instruction had replaced the one you saw. It is shown now.",
          );
      },
      { failureMessage: "Could not clear the standing instruction" },
    );
  };
  const retryConversation = (conversationId: string) => {
    void runAction(
      "conversation",
      async () =>
        setSnapshot(await nodeBackend.retryCoordinatorConversation(projectId, conversationId)),
      { failureMessage: "Could not retry conversation" },
    );
  };
  // Keep action failures announced even when the repository retains the same error.
  const actionAlert = error;

  return (
    <CoordinatorPullRequestWatchProvider projectId={projectId}>
      <div
        id="project-panel-coordinator"
        role="tabpanel"
        data-agent-scope=""
        className="flex h-full min-h-0 flex-col bg-background"
      >
        <CoordinatorToolbar
          snapshot={snapshot}
          git={git}
          announcedError={actionAlert}
          gitBusy={gitBusy}
          fetching={fetching}
          conversationBusy={conversationBusy}
          freshness={freshness}
          runGit={runGit}
          prepareSwitch={prepareSwitch}
          activeTurn={activeTurn}
          selectedAgent={selected?.agent}
          paused={paused}
          onPause={() => setPaused(true)}
        />

        {/* Conversations own their stacks. Panel-wide notices join the stack of the
            conversation in the top right corner, where they would cover it. */}
        <FloatingNoticeLayer anchor={false}>
          {actionAlert ? (
            <CoordinatorActionAlert
              message={actionAlert}
              onDismiss={() => {
                setError(null);
                clearLoadError();
              }}
            />
          ) : null}
          {/* Only from a workspace record an older backend stored, until
        `ensure` (Retry) recovers it (version-compatibility.md). */}
          {snapshot.workspace.lifecycleState === "error" ? (
            <CoordinatorBanner
              tone="error"
              label="Startup failed"
              summary="Coordinator startup failed."
              action={
                <Button
                  size="sm"
                  variant="secondary"
                  className={FLOATING_NOTICE_ACTION}
                  disabled={conversationBusy}
                  onClick={() =>
                    void runAction("conversation", load, {
                      failureMessage: "Could not open Coordinator",
                    })
                  }
                >
                  <RotateCcw className="size-3" />
                  Retry
                </Button>
              }
            >
              <span className="font-medium">Coordinator startup failed.</span>{" "}
              <span className="text-muted-foreground">
                {snapshot.workspace.lastStartupError ?? "The Coordinator could not be started."}
              </span>
            </CoordinatorBanner>
          ) : null}
          {paused ? (
            <CoordinatorBanner
              tone="info"
              label="Paused"
              summary="Coordination is paused."
              icon={Pause}
              action={
                <Button
                  size="sm"
                  variant="secondary"
                  className={FLOATING_NOTICE_ACTION}
                  disabled={conversationBusy}
                  onClick={() => setPaused(false)}
                >
                  <Play className="size-3" />
                  Resume
                </Button>
              }
            >
              Coordination is paused. Mail and new turns wait until you resume; conversations stay
              readable.
            </CoordinatorBanner>
          ) : null}

          {/* The prompts banner owns the app-wide subscriptions; it sits beside
        the conversations, so a write it alone reads does not render them. */}
          <CoordinatorWorkerPrompts snapshot={snapshot} />

          <div className="relative min-h-0 min-w-0 flex-1">
            {/* Where panel-wide notices go while no conversation is in that corner. */}
            <FloatingNoticeAnchor className="top-12 right-3" />
            {layout ? (
              <CoordinatorPaneTree
                layout={layout}
                onLayoutChange={changeLayout}
                onFocusPane={(paneId) =>
                  changeLayout((current) => focusCoordinatorPane(current, paneId))
                }
                conversationLabel={(id) => conversationById.get(id)?.title ?? "Conversation"}
                renderTab={(id, pane, paneFocused) => {
                  const item = conversationById.get(id);
                  if (!item) return null;
                  const requestMainClose = (changeAgent: boolean) =>
                    setPendingMainClose({
                      id: item.id,
                      title: item.title,
                      paneId: pane.id,
                      changeAgent,
                    });
                  return (
                    <CoordinatorConversationTab
                      key={id}
                      conversation={item}
                      home={projectId === ORKESTRATOR_WORKSPACE_ID}
                      pane={pane}
                      layout={layout}
                      paneFocused={paneFocused}
                      markMain={conversations.length > 1}
                      conversationBusy={conversationBusy}
                      onSelect={() => {
                        updateLayout((current) => focusCoordinatorPane(current, pane.id, id));
                        selectConversation(id);
                      }}
                      onClose={() =>
                        item.role === "main" ? requestMainClose(false) : closeConversation(item.id)
                      }
                      onChangeAgent={() => requestMainClose(true)}
                      onRestartBackend={
                        snapshot.workspace.lifecycleState === "ready" &&
                        item.agent &&
                        availablePlatforms.includes(item.agent)
                          ? () => setRestartId(item.id)
                          : undefined
                      }
                      onLayoutChange={changeLayout}
                    />
                  );
                }}
                renderStripActions={(pane) => (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ml-1 shrink-0"
                    disabled={conversationBusy}
                    onClick={(event) => {
                      // The new conversation joins the focused group, so focus
                      // this one without selecting the tab it is about to replace.
                      event.stopPropagation();
                      updateLayout((current) => focusCoordinatorPane(current, pane.id));
                      createConversation();
                    }}
                    title={hasMain ? COORDINATOR_SIDE_AGENT_EXPLANATION : newConversationLabel}
                  >
                    <Plus className="size-3.5" />
                    {/* The strip scrolls, so on a phone the action is its icon. */}
                    <span className="max-sm:sr-only">{newConversationLabel}</span>
                  </Button>
                )}
                renderContent={(pane, paneFocused, isTopRight) => {
                  const conversationId = pane.activeConversationId;
                  return (
                    <CoordinatorConversationPane
                      conversation={
                        conversationId ? conversationById.get(conversationId) : undefined
                      }
                      paneFocused={paneFocused}
                      hostsPanelNotices={isTopRight}
                      projectId={projectId}
                      snapshot={snapshot}
                      availablePlatforms={availablePlatforms}
                      platformNotes={platformNotes}
                      platformBadges={platformBadges}
                      launch={conversationId ? pendingLaunches.get(conversationId) : undefined}
                      launchError={conversationId ? launchErrors.get(conversationId) : undefined}
                      claimLaunch={claimLaunch}
                      clearLaunchError={clearLaunchError}
                      settleLaunch={settleLaunch}
                      startConversation={startConversation}
                      confirmUpstreamMerge={confirmUpstreamMerge}
                      conversationBusy={conversationBusy}
                      newConversationLabel={newConversationLabel}
                      onCreateConversation={() => createConversation()}
                      onRetry={() => void load()}
                      onRetryConversation={retryConversation}
                      onClearStandingInstruction={clearStandingInstruction}
                      onCloseConversation={(id) => {
                        const item = conversationById.get(id);
                        if (item?.role === "main") {
                          setPendingMainClose({
                            id,
                            title: item.title,
                            paneId: pane.id,
                            changeAgent: false,
                          });
                        } else closeConversation(id);
                      }}
                    />
                  );
                }}
              />
            ) : layoutStatus === "failed" ? (
              <CoordinatorLayoutReadFailed onRetry={retryLayout} />
            ) : null}
          </div>
        </FloatingNoticeLayer>

        {restartId && conversationById.has(restartId) && (
          <LazyRestartBackendDialog
            name={conversationById.get(restartId)!.title}
            target="conversation"
            disabled={conversationBusy || snapshot.workspace.lifecycleState !== "ready"}
            onCancel={() => setRestartId(null)}
            onConfirm={() => {
              setRestartId(null);
              void runAction(
                "conversation",
                async () => {
                  const runtimeId = coordinatorRuntimeId(snapshot.workspace.id, restartId);
                  setSnapshot(
                    await withBackendRestart(runtimeId, () =>
                      nodeBackend.restartCoordinatorBackend(projectId, restartId),
                    ),
                  );
                  toast.success("Conversation backend restarted");
                },
                { failureMessage: "Could not restart the conversation backend" },
              );
            }}
          />
        )}
        <AlertDialog
          open={pendingMainClose !== null}
          onOpenChange={(open) => {
            if (!open) setPendingMainClose(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {pendingMainClose?.changeAgent
                  ? "Change the Coordinator's agent?"
                  : "Close the main conversation?"}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {mainCloseDescription({
                  home: projectId === ORKESTRATOR_WORKSPACE_ID,
                  title: pendingMainClose?.title ?? "The main conversation",
                  changeAgent: pendingMainClose?.changeAgent ?? false,
                  keepAsSide: pendingMainClose?.keepAsSide ?? false,
                  hasAgent: Boolean(
                    pendingMainClose && conversationById.get(pendingMainClose.id)?.agent,
                  ),
                })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {pendingMainClose?.changeAgent && (
              <label className="flex items-center gap-2 text-sm font-medium">
                <Checkbox
                  checked={pendingMainClose.keepAsSide ?? false}
                  onCheckedChange={(checked) =>
                    setPendingMainClose(
                      (current) => current && { ...current, keepAsSide: checked === true },
                    )
                  }
                />
                Keep this conversation as a side agent
              </label>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel>
                {pendingMainClose?.keepAsSide ? "Cancel" : "Keep open"}
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  const target = pendingMainClose;
                  setPendingMainClose(null);
                  if (!target) return;
                  if (!target.changeAgent) {
                    closeConversation(target.id);
                    return;
                  }
                  // The next main joins the group the old one was in.
                  updateLayout((current) => focusCoordinatorPane(current, target.paneId));
                  createConversation(target.id, target.keepAsSide);
                }}
              >
                {pendingMainClose?.changeAgent ? "Change agent" : "Close conversation"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </CoordinatorPullRequestWatchProvider>
  );
}

/**
 * What replacing the main conversation does to work it started. A project's
 * open delegations move to the next main. Updates on work Orkestrator's home
 * delegated do not: they go only to the conversation that asked, and not even
 * there once it is a side agent (docs/architecture/agent-messaging.md,
 * "Delegated work in Orkestrator"). Nor does a message start home's next main:
 * home takes no mail but those updates, so the user starts it.
 */
function mainCloseDescription({
  home,
  title,
  changeAgent,
  keepAsSide,
  hasAgent,
}: {
  home: boolean;
  title: string;
  changeAgent: boolean;
  keepAsSide: boolean;
  hasAgent: boolean;
}): string {
  const closing = keepAsSide
    ? `You can continue this conversation as a side agent. It keeps its history and can no longer ${home ? "give work to projects" : "launch workers"}.`
    : `${title} will close.`;
  const opening = `${closing} A new main conversation opens, where you choose its agent.`;
  if (home) {
    const work = `Work already given to projects carries on, but its updates will not reach the new conversation${keepAsSide ? " or this one" : ""}. To find out how that work stands, ask the new conversation to check with each project.`;
    return changeAgent
      ? `${opening} ${work}`
      : `${closing} To carry on, choose Start Coordinator. It opens a new main conversation, where you choose its agent. ${work}`;
  }
  const chooseAgent = hasAgent ? " To choose the agent yourself, use Change agent instead." : "";
  return changeAgent
    ? `${opening} Open delegations move to the new main. A report that arrives before you choose starts it with the default agent.`
    : `${closing} The next message to the Coordinator starts a new main conversation with the default agent, and open delegations move to it.${chooseAgent}`;
}

/**
 * The tab groups could not be read. Nothing is shown in their place: a
 * default grouping saved now would replace the user's (to-do 5000, retired).
 * The store reads again on its own; Retry reads at once.
 */
function CoordinatorLayoutReadFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="grid h-full place-items-center p-8">
      <div
        className="max-w-md rounded-xl border border-border/70 bg-card p-6 text-center"
        data-coordinator-layout-read-failed=""
      >
        <AlertCircle className="mx-auto mb-3 size-6 text-muted-foreground" aria-hidden="true" />
        <h2 className="font-semibold">Could not load the tab groups</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Your conversations are still open. They appear here, in your groups, once the groups can
          be read. Trying again automatically.
        </p>
        <Button className="mt-4" variant="outline" size="sm" onClick={onRetry}>
          <RotateCcw className="size-4" />
          Retry now
        </Button>
      </div>
    </div>
  );
}
