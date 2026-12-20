import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { canonicalWorktreePath } from "@orkestrator/protocol/node/worktree-paths";
import { ContainerLifecycleError } from "@orkestrator/protocol/container-lifecycle";

function overlaps(a: string, b: string): boolean {
  const inside = (child: string, parent: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
    );
  };
  return inside(a, b) || inside(b, a);
}

/**
 * A runtime restart refused or superseded this work. Nothing was dispatched,
 * so it is retryable: a workflow observing an existing turn backs off and
 * reconnects instead of failing the branch.
 */
export class BackendRestartingError extends Error {
  readonly retryable = true;
  constructor(message = "The agent backend is restarting. Try again when it finishes.") {
    super(message);
    this.name = "BackendRestartingError";
  }
}

/** Counts one hold on `key` and returns its idempotent release. */
function hold<K>(counts: Map<K, number>, key: K, onIdle?: (key: K) => void): () => void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (counts.get(key) ?? 1) - 1;
    if (remaining) counts.set(key, remaining);
    else {
      counts.delete(key);
      onIdle?.(key);
    }
  };
}

/**
 * Longer than any admitted worker start or file write may hold its mutation:
 * the exec control process is bounded at 30 seconds.
 */
export const RESTART_MUTATION_DRAIN_MS = 35_000;

/**
 * One backend's admission fence for environments whose runtime is being
 * replaced or whose worktree is being moved, and for the file writes, worker
 * starts and agent submissions those operations must not race. Owned by
 * `EnvironmentOperations` as `fence` and reached through
 * `context.runtime.environments.fence` at call time.
 *
 * In memory on purpose: a replacement or move runs inside one lifecycle queue
 * task of this backend, and a refusal happens before anything is journaled.
 */
export class EnvironmentMutationFence {
  /** Identifies commands issued by the owner of an exclusive reservation. */
  private readonly exclusiveOwner = new AsyncLocalStorage<string>();

  /**
   * Environments whose runtime is being replaced or reset. For the whole
   * operation — quiescing, copying, validating the candidate — no new agent
   * prompt is dispatched: it would reach a runtime about to stop, or none. The
   * refusal happens before anything is journaled, so the prompt definitely did
   * not run and can simply be sent again.
   */
  private readonly replacing = new Map<string, number>();
  private readonly restarting = new Map<string, symbol>();
  private readonly restartOwner = new AsyncLocalStorage<symbol>();

  /**
   * Unlike a move, recovery must be possible during an unacknowledged send.
   * Only this operation can launch the replacement while teardown is in flight.
   * A task inherited from an earlier restart cannot bypass a later one.
   */
  async withBackendRestart<T>(
    environmentId: string,
    run: () => Promise<T>,
    drainMs = RESTART_MUTATION_DRAIN_MS,
  ): Promise<T> {
    this.assertAcceptsAgentWork(environmentId);
    if (this.closingRuntimes.has(environmentId))
      throw new Error("This conversation is being closed. It was not restarted.");
    const owner = Symbol();
    this.restarting.set(environmentId, owner);
    try {
      // A worker start or file write admitted before the fence closed must
      // land before the drain runs, or its late spawn would escape it.
      await this.mutationsSettled(environmentId, drainMs);
      return await this.restartOwner.run(owner, () => this.withReplacement(environmentId, run));
    } finally {
      this.restarting.delete(environmentId);
    }
  }

  /**
   * The restart generation an admission belongs to; changes when a restart
   * begins. A prompt compares it before sending and when its send is
   * acknowledged, so neither crosses into the replacement runtime.
   */
  runtimeGeneration(environmentId: string): number {
    return this.generations.get(environmentId) ?? 0;
  }

  private readonly generations = new Map<string, number>();
  private readonly mutationWaiters = new Map<string, Set<() => void>>();

  private mutationsSettled(environmentId: string, timeoutMs: number): Promise<void> {
    this.generations.set(environmentId, this.runtimeGeneration(environmentId) + 1);
    if (!this.pendingMutations.has(environmentId)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiters = this.mutationWaiters.get(environmentId) ?? new Set();
      this.mutationWaiters.set(environmentId, waiters);
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        if (!waiters.size) this.mutationWaiters.delete(environmentId);
        resolve();
      };
      const timer = setTimeout(() => {
        waiters.delete(done);
        if (!waiters.size) this.mutationWaiters.delete(environmentId);
        reject(
          new Error(
            "A file write or command start is still in progress. Retry the restart when it finishes.",
          ),
        );
      }, timeoutMs);
      waiters.add(done);
    });
  }

  private readonly notifyMutationsIdle = (environmentId: string) => {
    for (const waiter of Array.from(this.mutationWaiters.get(environmentId) ?? [])) waiter();
  };

  /** Reserve file writes and submissions while a journaled Git reset commits. */
  async withExclusiveMutation<T>(
    environmentId: string,
    paths: string[],
    run: () => Promise<T>,
  ): Promise<T> {
    if (this.exclusiveOwner.getStore() === environmentId) return run();
    this.assertAcceptsAgentWork(environmentId);
    if (!this.beginMove(environmentId))
      throw new Error("Environment mutation is already in progress");
    try {
      this.bindMovePaths(environmentId, paths);
      return await this.exclusiveOwner.run(environmentId, run);
    } finally {
      this.endMove(environmentId);
    }
  }

  /**
   * Environments whose local worktree is being moved to another folder. Held
   * from admission until the move settles, so a prompt can neither start an
   * agent in the old folder nor race the activity check that admitted the move.
   */
  private readonly moving = new Set<string>();
  private readonly closingTabs = new Map<string, number>();
  private readonly convertingCoordinators = new Map<string, number>();
  private readonly recoveryPending = new Set<string>();
  private readonly pendingMutations = new Map<string, number>();
  private readonly movingPaths = new Map<string, string[]>();
  private readonly pendingPathWrites = new Map<string, number>();
  private readonly pendingAgentWork = new Map<string, number>();

  isBeingReplaced(environmentId: string): boolean {
    return (this.replacing.get(environmentId) ?? 0) > 0;
  }

  async withReplacement<T>(environmentId: string, run: () => Promise<T>): Promise<T> {
    this.assertNotMoving(environmentId);
    const release = hold(this.replacing, environmentId);
    try {
      return await run();
    } finally {
      release();
    }
  }

  private readonly closingRuntimes = new Map<string, number>();

  /**
   * Held by a permanent close of a runtime (a coordinator conversation) from
   * its first stop until the close is durable. A restart and a close of the
   * same runtime exclude each other, so a restart can never launch a fresh
   * child and credential for a conversation that a close has already stopped.
   */
  beginRuntimeClose(environmentId: string): () => void {
    if (this.restarting.has(environmentId))
      throw new BackendRestartingError(
        "This conversation's backend is restarting. Close it again when the restart finishes.",
      );
    return hold(this.closingRuntimes, environmentId);
  }

  /** Refuse new submissions throughout a coordinator close's safety read and durable removal. */
  beginTabClose(environmentId: string): () => void {
    this.assertAcceptsAgentWork(environmentId);
    if (this.pendingAgentWork.has(environmentId))
      throw new Error("An agent submission is in progress; retry closing after it finishes");
    return hold(this.closingTabs, environmentId);
  }

  /**
   * Refuse new submissions while a coordinator conversation changes role. Its
   * bridge is retired once the role is written, so a prompt admitted in between
   * would be killed mid-turn. Refused, like close, while a submission is
   * still being acknowledged.
   */
  beginCoordinatorConversion(environmentId: string): () => void {
    this.assertAcceptsAgentWork(environmentId);
    if (this.pendingAgentWork.has(environmentId))
      throw new Error("An agent submission is in progress; retry changing agent after it finishes");
    return hold(this.convertingCoordinators, environmentId);
  }

  /** Raw-path writers (including coordinator attachments) share move admission. */
  beginWorktreeMutation(worktreePath: string): () => void {
    const canonical = canonicalWorktreePath(worktreePath);
    for (const [id, paths] of this.movingPaths) {
      if (paths.some((moving) => overlaps(canonical, moving))) {
        if (this.recoveryPending.has(id))
          throw new Error(
            "Move recovery is pending. Restart Orkestrator before editing this worktree.",
          );
        throw new Error("Environment is being moved; retry the file write when the move finishes");
      }
    }
    return hold(this.pendingPathWrites, canonical);
  }

  bindMovePaths(environmentId: string, paths: readonly string[]): void {
    const canonical = paths.map(canonicalWorktreePath);
    for (const pending of this.pendingPathWrites.keys()) {
      if (canonical.some((moving) => overlaps(pending, moving)))
        throw new Error("A file mutation is in progress; retry the move when it finishes");
    }
    this.movingPaths.set(environmentId, canonical);
  }

  setMoveRecoveryPending(environmentId: string, pending: boolean): void {
    if (pending) this.recoveryPending.add(environmentId);
    else {
      this.recoveryPending.delete(environmentId);
      if (!this.moving.has(environmentId)) this.movingPaths.delete(environmentId);
    }
  }

  /** Held until a file write or worker start acknowledges, before any await. */
  beginMutation(environmentId: string): () => void {
    if (this.exclusiveOwner.getStore() === environmentId) return () => {};
    this.assertNotMoving(environmentId);
    return hold(this.pendingMutations, environmentId, this.notifyMutationsIdle);
  }

  /** Synchronous admission, held through setup and dispatch acknowledgement. */
  beginAgentWork(environmentId: string): () => void {
    this.assertAcceptsAgentWork(environmentId);
    return hold(this.pendingAgentWork, environmentId);
  }

  isBeingMoved(environmentId: string): boolean {
    return this.moving.has(environmentId);
  }

  /** Reserves the move fence; false when a move of this environment is already admitted. */
  beginMove(environmentId: string): boolean {
    if (this.moving.has(environmentId)) return false;
    if (this.closingTabs.has(environmentId))
      throw new Error("A tab is being closed; retry the move later");
    if (this.pendingMutations.has(environmentId))
      throw new Error(
        "A file mutation or worker start is in progress; retry the move when it finishes",
      );
    if (this.pendingAgentWork.has(environmentId)) {
      throw new Error(
        "An agent submission is still in progress; wait for it to finish before moving",
      );
    }
    this.moving.add(environmentId);
    return true;
  }

  endMove(environmentId: string): void {
    this.moving.delete(environmentId);
    if (!this.recoveryPending.has(environmentId)) this.movingPaths.delete(environmentId);
  }

  assertNotMoving(environmentId: string | undefined): void {
    const restart = environmentId && this.restarting.get(environmentId);
    if (restart && this.restartOwner.getStore() !== restart)
      throw new BackendRestartingError("The backend is restarting. Try again when it finishes.");
    if (environmentId && this.recoveryPending.has(environmentId))
      throw new Error(
        "Move recovery is pending. Restart Orkestrator before editing or starting work in this environment.",
      );
    if (environmentId && this.moving.has(environmentId)) {
      throw new Error(`Environment is being moved: ${environmentId}`);
    }
  }

  assertAcceptsAgentWork(environmentId: string): void {
    if (this.restarting.has(environmentId))
      throw new BackendRestartingError(
        "The backend is restarting. The prompt was not sent. Try again when it finishes.",
      );
    if (this.closingTabs.has(environmentId))
      throw new Error("A worker tab is being closed; retry the prompt when closing finishes");
    if (this.convertingCoordinators.has(environmentId))
      throw new Error(
        "This coordinator conversation is changing agent. The prompt was not sent; send it again when the change finishes.",
      );
    if (this.recoveryPending.has(environmentId)) this.assertNotMoving(environmentId);
    if (this.moving.has(environmentId)) {
      throw new Error(
        "This environment is being moved to a new folder. The prompt was not sent; send it again when the move finishes.",
      );
    }
    if (this.isBeingReplaced(environmentId)) {
      throw new ContainerLifecycleError(
        "operation-in-progress",
        "This environment's container is being rebuilt. The prompt was not sent; send it again when the rebuild finishes.",
      );
    }
  }
}
