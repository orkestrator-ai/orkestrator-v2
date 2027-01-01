import { createHash } from "node:crypto";
import { normalizeAgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorConversationRunnable,
  coordinatorMainConversation,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { ArgsOf } from "@orkestrator/protocol/contract/command";
import {
  ackHomeProjectUpdateCommand,
  answerHomeProjectQuestionCommand,
  deliverHomeProjectAnswerCommand,
  listHomeProjectWorkCommand,
  nodeMailClient,
  reportHomeProjectWorkCommand,
} from "@orkestrator/protocol/contract/domains/node-mail";
import { isBackendId } from "@orkestrator/protocol/federation";
import { actionHash, projectMatchesDirectoryKey } from "../coordinator/index.js";
import {
  HomeReportPendingError,
  receiveHomeReport,
  routedDomainApi,
  validMailBody,
} from "../nodes/index.js";
import type { CommandContext } from "./context.js";
import { handoffStatus } from "./registry-home-delegation.js";
import { userTurnActive } from "./user-turn.js";
import type { CommandRegistrar } from "./registry-types.js";

export type Scope = { coordinatorId: string; conversationId: string; mailboxIncarnationId: string };

/** How long a local report waits for its own handoff to finish being confirmed. */
const HANDOFF_WAIT_MS = 30_000;
const DELIVERED = ["stored", "pending-inject", "inject-held", "injected"];

const fingerprint = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");

export async function mainMailbox(context: CommandContext, projectId: string, scope?: Scope) {
  const workspace = await context.storage.coordinators.getCoordinatorWorkspace(projectId);
  const main = workspace && coordinatorMainConversation(workspace);
  if (
    !workspace ||
    !main ||
    !coordinatorConversationRunnable(workspace, main) ||
    (scope &&
      (workspace.id !== scope.coordinatorId ||
        main.id !== scope.conversationId ||
        main.mailboxIncarnationId !== scope.mailboxIncarnationId))
  )
    throw new Error("Original main conversation unavailable");
  return {
    workspace,
    main,
    environmentId: coordinatorRuntimeId(workspace.id, main.id),
    tabId: main.tabId,
  };
}

export async function originalRequest(
  context: CommandContext,
  projectId: string,
  messageId: string,
  scope: Scope,
  options: { reporting?: boolean; source?: "home-delegation" | "home-status-question" } = {},
) {
  if (projectId === ORKESTRATOR_WORKSPACE_ID) throw new Error("Expected a project coordinator");
  const mailbox = await mainMailbox(context, projectId, scope);
  const original = await context.storage.getAgentMailMessage(
    mailbox.environmentId,
    mailbox.tabId,
    messageId,
  );
  if (
    original.from.kind !== "system" ||
    original.from.source !== (options.source ?? "home-delegation") ||
    original.from.projectId !== projectId ||
    !isBackendId(original.from.controllerId) ||
    original.toIncarnationId !== mailbox.main.mailboxIncarnationId ||
    original.requestId !== original.from.resourceId ||
    original.discardedAt
  )
    throw new Error("Expected this coordinator's original Orkestrator request");
  const project = await context.storage.getProject(projectId);
  if (
    !project ||
    !original.from.repositoryKey ||
    !projectMatchesDirectoryKey(project, original.from.repositoryKey)
  )
    throw new Error("The original project has changed");
  if (options.reporting) {
    const inbox = await context.storage.getAgentMailMailbox(mailbox.environmentId, mailbox.tabId, {
      limit: 1,
    });
    if (inbox.descriptor.mutedOutbound) throw new Error("Coordinator outbound mail is muted");
  }
  return {
    ...mailbox,
    controllerId: original.from.controllerId,
    delegationId: original.from.resourceId,
    homeReports: original.from.homeReports === true,
  };
}

async function reportWork(
  input: ArgsOf<typeof reportHomeProjectWorkCommand>,
  context: CommandContext,
) {
  const { nodes, storage, nodeCoordination } = context;
  const { projectId, messageId, status, body } = input;
  const reportId = input.requestId.trim();
  if (!nodes || !validMailBody(body) || !reportId || reportId.length > 128)
    throw new Error("Invalid project update");
  const original = await originalRequest(context, projectId, messageId, input, {
    reporting: true,
  });
  const { controllerId, delegationId, environmentId, tabId } = original;
  // Refused before anything is queued: an older command node never collects these.
  if (!original.homeReports)
    throw new Error(
      "The Orkestrator that sent this request cannot receive project updates. Nothing was sent.",
    );
  const settings = normalizeAgentMessagingSettings(
    (await storage.loadConfig()).global.agentMessaging,
  );
  if (!settings.enabled) throw new Error("Agent Mail disabled");
  const report = {
    projectId,
    delegationId,
    originalMessageId: messageId,
    reportId,
    status,
    reporter: {
      coordinatorId: input.coordinatorId,
      conversationId: input.conversationId,
      mailboxIncarnationId: input.mailboxIncarnationId,
    },
  };
  const self = await nodes.selfIdentity();
  if (self === controllerId) {
    // The project can start reporting before the handoff that sent it the
    // request is confirmed. Wait for that rather than refuse the update.
    const deadline = Date.now() + HANDOFF_WAIT_MS;
    for (;;) {
      try {
        return {
          placement: await receiveHomeReport(storage, self, report, body, {
            sourceProjectId: projectId,
          }),
        };
      } catch (error) {
        if (!(error instanceof HomeReportPendingError) || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }
  if (!nodeCoordination || !nodes.listControllers().some((c) => c.controllerId === controllerId))
    throw new Error("Original command node is not attached");
  await nodeCoordination.leafMail.enqueue(controllerId, {
    requestId: "report-" + actionHash({ delegationId, reportId }),
    fromEnvironmentId: environmentId,
    fromTabId: tabId,
    fromCoordinator: true,
    allowLocalFallback: false,
    homeReport: report,
    body,
  });
  return { placement: "queued" };
}

/** A project's update, or a combined status update, addressed to this conversation. */
async function homeUpdate(context: CommandContext, scope: Scope, messageId: string) {
  const mailbox = await mainMailbox(context, ORKESTRATOR_WORKSPACE_ID, scope);
  const message = await context.storage.getAgentMailMessage(
    mailbox.environmentId,
    mailbox.tabId,
    messageId,
  );
  if (
    message.from.kind !== "system" ||
    (message.from.source !== "home-status-update" &&
      !(message.from.source === "home-report" && message.from.report)) ||
    message.toIncarnationId !== scope.mailboxIncarnationId ||
    message.discardedAt
  )
    throw new Error("Expected a project update in this conversation");
  return mailbox;
}

type Answer = ArgsOf<typeof deliverHomeProjectAnswerCommand>;

/**
 * Runs on the project's backend. Only the conversation that asked receives
 * the answer: once it has been replaced, the answer is "superseded" and
 * nothing is sent, even though its successor holds the original request.
 */
async function deliverAnswer(input: Answer, context: CommandContext) {
  const { controllerId, projectId, delegationId, messageId, questionId, body } = input;
  const asker = {
    coordinatorId: input.askerCoordinatorId,
    conversationId: input.askerConversationId,
    mailboxIncarnationId: input.askerIncarnationId,
  };
  if (projectId === ORKESTRATOR_WORKSPACE_ID) throw new Error("Expected a project coordinator");
  const workspace = await context.storage.coordinators.getCoordinatorWorkspace(projectId);
  const current = workspace && coordinatorMainConversation(workspace);
  if (
    workspace &&
    current &&
    (workspace.id !== asker.coordinatorId ||
      current.id !== asker.conversationId ||
      current.mailboxIncarnationId !== asker.mailboxIncarnationId)
  )
    return { delegationId, questionId, placement: "superseded" };
  const original = await originalRequest(context, projectId, messageId, asker);
  if (
    controllerId !== original.controllerId ||
    delegationId !== original.delegationId ||
    !questionId.trim() ||
    questionId.length > 128 ||
    !validMailBody(body)
  )
    throw new Error("Answer does not match the original request");
  const settings = normalizeAgentMessagingSettings(
    (await context.storage.loadConfig()).global.agentMessaging,
  );
  if (!settings.enabled || settings.paused) throw new Error("Agent Mail disabled or paused");
  // A muted inbox refuses without recording a bounce, so the same answer
  // can be retried once the user unmutes it.
  const sent = await context.storage.sendAgentMail(
    {
      kind: "system",
      source: "home-answer",
      projectId,
      resourceId: delegationId,
      recipientIncarnation: original.main.mailboxIncarnationId,
    },
    {
      requestId: questionId,
      toEnvironmentId: original.environmentId,
      toTabId: original.tabId,
      replyToMessageId: messageId,
      subject: "Clarification from Orkestrator · " + questionId,
      body,
    },
  );
  return { delegationId, questionId, placement: sent.placement };
}

async function answerQuestion(
  input: ArgsOf<typeof answerHomeProjectQuestionCommand>,
  context: CommandContext,
) {
  const { nodes, nodePortal, storage } = context;
  const { questionId, body } = input;
  const { workspace, main } = await mainMailbox(context, ORKESTRATOR_WORKSPACE_ID, input);
  const refused = "Expected an open question in this Orkestrator conversation";
  if (!nodes || !nodePortal || !validMailBody(body) || (await nodes.status()).mode === "leaf")
    throw new Error(refused);
  // The receipt, not the home mail, holds the question's route, so an
  // acknowledged or evicted update can still be answered.
  const found = await storage.coordinators.findHomeQuestion(workspace.id, main.id, questionId);
  if (!found) throw new Error(refused);
  const delegationId = found.requestId;
  const asked = fingerprint(body);
  // Serialized with this task's reports, so a terminal report and an answer
  // cannot both act on the same open question.
  return storage.coordinators.withHomeReport(delegationId, async () => {
    const receipt = await storage.coordinators.getCompletedCoordinatorActionReceipt(
      workspace.id,
      delegationId,
    );
    const previous = receipt?.homeWork?.answered?.find((a) => a.id === questionId);
    if (previous) {
      // A lost reply is confirmed by an identical retry; a different answer is not sent.
      if (previous.placement !== "superseded" && previous.fingerprint !== asked)
        throw new Error("This question was already answered differently. Nothing was sent.");
      return { placement: previous.placement, delegationId };
    }
    const question = receipt?.homeWork?.questions.find((q) => q.id === questionId);
    const target = receipt?.result;
    if (
      !receipt ||
      !question ||
      !target ||
      receipt.action !== "delegate-project-work" ||
      receipt.conversationId !== main.id ||
      target.mailboxIncarnationId !== main.mailboxIncarnationId ||
      !isBackendId(target.nodeId) ||
      typeof target.projectId !== "string"
    )
      throw new Error(refused);
    const { nodeId, projectId } = target;
    const controllerId = await nodes.selfIdentity();
    const settings = normalizeAgentMessagingSettings(
      (await storage.loadConfig()).global.agentMessaging,
    );
    if (!userTurnActive(context, workspace, main))
      throw new Error(
        "Refused: only a running user turn can answer a project question. Nothing was sent. Ask the user to answer in a new message here, then pass it on.",
      );
    if (!settings.enabled || settings.paused)
      throw new Error(
        "Refused: Agent Mail is disabled or paused on this machine. Nothing was sent. Retry the same answer once the user turns it on in Settings.",
      );
    const delivery: Answer = {
      controllerId,
      projectId,
      delegationId,
      messageId: question.originalMessageId,
      questionId: question.reportId,
      body,
      askerCoordinatorId: question.asker.coordinatorId,
      askerConversationId: question.asker.conversationId,
      askerIncarnationId: question.asker.mailboxIncarnationId,
    };
    const result =
      nodeId === controllerId
        ? await deliverAnswer(delivery, context)
        : await routedDomainApi(
            nodeMailClient,
            () => nodes.link(nodeId)?.hello,
            async (command, args, envelope) => {
              const routed = await nodePortal.invokeOnNode(
                { nodeId, command, args, requestKey: questionId },
                envelope ? { envelope } : {},
              );
              if (routed.outcome !== "ok")
                throw new Error(
                  "Answer unconfirmed: the project's machine is unreachable or its inbox is muted. Retry the same answer for this question.",
                );
              return routed.result;
            },
          ).deliverHomeAnswer(delivery);
    const superseded = result?.placement === "superseded";
    if (
      result?.delegationId !== delegationId ||
      result.questionId !== question.reportId ||
      !(superseded || DELIVERED.includes(result.placement))
    )
      throw new Error("Answer delivery could not be confirmed");
    // A replaced asker closes the question: nothing was sent and no one can receive it.
    await storage.coordinators.recordHomeWork(workspace.id, delegationId, {
      kind: "answered",
      answered: {
        id: questionId,
        fingerprint: superseded ? "" : asked,
        placement: result.placement,
      },
    });
    return { placement: result.placement, delegationId };
  });
}

export function registerHomeUpdates(register: CommandRegistrar) {
  register(reportHomeProjectWorkCommand, reportWork);
  register(answerHomeProjectQuestionCommand, answerQuestion);
  register(deliverHomeProjectAnswerCommand, async (input, context) => {
    if (!context.nodes?.listControllers().some((c) => c.controllerId === input.controllerId))
      throw new Error("Original controller unavailable");
    return deliverAnswer(input, context);
  });
  register(ackHomeProjectUpdateCommand, async (input, context) => {
    const { environmentId, tabId } = await homeUpdate(context, input, input.messageId);
    await context.storage.ackAgentMail(environmentId, tabId, input.messageId);
    return { acknowledged: true };
  });
  register(listHomeProjectWorkCommand, async (input, context) => {
    const { workspace, main } = await mainMailbox(context, ORKESTRATOR_WORKSPACE_ID, input);
    const rows = (await context.storage.coordinators.homeHandoffs(workspace.id, main.id))
      .filter((r) => r.result?.mailboxIncarnationId === main.mailboxIncarnationId)
      .reverse();
    const tasks = rows
      .slice(input.offset, input.offset + 25)
      .map(({ result, homeWork, requestId }) => ({
        delegationId: requestId,
        project: result?.label,
        machine: result?.machine,
        requestId: result?.requestId,
        delivery: result && handoffStatus(result),
        // An older machine confirmed the request without offering updates.
        // A lost delivery reply leaves support unknown, so it stays outstanding.
        status: result?.rejected
          ? "failed"
          : homeWork?.questions.length
            ? "question"
            : homeWork
              ? homeWork.status
              : result?.homeReports !== true && typeof result?.messageId === "string"
                ? "untracked"
                : "outstanding",
        questionIds: homeWork?.questions.map((q) => q.id) ?? [],
        latestMessageId: homeWork?.latestMessageId,
      }));
    const next = input.offset + tasks.length;
    return { tasks, nextOffset: next < rows.length ? next : null };
  });
}
