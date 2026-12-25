/**
 * The user's decision to let a change go on although one named entry failed or
 * gave no result. Only a person's command reaches this
 * (`accept_build_pipeline_test`, `accept_multi_review_test`), which agents and
 * coordinators are refused; a handed-over list has no way to carry one.
 */
import {
  canAcceptChangeTest,
  CHANGE_TEST_LIMITS,
  changeTestResultKey,
  openChangeTests,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";

/**
 * Records the acceptance on the entry, and returns how many entries still
 * block. `resultKey` names the result the user was looking at: a decision about
 * an older one does not carry over to what a later run found.
 */
export function acceptChangeTest(
  state: ChangeTestState | undefined,
  input: { itemId: string; reason: string; resultKey: string },
  now = new Date(),
): number {
  const reason = input.reason.trim();
  if (!reason) throw new Error("Say why this check may be missing or failing");
  if (reason.length > CHANGE_TEST_LIMITS.note) {
    throw new Error(`Keep the reason under ${CHANGE_TEST_LIMITS.note} characters`);
  }
  const item = state?.items.find((entry) => entry.id === input.itemId);
  const headRef = item?.headRef ?? state?.headRef;
  if (!state || !item || !headRef || !canAcceptChangeTest(state, item)) {
    throw new Error(
      "This check is not one that stops the change now, so there is nothing to accept",
    );
  }
  if (changeTestResultKey(item) !== input.resultKey) {
    throw new Error(
      "This check has a newer result than the one you were looking at. Read it, then accept it if you still want to",
    );
  }
  item.accepted = { reason, acceptedAt: now.toISOString(), headRef };
  return openChangeTests(state).length;
}

/**
 * Marks what the results already show as judged, so the step goes on from here
 * instead of asking for another repair on the same commit.
 */
export function settleAcceptedState(state: ChangeTestState): void {
  state.repair = {
    headRef: state.headRef!,
    targets: [
      ...new Set([
        ...(state.repair?.targets ?? []),
        ...state.items.filter((item) => item.alreadyBroken).map((item) => item.target),
      ]),
    ].slice(-1_000),
  };
}
