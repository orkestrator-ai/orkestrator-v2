import { useEffect, useEffectEvent, useMemo, useRef, useState, useCallback } from "react";
import { isMultiReviewTerminalPhase } from "@orkestrator/protocol/multi-review";
import { toast } from "sonner";
import { SortableContext, horizontalListSortingStrategy } from "@dnd-kit/sortable";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { usePaneLayoutStore } from "@/stores/paneLayoutStore";
import { useFileDirtyStore } from "@/stores/fileDirtyStore";
import { useNodeScope } from "@/lib/node-scope/providers";
import type { PaneLeaf } from "@/types/paneLayout";
import { createDraggableTabId, parseDraggableTabId } from "@/types/paneLayout";
import { cn, createSessionKey } from "@/lib/utils";
import {
  discardFileDraft,
  getFileDraftRevisionState,
  releaseFileDraftRevisionState,
  resolveFileDraftDiscardConflict,
} from "@/lib/file-draft-persistence";
import { DraftRevisionConflictError } from "@/lib/compose-draft-persistence";
import { findEmbeddedTab } from "@/lib/pane-layout-embedded";
import { DraggableTab } from "./DraggableTab";
import {
  agentTabDraftKeys,
  closeAgentTabGroup,
  presentedPaneTabs,
  usePendingAgentTabCloses,
} from "./close-agent-tab";
import { TabLaunchPlaceholder, useEnvironmentTabLaunches } from "./TabLaunchShimmer";
import { moveTabFocus, TAB_STRIP_CLASS } from "./TabShell";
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
import { createLogger, formatLogError } from "@/lib/logger";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { useNativeSessionActivity } from "@/stores/nativeSessionActivityStore";

const log = createLogger("web.pane-layout");

interface DraggableTabBarProps {
  pane: PaneLeaf;
  environmentId: string;
  onTabSelect: (tabId: string) => void;
  onTabRefresh?: (tabId: string) => void;
  isDropTarget?: boolean;
  /** Currently dragged tab ID (for cross-pane visual feedback) */
  activeDragId?: string | null;
  /** Pane ID currently being dragged over */
  dragOverPaneId?: string | null;
  /** Whether this pane is the focused pane */
  isPaneFocused?: boolean;
}

export function DraggableTabBar({
  pane,
  environmentId,
  onTabSelect,
  onTabRefresh,
  isDropTarget = false,
  activeDragId,
  dragOverPaneId,
  isPaneFocused = false,
}: DraggableTabBarProps) {
  const nodeBackend = useScopeBackend();
  const removeTab = usePaneLayoutStore((state) => state.removeTab);
  const multiReviews = useNodeScope().store(multiReviewStore);
  const launches = useEnvironmentTabLaunches(environmentId);
  // A launch lands in the focused pane, so its placeholder sits there too.
  const placeholders = isPaneFocused ? launches.filter((launch) => !launch.arrived) : [];
  const placeholderHasFocus = placeholders.some((launch) => launch.focused);
  const isDirty = useFileDirtyStore((state) => state.isDirty);
  const clearDirty = useFileDirtyStore((state) => state.clearDirty);
  // The node this pane's file drafts are kept on.
  const draftScope = useNodeScope();
  const pendingAgentCloses = usePendingAgentTabCloses(draftScope);
  const { tabs: visibleTabs, activeTabId } = useMemo(
    () => presentedPaneTabs(pane, environmentId, pendingAgentCloses),
    [pane, environmentId, pendingAgentCloses],
  );
  // Backend-owned, so a tab whose view is not mounted still shows its turn.
  // The container-wide Claude PTY signal cannot identify the tab running the turn.
  const sessionActivity = useNativeSessionActivity(environmentId);

  const discardTabDraft = useCallback(
    (tabId: string): Promise<void> => {
      const tab = pane.tabs.find((candidate) => candidate.id === tabId);
      if (tab?.type === "file" && tab.fileData?.filePath) {
        const filePath = tab.fileData.filePath;
        const revisionState = getFileDraftRevisionState(tabId, draftScope);
        return discardFileDraft(environmentId, filePath, revisionState, draftScope)
          .then(() => {
            releaseFileDraftRevisionState(tabId, draftScope);
          })
          .catch((error) => {
            if (error instanceof DraftRevisionConflictError) {
              toast.error("File draft changed in another window", {
                id: `file-draft-close-conflict:${tabId}`,
                description:
                  "The tab stayed open. Discard the newer saved draft explicitly, then close it again.",
                action: {
                  label: "Discard saved draft",
                  onClick: () => {
                    void resolveFileDraftDiscardConflict(
                      environmentId,
                      filePath,
                      revisionState,
                      draftScope,
                    )
                      .then(() => {
                        releaseFileDraftRevisionState(tabId, draftScope);
                      })
                      .catch((retryError) => {
                        log.warn("draft.file-conflict-resolve-failed", {
                          environmentId,
                          tabId,
                          error: formatLogError(retryError),
                        });
                        toast.error("The saved draft changed again. Try discarding it once more.");
                      });
                  },
                },
              });
            }
            throw error;
          });
      }
      return Promise.resolve();
    },
    [draftScope, environmentId, pane.tabs],
  );

  // State for unsaved changes confirmation dialog
  const [pendingCloseTabIds, setPendingCloseTabIds] = useState<string[]>([]);
  const [pendingCloseTabNames, setPendingCloseTabNames] = useState<string[]>([]);

  // Create sortable IDs for all tabs in this pane
  // When a tab from another pane is being dragged over this pane,
  // include it in the sortable items so dnd-kit can show visual feedback
  const sortableIds = useMemo(() => {
    const ids: string[] = visibleTabs.map((tab) => createDraggableTabId(tab.id, pane.id));

    // If a tab from another pane is being dragged over this pane, add it to the list
    if (activeDragId && dragOverPaneId === pane.id) {
      const draggedTab = parseDraggableTabId(activeDragId);
      // Only add if it's from a different pane (cross-pane drag)
      if (draggedTab && draggedTab.paneId !== pane.id) {
        ids.push(activeDragId);
      }
    }

    return ids;
  }, [visibleTabs, pane.id, activeDragId, dragOverPaneId]);

  // All tabs can be closed
  const canClose = true;

  const closeParentMultiReviews = useCallback(
    async (tabIds: string[]): Promise<Set<string>> => {
      const parents = tabIds.flatMap((tabId) => {
        const tab = pane.tabs.find((candidate) => candidate.id === tabId);
        const data = tab?.multiReviewTabData;
        return tab?.type === "multi-review" && data && !data.reviewerId
          ? [{ tabId, workflowId: data.workflowId }]
          : [];
      });
      const failedTabIds = new Set<string>();
      for (const { tabId, workflowId } of parents) {
        const phase = multiReviews.getState().workflows.get(workflowId)?.phase;
        // Active, failed, and not-yet-hydrated reviews remain backend-owned when
        // hidden. The launcher can reattach them, preserving background work.
        if (!phase || !isMultiReviewTerminalPhase(phase)) continue;
        try {
          await nodeBackend.deleteMultiReviewWorkflow(workflowId);
          multiReviews.getState().removeWorkflow(workflowId);
        } catch (error) {
          failedTabIds.add(tabId);
          toast.error("Could not close Multi Review", {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return failedTabIds;
    },
    [multiReviews, pane.tabs, nodeBackend],
  );

  const isRefreshableAgentTab = useCallback(
    (type: PaneLeaf["tabs"][number]["type"]) =>
      type === "agent-native" ||
      type === "claude-tmux" ||
      type === "multi-review" ||
      type === "browser",
    [],
  );

  // The keyboard close whose tab hands its focus on once it is gone.
  const keyboardClosedTabRef = useRef<{ tabId: string; index: number } | null>(null);

  const closeRequestedTabs = useCallback(
    async (tabIds: string[], confirmed = false) => {
      const tabs = pane.tabs.filter((tab) => tabIds.includes(tab.id));
      if (tabs.length === 0) return;
      // A failure can arrive after a newer close was asked for, so it forgets
      // only the keyboard close it belongs to.
      const keyboardClose = keyboardClosedTabRef.current;
      const forgetKeyboardClose = (failedTabIds: ReadonlySet<string>) => {
        if (!keyboardClose || keyboardClosedTabRef.current !== keyboardClose) return;
        if (failedTabIds.has(keyboardClose.tabId)) keyboardClosedTabRef.current = null;
      };

      const confirmDirtyFiles = () => {
        const dirtyFiles = tabs.filter((tab) => tab.type === "file" && isDirty(tab.id));
        if (dirtyFiles.length === 0) return false;
        setPendingCloseTabIds(tabIds);
        setPendingCloseTabNames(
          dirtyFiles.map((tab) => tab.fileData?.filePath.split("/").pop() ?? "file"),
        );
        return true;
      };
      if (!confirmed && confirmDirtyFiles()) return;

      const agentCloses: Promise<boolean>[] = [];
      const awaitedIds: string[] = [];
      for (const tab of tabs) {
        const embedded = findEmbeddedTab(pane.tabs, tab.id);
        if (agentTabDraftKeys(tab, environmentId).length || embedded?.type === "agent-native") {
          const group = embedded ? [tab, embedded] : [tab];
          agentCloses.push(closeAgentTabGroup(group, environmentId, draftScope));
        } else {
          awaitedIds.push(tab.id);
        }
      }
      // A confirmed batch keeps its dirty files open if an agent refuses to close.
      if (confirmed && (await Promise.all(agentCloses)).includes(false)) return;
      if (awaitedIds.length === 0 || draftScope.disposed) return;

      try {
        await Promise.all(awaitedIds.map(discardTabDraft));
      } catch (error) {
        forgetKeyboardClose(new Set(awaitedIds));
        log.warn("draft.discard-failed", {
          environmentId,
          tabCount: awaitedIds.length,
          error: formatLogError(error),
        });
        return;
      }

      if (draftScope.disposed || (!confirmed && confirmDirtyFiles())) return;
      const failedTabIds = await closeParentMultiReviews(awaitedIds);
      if (draftScope.disposed) return;
      forgetKeyboardClose(failedTabIds);
      const closableTabIds = awaitedIds.filter((tabId) => !failedTabIds.has(tabId));
      for (let i = closableTabIds.length - 1; i >= 0; i--) {
        clearDirty(closableTabIds[i]!);
        removeTab(pane.id, closableTabIds[i]!, environmentId);
      }
    },
    [
      clearDirty,
      closeParentMultiReviews,
      discardTabDraft,
      draftScope,
      environmentId,
      isDirty,
      pane,
      removeTab,
    ],
  );

  // Only a single keyboard close hands focus on. Any other close of the same tab
  // takes over from one still in progress, whether that one succeeds or fails.
  const closeWithoutFocusHandoff = useCallback(
    (tabIds: string[]) => {
      const keyboardClose = keyboardClosedTabRef.current;
      if (keyboardClose && tabIds.includes(keyboardClose.tabId)) {
        keyboardClosedTabRef.current = null;
      }
      void closeRequestedTabs(tabIds);
    },
    [closeRequestedTabs],
  );

  const handleClose = useCallback(
    (tabId: string) => closeWithoutFocusHandoff([tabId]),
    [closeWithoutFocusHandoff],
  );

  // Closing a tab from the keyboard removes the element holding focus. Focus
  // goes to the tab now in its place rather than falling back to the page.
  const stripRef = useRef<HTMLDivElement>(null);
  const handleKeyboardClose = useCallback(
    (tabId: string) => {
      keyboardClosedTabRef.current = {
        tabId,
        index: visibleTabs.findIndex((tab) => tab.id === tabId),
      };
      void closeRequestedTabs([tabId]);
    },
    [closeRequestedTabs, visibleTabs],
  );
  const restoreKeyboardCloseFocus = useCallback(
    (dialogDismissed = false) => {
      const closed = keyboardClosedTabRef.current;
      if (!closed || visibleTabs.some((tab) => tab.id === closed.tabId)) return;
      // The dialog owns focus until its close autofocus lifecycle runs.
      if (pendingCloseTabIds.length > 0 && !dialogDismissed) return;
      const active = document.activeElement;
      if (active?.closest('[role="alertdialog"]') && !dialogDismissed) return;
      keyboardClosedTabRef.current = null;
      // A surface that took focus for itself, such as a terminal, keeps it.
      if (active && active !== document.body && !active.closest('[role="alertdialog"]')) return;
      const tabs = stripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]');
      tabs?.[Math.min(closed.index, tabs.length - 1)]?.focus();
    },
    [visibleTabs, pendingCloseTabIds.length],
  );
  useEffect(() => restoreKeyboardCloseFocus(), [restoreKeyboardCloseFocus]);

  // Moving scrollLeft reveals the selection without scrolling its ancestors.
  const visibleTabCount = visibleTabs.length;
  const reselection = usePaneLayoutStore((state) => {
    const request = state.tabReselection;
    return request?.environmentId === environmentId && request.paneId === pane.id ? request : null;
  });
  const revealSelectedTab = useEffectEvent(() => {
    const strip = stripRef.current;
    const selected = strip?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!strip || !selected || !activeTabId || visibleTabCount === 0 || !strip.offsetWidth) return;
    const stripBox = strip.getBoundingClientRect();
    const tabBox = selected.getBoundingClientRect();
    // Browser app zoom scales viewport rectangles. Scroll offsets use layout pixels.
    const scale = stripBox.width / strip.offsetWidth;
    if (scale <= 0) return;
    if (tabBox.left < stripBox.left) strip.scrollLeft -= (stripBox.left - tabBox.left) / scale;
    else if (tabBox.right > stripBox.right)
      strip.scrollLeft += (tabBox.right - stripBox.right) / scale;
  });
  useEffect(() => revealSelectedTab(), [activeTabId, visibleTabCount]);
  useEffect(() => {
    if (reselection) revealSelectedTab();
  }, [reselection]);

  const handleCloseAll = useCallback(() => {
    closeWithoutFocusHandoff(visibleTabs.map((tab) => tab.id));
  }, [closeWithoutFocusHandoff, visibleTabs]);

  const handleCloseOthers = useCallback(
    (tabId: string) => {
      closeWithoutFocusHandoff(visibleTabs.filter((tab) => tab.id !== tabId).map((tab) => tab.id));
    },
    [closeWithoutFocusHandoff, visibleTabs],
  );

  const handleCloseToRight = useCallback(
    (tabId: string) => {
      const index = visibleTabs.findIndex((tab) => tab.id === tabId);
      if (index < 0) return;
      closeWithoutFocusHandoff(visibleTabs.slice(index + 1).map((tab) => tab.id));
    },
    [closeWithoutFocusHandoff, visibleTabs],
  );

  const pendingCloseTabLabel = useMemo(() => {
    if (pendingCloseTabNames.length === 1) {
      return pendingCloseTabNames[0];
    }
    return `${pendingCloseTabNames.length} files`;
  }, [pendingCloseTabNames]);

  const handleConfirmClose = useCallback(async () => {
    if (pendingCloseTabIds.length === 0) {
      return;
    }
    setPendingCloseTabIds([]);
    setPendingCloseTabNames([]);
    await closeRequestedTabs(pendingCloseTabIds, true);
  }, [closeRequestedTabs, pendingCloseTabIds]);

  const handleCancelClose = useCallback(() => {
    keyboardClosedTabRef.current = null;
    setPendingCloseTabIds([]);
    setPendingCloseTabNames([]);
  }, []);

  // Always show tab bar when there's at least one tab (even for single-tab panes).
  // This provides a consistent drag-drop target for cross-pane tab moves and
  // makes it clear which pane is which. Only hide when truly empty.
  if (visibleTabs.length === 0 && placeholders.length === 0) {
    return null;
  }

  return (
    <>
      <div
        ref={stripRef}
        role="tablist"
        aria-label="Environment tabs"
        aria-orientation="horizontal"
        // During a keyboard drag the arrow keys move the tab, not focus.
        onKeyDown={activeDragId ? undefined : moveTabFocus}
        className={cn(
          // The rule below the row is the same declaration the action bar uses
          // above it, so the tab strip is bounded by one hairline on each side
          // rather than two that only look alike.
          TAB_STRIP_CLASS,
          isDropTarget && "bg-primary/10",
        )}
      >
        <SortableContext items={sortableIds} strategy={horizontalListSortingStrategy}>
          {visibleTabs.map((tab, index) => {
            const activity =
              tab.type === "agent-native"
                ? sessionActivity.get(createSessionKey(environmentId, tab.id))
                : undefined;
            const isActive = tab.id === activeTabId && !placeholderHasFocus;
            return (
              <DraggableTab
                key={tab.id}
                tab={tab}
                environmentId={environmentId}
                paneId={pane.id}
                index={index}
                isActive={isActive}
                isFocused={isActive && isPaneFocused}
                isWorking={activity === "working"}
                isWaiting={activity === "waiting"}
                onSelect={() => onTabSelect(tab.id)}
                onRefresh={
                  onTabRefresh && isRefreshableAgentTab(tab.type)
                    ? () => onTabRefresh(tab.id)
                    : undefined
                }
                onClose={() => handleClose(tab.id)}
                onKeyboardClose={() => handleKeyboardClose(tab.id)}
                onCloseAll={() => handleCloseAll()}
                onCloseOthers={() => handleCloseOthers(tab.id)}
                onCloseToRight={() => handleCloseToRight(tab.id)}
                canClose={canClose}
                canCloseAll={visibleTabs.length > 1}
                canCloseOthers={visibleTabs.length > 1}
                canCloseToRight={index < visibleTabs.length - 1}
              />
            );
          })}
        </SortableContext>
        {placeholders.map((launch) => (
          <TabLaunchPlaceholder
            key={launch.tabId}
            environmentId={environmentId}
            paneId={pane.id}
            launch={launch}
            isPaneFocused={isPaneFocused}
          />
        ))}
      </div>

      {/* Confirmation dialog for closing tabs with unsaved changes */}
      <AlertDialog
        open={pendingCloseTabIds.length > 0}
        onOpenChange={(open) => !open && handleCancelClose()}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            if (
              keyboardClosedTabRef.current &&
              !pane.tabs.some((tab) => tab.id === keyboardClosedTabRef.current?.tabId)
            ) {
              event.preventDefault();
              restoreKeyboardCloseFocus(true);
            }
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Unsaved changes</AlertDialogTitle>
            <AlertDialogDescription>
              You have unsaved changes in {pendingCloseTabLabel}. Are you sure you want to close
              these tabs without saving? Your changes will be lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={handleCancelClose}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                void handleConfirmClose();
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Close without saving
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
