import type { OperationPatch } from "./types.js";

/**
 * Prompt transfers executing in this process, by request key (counted, so a
 * concurrent replay of the same key does not end the original's claim).
 *
 * The reconciler settles an active prompt-transfer row of the current
 * generation only when no executor holds its key: a stage write that failed
 * after admission leaves such a row behind, and without this it would hold
 * the queue's transfer scope busy until the backend restarted.
 */
const live = new Map<string, number>();

export function claimPromptTransferExecution(requestKey: string): () => void {
  live.set(requestKey, (live.get(requestKey) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (live.get(requestKey) ?? 1) - 1;
    if (count > 0) live.set(requestKey, count);
    else live.delete(requestKey);
  };
}

export function isPromptTransferExecuting(requestKey: string): boolean {
  return live.has(requestKey);
}

/**
 * The review state an abandoned transfer settles to. An interrupt that may
 * have been sent is never repeated; the caller checks the turn and the draft.
 */
export function abandonedPromptTransfer(stage: string | undefined): OperationPatch {
  return {
    state: "interrupted",
    error: { code: "run-interrupted", message: "Check the queue and draft before continuing." },
    stage: stage === "interrupting" ? "interrupt-unconfirmed" : "review-draft",
  };
}
