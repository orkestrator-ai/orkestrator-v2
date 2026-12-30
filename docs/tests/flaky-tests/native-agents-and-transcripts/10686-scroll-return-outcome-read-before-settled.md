# Returning to a saved row: the outcome is read before the move settles

- **ID:** 10686
- **Status:** resolved
- **Date observed:** 2026-11-17 (macOS) and later. The sightings were recorded
  only in the aggregate case
  [9959](../aggregate-validation-runs/9959-qualification-tooling-review-runs-under-host-load.md).
- **File:** `apps/web/src/hooks/useVirtuosoScrollState.return.test.ts`
- **Test:** `returning a detached reader to their semantic place > a remount after
  a reflow restores the persisted row at its viewport offset`
- **Failure:** `lastOutcome` was `null` instead of `"converged"`, although the
  scroll position was already right.

## Resolution (2026-12-30)

- **Root cause:** the controller writes the position some animation frames before
  the move settles and its outcome is recorded. The test waited for the position
  and read the outcome at once. The earlier repair in 9959 covered the return to
  the end, not this test. No product fault.
- **Fix:** the test controls the animation frames and runs them until none is
  left, then asserts the position and the outcome.
- **Reproduced:** yes — delaying each frame by 60 ms failed the old test 2 of 2
  times. The fixed test no longer depends on real frames.
- **Stress:** `bun scripts/test-under-contention.ts --core N --burners 3 -- bun
  test src/hooks/useVirtuosoScrollState.return.test.ts` in `apps/web`, in 12 fresh
  processes on one pinned core, beside eight other files stressed the same way: 12
  of 12 passed.
