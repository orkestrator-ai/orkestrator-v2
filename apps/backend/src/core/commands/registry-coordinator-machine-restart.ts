/**
 * Backend command behind a coordinator's `restart_nodes`: who may ask, what a
 * restart would interrupt, and whether the user has to confirm it first
 * (docs/architecture/coordinator.md, "Restarting Orkestrator on a machine").
 *
 * Only a turn the user started may ask. Mail, a status question, a timer and
 * another machine cannot, because their text is untrusted. The restart itself
 * is the host's own (`request_host_restart`), and runs as a
 * `restart-machines` request (`nodes/machine-restarts.ts`).
 */
import { createHash } from "node:crypto";
import { restartCoordinatorMachinesCommand } from "@orkestrator/protocol/contract/domains/coordinator";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import { normalizeAgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import {
  isHostIdle,
  isHostMaintenanceSnapshot,
  type HostRestartImpact,
} from "@orkestrator/protocol/host-maintenance";
import { isActiveHostRestart } from "@orkestrator/protocol/host-restart";
import {
  describeMachineRestarts,
  machineRestartRefusal,
  type MachineRestartProgress,
  type NodeActionRequest,
  type NodeCoordination,
} from "../nodes/index.js";
import type { CommandContext } from "./context.js";
import { userTurnActive } from "./registry-home-delegation.js";
import type { CommandRegistrar } from "./registry-types.js";

const MAX_MACHINES = 32;
/** How long a machine may take to say what a restart would interrupt. */
const READ_MS = 15_000;

export const RESTART_USER_TURN_REFUSAL =
  "Nothing was restarted. Only the user can ask for a restart, in their own message to you; this turn did not come from one. Tell them why a restart would help and let them decide.";

interface Caller {
  environmentId: string;
  tabId: string;
  projectId: string;
  userTurn: boolean;
}

async function callerOf(scope: unknown, context: CommandContext): Promise<Caller> {
  const { projectId, coordinatorId, conversationId, turnOrigin } = (scope ?? {}) as Record<
    string,
    unknown
  >;
  const workspace =
    typeof coordinatorId === "string"
      ? await context.storage.coordinators.getCoordinatorWorkspaceById(coordinatorId)
      : null;
  const conversation = workspace?.conversations.find((entry) => entry.id === conversationId);
  if (!workspace || workspace.projectId !== projectId || !conversation) {
    throw new Error("Coordinator scope is required");
  }
  return {
    environmentId: coordinatorRuntimeId(workspace.id, conversation.id),
    tabId: conversation.tabId,
    projectId: workspace.projectId,
    // Only a scheduled fire carries an origin: a timer's turn is never the user's.
    userTurn:
      (turnOrigin === undefined || turnOrigin === null) &&
      !conversation.statusTurn &&
      userTurnActive(context, workspace, conversation),
  };
}

interface Input {
  requestId: string;
  nodeIds: string[];
  now: boolean;
}

function inputOf(value: unknown): Input {
  const { requestId, nodeIds, now } = (value ?? {}) as Record<string, unknown>;
  if (typeof requestId !== "string" || !requestId.trim()) throw new Error("requestId is required.");
  if (
    !Array.isArray(nodeIds) ||
    nodeIds.length === 0 ||
    nodeIds.length > MAX_MACHINES ||
    !nodeIds.every((id) => typeof id === "string" && id)
  ) {
    throw new Error(`Name 1 to ${MAX_MACHINES} machines by nodeId, from list_nodes.`);
  }
  return { requestId: requestId.trim(), nodeIds: [...new Set(nodeIds)], now: now === true };
}

interface Machine {
  nodeId: string;
  name: string;
  self: boolean;
}

/** The named machines, this one last: it controls the others. */
async function machinesOf(context: CommandContext, nodeIds: string[]): Promise<Machine[]> {
  if (!context.nodes) throw new Error("This backend does not know its own machine.");
  const selfId = await context.nodes.selfIdentity();
  const others = nodeIds.filter((id) => id !== selfId);
  if (others.length > 0 && context.nodes.isLeaf()) {
    throw new Error(
      "Nothing was restarted. Another machine controls this one, so only this machine can be restarted from here.",
    );
  }
  const known = others.length > 0 ? (await context.nodes.listNodes()).nodes : [];
  const machines = others.map((nodeId): Machine => {
    const node = known.find((entry) => entry.nodeId === nodeId);
    if (!node)
      throw new Error(`Nothing was restarted. No machine has ID ${nodeId}; see list_nodes.`);
    return { nodeId, name: node.displayName, self: false };
  });
  if (nodeIds.includes(selfId)) {
    machines.push({
      nodeId: selfId,
      name: (await context.nodes.selfProfile()).displayName,
      self: true,
    });
  }
  return machines;
}

function within<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("It did not answer in time.")), READ_MS);
  });
  return Promise.race([read, limit]).finally(() => clearTimeout(timer));
}

type Reading =
  | { machine: Machine; refusal: string }
  | {
      machine: Machine;
      impact: HostRestartImpact | null;
      busy: boolean;
      /** A restart that waits there for the work the user may choose to interrupt. */
      waitingJobId: string | null;
      byHand: string | null;
      startedAt: string;
    };

async function read(
  coordination: NodeCoordination,
  machine: Machine,
  now: boolean,
): Promise<Reading> {
  const invoke = (command: string) =>
    within(coordination.machineInvoke(machine.nodeId, command, {}));
  let snapshot: unknown;
  try {
    snapshot = await invoke("get_host_maintenance");
  } catch {
    return { machine, refusal: "It is not connected or did not answer." };
  }
  if (!isHostMaintenanceSnapshot(snapshot)) {
    return { machine, refusal: "Its answer could not be read." };
  }
  const refusal = machineRestartRefusal(snapshot, now);
  if (refusal) return { machine, refusal };
  const measured = (await invoke("get_host_restart_impact").catch(
    () => null,
  )) as HostRestartImpact | null;
  // The turn that asks is not work the restart would interrupt: it waits for it to end.
  const impact =
    measured && machine.self
      ? { ...measured, workingAgents: Math.max(0, measured.workingAgents - 1) }
      : measured;
  const busy = impact === null || !isHostIdle(impact);
  // Only interrupting work replaces a restart that waits for it.
  const waits = machineRestartRefusal(snapshot, now && busy);
  if (waits) return { machine, refusal: waits };
  const waiting = snapshot.restart!.job;
  return {
    machine,
    impact,
    busy,
    waitingJobId: waiting && isActiveHostRestart(waiting) ? waiting.id : null,
    byHand: snapshot.restart?.byHand ?? null,
    startedAt: snapshot.restart!.startedAt,
  };
}

async function messagingOn(context: CommandContext): Promise<boolean> {
  const { global } = await context.storage.loadConfig();
  return normalizeAgentMessagingSettings(global.agentMessaging).enabled;
}

const STATE_NOTES: Partial<Record<NodeActionRequest["state"], string>> = {
  pending:
    "Nothing is restarted yet: the user is asked to confirm, in a dialog that names the work a restart would interrupt.",
  approved:
    "Under way. A machine restarts about 5 seconds after its running work has ended, one machine at a time.",
};

async function answer(
  context: CommandContext,
  request: NodeActionRequest,
  key: string,
  extra: Record<string, unknown> = {},
) {
  const readBack = `Repeat this call with requestId "${key}" to read the outcome; that never restarts anything again.`;
  const open = request.state === "pending" || request.state === "approved";
  const mail = open && (await messagingOn(context));
  const refused = request.machineRestarts?.refused;
  return {
    requestId: key,
    state: request.state,
    machines: describeMachineRestarts(request),
    note: open
      ? `${STATE_NOTES[request.state]} ${
          mail
            ? "End your turn: one message reports each machine's outcome, also when this machine restarts."
            : `Agent messaging is off, so no message will come. ${readBack}`
        }`
      : (request.result?.message ?? `This request is ${request.state}.`),
    ...(refused?.length ? { notRestarted: refused } : {}),
    ...extra,
  };
}

async function restartMachines(context: CommandContext, scope: unknown, value: unknown) {
  const coordination = context.nodeCoordination;
  if (!coordination) throw new Error("Restarting machines is not available in this backend.");
  const caller = await callerOf(scope, context);
  const input = inputOf(value);
  const requestId = `restart-machines:${createHash("sha256")
    .update(JSON.stringify([caller.environmentId, caller.tabId, input.requestId]))
    .digest("hex")}`;
  const repeated = await coordination.actions.get(requestId);
  if (repeated) return answer(context, repeated, input.requestId);
  if (!caller.userTurn) throw new Error(RESTART_USER_TURN_REFUSAL);

  const machines = await machinesOf(context, input.nodeIds);
  const readings = await Promise.all(
    machines.map((machine) => read(coordination, machine, input.now)),
  );
  const refused = readings.flatMap((reading) =>
    "refusal" in reading ? [{ name: reading.machine.name, reason: reading.refusal }] : [],
  );
  const ready = readings.flatMap((reading) => ("refusal" in reading ? [] : [reading]));
  if (ready.length === 0) {
    return {
      requestId: input.requestId,
      state: "refused",
      machines: [],
      note: "Nothing was restarted, and no request was made. Tell the user why.",
      notRestarted: refused,
    };
  }
  // Interrupting work is the user's decision, made for each machine where work
  // runs now. Elsewhere, work that begins since is waited for.
  const now = input.now && ready.some((reading) => reading.busy);
  const recorded = {
    requestId,
    targets: ready.map(({ machine }) => ({ nodeId: machine.nodeId, nodeName: machine.name })),
    requestedBy: {
      coordinatorEnvironmentId: caller.environmentId,
      coordinatorTabId: caller.tabId,
      projectId: caller.projectId,
    },
    machineRestarts: {
      machines: ready.map(
        ({ machine, impact, busy, waitingJobId, startedAt }): MachineRestartProgress => ({
          nodeId: machine.nodeId,
          state: "waiting",
          impact,
          ...(input.now && busy ? { now: true } : {}),
          ...(waitingJobId ? { replaces: { jobId: waitingJobId, fromStartedAt: startedAt } } : {}),
        }),
      ),
      ...(refused.length > 0 ? { refused } : {}),
    },
  };
  const request = now
    ? await coordination.actions.create({ kind: "restart-machines", ...recorded })
    : await coordination.actions.startApproved(recorded);
  const own = ready.find(({ machine }) => machine.self);
  return answer(context, request, input.requestId, {
    runningSince: Object.fromEntries(ready.map((entry) => [entry.machine.name, entry.startedAt])),
    waitingForWork: now
      ? []
      : ready.filter((entry) => entry.busy).map((entry) => entry.machine.name),
    ...(own
      ? {
          thisMachine: `This machine restarts last, after this turn has ended, and this conversation then goes on.${own.byHand ? ` If it does not come back, only the user can help; tell them now how: ${own.byHand}` : ""}`,
        }
      : {}),
  });
}

/**
 * Whether the turn that asked for this request still runs. The user was not
 * told that a restart would interrupt it, so this machine waits for its end.
 * A turn the same conversation began later does not count.
 */
export async function requestingTurnRuns(
  context: CommandContext,
  request: Pick<NodeActionRequest, "requestedBy" | "createdAt">,
): Promise<boolean> {
  const { projectId, coordinatorEnvironmentId } = request.requestedBy;
  const workspace = await context.storage.coordinators.getCoordinatorWorkspace(projectId);
  const conversation = workspace?.conversations.find(
    ({ id }) => coordinatorRuntimeId(workspace.id, id) === coordinatorEnvironmentId,
  );
  if (!workspace || !conversation || !userTurnActive(context, workspace, conversation)) {
    return false;
  }
  const startedAt = Date.parse(conversation.lastTurnStartedAt ?? "");
  return !(startedAt > Date.parse(request.createdAt));
}

export function registerCoordinatorMachineRestart(register: CommandRegistrar): void {
  register(restartCoordinatorMachinesCommand, (args, context) =>
    restartMachines(context, args.scope, args.input),
  );
}
