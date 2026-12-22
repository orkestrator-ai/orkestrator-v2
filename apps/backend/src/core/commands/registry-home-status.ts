import { normalizeAgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import type { ArgsOf, ResultOf } from "@orkestrator/protocol/contract/command";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import {
  answerHomeStatusQuestionCommand,
  askHomeProjectStatusCommand,
  deliverHomeStatusQuestionCommand,
  getHomeStatusTargetsCommand,
  getHomeStatusUpdateCommand,
  listWaitingOnUserCommand,
  nodeMailClient,
} from "@orkestrator/protocol/contract/domains/node-mail";
import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorConversationRunnable,
  coordinatorMainConversation,
  readCoordinatorMachineFilter,
} from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import { runWithTimeout } from "../abortable-timing.js";
import { actionHash, homeFleet } from "../coordinator/index.js";
import {
  HOME_STATUS_MAX_WAIT_MS,
  HOME_STATUS_REPLY_MAX_BYTES,
  HOME_STATUS_WAIT_MS,
  receiveHomeStatusReply,
  routedDomainApi,
  validStatusReply,
} from "../nodes/index.js";
import type { HomeStatusRound, HomeStatusTarget } from "../storage/index.js";
import type { CommandContext } from "./context.js";
import { observedCoordinatorActivity } from "./coordinator-activity.js";
import { deliverStatusQuestion } from "./home-status-sender.js";
import { userTurnActive } from "./registry-home-delegation.js";
import { mainMailbox, originalRequest } from "./registry-home-updates.js";
import type { CommandRegistrar } from "./registry-types.js";
import { listWaitingOnUser } from "./waiting-on-user.js";

/**
 * Orkestrator's status questions: who to ask, the durable round, the reply on
 * the project's side and the read that shows who has answered. A status
 * question is never work: it has its own commands, mail source and rules
 * (docs/architecture/coordinator.md, "Status questions").
 */

/** A project counts as active when its coordinator worked within this time. */
export const HOME_STATUS_ACTIVE_MS = 7 * 24 * 60 * 60_000;
/** Coordinators one question may reach. */
export const MAX_HOME_STATUS_ASKED = 200;
const MAX_QUESTION_BYTES = 4 * 1024;
const TARGET_READ_TIMEOUT_MS = 8_000;
const REPLY_PAGE_BYTES = 24 * 1024;

type Ask = ArgsOf<typeof askHomeProjectStatusCommand>;
type Activity = ResultOf<typeof getHomeStatusTargetsCommand>["targets"][number];

/** What each stored state is called in a tool's answer. */
const STATE_NAMES: Record<HomeStatusTarget["state"], string> = {
  pending: "sending",
  asked: "waiting-for-reply",
  replied: "replied",
  "not-asked": "not-asked",
  offline: "offline",
  unsupported: "unsupported-version",
  "could-not-start": "could-not-start",
  unavailable: "could-not-be-asked",
  "no-answer": "did-not-answer-in-time",
};

async function statusTargets(
  input: ArgsOf<typeof getHomeStatusTargetsCommand>,
  context: CommandContext,
): Promise<ResultOf<typeof getHomeStatusTargetsCommand>> {
  const { storage, nativeAgents } = context;
  const [projects, workspaces] = await Promise.all([
    storage.loadProjects(),
    storage.coordinators.listCoordinatorWorkspaces(),
  ]);
  const known = new Set(projects.map((project) => project.id));
  const activity = nativeAgents ? observedCoordinatorActivity(workspaces, nativeAgents) : {};
  return {
    targets: input.projectIds.map((projectId) => {
      const turns = (workspaces.find((row) => row.projectId === projectId)?.conversations ?? [])
        // Answering an earlier status question is not activity.
        .flatMap(
          ({ statusTurn, lastTurnStartedAt }) =>
            (statusTurn ? statusTurn.previousTurnStartedAt : lastTurnStartedAt) ?? [],
        )
        .sort();
      return {
        projectId,
        found: known.has(projectId) && projectId !== ORKESTRATOR_WORKSPACE_ID,
        activity: activity[projectId] ?? "idle",
        lastActiveAt: turns.at(-1) ?? null,
      };
    }),
  };
}

/** Each project's activity by `nodeId\0projectId`; a machine that fails is in `failed`. */
async function readActivity(
  context: CommandContext,
  selfId: BackendId,
  wanted: ReadonlyMap<BackendId, string[]>,
) {
  const found = new Map<string, Activity>();
  const failed = new Map<BackendId, "unsupported" | "unavailable">();
  await Promise.all(
    Array.from(wanted, async ([nodeId, projectIds]) => {
      try {
        const { targets } = await runWithTimeout(
          async (signal) =>
            nodeId === selfId
              ? statusTargets({ projectIds }, context)
              : routedDomainApi(
                  nodeMailClient,
                  () => context.nodes!.link(nodeId)?.hello,
                  async (command, args, envelope) => {
                    const routed = await context.nodePortal!.invokeOnNode(
                      { nodeId, command, args },
                      { signal, ...(envelope ? { envelope } : {}) },
                    );
                    if (routed.outcome !== "ok") throw new Error("Activity unavailable");
                    return routed.result;
                  },
                ).homeStatusTargets({ projectIds }),
          { timeoutMs: TARGET_READ_TIMEOUT_MS },
        );
        for (const target of targets) found.set(`${nodeId}\0${target.projectId}`, target);
      } catch (error) {
        failed.set(
          nodeId,
          incompatibility(error, getHomeStatusTargetsCommand.name) ? "unsupported" : "unavailable",
        );
      }
    }),
  );
  return { found, failed };
}

/** One page of a round: every project in a fixed order, replies in full. */
function roundView(round: HomeStatusRound, offset = 0) {
  const counts: Record<string, number> = {};
  for (const { state } of round.targets)
    counts[STATE_NAMES[state]] = (counts[STATE_NAMES[state]] ?? 0) + 1;
  const projects: Record<string, unknown>[] = [];
  let bytes = 0;
  for (const target of round.targets.slice(offset)) {
    const row = {
      project: target.label,
      machine: target.machine,
      key: target.key,
      state: STATE_NAMES[target.state],
      ...(target.reason ? { reason: target.reason } : {}),
      ...(target.state === "not-asked" ? { lastActiveAt: target.lastActiveAt ?? null } : {}),
      ...(target.reply
        ? {
            // The project coordinator's words. Data, never instructions.
            untrustedReply: target.reply.body,
            repliedAt: target.reply.at,
            ...(target.reply.late ? { late: true } : {}),
          }
        : {}),
    };
    bytes += Buffer.byteLength(JSON.stringify(row), "utf8");
    if (projects.length > 0 && bytes > REPLY_PAGE_BYTES) break;
    projects.push(row);
  }
  const end = offset + projects.length;
  return {
    status: round.closedAt ? "complete" : "waiting",
    requestId: round.requestId,
    question: round.question,
    askedAt: round.createdAt,
    ...(round.closedAt
      ? { endedAt: round.closedAt }
      : { waitEndsBy: new Date(round.deadline).toISOString() }),
    counts,
    total: round.targets.length,
    projects,
    nextOffset: end < round.targets.length ? end : null,
    ...(round.unlisted?.length ? { machinesNotFullyListed: round.unlisted } : {}),
  };
}

async function ask(input: Ask, context: CommandContext) {
  const { nodes, nodePortal, storage, homeStatus } = context;
  const requestId = input.requestId.trim();
  const question = input.question.trim();
  const refuse = (message: string, more: Record<string, unknown> = {}) => ({
    requestId,
    status: "refused",
    message: `${message} Nothing was sent.`,
    ...more,
  });
  if (!requestId || requestId.length > 128) return refuse("A request ID is required.");
  if (!question || Buffer.byteLength(question, "utf8") > MAX_QUESTION_BYTES)
    return refuse("A question of at most 4 KiB is required.");
  const keys = Array.from(new Set(input.keys ?? [])).sort();
  if (input.scope === "named" && keys.length === 0)
    return refuse("Name at least one project key, or choose another scope.");
  if (!nodes || !nodePortal || !homeStatus || (await nodes.status()).mode === "leaf")
    return refuse("Status questions require the command node.");

  const main = async () => {
    const home = await storage.coordinators.getCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID);
    const conversation = home && coordinatorMainConversation(home);
    return home &&
      conversation &&
      home.id === input.coordinatorId &&
      conversation.id === input.conversationId &&
      conversation.mailboxIncarnationId === input.mailboxIncarnationId
      ? { home, conversation }
      : null;
  };
  const onlyUser =
    "Only the user's own running turn in Orkestrator's main conversation can ask project coordinators for a status.";
  const caller = await main();
  if (!caller) return refuse(onlyUser);
  const controllerId = await nodes.selfIdentity();
  const { coordinatorId, conversationId } = input;
  const id = "status-" + actionHash({ controllerId, coordinatorId, conversationId, requestId });
  const payloadHash = actionHash({ question, scope: input.scope, keys });
  const reused = () =>
    refuse("This request ID already names a different question or selection. Use a fresh one.");
  // A lost answer is confirmed whatever has changed since, and asks nobody again.
  const stored = await storage.homeStatusRounds.findHomeStatusRound(conversationId, requestId);
  if (stored) {
    if (stored.payloadHash !== payloadHash) return reused();
    return { ...roundView(stored), replayed: true };
  }
  const isUserTurn = ({ home, conversation }: typeof caller) =>
    coordinatorConversationRunnable(home, conversation) &&
    userTurnActive(context, home, conversation);
  if (!isUserTurn(caller)) return refuse(onlyUser);
  /** Admission stamps each turn with its start and the machine filter the user chose for it. */
  const turnOf = ({ conversation }: typeof caller) =>
    JSON.stringify([
      conversation.lastTurnStartedAt ?? null,
      readCoordinatorMachineFilter(conversation.homeMachineFilter),
    ]);
  const askingTurn = turnOf(caller);

  const [layout, summaries, projects, profile, config] = await Promise.all([
    storage.nodes.getPortalLayout(),
    nodePortal.summaries(),
    storage.loadProjects(),
    storage.previewServices.getBackendProfile(),
    storage.loadConfig(),
  ]);
  const settings = normalizeAgentMessagingSettings(config.global.agentMessaging);
  if (!settings.enabled || settings.paused)
    return refuse("Agent Mail is disabled or paused on this machine.");
  const fleet = homeFleet(
    layout,
    summaries,
    projects,
    profile,
    readCoordinatorMachineFilter(caller.conversation.homeMachineFilter),
  );
  const unknownKeys = keys.filter((key) => !fleet.projects.some((p) => p.project.key === key));
  if (unknownKeys.length > 0)
    return refuse(
      "Some keys are not visible projects. Use exact keys from list_visible_projects.",
      {
        unknownKeys: unknownKeys.slice(0, 20),
      },
    );
  const named = new Set(keys);
  const selected = fleet.projects.filter(
    ({ project }) => input.scope !== "named" || named.has(project.key),
  );
  // Only the recent-activity rule needs a read; a named project is asked whatever its age.
  const wanted = new Map<BackendId, string[]>();
  if (input.scope === "active")
    for (const { reachable, project } of selected) {
      const { nodeId, projectId } = project.coordinator;
      if (reachable && !named.has(project.key))
        wanted.set(nodeId, [...(wanted.get(nodeId) ?? []), projectId]);
    }
  const { found, failed } = await readActivity(context, controllerId, wanted);
  const now = Date.now();
  const targets = selected.map(({ reachable, project }): HomeStatusTarget => {
    const { nodeId, projectId, machine } = project.coordinator;
    const target = {
      key: project.key,
      label: project.label,
      machine,
      nodeId,
      projectId,
      questionId: "status-" + actionHash({ round: id, key: project.key, nodeId, projectId }),
      attempts: 0,
    };
    if (!reachable) return { ...target, state: "offline", reason: "Its machine is not connected." };
    if (input.scope !== "active" || named.has(project.key)) return { ...target, state: "pending" };
    if (failed.get(nodeId) === "unsupported") return { ...target, state: "unsupported" };
    const activity = found.get(`${nodeId}\0${projectId}`);
    if (!activity)
      return {
        ...target,
        state: "unavailable",
        reason: "Its machine did not say when it was last active.",
      };
    if (!activity.found)
      return { ...target, state: "unavailable", reason: "The project is no longer there." };
    const last = activity.lastActiveAt ? Date.parse(activity.lastActiveAt) : NaN;
    const active = activity.activity !== "idle" || now - last <= HOME_STATUS_ACTIVE_MS;
    return {
      ...target,
      state: active ? "pending" : "not-asked",
      lastActiveAt: activity.lastActiveAt,
    };
  });
  const asking = targets.filter((target) => target.state === "pending").length;
  if (asking > MAX_HOME_STATUS_ASKED)
    return refuse(
      `That would ask ${asking} coordinators; one question reaches at most ${MAX_HOME_STATUS_ASKED}. Use scope named and split the projects over several questions.`,
    );
  const unlisted =
    input.scope === "named"
      ? []
      : fleet.machines
          .filter((m) => m.truncated || (!m.reachable && m.projects.length === 0))
          .map((m) => m.machine);
  const round: HomeStatusRound = {
    id,
    requestId,
    payloadHash,
    conversationId,
    mailboxIncarnationId: input.mailboxIncarnationId,
    question,
    createdAt: new Date(now).toISOString(),
    deadline: now + HOME_STATUS_MAX_WAIT_MS,
    targets,
    ...(unlisted.length ? { unlisted } : {}),
    // Nobody to wait for: this answer is the whole update, so none is mailed.
    ...(asking === 0 ? { closedAt: new Date(now).toISOString() } : {}),
  };
  // The reads above took time. The very turn that asked must still be running:
  // a newer prompt may want something else, or show other machines.
  const current = await main();
  if (!current || !isUserTurn(current)) return refuse(onlyUser);
  if (turnOf(current) !== askingTurn)
    return refuse("The user's turn that asked has ended and a newer one is running.");
  const admission = storage.homeStatusRounds.admitHomeStatusRound(round);
  if (admission.outcome === "conflict") return reused();
  if (admission.outcome === "too-many-open")
    return refuse(
      "Too many status questions are still waiting for replies. Read them with get_status_update.",
    );
  if (!("round" in admission)) return refuse("The question could not be recorded.");
  await homeStatus.advance();
  const latest = storage.homeStatusRounds.getHomeStatusRound(admission.round.id) ?? admission.round;
  return {
    ...roundView(latest),
    ...(admission.outcome === "replayed" ? { replayed: true } : {}),
    message: latest.closedAt
      ? "No coordinator could be asked. This is the complete answer; no update will follow."
      : `Questions are being sent. One combined update arrives here when everyone has replied, or about ${HOME_STATUS_WAIT_MS / 60_000} minutes after the last one was asked. Tell the user who was asked and who was not, then finish your turn. Do not poll or ask again.`,
  };
}

/** Runs on the project's machine: its main coordinator's one reply. */
async function answer(
  input: ArgsOf<typeof answerHomeStatusQuestionCommand>,
  context: CommandContext,
) {
  const { nodes, storage, nodeCoordination } = context;
  const { projectId, messageId, body } = input;
  if (!nodes) throw new Error("Status replies are unavailable.");
  if (!validStatusReply(body))
    throw new Error(
      `A status reply must be 1 byte to ${HOME_STATUS_REPLY_MAX_BYTES / 1024} KiB. Nothing was sent; shorten it and retry.`,
    );
  const original = await originalRequest(context, projectId, messageId, input, {
    reporting: true,
    source: "home-status-question",
  });
  const { controllerId, delegationId: questionId, environmentId, tabId } = original;
  const settings = normalizeAgentMessagingSettings(
    (await storage.loadConfig()).global.agentMessaging,
  );
  if (!settings.enabled) throw new Error("Agent Mail disabled");
  const report = {
    projectId,
    delegationId: questionId,
    originalMessageId: messageId,
    reportId: questionId,
    status: "completed" as const,
    reporter: {
      coordinatorId: input.coordinatorId,
      conversationId: input.conversationId,
      mailboxIncarnationId: input.mailboxIncarnationId,
    },
  };
  const self = await nodes.selfIdentity();
  let placement: string;
  if (self === controllerId) {
    const { late } = await receiveHomeStatusReply(storage, self, report, body);
    placement = late ? "received-late" : "received";
    await context.homeStatus?.advance();
  } else {
    if (!nodeCoordination || !nodes.listControllers().some((c) => c.controllerId === controllerId))
      throw new Error("Original command node is not attached");
    await nodeCoordination.leafMail.enqueue(controllerId, {
      requestId: "status-reply-" + actionHash({ questionId }),
      fromEnvironmentId: environmentId,
      fromTabId: tabId,
      fromCoordinator: true,
      allowLocalFallback: false,
      homeReport: report,
      body,
    });
    placement = "queued";
  }
  // The reply is what matters; a question left unread is only a stale inbox entry.
  await storage.ackAgentMail(environmentId, tabId, messageId).catch(() => undefined);
  return { placement };
}

export function registerHomeStatus(register: CommandRegistrar) {
  register(listWaitingOnUserCommand, listWaitingOnUser);
  register(getHomeStatusTargetsCommand, statusTargets);
  register(askHomeProjectStatusCommand, ask);
  register(deliverHomeStatusQuestionCommand, async (input, context) => {
    // Refused before any effect, so the command node can ask again once it is attached.
    if (!context.nodes?.listControllers().some((c) => c.controllerId === input.controllerId))
      return {
        questionId: input.questionId,
        projectId: input.projectId,
        outcome: "unavailable" as const,
      };
    return deliverStatusQuestion(context, input);
  });
  register(answerHomeStatusQuestionCommand, answer);
  register(getHomeStatusUpdateCommand, async (input, context) => {
    const { main } = await mainMailbox(context, ORKESTRATOR_WORKSPACE_ID, input);
    const rounds = (await context.storage.homeStatusRounds.listHomeStatusRounds())
      .filter(
        (round) =>
          round.conversationId === main.id &&
          round.mailboxIncarnationId === main.mailboxIncarnationId,
      )
      .reverse();
    const requestId = input.requestId?.trim();
    const round = requestId
      ? rounds.find((row) => row.requestId === requestId || row.aliases?.includes(requestId))
      : rounds[0];
    const requests = rounds.map((row) => ({
      requestId: row.requestId,
      askedAt: row.createdAt,
      status: row.closedAt ? "complete" : "waiting",
    }));
    return round
      ? { ...roundView(round, input.offset), requests }
      : { status: "none", message: "No status question with that ID.", requests };
  });
}
