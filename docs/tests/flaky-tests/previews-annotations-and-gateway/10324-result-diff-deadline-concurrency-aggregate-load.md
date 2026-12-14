# Result diff deadline test: failed under aggregate load

- **ID:** 10324
- **Status:** open
- **Date observed:** 2026-12-13

Test: `advisory result diffs > stops at the deadline and refuses diffs past
the concurrency limit` in
`apps/backend/src/core/web-annotations/result-diff.test.ts`.

No existing index entry matched this file; this records a new case, not a
counted recurrence.

## Observation

- **Branch:** `backend-ticket-persistence-5d72a76aa6ae-r1` (Backend ownership
  04, Kanban ticket persistence), base `7b7788268`, tested commit
  `9e794d9fa`. The branch does not change `apps/backend/src/core/web-annotations/`.
- **Original command:**
  `ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=6000000 mise run test:logged -- --name review-default-tests-rerun -- mise run test`,
  run while other worktrees' aggregates held the host (16 of 16 worker slots
  reserved at times). The failure was in the workspace group (backend
  `test:workspace`).
- **Failure:** `error: stopped`, reported at line 445
  (`pending.reject(new Error("stopped"))`), test duration 87.99 ms. The
  rejection of the test's own pending decode was reported as the test's
  error rather than reaching the expected `decode-failed` reason.
- **Counts:** the workspace group failed after 509.7 s with this one failure
  (backend: 1 fail); every other group passed.

## Isolated rerun

The aggregate's own rerun of the owning file alone passed (1.7 s): "PASSED
ALONE … likely a load flake".

## Assessment

Unconfirmed hypothesis: the test gives the diff a 30 ms deadline and then
rejects a decode promise it created up front. If a loaded host lets the
deadline pass before the service has attached a handler to that promise,
the rejection is unhandled when the test raises it, and Bun fails the test
with the rejection's message. The fixed `Bun.sleep(5)` and `Bun.sleep(1)`
waits in the same test are also shorter than a loaded host guarantees.

## Next evidence

Reproduce under `scripts/test-under-contention.ts` with `--rerun-each`, and
check whether the service attaches a handler to the decode promise before the
deadline can fire. If it does not, the abandoned decode's rejection is a
product-side unhandled rejection, not only a test timing issue.
