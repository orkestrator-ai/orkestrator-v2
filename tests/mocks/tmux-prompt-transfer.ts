/**
 * The owning backend's `prompt.transfer` operation for tmux tab suites.
 *
 * Editing a queued tmux prompt and interrupting a tmux turn both run on the
 * owning backend: it moves the queue head into the saved compose draft and
 * sends the interrupt in one operation, and the tab adopts the draft from the
 * operation's record. Suites that mock `@/lib/backend` wire these functions
 * in so the tab drives the same review, start and adopt sequence it uses
 * against a real backend. The queue is whatever the suite's store holds, as
 * its other queue mocks already assume.
 */
import { composeDraftKey } from "@/lib/compose-draft-persistence";
import { parseClaudeTmuxStateKey } from "@orkestrator/protocol/tmux-prompt";

interface QueuedMessage {
  id: string;
  text: string;
  attachments: unknown[];
}

interface TransferOperation {
  operationId: string;
  state: "succeeded" | "failed" | "interrupted";
  stage: string;
  actions: string[];
}

interface StoredDraft {
  draftKey: string;
  ownerType: "environment";
  ownerId: string;
  value: { operationId: string; text: string; attachments: unknown[] };
  revision: number;
  updatedAt: string;
}

export function createTmuxPromptTransferBackend(deps: {
  /** The queue the backend holds for a tmux state key. */
  queue: (sessionKey: string) => QueuedMessage[];
  /** The persisted snapshot the backend answers with after a change. */
  snapshot: (queueKey: string, environmentId: string, messages: QueuedMessage[]) => unknown;
  /** The tmux interrupt the backend sends for a tab. */
  interrupt: (tabId: string, environmentId: string) => Promise<void>;
}) {
  const operations = new Map<string, TransferOperation>();
  const drafts = new Map<string, StoredDraft>();
  const queues = new Map<string, { environmentId: string; messages: QueuedMessage[] }>();
  let refusing = false;
  let sequence = 0;

  const sessionKeyOf = (queueKey: string) => queueKey.slice(queueKey.indexOf("\u0000") + 1);
  const queueOf = (queueKey: string) =>
    queues.get(queueKey)?.messages ?? deps.queue(sessionKeyOf(queueKey));

  return {
    /** Makes the backend refuse to move a queued prompt, as a failed write would. */
    refuseMoves(refuse: boolean) {
      refusing = refuse;
    },
    reset() {
      operations.clear();
      drafts.clear();
      queues.clear();
      refusing = false;
    },
    getComposeDraft: async (draftKey: string) => drafts.get(draftKey) ?? null,
    getPromptQueue: async (queueKey: string) => {
      const held = queues.get(queueKey);
      return held ? deps.snapshot(queueKey, held.environmentId, held.messages) : null;
    },
    getPromptTransfer: async (input: { queueKey: string; requestId?: string }) => ({
      installationId: "owner",
      namespace: "ns",
      queueRevision: 1,
      draftRevision: 0,
      operation: input.requestId ? (operations.get(input.requestId) ?? null) : null,
    }),
    startPromptTransfer: async (input: {
      queueKey: string;
      environmentId: string;
      messageId: string | null;
      interrupt: boolean;
      requestId: string;
    }) => {
      const operationId = `transfer-${++sequence}`;
      const record = (operation: Omit<TransferOperation, "operationId">) => {
        operations.set(input.requestId, { operationId, ...operation });
        return operationId;
      };
      const sessionKey = sessionKeyOf(input.queueKey);
      let moved = false;
      if (input.messageId) {
        const messages = queueOf(input.queueKey);
        const head = messages[0];
        if (!refusing && head?.id === input.messageId) {
          queues.set(input.queueKey, {
            environmentId: input.environmentId,
            messages: messages.slice(1),
          });
          const draftKey = composeDraftKey("claude-tmux", input.environmentId, sessionKey);
          drafts.set(draftKey, {
            draftKey,
            ownerType: "environment",
            ownerId: input.environmentId,
            value: { operationId, text: head.text, attachments: head.attachments },
            revision: 1,
            updatedAt: new Date(0).toISOString(),
          });
          moved = true;
        } else if (!input.interrupt) {
          return record({ state: "failed", stage: "transfer-refused", actions: ["review"] });
        }
      }
      if (!moved && !input.interrupt)
        return record({ state: "failed", stage: "draft-occupied", actions: ["review"] });
      if (input.interrupt) {
        const tab = parseClaudeTmuxStateKey(sessionKey);
        try {
          await deps.interrupt(tab!.tabId, tab!.environmentId);
        } catch {
          return record({
            state: "interrupted",
            stage: "interrupt-unconfirmed",
            actions: ["review"],
          });
        }
      }
      return record({
        state: "succeeded",
        stage: moved ? "draft-ready" : "interrupted",
        actions: moved ? ["resume"] : [],
      });
    },
  };
}
