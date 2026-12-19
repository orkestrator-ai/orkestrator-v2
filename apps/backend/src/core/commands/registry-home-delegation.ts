import {
  AGENT_MAIL_MAX_BODY_BYTES,
  normalizeAgentMessagingSettings,
} from "@orkestrator/protocol/agent-mail";
import {
  COORDINATOR_MAIL_ADDRESS,
  COORDINATOR_REQUEST_ID_REUSED_ERROR,
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorConversationRunnable,
  coordinatorMainConversation,
  readCoordinatorMachineFilter,
} from "@orkestrator/protocol/coordinator";
import type { ArgsOf, ResultOf } from "@orkestrator/protocol/contract/command";
import {
  delegateHomeProjectWorkCommand,
  deliverHomeProjectWorkCommand,
  nodeMailClient,
} from "@orkestrator/protocol/contract/domains/node-mail";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { CommandContext } from "./context.js";
import type { CommandRegistrar } from "./registry-types.js";
import { routedDomainApi } from "../nodes/index.js";
import { actionHash, homeDirectory, withCoordinatorReceipt } from "../coordinator/index.js";

type Delivery = ArgsOf<typeof deliverHomeProjectWorkCommand>;
type Outcome = ResultOf<typeof deliverHomeProjectWorkCommand>;

// Keep the receipt and the model's answer free of peer-supplied prose.
const messages: Record<Outcome["outcome"], string> = {
  delivered: "The main coordinator accepted the request.",
  queued: "Mail queued. Coordinator startup or delivery is still unconfirmed. Do not resend.",
  held: "Mail stored without confirmed delivery. Check the coordinator inbox and delivery settings.",
  retrying: "The coordinator could not accept the request. Agent Mail will retry automatically.",
  verifying: "Mail dispatch is awaiting confirmation. Do not resend.",
  unavailable: "Project coordinator unavailable. No mail sent.",
  "messaging-disabled": "Agent Mail is disabled or paused. No mail sent.",
  paused: "The coordinator is paused or unavailable. No mail sent.",
  "controls-off": "Control MCP is unavailable on this machine. No mail sent.",
  "startup-failed":
    "Could not open the main coordinator. Check the checkout and coordinator startup state. No mail sent.",
  "no-agent": "No eligible agent for the main coordinator. No mail sent.",
};

function validInstructions(body: string) {
  return body.trim().length > 0 && Buffer.byteLength(body, "utf8") <= AGENT_MAIL_MAX_BODY_BYTES;
}

/** Runs on the owning backend. The mail injector owns the only prompt dispatch,
 * including the cold start. Never send a separate startup prompt. */
async function deliver(context: CommandContext, input: Delivery): Promise<Outcome> {
  const { projectId, delegationId, instructions } = input;
  const { storage, coordinators } = context;
  const failed = (outcome: Outcome["outcome"]): Outcome => ({ projectId, delegationId, outcome });
  if (
    !coordinators ||
    projectId === ORKESTRATOR_WORKSPACE_ID ||
    !(await storage.getProject(projectId))
  )
    return failed("unavailable");
  if (!validInstructions(instructions) || !/^home-[a-f0-9]{64}$/.test(delegationId))
    throw new Error("Invalid delegation");

  const sender = {
    kind: "system",
    source: "home-delegation",
    projectId,
    resourceId: delegationId,
  } as const;
  const mail = {
    requestId: delegationId,
    toEnvironmentId: COORDINATOR_MAIL_ADDRESS,
    toTabId: "",
    subject: "Implementation request from Orkestrator",
    body: instructions,
  };
  // A retried node write must not even reopen a main the user has since closed.
  let sent = await storage.replayAgentMail(sender, mail);
  if (!sent) {
    const settings = normalizeAgentMessagingSettings(
      (await storage.loadConfig()).global.agentMessaging,
    );
    if (!settings.enabled || settings.paused) return failed("messaging-disabled");
    try {
      const snapshot = await coordinators.ensure(projectId);
      if (snapshot.workspace.lifecycleState !== "ready") return failed("paused");
      if (!snapshot.controlMcp.running) return failed("controls-off");
      const { workspace, main } = await coordinators.ensureMainConversation(projectId);
      if (!coordinatorConversationRunnable(workspace, main)) return failed("startup-failed");
      const provider = main.agent && snapshot.providerAvailability[main.agent];
      if (!provider?.available || !provider.delegation) return failed("no-agent");
    } catch {
      return failed("startup-failed");
    }
    sent = await storage.sendAgentMail(sender, mail);
  }
  const receipt = { projectId, delegationId, messageId: sent.id };
  if (sent.placement === "pending-inject") {
    try {
      await context.drainAgentMail?.();
      sent = await storage.getAgentMailMessage(sent.toEnvironmentId, sent.toTabId, sent.id);
    } catch {
      return { ...receipt, outcome: "verifying" };
    }
  }
  if (sent.placement === "injected") return { ...receipt, outcome: "delivered" };
  if (sent.placement !== "pending-inject") return { ...receipt, outcome: "held" };
  const reason = sent.placementReason;
  return {
    ...receipt,
    outcome: reason === "retrying" || reason === "verifying" ? reason : "queued",
  };
}

async function dispatch(
  context: CommandContext,
  nodes: NonNullable<CommandContext["nodes"]>,
  portal: NonNullable<CommandContext["nodePortal"]>,
  nodeId: BackendId,
  delivery: Delivery,
) {
  const { projectId, delegationId, controllerId } = delivery;
  // After contact a transport failure can mean the answer alone was
  // lost. Persist that uncertainty so a retry cannot fan out again.
  try {
    const outcome =
      nodeId === controllerId
        ? await deliver(context, delivery)
        : await routedDomainApi(
            nodeMailClient,
            () => nodes.link(nodeId)?.hello,
            async (command, args, envelope) => {
              const routed = await portal.invokeOnNode(
                { nodeId, command, args, requestKey: delegationId },
                envelope ? { envelope } : {},
              );
              if (routed.outcome !== "ok") throw new Error("Delivery outcome unknown");
              return routed.result;
            },
          ).deliverHomeWork(delivery);
    if (
      outcome?.projectId !== projectId ||
      outcome.delegationId !== delegationId ||
      !Object.hasOwn(messages, outcome.outcome) ||
      (outcome.outcome === "delivered" && !outcome.messageId) ||
      (outcome.messageId !== undefined &&
        (typeof outcome.messageId !== "string" ||
          !outcome.messageId.trim() ||
          outcome.messageId.length > 256))
    )
      throw new Error("Missing delivery confirmation");
    return {
      status: outcome.outcome === "delivered" ? "delivered" : "unconfirmed",
      message: messages[outcome.outcome],
      messageId: outcome.messageId,
    };
  } catch (error) {
    const unsupported = incompatibility(error, deliverHomeProjectWorkCommand.name);
    return {
      status: "unconfirmed",
      message: unsupported
        ? "This machine does not support delegation. Check its Orkestrator version."
        : "Coordinator startup and mail delivery could not be confirmed. Do not send a duplicate.",
    };
  }
}

async function delegate(
  input: ArgsOf<typeof delegateHomeProjectWorkCommand>,
  context: CommandContext,
) {
  const { key, coordinatorId, conversationId, instructions } = input;
  const requestId = input.requestId.trim();
  const identity = { key, requestId };
  const unavailable = (message: string) => ({ ...identity, status: "unconfirmed", message });
  const { nodes, nodePortal, storage } = context;
  if (
    !key.trim() ||
    key.length > 4096 ||
    !requestId ||
    requestId.length > 128 ||
    !validInstructions(instructions)
  )
    return unavailable(
      "A project key, request ID and instructions of at most 32 KiB are required.",
    );
  if (!nodes || !nodePortal || (await nodes.status()).mode === "leaf")
    return unavailable("Delegation requires the command node.");
  const [layout, summaries, projects, profile, home, config] = await Promise.all([
    storage.nodes.getPortalLayout(),
    nodePortal.summaries(),
    storage.loadProjects(),
    storage.previewServices.getBackendProfile(),
    storage.coordinators.getCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID),
    storage.loadConfig(),
  ]);
  const main = home && coordinatorMainConversation(home);
  if (
    !home ||
    home.id !== coordinatorId ||
    !main ||
    main.id !== conversationId ||
    main.mailboxIncarnationId !== input.mailboxIncarnationId ||
    !coordinatorConversationRunnable(home, main) ||
    main.lastTurnOrigin !== "user"
  )
    return unavailable("Only a user turn in Orkestrator's main conversation can delegate work.");
  const settings = normalizeAgentMessagingSettings(config.global.agentMessaging);
  if (!settings.enabled || settings.paused) return unavailable(messages["messaging-disabled"]);
  const project = homeDirectory(
    layout,
    summaries,
    projects,
    profile,
    readCoordinatorMachineFilter(main.homeMachineFilter),
  ).find((p) => p.key === key);
  if (!project)
    return unavailable("Project is no longer visible or available. No coordinator contacted.");

  const { nodeId, projectId } = project.coordinator;
  const controllerId = summaries.selfId;
  // One id per logical project and request, even if the directory later
  // selects a different copy. The receipt binds that id to the original node.
  const delegationId =
    "home-" + actionHash({ controllerId, coordinatorId, conversationId, key, requestId });
  const delivery = { controllerId, projectId, delegationId, instructions };
  const caller = { projectId: ORKESTRATOR_WORKSPACE_ID, coordinatorId, conversationId };
  const target = {
    ...identity,
    label: project.label,
    machine: project.coordinator.machine,
    nodeId,
    projectId,
    delegationId,
  };
  try {
    const result = await withCoordinatorReceipt(
      context,
      caller,
      {
        action: "delegate-project-work",
        requestId: delegationId,
        payload: { nodeId, ...delivery },
      },
      async () => {
        const answer = await dispatch(context, nodes, nodePortal, nodeId, delivery);
        return { ...target, ...answer };
      },
    );
    return {
      ...target,
      ...result,
      status: result.status === "delivered" ? "delivered" : "unconfirmed",
    };
  } catch (error) {
    return {
      ...target,
      status: "unconfirmed",
      message:
        error instanceof Error && error.message === COORDINATOR_REQUEST_ID_REUSED_ERROR
          ? "This request ID already names different instructions or a different machine. No new mail sent."
          : "The handoff receipt could not be confirmed. Reuse the same request ID if retrying.",
    };
  }
}

export function registerHomeDelegation(register: CommandRegistrar) {
  register(delegateHomeProjectWorkCommand, delegate);
  register(deliverHomeProjectWorkCommand, async (args, context) => {
    if (!context.nodes?.listControllers().some((c) => c.controllerId === args.controllerId))
      throw new Error("Only an attached command node may deliver delegated work.");
    return deliver(context, args);
  });
}
