import type { NodeScope } from "@/lib/node-scope/node-scope";
import { backendForScope } from "@/lib/backend/scope-backend";
import {
  pendingDraftTransfers,
  adoptTransferredDraft,
  awaitComposeDraftWrites,
  composeDraftKey,
} from "./compose-draft-persistence";
import { promptQueueKey, applyPromptQueueSnapshot } from "./prompt-queue-persistence";
import { createPromptQueueSources } from "./prompt-queue-sources";
import { claudeTmuxStore, type TmuxQueuedMessage } from "@/stores/claudeTmuxStore";
import { PromptQueueActionError, composerOccupiedError } from "./prompt-queue-errors";

interface TransferredDraft<T> {
  operationId: string;
  text: string;
  attachments: T[];
  metadata?: unknown;
}
export async function transferPrompt<T>(
  scope: NodeScope,
  agent: string,
  environmentId: string,
  sessionKey: string,
  messageId: string | null,
  interrupt: boolean,
  apply: (draft: TransferredDraft<T>) => boolean,
  beforeStart?: () => Promise<void>,
  afterStart?: () => Promise<void>,
) {
  const api = backendForScope(scope);
  const key = composeDraftKey(agent, environmentId, sessionKey);
  const target = { queueKey: promptQueueKey(agent, sessionKey), environmentId };
  const pending = pendingDraftTransfers(scope);
  if (pending.has(key))
    throw new PromptQueueActionError("A prompt transfer is already in progress.");
  pending.add(key);
  try {
    await awaitComposeDraftWrites(key, scope);
    const review = await api.getPromptTransfer(target).catch(() => {
      throw new PromptQueueActionError(
        "Cannot verify a safe prompt transfer. Check the connection and update the owning machine.",
      );
    });
    if (review.operation?.actions.includes("refresh"))
      throw new PromptQueueActionError("A prompt transfer is already in progress.");
    await beforeStart?.();
    const requestId = crypto.randomUUID();
    const { installationId, namespace, queueRevision, draftRevision } = review;
    // Read by the original key even when the acknowledgement was lost. Never repeat an interrupt.
    const id = await api
      .startPromptTransfer({
        ...target,
        installationId,
        namespace,
        queueRevision,
        draftRevision,
        messageId,
        interrupt,
        requestId,
      })
      .catch(() => undefined);
    await afterStart?.().catch(() => undefined);
    const snapshot = await api.getPromptTransfer({ ...target, requestId });
    const op = snapshot.operation;
    if (
      snapshot.installationId !== installationId ||
      !op ||
      (id && op.operationId !== id) ||
      op.actions.includes("refresh")
    )
      throw new PromptQueueActionError(
        "Prompt transfer unconfirmed. Check the queue and draft before continuing.",
      );
    if (op.stage === "draft-ready" || op.stage === "interrupt-unconfirmed") {
      const adopted = await adoptTransferredDraft(key, scope, op.operationId, apply);
      if (!adopted && op.stage === "draft-ready")
        throw new PromptQueueActionError(
          "The draft changed. Check the saved draft before continuing.",
        );
    }
    if (op.stage === "draft-occupied") throw composerOccupiedError();
    if (op.state !== "succeeded")
      throw new PromptQueueActionError(
        op.stage === "transfer-refused"
          ? "The queue or draft changed, or this prompt cannot be moved. Check both before editing."
          : "Interrupt unconfirmed. Check the turn and saved draft before continuing.",
      );
  } finally {
    pending.delete(key);
  }
}

export async function transferTmuxPrompt(
  scope: NodeScope,
  environmentId: string,
  sessionKey: string,
  messageId: string | null,
  interrupt: boolean,
) {
  const store = scope.store(claudeTmuxStore);
  const occupied = () => {
    const current = store.getState();
    return Boolean(
      current.getDraftText(sessionKey) ||
      current.getAttachments(sessionKey).length ||
      current.getDraftMentions(sessionKey).length,
    );
  };
  if (occupied()) {
    if (!interrupt) throw composerOccupiedError();
    messageId = null;
  }
  try {
    await transferPrompt<TmuxQueuedMessage["attachments"][number]>(
      scope,
      "claude-tmux",
      environmentId,
      sessionKey,
      messageId,
      interrupt,
      (value) => {
        if (occupied()) return false;
        const current = store.getState();
        current.setDraftText(sessionKey, value.text);
        for (const attachment of value.attachments) current.addAttachment(sessionKey, attachment);
        return true;
      },
    );
  } finally {
    const source = createPromptQueueSources(scope).find((item) => item.agent === "claude-tmux");
    const queue = await backendForScope(scope)
      .getPromptQueue<TmuxQueuedMessage>(promptQueueKey("claude-tmux", sessionKey))
      .catch(() => null);
    if (source && queue) applyPromptQueueSnapshot(source, queue);
  }
}
