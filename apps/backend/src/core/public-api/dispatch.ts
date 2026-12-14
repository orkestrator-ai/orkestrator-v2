import { unknownCommand } from "@orkestrator/protocol/contract/errors";
import { publicActionCommand } from "@orkestrator/protocol/contract/domains/public-api";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { relayController, withRelayController } from "./relay-context.js";
import {
  isPublicActionName,
  isPublicNamespace,
  isPublicRequestId,
  PUBLIC_ACTIONS,
  PUBLIC_API_SCHEMA_VERSION,
  publicErrorEnvelope,
  publicSuccessEnvelope,
  type PublicActionName,
  type PublicActionResponse,
  type PublicReceipt,
} from "@orkestrator/protocol/public-api";
import type {
  CommandContext,
  CommandHandler,
  CommandInvocation,
  CommandRegistrar,
  DefinedCommandOptions,
  RegistryDependencies,
} from "../commands/index.js";
import { boundedMessage, isPublicActionError, PublicActionError } from "./errors.js";
import {
  intentFingerprint,
  isActiveRecord,
  isPublicAuthority,
  relayedAuthority,
  requestKey,
  toReceipt,
  type PublicAuthority,
  type PublicOperationRecord,
} from "./operation-ledger.js";
import { dispatchToNode, parseRelayedAuthorityClaim } from "./node-targets.js";
import { ensureReconciler, reconcileOperation } from "./reconciler.js";
import type {
  ExecuteOutcome,
  MutationActionHandler,
  OperationHandle,
  OperationPatch,
  PublicActionContext,
  PublicActionHandler,
  ReadActionHandler,
} from "./types.js";

/**
 * The single public entrypoint. Every public action arrives as
 * `public_action {schemaVersion, action, actionVersion, input, request?}` and
 * leaves as one `PublicActionResponse` inside the legacy `{result}` gateway
 * wrapper. Domain failures are structured envelopes (HTTP 200); only a
 * malformed wrapper or a backend that is shutting down produces the legacy
 * `{error}` form.
 */

export type PublicHandlerTable = ReadonlyMap<PublicActionName, PublicActionHandler>;

const MAX_INPUT_BYTES = 1024 * 1024;
const log = createLogger("public-api");

function backendIdentity(context: PublicActionContext) {
  return { installationId: context.installationId, generation: context.generation };
}

function withBackend(
  response: PublicActionResponse,
  context: PublicActionContext,
): PublicActionResponse {
  return { ...response, backend: backendIdentity(context) };
}

function withBackendIdentity(
  response: PublicActionResponse,
  backend: { installationId: string; generation: string },
): PublicActionResponse {
  return { ...response, backend };
}

function errorResponse(
  action: string,
  error: unknown,
  receipt?: PublicReceipt,
): PublicActionResponse {
  if (isPublicActionError(error)) {
    return publicErrorEnvelope(
      action,
      {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
        ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
      },
      receipt,
    );
  }
  // Unexpected failures are reported without classifying their prose.
  return publicErrorEnvelope(
    action,
    { code: "internal-error", message: boundedMessage(error) },
    receipt,
  );
}

/**
 * In-process authority of a `public_action` call. A symbol key cannot cross
 * the gateway's JSON boundary, so only backend code (Control MCP, dispatching
 * for one of its credentials) can set it; every other caller is the operator.
 */
export const PUBLIC_ACTION_AUTHORITY: unique symbol = Symbol("orkestrator.public-action-authority");

export function withPublicAuthority(
  request: Record<string, unknown>,
  authority: PublicAuthority,
): Record<string, unknown> {
  return Object.assign({ ...request }, { [PUBLIC_ACTION_AUTHORITY]: authority });
}

function authorityOf(args: Record<string, unknown>): PublicAuthority {
  const authority = (args as { [PUBLIC_ACTION_AUTHORITY]?: unknown })[PUBLIC_ACTION_AUTHORITY];
  if (authority === undefined) return "operator";
  if (!isPublicAuthority(authority)) throw new Error("public_action authority is invalid");
  return authority;
}

export function createPublicActionContext(
  command: CommandContext,
  dependencies: RegistryDependencies,
  identity: { installationId: string; generation: string },
  authority: PublicAuthority = "operator",
): PublicActionContext {
  return {
    command,
    dependencies,
    authority,
    installationId: identity.installationId,
    generation: identity.generation,
    now: () => Date.now(),
    invoke: async <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
      const handler = dependencies.commands.get(name);
      if (!handler) throw unknownCommand(name);
      return (await handler(args, command)) as T;
    },
  };
}

export async function dispatchPublicAction(
  table: PublicHandlerTable,
  raw: Record<string, unknown>,
  context: PublicActionContext,
): Promise<PublicActionResponse> {
  const actionName = typeof raw.action === "string" ? raw.action.slice(0, 100) : "unknown";
  if (raw.schemaVersion !== PUBLIC_API_SCHEMA_VERSION) {
    return withBackend(
      errorResponse(
        actionName,
        new PublicActionError(
          "backend-incompatible",
          `This backend speaks public schema ${PUBLIC_API_SCHEMA_VERSION}`,
          { details: { supportedSchemaVersion: PUBLIC_API_SCHEMA_VERSION } },
        ),
      ),
      context,
    );
  }
  if (!isPublicActionName(raw.action) || !table.has(raw.action)) {
    return withBackend(
      errorResponse(
        actionName,
        new PublicActionError("unsupported", "This backend does not offer that public action"),
      ),
      context,
    );
  }
  const action = raw.action;
  const handler = table.get(action)!;
  if (raw.actionVersion !== PUBLIC_ACTIONS[action].version) {
    return withBackend(
      errorResponse(
        action,
        new PublicActionError("backend-incompatible", `${action} version mismatch`, {
          details: { supportedVersion: PUBLIC_ACTIONS[action].version },
        }),
      ),
      context,
    );
  }
  const input = raw.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return withBackend(
      errorResponse(action, new PublicActionError("invalid-input", "input must be an object")),
      context,
    );
  }
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES) {
    return withBackend(
      errorResponse(action, new PublicActionError("input-too-large", "input is too large")),
      context,
    );
  }
  try {
    if (handler.kind === "read") {
      if (raw.request !== undefined) {
        throw new PublicActionError("invalid-input", "Read actions do not take a request key");
      }
      return withBackend(
        await runRead(handler, input as Record<string, unknown>, context),
        context,
      );
    }
    return withBackend(
      await runMutation(handler, input as Record<string, unknown>, raw.request, context),
      context,
    );
  } catch (error) {
    return withBackend(errorResponse(action, error), context);
  }
}

async function runRead(
  handler: ReadActionHandler,
  input: Record<string, unknown>,
  context: PublicActionContext,
): Promise<PublicActionResponse> {
  const parsed = handler.parse(input);
  const { result, receipt } = await handler.run(parsed, context);
  return publicSuccessEnvelope(handler.action, result ?? null, receipt);
}

function parseRequestKey(value: unknown): { requestId: string; namespace?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PublicActionError("invalid-input", "Mutations require a request key");
  }
  const record = value as Record<string, unknown>;
  if (!isPublicRequestId(record.requestId)) {
    throw new PublicActionError("invalid-input", "request.requestId is invalid");
  }
  if (record.namespace !== undefined && !isPublicNamespace(record.namespace)) {
    throw new PublicActionError("invalid-input", "request.namespace is invalid");
  }
  return {
    requestId: record.requestId,
    ...(typeof record.namespace === "string" ? { namespace: record.namespace } : {}),
  };
}

/** Envelope for an operation the key already admitted. */
function replayResponse(record: PublicOperationRecord): PublicActionResponse {
  const receipt = toReceipt(record, true);
  if (record.state === "failed" || record.state === "partial" || record.state === "cancelled") {
    return publicErrorEnvelope(
      record.action,
      record.error ?? { code: "operation-failed", message: `Operation ${record.state}` },
      receipt,
    );
  }
  if (record.state === "unknown") {
    return publicErrorEnvelope(
      record.action,
      record.error ?? {
        code: record.dispatch?.state === "unknown" ? "dispatch-unknown" : "run-unknown",
        message: "The outcome of this operation is not known",
      },
      receipt,
    );
  }
  if (record.state === "interrupted") {
    return publicErrorEnvelope(
      record.action,
      record.error ?? { code: "run-interrupted", message: "The operation was interrupted" },
      receipt,
    );
  }
  if (record.state !== "succeeded" && record.result === undefined) {
    return publicErrorEnvelope(
      record.action,
      {
        code: "busy",
        message: "The operation is still in progress",
        retryable: true,
      },
      receipt,
    );
  }
  return publicSuccessEnvelope(record.action, record.result ?? {}, receipt);
}

export function operationHandle(
  record: PublicOperationRecord,
  context: PublicActionContext,
): OperationHandle {
  let current = record;
  return {
    operationId: record.operationId,
    current: () => current,
    async update(patch: OperationPatch) {
      const next = await context.command.storage.publicOperations.updatePublicOperation(
        record.operationId,
        (stored) => ({
          ...stored,
          ...patch,
          resources: { ...stored.resources, ...patch.resources },
          generation: context.generation,
          ...(patch.state && !["admitted", "running", "unknown"].includes(patch.state)
            ? { completedAt: patch.completedAt ?? new Date(context.now()).toISOString() }
            : {}),
        }),
      );
      if (next) current = next;
      return current;
    },
  };
}

/** Persist an execute outcome; returns the final record. */
async function applyOutcome(
  handle: OperationHandle,
  outcome: ExecuteOutcome,
): Promise<PublicOperationRecord> {
  if (outcome.state === "succeeded" || outcome.state === "running") {
    return handle.update({
      state: outcome.state,
      stage:
        outcome.stage ?? (outcome.state === "succeeded" ? "completed" : handle.current().stage),
      result: outcome.result,
      ...(outcome.resources ? { resources: outcome.resources } : {}),
      ...(outcome.dispatch ? { dispatch: outcome.dispatch } : {}),
      ...(outcome.execution ? { execution: outcome.execution } : {}),
    });
  }
  return handle.update({
    state: outcome.state,
    ...(outcome.stage ? { stage: outcome.stage } : {}),
    error: outcome.error,
    ...(outcome.result ? { result: outcome.result } : {}),
    ...(outcome.resources ? { resources: outcome.resources } : {}),
    ...(outcome.dispatch ? { dispatch: outcome.dispatch } : {}),
    ...(outcome.execution ? { execution: outcome.execution } : {}),
  });
}

type LedgerMutation = MutationActionHandler<any, PublicOperationRecord["action"]>;

export async function runMutation(
  handler: LedgerMutation,
  input: Record<string, unknown>,
  rawRequest: unknown,
  context: PublicActionContext,
): Promise<PublicActionResponse> {
  const request = parseRequestKey(rawRequest);
  const parsed = handler.parse(input);
  const storage = context.command.storage;
  const key = requestKey(context.authority, handler.action, parsed.scope, request.requestId);
  const fingerprint = intentFingerprint(handler.action, parsed.intent);

  async function lookup() {
    const existing = await storage.publicOperations.findPublicOperationByKey(key);
    if (existing && existing.fingerprint !== fingerprint) {
      throw new PublicActionError(
        "request-conflict",
        "This request ID was already used for a different request",
        { details: { operationId: existing.operationId, namespace: existing.namespace } },
      );
    }
    return existing;
  }

  // Fast path: an earlier admission of this key answers without re-validating
  // a target that may since have changed (e.g. a deleted environment).
  const existing = await lookup();
  if (existing) {
    if (
      existing.resolved?.workspaceLifecycle ||
      existing.action === "project.remove" ||
      existing.action === "design.launch" ||
      existing.state !== "admitted" ||
      existing.generation === context.generation ||
      // A recorded owner: reconciliation keeps it while that process runs and
      // closes it out once it is gone, rather than running it a second time
      // past another client's reservation of the same environment workflow.
      typeof existing.resolved?.ownerPid === "number"
    ) {
      return replayResponse(await reconcileOperation(existing, context));
    }
    // Prepare before changing ownership. A failed prepare leaves the old
    // generation visible to reconciliation and later same-key retries.
    const prepared = await handler.prepare(parsed.value, context);
    const claimed = await storage.publicOperations.claimStalePublicOperation(
      existing.operationId,
      context.generation,
    );
    if (!claimed) {
      const latest = await storage.publicOperations.getPublicOperation(existing.operationId);
      return replayResponse(latest.status === "found" ? latest.record : existing);
    }
    return execute(handler, prepared, claimed, context, false);
  }

  let prepared;
  try {
    prepared = await handler.prepare(parsed.value, context);
  } catch (error) {
    // Another client may have admitted this key and changed the target
    // during preparation. The receipt wins over a stale validation failure.
    const raced = await lookup();
    if (raced) return replayResponse(await reconcileOperation(raced, context));
    throw error;
  }
  const { record, replayed } = await storage.publicOperations.admitPublicOperation({
    authority: context.authority,
    action: handler.action,
    scope: parsed.scope,
    requestId: request.requestId,
    ...(request.namespace ? { namespace: request.namespace } : {}),
    requestKey: key,
    fingerprint,
    ...(prepared.resolved ? { resolved: prepared.resolved } : {}),
    ...(prepared.resources ? { resources: prepared.resources } : {}),
    generation: context.generation,
    now: context.now(),
  });
  if (replayed || record.state !== "admitted") return replayResponse(record);
  return execute(handler, prepared, record, context, false);
}

async function execute(
  handler: LedgerMutation,
  prepared: Awaited<ReturnType<MutationActionHandler["prepare"]>>,
  record: PublicOperationRecord,
  context: PublicActionContext,
  replayed: boolean,
): Promise<PublicActionResponse> {
  const handle = operationHandle(record, context);
  const running = await handle.update({
    state: "running",
    stage: "executing",
    ...(prepared.background ? { result: {} } : {}),
  });
  const execution = finishExecution(handler, prepared, handle, replayed);
  if (prepared.background) {
    void execution.catch(() => {
      log.error("outcome.record-failed", {
        action: handler.action,
        operationId: handle.operationId,
      });
    });
    return publicSuccessEnvelope(handler.action, {}, toReceipt(running, replayed));
  }
  return execution;
}

async function finishExecution(
  handler: LedgerMutation,
  prepared: Awaited<ReturnType<MutationActionHandler["prepare"]>>,
  handle: OperationHandle,
  replayed: boolean,
): Promise<PublicActionResponse> {
  let final: PublicOperationRecord;
  let warnings: string[] | undefined;
  let retryable: boolean | undefined;
  try {
    const outcome = await prepared.execute(handle);
    if (outcome.state === "succeeded" || outcome.state === "running") warnings = outcome.warnings;
    else retryable = outcome.retryable;
    final = await applyOutcome(handle, outcome);
  } catch (error) {
    const code = isPublicActionError(error) ? error.code : "operation-failed";
    const workspace = handle.current().resolved?.workspaceLifecycle;
    if (handler.action === "project.remove") {
      // The record keeps fixed text only; the cause is diagnosable from the log.
      log.warn("project-remove.failed", {
        operationId: handle.operationId,
        code,
        error: formatLogError(error),
      });
    } else if (workspace) {
      // The receipt keeps a bounded message; the full cause stays in the log.
      log.warn("environment-work.failed", {
        operationId: handle.operationId,
        kind: workspace,
        stage: handle.current().stage,
        code,
        error: formatLogError(error),
      });
    }
    final = await handle.update({
      state: "failed",
      error: {
        code,
        // A workspace failure names its stage and cause, e.g. a missing local
        // path raised while creating, so the form can say what to fix.
        message: workspace
          ? `Environment ${workspace} failed during ${handle.current().stage}: ${boundedMessage(error)}`
          : handler.action === "project.remove"
            ? "Project removal failed. Review the remaining project."
            : handler.action === "design.launch"
              ? "Design launch failed"
              : boundedMessage(error),
      },
    });
  }
  const receipt = toReceipt(final, replayed);
  if (final.state === "succeeded" || (final.state === "running" && isActiveRecord(final))) {
    return publicSuccessEnvelope(handler.action, final.result ?? {}, receipt, warnings);
  }
  const response = replayResponse(final);
  if (!response.ok && retryable !== undefined) {
    return { ...response, error: { ...response.error, retryable }, receipt };
  }
  return { ...response, receipt };
}

/** The in-process keys of one call, carried past argument decoding. */
const IN_PROCESS_KEYS = Symbol("public-action.in-process-keys");

type InProcessKeys = { readonly authority: unknown; readonly controller: unknown };
type CarryingInvocation = CommandInvocation & { readonly [IN_PROCESS_KEYS]?: InProcessKeys };

/**
 * `public_action` is a defined command (`public-api` domain), and decoding
 * builds a new arguments object, which drops symbol keys. The two the
 * dispatcher reads (the in-process authority and the node link's
 * authenticated controller, neither of which JSON can set) are moved onto the
 * invocation before decoding and put back on the decoded arguments, so only
 * backend code can still set them. A decode failure (only a critical field
 * this version does not know) is a rejection, as the `async` handler's own
 * failures are.
 */
const CARRY_IN_PROCESS_KEYS: DefinedCommandOptions = Object.freeze({
  beforeDecode:
    (run: CommandHandler): CommandHandler =>
    (args, context, invocation) => {
      const keys: InProcessKeys = {
        authority: (args as { [PUBLIC_ACTION_AUTHORITY]?: unknown })[PUBLIC_ACTION_AUTHORITY],
        controller: relayController(args),
      };
      const carried: CarryingInvocation = { ...invocation, [IN_PROCESS_KEYS]: keys };
      try {
        return run(args, context, carried);
      } catch (error) {
        return Promise.reject(error);
      }
    },
});

function withInProcessKeys(
  args: Record<string, unknown>,
  invocation: CommandInvocation | undefined,
): Record<string, unknown> {
  const keys = (invocation as CarryingInvocation | undefined)?.[IN_PROCESS_KEYS];
  let restored = args;
  if (keys?.authority !== undefined) {
    restored = Object.assign({ ...restored }, { [PUBLIC_ACTION_AUTHORITY]: keys.authority });
  }
  if (keys?.controller !== undefined) {
    restored = withRelayController(restored, keys.controller as string);
  }
  return restored;
}

export function registerPublicActionCommand(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
  table: PublicHandlerTable,
): void {
  // Lenient keys (`public-api` domain): the dispatcher answers a malformed
  // wrapper with its structured envelope, as before.
  register(
    publicActionCommand,
    async (decoded, command, invocation) => {
      const args = withInProcessKeys(decoded, invocation);
      const identity = await command.storage.previewServices.getPreviewBackendIdentity();
      const backend = {
        installationId: identity.instanceId,
        generation: command.storage.getResourceGeneration(),
      };
      let authority = authorityOf(args);
      // Backend-owned completion and restart recovery of admitted work, which
      // belongs to no single caller and so always runs as the operator.
      ensureReconciler(createPublicActionContext(command, dependencies, backend));
      const actionName = typeof args.action === "string" ? args.action.slice(0, 100) : "unknown";
      // A command node routing for one of its Control MCP credentials: the
      // operations are that credential's own here, never the operator's.
      if (args.relayedAuthority !== undefined) {
        try {
          if (authority !== "operator") {
            throw new PublicActionError("invalid-input", "relayedAuthority is invalid");
          }
          const claim = parseRelayedAuthorityClaim(
            args.relayedAuthority,
            command,
            relayController(args),
          );
          if (claim) authority = relayedAuthority(claim.controllerId, claim.authority);
        } catch (error) {
          return withBackendIdentity(errorResponse(actionName, error), backend);
        }
      }
      const { relayedAuthority: _relayed, ...request } = args;
      const local = (raw: Record<string, unknown>) =>
        dispatchPublicAction(
          table,
          raw,
          createPublicActionContext(command, dependencies, backend, authority),
        );
      if (request.node !== undefined) {
        const response = await dispatchToNode({ raw: request, command, authority, backend, local });
        return withBackendIdentity(response, backend);
      }
      return local(request);
    },
    CARRY_IN_PROCESS_KEYS,
  );
}
