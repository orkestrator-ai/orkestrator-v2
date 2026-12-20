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
import { receiveHomeReport, validMailBody, routedDomainApi } from "../nodes/index.js";
import type { CommandContext } from "./context.js";
import { userTurnActive } from "./registry-home-delegation.js";
import type { CommandRegistrar } from "./registry-types.js";

type Scope = { coordinatorId: string; conversationId: string; mailboxIncarnationId: string };

async function mainMailbox(context: CommandContext, projectId: string, scope?: Scope) {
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

async function originalRequest(
  context: CommandContext,
  projectId: string,
  messageId: string,
  scope?: Scope,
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
    original.from.source !== "home-delegation" ||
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
  if (scope) {
    const inbox = await context.storage.getAgentMailMailbox(mailbox.environmentId, mailbox.tabId, {
      limit: 1,
    });
    if (inbox.descriptor.mutedOutbound) throw new Error("Coordinator outbound mail is muted");
  }
  return {
    ...mailbox,
    controllerId: original.from.controllerId,
    delegationId: original.from.resourceId,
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
  const original = await originalRequest(context, projectId, messageId, input);
  const { controllerId, delegationId, environmentId, tabId } = original;
  const settings = normalizeAgentMessagingSettings(
    (await storage.loadConfig()).global.agentMessaging,
  );
  if (!settings.enabled) throw new Error("Agent Mail disabled");
  const report = { projectId, delegationId, originalMessageId: messageId, reportId, status };
  const self = await nodes.selfIdentity();
  if (self === controllerId)
    return { placement: await receiveHomeReport(storage, self, report, body) };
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

async function homeUpdate(context: CommandContext, scope: Scope, messageId: string) {
  const mailbox = await mainMailbox(context, ORKESTRATOR_WORKSPACE_ID, scope);
  const message = await context.storage.getAgentMailMessage(
    mailbox.environmentId,
    mailbox.tabId,
    messageId,
  );
  if (
    message.from.kind !== "system" ||
    message.from.source !== "home-report" ||
    !message.from.report ||
    message.toIncarnationId !== scope.mailboxIncarnationId ||
    message.discardedAt
  )
    throw new Error("Expected a project update in this conversation");
  return { ...mailbox, delegationId: message.from.resourceId, report: message.from.report };
}

type Answer = ArgsOf<typeof deliverHomeProjectAnswerCommand>;
async function deliverAnswer(input: Answer, context: CommandContext) {
  const { controllerId, projectId, delegationId, messageId, questionId, body } = input;
  const original = await originalRequest(context, projectId, messageId);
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
  const { workspace, main, report, delegationId } = await homeUpdate(context, input, questionId);
  const receipt = await storage.coordinators.getCompletedCoordinatorActionReceipt(
    workspace.id,
    delegationId,
  );
  const target = receipt?.result;
  if (
    !nodes ||
    !nodePortal ||
    !validMailBody(body) ||
    report.status !== "question" ||
    receipt?.action !== "delegate-project-work" ||
    receipt.conversationId !== main.id ||
    !receipt.homeWork?.questions.includes(questionId) ||
    !target ||
    target.mailboxIncarnationId !== main.mailboxIncarnationId ||
    !isBackendId(target.nodeId) ||
    typeof target.projectId !== "string" ||
    typeof target.key !== "string" ||
    (await nodes.status()).mode === "leaf"
  )
    throw new Error("Expected an open question in this Orkestrator conversation");
  const { nodeId, projectId } = target;
  const controllerId = await nodes.selfIdentity();
  const settings = normalizeAgentMessagingSettings(
    (await storage.loadConfig()).global.agentMessaging,
  );
  if (!settings.enabled || settings.paused || !userTurnActive(context, workspace, main))
    throw new Error(
      "Only a running user turn with Agent Mail enabled can answer a project question",
    );
  const delivery: Answer = {
    controllerId,
    projectId,
    delegationId,
    messageId: report.originalMessageId,
    questionId: report.reportId,
    body,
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
              throw new Error("Answer unconfirmed. Retry the same answer for this question.");
            return routed.result;
          },
        ).deliverHomeAnswer(delivery);
  if (
    result?.delegationId !== delegationId ||
    result.questionId !== report.reportId ||
    !["stored", "pending-inject", "inject-held", "injected"].includes(result.placement)
  )
    throw new Error("Answer delivery could not be confirmed");
  await storage.coordinators.recordHomeWork(workspace.id, delegationId, questionId, "answered");
  return { placement: result.placement, delegationId };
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
        delivery: result?.status,
        status: result?.rejected
          ? "failed"
          : homeWork?.questions.length
            ? "question"
            : (homeWork?.status ?? "outstanding"),
        questionIds: homeWork?.questions ?? [],
        latestMessageId: homeWork?.latestMessageId,
      }));
    const next = input.offset + tasks.length;
    return { tasks, nextOffset: next < rows.length ? next : null };
  });
}
