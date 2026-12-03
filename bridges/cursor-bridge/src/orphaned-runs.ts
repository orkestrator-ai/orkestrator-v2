/**
 * Runs the SDK closed because the process that owned them had exited.
 *
 * Since 1.5.3 a local run records its owner (pid and process start time), and
 * `Agent.resume` and the next `send` close a run still marked `running` whose
 * owner is gone: `markRunTerminal(..., { status: "CANCELLED", errorCode:
 * "orphaned_process" })`, reported to the caller as
 * `FollowUpRunRecord.closedOrphanRunId`. `send` strips that field before it
 * returns, and `resume` returns only the agent, so the store write is the one
 * place the bridge can see it.
 *
 * This is the evidence to-do 0005 task 4 waited for before using
 * `local.force`: the SDK now recovers a run wedged by a dead process on its
 * own, and each recovery is counted on the session's notice. `force` stays
 * unused; it would also preempt a live owner.
 */
import type { LocalAgentStore } from "@cursor/sdk";
import { CURSOR_ORPHANED_RUN_NOTICE_ID, setConditionNotice } from "./runtime-notices.js";
import type { SessionState } from "./state.js";

/** The error the SDK's local store writes on a run it closed as orphaned. */
export const ORPHANED_PROCESS_ERROR = "orphaned_process";

type Listener = (agentId: string, runId: string) => void;
const listeners = new Set<Listener>();
const observed = new WeakSet<object>();

export function onOrphanedRunClosed(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(agentId: string, runId: string): void {
  for (const listener of listeners) {
    try {
      listener(agentId, runId);
    } catch {
      // An observer must never fail the SDK's store write.
    }
  }
}

function bound(target: object, property: string | symbol): unknown {
  const value = Reflect.get(target, property, target) as unknown;
  return typeof value === "function" ? value.bind(target) : value;
}

/**
 * The same store, with `runs.update` reporting orphan closures after they are
 * written. Everything else passes through untouched. Idempotent.
 */
export function observeOrphanedRunClosures(store: LocalAgentStore): LocalAgentStore {
  if (observed.has(store)) return store;
  const runs = new Proxy(store.runs, {
    get(target, property) {
      if (property !== "update") return bound(target, property);
      return async (input: Parameters<LocalAgentStore["runs"]["update"]>[0]) => {
        const result = await target.update(input);
        const run = input?.run;
        if (run?.status === "cancelled" && run.error === ORPHANED_PROCESS_ERROR) {
          emit(run.agentId, run.runId);
        }
        return result;
      };
    },
  });
  const wrapped = new Proxy(store, {
    get(target, property) {
      return property === "runs" ? runs : bound(target, property);
    },
  });
  observed.add(wrapped);
  return wrapped;
}

/** Count the closure on the session that owns the agent. Synchronous. */
export function noteOrphanedRunClosed(state: SessionState, runId: string): void {
  setConditionNotice(state, {
    id: CURSOR_ORPHANED_RUN_NOTICE_ID,
    method: "closedOrphanRunId",
    severity: "warning",
    source: "provider",
    message: "Cursor closed a run whose process had exited; its unfinished work was not resumed",
    detail: `run ${runId.slice(0, 128)}`,
    countOccurrence: true,
  });
}
