import { useEffect, useState } from "react";
import { createDefaultAppConfig } from "@orkestrator/protocol/app-config-defaults";
import type { BackendId } from "@orkestrator/protocol/federation";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { InTreeWorkspace } from "../../apps/web/src/components/federation/InTreeWorkspace";
import { TooltipProvider } from "../../apps/web/src/components/ui/tooltip";
import {
  closeInTreeScopes,
  configureInTreeScopes,
} from "../../apps/web/src/lib/federation/in-tree-scopes";
import { useWindowScope } from "../../apps/web/src/lib/node-scope/providers";
import {
  NODE_SNAPSHOT_VERSION,
  createNodeSnapshotStore,
  memorySnapshotBackend,
  type NodeSnapshot,
} from "../../apps/web/src/lib/node-scope/snapshot-store";
import { noteAuthoritativeRead } from "../../apps/web/src/lib/node-scope/snapshot-sync";
import { capturePaneShape, configureNodeSnapshots } from "../../apps/web/src/lib/node-snapshots";
import { environmentStore } from "../../apps/web/src/stores/environmentStore";
import { useFilesPanelChromeStore } from "../../apps/web/src/stores/filesPanelChromeStore";
import { paneLayoutStore } from "../../apps/web/src/stores/paneLayoutStore";
import { uiStore } from "../../apps/web/src/stores/uiStore";
import { FakeNodeClient } from "../../apps/web/src/test/render-in-node-scope";
import type { Environment, Project } from "../../apps/web/src/types";
import type { PaneSplit } from "../../apps/web/src/types/paneLayout";

const nodeId = "bk_startup_shape" as BackendId;
const project = {
  id: "fixture-project",
  name: "Startup layout fixture",
  gitUrl: "https://example.invalid/fixture.git",
  localPath: null,
  addedAt: "2026-11-01T00:00:00.000Z",
  order: 0,
} satisfies Project;
const environment = {
  id: "fixture-environment",
  projectId: project.id,
  name: "Layout handoff",
  branch: "main",
  containerId: null,
  status: "running",
  prUrl: null,
  prState: null,
  hasMergeConflicts: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  networkAccessMode: "full",
  order: 0,
  environmentType: "local",
  projectHome: false,
} satisfies NodeSnapshot["environments"][number];
const root: PaneSplit = {
  kind: "split",
  id: "split",
  direction: "horizontal",
  sizes: [62, 38],
  depth: 1,
  children: [
    {
      kind: "leaf",
      id: "left",
      tabs: [{ id: "shell-1", type: "plain", displayTitle: "Shell" }],
      activeTabId: "shell-1",
    },
    {
      kind: "leaf",
      id: "right",
      tabs: [{ id: "shell-2", type: "plain", displayTitle: "Second shell" }],
      activeTabId: "shell-2",
    },
  ],
};
const liveEnvironment = {
  ...environment,
  worktreePath: "/fixture/startup",
  setupPhase: "ready",
  setupScriptsComplete: true,
} as Environment;
const layout = {
  environmentId: environment.id,
  root,
  containerId: null,
  activePaneId: "right",
  version: PANE_LAYOUT_VERSION,
  revision: 1,
};

/** Drives the real in-tree workspace gate with a held authoritative environment read. */
export function StartupShapeFixture() {
  const windowScope = useWindowScope();
  const [read] = useState(() => Promise.withResolvers<Environment[]>());
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let active = true;
    const chrome = useFilesPanelChromeStore.getState();
    useFilesPanelChromeStore.setState({
      isOpen: new URLSearchParams(location.search).has("files"),
    });
    const snapshots = createNodeSnapshotStore(memorySnapshotBackend());
    const restoreSnapshots = configureNodeSnapshots(snapshots);
    const restoreScopes = configureInTreeScopes({
      host: {
        kind: "browser",
        async openLeafScope(owner) {
          return owner.open({
            role: "leaf",
            client: new FakeNodeClient({
              nodeId,
              invoke: {
                get_projects: [project],
                get_environments: () => read.promise,
                get_environment_snapshots: () => read.promise,
                get_config: createDefaultAppConfig(),
                get_pane_layout: layout,
                get_local_file_tree: [],
                check_docker_available: false,
              },
            }),
          });
        },
      },
      startServices(scope) {
        void read.promise.then((environments) => {
          if (scope.disposed) return;
          scope.store(environmentStore).getState().setEnvironments(environments);
          scope.store(uiStore).setState({
            selectedProjectId: project.id,
            selectedEnvironmentId: environment.id,
          });
          scope.store(paneLayoutStore).setState({
            environments: new Map([[environment.id, layout]]),
          });
          noteAuthoritativeRead(scope, "project");
          noteAuthoritativeRead(scope, "config");
          noteAuthoritativeRead(scope, "environment");
        });
        return () => undefined;
      },
    });
    void snapshots
      .write({
        version: NODE_SNAPSHOT_VERSION,
        nodeId,
        savedAt: Date.now(),
        config: null,
        projects: [project],
        environments: [environment],
        paneLayouts: [
          {
            environmentId: environment.id,
            activePaneId: "right",
            activeTabId: "shell-2",
            tabIds: ["shell-1", "shell-2"],
            shape: capturePaneShape(root)!,
          },
        ],
        selection: { projectId: project.id, environmentId: environment.id },
      })
      .then(() => {
        if (active) setReady(true);
      });
    return () => {
      active = false;
      closeInTreeScopes(windowScope);
      restoreScopes();
      restoreSnapshots();
      useFilesPanelChromeStore.setState({ isOpen: chrome.isOpen });
    };
  }, [read, windowScope]);

  return (
    <TooltipProvider>
      <button type="button" onClick={() => read.resolve([liveEnvironment])}>
        Finish environment read
      </button>
      <div className="relative h-[calc(100vh-24px)]">
        {ready && <InTreeWorkspace nodeId={nodeId} shown />}
      </div>
    </TooltipProvider>
  );
}
