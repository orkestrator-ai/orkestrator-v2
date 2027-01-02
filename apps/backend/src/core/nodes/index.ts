// The nodes domain's public surface: the only module other backend code
// imports. Re-export by name (never `export *`) so the surface stays reviewable.
// The storage layer (storage/nodes.ts) imports the stored-format readers from
// here: only storage/service.ts reaches it, and nothing this file reaches
// imports service.ts at run time.
export { installNodeLog } from "./node-log.js";
export { relayTiming } from "./relay-timing.js";
export { SHELL_TARGET, type ShellProof } from "./remote-access-authority.js";
export {
  diagnosticsLink,
  LINK_HEADER,
  LINK_STABLE_HEADER,
  type DiagnosticsLink,
} from "./diagnostics-link.js";
export { readNodeDiagnostics } from "./node-diagnostics.js";
export {
  DELETION_DETACH_MS,
  parseNodeActionApproval,
  type NodeActionRequest,
} from "./node-action-requests.js";
export { redactIdentity } from "./node-log.js";
export {
  composeNodeSetup,
  restartInstruction,
  signIn,
  type NodeSetupFacts,
} from "./node-setup-facts.js";
export {
  describeMachineRestarts,
  machineRestartRefusal,
  type MachineRestartProgress,
} from "./machine-restarts.js";
export {
  accountSwitchGrantState,
  runGrantedAccountSwitch,
  runTimerAccountSwitch,
} from "./node-account-switch-grant.js";
export { coordinatorNodeContext } from "./node-context.js";
export { NodeCoordination, type NodeCoordinatorNotices } from "./node-coordination.js";
export type { OutboxItem } from "./node-mail.js";
export {
  HomeReportPendingError,
  HomeReportRefusedError,
  receiveHomeReport,
  validMailBody,
} from "./home-reports.js";
export {
  HOME_STATUS_MAX_WAIT_MS,
  HOME_STATUS_REPLY_MAX_BYTES,
  HOME_STATUS_WAIT_MS,
  clipBytes,
  isHomeStatusQuestionId,
  receiveCollectedHomeReport,
  receiveHomeStatusReply,
  settleHomeStatusRounds,
  validStatusReply,
} from "./home-status.js";
export { bridgeRemoteCoordinatorEvents, NodeCoordinatorRemote } from "./node-coordinator-remote.js";
export { readNodeFileBatch, checkNodeFileBatch, writeNodeFileBatch } from "./node-file-batch.js";
export type { NodeFileTransfer, TransferReceipt } from "./node-file-transfer.js";
export type { TransferNotify } from "./node-transfers.js";
export { parseNodeFileScope, seedFilesDir } from "./node-files.js";
export {
  parseFileSyncNodeIds,
  parseFileSyncPath,
  parseFileSyncSource,
  parseFileSyncTargets,
} from "./node-file-sync.js";
export {
  isInvalidNodeResponse,
  NodeInvalidResponseError,
  NodeOutcomeUnknownError,
  NodeUnavailableError,
  type ContractEnvelope,
  type NodeLink,
} from "./node-link.js";
export { linkDomainApi, routedDomainApi } from "./node-domain-clients.js";
export { NodeUsageSync } from "./node-usage-sync.js";
export { workerGitHubApplyOptions } from "./worker-github.js";
export { NodePortal } from "./node-portal.js";
export {
  NodeEventMultiplexer,
  type NodeEventMultiplexerOptions,
} from "./node-event-multiplexer.js";
export { NODE_HEARTBEAT_MS } from "./node-link.js";
export { listProjectCopyCandidates, listProjectCopyFiles } from "./node-project-copy-files.js";
export {
  identityEventSink,
  NODE_RELAY_PREFIX,
  openIdentityEventStream,
  parseRelayPath,
  relayHttp,
  relayUpgrade,
  writeHeldRelayBytes,
  type RelayClientEncoder,
  type RelayEventSink,
} from "./node-relay.js";
export { approveSetupCommandsOnNodes } from "./node-setup-approvals.js";
export { admitsWorkspaceCommand } from "./workspace-grant-scope.js";
export { readSeedManifest } from "./node-seed.js";
export { readStoredNodeAttachments, readStoredNodeRegistry } from "./node-store-format.js";
export { errorCode, NodeService, type NodeServiceOptions } from "./node-service.js";
export { createNodeSshFactory } from "./node-ssh.js";
export { environmentMailMarkers, isWorkingPipelineRecord } from "./node-summary-markers.js";
export {
  boundSummaryIcons,
  parseKnownIconHashes,
  withIconHashes,
} from "./project-summary-icons.js";

export { ShellPolicyConflict } from "./shell-policy-conflict.js";
export { RemoteAccess, type RemoteAccessActor } from "./remote-access.js";
