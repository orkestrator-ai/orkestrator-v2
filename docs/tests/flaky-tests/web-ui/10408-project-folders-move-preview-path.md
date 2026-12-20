# Project folder move test read the "Move to" preview as the moved folder

- **ID:** 10408
- **Status:** resolved
- **Test:** `a start whose reply was lost shows only the outcome of the job it started`
- **File:** `apps/web/src/components/settings/ProjectFolders.test.tsx:301`

## Observation (2026-12-20)

- **Base:** `2164996f4bc1b995cf8645118deab11deaa4d9cd`
- **Branch:** `alerts-panel-9e3da00edda8-r1` at `ce226d1d1`, the Alerts panel.
  It does not touch the project folder settings or their test.
- **Command:** review preparation's
  `mise run test:logged -- --name review-default-tests -- mise run test`,
  workspace group (contention-tolerant) beside the root and bridge groups.
  The web group reported one failure; the backend group passed 21,884 tests.
- **Failure:** `screen.getByText("Folder moved.")` at line 301 found no
  element (test 35.77 ms), right after `findByText("/work/site")` resolved.
- **Isolated rerun:** the file passed 8 of 8 alone, five times in a row
  (`bun test src/components/settings/ProjectFolders.test.tsx` from `apps/web`).
- **Same failure on the base:** ten concurrent copies of the file, three
  rounds, failed this test 3 of 30 on the branch and 4 of 30 in a detached
  worktree at the base commit, so it predates the branch.

## Resolution (2026-12-20)

- **Root cause:** the "Move to" preview renders the chosen destination as
  one `<p>` whose own text is `/work/site`, so `findByText("/work/site")`
  matched it while the choice was still open. On an idle host the refresh
  read that clears the choice and shows the moved folder had already landed
  by the first check; under load it had not, and the test asserted
  "Folder moved." while the row still showed the choice and the lost start's
  error. Instrumentation showed the failing runs had seen the start's
  rejection but not yet the refresh read (4 of 5 traces), so the component
  had not finished reconciling. The component behaved as designed.
- **Fix:** the test waits for the choice panel ("Folder name") to close, which
  happens only when the read matches the started job, before it reads the
  folder path and the outcome.
- **Reproduced:** yes. With ten concurrent copies of the file (contention),
  the test failed 3 of 30 before the fix (4 of 30 on the base commit) and
  passed 60 of 60 after it under the same load.
- **Stress:** six rounds of ten concurrent
  `mise exec -- bun test src/components/settings/ProjectFolders.test.tsx`
  runs from `apps/web`: 60 of 60 passed (8 of 8 tests each).
