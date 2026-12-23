import { normalizeAgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import {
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
import { deliverToMainCoordinator, sentNothing } from "./home-mail-delivery.js";
import type { CommandRegistrar } from "./registry-types.js";
import { NodeUnavailableError, routedDomainApi, validMailBody } from "../nodes/index.js";
import {
  actionHash,
  coordinatorReceiptPayloadHash,
  homeDirectory,
  withCoordinatorReceipt,
} from "../coordinator/index.js";

type Delivery = ArgsOf<typeof deliverHomeProjectWorkCommand>;
type Outcome = ResultOf<typeof deliverHomeProjectWorkCommand>;

const RETRY_SAME_ID = "Retry with the same request ID once that is resolved.";
const NEVER_RESEND = "Do not send it again under a new request ID.";

/**
 * What every outcome tells Orkestrator: the reason and, when nothing was
 * sent, what would make it work. Fixed wording keeps the receipt and the
 * model's answer free of peer-supplied prose.
 */
const messages: Record<Outcome["outcome"], string> = {
  delivered: "The main coordinator accepted the request.",
  queued: `Mail queued. Coordinator startup or delivery is still unconfirmed. ${NEVER_RESEND}`,
  held: `Mail stored without confirmed delivery. Check the coordinator inbox and delivery settings. ${NEVER_RESEND}`,
  retrying: `The coordinator could not accept the request yet. Agent Mail will retry automatically. ${NEVER_RESEND}`,
  verifying: `Mail dispatch is awaiting confirmation. ${NEVER_RESEND}`,
  rejected: `The coordinator's inbox is muted. No mail sent. Ask the user to unmute the project's main coordinator. ${RETRY_SAME_ID}`,
  "startup-blocked": `Mail is stored, but the main coordinator failed to start. Ask the user to fix the startup error and retry that coordinator in its project; the stored request is delivered then. ${NEVER_RESEND}`,
  unavailable: `Project coordinator unavailable: the project is no longer on that machine, its repository changed, or that machine no longer accepts this one. No mail sent. Check the project list. ${RETRY_SAME_ID}`,
  "messaging-disabled": `Agent Mail is disabled or paused on that project's machine. No mail sent. Ask the user to turn it on in Settings there. ${RETRY_SAME_ID}`,
  paused: `The coordinator is paused or unavailable. No mail sent. Ask the user to resume it in its project. ${RETRY_SAME_ID}`,
  "controls-off": `Control MCP is unavailable on that project's machine. No mail sent. Ask the user to turn it on in Settings there. ${RETRY_SAME_ID}`,
  "startup-failed": `Could not open the main coordinator. Check the checkout and coordinator startup state. No mail sent. ${RETRY_SAME_ID}`,
  "no-agent": `No eligible agent for the main coordinator. No mail sent. Ask the user to sign in to or enable one on that machine. ${RETRY_SAME_ID}`,
};

/**
 * An older machine recorded the rejection under this request ID, so the same
 * ID would answer it again after the inbox is unmuted.
 */
const REJECTED_BY_OLDER_MACHINE =
  "The coordinator's inbox is muted and rejected the request. Nothing is waiting in its inbox. Ask the user to unmute the project's main coordinator, then delegate again with a new request ID.";

const EARLIER_ATTEMPT = `An earlier attempt with this request ID may have been sent and is not confirmed. Retry with the same request ID to confirm it. ${NEVER_RESEND}`;

/**
 * The status one handoff is told as. `refused` proves nothing is on its way.
 * Records and answers saved before `refused` existed say `unconfirmed` with
 * `rejected`, and are read the same way. Records keep that form, so an older
 * version reading them never takes a refusal for a delivery or a wait.
 */
export function handoffStatus(
  result: Record<string, unknown>,
): "delivered" | "refused" | "unconfirmed" {
  if (result.status === "delivered") return "delivered";
  return result.rejected === true ? "refused" : "unconfirmed";
}

/** Carries a definitive no-send answer out of the receipt, releasing it. */
class NoSendRefusal extends Error {
  constructor(readonly answer: Record<string, unknown>) {
    super("Delegation refused before any mail was sent");
  }
}

/** Runs on the owning backend. */
async function deliver(context: CommandContext, input: Delivery): Promise<Outcome> {
  const { projectId, repositoryKey, delegationId, instructions } = input;
  if (!validMailBody(instructions) || !/^home-[a-f0-9]{64}$/.test(delegationId))
    throw new Error("Invalid delegation");
  // Only a command node that collects updates is offered them; an older one
  // would leave them in this machine's outbox for good.
  const homeReports = input.homeReports === true;
  const { outcome, sent } = await deliverToMainCoordinator(context, {
    controllerId: input.controllerId,
    projectId,
    repositoryKey,
    requestId: delegationId,
    source: "home-delegation",
    subject: "Implementation request from Orkestrator",
    body: instructions,
    ...(homeReports ? { homeReports } : {}),
  });
  return {
    projectId,
    delegationId,
    ...(sent
      ? {
          messageId: sent.id,
          ...(sent.from.kind === "system" && sent.from.homeReports ? { homeReports: true } : {}),
        }
      : {}),
    outcome,
  };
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
    const noSend = sentNothing(outcome);
    return {
      status: outcome.outcome === "delivered" ? "delivered" : "unconfirmed",
      message:
        outcome.outcome === "rejected" && !noSend
          ? REJECTED_BY_OLDER_MACHINE
          : messages[outcome.outcome],
      ...(outcome.outcome === "rejected" ? { rejected: true } : {}),
      ...(outcome.homeReports === true ? { homeReports: true } : {}),
      messageId: outcome.messageId,
      noSend,
      // The owner looks for a message under this ID before it checks anything
      // else, except that the project and this controller are still there.
      provesEarlier: noSend && outcome.outcome !== "unavailable",
    };
  } catch (error) {
    // Both answers come before the target could act: an older machine that
    // does not know the command, or a machine that is not connected.
    if (incompatibility(error, deliverHomeProjectWorkCommand.name))
      return {
        status: "unconfirmed",
        message: `This machine does not support delegation. No mail sent. Ask the user to update Orkestrator on it. ${RETRY_SAME_ID}`,
        noSend: true,
        provesEarlier: false,
      };
    if (error instanceof NodeUnavailableError)
      return {
        status: "unconfirmed",
        message: `The machine is not connected. No mail sent. ${RETRY_SAME_ID}`,
        noSend: true,
        provesEarlier: false,
      };
    return {
      status: "unconfirmed",
      message: `Coordinator startup and mail delivery could not be confirmed. ${NEVER_RESEND}`,
      noSend: false,
      provesEarlier: false,
    };
  }
}

async function delegate(
  input: ArgsOf<typeof delegateHomeProjectWorkCommand>,
  context: CommandContext,
) {
  const { key, coordinatorId, conversationId, instructions } = input;
  const requestId = input.requestId.trim();
  const calledAt = Date.now();
  const identity = { key, requestId };
  /** Nothing about this call reached a coordinator. */
  const refuse = (message: string) => ({ ...identity, status: "refused", message });
  const { nodes, nodePortal, storage } = context;
  if (
    !key.trim() ||
    key.length > 4096 ||
    !requestId ||
    requestId.length > 128 ||
    !validMailBody(instructions)
  )
    return refuse(
      "A project key, request ID and instructions of at most 32 KiB are required. No mail sent.",
    );
  if (!nodes || !nodePortal || (await nodes.status()).mode === "leaf")
    return refuse("Delegation requires the command node. No mail sent.");
  const [layout, summaries, projects, profile, home, config] = await Promise.all([
    storage.nodes.getPortalLayout(),
    nodePortal.summaries(),
    storage.loadProjects(),
    storage.previewServices.getBackendProfile(),
    storage.coordinators.getCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID),
    storage.loadConfig(),
  ]);
  const main = home && coordinatorMainConversation(home);
  const onlyUser =
    "Only a running user turn in Orkestrator's main conversation can delegate work. No mail sent. Ask the user to request it in a new message here, then retry with the same request ID.";
  if (
    !home ||
    home.id !== coordinatorId ||
    !main ||
    main.id !== conversationId ||
    main.mailboxIncarnationId !== input.mailboxIncarnationId
  )
    return refuse(onlyUser);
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
  // A first attempt that is still running, or that a backend exit cut short,
  // may have been sent, so no check below can say that nothing was.
  const earlier =
    context.runtime.coordinatorRequests.receiptAttempt(`${coordinatorId}\0${delegationId}`) !==
      undefined || (await storage.coordinators.homeHandoffPending(coordinatorId, delegationId));
  const refuseNow = (message: string) =>
    earlier ? { ...identity, status: "unconfirmed", message: EARLIER_ATTEMPT } : refuse(message);
  if (!coordinatorConversationRunnable(home, main) || !userTurnActive(context, home, main))
    return refuseNow(onlyUser);
  const settings = normalizeAgentMessagingSettings(config.global.agentMessaging);
  if (!settings.enabled || settings.paused)
    return refuseNow(
      `Agent Mail is disabled or paused on this machine. No mail sent. Ask the user to turn it on in Settings. ${RETRY_SAME_ID}`,
    );
  const project = homeDirectory(
    layout,
    summaries,
    projects,
    profile,
    readCoordinatorMachineFilter(main.homeMachineFilter),
  ).find((p) => p.project.key === key)?.project;
  if (!project)
    return refuseNow(
      `Project is no longer visible or its machine is not connected. No mail sent. Check list_visible_projects for its exact key. ${RETRY_SAME_ID}`,
    );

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
      async ({ createdAt }) => {
        // Outside the receipt's payload, so a retry from before this flag still matches.
        const { noSend, provesEarlier, ...answer } = await dispatch(
          context,
          nodes,
          nodePortal,
          nodeId,
          {
            ...delivery,
            homeReports: true,
          },
        );
        // A receipt from before this call belongs to an attempt a backend exit
        // cut short. Only a machine that looked for its message can say there
        // is none; otherwise the doubt is what is saved.
        if (noSend && !provesEarlier && Date.parse(createdAt) < calledAt)
          return { ...target, status: "unconfirmed", message: EARLIER_ATTEMPT };
        if (noSend) throw new NoSendRefusal({ ...target, ...answer });
        return { ...target, ...answer };
      },
    );
    return { ...target, ...result, status: handoffStatus(result) };
  } catch (error) {
    if (error instanceof NoSendRefusal) return { ...target, ...error.answer, status: "refused" };
    if (error instanceof Error && error.message === COORDINATOR_REQUEST_ID_REUSED_ERROR)
      return {
        ...target,
        status: "refused",
        message:
          "This request ID already names different instructions or a different machine, and that request stands. No new mail sent. To send these instructions as well, use a new request ID.",
      };
    return {
      ...target,
      status: "unconfirmed",
      message: `The handoff receipt could not be confirmed. Retry with the same request ID. ${NEVER_RESEND}`,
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
  return { ...result, replayed: true, status: handoffStatus(result) };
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
