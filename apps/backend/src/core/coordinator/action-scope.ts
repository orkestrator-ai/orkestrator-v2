import type { LaunchMultiReviewActionInput } from "@orkestrator/protocol/multi-review";
import { createHash } from "node:crypto";
import {
  COORDINATOR_REQUEST_ID_REUSED_ERROR,
  coordinatorConversationRunnable,
} from "@orkestrator/protocol/coordinator";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { CoordinatorSurfaceAction } from "@orkestrator/protocol/coordinator-surfaces";
import type { CommandContext } from "../commands/index.js";

const log = createLogger("coordinator");

export function actionHash(value: unknown): string {
  const canonicalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonicalize);
    if (!item || typeof item !== "object") return item;
    const fields = item as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(fields)
        .sort()
        .flatMap((key) =>
          fields[key] === undefined ? [] : [[key, canonicalize(fields[key])] as const],
        ),
    );
  };
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex");
}

/**
 * What a coordinator environment launch's request id stands for.
 *
 * A launch that left `agent` out asked for "the default agent", not for the
 * platform that default resolved to, so its fingerprint keeps that: a retry
 * after the user changes their default still replays the original launch
 * instead of being refused as a different request (the same rule
 * `start_coordinator_build_pipeline` applies to its omitted choices).
 */
export function coordinatorLaunchIdentity(input: Record<string, unknown>, agentDefaulted: unknown) {
  if (agentDefaulted !== true) return input;
  const settings = input.agentSettings as
    { defaultAgent?: unknown; platforms?: Record<string, unknown> } | undefined;
  const agent = typeof settings?.defaultAgent === "string" ? settings.defaultAgent : "";
  return {
    ...input,
    agentSettings: { defaultAgent: "default", platform: settings?.platforms?.[agent] },
  };
}

export async function requireCoordinatorConversation(
  context: CommandContext,
  projectId: string,
  coordinatorId: string,
  conversationId: string,
): Promise<void> {
  const workspace = await context.storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
  if (
    !workspace ||
    workspace.projectId !== projectId ||
    !workspace.conversations.some(
      (item) =>
        item.id === conversationId &&
        !item.closedAt &&
        coordinatorConversationRunnable(workspace, item),
    )
  )
    throw new Error("Coordinator identity is unavailable");
}

export interface CoordinatorCaller {
  projectId: string;
  coordinatorId: string;
  conversationId: string;
}

/** The authenticated scope a coordinator command carries, revalidated against storage. */
export async function coordinatorCaller(
  scope: unknown,
  context: CommandContext,
): Promise<CoordinatorCaller> {
  if (!scope || typeof scope !== "object" || Array.isArray(scope))
    throw new Error("Coordinator scope is required");
  const value = scope as Record<string, unknown>;
  const field = (name: string) => {
    const item = value[name];
    if (typeof item !== "string" || !item.trim()) throw new Error(`Expected ${name}`);
    return item;
  };
  const caller = {
    projectId: field("projectId"),
    coordinatorId: field("coordinatorId"),
    conversationId: field("conversationId"),
  };
  await requireCoordinatorConversation(
    context,
    caller.projectId,
    caller.coordinatorId,
    caller.conversationId,
  );
  return caller;
}

/**
 * Thrown by an action's `run` when an earlier attempt under this request ID may
 * have acted and nobody could say. The receipt stays pending, so an identical
 * retry asks again. Completing it would replay the doubt for good, and
 * releasing it would let the next refusal claim that nothing was done.
 */
export class ReceiptUnsettledError extends Error {
  constructor() {
    super("An earlier attempt with this request ID is not confirmed");
  }
}

/**
 * Run one coordinator surface action at most once per `requestId`.
 *
 * The receipt is admitted before `run` has any effect. An identical retry of
 * a completed action replays its stored result with `replayed: true`; a
 * reused `requestId` with a different payload is refused. When `run` fails
 * the pending receipt is dropped (kept pending on `ReceiptUnsettledError`), so
 * the same request can be retried; every action passed here is itself safe to
 * repeat after a partial run (its tab, job or request identity derives from the
 * `requestId`, or it reattaches to what the earlier attempt left), so a crash
 * between the effect and the receipt's completion is recovered by the retry
 * rather than duplicated.
 */
export async function withCoordinatorReceipt(
  context: CommandContext,
  caller: CoordinatorCaller,
  input: { requestId: string; action: CoordinatorSurfaceAction; payload: unknown },
  run: (previous: { createdAt: string }) => Promise<Record<string, unknown>>,
  /**
   * `keepUnsaved`: when the result cannot be saved, answer it anyway and let
   * an identical retry in this backend replay it. For an action that cannot be
   * repeated once it ran (a merge); the others rely on a failed completion
   * surfacing so a retry after a restart re-runs them.
   */
  options: { keepUnsaved?: boolean } = {},
): Promise<Record<string, unknown>> {
  const requestId = input.requestId.trim();
  if (!requestId || requestId.length > 256)
    throw new Error("Expected a requestId of 1-256 characters");
  // Concurrent identical calls in this backend run once and share the answer;
  // the payload check still applies to each through `admit`.
  const key = `${caller.coordinatorId}\0${requestId}`;
  const flights = context.runtime.coordinatorRequests;
  const prior = flights.receiptAttempt(key);
  if (prior) {
    await prior.catch(() => undefined);
    return withCoordinatorReceipt(context, caller, input, run, options);
  }
  const unsaved = flights.unsavedReceipt(key);
  if (unsaved)
    return flights.trackReceiptAttempt(
      key,
      replayUnsaved(context, caller, { ...input, requestId }, key, unsaved),
    );
  return flights.trackReceiptAttempt(
    key,
    admitAndRun(context, caller, { ...input, requestId }, run, options.keepUnsaved === true),
  );
}

/** The hash a receipt stores for its action and payload, to check a replay against. */
export function coordinatorReceiptPayloadHash(input: {
  action: CoordinatorSurfaceAction;
  payload: unknown;
}): string {
  return actionHash({ action: input.action, payload: input.payload });
}

/** Replays a result whose receipt was not saved, and tries to save it again. */
async function replayUnsaved(
  context: CommandContext,
  caller: CoordinatorCaller,
  input: { requestId: string; action: CoordinatorSurfaceAction; payload: unknown },
  key: string,
  unsaved: { payloadHash: string; result: Record<string, unknown> },
): Promise<Record<string, unknown>> {
  if (unsaved.payloadHash !== coordinatorReceiptPayloadHash(input))
    throw new Error(COORDINATOR_REQUEST_ID_REUSED_ERROR);
  try {
    await context.storage.coordinators.completeCoordinatorActionReceipt(
      caller.coordinatorId,
      input.requestId,
      unsaved.result,
    );
    context.runtime.coordinatorRequests.forgetUnsavedReceipt(key);
  } catch (error) {
    log.warn("receipt.complete-failed", { action: input.action, error: formatLogError(error) });
  }
  return { ...unsaved.result, replayed: true };
}

async function admitAndRun(
  context: CommandContext,
  caller: CoordinatorCaller,
  input: { requestId: string; action: CoordinatorSurfaceAction; payload: unknown },
  run: (previous: { createdAt: string }) => Promise<Record<string, unknown>>,
  keepUnsaved: boolean,
): Promise<Record<string, unknown>> {
  const { requestId } = input;
  const { receipt, claimed } = await context.storage.coordinators.admitCoordinatorActionReceipt({
    ...caller,
    requestId,
    action: input.action,
    payloadHash: coordinatorReceiptPayloadHash(input),
  });
  if (!claimed) {
    if (receipt.state === "completed") return { ...receipt.result, replayed: true };
    throw new Error(
      "This request is still running in another backend process; retry the same requestId",
    );
  }
  let result: Record<string, unknown>;
  try {
    result = await run({ createdAt: receipt.createdAt });
  } catch (error) {
    const { coordinators } = context.storage;
    await (
      error instanceof ReceiptUnsettledError
        ? coordinators.unclaimCoordinatorActionReceipt(caller.coordinatorId, requestId)
        : coordinators.releaseCoordinatorActionReceipt(caller.coordinatorId, requestId)
    ).catch(() => undefined);
    throw error;
  }
  try {
    await context.storage.coordinators.completeCoordinatorActionReceipt(
      caller.coordinatorId,
      requestId,
      result,
    );
  } catch (error) {
    if (!keepUnsaved) throw error;
    // The action already ran: report its result rather than an error, and
    // let an identical retry here replay it (the receipt stays pending, so
    // only this backend can answer it until it restarts).
    log.warn("receipt.complete-failed", { action: input.action, error: formatLogError(error) });
    context.runtime.coordinatorRequests.rememberUnsavedReceipt(
      `${caller.coordinatorId}\0${requestId}`,
      coordinatorReceiptPayloadHash(input),
      result,
    );
  }
  return result;
}

/** Durable launch identity: the button request as the caller sent it. */
export function coordinatorMultiReviewLaunchHash(
  input: LaunchMultiReviewActionInput,
  nodeId?: string,
): string {
  return actionHash({
    action: "launch-multi-review",
    ...(nodeId === undefined ? {} : { nodeId }),
    input,
  });
}
