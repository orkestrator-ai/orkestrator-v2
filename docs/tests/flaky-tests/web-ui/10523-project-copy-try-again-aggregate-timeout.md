# ProjectCopyDialog "Try again" case times out under aggregate load

- **ID:** 10523
- **Status:** open
- **Date observed:** 2026-12-22
- **Test:** `portable worker GitHub access that was saved earlier > Try again waits for a grant that has not synced, then retries the copy`
- **File:** `apps/web/src/components/federation/ProjectCopyDialog.test.tsx:649`
- **Branch and base:** `coordinator-hooks-432128667320-r1` at `10fb90a61`, base
  `9c4813aef52dfa92cbbc2152de970596e131e484`. The branch changes coordinator
  mail and its transcript rows; it changes no federation or project-copy code.
- **Original command:**
  `mise run test:logged -- --name review-default-tests -- mise run test` on
  Linux (18 CPUs, workspace group with 6 worker slots).
- **Failure:** the `waitFor` at line 662 ran out after 30030.33 ms:
  `copy_project_to_node` had been called once (`Expected length: 2, Received
  length: 1`), so the retried copy never started. `Waiting for this worker`
  had been found just before.
- **Suite counts:** workspace group 50,628 tests, 50,430 passed, 1 failed,
  197 skipped. The same command passed this file earlier the same day at
  `70867b4de`.
- **Isolated rerun:** the aggregate runner's one-file rerun of the complete
  unchanged owner passed
  (`PASSED ALONE … ProjectCopyDialog.test.tsx (3.9s)`).
- **Hypothesis (unconfirmed):** the test advances its fake clock once, right
  after the waiting text appears. If the dialog schedules its next access read
  after that tick, nothing fires it and no wait is long enough. Case 0783 is
  another case of this file, a five-second outer deadline since resolved.
- **Next evidence:** the number of access reads and the timers pending on the
  fake clock when line 662 fails.
