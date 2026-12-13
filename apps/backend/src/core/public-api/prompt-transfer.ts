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
import { processStartIdentity } from "../process-identity.js";
import { transferTarget } from "../storage/index.js";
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
    const { record, replayed } = await ledger.admitPublicOperation({
      authority: context.authority,
      action,
      scope,
      requestId,
      namespace,
      requestKey: requestKey(context.authority, action, scope, requestId),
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
    await handle.update({ state: "running", stage: "checking" });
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
          operationId: record.operationId,
        });
      } catch {
        // A different head may already be running. Never send Escape in
        // response to a stale review or an unconfirmed storage write.
        await handle.update({ state: "failed", stage: "transfer-refused" });
        return record.operationId;
      }
      if (!moved && !interrupt) {
        await handle.update({ state: "failed", stage: "draft-occupied" });
        return record.operationId;
      }
    }
    if (interrupt && target.tmux) {
      await handle.update({ state: "running", stage: "interrupting", result: { moved } });
      try {
        await context.invoke("claude_tmux_interrupt", target.tmux);
      } catch {
        await handle.update({ state: "failed", stage: "interrupt-unconfirmed" });
        return record.operationId;
      }
    }
    await handle.update({ state: "succeeded", stage: moved ? "draft-ready" : "interrupted" });
    return record.operationId;
  });
}
