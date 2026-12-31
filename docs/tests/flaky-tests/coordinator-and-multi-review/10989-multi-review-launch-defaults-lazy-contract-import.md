# Launch defaults still loading because the coordinator contract had not loaded

- **ID:** 10989
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Base commit:** `0cf0ea0d3` (reproduced on `main`'s code). First seen the same day on pull request #3157, whose diff touches neither the test nor the hook.
- **Tests:** `ignores obsolete defaults after reopen while a read is pending` and `ignores obsolete defaults after environment while a read is pending`
- **File:** `apps/web/src/hooks/useMultiReviewLaunchDefaults.test.tsx`
- **Original command:** `mise run test:files -- apps/web/src/hooks/useMultiReviewLaunchDefaults.test.tsx`
- **Worker configuration:** the file alone, on a busy Mac (load average about 100)
- **Failure:** line 66 expected `ready` right after the fresh read resolved and received `loading`.
- **Isolated rerun:** fails alone too: 5 of 5 runs on `main`'s code, both tests in four and only the reopen test in one. GitHub's `Tests (workspace)` job passed both on the pull request.

## Resolution (2026-12-31)

- **Root cause:** the hook reads through the `coordinator` contract, which
  `lazy-domain-api.ts` imports on the first call in a process. A trace of the same steps showed
  the first read reaching the fake node 8 to 100 ms after the test had resolved
  the answer. `act` waits for the promise callbacks already queued and one
  event-loop turn, not for a module import, so it returned while the hook was
  still loading. Once the contract is loaded, the same `act` always sees the
  answer. The hook is correct. Same cause as
  [10755](../design-canvas-and-artifacts/10755-static-document-index-lazy-contract-import.md).
- **A second fault with the same cause:** until the contract had loaded, no
  read had reached the fake node when the test swapped its answer. The read
  meant to be stale then got the fresh answer, so a run that passed that way
  proved nothing about stale answers. A longer wait would have kept this hidden.
- **Fix:** the file makes one read before its tests, which loads the contract,
  and each test asserts that the stale read has reached the node before the
  answer is swapped. No existing assertion changed. A static import of the
  contract, the fix in 10755, is not enough here: the first read would still be
  sent a few promise turns late, after the swap (tried: the new assertion
  failed in 3 of 3 runs).
- **Reproduced:** yes — a temporary 300 ms delay before the contract import in
  `domains/coordinator.ts` failed both tests in 3 of 3 runs before the fix;
  with the fix all three tests passed in 3 of 3 under the same delay.
- **Still proves its point:** with the hook's `cancelled` check removed, the
  fixed reopen and environment tests fail at the assertion after the stale
  answer.
- **Stress:** the original command, twenty times in a row in fresh processes at
  a load average of about 128: 20 of 20 passed.
