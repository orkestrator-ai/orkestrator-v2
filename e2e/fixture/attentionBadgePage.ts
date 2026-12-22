/**
 * The page of `attention-badge-electron.spec.ts`: the app's own alerts store
 * and attention reports over the shipped preload API, without the rest of the
 * renderer. The spec puts alerts in as `AlertObserver` does and acts on them as
 * the pane and the workspace do; everything sent to Electron is the app's.
 */
import { environmentKey, type BackendId } from "@orkestrator/protocol/federation";
import { getWindowScope } from "../../apps/web/src/lib/node-scope/app-window-scope";
import type { NodeScope } from "../../apps/web/src/lib/node-scope/node-scope";
import { portalStore } from "../../apps/web/src/lib/portal/portal-store";
import {
  claimAttentionNotification,
  commandNodeKeyId,
  startAttentionReports,
} from "../../apps/web/src/lib/window-attention-report";
import { useAlertsStore, type AlertSource } from "../../apps/web/src/stores/alertsStore";
import { environmentStore } from "../../apps/web/src/stores/environmentStore";
import { useRemoteWorkspaceStore } from "../../apps/web/src/stores/remoteWorkspaceStore";
import { uiStore } from "../../apps/web/src/stores/uiStore";
import { FakeNodeClient } from "../../apps/web/src/test/render-in-node-scope";
import type { Environment } from "../../apps/web/src/types";
import type {} from "../agent-testing/attention-badge-page";

const alerts = useAlertsStore.getState;
const windowScope = getWindowScope();
let leafScope: NodeScope | undefined;

function rowFor(environmentId: string) {
  const row = alerts().rows.find(
    ({ active, target }) =>
      active && target.kind !== "account" && target.environmentId === environmentId,
  );
  if (!row) throw new Error(`No alert for ${environmentId}`);
  return row;
}

window.badgePage = {
  start(self) {
    portalStore.store.setState({ selfId: self as BackendId });
    startAttentionReports(windowScope);
  },
  list(listed) {
    alerts().reconcile(
      () => true,
      listed.map(({ machine, environmentId, kind, occurrence }): AlertSource => ({
        nodeId: machine === commandNodeKeyId(windowScope) ? null : (machine as BackendId),
        title: kind,
        subtitle: environmentId,
        target: {
          kind,
          projectId: "project",
          environmentId,
          tabId: "agent",
          ...(kind === "question" ? { interactionId: occurrence } : {}),
          ...(kind === "error" ? { cause: "turn" as const, failureAt: occurrence } : {}),
          ...(kind === "finished" ? { finishedAt: occurrence } : {}),
        },
      })),
    );
  },
  open: (environmentId) => alerts().markRead(rowFor(environmentId).id),
  dismiss: (environmentId) => alerts().remove(rowFor(environmentId).id),
  needsYou: () => alerts().counts["needs-you"],
  focus(focused) {
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => focused });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    window.dispatchEvent(new Event(focused ? "focus" : "blur"));
  },
  showRemoteHome(machine, tab) {
    const nodeId = machine as BackendId;
    if (!leafScope) {
      leafScope = windowScope.open({
        role: "leaf",
        client: new FakeNodeClient({ nodeId }),
        tier: "live",
      });
      leafScope.store(environmentStore).setState({
        environments: [{ id: "home", projectId: "project", projectHome: true } as Environment],
      });
      const shown = { nodeId, projectId: "project", environmentId: "home" };
      windowScope.select(shown);
      useRemoteWorkspaceStore.setState({ openNodes: [nodeId], active: shown });
    }
    leafScope.store(uiStore).setState({ projectBoardTab: tab });
  },
  claim: (attentionId, machine, environmentId) =>
    claimAttentionNotification(
      attentionId,
      environmentKey({ backendId: machine as BackendId, environmentId }),
    ),
};
