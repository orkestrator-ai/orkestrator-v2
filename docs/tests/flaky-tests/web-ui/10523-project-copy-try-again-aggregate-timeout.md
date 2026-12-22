# ProjectCopyDialog "Try again" case times out under aggregate load

- **ID:** 10523
- **Status:** resolved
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

## Recurrence (2026-12-22)

- **Branch and base:** `agents-md-split-5dde1314e957-r1` at `c13b81a75`, base
  `27af89592f8991677eaad066eafa124a015a9544`. The branch changes instruction
  files, guides and a repository guard; under `apps/web/src` it changes only
  comments.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run test`
  on Linux (workspace group with 6 worker slots).
- **Failure:** the case failed after 30112.86 ms. The kept output shows the
  dialog still open, but was cut before the assertion, so the failing line is
  not confirmed.
- **Suite counts:** workspace group 51,068 tests, 50,887 passed, 2 failed,
  179 skipped. The other failure was the startup closure budget, which the
  base also failed.
- **Isolated rerun:** the aggregate runner's one-file rerun of the unchanged
  owner passed (`PASSED ALONE … ProjectCopyDialog.test.tsx (5.7s)`).
- **Recurrence check:** `open`.

## Resolution (2026-12-22)

- **Root cause:** `ProjectCopyGitHub` starts its 1,500 ms access poll in an
  effect. React can commit the "Waiting for this worker" text before that
  effect runs, and the test advanced its fake clock as soon as the text
  appeared. The poll was then scheduled from the already advanced time, past
  the test's only tick, so it never read and the copy never retried. The
  product was right; only the test raced.
- **Fix:** the test's `tick` helper waits until the read coordinator has the
  `project-copy-github` poll scheduled before it advances the clock. Every case
  in the group that ticks uses it.
- **Reproduced:** `yes — bun scripts/test-under-contention.ts --core 10 --burners 4 -- bun test --cwd apps/web <owner> -t "Try again waits" --rerun-each=5`
  failed 3 of 5 before the fix with the recorded symptom (one copy call where
  two were expected, 30 s).
- **Stress:** `mise run test:logged -- --name flake-10523 -- bun scripts/test-under-contention.ts --core 11 --burners 4 -- bun test --cwd apps/web ./src/components/federation/ProjectCopyDialog.test.tsx -t "Try again waits" --rerun-each=20`
  passed 20 of 20.
