import { createHash } from "node:crypto";
import {
  getPromptTransferCommand,
  startPromptTransferCommand,
} from "@orkestrator/protocol/contract/domains/native-sessions";
import { isPublicRequestId, isPublicNamespace } from "@orkestrator/protocol/public-api";
import { createPublicActionContext, operationHandle } from "./dispatch.js";
import {
  operationStatus,
  requestKey,
  intentFingerprint,
  isActiveRecord,
} from "./operation-ledger.js";
import { reconcileOperation } from "./reconciler.js";
import {
  abandonedPromptTransfer,
  claimPromptTransferExecution,
} from "./prompt-transfer-executors.js";
import type { OperationHandle, PublicActionContext } from "./types.js";
import { processStartIdentity } from "../process-identity.js";
import { isRecord, transferTarget } from "../storage/index.js";
import type { CommandContext } from "../commands/index.js";
import type { CommandRegistrar, RegistryDependencies } from "../commands/index.js";

const action = "prompt.transfer";
export function registerPromptTransfers(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
) {
  async function owner(command: CommandContext, queueKey: string, environmentId: string) {
    const target = transferTarget(queueKey, environmentId);
    const { storage } = command;
    const identity = await storage.previewServices.getPreviewBackendIdentity();
    const context = createPublicActionContext(command, dependencies, {
      installationId: identity.instanceId,
      generation: storage.getResourceGeneration(),
    });
    const scope = createHash("sha256")
      .update(JSON.stringify([environmentId, queueKey]))
      .digest("hex");
    return { context, scope, target, ledger: storage.publicOperations };
  }
  register(getPromptTransferCommand, async ({ queueKey, environmentId, requestId }, command) => {
    const { context, scope, target, ledger } = await owner(command, queueKey, environmentId);
    const row =
      requestId === undefined
        ? await ledger.latestPublicOperation(context.authority, action, scope)
        : await ledger.findPublicOperationByKey(
            requestKey(context.authority, action, scope, requestId),
          );
    const current = row ? await reconcileOperation(row, context) : null;
    const queue = await command.storage.getPromptQueue(queueKey);
    const draft = await command.storage.getComposeDraft(target.draftKey);
    const resumable =
      current &&
      draft?.value &&
      typeof draft.value === "object" &&
      "operationId" in draft.value &&
      draft.value.operationId === current.operationId;
    return {
      installationId: context.installationId,
      namespace: (await ledger.publicOperationNamespaces()).current,
      queueRevision: queue?.revision ?? 0,
      draftRevision: draft?.revision ?? 0,
      operation: current
        ? {
            ...operationStatus(current),
            actions: isActiveRecord(current)
              ? ["refresh" as const]
              : current.state === "succeeded"
                ? resumable
                  ? ["resume" as const]
                  : []
                : ["review" as const],
          }
        : null,
    };
  });
  register(startPromptTransferCommand, async (args, command) => {
    const {
      queueKey,
      environmentId,
      requestId,
      namespace,
      installationId,
      interrupt,
      messageId,
      queueRevision,
      draftRevision,
    } = args;
    const { context, scope, target, ledger } = await owner(command, queueKey, environmentId);
    if (
      installationId !== context.installationId ||
      !isPublicNamespace(namespace) ||
      !isPublicRequestId(requestId) ||
      ![draftRevision, queueRevision].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      (interrupt && !target.tmux) ||
      (!interrupt && !messageId) ||
      (messageId !== null && !messageId.trim())
    )
      throw new Error("Invalid prompt transfer request");
    const key = requestKey(context.authority, action, scope, requestId);
    // Held from before admission until this request stops executing, so the
    // reconciler never settles a row that is still being worked on.
    const release = claimPromptTransferExecution(key);
    try {
      // A row this process abandoned (a stage write failed after admission)
      // would hold the scope busy: settle it for review first.
      const latest = await ledger.latestPublicOperation(context.authority, action, scope);
      if (latest && isActiveRecord(latest)) await reconcileOperation(latest, context);
      const { record, replayed } = await ledger.admitPublicOperation({
        authority: context.authority,
        action,
        scope,
        requestId,
        namespace,
        requestKey: key,
        fingerprint: intentFingerprint(action, {
          installationId,
          interrupt,
          messageId,
          queueRevision,
          draftRevision,
        }),
        generation: context.generation,
        resolved: { ownerPid: process.pid, ownerStart: processStartIdentity(process.pid) },
      });
      if (replayed) return record.operationId;
      const handle = operationHandle(record, context);
      try {
        await executeTransfer(handle, command, context, target, args);
      } catch (error) {
        // A stage write failed. Record the review state now if storage
        // allows; otherwise the reconciler does once this executor is gone.
        await handle.update(abandonedPromptTransfer(handle.current().stage)).catch(() => undefined);
        throw error;
      }
      return record.operationId;
    } finally {
      release();
    }
  });
}

type TransferArgs = {
  queueKey: string;
  environmentId: string;
  interrupt: boolean;
  messageId: string | null;
  queueRevision: number;
  draftRevision: number;
};

async function executeTransfer(
  handle: OperationHandle,
  command: CommandContext,
  context: PublicActionContext,
  target: ReturnType<typeof transferTarget>,
  { queueKey, environmentId, interrupt, messageId, queueRevision, draftRevision }: TransferArgs,
) {
  await handle.update({ state: "running", stage: "checking" });
  const queue = async () => {
    const current = await command.storage.getPromptQueue(queueKey);
    return current?.environmentId === environmentId ? current : null;
  };
  let moved = false;
  if (messageId) {
    try {
      moved = await command.storage.promptQueueEdits.transferToDraft({
        queueKey,
        environmentId,
        messageId,
        queueRevision,
        draftRevision,
        interrupt,
        operationId: handle.operationId,
      });
    } catch {
      // The head stays queued. An interrupt is still the user's to send,
      // but only while the reviewed head is still the queue's head: once it
      // has been dispatched the running turn is no longer the one reviewed.
      const head = interrupt ? (await queue())?.messages[0] : undefined;
      if (!interrupt || !isRecord(head) || head.id !== messageId) {
        await handle.update({ state: "failed", stage: "transfer-refused" });
        return;
      }
    }
    if (!moved && !interrupt) {
      await handle.update({ state: "failed", stage: "draft-occupied" });
      return;
    }
  } else if (((await queue())?.revision ?? 0) !== queueRevision) {
    // Nothing anchors an interrupt-only request but the reviewed queue. If it
    // changed, the queue may have started another turn since the review.
    await handle.update({ state: "failed", stage: "stale-review" });
    return;
  }
  if (interrupt && target.tmux) {
    await handle.update({ state: "running", stage: "interrupting", result: { moved } });
    try {
      await context.invoke("claude_tmux_interrupt", target.tmux);
    } catch {
      await handle.update({ state: "failed", stage: "interrupt-unconfirmed" });
      return;
    }
  }
  await handle.update({ state: "succeeded", stage: moved ? "draft-ready" : "interrupted" });
}
