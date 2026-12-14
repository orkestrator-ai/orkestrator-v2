import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";
import { randomUUID } from "node:crypto";
import * as Schema from "effect/Schema";
import { normalizeAgentPlatforms } from "@orkestrator/protocol/agent-platforms";
import { buildDesignAgentPrompt } from "@orkestrator/protocol/design-operations";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import {
  buildTabInitialPromptQueueMessage,
  tabInitialPromptRequestId,
} from "@orkestrator/protocol/tab-initial-prompt";
import {
  designGetLaunchCommand,
  designLaunchCommand,
  designRetryLinkCommand,
  DesignLaunchInputSchema,
  type DesignLaunchInput,
  type DesignLaunchProgress,
} from "@orkestrator/protocol/contract/domains/design";
import type { CommandRegistrar, CommandContext, RegistryDependencies } from "../commands/index.js";
import { createPublicActionContext, runMutation } from "./dispatch.js";
import { nativePromptQueueKey } from "./prompt-delivery.js";
import {
  operationStatus,
  requestKey,
  isActiveRecord,
  type PublicOperationRecord,
} from "./operation-ledger.js";
import { reconcileOperation, registerReconciler } from "./reconciler.js";
import type {
  MutationActionHandler,
  PublicActionContext,
  OperationHandle,
  ExecuteOutcome,
} from "./types.js";
import { processStartIdentity } from "../process-identity.js";
import type { DesignService } from "../design/index.js";

const action = "design.launch";
const scope = (id: string) => `environment:${id}`;
const failure = { code: "operation-failed", message: "Design launch failed" } as const;
const createUnknown = {
  code: "operation-failed",
  message: "Design creation outcome unknown",
} as const;
/** One wait on the create; the work carries on after it, so the launch waits again. */
const CREATE_WAIT_MS = 60_000;
/** After this long the launch records an unknown outcome and reconciliation keeps watching. */
const CREATE_OBSERVE_MS = 10 * 60_000;

/**
 * The reserved agent tab. It stays in the private `resolved` defaults until
 * compensation can no longer delete the canvas, so no other client can admit
 * work for it while a rollback is still possible.
 */
function launchTab(row: PublicOperationRecord): string | null {
  if (row.resources.tabId) return row.resources.tabId;
  return typeof row.resolved?.tabId === "string" ? row.resolved.tabId : null;
}

function progress(row: PublicOperationRecord): DesignLaunchProgress {
  const { agent } = row.resolved ?? {};
  const canvasId = typeof row.result?.canvasId === "string" ? row.result.canvasId : null;
  const actions: DesignLaunchProgress["actions"][number][] = [];
  if (isActiveRecord(row)) actions.push("refresh");
  else if (canvasId) {
    actions.push("open");
    // Once a brief was handed over (or a context-only launch reached linking), the
    // conversation exists without a link until one is recorded.
    if (
      row.resources.tabId &&
      !row.result?.linkId &&
      (row.stage === "link-session" ||
        row.stage === "queue-uncertain" ||
        Boolean(row.resources.dispatchRequestId))
    )
      actions.push("retry-link");
  }
  return {
    ...operationStatus(row),
    requestId: row.requestId,
    canvasId,
    frameId: typeof row.result?.frameId === "string" ? row.result.frameId : null,
    agent: agent === "codex" || agent === "claude" ? agent : null,
    tabId: row.resources.tabId ?? null,
    linkId: typeof row.result?.linkId === "string" ? row.result.linkId : null,
    actions,
  };
}

// Import assigns fresh identities and commits the preset and canvas in one write.
function initialDocument(input: DesignLaunchInput) {
  const mobile = input.preset === "mobile";
  return JSON.stringify({
    format: "orkdes",
    version: 1,
    id: randomUUID(),
    environmentId: input.environmentId,
    revision: 1,
    name: input.name,
    frames: [
      {
        id: randomUUID(),
        revision: 1,
        x: 0,
        y: 0,
        name: mobile ? "Mobile" : "Desktop",
        width: mobile ? 390 : 1440,
        height: mobile ? 844 : 900,
        html: '<main style="min-height:100vh;margin:0;background:#ffffff"></main>',
      },
    ],
  });
}

async function checkTarget(command: CommandContext, input: DesignLaunchInput) {
  const environment = await command.storage.getEnvironment(input.environmentId);
  if (!environment || environment.worktreeMove || !command.design)
    throw new Error("Design environment unavailable");
  if (
    input.agent &&
    !normalizeAgentPlatforms(
      (await command.storage.loadConfig()).global.enabledAgentPlatforms,
    ).includes(input.agent)
  )
    throw new Error("Design agent disabled");
  return command.design;
}

function launchLinkId(row: PublicOperationRecord) {
  return row.operationId.slice(-18);
}

async function link(design: DesignService, row: PublicOperationRecord) {
  const { canvasId, agent } = progress(row);
  const tabId = launchTab(row);
  if (!canvasId || !tabId || !agent || !row.resources.environmentId)
    throw new Error("Missing design identity");
  const linked = await design.linkSession(
    row.resources.environmentId,
    canvasId,
    {
      tabId,
      platform: agent,
      role: "design",
    },
    undefined,
    launchLinkId(row),
  );
  return { ...row.result, linkId: linked.id };
}

function queueKey(
  environmentId: string,
  tabId: string,
  agent: NonNullable<DesignLaunchInput["agent"]>,
) {
  return nativePromptQueueKey(agent, nativeTabLogicalSessionKey(environmentId, tabId));
}

async function queued(row: PublicOperationRecord, context: PublicActionContext) {
  const { agent } = progress(row);
  const tabId = launchTab(row);
  const { environmentId, dispatchRequestId } = row.resources;
  if (!environmentId || !tabId || !agent || !dispatchRequestId) return false;
  const queue = await context.command.storage.getPromptQueue(queueKey(environmentId, tabId, agent));
  if (
    [...(queue?.messages ?? []), queue?.inFlight?.message].some(
      (m) => typeof m === "object" && m !== null && "id" in m && m.id === dispatchRequestId,
    )
  )
    return true;
  const session = await context.command.storage.getNativeAgentSession(
    nativeAgentSessionStorageKey(
      environmentId,
      agent,
      nativeTabLogicalSessionKey(environmentId, tabId),
    ),
  );
  return session?.dispatchedRequestIds?.includes(dispatchRequestId) ?? false;
}

async function launch(
  input: DesignLaunchInput,
  context: PublicActionContext,
  design: DesignService,
  op: OperationHandle,
): Promise<ExecuteOutcome> {
  const { environmentId, agent, brief } = input;
  const { operationId } = op;
  await op.update({ stage: "reserve" });
  const prepared = await design.prepare(environmentId, "user", {
    input: {
      kind: "create_canvas",
      name: input.name,
      ...(input.preset === "none" ? {} : { document: initialDocument(input) }),
    },
    preconditions: {},
    correlationId: operationId,
  });
  const { canvasId, token } = prepared;
  await op.update({ stage: "create-document", result: { canvasId } });
  const observeUntil = Date.now() + CREATE_OBSERVE_MS;
  let created = await design.execute(environmentId, canvasId, token, { waitMs: CREATE_WAIT_MS });
  // A timed-out wait does not stop the create; keep observing the same token.
  while (
    (created.state === "prepared" || created.state === "executing") &&
    Date.now() < observeUntil
  )
    created = await design.execute(environmentId, canvasId, token, { waitMs: CREATE_WAIT_MS });
  if (created.state === "prepared" || created.state === "executing" || created.state === "unknown")
    // Neither committed nor refused: reconciliation settles it from the canvas record.
    return {
      state: "unknown",
      stage: "create-document",
      error: createUnknown,
      result: { canvasId },
    };
  // Any other terminal state means no canvas was committed for this launch.
  if (created.state !== "committed") return { state: "failed", error: failure, result: {} };
  const result = { canvasId, frameId: created.result?.frames[0]?.frameId ?? null };
  if (!agent) return { state: "succeeded", result };
  const tabId = launchTab(op.current())!;
  // From the hand-off on, compensation never deletes the canvas; the tab can be public.
  const tab = { tabId };
  try {
    await op.update({ stage: "prepare-agent", result });
    await checkTarget(context.command, input);
  } catch {
    // No queue hand-off has been attempted. Check ownership and revisions under the canvas lock.
    try {
      const storage = context.command.storage;
      const key = nativeTabLogicalSessionKey(environmentId, tabId);
      if (
        (await storage.getPromptQueue(queueKey(environmentId, tabId, agent))) ||
        (await storage.getNativeAgentSessionAfterMutations(
          nativeAgentSessionStorageKey(environmentId, agent, key),
        ))
      ) {
        return { state: "partial", stage: "retained", error: failure, result };
      }
      await design.runOnce(environmentId, "system", {
        canvasId,
        input: { kind: "delete_canvas" },
        preconditions: { canvasRevision: 1, launchOwner: operationId },
      });
      return { state: "failed", stage: "rolled-back", error: failure, result: {} };
    } catch {
      return { state: "partial", stage: "retained", error: failure, result };
    }
  }
  if (brief) {
    const requestId = tabInitialPromptRequestId(environmentId, tabId);
    const message = buildTabInitialPromptQueueMessage(
      agent,
      requestId,
      buildDesignAgentPrompt(canvasId, brief),
      input,
    );
    await op.update({ stage: "queue-agent", resources: { dispatchRequestId: requestId, ...tab } });
    try {
      await context.invoke("enqueue_prompt_queue_message", {
        environmentId,
        queueKey: queueKey(environmentId, tabId, agent),
        message,
      });
    } catch {
      if (!(await queued(op.current(), context).catch(() => false))) {
        // Keep a way back to the conversation even when the queue acknowledgement is ambiguous.
        return {
          state: "partial",
          stage: "queue-uncertain",
          error: failure,
          resources: tab,
          result: await link(design, op.current()).catch(() => result),
        };
      }
    }
  }
  try {
    await op.update({ stage: "link-session", resources: tab });
  } catch {
    // The brief may already be running. The outcome below records the stage and the tab.
  }
  const current = op.current();
  const linking = { ...current, resources: { ...current.resources, ...tab } };
  try {
    return { state: "succeeded", resources: tab, result: await link(design, linking) };
  } catch {
    return { state: "partial", stage: "link-session", resources: tab, error: failure, result };
  }
}

const handler: MutationActionHandler<DesignLaunchInput, typeof action> = {
  kind: "mutation",
  action,
  parse(raw) {
    const parsed = Schema.decodeUnknownSync(DesignLaunchInputSchema)(raw);
    const value = { ...parsed, name: parsed.name.trim(), brief: parsed.brief.trim() };
    if (!value.name || (!value.agent && value.brief) || (!value.brief && value.attachments.length))
      throw new Error("Invalid design launch");
    return { scope: scope(value.environmentId), value, intent: value };
  },
  async prepare(input, context) {
    const design = await checkTarget(context.command, input);
    return {
      resolved: {
        ownerPid: process.pid,
        ownerStart: processStartIdentity(process.pid),
        agent: input.agent,
        brief: Boolean(input.brief),
        ...(input.agent ? { tabId: "design-agent-" + randomUUID() } : {}),
      },
      resources: { environmentId: input.environmentId },
      execute: (op) => launch(input, context, design, op),
    };
  },
};

registerReconciler(action, async (row, context) => {
  // An unknown create is settled from the canvas record whenever it is read; anything
  // else in this generation is still owned by its running launch.
  const createPending = row.state === "unknown" && row.stage === "create-document";
  const sameGeneration = row.generation === context.generation;
  if (sameGeneration && !createPending) return null;
  const { canvasId } = progress(row);
  const reserved = launchTab(row);
  // The launch has stopped, so compensation can no longer run: expose the reserved tab.
  const tab = reserved ? { resources: { tabId: reserved } } : {};
  const tabId = reserved;
  const environmentId = row.resources.environmentId!;
  const design = context.command.design;
  const interrupted = {
    state: "interrupted",
    error: { code: "run-interrupted", message: "Design launch interrupted" },
  } as const;
  if (!canvasId) return interrupted;
  if (!design) return null;
  await design.initialize();
  const loaded = await design.load(canvasId);
  const live =
    loaded.kind === "record" &&
    loaded.record.environmentId === environmentId &&
    loaded.record.state === "live";
  if (!live) return sameGeneration ? null : { ...interrupted, result: {} };
  const record = loaded.record;
  const creation = record.receipts.find(
    (r) =>
      r.correlationId === row.operationId && r.kind === "create_canvas" && r.state === "committed",
  );
  if (createPending && sameGeneration && !creation) return null;
  const result = {
    ...row.result,
    frameId: creation?.result?.frames[0]?.frameId ?? row.result?.frameId ?? null,
  };
  if (!tabId) return creation ? { state: "succeeded", stage: "completed", result } : interrupted;
  const existing = record.sessions.find((s) => s.id === launchLinkId(row));
  if (row.stage === "queue-agent" && !(await queued(row, context)))
    return {
      ...interrupted,
      ...tab,
      stage: "queue-uncertain",
      result: { ...result, ...(existing ? { linkId: existing.id } : {}) },
    };
  if (
    row.stage === "link-session" ||
    row.stage === "queue-agent" ||
    (!row.resolved?.brief && creation)
  ) {
    return existing
      ? {
          state: "succeeded",
          stage: "completed",
          ...tab,
          result: { ...result, linkId: existing.id },
        }
      : { ...interrupted, ...tab, stage: "link-session", result };
  }
  // Stopped before the brief was handed over: the canvas is kept, nothing was sent, and
  // there is no conversation to link.
  return { ...interrupted, result };
});

export function registerDesignLaunch(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
) {
  async function owner(command: CommandContext, expected?: string) {
    const { instanceId } = await command.storage.previewServices.getPreviewBackendIdentity();
    if (expected && expected !== instanceId) throw new Error("Design backend changed");
    return createPublicActionContext(command, dependencies, {
      installationId: instanceId,
      generation: command.storage.getResourceGeneration(),
    });
  }
  async function lookup(context: PublicActionContext, environmentId: string, id: string) {
    const row = await context.command.storage.publicOperations.findPublicOperationByKey(
      requestKey(context.authority, action, scope(environmentId), id),
    );
    return row ? await reconcileOperation(row, context) : null;
  }
  register(designLaunchCommand, async ({ requestId, namespace, ...input }, command) => {
    const context = await owner(command, input.installationId);
    await runMutation(handler, input, { requestId, namespace }, context);
    const row = await lookup(context, input.environmentId, requestId);
    if (!row) throw new Error("Design receipt unavailable");
    return progress(row);
  });
  register(designGetLaunchCommand, async ({ environmentId, requestId, before }, command) => {
    const context = await owner(command);
    const ledger = command.storage.publicOperations;
    const { current: namespace } = await ledger.publicOperationNamespaces();
    const page = requestId
      ? { rows: [await lookup(context, environmentId, requestId)], more: false }
      : await ledger.operationPage(context.authority, action, scope(environmentId), before);
    const operations: DesignLaunchProgress[] = [];
    for (const row of page.rows)
      if (row) operations.push(progress(await reconcileOperation(row, context)));
    return { operations, namespace, installationId: context.installationId, more: page.more };
  });
  register(
    designRetryLinkCommand,
    async ({ environmentId, requestId, installationId, operationId }, command) => {
      const context = await owner(command, installationId);
      const row = await lookup(context, environmentId, requestId);
      if (!command.design || !row || row.operationId !== operationId)
        throw new Error("Design receipt unavailable");
      if (!progress(row).actions.includes("retry-link")) return progress(row);
      const result = await link(command.design, row);
      const updated = await command.storage.publicOperations.updatePublicOperation(
        operationId,
        (current) =>
          current.revision === row.revision
            ? {
                ...current,
                // An uncertain brief stays uncertain; any other repaired link completes the launch.
                ...(row.stage !== "queue-uncertain"
                  ? { state: "succeeded" as const, stage: "completed", error: undefined }
                  : {}),
                result,
                completedAt: new Date().toISOString(),
              }
            : null,
      );
      return progress(updated ?? (await lookup(context, environmentId, requestId)) ?? row);
    },
  );
}
