import { sha256Hex } from "../../../graphs/sha256.js";
import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { OperationStatusSchema } from "../../operation-status.js";
import { nativeSessionsDomain as domain } from "./domain.js";

const target = { environmentId: Schema.String, tabId: Schema.String };
const admission = {
  ...target,
  installationId: Schema.String,
  namespace: Schema.String,
  requestId: Schema.String,
};
const kind = Schema.Literals(["fork", "implement", "address", "tmux-address", "launch"]);
const optional = Schema.optionalKey(Schema.String);
const snapshot = Schema.Struct({
  installationId: Schema.String,
  namespace: Schema.String,
  operation: Schema.NullOr(
    Schema.Struct({
      ...OperationStatusSchema.fields,
      tabId: Schema.String,
      actions: Schema.Array(Schema.Literals(["refresh", "finish-fork", "inspect", "review"])),
    }),
  ),
});
export type TabActionSnapshot = typeof snapshot.Type;
export type TabActionKind = typeof kind.Type;
const base = {
  domain,
  since: 6,
  access: "workspace",
  read: false,
  result: snapshot,
  critical: [],
} as const;
export const listTabActionsCommand = defineCommand({
  ...base,
  name: "list_tab_actions",
  read: true,
  args: Schema.Struct({ environmentId: Schema.String }),
  result: Schema.Struct({
    installationId: Schema.String,
    operations: Schema.Array(
      Schema.Struct({
        ...OperationStatusSchema.fields,
        kind,
        tabId: Schema.String,
        actions: Schema.Array(Schema.Literals(["refresh", "finish-fork", "inspect", "review"])),
      }),
    ),
  }),
});
export const getTabActionCommand = defineCommand({
  ...base,
  name: "get_tab_action",
  read: true,
  args: Schema.Struct({ ...target, kind, requestId: optional }),
});
export const startTabLaunchCommand = defineCommand({
  ...base,
  name: "start_tab_launch",
  critical: ["installationId", "namespace", "requestId", "tabType", "command", "initialPrompt"],
  args: Schema.Struct({
    ...admission,
    tabType: Schema.String,
    command: optional,
    initialPrompt: optional,
    title: optional,
    model: optional,
    reasoningEffort: optional,
    fastMode: Schema.optionalKey(Schema.Boolean),
    isReviewTab: Schema.optionalKey(Schema.Boolean),
  }),
});
export const startSessionForkCommand = defineCommand({
  ...base,
  name: "start_session_fork",
  // `draft` is the provider's editable prompt for a prompt fork. Only the call
  // that performed the fork returns it; receipts and replays never carry it.
  result: Schema.Struct({ ...snapshot.fields, draft: optional }),
  critical: ["installationId", "namespace", "requestId", "sessionId", "messageId"],
  args: Schema.Struct({
    ...admission,
    agent: Schema.String,
    sessionId: Schema.String,
    messageId: optional,
  }),
});
export const finishSessionForkCommand = defineCommand({
  ...base,
  name: "finish_session_fork",
  critical: ["installationId", "operationId"],
  args: Schema.Struct({ ...target, installationId: Schema.String, operationId: Schema.String }),
});
export const startReviewedPromptCommand = defineCommand({
  ...base,
  name: "start_reviewed_prompt",
  critical: [
    "installationId",
    "namespace",
    "requestId",
    "sessionId",
    "messageId",
    "kind",
    "reviewHash",
    "implementation",
  ],
  args: Schema.Struct({
    ...admission,
    kind: Schema.Literals(["implement", "address", "tmux-address"]),
    agent: Schema.String,
    sessionId: Schema.String,
    messageId: Schema.String,
    reviewHash: Schema.String,
    implementation: optional,
  }),
});

// Ignore view decoration and clocks. Bind the latest user/assistant boundary,
// its text and plan tool output, including same-id plan and text edits.
// Native text parts carry their words in `content`; other shapes use `text`.
export function reviewDigest(message: unknown) {
  const { id, role, content, parts } = message as Record<string, unknown>;
  const visible = Array.isArray(parts)
    ? parts.map((part) => [
        part?.type,
        part?.text,
        part?.content,
        part?.toolUseId,
        part?.toolName,
        part?.toolState,
        part?.toolArgs?.plan,
        part?.toolOutput,
        part?.detailRef,
        part?.toolArgsDetailRef,
      ])
    : [];
  return sha256Hex(JSON.stringify([id, role, content, visible]));
}
