/**
 * A Linear issue's files (docs/architecture/tickets.md, "Linear files"). The
 * rest of the backend imports this file, re-exported by name.
 *
 * Two modules are named exceptions in `.oxlintrc.json`, both for
 * `agent-tools.ts`: it imports the agent tool from `tool.ts` and the workflow
 * result names from `authorization.ts` directly, because this file reaches
 * the agent tools server again (the service needs the workspace writers), so
 * importing it there would close a runtime import cycle. `authorization.ts`
 * is still re-exported here for its other importers.
 */
export {
  isLinearFileWriteResultTool,
  LINEAR_FILE_WORKFLOW_MCP_PATH,
  LINEAR_FILE_WRITE_RESULT_KINDS,
} from "./authorization.js";
export { checkSignedLinearFile } from "./download.js";
export { readLinearIssueFiles, issueFilesAreOnBoard } from "./issue-files.js";
export { LinearFileService, type PreparedBuildFiles } from "./service.js";
