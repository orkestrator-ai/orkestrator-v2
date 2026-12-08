# Reviewer sign-in polling timer was missing in the default suite

- **ID:** 10222
- **Status:** open
- **Date observed:** 2026-12-08
- **Base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6` (`main`).
- **Observed head:** `36ec1b912ac6402004555dc2f315d7e03c64ce3d`.
- **Test:** `sign-in recovery in the pipeline inspector > switching reviewers drops the device code and fences an in-flight auth poll`
  (`apps/web/src/components/build-pipeline/PipelineFlowView.test.tsx`).

## Runs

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

## Next check

The failure shows that advancing the controlled timer fired no callback after
the code became visible. On recurrence, check whether the poll was ever
scheduled and whether the scheduled delay matched the delay intercepted by the
test. The available run does not distinguish those paths.
