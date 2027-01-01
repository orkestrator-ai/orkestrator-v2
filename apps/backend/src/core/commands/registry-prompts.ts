import type { CommandRegistrar, RegistryDependencies } from "./registry-types.js";
import { withAsyncArgumentFailures } from "./registry-async-args.js";
import {
  beginPromptQueueMessageEditCommand,
  finishPromptQueueMessageEditCommand,
  renewPromptQueueMessageEditCommand,
  createAgentHandoffCommand,
  deleteComposeDraftCommand,
  deleteFileDraftCommand,
  enqueuePromptQueueMessageCommand,
  getAgentHandoffCommand,
  getComposeDraftCommand,
  reportMailDraftFocusCommand,
  getFileDraftCommand,
  getPromptQueueCommand,
  listEnvironmentHydrationCommand,
  listPromptQueuesCommand,
  movePromptQueueMessageCommand,
  removePromptQueueMessageCommand,
  retryPromptQueueDispatchCommand,
  saveComposeDraftCommand,
  saveFileDraftCommand,
} from "@orkestrator/protocol/contract/domains/native-sessions";
import { webAnnotationQueueOrigin } from "@orkestrator/protocol/web-annotations";
import { readCoordinatorMachineFilter } from "@orkestrator/protocol/coordinator";
import {
  MAX_ENVIRONMENT_HYDRATION_IDS,
  type EnvironmentHydrationBatch,
  type EnvironmentHydrationPart,
} from "@orkestrator/protocol/environment-hydration";
import { asString, asNumber, workflowListRow } from "./helpers.js";
import { isFrozenPromptQueueMessage } from "../storage/index.js";
import { resetAgentMailBudget } from "./registry-mail.js";
import { queuedFromClient } from "../native-agent/index.js";
import { createAgentHandoff, parseCreateAgentHandoffInput } from "../agent-handoffs.js";

export function registerPromptCommands(
  registerCommand: CommandRegistrar,
  dependencies: RegistryDependencies,
): void {
  // `async` handlers keep rejecting on bad arguments (`registry-async-args.ts`).
  const register = withAsyncArgumentFailures(registerCommand);
  const { conditionalManifestSnapshot } = dependencies;
  register(getPromptQueueCommand, ({ queueKey }, { storage }) =>
    storage.getPromptQueue(asString(queueKey, "queueKey")),
  );
  register(listPromptQueuesCommand, (args, { storage }) =>
    conditionalManifestSnapshot(args, storage, "prompt-queue", () =>
      storage.listPromptQueues(asString(args.environmentId, "environmentId")),
    ),
  );
  // A renderer's boot restore for many environments in one request; see
  // `@orkestrator/protocol/environment-hydration`. Each list is the same read
  // `list_prompt_queues` and `list_multi_review_workflows` serve, and each
  // environment's lists fail on their own.
  register(listEnvironmentHydrationCommand, async (args, { storage }) => {
    const environmentIds = environmentHydrationIds(args.environmentIds);
    const part = async <T>(load: () => Promise<T[]>): Promise<EnvironmentHydrationPart<T>> => {
      try {
        return { status: "ok", records: await load() };
      } catch {
        return { status: "failed" };
      }
    };
    const environments = await Promise.all(
      environmentIds.map(async (environmentId) => ({
        environmentId,
        promptQueues: await part(() => storage.listPromptQueues(environmentId)),
        multiReviewWorkflows: await part(async () =>
          (await storage.listMultiReviewWorkflows(environmentId)).map((record) =>
            workflowListRow(record, args.omitWorkflowDetail === true),
          ),
        ),
      })),
    );
    return { environments } satisfies EnvironmentHydrationBatch;
  });
  register(
    enqueuePromptQueueMessageCommand,
    async ({ queueKey, environmentId, message }, { storage, nativeAgents }) => {
      // Typed origins are backend-authored (annotation requests publish
      // through their own idempotent path). A client cannot declare one.
      if (isFrozenPromptQueueMessage(message)) {
        throw new Error("Prompt queue message origin is assigned by the backend");
      }
      // Refused now rather than parked at dequeue: the sender can still fix it.
      if (message && typeof message === "object" && "machineFilter" in message) {
        readCoordinatorMachineFilter((message as { machineFilter?: unknown }).machineFilter);
      }
      const key = asString(queueKey, "queueKey");
      const sent = queuedFromClient(message);
      // What a merge instruction covers is settled now, not when it is delivered.
      await nativeAgents?.noteQueuedMessage?.(asString(environmentId, "environmentId"), sent);
      const queue = await storage.enqueuePromptQueueMessage(
        key,
        asString(environmentId, "environmentId"),
        sent,
      );
      // A queued prompt is a person typing into this tab, just not yet sent.
      const separator = key.indexOf("\0");
      if (separator > 0) {
        await resetAgentMailBudget(
          { storage },
          asString(environmentId, "environmentId"),
          key.slice(separator + 1),
        );
      }
      // Persistence is the hand-off edge. From here the backend owns dispatch,
      // even if the renderer changes environment or the destination tab never
      // mounts. Optional chaining keeps lightweight command harnesses working.
      nativeAgents?.notifyPromptQueueChanged?.(key);
      return queue;
    },
  );
  register(
    removePromptQueueMessageCommand,
    async ({ queueKey, environmentId, messageId }, { storage, webAnnotations }) => {
      const key = asString(queueKey, "queueKey");
      const environment = asString(environmentId, "environmentId");
      const id = asString(messageId, "messageId");
      // Removing an annotation request from the chat queue is a cancellation
      // of that request: route it through annotation cancellation so its
      // thread settles and its reservation is released. The storage removal
      // below still records a tombstone if this path is unavailable.
      const queue = webAnnotations ? await storage.getPromptQueue(key) : null;
      const message = queue?.messages.find(
        (candidate) =>
          typeof candidate === "object" &&
          candidate !== null &&
          (candidate as { id?: unknown }).id === id,
      );
      const origin = webAnnotationQueueOrigin(message);
      if (origin && webAnnotations && queue?.environmentId === environment) {
        const cancelled = await webAnnotations
          .cancelFromChatQueue(environment, origin.requestId)
          .catch(() => null);
        if (cancelled) {
          return {
            removed: cancelled.removed ? (message ?? null) : null,
            queue: await storage.getPromptQueue(key),
          };
        }
      }
      return storage.removePromptQueueMessage(key, environment, id);
    },
  );
  register(
    movePromptQueueMessageCommand,
    ({ queueKey, environmentId, messageId, direction }, { storage }) =>
      storage.movePromptQueueMessage(
        asString(queueKey, "queueKey"),
        asString(environmentId, "environmentId"),
        asString(messageId, "messageId"),
        asString(direction, "direction") as "up" | "down",
      ),
  );
  // In-place edits (`@orkestrator/protocol/prompt-queue-edit`): the lease
  // keeps the item from being delivered while someone is editing it.
  register(
    beginPromptQueueMessageEditCommand,
    ({ queueKey, environmentId, messageId, takeOver }, { storage }) =>
      storage.promptQueueEdits.beginPromptQueueMessageEdit(
        {
          queueKey: asString(queueKey, "queueKey"),
          environmentId: asString(environmentId, "environmentId"),
          messageId: asString(messageId, "messageId"),
        },
        { takeOver: takeOver === true },
      ),
  );
  register(
    renewPromptQueueMessageEditCommand,
    ({ queueKey, environmentId, messageId, leaseId }, { storage }) =>
      storage.promptQueueEdits.renewPromptQueueMessageEdit({
        queueKey: asString(queueKey, "queueKey"),
        environmentId: asString(environmentId, "environmentId"),
        messageId: asString(messageId, "messageId"),
        leaseId: asString(leaseId, "leaseId"),
      }),
  );
  register(
    finishPromptQueueMessageEditCommand,
    async (
      { queueKey, environmentId, messageId, leaseId, outcome, text, attachments },
      { storage, nativeAgents },
    ) => {
      const key = asString(queueKey, "queueKey");
      if (outcome === "commit") {
        const edited = (await storage.getPromptQueue(key))?.messages.find(
          (item) => (item as { id?: unknown } | null)?.id === messageId,
        );
        // The user sends the new text now, so that is when a merge it asks for counts.
        if (edited && typeof edited === "object")
          await nativeAgents?.noteQueuedMessage?.(asString(environmentId, "environmentId"), {
            ...edited,
            text,
            attachments,
          });
      }
      const result = await storage.promptQueueEdits.finishPromptQueueMessageEdit(
        {
          queueKey: key,
          environmentId: asString(environmentId, "environmentId"),
          messageId: asString(messageId, "messageId"),
          leaseId: asString(leaseId, "leaseId"),
        },
        outcome === "commit" ? { outcome, text: asString(text, "text"), attachments } : { outcome },
      );
      // The held item may be the head: let the queue move on now rather than
      // on the next sweep.
      if (result.status !== "conflict") nativeAgents?.notifyPromptQueueChanged?.(key);
      return result;
    },
  );
  register(retryPromptQueueDispatchCommand, ({ queueKey, expected }, { storage }) =>
    storage.retryPromptQueueDispatch(
      asString(queueKey, "queueKey"),
      expected === undefined
        ? undefined
        : {
            requestId: asString(expected.requestId, "expected.requestId"),
            messageFingerprint: asString(
              expected.messageFingerprint,
              "expected.messageFingerprint",
            ),
          },
    ),
  );
  register(
    reportMailDraftFocusCommand,
    ({ editorId, sequence, draftKey, submittedRequestId }, { storage }) =>
      storage.mailDraftFocus.report(editorId, sequence, draftKey, submittedRequestId),
  );
  register(getComposeDraftCommand, ({ draftKey }, { storage }) =>
    storage.getComposeDraft(asString(draftKey, "draftKey")),
  );
  register(
    saveComposeDraftCommand,
    async (
      { draftKey, ownerType, ownerId, value, expectedRevision, answer },
      { storage, webAnnotations },
    ) => {
      // A legacy browser note that already lives in a web annotation thread is
      // saved as a lightweight migrated reference instead of fanning out again.
      const mapped = webAnnotations
        ? await webAnnotations.mapMigratedComposeDraft(String(ownerType), String(ownerId), value)
        : null;
      const saved = await storage.saveComposeDraft(
        asString(draftKey, "draftKey"),
        asString(ownerType, "ownerType") as "environment" | "project",
        asString(ownerId, "ownerId"),
        mapped?.value ?? value,
        expectedRevision === undefined ? undefined : asNumber(expectedRevision, "expectedRevision"),
      );
      // The caller just sent the value; echoing it would download every
      // draft save again (network-bytes 1001).
      const answered: Omit<typeof saved, "value"> & { value?: unknown } =
        answer === "revision" ? { ...saved } : saved;
      if (answer === "revision") delete answered.value;
      return mapped && mapped.references.length > 0
        ? { ...answered, webAnnotationMigration: { references: mapped.references } }
        : answered;
    },
  );
  register(deleteComposeDraftCommand, ({ draftKey, expectedRevision }, { storage }) =>
    storage.deleteComposeDraft(
      asString(draftKey, "draftKey"),
      expectedRevision === undefined ? undefined : asNumber(expectedRevision, "expectedRevision"),
    ),
  );
  register(getFileDraftCommand, ({ draftKey }, { storage }) =>
    storage.getFileDraft(asString(draftKey, "draftKey")),
  );
  register(
    saveFileDraftCommand,
    (
      { draftKey, environmentId, filePath, content, originalContent, expectedRevision },
      { storage },
    ) =>
      storage.saveFileDraft(
        asString(draftKey, "draftKey"),
        asString(environmentId, "environmentId"),
        asString(filePath, "filePath"),
        asString(content, "content"),
        asString(originalContent, "originalContent"),
        expectedRevision === undefined ? undefined : asNumber(expectedRevision, "expectedRevision"),
      ),
  );
  register(deleteFileDraftCommand, ({ draftKey, expectedRevision }, { storage }) =>
    storage.deleteFileDraft(
      asString(draftKey, "draftKey"),
      expectedRevision === undefined ? undefined : asNumber(expectedRevision, "expectedRevision"),
    ),
  );
  register(getAgentHandoffCommand, ({ handoffId }, { storage }) =>
    storage.getAgentHandoff(asString(handoffId, "handoffId")),
  );
  register(createAgentHandoffCommand, (args, context) =>
    createAgentHandoff(context, parseCreateAgentHandoffInput(args)),
  );
}

function environmentHydrationIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("environmentIds must be a non-empty array");
  }
  if (value.length > MAX_ENVIRONMENT_HYDRATION_IDS) {
    throw new Error(`environmentIds accepts at most ${MAX_ENVIRONMENT_HYDRATION_IDS} ids`);
  }
  const ids = new Set<string>();
  for (const id of value) {
    if (typeof id !== "string" || id.trim().length === 0 || id.length > 256) {
      throw new Error("environmentIds must hold environment ids");
    }
    ids.add(id);
  }
  return Array.from(ids);
}
