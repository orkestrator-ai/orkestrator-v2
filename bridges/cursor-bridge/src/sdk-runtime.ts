/** Process-wide Cursor SDK persistence and workspace warm-up. */
import {
  Cursor,
  JsonlLocalAgentStore,
  type LocalAgentDocument,
  createAgentPlatform,
  getDefaultSdkStateRoot,
  type AgentOptions,
  type CursorAgentPlatform,
  type LocalAgentStore,
} from "@cursor/sdk";
import { cursorSdkStateDirectoryPath, workingDirectory } from "./config.js";
import { cursorSetupDebug } from "./run-diagnostics.js";
import { createCursorSandboxBootstrap } from "./sandbox-bootstrap.js";
import { INLINE_MCP_SERVERS_BLOCKED_ERROR } from "./inline-mcp-policy.js";
import { findNamedError } from "./provider-failure.js";
import { observeOrphanedRunClosures } from "./orphaned-runs.js";
import { withAppendOnlyRunEvents } from "./run-event-log.js";

export const cursorLocalAgentStoreRoot =
  cursorSdkStateDirectoryPath() ?? getDefaultSdkStateRoot(workingDirectory);

let platform: Promise<CursorAgentPlatform> | undefined;
let initializeSandbox = createCursorSandboxBootstrap();
let runtimeDependencies = {
  configureStore: (store: LocalAgentStore) => Cursor.configure({ local: { store } }),
  createPlatform: createAgentPlatform,
};

/**
 * One store instance must serve every static Agent API. Mixing stores would
 * make create succeed while list, resume or rewind looked somewhere else.
 *
 * The binding is reassignable for one reason: this module is a process-wide
 * singleton evaluated exactly once, so a test that wants the real SDK writing
 * under its own temporary root cannot get there by setting an environment
 * variable — an earlier suite in the same process may already have evaluated
 * this file, and its store would be the one every later import received.
 *
 * Run events are appended one line per event (`run-event-log.ts`) instead of
 * through the SDK's whole-file rewrite on every stream update.
 */
export let cursorLocalAgentStore: LocalAgentStore = observeOrphanedRunClosures(
  withAppendOnlyRunEvents(
    new JsonlLocalAgentStore(cursorLocalAgentStoreRoot),
    cursorLocalAgentStoreRoot,
  ),
);

runtimeDependencies.configureStore(cursorLocalAgentStore);

export function useCursorSdkRuntimeForTests(dependencies: {
  configureStore: (store: LocalAgentStore) => void;
  createPlatform: typeof createAgentPlatform;
}): () => void {
  const previous = runtimeDependencies;
  runtimeDependencies = dependencies;
  platform = undefined;
  resetCursorSandboxBootstrapForTests();
  return () => {
    runtimeDependencies = previous;
    platform = undefined;
    resetCursorSandboxBootstrapForTests();
  };
}

/**
 * Point the whole runtime at another store, returning the one it replaced.
 *
 * The memoized platform is dropped with it: it captured the previous store at
 * construction, and leaving it in place is exactly the split-brain the comment
 * above warns about.
 */
export function useCursorLocalAgentStoreForTests(store: LocalAgentStore): LocalAgentStore {
  const previous = cursorLocalAgentStore;
  // Installed as given: a suite asserts on the very store it passed. The
  // orphan observer wraps only the production store above.
  cursorLocalAgentStore = store;
  runtimeDependencies.configureStore(store);
  platform = undefined;
  resetCursorSandboxBootstrapForTests();
  return previous;
}

/**
 * Drop the process-wide sandbox barrier.
 *
 * Production primes it exactly once per process, which is the whole point of
 * it. That also means a suite would see an already-primed runtime from its
 * second test onwards and could not assert that an attach primes it at all.
 */
export function resetCursorSandboxBootstrapForTests(): void {
  initializeSandbox = createCursorSandboxBootstrap();
}

/**
 * Agent.create reserves a queued first run, but only the returned SDK handle
 * knows to consume it. Agent.resume loses that handle and tries to create a
 * second run, which the store rejects as "already has active run".
 *
 * Only this exact unused reservation is replaceable. A queued follow-up, a
 * starting run or a conversation checkpoint may represent dispatched work.
 * Read failures propagate; they are not evidence that a session is unused.
 */
export async function hasUnusedInitialRun(agentId: string): Promise<boolean> {
  return agentHasUnusedInitialRun(await cursorLocalAgentStore.agents.get({ agentId }));
}

/**
 * {@link hasUnusedInitialRun} for a record the caller already read. `null`
 * means the store has no such agent.
 */
export async function agentHasUnusedInitialRun(agent: LocalAgentDocument | null): Promise<boolean> {
  if (!agent || agent.status !== "idle" || !agent.activeRunId || agent.latestCheckpoint) {
    return false;
  }
  const agentId = agent.agentId;
  const run = await cursorLocalAgentStore.runs.get({ agentId, runId: agent.activeRunId });
  return Boolean(
    run &&
    run.turnNumber === 1 &&
    run.status === "queued" &&
    run.requestId == null &&
    run.startedAt == null &&
    run.endedAt == null &&
    run.startCheckpointRef == null &&
    run.latestCheckpointRef == null,
  );
}

async function agentPlatform(): Promise<CursorAgentPlatform> {
  const pending =
    platform ??
    runtimeDependencies.createPlatform({
      localStore: cursorLocalAgentStore,
      workspaceRef: workingDirectory,
      scopedWorkspaceRef: workingDirectory,
    });
  platform = pending;
  try {
    return await pending;
  } catch (error) {
    if (platform === pending) platform = undefined;
    throw error;
  }
}

/**
 * Pay the SDK's workspace scan during attach, before prompt dispatch enters
 * the at-most-once window. The caller retains the returned lease until the
 * attached agent is released.
 */
export async function prewarmCursorWorkspace(
  options: AgentOptions,
  sandboxBoundary: "none" | "provider" | "container",
): Promise<(() => Promise<void>) | undefined> {
  try {
    const runtime = await agentPlatform();
    // Containers use their outer boundary and never need the nested sandbox.
    // All host sessions share this barrier, including concurrent warm-ups.
    await initializeSandbox(runtime, options, sandboxBoundary);
    return await runtime.prewarmLocalWorkspace(options);
  } catch (error) {
    // The one failure the caller can act on before the send: team MCP policy
    // refused an inline server (SDK 1.5.3), and the attach can leave it out.
    if (findNamedError(error, INLINE_MCP_SERVERS_BLOCKED_ERROR)) throw error;
    // Prewarming is only an optimization. Agent.send() can rebuild the same
    // executor and remains the authoritative place to report a real failure.
    cursorSetupDebug("workspace-prewarm", error);
    return undefined;
  }
}
