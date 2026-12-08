# Pipeline inspector sign-in poll timer not armed under load

- **ID:** 10186
- **Status:** open
- **Test:** `sign-in recovery in the pipeline inspector > switching reviewers drops the device code and fences an in-flight auth poll`
- **File:** `apps/web/src/components/build-pipeline/PipelineFlowView.test.tsx:1135`

## Observation (2026-12-08)

- **Base:** `e8b97dc8533103b86b954323d9b6ecabc2e952e6`
- **Branch:** UI-performance item 2005 (lighter lists and polls), uncommitted
  work on that base. The change does not touch the pipeline inspector's
  sign-in flow.
- **Command:** `mise run test:changed`, workspace group
  (`bun scripts/bun-test-tier.ts apps/web src -- --only-failures --parallel=2`),
  run alongside the root, bridge and node-only groups. The workspace group
  reported 47824 tests: 47623 pass, 1 fail, 200 skip (272.9 s).
- **Failure:** after the device code appeared, the first
  `expect(timer.advance()).toBe(1)` received `0` (47.5 ms): the controlled
  `PIPELINE_SIGN_IN_POLL_MS` timeout had not been scheduled yet when the test
  advanced it.
- **Isolated rerun:** the runner's own isolated rerun passed (2.0 s), and
  `mise run test:files -- apps/web/src/components/build-pipeline/PipelineFlowView.test.tsx`
  passed 60 of 60.
- **Hypothesis:** the poll is armed after an async step that follows the code
  render (the first `get_native_agent_auth_status` answer), and under
  parallel load that step had not settled before the `act` that advances the
  timer. Waiting for the timer to be pending, rather than for the code text,
  would remove the ordering assumption. Not reproduced.
