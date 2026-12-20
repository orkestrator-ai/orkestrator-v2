/**
 * `native-sessions` commands for what a person has committed to send or is
 * still writing: prompt queues, compose and file drafts, "Continue in…"
 * handoffs and the renderer's boot hydration batch. Registered by the
 * backend's `apps/backend/src/core/commands/registry-prompts.ts`. The argument rules are those of
 * `commands-agent.ts`.
 *
 * Browser-safe.
 */
import { OperationStatusSchema } from "../../operation-status.js";
import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { nativeSessionsDomain } from "./domain.js";
import {
  AgentHandoffSchema,
  ComposeDraftSchema,
  SavedComposeDraftSchema,
  conditionalSnapshotOf,
  EnvironmentHydrationBatchSchema,
  FileDraftSchema,
  PromptQueueEditBeginSchema,
  PromptQueueEditFinishSchema,
  PromptQueueEditRenewSchema,
  PromptQueueRemovalSchema,
  PromptQueueSchema,
} from "./schemas.js";

const optionalUnknown = Schema.optionalKey(Schema.Unknown);
const optionalRevision = Schema.optionalKey(Schema.Finite);

const PromptQueues = Schema.Array(PromptQueueSchema);
const NullablePromptQueue = Schema.NullOr(PromptQueueSchema);

const transferTarget = { queueKey: Schema.String, environmentId: Schema.String };
export const getPromptTransferCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "get_prompt_transfer",
  since: 7,
  access: "workspace",
  read: true,
  args: Schema.Struct({ ...transferTarget, requestId: Schema.optionalKey(Schema.String) }),
  result: Schema.Struct({
    installationId: Schema.String,
    namespace: Schema.String,
    queueRevision: Schema.Finite,
    draftRevision: Schema.Finite,
    operation: Schema.NullOr(
      Schema.Struct({
        ...OperationStatusSchema.fields,
        actions: Schema.Array(Schema.Literals(["refresh", "review", "resume"])),
      }),
    ),
  }),
  critical: [],
});
export const startPromptTransferCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "start_prompt_transfer",
  since: 7,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    ...transferTarget,
    installationId: Schema.String,
    namespace: Schema.String,
    requestId: Schema.String,
    queueRevision: Schema.Finite,
    draftRevision: Schema.Finite,
    messageId: Schema.NullOr(Schema.String),
    interrupt: Schema.Boolean,
  }),
  result: Schema.String,
  critical: [
    "installationId",
    "namespace",
    "requestId",
    "queueRevision",
    "draftRevision",
    "messageId",
    "interrupt",
  ],
});

export const getPromptQueueCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "get_prompt_queue",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ queueKey: Schema.String }),
  result: NullablePromptQueue,
  critical: [],
});

/** An environment's prompt queues, or the conditional answer. */
export const listPromptQueuesCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "list_prompt_queues",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    environmentId: Schema.String,
    knownManifestGeneration: optionalUnknown,
    knownResourceRevision: optionalUnknown,
  }),
  result: Schema.Union([PromptQueues, conditionalSnapshotOf(PromptQueues)]),
  critical: [],
});

/**
 * A renderer's boot restore for many environments in one request
 * (`environment-hydration.ts`): each environment's prompt queues and Multi
 * Review workflows, each list failing on its own.
 */
export const listEnvironmentHydrationCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "list_environment_hydration",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    environmentIds: optionalUnknown,
    /**
     * Multi Review workflows as list rows without their detail, as
     * `list_multi_review_workflows` sends them with `omitDetail`.
     */
    omitWorkflowDetail: Schema.optionalKey(Schema.Boolean),
  }),
  result: EnvironmentHydrationBatchSchema,
  critical: [],
});

/** Queues a prompt; from here the backend owns its dispatch. */
export const enqueuePromptQueueMessageCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "enqueue_prompt_queue_message",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    queueKey: Schema.String,
    environmentId: Schema.String,
    message: optionalUnknown,
  }),
  result: PromptQueueSchema,
  critical: [],
});

/** Removes a queued prompt (an annotation request's removal cancels the request). */
export const removePromptQueueMessageCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "remove_prompt_queue_message",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    queueKey: Schema.String,
    environmentId: Schema.String,
    messageId: Schema.String,
  }),
  result: PromptQueueRemovalSchema,
  critical: [],
});

export const movePromptQueueMessageCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "move_prompt_queue_message",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    queueKey: Schema.String,
    environmentId: Schema.String,
    messageId: Schema.String,
    direction: Schema.String,
  }),
  result: NullablePromptQueue,
  critical: [],
});

/**
 * Starts editing a queued prompt in place (`prompt-queue-edit.ts`): grants a
 * lease that keeps the backend from delivering it until the edit finishes.
 * The item keeps its id and position. `takeOver` replaces another client's
 * unexpired lease; an expired one is taken over without it.
 */
export const beginPromptQueueMessageEditCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "begin_prompt_queue_message_edit",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    queueKey: Schema.String,
    environmentId: Schema.String,
    messageId: Schema.String,
    takeOver: Schema.optionalKey(Schema.Boolean),
  }),
  result: PromptQueueEditBeginSchema,
  critical: [],
});

/** Extends an in-place edit's lease; answers a conflict when it no longer holds. */
export const renewPromptQueueMessageEditCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "renew_prompt_queue_message_edit",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    queueKey: Schema.String,
    environmentId: Schema.String,
    messageId: Schema.String,
    leaseId: Schema.String,
  }),
  result: PromptQueueEditRenewSchema,
  critical: [],
});

/**
 * Ends an in-place edit. `commit` replaces the item's text and attachments
 * together (absent `attachments` removes them) and releases the lease;
 * `cancel` releases it unchanged. `release-expired` releases only the
 * named lease and only if it has expired on the host. A lease taken over, an item removed or
 * changed since the edit began answers `conflict` and changes nothing.
 */
export const finishPromptQueueMessageEditCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "finish_prompt_queue_message_edit",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    queueKey: Schema.String,
    environmentId: Schema.String,
    messageId: Schema.String,
    leaseId: Schema.String,
    outcome: Schema.Literals(["commit", "cancel", "release-expired"]),
    text: Schema.optionalKey(Schema.String),
    attachments: optionalUnknown,
  }),
  result: PromptQueueEditFinishSchema,
  // A receiver that ignored either would commit a different prompt from the one edited.
  critical: ["text", "attachments"],
});

/**
 * Clears a queue's dispatch error so its head is sent again. `expected` names
 * the failure the caller saw (its `requestId` and `messageFingerprint`); when
 * the queue now holds a different failure, nothing changes and the current
 * queue is returned for the caller to show.
 */
export const retryPromptQueueDispatchCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "retry_prompt_queue_dispatch",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    queueKey: Schema.String,
    expected: Schema.optionalKey(
      Schema.Struct({ requestId: Schema.String, messageFingerprint: Schema.String }),
    ),
  }),
  result: NullablePromptQueue,
  critical: [],
});

/**
 * A nonempty, focused composer renews its mail hold. Null releases it.
 * `submittedRequestId` is sent only while the editor shows, unchanged, a copy
 * it already submitted under that id, so the hold yields to that request's own
 * delivery; an edit drops it.
 */
export const reportMailDraftFocusCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "report_mail_draft_focus",
  since: 9,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    editorId: Schema.String,
    sequence: Schema.Int,
    draftKey: Schema.NullOr(Schema.String),
    submittedRequestId: Schema.optionalKey(Schema.String),
  }),
  result: Schema.Void,
  critical: [],
});

export const getComposeDraftCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "get_compose_draft",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ draftKey: Schema.String }),
  result: Schema.NullOr(ComposeDraftSchema),
  critical: [],
});

// expectedRevision on the draft writes: the compare-and-swap guard; a receiver
// ignoring it would overwrite (or delete) another client's newer draft.

export const saveComposeDraftCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "save_compose_draft",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    draftKey: Schema.String,
    ownerType: Schema.String,
    ownerId: Schema.String,
    value: optionalUnknown,
    expectedRevision: optionalRevision,
    /**
     * `"revision"`: answer without the saved `value` (network-bytes 1001). An
     * older backend ignores it and answers the whole record, which a caller
     * that asks must therefore still accept.
     */
    answer: Schema.optionalKey(Schema.Literals(["revision"])),
  }),
  result: SavedComposeDraftSchema,
  critical: ["expectedRevision"],
});

export const deleteComposeDraftCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "delete_compose_draft",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ draftKey: Schema.String, expectedRevision: optionalRevision }),
  result: Schema.Void,
  critical: ["expectedRevision"],
});

export const getFileDraftCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "get_file_draft",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ draftKey: Schema.String }),
  result: Schema.NullOr(FileDraftSchema),
  critical: [],
});

export const saveFileDraftCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "save_file_draft",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    draftKey: Schema.String,
    environmentId: Schema.String,
    filePath: Schema.String,
    content: Schema.String,
    originalContent: Schema.String,
    expectedRevision: optionalRevision,
  }),
  result: FileDraftSchema,
  critical: ["expectedRevision"],
});

export const deleteFileDraftCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "delete_file_draft",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ draftKey: Schema.String, expectedRevision: optionalRevision }),
  result: Schema.Void,
  critical: ["expectedRevision"],
});

export const getAgentHandoffCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "get_agent_handoff",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ handoffId: Schema.String }),
  result: Schema.NullOr(AgentHandoffSchema),
  critical: [],
});

/** Builds a handoff from the source session's transcript and stores it (idempotent). */
export const createAgentHandoffCommand = defineCommand({
  domain: nativeSessionsDomain,
  name: "create_agent_handoff",
  since: 1,
  access: "workspace",
  read: false,
  // Every key is checked by `parseCreateAgentHandoffInput` with its own message.
  args: Schema.Struct({
    handoffId: optionalUnknown,
    environmentId: optionalUnknown,
    sourceAgent: optionalUnknown,
    logicalSessionKey: optionalUnknown,
    sourceSessionId: optionalUnknown,
    destinationProvider: optionalUnknown,
    priorHandoffId: optionalUnknown,
    sourceTitle: optionalUnknown,
    sourceModel: optionalUnknown,
  }),
  result: AgentHandoffSchema,
  critical: [],
});

export const PROMPT_COMMANDS = [
  getPromptTransferCommand,
  startPromptTransferCommand,
  getPromptQueueCommand,
  listPromptQueuesCommand,
  listEnvironmentHydrationCommand,
  enqueuePromptQueueMessageCommand,
  removePromptQueueMessageCommand,
  movePromptQueueMessageCommand,
  beginPromptQueueMessageEditCommand,
  renewPromptQueueMessageEditCommand,
  finishPromptQueueMessageEditCommand,
  retryPromptQueueDispatchCommand,
  reportMailDraftFocusCommand,
  getComposeDraftCommand,
  saveComposeDraftCommand,
  deleteComposeDraftCommand,
  getFileDraftCommand,
  saveFileDraftCommand,
  deleteFileDraftCommand,
  getAgentHandoffCommand,
  createAgentHandoffCommand,
] as const;
