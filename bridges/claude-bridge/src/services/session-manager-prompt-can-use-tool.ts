import { coordinatorWorkOffer } from "@orkestrator/protocol/coordinator";
import { readOnlyRefusalRole } from "./read-only-policy.js";
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import { InteractionDeadline } from "@orkestrator/protocol/agent-interaction-deadline";
import { AGENT_INTERACTION_LIMITS } from "@orkestrator/protocol/agent-interactions";
import type { PlanApprovalRequest, QuestionInfo, QuestionRequest } from "../types/index.js";
import {
  claudeAsksForApproval,
  claudePermissionMode,
  claudeTurnPolicy,
} from "./claude-query-config.js";
import { recordClaudeToolAwaitingApproval } from "./change-evidence.js";
import { readClaudeMcpToolHints } from "./claude-mcp-tool-hints.js";
import { readableControl } from "./session-manager-catalog.js";
import { eventEmitter } from "./event-emitter.js";
import { debugLog } from "./logger.js";
import {
  PLAN_APPROVAL_TIMEOUT_MS,
  QUESTION_TIMEOUT_MS,
  type PlanApprovalResponse,
  applySessionPlanMode,
  generateMessageId,
  pendingPlanApprovals,
  pendingQuestions,
  persistSessionMetadata,
  planApprovalResolvers,
  publishSessionPlanMode,
  questionResolvers,
  setClaudePermissionMode,
} from "./session-manager-core.js";
import { canAdmitInteraction } from "./session-manager-interaction-budget.js";
import {
  interactionExpiryMessage,
  registerInteractionDeadline,
} from "./session-manager-interaction-holds.js";
import {
  claudeArtifactServerTools,
  claudeWorkflowResultCallRefusal,
  claudeWorkflowResultTools,
  isOwnClaudeWorkflowResultCall,
} from "./claude-workflow-result-tools.js";
import { abortSession } from "./session-manager-lifecycle.js";
import {
  claudeAskAutoModeUnchecked,
  claudeAskHasRuleReason,
  requestClaudeToolApproval,
} from "./session-manager-parked-interactions.js";
import type { TurnState } from "./session-manager-prompt-turn.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("bridge.claude");

function boundedPlan(content: unknown): Pick<PlanApprovalRequest, "plan" | "planTruncated"> {
  if (typeof content !== "string" || content.trim().length === 0) return {};
  const maximumLength = AGENT_INTERACTION_LIMITS.maxTextLength;
  if (content.length <= maximumLength) return { plan: content };
  return {
    plan: `${content.slice(0, Math.max(0, maximumLength - 1))}…`,
    planTruncated: true,
  };
}

type CanUseToolContext = Parameters<CanUseTool>[2];

/**
 * Run `withdraw` when the CLI withdraws the request or its process ends (the
 * signal `ClaudeControlRequests` hands the callback). Answers the cleanup.
 */
function withdrawOnAbort(signal: AbortSignal | undefined, withdraw: () => void): () => void {
  if (!signal) return () => {};
  signal.addEventListener("abort", withdraw, { once: true });
  return () => signal.removeEventListener("abort", withdraw);
}

/** AskUserQuestion: park a question card and answer the SDK with the user's answers. */
async function askUserQuestion(
  turn: TurnState,
  input: Record<string, unknown>,
  permissionContext: CanUseToolContext,
): ReturnType<CanUseTool> {
  const { sessionId } = turn;
  const questions: QuestionInfo[] = Array.isArray(input.questions) ? input.questions : [];
  const questionTexts = questions.map((question) => question.question);
  if (new Set(questionTexts).size !== questionTexts.length) {
    // The Agent SDK answer contract is Record<questionText, string>.
    // Duplicate text cannot be represented without silently
    // overwriting one answer, so fail closed and let Claude ask again
    // with distinct wording.
    return {
      behavior: "deny" as const,
      message:
        "AskUserQuestion contains duplicate question text. Ask the questions again with distinct wording.",
    };
  }
  // Create a question request and wait for user answer
  // The SDK request id survives transport reinitialization. Reusing it
  // keeps a redelivered question attached to the same UI interaction.
  const questionId = permissionContext?.requestId || generateMessageId();
  const requestedAt = Date.now();
  const questionRequest: QuestionRequest = {
    id: questionId,
    sessionId,
    questions,
    toolUseId: permissionContext?.toolUseID ?? questionId,
    requestedAt,
    expiresAt: requestedAt + QUESTION_TIMEOUT_MS,
  };

  if (permissionContext?.signal?.aborted) {
    return { behavior: "deny", message: "The question was withdrawn" };
  }
  if (!canAdmitInteraction(questionRequest, "questions")) {
    return {
      behavior: "deny",
      message: "Too many pending interactions. Answer an existing request first.",
    };
  }
  // The deadline the user may pause. Registered before the question is
  // announced, so the first read already carries its hold state.
  let rejectOnExpiry!: (error: Error) => void;
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectOnExpiry = reject;
  });
  const deadline: InteractionDeadline = new InteractionDeadline({
    requestedAt,
    windowMs: QUESTION_TIMEOUT_MS,
    onExpire: () => rejectOnExpiry(new Error(interactionExpiryMessage("Question", deadline))),
  });
  const releaseDeadline = registerInteractionDeadline("questions", questionRequest, deadline);

  // Store the question
  pendingQuestions.set(questionId, questionRequest);

  // Emit event so frontend knows to show the question
  eventEmitter.emit({
    type: "question.asked",
    sessionId,
    data: questionRequest,
  });

  // Wait for answer with a Promise that can be resolved externally
  const answerPromise = new Promise<Record<string, string>>((resolve, reject) => {
    questionResolvers.set(questionId, { resolve, reject });
  });
  const stopWithdrawal = withdrawOnAbort(permissionContext?.signal, () => {
    // Taken down at once: an answer in the tick before this waiter resumes
    // would otherwise look accepted for a request the CLI no longer holds.
    if (pendingQuestions.get(questionId) !== questionRequest) return;
    const resolver = questionResolvers.get(questionId);
    pendingQuestions.delete(questionId);
    questionResolvers.delete(questionId);
    eventEmitter.emit({
      type: "question.answered",
      sessionId,
      data: { requestId: questionId, cancelled: true },
    });
    resolver?.reject(new Error("The question was withdrawn"));
  });

  try {
    const answers = await Promise.race([answerPromise, timeoutPromise]);
    log.info("question.answers-received", { questionId, answerCount: Object.keys(answers).length });

    // Return the answers to the SDK
    return {
      behavior: "allow" as const,
      updatedInput: {
        questions: input.questions,
        answers,
      },
    };
  } catch (error) {
    log.warn("question.wait-failed", { error: formatLogError(error) });
    const message = error instanceof Error ? error.message : "Question was cancelled";
    if (pendingQuestions.has(questionId)) {
      eventEmitter.emit({
        type: "question.answered",
        sessionId,
        data: { requestId: questionId, cancelled: true },
      });
    }
    return { behavior: "deny" as const, message };
  } finally {
    // Cleanup
    stopWithdrawal();
    releaseDeadline();
    if (pendingQuestions.get(questionId) === questionRequest) pendingQuestions.delete(questionId);
    questionResolvers.delete(questionId);
  }
}

/** A user can still select Plan explicitly, including while a turn is running. */
export function planToolRefusal(turn: TurnState, toolName: string): string | undefined {
  if (toolName !== "EnterPlanMode" && toolName !== "ExitPlanMode") return;
  const { session, options } = turn;
  if (session.planMode || options?.permissionMode === "plan" || options?.readOnly) return;
  // Only the current request decides. A session-wide signal (the execution
  // policy) is lost when a replacement bridge restores the session from disk,
  // and it outlives the automated request when a tab adopts the conversation,
  // so every automated Build send carries the restriction itself.
  if (options?.preventPlanMode) {
    return "Stay in Build mode for this automated task. Continue the work directly or report the specific blocker.";
  }
}

/** EnterPlanMode: the agent switched the session into plan mode itself. */
async function enterPlanMode(
  turn: TurnState,
  input: Record<string, unknown>,
): ReturnType<CanUseTool> {
  const { session, sessionId } = turn;
  debugLog("[session-manager] EnterPlanMode requested", { sessionId });

  // The agent itself switched the session into plan mode; record it
  // like a user toggle so the preference survives a restart.
  try {
    await applySessionPlanMode(session, true);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to persist plan mode";
    return {
      behavior: "deny" as const,
      message: `Plan mode could not be persisted safely: ${message}`,
    };
  }

  // Emit event so frontend knows to enter plan mode
  eventEmitter.emit({
    type: "plan.enter-requested",
    sessionId,
    data: { sessionId },
  });

  // Allow the tool to proceed
  return {
    behavior: "allow" as const,
    updatedInput: input,
  };
}

/** ExitPlanMode: wait for the user to approve or reject the plan before allowing it. */
async function requestPlanApproval(
  turn: TurnState,
  input: Record<string, unknown>,
  permissionContext: CanUseToolContext,
): ReturnType<CanUseTool> {
  const { session, sessionId } = turn;
  const runtime = turn.runtime ?? session.claudeRuntime;
  const control = runtime?.control ?? session.queryControl;
  const signal = permissionContext?.signal;
  const ownsControl = () =>
    runtime
      ? session.claudeRuntime === runtime && runtime.state === "open"
      : session.queryControl === control;
  debugLog("[session-manager] ExitPlanMode requested, waiting for user approval", {
    sessionId,
  });

  // Create a plan approval request and wait for user decision
  // Keep the provider's stable identity so a transport replay cannot
  // manufacture a second approval card for the same request.
  const approvalId = permissionContext?.requestId || generateMessageId();
  // The SDK's ExitPlanMode request is the authoritative plan. Reading
  // and replaying the preceding plan-file edits duplicated Edit
  // semantics and could drift from the bytes Claude actually asks
  // the user to approve.
  const directPlan = boundedPlan(input?.plan);
  const requestedAt = Date.now();
  const approvalRequest: PlanApprovalRequest = {
    id: approvalId,
    sessionId,
    toolUseId: permissionContext?.toolUseID ?? approvalId,
    ...directPlan,
    requestedAt,
    expiresAt: requestedAt + PLAN_APPROVAL_TIMEOUT_MS,
  };

  if (signal?.aborted) {
    return { behavior: "deny", message: "The plan approval was withdrawn" };
  }
  if (!canAdmitInteraction(approvalRequest, "approvals")) {
    return {
      behavior: "deny",
      message: "Too many pending interactions. Answer an existing request first.",
    };
  }
  let rejectOnExpiry!: (error: Error) => void;
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectOnExpiry = reject;
  });
  const deadline: InteractionDeadline = new InteractionDeadline({
    requestedAt,
    windowMs: PLAN_APPROVAL_TIMEOUT_MS,
    onExpire: () => rejectOnExpiry(new Error(interactionExpiryMessage("Plan approval", deadline))),
  });
  const releaseDeadline = registerInteractionDeadline("plan-approvals", approvalRequest, deadline);

  // Store the approval request and set up the resolver BEFORE emitting,
  // so an instant response from the UI can never find a missing resolver.
  pendingPlanApprovals.set(approvalId, approvalRequest);

  const approvalPromise = new Promise<PlanApprovalResponse>((resolve, reject) => {
    planApprovalResolvers.set(approvalId, { resolve, reject });
  });
  const stopWithdrawal = withdrawOnAbort(signal, () => {
    if (pendingPlanApprovals.get(approvalId) !== approvalRequest) return;
    const resolver = planApprovalResolvers.get(approvalId);
    pendingPlanApprovals.delete(approvalId);
    planApprovalResolvers.delete(approvalId);
    eventEmitter.emit({
      type: "plan.approval-responded",
      sessionId,
      data: { requestId: approvalId, approved: false, cancelled: true },
    });
    resolver?.reject(new Error("The plan approval was withdrawn"));
  });

  // Emit event so frontend knows to show the approval UI
  eventEmitter.emit({
    type: "plan.approval-requested",
    sessionId,
    data: approvalRequest,
  });

  try {
    const response = await Promise.race([approvalPromise, timeoutPromise]);
    log.info("plan-approval.result", {
      approvalId,
      approved: response.approved,
      hasFeedback: typeof response.feedback === "string" && response.feedback.length > 0,
    });

    if (response.approved) {
      // User approved - emit exit event and allow the tool.
      // Mark `turn.planApprovedThisTurn` so the fallback described there can
      // detect the case where the SDK still fails the ExitPlanMode tool
      // (override the failure + re-prompt Claude to continue).
      // Approval ends plan mode; record it so the preference the
      // next prompt rehydrates from matches what the UI shows.
      const withdrawn = "The plan approval was withdrawn";
      if (signal?.aborted || !ownsControl()) return { behavior: "deny", message: withdrawn };
      if (!control?.setPermissionMode || session.queryControl !== control) {
        return {
          behavior: "deny",
          message: "Plan mode could not be exited safely: Claude permission control is unavailable",
        };
      }

      const approvalStillActive = () =>
        !signal?.aborted && ownsControl() && session.queryControl === control;
      let persistedExit = false;
      try {
        // The CLI answers with the mode now in effect (Agent SDK 0.3.335);
        // one still in plan mode has not left it, whatever was asked.
        const effectiveMode = await setClaudePermissionMode(
          control,
          claudePermissionMode(
            claudeTurnPolicy(session.executionPolicy, turn.options?.readOnly),
            turn.options?.approvalMode,
          ),
        );
        if (effectiveMode === "plan") throw new Error("Claude stayed in plan mode");
        if (!approvalStillActive()) throw new Error(withdrawn);
        await persistSessionMetadata(session, false);
        persistedExit = true;
        if (!approvalStillActive()) throw new Error(withdrawn);
      } catch (error) {
        // A rejected control request may already have reached the CLI. Restore
        // plan mode, or stop the runtime if that boundary cannot be confirmed.
        try {
          if (ownsControl()) await control.setPermissionMode("plan");
        } catch {
          if (ownsControl()) abortSession(sessionId);
        }
        if (persistedExit) await persistSessionMetadata(session);
        if (!approvalStillActive()) return { behavior: "deny", message: withdrawn };
        const message = error instanceof Error ? error.message : "Failed to persist plan mode";
        return {
          behavior: "deny" as const,
          message: `Plan mode could not be exited safely: ${message}`,
        };
      }
      // Persistence and the last withdrawal check precede the synchronous
      // publication of the new mode.
      publishSessionPlanMode(session, false);
      turn.planApprovedThisTurn = true;
      eventEmitter.emit({
        type: "plan.exit-requested",
        sessionId,
        data: { sessionId },
      });

      return {
        behavior: "allow" as const,
        updatedInput: input,
      };
    } else {
      // User rejected - deny the tool and include feedback if provided.
      // Also capture the feedback so we can re-prompt Claude if the SDK
      // ends the turn after the denial (ExitPlanMode denial may terminate
      // the agent loop without Claude generating a revision).
      const feedbackMessage = response.feedback
        ? `User feedback: "${response.feedback}"`
        : "No specific feedback was provided.";
      const denyMessage = `User rejected the plan. ${feedbackMessage} Please revise your approach based on this feedback.`;

      // Store the raw feedback for potential re-prompt
      turn.pendingPlanRejectionFeedback = response.feedback
        ? `I've reviewed the plan and I'd like changes: ${response.feedback}\n\nPlease revise the plan based on this feedback.`
        : `I've reviewed the plan and I don't approve it as-is. Please revise your approach.`;

      return {
        behavior: "deny" as const,
        message: denyMessage,
      };
    }
  } catch (error) {
    log.warn("plan-approval.wait-failed", { error: formatLogError(error) });
    const errorMessage = error instanceof Error ? error.message : "Plan approval was cancelled";
    if (pendingPlanApprovals.has(approvalId)) {
      eventEmitter.emit({
        type: "plan.approval-responded",
        sessionId,
        data: {
          requestId: approvalId,
          approved: false,
          cancelled: true,
        },
      });
    }
    // If error (e.g., timeout or dismissed), deny the tool use
    return { behavior: "deny" as const, message: errorMessage };
  } finally {
    // Cleanup
    stopWithdrawal();
    releaseDeadline();
    if (pendingPlanApprovals.get(approvalId) === approvalRequest) {
      pendingPlanApprovals.delete(approvalId);
    }
    planApprovalResolvers.delete(approvalId);
  }
}

export async function turnCanUseTool(
  turn: TurnState,
  toolName: string,
  input: Record<string, unknown>,
  permissionContext: CanUseToolContext,
): ReturnType<CanUseTool> {
  const { session, sessionId } = turn;
  if (toolName === "AskUserQuestion") return askUserQuestion(turn, input, permissionContext);
  const refusal = planToolRefusal(turn, toolName);
  if (refusal) return { behavior: "deny", message: refusal };
  if (toolName === "EnterPlanMode") return enterPlanMode(turn, input);
  if (toolName === "ExitPlanMode") return requestPlanApproval(turn, input, permissionContext);

  // An `ask` policy or an asking approval mode means the user decides, and a
  // `deny` policy refuses anything outside its allow list. Questions and plan
  // approvals are handled above, so a denying session can still ask the user.
  // Otherwise the mode already chose not to ask, so a tool that still reaches
  // here runs.
  // The turn's declared attempt holds its result tools to their own keys
  // (the PreToolUse hook already refused such a call; this covers a caller
  // that reaches here another way).
  const workflowResultTurn = turn.options?.workflowResultTurn;
  const workflowResultRefusal = claudeWorkflowResultCallRefusal(
    workflowResultTurn,
    toolName,
    input,
  );
  if (workflowResultRefusal) return { behavior: "deny" as const, message: workflowResultRefusal };
  // The runtime rule reason overrides auto-approval, including the injected
  // tool exemption. Documented markers still classify cards once parked.
  const hasRuleReason = claudeAskHasRuleReason(permissionContext);
  // An unchecked Auto mode call also requires a person, including workflow tools.
  const needsPerson = hasRuleReason || claudeAskAutoModeUnchecked(permissionContext);
  const toolDenied = session.executionPolicy?.toolPolicy?.deny?.includes(toolName);
  const refusalMessage = (message: string) =>
    readOnlyRefusalRole(session.executionPolicy, turn.options?.readOnly === true) === "coordinator"
      ? `${message} ${coordinatorWorkOffer(process.env)}`
      : message;
  if (needsPerson && toolDenied) {
    return {
      behavior: "deny",
      message: refusalMessage(`${toolName} is denied by this session's tool policy.`),
    };
  }
  if (
    !needsPerson &&
    !toolDenied &&
    (claudeWorkflowResultTools(turn.mcpServerNames).includes(toolName) ||
      isOwnClaudeWorkflowResultCall(turn.mcpServerNames, workflowResultTurn, toolName, input) ||
      claudeArtifactServerTools(turn.mcpServerNames).includes(toolName))
  ) {
    return { behavior: "allow", updatedInput: input };
  }
  const turnPolicy = claudeTurnPolicy(session.executionPolicy, turn.options?.readOnly);
  const approvals = turnPolicy?.approvals;
  // The user's own ask rule wants a person even where this session would
  // otherwise allow the call (approvals off, `bypassPermissions`): the CLI
  // still hands such a call to this callback, and allowing it here would
  // silently override the rule. So does a call auto mode could not check:
  // allowing it here would run it with no check at all. A `deny` policy
  // still refuses both below.
  if (claudeAsksForApproval(turnPolicy, turn.options) || (approvals !== "deny" && needsPerson)) {
    recordClaudeToolAwaitingApproval(sessionId, permissionContext?.toolUseID, toolName, input);
    // The CLI is waiting on this answer and still serves its status read, the
    // only place an MCP tool's annotations reach the bridge.
    const toolHints = await readClaudeMcpToolHints(
      readableControl(session),
      permissionContext?.mcpServer?.name,
      toolName,
    );
    return requestClaudeToolApproval(sessionId, toolName, input, permissionContext, toolHints);
  }
  if (approvals === "deny") {
    return {
      behavior: "deny" as const,
      message: refusalMessage(
        `${toolName} is not allowed: this session's policy denies approvals.`,
      ),
    };
  }

  // Allow this invocation only. SDK permission suggestions are durable
  // policy updates and belong behind an explicit "always allow" choice;
  // this host does not currently present one, so returning suggestions
  // here would silently widen permissions after an allow-once decision.
  return {
    behavior: "allow" as const,
    updatedInput: input,
  };
}
