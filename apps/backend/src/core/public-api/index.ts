// The public-api domain's public surface: the only module other backend code
// imports. Re-export by name (never `export *`) so the surface stays reviewable.
// This file reaches most of the backend through registry.js, so a module it
// reaches cannot import it without closing a runtime import cycle. Those
// modules import dispatch.js, exec-control.js and operation-ledger.js
// directly: the storage layer's layout upgrade
// (storage/public-operation-rows.ts, which storage/stores.ts imports), the
// environment commands (commands/environment.ts, commands/servers.ts,
// containers/replacement.ts) and the control MCP and scheduled-job callers
// (control-mcp/caller.ts, scheduled-jobs/executor.ts).
// storage/public-operations.ts imports this file: only storage/service.ts
// reaches it, and nothing this file reaches imports service.ts at run time.
export {
  commandArguments,
  listSessionCommands,
  resolveSessionCommand,
  type SessionCommandContext,
} from "./actions-session-commands.js";
export { sessionPromptMode } from "./actions-sessions.js";
export { sessionTranscript } from "./actions-transcript.js";
export { attentionKey, compareAttention, type AttentionPosition } from "./attention-cursor.js";
export { withPublicAuthority } from "./dispatch.js";
export { PublicActionError } from "./errors.js";
export {
  control,
  execDirectory,
  stopEnvironmentExecWorkers,
  workspaceRoot,
  type ExecState,
} from "./exec-control.js";
export {
  boundRecord,
  controlMcpAuthority,
  currentNamespace,
  emptyIndex,
  holdsEnvironmentReservation,
  isActiveRecord,
  isPublicOperationRecord,
  MAX_RETIRED_NAMESPACES,
  namespaceAdmissionEnds,
  namespaceFence,
  namespaceOfOperationId,
  namespaceStatus,
  newOperationId,
  PUBLIC_OPERATION_RECORD_VERSION,
  recordBytes,
  requestKey,
  type PublicAuthority,
  type PublicOperationIndex,
  type PublicOperationRecord,
} from "./operation-ledger.js";
export { nativePromptQueueKey } from "./prompt-delivery.js";
export { PublicApiReconciliations } from "./reconciliations.js";
export { registerEnvironmentWork } from "./environment-work.js";
export { publicActionHandlers, registerPublicApiCommands } from "./registry.js";
export { withRelayController } from "./relay-context.js";
export { launchTicketOnOwner } from "./ticket-operations.js";
export {
  environmentSettingsRevision,
  projectRevision,
  repositorySettingsRevision,
} from "./revisions.js";
export { stopSessionTurn } from "./session-turn-stop.js";
export { resolveSession, sessionActivity, type ResolvedSession } from "./sessions.js";
export { nativeTabsOfLayout, type NativeTabInfo } from "./summaries.js";
export type { PublicActionContext, PublicActionHandler } from "./types.js";
export { tabOperation, forkDestination, type Advance } from "./tab-operation.js";
export { stopReconciler } from "./reconciler.js";
export { registerDesignLaunch } from "./design-launch.js";
