# Pipeline reviewer sign-in: first controlled auth poll is missing

- **ID:** 10152
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`
- **Observed head:** `c23a6825f` on `flaky-sweep-backend-1ba4c1b7af1f-r1`.
- **Test:** `sign-in recovery in the pipeline inspector > switching reviewers drops the device code and fences an in-flight auth poll`
- **File:** `apps/web/src/components/build-pipeline/PipelineFlowView.test.tsx`
- **Failure:** The device code was visible, then the first `timer.advance()` returned 0 where the test expected 1 (92.02 ms).
- **Original command:** `mise run test:logged -- --name review-default-tests -- mise run test` on Linux x86_64. The workspace group ran with six reserved worker slots.
- **Suite counts:** web reported 16,685 pass, 2 fail and 10 skip. The workspace group reported 47,445 pass, 2 fail and 200 skip. The remaining four groups passed.
- **Isolated rerun:** `mise run test:files -- ./apps/web/src/components/build-pipeline/PipelineFlowView.test.tsx` ran the owning file with one worker. All 60 tests passed in 13.89 s.
- **Evidence:** `/tmp/orkestrator-test-run.NOLhcO/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.

## Hypothesis

The test treats the visible device code as evidence that the first poll timer is registered. The failure shows those observations can diverge. The log does not establish whether the timer was scheduled later or was never captured.

## Further observations (2026-12-08)

### Design sweep, reviewed head `36ec1b912ac6402004555dc2f315d7e03c64ce3d`

Observation base: `922113751a42ebfbb30e5f03656ec6ccb55abcf6`.

- `mise run test:logged -- --name review-default-tests -- mise run test`:
  the workspace group ran with six worker slots and reported 47,434 passes,
  five failures and 200 skips. This case failed in 212.95 ms. The test found
  the device code, then expected `timer.advance()` to fire one callback and
  received zero. The complete merge-base result for this file was unavailable.
- The aggregate runner retried the unchanged owning file from `apps/web`
  with `bun test ./src/components/build-pipeline/PipelineFlowView.test.tsx --only-failures --parallel=1`:
  60 passed, zero failed (3.51 s in Bun).
- Evidence: preparation's `validation-05.stderr.txt` and
  `orkestrator-test-run.h9l5fO/rerun-apps-web-src-components-build-pipeline-pipelineflowview-test-tsx.log.gz`.

### Design sweep, reviewed head `4c20b7790ce5a4ffdff5033d89377906283de539`

Observation base: `922113751a42ebfbb30e5f03656ec6ccb55abcf6`. The
same aggregate command failed at the first `timer.advance()` (received 0,
expected 1, 143.40 ms). The reviewer reported that all 60 owning-file tests
passed in isolation. Preparation classified the failure as undetermined.
Evidence: `review-validation-e52940ed-ac1a-493c-989c-41a8b55e8251/validation-05.stderr.txt`.

On a future failure, check when the poll was scheduled and whether its delay
matched the delay intercepted by the test.

## Resolution (2026-12-16)

Base `fc552f5ce`, macOS arm64, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.
Same test and failure as [10190](10190-pipeline-reviewer-switch-auth-poll.md). The counts below are shared.

- **Root cause:** The code appears when React commits the details. A passive effect arms the initial poll later. Finding the text did not guarantee a timer was ready to advance.
- **Fix:** Already in `a539bacb1` (#2714). The test waits for exactly one pending timer before advancing. Both advance counts and the check for two auth reads remain. No further code change.
- **Reproduced:** yes — delayed initial timer registration by 150 ms in a temporary local probe. With just the first pending-count wait removed to restore the old sequence, `mise run test:logged -- --name poll-delay --show-output -- bun --cwd=apps/web test ./src/components/build-pipeline/PipelineFlowView.test.tsx --parallel=1 --rerun-each=5 -t 'switching reviewers'` failed 5/5 (expected 1, received 0). Restoring the wait under the same delay passed 5/5. Removed the delay.
- **Stress:** `mise run test:logged -- --name poll-owner --show-output -- bun scripts/test-under-contention.ts --burners 3 -- bun --cwd=apps/web test ./src/components/build-pipeline/PipelineFlowView.test.tsx --parallel=1 --rerun-each=5 --only-failures` passed 345/345 (five full runs, three unpinned burners). The node client was fake throughout.
