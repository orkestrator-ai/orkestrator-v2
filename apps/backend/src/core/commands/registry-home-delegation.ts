import { normalizeAgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import {
  COORDINATOR_MAIL_ADDRESS,
  COORDINATOR_REQUEST_ID_REUSED_ERROR,
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorConversationRunnable,
  coordinatorMainConversation,
  coordinatorRuntimeId,
  readCoordinatorMachineFilter,
  type CoordinatorWorkspace,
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
import { NodeUnavailableError, routedDomainApi, validMailBody } from "../nodes/index.js";
import {
  actionHash,
  coordinatorReceiptPayloadHash,
  homeDirectory,
  projectMatchesDirectoryKey,
  withCoordinatorReceipt,
} from "../coordinator/index.js";

type Delivery = ArgsOf<typeof deliverHomeProjectWorkCommand>;
type Outcome = ResultOf<typeof deliverHomeProjectWorkCommand>;

const RETRY_SAME_ID = "Retry with the same request ID once that is resolved.";

// Keep the receipt and the model's answer free of peer-supplied prose.
const messages: Record<Outcome["outcome"], string> = {
  delivered: "The main coordinator accepted the request.",
  queued: "Mail queued. Coordinator startup or delivery is still unconfirmed. Do not resend.",
  held: "Mail stored without confirmed delivery. Check the coordinator inbox and delivery settings.",
  retrying: "The coordinator could not accept the request. Agent Mail will retry automatically.",
  verifying: "Mail dispatch is awaiting confirmation. Do not resend.",
  rejected:
    "The coordinator's inbox is muted and rejected the request. Nothing is waiting in its inbox. Ask the user to unmute the project's main coordinator, then delegate again with a new request ID.",
  "startup-blocked":
    "Mail is stored, but the main coordinator failed to start. Ask the user to fix the startup error and retry that coordinator in its project; the stored request is delivered then. Do not resend.",
  unavailable: `Project coordinator unavailable. No mail sent. ${RETRY_SAME_ID}`,
  "messaging-disabled": `Agent Mail is disabled or paused. No mail sent. ${RETRY_SAME_ID}`,
  paused: `The coordinator is paused or unavailable. No mail sent. ${RETRY_SAME_ID}`,
  "controls-off": `Control MCP is unavailable on this machine. No mail sent. ${RETRY_SAME_ID}`,
  "startup-failed": `Could not open the main coordinator. Check the checkout and coordinator startup state. No mail sent. ${RETRY_SAME_ID}`,
  "no-agent": `No eligible agent for the main coordinator. No mail sent. ${RETRY_SAME_ID}`,
};

/**
 * Outcomes where the owner confirmed it sent nothing. Their receipt is
 * released, so the same request ID can deliver once the cause is fixed;
 * every other outcome is stored and replayed so it is never sent twice.
 */
const NO_SEND: ReadonlySet<Outcome["outcome"]> = new Set([
  "unavailable",
  "messaging-disabled",
  "paused",
  "controls-off",
  "startup-failed",
  "no-agent",
]);

/** Carries a definitive no-send answer out of the receipt, releasing it. */
class NoSendRefusal extends Error {
  constructor(readonly answer: Record<string, unknown>) {
    super("Delegation refused before any mail was sent");
  }
}

/** Runs on the owning backend. The mail injector owns the only prompt dispatch,
 * including the cold start. Never send a separate startup prompt. */
async function deliver(context: CommandContext, input: Delivery): Promise<Outcome> {
  const { projectId, repositoryKey, delegationId, instructions } = input;
  const { storage, coordinators } = context;
  const failed = (outcome: Outcome["outcome"]): Outcome => ({ projectId, delegationId, outcome });
  const project =
    projectId === ORKESTRATOR_WORKSPACE_ID ? null : await storage.getProject(projectId);
  if (!coordinators || !project) return failed("unavailable");
  if (!validMailBody(instructions) || !/^home-[a-f0-9]{64}$/.test(delegationId))
    throw new Error("Invalid delegation");

  // Only a command node that collects updates is offered them; an older one
  // would leave them in this machine's outbox for good.
  const homeReports = input.homeReports === true;
  const sender = {
    kind: "system",
    source: "home-delegation",
    controllerId: input.controllerId,
    repositoryKey,
    projectId,
    resourceId: delegationId,
    ...(homeReports ? { homeReports } : {}),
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
    // The command node resolved the key from cached summaries. A project whose
    // repository changed in place under the same id is not the one it named.
    if (!projectMatchesDirectoryKey(project, repositoryKey)) return failed("unavailable");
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
  const receipt = {
    projectId,
    delegationId,
    messageId: sent.id,
    ...(sent.from.kind === "system" && sent.from.homeReports ? { homeReports: true } : {}),
  };
  if (sent.placement === "pending-inject") {
    try {
      await context.drainAgentMail?.();
      sent = await storage.getAgentMailMessage(sent.toEnvironmentId, sent.toTabId, sent.id);
    } catch {
      return { ...receipt, outcome: "verifying" };
    }
  }
  if (sent.placement === "injected") return { ...receipt, outcome: "delivered" };
  // A muted inbox keeps nothing: the bounce lives only in the send record.
  if (sent.placement === "bounced") return { ...receipt, outcome: "rejected" };
  if (sent.placement !== "pending-inject") return { ...receipt, outcome: "held" };
  const reason = sent.placementReason;
  if (reason === "verifying") return { ...receipt, outcome: "verifying" };
  // A start that recorded a startup error is not retried by the drain until
  // someone retries the conversation, so "will retry automatically" is wrong.
  if (await startupBlocked(context, projectId, sent))
    return { ...receipt, outcome: "startup-blocked" };
  return { ...receipt, outcome: reason === "retrying" ? reason : "queued" };
}

async function startupBlocked(
  context: CommandContext,
  projectId: string,
  sent: { toEnvironmentId: string; toTabId: string },
): Promise<boolean> {
  try {
    const workspace = await context.storage.coordinators.getCoordinatorWorkspace(projectId);
    const addressed = workspace?.conversations.find(
      (conversation) =>
        coordinatorRuntimeId(workspace.id, conversation.id) === sent.toEnvironmentId &&
        conversation.tabId === sent.toTabId,
    );
    return Boolean(addressed?.startupError);
  } catch {
    return false;
  }
}

/**
 * Whether the home main is inside a turn right now. The Control MCP
 * credential lives as long as its bridge, so a call that arrives after the
 * user's turn ended (a background task, a late retry) carries no user
 * authority. Background work alone counts as idle, and so does a session the
 * backend has not observed: delegation fails closed.
 */
export function userTurnActive(
  context: CommandContext,
  home: CoordinatorWorkspace,
  main: CoordinatorWorkspace["conversations"][number],
): boolean {
  if (main.lastTurnOrigin !== "user" || !main.agent || !context.nativeAgents) return false;
  const state = context.nativeAgents.sessionTurnActivitySnapshot(
    coordinatorRuntimeId(home.id, main.id),
    main.agent,
    main.logicalSessionKey,
  );
  return state === "working" || state === "waiting";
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
      ...(outcome.outcome === "rejected" ? { rejected: true } : {}),
      ...(outcome.homeReports === true ? { homeReports: true } : {}),
      messageId: outcome.messageId,
      noSend: NO_SEND.has(outcome.outcome),
    };
  } catch (error) {
    // Both answers come before the target could act: an older machine that
    // does not know the command, or a machine that is not connected.
    if (incompatibility(error, deliverHomeProjectWorkCommand.name))
      return {
        status: "unconfirmed",
        message: `This machine does not support delegation. Check its Orkestrator version. No mail sent. ${RETRY_SAME_ID}`,
        noSend: true,
      };
    if (error instanceof NodeUnavailableError)
      return {
        status: "unconfirmed",
        message: `The machine is not connected. No mail sent. ${RETRY_SAME_ID}`,
        noSend: true,
      };
    return {
      status: "unconfirmed",
      message:
        "Coordinator startup and mail delivery could not be confirmed. Do not send a duplicate.",
      noSend: false,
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
    !validMailBody(instructions)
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
  const refused = "Only a running user turn in Orkestrator's main conversation can delegate work.";
  if (
    !home ||
    home.id !== coordinatorId ||
    !main ||
    main.id !== conversationId ||
    main.mailboxIncarnationId !== input.mailboxIncarnationId
  )
    return unavailable(refused);
  const controllerId = summaries.selfId;
  // One id per logical project and request, even if the directory later
  // selects a different copy. The receipt binds that id to the original node.
  const delegationId =
    "home-" + actionHash({ controllerId, coordinatorId, conversationId, key, requestId });
  // A completed handoff replays whatever has changed since: the turn, the
  // machine filter or the target's visibility. Answering a fresh refusal
  // instead would invite the model to resend under a new request ID.
  const replay = await storedHandoff(context, {
    coordinatorId,
    conversationId,
    controllerId,
    key,
    delegationId,
    instructions,
  });
  if (replay) return { ...replay, ...identity };
  if (!coordinatorConversationRunnable(home, main) || !userTurnActive(context, home, main))
    return unavailable(refused);
  const settings = normalizeAgentMessagingSettings(config.global.agentMessaging);
  if (!settings.enabled || settings.paused) return unavailable(messages["messaging-disabled"]);
  const project = homeDirectory(
    layout,
    summaries,
    projects,
    profile,
    readCoordinatorMachineFilter(main.homeMachineFilter),
  ).find((p) => p.project.key === key)?.project;
  if (!project)
    return unavailable("Project is no longer visible or available. No coordinator contacted.");

  const { nodeId, projectId } = project.coordinator;
  const delivery = { controllerId, projectId, repositoryKey: key, delegationId, instructions };
  const caller = { projectId: ORKESTRATOR_WORKSPACE_ID, coordinatorId, conversationId };
  const target = {
    ...identity,
    mailboxIncarnationId: main.mailboxIncarnationId,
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
        // Outside the receipt's payload, so a retry from before this flag still matches.
        const { noSend, ...answer } = await dispatch(context, nodes, nodePortal, nodeId, {
          ...delivery,
          homeReports: true,
        });
        if (noSend) throw new NoSendRefusal({ ...target, ...answer });
        return { ...target, ...answer };
      },
    );
    return {
      ...target,
      ...result,
      status: result.status === "delivered" ? "delivered" : "unconfirmed",
    };
  } catch (error) {
    if (error instanceof NoSendRefusal)
      return { ...target, ...error.answer, status: "unconfirmed" };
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

/**
 * The stored answer for this exact handoff, when one completed. The payload
 * hash is recomputed from the stored target and the presented instructions,
 * so different instructions under the same request ID never replay; they
 * reach the receipt's own refusal on the normal path.
 */
async function storedHandoff(
  context: CommandContext,
  input: {
    coordinatorId: string;
    conversationId: string;
    controllerId: string;
    key: string;
    delegationId: string;
    instructions: string;
  },
): Promise<(Record<string, unknown> & { status: string }) | null> {
  const { coordinatorId, conversationId, controllerId, key, delegationId, instructions } = input;
  const receipt = await context.storage.coordinators.getCompletedCoordinatorActionReceipt(
    coordinatorId,
    delegationId,
  );
  const result = receipt?.result;
  if (
    !receipt ||
    !result ||
    receipt.action !== "delegate-project-work" ||
    receipt.projectId !== ORKESTRATOR_WORKSPACE_ID ||
    receipt.conversationId !== conversationId ||
    typeof result.nodeId !== "string" ||
    typeof result.projectId !== "string"
  )
    return null;
  const payloadHash = coordinatorReceiptPayloadHash({
    action: "delegate-project-work",
    payload: {
      nodeId: result.nodeId,
      controllerId,
      projectId: result.projectId,
      repositoryKey: key,
      delegationId,
      instructions,
    },
  });
  if (payloadHash !== receipt.payloadHash) return null;
  return {
    ...result,
    replayed: true,
    status: result.status === "delivered" ? "delivered" : "unconfirmed",
  };
}

export function registerHomeDelegation(register: CommandRegistrar) {
  register(delegateHomeProjectWorkCommand, delegate);
  register(deliverHomeProjectWorkCommand, async (args, context) => {
    // A definitive refusal before any effect, so the command node can let the
    // same request ID deliver once this controller is attached again.
    if (!context.nodes?.listControllers().some((c) => c.controllerId === args.controllerId))
      return {
        projectId: args.projectId,
        delegationId: args.delegationId,
        outcome: "unavailable" as const,
      };
    return deliver(context, args);
  });
}
