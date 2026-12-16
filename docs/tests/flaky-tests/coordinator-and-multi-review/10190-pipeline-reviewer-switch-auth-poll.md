# Reviewer switch sees no authentication poll on the fake timer

- **ID:** 10190
- **Status:** resolved
- **Observed:** 2026-12-08
- **Branch base:** `2ad2cadb033c19091f22e939445d866b948da51d`
- **Test:** `sign-in recovery in the pipeline inspector > switching reviewers drops the device code and fences an in-flight auth poll`
- **File:** `apps/web/src/components/build-pipeline/PipelineFlowView.test.tsx:1135`

The validation run at `8ae4c6c36` used
`mise run test:logged -- --name review-default-tests -- mise run test`.
The web workspace worker reported that `timer.advance()` returned 0 where the
test expected 1. The test failed in 91.27 ms. The aggregate and focused
commands together reported 24,060 passes and five failures from the available
summaries. Some aggregate workers lacked closing summaries.

The default runner retried the complete owning file with one worker slot and
reported `PASSED ALONE` after 4.8 seconds. The review package did not report a
complete merge-base result for this file. The failure's root cause is unconfirmed.

## Resolution (2026-12-16)

Base `fc552f5ce`, macOS arm64, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.
Same test and failure as [10152](10152-pipeline-reviewer-auth-controlled-poll-missing.md). The counts below are shared.

- **Root cause:** The code appears when React commits the details. A passive effect arms the initial poll later. Finding the text did not guarantee a timer was ready to advance.
- **Fix:** Already in `a539bacb1` (#2714). The test waits for exactly one pending timer before advancing. Both advance counts and the check for two auth reads remain. No further code change.
- **Reproduced:** yes — delayed initial timer registration by 150 ms in a temporary local probe. With just the first pending-count wait removed to restore the old sequence, `mise run test:logged -- --name poll-delay --show-output -- bun --cwd=apps/web test ./src/components/build-pipeline/PipelineFlowView.test.tsx --parallel=1 --rerun-each=5 -t 'switching reviewers'` failed 5/5 (expected 1, received 0). Restoring the wait under the same delay passed 5/5. Removed the delay.
- **Stress:** `mise run test:logged -- --name poll-owner --show-output -- bun scripts/test-under-contention.ts --burners 3 -- bun --cwd=apps/web test ./src/components/build-pipeline/PipelineFlowView.test.tsx --parallel=1 --rerun-each=5 --only-failures` passed 345/345 (five full runs, three unpinned burners). The node client was fake throughout.
