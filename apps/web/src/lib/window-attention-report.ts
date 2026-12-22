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
import type { NodeScope } from "@/lib/node-scope/node-scope";
import type { WindowScope } from "@/lib/node-scope/window-scope";
import { portalStore } from "@/lib/portal/portal-store";
import { isWindowForeground, subscribeWindowForeground } from "@/lib/window-foreground";
import { alertDecisions, useAlertsStore, type MachineOf } from "@/stores/alertsStore";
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

/** What the desktop app accepts in one report and one share (`attention-badge.ts`). */
export const MAX_REPORTED_ENVIRONMENTS = 250_000;
export const MAX_SHARED_DECISIONS = 5_000;

/** Sends each new value once, and again after a send that failed. */
function sender<T>(send: (value: T) => Promise<void>): (value: T) => void {
  let sent = "";
  return (value) => {
    const serialized = JSON.stringify(value);
    if (serialized === sent) return;
    sent = serialized;
    void send(value).catch(() => {
      if (sent === serialized) sent = "";
    });
  };
}

/** Calls `update` when the shown leaf's own stores change, whichever leaf that is. */
function watchShownLeaf(windowScope: WindowScope, update: () => void): () => void {
  let watched: NodeScope | undefined;
  let unwatch: (() => void)[] = [];
  const release = () => {
    for (const stop of unwatch) stop();
    unwatch = [];
  };
  const bind = () => {
    const nodeId = useRemoteWorkspaceStore.getState().active?.nodeId;
    const held = nodeId ? windowScope.get(nodeId as BackendId) : undefined;
    const scope = held && !held.disposed ? held : undefined;
    if (scope !== watched) {
      release();
      watched = scope;
      if (scope)
        unwatch = [
          scope.store(uiStore).subscribe(update),
          scope.store(environmentStore).subscribe(update),
        ];
    }
    update();
  };
  const stops = [useRemoteWorkspaceStore.subscribe(bind), windowScope.nodeScopes.subscribe(bind)];
  bind();
  return () => {
    for (const stop of stops) stop();
    release();
  };
}

/** Keeps the desktop app told while the window is open. Returns its stop. */
export function startAttentionReports(windowScope: WindowScope): () => void {
  const { report } = windowAttention();
  if (!report) return () => undefined;
  const send = sender(report);
  const update = () =>
    send({
      environments: environmentsNeedingUser(
        useAlertsStore.getState().rows,
        commandNodeKeyId(windowScope),
      ).slice(0, MAX_REPORTED_ENVIRONMENTS),
      viewing: viewedEnvironment(windowScope),
    });
  const command = windowScope.commandScope();
  const stops = [
    startDecisionSharing(windowScope),
    useAlertsStore.subscribe(update),
    portalStore.store.subscribe(update),
    windowScope.selection.subscribe(update),
    command.store(uiStore).subscribe(update),
    // Whether the selection is a project home is known only from its record.
    command.store(environmentStore).subscribe(update),
    watchShownLeaf(windowScope, update),
    subscribeWindowForeground(update),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

/**
 * Keeps what the user settled (an alert read or dismissed) the same in every
 * window of the desktop app. The others' decisions are kept and laid over the
 * rows again as they change, so an alert this window hears of later is settled
 * too.
 */
function startDecisionSharing(windowScope: WindowScope): () => void {
  const { shareDecisions, onDecisions } = windowAttention();
  if (!shareDecisions || !onDecisions) return () => undefined;
  const machineOf: MachineOf = (nodeId) => nodeId ?? commandNodeKeyId(windowScope);
  const send = sender(shareDecisions);
  let others: ReadonlyMap<string, boolean> = new Map();
  const update = () => {
    useAlertsStore.getState().applyDecisions(others, machineOf);
    const { rows, reads } = useAlertsStore.getState();
    const lastKnown = new Set(reads.unavailable.map(({ nodeId }) => nodeId));
    send(alertDecisions(rows, machineOf, lastKnown).slice(0, MAX_SHARED_DECISIONS));
  };
  const stops = [
    onDecisions((decisions) => {
      others = new Map(decisions.map(({ key, removed }) => [key, removed]));
      update();
    }),
    useAlertsStore.subscribe(update),
    portalStore.store.subscribe(update),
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
  environment: string,
): Promise<boolean> {
  try {
    return (await windowAttention().claimNotification?.(attentionId, environment)) ?? true;
  } catch {
    return true;
  }
}
