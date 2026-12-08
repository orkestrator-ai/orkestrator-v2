# Reviewer switch sees no authentication poll on the fake timer

- **ID:** 10190
- **Status:** open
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
