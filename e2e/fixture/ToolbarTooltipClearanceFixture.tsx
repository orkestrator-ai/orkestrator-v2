import { Suspense, useState } from "react";
import { ActionBar } from "../../apps/web/src/components/layout/ActionBar";
import { PullRequestPaneTab } from "../../apps/web/src/components/pane-layout/PullRequestPaneTab";
import { TAB_STRIP_CLASS } from "../../apps/web/src/components/pane-layout/TabShell";
import { TerminalProvider } from "../../apps/web/src/contexts/TerminalContext";
import { useEnvironmentStore, useProjectStore, useUIStore } from "../../apps/web/src/stores";
import { useFilesPanelChromeStore } from "../../apps/web/src/stores/filesPanelChromeStore";
import { usePaneLayoutStore } from "../../apps/web/src/stores/paneLayoutStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";
import type { Environment } from "../../apps/web/src/types";
import { fixtureDetail } from "./pr-pane-detail";

const PROJECT_ID = "tooltip-clearance-project";
const ENVIRONMENT_ID = "tooltip-clearance-environment";
const PR_TAB_ID = "expanded-pull-request";
const PR_REF = { owner: "acme", repo: "widget", number: 42 };

/**
 * The real toolbar above a real expanded pull request, laid out as the app
 * lays them out: the sidebar, the action bar, the pane tab strip, and the
 * pull request page beneath, with the files panel on the right while it is
 * open. The sidebar is 380px wide, as in the app where the bug was seen; that
 * leaves the main area narrower than the pull request page's 1024px column at
 * 1440px, so Move to sidebar sits right under the toolbar's last button. Only the backend is fake: the pull request detail answers and every
 * other command stays pending.
 */
function installFixture() {
  delete window.orkestrator;
  window.orkestrator = {
    listen: () => () => {},
    invoke: async <T,>(command: string): Promise<T> => {
      if (command === "get_github_pull_request") return fixtureDetail as T;
      return new Promise<T>(() => {});
    },
  } as unknown as Window["orkestrator"];
  appCommandStore(useUIStore.def).setState({
    selectedProjectId: PROJECT_ID,
    selectedEnvironmentId: ENVIRONMENT_ID,
  });
  appCommandStore(useProjectStore.def).setState({
    projects: [
      {
        id: PROJECT_ID,
        name: "tooltip-clearance-project",
        gitUrl: "",
        localPath: "/fixture/tooltip-clearance-project",
        order: 0,
        addedAt: "2026-12-19T00:00:00.000Z",
      },
    ],
  });
  appCommandStore(useEnvironmentStore.def).setState({
    environments: [
      {
        id: ENVIRONMENT_ID,
        projectId: PROJECT_ID,
        name: "tooltip-clearance-environment",
        order: 0,
        environmentType: "local",
        status: "running",
        setupPhase: "ready",
        worktreePath: "/fixture/tooltip-clearance-project/worktree",
        // No PR of its own, so Create PR and Delete environment are both shown.
        prUrl: null,
        prState: null,
        networkAccessMode: "restricted",
        createdAt: "2026-12-19T00:00:00.000Z",
      } as Environment,
    ],
  });
  const layout = appCommandStore(usePaneLayoutStore.def);
  layout.getState().initialize(null, ENVIRONMENT_ID);
  const owner = layout.getState().environments.get(ENVIRONMENT_ID)!;
  layout.getState().addTab(
    owner.activePaneId,
    {
      id: PR_TAB_ID,
      type: "pull-request",
      displayTitle: "feat: add usage history tab",
      pullRequestData: { ref: PR_REF, view: "summary" },
    },
    ENVIRONMENT_ID,
  );
  useFilesPanelChromeStore.setState({ isOpen: true, panelWidth: 320 });
  return true;
}

export function ToolbarTooltipClearanceFixture() {
  useState(installFixture);
  const filesPanelOpen = useFilesPanelChromeStore((state) => state.isOpen);
  const expanded = usePaneLayoutStore((state) =>
    Boolean(state.findPaneWithTab(PR_TAB_ID, ENVIRONMENT_ID)),
  );
  return (
    <TerminalProvider>
      <div className="flex h-screen bg-background text-foreground">
        <aside className="w-[380px] shrink-0 border-r border-border/80" />
        <div className="flex min-w-0 flex-1 flex-col">
          <ActionBar />
          <div className="flex min-h-0 flex-1">
            <div className="flex min-w-0 flex-1 flex-col">
              <div className={TAB_STRIP_CLASS}>
                {expanded && <span className="px-2 text-xs">feat: add usage history tab</span>}
              </div>
              <div className="relative min-h-0 flex-1">
                {expanded && (
                  <Suspense fallback={null}>
                    <PullRequestPaneTab
                      tabId={PR_TAB_ID}
                      environmentId={ENVIRONMENT_ID}
                      data={{ ref: PR_REF, view: "summary" }}
                      isActive
                    />
                  </Suspense>
                )}
              </div>
            </div>
            {filesPanelOpen && (
              <aside
                aria-label="Files panel"
                className="w-[320px] shrink-0 border-l border-border/80"
              />
            )}
          </div>
        </div>
      </div>
    </TerminalProvider>
  );
}
