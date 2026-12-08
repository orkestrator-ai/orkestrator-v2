# Pipeline reviewer sign-in: first controlled auth poll is missing

- **ID:** 10152
- **Status:** open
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
