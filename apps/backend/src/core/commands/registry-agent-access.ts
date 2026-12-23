import { AgentMailError, normalizeAgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import { BACKEND_CAPABILITIES } from "@orkestrator/protocol/backend-profile";
import type { ArgsOf, ResultOf } from "@orkestrator/protocol/contract/command";
import {
  getHomeAgentAccessCommand,
  nodeMailClient,
  readAgentAccessCommand,
} from "@orkestrator/protocol/contract/domains/node-mail";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorMainConversation,
  coordinatorRuntimeId,
  readCoordinatorMachineFilter,
} from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { WorkTimeoutError, runWithTimeout } from "../abortable-timing.js";
import { homeFleet } from "../coordinator/index.js";
import { NodeUnavailableError, routedDomainApi } from "../nodes/index.js";
import type { StorageService } from "../storage/index.js";
import type { CommandContext } from "./context.js";
import { userTurnActive } from "./registry-home-delegation.js";
import { mainMailbox } from "./registry-home-updates.js";
import type { CommandRegistrar } from "./registry-types.js";

/**
 * What is true right now for `get_agent_access`: each machine's messaging and
 * plan support, and each project's main coordinator. It contacts and starts
 * nobody. What it cannot read is `unknown` with the reason, never a guess
 * (docs/architecture/agent-messaging.md, "Who can message whom").
 */

export const AGENT_ACCESS_PAGE = 50;
const NODE_TIMEOUT_MS = 8_000;

type Access = ResultOf<typeof readAgentAccessCommand>;
type ProjectAccess = Access["projects"][number];

/** Whether the user muted this inbox. One nobody has written to yet does not exist. */
async function inboxMuted(
  storage: Pick<StorageService, "getAgentMailMailbox">,
  environmentId: string,
  tabId: string,
): Promise<boolean> {
  try {
    const { descriptor } = await storage.getAgentMailMailbox(environmentId, tabId, { limit: 1 });
    return descriptor.mutedInbound;
  } catch (error) {
    if (error instanceof AgentMailError && error.code === "recipient-not-found") return false;
    throw error;
  }
}

async function readAgentAccess(
  { projectIds }: ArgsOf<typeof readAgentAccessCommand>,
  context: CommandContext,
): Promise<Access> {
  const { storage, coordinators } = context;
  if (!coordinators) throw new Error("Coordinators are unavailable");
  const config = await storage.loadConfig();
  const messaging = normalizeAgentMessagingSettings(config.global.agentMessaging);
  const projects = await Promise.all(
    projectIds.map(async (projectId): Promise<ProjectAccess> => {
      const project =
        projectId === ORKESTRATOR_WORKSPACE_ID ? null : await storage.getProject(projectId);
      const workspace = project
        ? await storage.coordinators.getCoordinatorWorkspace(projectId)
        : null;
      const main = workspace && coordinatorMainConversation(workspace);
      const settings = config.repositories[projectId];
      return {
        projectId,
        found: Boolean(project),
        repositoryHint: repositoryHint(project?.gitUrl) ?? null,
        coordinator:
          workspace && workspace.lifecycleState !== "ready"
            ? workspace.lifecycleState === "paused"
              ? "paused"
              : "failed"
            : !main
              ? "closed"
              : main.startupError
                ? "failed"
                : "ready",
        muted:
          workspace && main
            ? await inboxMuted(storage, coordinatorRuntimeId(workspace.id, main.id), main.tabId)
            : false,
        agentAvailable: project
          ? await coordinators.mainCanTakeWork(projectId, main?.agent)
          : false,
        otherEnvironments: settings?.coordinatorOtherEnvironments === true,
        mergesPullRequests: settings?.authorizedMerge ?? "off",
      };
    }),
  );
  return {
    messaging: {
      enabled: messaging.enabled,
      paused: messaging.paused,
      crossProject: messaging.allowCrossProject,
      wakePeers: messaging.wakePeers,
    },
    coordinatorTools: context.controlMcp?.getSettings().running === true,
    projects,
  };
}

/** Fixed wording: a machine's own error text never reaches the conversation. */
function unreadable(error: unknown): string {
  if (incompatibility(error, readAgentAccessCommand.name))
    return "It runs an older Orkestrator that cannot report this.";
  if (error instanceof NodeUnavailableError) return "It is not connected.";
  if (error instanceof WorkTimeoutError) return "It did not answer in time.";
  return "It could not be read.";
}

const messagingState = ({ enabled, paused }: Pick<Access["messaging"], "enabled" | "paused">) =>
  !enabled ? "off" : paused ? "paused" : "on";

/** Why work for this project would be refused now, or null when nothing here stops it. */
function blocked(access: Access, project: ProjectAccess): string | null {
  const messaging = messagingState(access.messaging);
  if (messaging !== "on") return `Agent messaging is ${messaging} on its machine.`;
  if (!access.coordinatorTools) return "Coordinator tools are unavailable on its machine.";
  if (project.coordinator === "paused") return "Its coordinator is paused.";
  if (project.coordinator === "failed") return "Its coordinator failed to start.";
  if (!project.agentAvailable)
    return "No agent that can take the work is available for its coordinator on its machine.";
  if (project.muted) return "Its coordinator's inbox is muted.";
  return null;
}

async function homeAgentAccess(
  input: ArgsOf<typeof getHomeAgentAccessCommand>,
  context: CommandContext,
) {
  const { nodes, nodePortal, storage } = context;
  const { workspace, main } = await mainMailbox(context, ORKESTRATOR_WORKSPACE_ID, input);
  if (!nodes || !nodePortal || (await nodes.status()).mode === "leaf")
    throw new Error("Agent access requires the command node.");
  const [layout, summaries, local, profile, config] = await Promise.all([
    storage.nodes.getPortalLayout(),
    nodePortal.summaries(),
    storage.loadProjects(),
    storage.previewServices.getBackendProfile(),
    storage.loadConfig(),
  ]);
  const fleet = homeFleet(
    layout,
    summaries,
    local,
    profile,
    readCoordinatorMachineFilter(main.homeMachineFilter),
  );
  const keys = input.keys?.length ? new Set(input.keys) : null;
  const selected = fleet.projects.filter(({ project }) => !keys || keys.has(project.key));
  const page = selected.slice(input.offset, input.offset + AGENT_ACCESS_PAGE);
  const read = new Map<string, Access | { unknown: string }>();
  await Promise.all(
    fleet.machines.map(async (machine) => {
      if (!machine.local && !nodes.link(machine.nodeId as BackendId)?.hello) {
        read.set(machine.nodeId, { unknown: "It is not connected." });
        return;
      }
      const projectIds = page.flatMap(({ project }) =>
        project.coordinator.nodeId === machine.nodeId ? [project.coordinator.projectId] : [],
      );
      try {
        const access = await runWithTimeout(
          async (signal) =>
            machine.local
              ? readAgentAccess({ projectIds }, context)
              : routedDomainApi(
                  nodeMailClient,
                  () => nodes.link(machine.nodeId as BackendId)?.hello,
                  async (command, args, envelope) => {
                    const routed = await nodePortal.invokeOnNode(
                      { nodeId: machine.nodeId as BackendId, command, args },
                      { signal, ...(envelope ? { envelope } : {}) },
                    );
                    if (routed.outcome !== "ok") throw new Error("Access unavailable");
                    return routed.result;
                  },
                ).agentAccess({ projectIds }),
          { timeoutMs: NODE_TIMEOUT_MS },
        );
        read.set(machine.nodeId, access);
      } catch (error) {
        read.set(machine.nodeId, { unknown: unreadable(error) });
      }
    }),
  );

  const userTurn = userTurnActive(context, workspace, main);
  const own = messagingState(normalizeAgentMessagingSettings(config.global.agentMessaging));
  const stopped = !userTurn
    ? "This turn was not started by the user."
    : own === "on"
      ? null
      : `Agent messaging is ${own} on this machine.`;
  const nextOffset = input.offset + page.length;
  return {
    you: {
      canDelegateAskOrAnswerNow: stopped === null,
      ...(stopped ? { reason: stopped } : {}),
    },
    machines: fleet.machines.map((machine) => {
      const access = read.get(machine.nodeId)!;
      const hello = machine.local ? null : nodes.link(machine.nodeId as BackendId)?.hello;
      // From the connection itself, so it is known even for a machine too old
      // to answer the rest.
      const acceptsPlans = machine.local
        ? true
        : hello
          ? (hello.capabilities?.[BACKEND_CAPABILITIES.coordinatorWorkerPlans] ?? 0) >= 1
          : "unknown";
      return {
        machine: machine.machine,
        nodeId: machine.nodeId,
        ...(machine.local ? { thisMachine: true } : {}),
        connected: machine.local || Boolean(hello),
        acceptsPlans,
        ...("unknown" in access
          ? {
              messaging: "unknown",
              crossProjectMessaging: "unknown",
              wakePeers: "unknown",
              reason: access.unknown,
            }
          : {
              messaging: messagingState(access.messaging),
              crossProjectMessaging: access.messaging.crossProject,
              wakePeers: access.messaging.wakePeers,
            }),
      };
    }),
    projects: page.map(({ project, copies, reachable }) => {
      const access = read.get(project.coordinator.nodeId);
      const row = {
        project: project.label,
        key: project.key,
        machine: project.coordinator.machine,
      };
      const unknown = (reason: string) => ({
        ...row,
        coordinator: "unknown",
        canReceiveWork: "unknown",
        reason,
      });
      if (!access || "unknown" in access)
        return unknown(access ? access.unknown : "Its machine is not listed.");
      const found = access.projects.find(
        ({ projectId }) => projectId === project.coordinator.projectId,
      );
      if (!found) return unknown("Its machine did not report on it.");
      const listed = copies.find(
        ({ project: { ref } }) =>
          ref.backendId === project.coordinator.nodeId &&
          ref.projectId === project.coordinator.projectId,
      );
      if (!found.found || (found.repositoryHint ?? undefined) !== listed?.project.repositoryHint)
        return {
          ...unknown("It is no longer on that machine, or its repository changed."),
          canReceiveWork: false,
        };
      // The machine answered, but delegation resolves a key only from its latest
      // project list, and that is out of date or still loading.
      const reason = reachable
        ? blocked(access, found)
        : "Its machine's project list is being refreshed, so work cannot be sent there yet. Try again shortly.";
      return {
        ...row,
        coordinator: found.coordinator,
        canReceiveWork: reason === null,
        ...(reason ? { reason } : {}),
        mayUseEnvironmentsItDidNotCreate: found.otherEnvironments,
        mergesPullRequests: found.mergesPullRequests,
      };
    }),
    ...(keys
      ? {
          notVisible: Array.from(keys).filter(
            (key) => !fleet.projects.some(({ project }) => project.key === key),
          ),
        }
      : {}),
    nextOffset: nextOffset < selected.length ? nextOffset : null,
  };
}

export function registerAgentAccess(register: CommandRegistrar) {
  register(readAgentAccessCommand, readAgentAccess);
  register(getHomeAgentAccessCommand, homeAgentAccess);
}
