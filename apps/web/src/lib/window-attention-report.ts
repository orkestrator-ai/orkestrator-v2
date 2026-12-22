/**
 * What this window tells the desktop app about attention, so every window
 * together gives one badge on the app icon and one notification per event
 * (`apps/desktop/electron/attention-badge.ts`). A browser client has neither
 * call: nothing is reported and each client notifies for itself.
 */
import { environmentKey, type BackendId } from "@orkestrator/protocol/federation";
import { environmentsNeedingUser } from "@/lib/attention-list";
import { shownEnvironmentOn } from "@/lib/federation/window-attention";
import { windowAttention } from "@/lib/native/window";
import type { WindowScope } from "@/lib/node-scope/window-scope";
import { portalStore } from "@/lib/portal/portal-store";
import { isWindowForeground, subscribeWindowForeground } from "@/lib/window-foreground";
import { useAlertsStore } from "@/stores/alertsStore";
import { environmentStore } from "@/stores/environmentStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { uiStore } from "@/stores/uiStore";

/** The window's own node by its real id, which every other window knows it by. */
export function commandNodeKeyId(windowScope: WindowScope): BackendId {
  return portalStore.getState().selfId ?? windowScope.commandScope().nodeId;
}

/** The environment on screen while the window has the user's focus, whichever node it is on. */
function viewedEnvironment(windowScope: WindowScope): string | null {
  if (!isWindowForeground()) return null;
  const remote = useRemoteWorkspaceStore.getState().active?.nodeId;
  if (remote) {
    const environmentId = shownEnvironmentOn(windowScope, remote);
    return environmentId && environmentKey({ backendId: remote as BackendId, environmentId });
  }
  const scope = windowScope.commandScope();
  const { selectedEnvironmentId, projectBoardTab } = scope.store(uiStore).getState();
  if (!selectedEnvironmentId) return null;
  // As `useVisibleEnvironmentId`: a project home is on screen only on its Home tab.
  const home = scope
    .store(environmentStore)
    .getState()
    .environments.some(({ id, projectHome }) => id === selectedEnvironmentId && projectHome);
  if (home && projectBoardTab !== "home") return null;
  return environmentKey({
    backendId: commandNodeKeyId(windowScope),
    environmentId: selectedEnvironmentId,
  });
}

/** Keeps the desktop app told while the window is open. Returns its stop. */
export function startAttentionReports(windowScope: WindowScope): () => void {
  const { report } = windowAttention();
  if (!report) return () => undefined;
  let sent = "";
  const update = () => {
    const next = {
      environments: environmentsNeedingUser(
        useAlertsStore.getState().rows,
        commandNodeKeyId(windowScope),
      ),
      viewing: viewedEnvironment(windowScope),
    };
    const serialized = JSON.stringify(next);
    if (serialized === sent) return;
    sent = serialized;
    void report(next).catch(() => undefined);
  };
  const command = windowScope.commandScope();
  const stops = [
    useAlertsStore.subscribe(update),
    portalStore.store.subscribe(update),
    useRemoteWorkspaceStore.subscribe(update),
    windowScope.selection.subscribe(update),
    command.store(uiStore).subscribe(update),
    subscribeWindowForeground(update),
  ];
  update();
  return () => {
    for (const stop of stops) stop();
  };
}

/**
 * Whether this window shows the notification for an event: the first of the
 * desktop app's windows to ask does, unless a focused one shows `environment`
 * already. A window that cannot ask shows it, because a missed failure is
 * worse than a repeated notification.
 */
export async function claimAttentionNotification(
  attentionId: string,
  environment: string | null,
): Promise<boolean> {
  try {
    return (await windowAttention().claimNotification?.(attentionId, environment)) ?? true;
  } catch {
    return true;
  }
}
