/**
 * The Linear integration (docs/architecture/tickets.md, "Linear"): the
 * GraphQL client (`client.ts`), boards and issue writes (`boards.ts`,
 * `issue-labels.ts`), the completion comment and `merged` label drains with
 * their relay for machines without Linear (`completion-comments.ts`,
 * `merged-label.ts`, `write-drain.ts`, `write-relay.ts`), the connection sync
 * between machines (`sync-state.ts`), and an issue's files (`issue-files.ts`
 * and `files-*.ts`, "Linear files"). The rest of the backend imports this
 * file, re-exported by name.
 *
 * Linear's stores stay in `storage/` (`storage/linear.ts`), its commands in
 * `commands/registry-linear*.ts`, its coordinator tools in
 * `control-mcp/linear-tools.ts` and its node sync in
 * `nodes/node-linear-sync.ts`, which own them.
 *
 * Two modules are named exceptions in `.oxlintrc.json`, both for
 * `agent-tools.ts`: it imports the agent tool from `files-tool.ts` and the
 * workflow result names from `files-authorization.ts` directly, because this
 * file reaches the agent tools server again (the file service needs the
 * workspace writers), so importing it there would close a runtime import
 * cycle. `files-authorization.ts` is still re-exported here for its other
 * importers.
 */
export {
  createLinearIssue,
  deleteLinearIssue,
  getLinearBoardOptions,
  getLinearIssueBoard,
  getLinearIssueWithIds,
  getLinearTeam,
  issueIsOnBoard,
  linearIssueCreateId,
  linearKeyFingerprint,
  listLinearTeams,
  requireLinearDeleteScope,
  updateLinearIssue,
} from "./boards.js";
export {
  LinearRateLimit,
  getLinearIssue,
  listLinearIssueComments,
  listLinearIssues,
  postLinearIssueComment,
  sanitizeLinearError,
  verifyLinearConnection,
  type LinearBoardFilter,
} from "./client.js";
export {
  LinearCompletionComments,
  postRecordedLinearCompletionComment,
} from "./completion-comments.js";
export {
  isLinearFileWriteResultTool,
  LINEAR_FILE_WORKFLOW_MCP_PATH,
  LINEAR_FILE_WRITE_RESULT_KINDS,
} from "./files-authorization.js";
export { checkSignedLinearFile } from "./files-download.js";
export { LinearFileService, type PreparedBuildFiles } from "./files-service.js";
export { readLinearIssueFiles, issueFilesAreOnBoard } from "./issue-files.js";
export { LinearMergedLabels, type LinearMergedLabelsOptions } from "./merged-label.js";
export { applyLinearSyncState, readLinearSyncState, type LinearSyncStorage } from "./sync-state.js";
export {
  LinearDrainLoop,
  LINEAR_WRITE_TIMEOUT_MS,
  linearWriteRetryDelay,
  raceAbort,
  type LinearDrainClock,
} from "./write-drain.js";
export {
  claimLinearWrites,
  LINEAR_WRITE_CLAIM_MS,
  MAX_LINEAR_WRITES_PER_CLAIM,
  parseLinearOwedWrite,
  performLinearWrite,
  revalidateLinearWrite,
  settleLinearWrites,
} from "./write-relay.js";
