import type { AgentsMdMergeResult } from "../agents-md-merge.js";
import type { AgentsMdPrResult } from "../agents-md-pr.js";
import { KeyedSingleFlight } from "../keyed-single-flight.js";
import { WorkerTabCloseAdmission } from "../worker-tab-close-admission.js";

const MAX_UNSAVED_RECEIPTS = 256;

/**
 * Coordinator requests in flight in one backend: receipt attempts per
 * coordinator and request id (`withCoordinatorReceipt`), AGENTS.md pull
 * request runs and merge attempts per request key (`openAgentsMdPullRequest`,
 * `mergeAgentsMdPullRequest`), and the worker tab close admission (`workerTabs`). Owned by
 * `BackendRuntime` as `coordinatorRequests` and reached through
 * `context.runtime` at call time.
 */
export class CoordinatorRequestFlights {
  private readonly receipts = new Map<string, Promise<Record<string, unknown>>>();
  /**
   * Results of actions that ran but whose receipt could not be saved, so an
   * identical retry in this backend replays them instead of acting again.
   * Bounded; the oldest is dropped first.
   */
  private readonly unsaved = new Map<
    string,
    { payloadHash: string; result: Record<string, unknown> }
  >();
  private readonly agentsMdPullRequests = new KeyedSingleFlight<AgentsMdPrResult>();
  private readonly agentsMdMerges = new KeyedSingleFlight<AgentsMdMergeResult>();
  /** Fences a worker tab close against a delegation to that tab being persisted. */
  readonly workerTabs = new WorkerTabCloseAdmission();

  /** The receipt attempt in flight for `key`, if any. */
  receiptAttempt(key: string): Promise<Record<string, unknown>> | undefined {
    return this.receipts.get(key);
  }

  /** Records `attempt` as the one in flight for `key` until it settles. */
  async trackReceiptAttempt(
    key: string,
    attempt: Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    this.receipts.set(key, attempt);
    try {
      return await attempt;
    } finally {
      if (this.receipts.get(key) === attempt) this.receipts.delete(key);
    }
  }

  /** An action result whose receipt is still unsaved, if any. */
  unsavedReceipt(key: string) {
    return this.unsaved.get(key);
  }

  rememberUnsavedReceipt(key: string, payloadHash: string, result: Record<string, unknown>): void {
    this.unsaved.delete(key);
    this.unsaved.set(key, { payloadHash, result });
    while (this.unsaved.size > MAX_UNSAVED_RECEIPTS) {
      const oldest = this.unsaved.keys().next().value;
      if (oldest === undefined) break;
      this.unsaved.delete(oldest);
    }
  }

  forgetUnsavedReceipt(key: string): void {
    this.unsaved.delete(key);
  }

  /** Joins the request key's AGENTS.md pull request run, or starts one. */
  joinAgentsMdPullRequest(
    key: string,
    open: () => Promise<AgentsMdPrResult>,
  ): Promise<AgentsMdPrResult> {
    return this.agentsMdPullRequests.run(key, open);
  }

  /** Joins the request key's merge attempt, or starts one. */
  joinAgentsMdMerge(
    key: string,
    merge: () => Promise<AgentsMdMergeResult>,
  ): Promise<AgentsMdMergeResult> {
    return this.agentsMdMerges.run(key, merge);
  }
}
