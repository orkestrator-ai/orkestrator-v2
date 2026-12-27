import { presentedPaneTabs, usePendingAgentTabCloses } from "./close-agent-tab";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { useDroppable } from "@dnd-kit/core";
import { useShallow } from "zustand/react/shallow";
import { usePaneLayoutStore } from "@/stores/paneLayoutStore";
import { useMultiReviewStore } from "@/stores/multiReviewStore";
import { useTerminalPortalNodeId, useTerminalPortalStore } from "@/stores/terminalPortalStore";
import type { MultiReviewTabData, NativeAgentData, PaneLeaf, TabInfo } from "@/types/paneLayout";
import {
  createPaneTabElementId,
  createTabbarDroppableId,
  getNativeAgentData,
} from "@/types/paneLayout";
import { cn } from "@/lib/utils";
import { fileTabChangeDiffTarget } from "@/components/terminal/change-diff-target";
import { multiReviewReviewerScrollKey } from "@/lib/multi-review-keys";
import { clearPersistedVirtuosoState } from "@/hooks/virtuoso-persisted-state";
import { cancelTabLaunchFocus } from "@/lib/tab-launch";
import { useNodeScope } from "@/lib/node-scope/providers";
import { DraggableTabBar } from "./DraggableTabBar";
import {
  TabLaunchShimmer,
  useEnvironmentTabLaunches,
  type TabShimmerSurface,
} from "./TabLaunchShimmer";
import { prefersReducedDataUse, whenIdle } from "@/lib/idle-preload";
import { DropZoneOverlay } from "./DropZoneOverlay";
import { AgentMailBanner } from "@/components/agent-mail/AgentMailBanner";
import {
  AGENT_TAB_NOTICE_POSITION,
  FloatingNoticeLayer,
  TRANSCRIPT_COLUMN_REM,
} from "@/components/ui/floating-notice";
import {
  LazyLoadBoundary,
  LazyLoadInlineErrorFallback,
  type LazyLoadErrorDetails,
} from "@/components/LazyLoadBoundary";
import {
  LazyAgentNativeTab,
  loadAgentNativeTab,
} from "@/components/native-agent/LazyAgentNativeTab";
import { DesignCanvasPaneTab, type EmbeddedAgentView } from "./DesignCanvasPaneTab";
import { PullRequestPaneTab } from "./PullRequestPaneTab";

const LazyFileViewerTab = lazyWithPreload(
  async () => (await import("@/components/terminal/FileViewerTab")).FileViewerTab,
);
const LazyClaudeTmuxChatTab = lazyWithPreload(
  async () => (await import("@/components/claude/ClaudeTmuxChatTab")).ClaudeTmuxChatTab,
);
const LazyBuildChatTab = lazyWithPreload(
  async () => (await import("@/components/build-pipeline/BuildChatTab")).BuildChatTab,
);
const LazyPipelineKeyInformationTab = lazyWithPreload(
  async () =>
    (await import("@/components/build-pipeline/PipelineKeyInformationTab"))
      .PipelineKeyInformationTab,
);
const LazyMultiReviewTab = lazyWithPreload(
  async () => (await import("@/components/review/MultiReviewTab")).MultiReviewTab,
);
const LazyGraphDesignerTab = lazyWithPreload(
  async () => (await import("@/components/graph-designer/GraphDesignerTab")).GraphDesignerTab,
);
const LazyGraphRunTab = lazyWithPreload(
  async () => (await import("@/components/graph-run/GraphRunTab")).GraphRunTab,
);
const LazyAutoPipelineTab = lazyWithPreload(
  async () => (await import("@/components/review/AutoPipelineTab")).AutoPipelineTab,
);
const LazyBrowserTab = lazyWithPreload(
  async () => (await import("@/components/browser/BrowserTab")).BrowserTab,
);

/**
 * Fetch the agent tab's chunk while idle, so its first open waits for nothing.
 * Hosts without `requestIdleCallback` use the timer fallback, and a slow link
 * waits for that open. Returns a cancel.
 */
function preloadAgentNativeTab(): () => void {
  return whenIdle(() => {
    if (!prefersReducedDataUse()) void loadAgentNativeTab().catch(() => undefined);
  });
}

/**
 * Owns the Multi Review workflow subscription for exactly one tab.
 *
 * The revision is read here, not in `PaneLeafContainer`, because the store
 * replaces its whole workflow map on every update — including no-op refreshes.
 * Selecting that map in the pane would re-render every pane in every
 * environment on any workflow event, defeating `PaneLeafContainer`'s `memo`.
 * A primitive revision selector re-renders only the tab that depends on it.
 */
function MultiReviewTabBoundary({
  data,
  isVisible,
  ownsGlobalShortcuts,
  refreshRequestId,
  loadingFallback,
  renderError,
}: {
  data: MultiReviewTabData;
  isVisible: boolean;
  ownsGlobalShortcuts: boolean;
  refreshRequestId: number;
  loadingFallback: ReactNode;
  renderError: (details: LazyLoadErrorDetails) => ReactNode;
}) {
  const workflowRevision = useMultiReviewStore(
    (state) => state.workflows.get(data.workflowId)?.backendRevision,
  );
  // Persisted scroll snapshots live in a module-level map that outlives this
  // remount. A snapshot that contributed to the failure would replay the
  // identical crash on every retry — the boundary's own resetKeys retry as
  // well as the user's "Retry view" — so a failure forfeits the scroll
  // position to make the retry genuinely fresh.
  const handleViewFailure = useCallback(() => {
    if (data.reviewerId) {
      clearPersistedVirtuosoState(multiReviewReviewerScrollKey(data.workflowId, data.reviewerId));
    }
  }, [data.reviewerId, data.workflowId]);
  return (
    <LazyLoadBoundary
      loadingFallback={loadingFallback}
      renderError={renderError}
      resetKeys={[isVisible, refreshRequestId, workflowRevision]}
      onError={handleViewFailure}
    >
      <LazyMultiReviewTab
        key={refreshRequestId}
        data={data}
        isActive={isVisible}
        ownsGlobalShortcuts={ownsGlobalShortcuts}
      />
    </LazyLoadBoundary>
  );
}

interface PaneLeafContainerProps {
  pane: PaneLeaf;
  containerId: string | null;
  environmentId: string;
  isActive: boolean;
  showContents?: boolean;
  /**
   * The mobile pane switcher shows another pane over this one but keeps it
   * laid out. Its active tab stays laid out too, so a transcript keeps its
   * scroll offset, while `isActive` stays false: it takes no shortcuts and
   * does not count as on screen.
   */
  hiddenByLayout?: boolean;
  /** Currently dragged tab ID (for cross-pane visual feedback) */
  activeDragId?: string | null;
  /** Pane ID currently being dragged over */
  dragOverPaneId?: string | null;
}

export const PaneLeafContainer = memo(function PaneLeafContainer({
  pane,
  containerId: _containerId,
  environmentId,
  isActive: paneIsActive,
  showContents = true,
  hiddenByLayout = false,
  activeDragId,
  dragOverPaneId,
}: PaneLeafContainerProps) {
  // Use selectors to only subscribe to the specific values we need
  // This prevents re-renders when other parts of the store change
  const { setActivePane, setActiveTab } = usePaneLayoutStore(
    useShallow((state) => ({
      setActivePane: state.setActivePane,
      setActiveTab: state.setActiveTab,
    })),
  );

  // Only this environment's active pane id: the environments Map is replaced
  // on every layout write for any environment.
  const activePaneId = usePaneLayoutStore(
    (state) => state.environments.get(environmentId)?.activePaneId ?? "default",
  );
  const launches = useEnvironmentTabLaunches(environmentId);
  // A launched tab has focus before it exists, so the tab it replaces stands
  // down: a native preview view would otherwise stay on top of the outlines.
  const launchHasPaneFocus =
    activePaneId === pane.id && launches.some((entry) => entry.focused && !entry.arrived);
  const isActive = paneIsActive && !launchHasPaneFocus;
  const launchScope = useNodeScope();
  const pendingAgentCloses = usePendingAgentTabCloses(launchScope);
  const { activeTabId } = presentedPaneTabs(pane, environmentId, pendingAgentCloses);
  // Once the tab is here it shows, but the backend may still be starting it.
  const shimmeringLaunch =
    (activePaneId === pane.id
      ? launches.find((entry) => entry.focused && !entry.arrived)
      : undefined) ?? launches.find((entry) => entry.tabId === activeTabId && !entry.settled);
  const contentTabs = showContents ? pane.tabs : [];
  const selectedTabId = launchHasPaneFocus ? shimmeringLaunch?.tabId : activeTabId;
  useEffect(() => preloadAgentNativeTab(), []);
  const containerRef = useRef<HTMLDivElement>(null);
  const [tabRefreshRequestIds, setTabRefreshRequestIds] = useState(() => new Map<string, number>());

  // Set up droppable for tabbar
  const { setNodeRef, isOver } = useDroppable({
    id: createTabbarDroppableId(pane.id),
  });

  // Pane host for terminal rendering (tab targets are moved here)
  const portalHostRef = useRef<HTMLDivElement>(null);
  const terminalNodeId = useTerminalPortalNodeId();
  const { registerPaneHost, unregisterPaneHost } = useTerminalPortalStore(
    useShallow((state) => ({
      registerPaneHost: state.registerPaneHost,
      unregisterPaneHost: state.unregisterPaneHost,
    })),
  );

  // Register this pane's content area as a terminal host
  useLayoutEffect(() => {
    const host = portalHostRef.current;
    if (!host) return;

    registerPaneHost(terminalNodeId, environmentId, pane.id, host);

    return () => {
      unregisterPaneHost(terminalNodeId, environmentId, pane.id);
    };
  }, [terminalNodeId, environmentId, pane.id, registerPaneHost, unregisterPaneHost]);

  // Handle clicking on the pane to focus it
  const handlePaneClick = useCallback(() => {
    if (activePaneId !== pane.id) {
      cancelTabLaunchFocus(environmentId, launchScope);
      setActivePane(pane.id, environmentId);
    }
  }, [activePaneId, environmentId, launchScope, pane.id, setActivePane]);

  // Handle tab selection
  const handleTabSelect = useCallback(
    (tabId: string) => {
      cancelTabLaunchFocus(environmentId, launchScope);
      setActiveTab(pane.id, tabId, environmentId);
    },
    [environmentId, launchScope, pane.id, setActiveTab],
  );

  const handleTabRefresh = useCallback((tabId: string) => {
    setTabRefreshRequestIds((current) => {
      const next = new Map(current);
      next.set(tabId, (current.get(tabId) ?? 0) + 1);
      return next;
    });
  }, []);

  // Check if this pane is focused (active in the layout)
  const isPaneFocused = activePaneId === pane.id;
  // Each tab's placeholder takes the shape of the tab it stands for (plan
  // item 1001): only an agent tab shows the composer outline.
  const renderTabFallback = useCallback(
    (isVisible: boolean, surface: TabShimmerSurface = "agent") => (
      <div className={cn("absolute inset-0", isVisible ? "z-10 pointer-events-auto" : "hidden")}>
        <TabLaunchShimmer surface={surface} />
      </div>
    ),
    [],
  );
  // A tab that is not on screen must not blank the whole application when its
  // chunk fails, so the failure surface is scoped exactly like the loading one.
  const renderTabError = useCallback(
    (isVisible: boolean) => (details: LazyLoadErrorDetails) => (
      <LazyLoadInlineErrorFallback {...details} isVisible={isVisible} />
    ),
    [],
  );

  const renderNativeAgentTab = (
    tab: TabInfo,
    nativeAgentData: NativeAgentData,
    view: EmbeddedAgentView & { laidOut: boolean },
  ) => (
    <div
      key={`${environmentId}:${tab.id}`}
      className={cn(
        "absolute inset-0 flex flex-col",
        view.laidOut ? "z-10 pointer-events-auto" : "hidden",
      )}
    >
      {/*
        App reuses the foreground TerminalContainer when the user
        selects another environment. Pane and tab ids are only
        unique inside an environment, so the whole stateful subtree
        must be remounted to avoid carrying banner, error-boundary,
        or optimistic prompt state into the next environment.
      */}
      <FloatingNoticeLayer
        columnRem={TRANSCRIPT_COLUMN_REM}
        anchorClassName={AGENT_TAB_NOTICE_POSITION}
      >
        <AgentMailBanner environmentId={environmentId} tabId={tab.id} />
        <div className="relative min-h-0 flex-1">
          <LazyLoadBoundary
            loadingFallback={renderTabFallback(view.isActive)}
            renderError={renderTabError(view.isActive)}
          >
            <LazyAgentNativeTab
              loadingFallback={renderTabFallback(view.isActive)}
              tabId={tab.id}
              data={nativeAgentData}
              isActive={view.isActive}
              hiddenByLayout={view.hiddenByLayout}
              ownsGlobalShortcuts={view.ownsGlobalShortcuts}
              initialPrompt={tab.initialPrompt}
              initialPromptAttachments={tab.initialPromptAttachments}
              isReviewTab={tab.isReviewTab}
              reviewTestCoverage={tab.reviewTestCoverage}
              hideStructuredOutput={tab.hideStructuredOutput}
              initialAgentPlatform={tab.initialAgentPlatform}
              initialAgentModel={tab.initialAgentModel}
              initialReasoningEffort={tab.initialReasoningEffort}
              initialConversationMode={tab.initialConversationMode}
              initialFastMode={tab.initialFastMode}
              initialExecutionProfileId={tab.initialExecutionProfileId}
              agentHandoffId={tab.agentHandoffId}
              consumedAgentHandoffId={tab.consumedAgentHandoffId}
              refreshRequestId={tabRefreshRequestIds.get(tab.id) ?? 0}
            />
          </LazyLoadBoundary>
        </div>
      </FloatingNoticeLayer>
    </div>
  );

  return (
    <div
      ref={containerRef}
      data-pane-leaf=""
      className={cn(
        "relative flex h-full w-full flex-col overflow-hidden bg-background",
        isPaneFocused && "ring-1 ring-primary/20",
      )}
      onClick={handlePaneClick}
    >
      {/* Tab bar */}
      <div ref={setNodeRef}>
        <DraggableTabBar
          pane={pane}
          environmentId={environmentId}
          onTabSelect={handleTabSelect}
          onTabRefresh={handleTabRefresh}
          isDropTarget={isOver}
          activeDragId={activeDragId}
          dragOverPaneId={dragOverPaneId}
          isPaneFocused={isPaneFocused}
        />
      </div>

      {/* Tab content */}
      <div
        className="relative min-h-0 flex-1 overflow-hidden"
        {...(selectedTabId
          ? {
              role: "tabpanel",
              "aria-labelledby": createPaneTabElementId(environmentId, pane.id, selectedTabId),
            }
          : {})}
      >
        {/* Portal target for terminal rendering - terminals render here via TerminalPortalHost */}
        <div ref={portalHostRef} className="absolute inset-0 pointer-events-none" />
        {showContents && shimmeringLaunch && paneIsActive && (
          <TabLaunchShimmer surface={shimmeringLaunch.surface} />
        )}

        {/* File and OpenCode native tabs render directly (no portal needed) */}
        {contentTabs.map((tab) => {
          const isTabActive = tab.id === activeTabId;
          const isTabLaidOut = isTabActive && (isActive || hiddenByLayout);

          // File viewer tabs
          if (tab.type === "file" && tab.fileData) {
            return (
              <LazyLoadBoundary
                key={tab.id}
                loadingFallback={renderTabFallback(isTabActive && isActive, "file")}
                renderError={renderTabError(isTabActive && isActive)}
              >
                <LazyFileViewerTab
                  tabId={tab.id}
                  environmentId={environmentId}
                  filePath={tab.fileData.filePath}
                  lineNumber={tab.fileData.lineNumber}
                  columnNumber={tab.fileData.columnNumber}
                  navigationRequestId={tab.fileData.navigationRequestId}
                  containerId={tab.fileData.containerId}
                  worktreePath={tab.fileData.worktreePath}
                  isLocalEnvironment={tab.fileData.isLocalEnvironment}
                  isActive={isTabActive && isActive}
                  language={tab.fileData.language}
                  // A diff tab renders the backend's hunks for its target. Legacy
                  // `isDiff` tabs without one show this environment's current file.
                  changeDiff={fileTabChangeDiffTarget(tab.fileData, environmentId)}
                />
              </LazyLoadBoundary>
            );
          }

          // An agent embedded in a design tab is rendered by that tab's panel.
          if (tab.embeddedIn && pane.tabs.some((host) => host.id === tab.embeddedIn)) return null;

          if (tab.type === "design-canvas" && tab.designCanvasData) {
            return (
              <DesignCanvasPaneTab
                key={tab.id}
                tab={{ ...tab, designCanvasData: tab.designCanvasData }}
                paneTabs={pane.tabs}
                environmentId={environmentId}
                isTabActive={isTabActive}
                isActive={isActive}
                hiddenByLayout={hiddenByLayout}
                ownsGlobalShortcuts={isTabActive && isActive && isPaneFocused}
                loadingFallback={renderTabFallback(isTabActive && isActive, "page")}
                renderError={renderTabError(isTabActive && isActive)}
                renderAgent={(embedded, data, view) =>
                  renderNativeAgentTab(embedded, data, { ...view, laidOut: true })
                }
              />
            );
          }

          if (tab.type === "graph-designer") {
            return (
              <LazyLoadBoundary
                key={tab.id}
                loadingFallback={renderTabFallback(isTabActive && isActive, "graph")}
                renderError={renderTabError(isTabActive && isActive)}
              >
                <LazyGraphDesignerTab
                  tabId={tab.id}
                  environmentId={environmentId}
                  data={tab.graphDesignerData ?? {}}
                  isActive={isTabActive && isActive}
                />
              </LazyLoadBoundary>
            );
          }

          if (tab.type === "graph-run" && tab.graphRunData) {
            return (
              <LazyLoadBoundary
                key={tab.id}
                loadingFallback={renderTabFallback(isTabActive && isActive, "graph")}
                renderError={renderTabError(isTabActive && isActive)}
              >
                <LazyGraphRunTab
                  environmentId={environmentId}
                  data={tab.graphRunData}
                  isActive={isTabActive && isActive}
                />
              </LazyLoadBoundary>
            );
          }

          if (tab.type === "auto-pipeline" && tab.autoPipelineData) {
            return (
              <LazyLoadBoundary
                key={tab.id}
                loadingFallback={renderTabFallback(isTabActive && isActive, "page")}
                renderError={renderTabError(isTabActive && isActive)}
              >
                <LazyAutoPipelineTab
                  tabId={tab.id}
                  environmentId={environmentId}
                  data={tab.autoPipelineData}
                  isActive={isTabActive && isActive}
                />
              </LazyLoadBoundary>
            );
          }

          if (tab.type === "pull-request" && tab.pullRequestData) {
            return (
              <LazyLoadBoundary
                key={tab.id}
                loadingFallback={renderTabFallback(isTabActive && isActive, "page")}
                renderError={renderTabError(isTabActive && isActive)}
              >
                <PullRequestPaneTab
                  tabId={tab.id}
                  environmentId={environmentId}
                  data={tab.pullRequestData}
                  isActive={isTabActive && isActive}
                />
              </LazyLoadBoundary>
            );
          }

          // Backend-local browser preview tabs
          if (tab.type === "browser" && tab.browserData) {
            return (
              <LazyLoadBoundary
                key={tab.id}
                loadingFallback={renderTabFallback(isTabActive && isActive, "browser")}
                renderError={renderTabError(isTabActive && isActive)}
              >
                <LazyBrowserTab
                  tabId={tab.id}
                  environmentId={environmentId}
                  data={tab.browserData}
                  isActive={isTabActive && isActive}
                  refreshRequestId={tabRefreshRequestIds.get(tab.id) ?? 0}
                />
              </LazyLoadBoundary>
            );
          }

          const nativeAgentData = getNativeAgentData(tab);
          if (nativeAgentData) {
            return renderNativeAgentTab(tab, nativeAgentData, {
              isActive: isTabActive && isActive,
              hiddenByLayout: isTabActive && hiddenByLayout,
              ownsGlobalShortcuts: isTabActive && isActive && isPaneFocused,
              laidOut: isTabLaidOut,
            });
          }

          // Claude tmux chat tabs
          if (tab.type === "claude-tmux" && tab.claudeTmuxData) {
            return (
              <div
                key={tab.id}
                className={cn(
                  "absolute inset-0 flex flex-col",
                  isTabLaidOut ? "z-10 pointer-events-auto" : "hidden",
                )}
              >
                <FloatingNoticeLayer
                  columnRem={TRANSCRIPT_COLUMN_REM}
                  anchorClassName={AGENT_TAB_NOTICE_POSITION}
                >
                  <AgentMailBanner environmentId={environmentId} tabId={tab.id} />
                  <div className="relative min-h-0 flex-1">
                    <LazyLoadBoundary
                      loadingFallback={renderTabFallback(isTabActive && isActive)}
                      renderError={renderTabError(isTabActive && isActive)}
                    >
                      <LazyClaudeTmuxChatTab
                        tabId={tab.id}
                        data={tab.claudeTmuxData}
                        isActive={isTabActive && isActive}
                        ownsGlobalShortcuts={isTabActive && isActive && isPaneFocused}
                        isReviewTab={tab.isReviewTab}
                        initialAgentModel={tab.initialAgentModel}
                        initialReasoningEffort={tab.initialReasoningEffort}
                        initialFastMode={tab.initialFastMode}
                        refreshRequestId={tabRefreshRequestIds.get(tab.id) ?? 0}
                      />
                    </LazyLoadBoundary>
                  </div>
                </FloatingNoticeLayer>
              </div>
            );
          }

          // Build pipeline tabs
          if (tab.type === "claude-build" && tab.buildTabData) {
            return (
              <div
                key={tab.id}
                className={cn(
                  "absolute inset-0",
                  isTabLaidOut ? "z-10 pointer-events-auto" : "hidden",
                )}
              >
                <LazyLoadBoundary
                  loadingFallback={renderTabFallback(isTabActive && isActive)}
                  renderError={renderTabError(isTabActive && isActive)}
                >
                  <LazyBuildChatTab
                    data={tab.buildTabData}
                    isActive={isTabActive && isActive}
                    ownsGlobalShortcuts={isTabActive && isActive && isPaneFocused}
                  />
                </LazyLoadBoundary>
              </div>
            );
          }

          if (tab.type === "key-information" && tab.keyInformationTabData) {
            return (
              <div
                key={tab.id}
                className={cn(
                  "absolute inset-0",
                  isTabLaidOut ? "z-10 pointer-events-auto" : "hidden",
                )}
              >
                <LazyLoadBoundary
                  loadingFallback={renderTabFallback(isTabActive && isActive, "page")}
                  renderError={renderTabError(isTabActive && isActive)}
                >
                  <LazyPipelineKeyInformationTab data={tab.keyInformationTabData} />
                </LazyLoadBoundary>
              </div>
            );
          }

          if (tab.type === "multi-review" && tab.multiReviewTabData) {
            return (
              <div
                key={tab.id}
                className={cn(
                  "absolute inset-0",
                  isTabLaidOut ? "z-10 pointer-events-auto" : "hidden",
                )}
              >
                <MultiReviewTabBoundary
                  data={tab.multiReviewTabData}
                  isVisible={isTabActive && isActive}
                  ownsGlobalShortcuts={isTabActive && isActive && isPaneFocused}
                  refreshRequestId={tabRefreshRequestIds.get(tab.id) ?? 0}
                  loadingFallback={renderTabFallback(isTabActive && isActive, "page")}
                  renderError={renderTabError(isTabActive && isActive)}
                />
              </div>
            );
          }

          // Terminal tabs are rendered via portals from TerminalPortalHost
          return null;
        })}

        {/* Drop zone overlay for edge splits */}
        <DropZoneOverlay paneId={pane.id} />
      </div>
    </div>
  );
});
