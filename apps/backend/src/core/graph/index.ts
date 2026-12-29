/**
 * Composable graphs (docs/architecture/graphs.md): templates and their
 * sharing, graph runs, their node executors (agent, human, gate, merge,
 * system), branch worktrees, artifacts, describe sessions and mock runs. The
 * rest of the backend imports this file, re-exported by name. The graph
 * stores live in `storage/` (`graph-runs.ts`, `graph-effects.ts`,
 * `graph-templates.ts`, `graph-vocabulary-upgrade.ts`) and the graph commands
 * in `commands/registry-graph*.ts`.
 *
 * Six modules are named exceptions in the `apps/backend/src/**` pattern of
 * `.oxlintrc.json`, for eight importers that this file reaches again at
 * runtime (through the graph runtime's use of the storage layer, the
 * coordinator, the capability registry and the Multi Review graph engine),
 * so importing it there would close a runtime import cycle:
 *
 * - `run-errors.ts` for `storage/graph-runs.ts`, and `agent-state.ts` for
 *   `storage/graph-vocabulary-upgrade.ts`.
 * - `run-coordinator-status.ts` for `coordinator/status-wakes.ts`, and
 *   `run-launch.ts` for `coordinator/graph-actions.ts`.
 * - `template-signing.ts` for `capabilities/index.ts`,
 *   `capabilities/manifest-signing.ts` and `capabilities/registry.ts`.
 * - `agent-builtins.ts` and `agent-state.ts` for `review/graph-projection.ts`.
 *
 * `run-errors.ts` and `run-launch.ts` are still re-exported here for their
 * other importers; the other four are not, since the importers above are
 * their only ones outside this folder. The `tests/unit/**` pattern has no
 * exception: no `tests/unit` file imports the domain.
 */
export {
  graphAgentBridgeConnection,
  GraphAgentProviders,
  type GraphAgentCommandInvoker,
} from "./agent-providers.js";
export { GraphAgentQuestionError, GraphAgentQuestions } from "./agent-questions.js";
export { type GraphActivationToolHost } from "./agent-tools.js";
export { installGraphAgentExecutor, type GraphAgentWiring } from "./agent-wiring.js";
export { GraphArtifactStore, removeEnvironmentGraphArtifactFiles } from "./artifacts.js";
export {
  GraphBranchWorktreeJanitor,
  GraphBranchWorktrees,
  removeEnvironmentGraphBranchWorktrees,
  removeGraphRunBranches,
} from "./branch-worktrees.js";
export {
  GraphDescribeError,
  GraphDescribeService,
  parseGraphDescribeStartInput,
} from "./describe-service.js";
export { GraphMockRuns } from "./mock-launch.js";
export { installGraphMockExecutors } from "./mock-provider.js";
export { createGraphGateExecutor } from "./node-gate.js";
export {
  createGraphHumanExecutor,
  GraphHumanAnswerError,
  GraphHumanAnswers,
} from "./node-human.js";
export { createGraphMergeExecutor } from "./node-merge.js";
export { GraphNodeSystemExecutor } from "./node-system.js";
export { GraphRunAttention } from "./run-attention.js";
export { GraphStorageError } from "./run-errors.js";
export { GraphLaunchError, graphLaunchRunId, GraphRunLaunchService } from "./run-launch.js";
export { GraphRunRewindError } from "./run-rewind.js";
export { GraphRunService, GraphRunServiceError } from "./run-service.js";
export {
  createGraphRunTranscriptCapture,
  type GraphRunTranscriptCapture,
} from "./run-transcripts.js";
export { createGraphEnvironmentShell, type GraphEnvironmentShell } from "./system-environment.js";
export { GraphRunEnvironmentProvisioner } from "./system-prepare.js";
export { graphPushedCommitOfEffectKey } from "./system-push.js";
export { GraphTemplateError } from "./template-errors.js";
export { GraphTemplateService } from "./template-service.js";
export { GraphTemplateSharing } from "./template-sharing.js";
