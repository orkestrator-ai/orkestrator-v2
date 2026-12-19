import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { errorCode } from "@orkestrator/protocol/contract/ipc-error";
import { nativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import type { CommandContext } from "../commands/index.js";
import { nativeAgentJobReceiptIsActive, type NativeAgentJobCompletionAction } from "../models.js";
import { nativeAgentSessionStorageKey } from "./service-shared.js";
import { latestRequestOf } from "./request-lineage.js";
import { createHash } from "node:crypto";
import {
  nativePromptQueueKey,
  nativeTabsOfLayout,
  type NativeTabInfo,
} from "../public-api/index.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { resolvePromptBeforeBuildInstruction } from "@orkestrator/protocol/pr-prompt";

const log = createLogger("native-agent");

/**
 * Which open tab a job may resend to. `any-agent` keeps the tab's own agent and
 * model (a plain button press). `same-agent` is an explicit choice from a launch
 * dialog: it applies to that provider's conversation or to none.
 */
export type NativeAgentJobTabReuse = "any-agent" | "same-agent";

export function isNativeAgentJobTabReuse(value: unknown): value is NativeAgentJobTabReuse {
  return value === "any-agent" || value === "same-agent";
}

/** Only the automated Resolve request owns this restriction, never the tab. */
export function jobTurnOptions(
  mode: "plan" | "build",
  completionAction: NativeAgentJobCompletionAction | undefined,
) {
  return {
    mode,
    ...(completionAction === "refresh-pr-after-agent-completion" && mode === "build"
      ? { preventPlanMode: true }
      : {}),
  };
}

interface ResendInput {
  authorized?: () => Promise<boolean>;
  onDispatchStarted?: () => void;
  /** Automatic episodes retain distinct admissions even with identical prompts. */
  coalesce?: boolean;
  environmentId: string;
  requestId: string;
  completionAction: NativeAgentJobCompletionAction;
  tabReuse: NativeAgentJobTabReuse;
  agent: AgentPlatform;
  enabledAgents: readonly AgentPlatform[];
  prompt: string;
  /**
   * A shorter prompt for the conversation that ran `afterRequestId`. Any other
   * conversation never saw the instructions it refers to, so it gets `prompt`.
   */
  continuation?: { prompt: string; afterRequestId: string };
  mode: "plan" | "build";
  /** Only what the caller chose itself; an absent field keeps the tab's own value. */
  selection: { model?: string; reasoningEffort?: string; fastMode?: boolean };
}

export interface ResentJob {
  tabId: string;
  agent: AgentPlatform;
  logicalSessionKey: string;
  status: "accepted" | "unknown";
  error?: string;
  reused: true;
  /** The prompt waits behind the tab's current work instead of running now. */
  queued?: true;
  /** An identical earlier request this one follows instead of sending its own prompt. */
  dispatchRequestId?: string;
}

/** The earlier request a receipt follows, when it is not the receipt's own. */
function followed(receipt: { requestId: string; dispatchRequestId?: string }) {
  return receipt.dispatchRequestId && receipt.dispatchRequestId !== receipt.requestId
    ? { dispatchRequestId: receipt.dispatchRequestId }
    : {};
}

/** The prompts a request may carry: the full one and, when offered, the continuation. */
function candidatePrompts(input: ResendInput): string[] {
  const prompts = input.continuation ? [input.prompt, input.continuation.prompt] : [input.prompt];
  if (input.completionAction !== "refresh-pr-after-agent-completion") return prompts;
  // A Resolve receipt written before the Build instruction was added holds
  // the older text's fingerprint. Only that exact rendering of the same
  // target, mode and selection matches; any other input still conflicts.
  return prompts.flatMap((prompt) => {
    const earlier = resolvePromptBeforeBuildInstruction(prompt);
    return earlier === undefined ? [prompt] : [prompt, earlier];
  });
}

/** Whether `session` is the conversation the continuation prompt was written for. */
function continuesIn(
  input: ResendInput,
  session: Parameters<typeof latestRequestOf>[0] | null | undefined,
): boolean {
  return !!input.continuation && !!session
    ? latestRequestOf(session, input.continuation.afterRequestId) !== undefined
    : false;
}

/**
 * The candidate whose conversation was used last; a tab with no session ranks
 * below any other. A tab with ambiguous work outranks every other, then the
 * tab holding the continuation's previous request.
 */
async function mostRecentJobTab(
  context: CommandContext,
  input: ResendInput,
): Promise<NativeTabInfo | null> {
  const tabs = nativeTabsOfLayout(await context.storage.getPaneLayout(input.environmentId)).filter(
    (tab) =>
      tab.jobCompletionAction === input.completionAction &&
      input.enabledAgents.includes(tab.agent) &&
      (input.tabReuse === "any-agent" || tab.agent === input.agent),
  );
  let latest: { tab: NativeTabInfo; updatedAt: string } | null = null;
  let pending: NativeTabInfo | null = null;
  let continuing: { tab: NativeTabInfo; updatedAt: string } | null = null;
  const fingerprints = candidatePrompts(input).map((prompt) =>
    jobPromptFingerprint(prompt, input.mode),
  );
  for (const tab of tabs) {
    const session = await context.storage.getNativeAgentSession(
      nativeAgentSessionStorageKey(
        input.environmentId,
        tab.agent,
        nativeTabLogicalSessionKey(input.environmentId, tab.tabId),
      ),
    );
    if (session?.pendingDispatch || session?.pendingSteer) pending ??= tab;
    const queue = await context.storage.getPromptQueue(
      nativePromptQueueKey(tab.agent, nativeTabLogicalSessionKey(input.environmentId, tab.tabId)),
    );
    if (
      queue?.jobReceipts?.some(
        (receipt) =>
          receipt.status === "unknown" &&
          !session?.dispatchedRequestIds?.includes(receipt.dispatchRequestId ?? receipt.requestId),
      )
    )
      pending ??= tab;
    if (
      input.tabReuse === "any-agent" &&
      queue?.jobReceipts?.some(
        (receipt) =>
          fingerprints.includes(receipt.fingerprint) &&
          nativeAgentJobReceiptIsActive(receipt, session, queue),
      )
    )
      pending ??= tab;
    const updatedAt = session?.updatedAt ?? "";
    if (!latest || updatedAt >= latest.updatedAt) latest = { tab, updatedAt };
    if (continuesIn(input, session) && (!continuing || updatedAt >= continuing.updatedAt))
      continuing = { tab, updatedAt };
  }
  return pending ?? continuing?.tab ?? latest?.tab ?? null;
}

/** Whether the provider lets an existing conversation change what the dialog chose. */
function selectionApplies(agent: AgentPlatform, selection: ResendInput["selection"]): boolean {
  const { composer } = nativeAgentCapabilities(agent);
  return (
    (selection.model === undefined || composer.model) &&
    (selection.reasoningEffort === undefined || composer.reasoning) &&
    (selection.fastMode === undefined || composer.speed)
  );
}

export function jobPromptFingerprint(
  prompt: string,
  mode: "plan" | "build",
  selection: ResendInput["selection"] = {},
): string {
  return createHash("sha256")
    .update(JSON.stringify([prompt, mode, selection]))
    .digest("hex");
}

/**
 * Send a job's prompt again in the most recent open tab that ran the same job.
 *
 * An idle tab gets the prompt now, through the same exactly-once dispatch as a
 * new launch. A busy one gets it through the durable queue, so it runs when the
 * current work ends and nothing is interrupted. Answers `null` when no prompt
 * has run and the caller should open a new tab instead. An `unknown` dispatch is
 * returned rather than falling back, because the prompt may be running.
 */
export async function resendToOpenJobTab(
  context: CommandContext,
  input: ResendInput,
): Promise<ResentJob | { status: "skipped" } | null> {
  const authorized = input.authorized ?? (async () => true);
  const coalesce = input.coalesce !== false && input.tabReuse === "any-agent";
  const nativeAgents = context.nativeAgents;
  if (!nativeAgents) return null;
  // A durable receipt outranks recency, availability and even a closed tab.
  // Once a request may have crossed the provider boundary it cannot be retargeted.
  for (const queue of await context.storage.listPromptQueues(input.environmentId)) {
    const receipt = queue.jobReceipts?.find((entry) => entry.requestId === input.requestId);
    if (!receipt) continue;
    const separator = queue.queueKey.indexOf("\0");
    const agent = queue.queueKey.slice(0, separator) as AgentPlatform;
    const logicalSessionKey = queue.queueKey.slice(separator + 1);
    // A retry under the same ID may have chosen either prompt the first time.
    const fingerprints = candidatePrompts(input).map((prompt) =>
      jobPromptFingerprint(
        prompt,
        input.mode,
        input.tabReuse === "same-agent" ? input.selection : {},
      ),
    );
    if (!fingerprints.includes(receipt.fingerprint)) throw new Error("Job request ID conflict");
    if (receipt.status === "unknown")
      await nativeAgents.promptReadiness({
        environmentId: input.environmentId,
        agent,
        logicalSessionKey,
      });
    const session = await context.storage.getNativeAgentSession(
      nativeAgentSessionStorageKey(input.environmentId, agent, logicalSessionKey),
    );
    const status = session?.dispatchedRequestIds?.includes(
      receipt.dispatchRequestId ?? receipt.requestId,
    )
      ? "accepted"
      : receipt.status;
    if (status !== receipt.status)
      await context.storage.settleNativeAgentJobRequest(
        queue.queueKey,
        receipt.dispatchRequestId ?? receipt.requestId,
        status,
      );
    return {
      tabId: logicalSessionKey.slice(`env-${input.environmentId}:`.length),
      agent,
      logicalSessionKey,
      reused: true,
      status,
      ...(receipt.queued ? { queued: true } : {}),
      ...followed(receipt),
    };
  }
  const tab = await mostRecentJobTab(context, input);
  if (!tab) return null;
  const selection = input.tabReuse === "same-agent" ? input.selection : {};
  if (!selectionApplies(tab.agent, selection)) return null;

  const logicalSessionKey = nativeTabLogicalSessionKey(input.environmentId, tab.tabId);
  const session = { environmentId: input.environmentId, agent: tab.agent, logicalSessionKey };
  const readiness = await nativeAgents.promptReadiness(session);
  const persisted = await context.storage.getNativeAgentSession(
    nativeAgentSessionStorageKey(input.environmentId, tab.agent, logicalSessionKey),
  );
  // Settle the prompt once the conversation is known: only the one that ran
  // the previous attempt holds the instructions a continuation resumes.
  if (input.continuation) {
    const prompt = continuesIn(input, persisted) ? input.continuation.prompt : input.prompt;
    input = { ...input, prompt, continuation: undefined };
  }
  const queueKey = nativePromptQueueKey(tab.agent, logicalSessionKey);
  const queue = await context.storage.getPromptQueue(queueKey);
  const ambiguous =
    persisted?.pendingDispatch ||
    persisted?.pendingSteer ||
    queue?.jobReceipts?.some(
      (receipt) =>
        receipt.status === "unknown" &&
        !persisted?.dispatchedRequestIds?.includes(receipt.dispatchRequestId ?? receipt.requestId),
    );
  // The continuation is settled above, so these are this prompt and, for a
  // Resolve, its rendering before the Build instruction.
  const prompts = candidatePrompts(input);
  const unselected = prompts.map((prompt) => jobPromptFingerprint(prompt, input.mode));
  const activeReceipt =
    coalesce &&
    queue?.jobReceipts?.find(
      (receipt) =>
        unselected.includes(receipt.fingerprint) &&
        nativeAgentJobReceiptIsActive(receipt, persisted, queue),
    );
  if (readiness === "unavailable" && !ambiguous && !activeReceipt) return null;
  const resent = { tabId: tab.tabId, agent: tab.agent, logicalSessionKey, reused: true as const };

  const fingerprint = jobPromptFingerprint(input.prompt, input.mode, selection);
  const turnOptions = jobTurnOptions(input.mode, input.completionAction);
  const queuedMessage = {
    id: input.requestId,
    requestId: input.requestId,
    text: input.prompt,
    ...turnOptions,
    ...(tab.agent === "claude" ? { planModeEnabled: input.mode === "plan" } : {}),
    ...(selection.model ? { model: selection.model } : {}),
    ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    ...(typeof selection.fastMode === "boolean" ? { fastMode: selection.fastMode } : {}),
  };
  if (!(await authorized())) return { status: "skipped" };
  if (ambiguous) {
    const selected = prompts.map((prompt) => jobPromptFingerprint(prompt, input.mode, selection));
    const matching =
      coalesce && queue?.jobReceipts?.find((receipt) => selected.includes(receipt.fingerprint));
    const pendingMatches =
      coalesce &&
      prompts.some(
        (prompt) =>
          persisted?.pendingDispatch?.prompt === prompt || persisted?.pendingSteer?.text === prompt,
      );
    const dispatchRequestId = matching
      ? (matching.dispatchRequestId ?? matching.requestId)
      : pendingMatches
        ? (persisted?.pendingDispatch?.requestId ?? persisted?.pendingSteer?.requestId)
        : undefined;
    // Identical presses follow the original ambiguous admission. Distinct
    // choices wait durably on that same tab until its admission is settled.
    const queued = !dispatchRequestId || (matching && matching.queued);
    await context.storage.reserveNativeAgentJobRequest(
      queueKey,
      input.environmentId,
      {
        requestId: input.requestId,
        fingerprint,
        status: dispatchRequestId ? "unknown" : "accepted",
        ...(dispatchRequestId ? { dispatchRequestId } : {}),
        ...(queued ? { queued: true } : {}),
      },
      dispatchRequestId ? undefined : queuedMessage,
    );
    if (queued) {
      try {
        nativeAgents.notifyPromptQueueChanged?.(queueKey);
      } catch {
        /* Periodic sweep recovers missed wake-ups. */
      }
    }
    return {
      ...resent,
      status: dispatchRequestId ? "unknown" : "accepted",
      ...(queued ? { queued: true } : {}),
      ...(dispatchRequestId ? followed({ requestId: input.requestId, dispatchRequestId }) : {}),
    };
  }

  if (readiness === "unavailable" && activeReceipt) {
    const receipt = await context.storage.reserveNativeAgentJobRequest(
      queueKey,
      input.environmentId,
      {
        requestId: input.requestId,
        fingerprint,
        status: activeReceipt.status,
      },
      undefined,
      true,
    );
    return {
      ...resent,
      status: receipt.status,
      ...(receipt.queued ? { queued: true } : {}),
      ...followed(receipt),
    };
  }

  if (readiness === "idle") {
    const receipt = await context.storage.reserveNativeAgentJobRequest(
      queueKey,
      input.environmentId,
      {
        requestId: input.requestId,
        fingerprint,
        status: "unknown",
      },
      undefined,
      coalesce,
    );
    if (receipt.dispatchRequestId && receipt.dispatchRequestId !== input.requestId) {
      return {
        ...resent,
        status: receipt.status,
        ...(receipt.queued ? { queued: true } : {}),
        ...followed(receipt),
      };
    }
    if (!(await authorized())) {
      await context.storage.settleNativeAgentJobRequest(queueKey, input.requestId, "rejected");
      return { status: "skipped" };
    }
    input.onDispatchStarted?.();
    const outcome = await nativeAgents.dispatchIntent({
      ...session,
      origin: "interactive-native",
      prompt: input.prompt,
      requestId: input.requestId,
      ...turnOptions,
      ...(selection.model ? { model: selection.model, modelSource: "explicit" as const } : {}),
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      ...(typeof selection.fastMode === "boolean" ? { fastMode: selection.fastMode } : {}),
    });
    await context.storage.settleNativeAgentJobRequest(queueKey, input.requestId, outcome.outcome);
    if (outcome.outcome === "rejected") return null;
    return outcome.outcome === "unknown"
      ? { ...resent, status: "unknown", ...(outcome.error ? { error: outcome.error } : {}) }
      : { ...resent, status: "accepted" };
  }

  let queuedReceipt;
  try {
    queuedReceipt = await context.storage.reserveNativeAgentJobRequest(
      queueKey,
      input.environmentId,
      {
        requestId: input.requestId,
        fingerprint,
        status: "accepted",
        queued: true,
      },
      queuedMessage,
      coalesce,
    );
  } catch (error) {
    if (errorCode(error) === "native-job-receipt-capacity") throw error;
    log.warn("job.resend-queue-failed", {
      environmentId: input.environmentId,
      error: formatLogError(error, { message: false }),
    });
    // A write may have committed before a notification or connection failed.
    // Fall back only after a durable read proves there is no published request.
    const receipt = (await context.storage.getPromptQueue(queueKey))?.jobReceipts?.find(
      (entry) => entry.requestId === input.requestId,
    );
    if (receipt)
      return { ...resent, status: receipt.status, ...(receipt.queued ? { queued: true } : {}) };
    return null;
  }
  try {
    nativeAgents.notifyPromptQueueChanged?.(queueKey);
  } catch {
    // The drainer's periodic sweep is the safety net for a missed wake-up.
  }
  return {
    ...resent,
    status: queuedReceipt.status,
    ...(queuedReceipt.queued ? { queued: true } : {}),
    ...followed(queuedReceipt),
  };
}
