# Pipeline inspector sign-in poll timer not armed under load

- **ID:** 10186
- **Status:** resolved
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

## Review repair (2026-12-08)

The recorded aggregate validation reproduced the first timer-advance failure
at commit `09b8b61715cea35cfe1d12fc39e22113722da6b6`. The device code became
visible before the passive effect that schedules the poll had run. The test
now waits for the controlled timer to be pending and still requires both
advances and the in-flight read before switching reviewers. The owning file
passed 63 of 63 tests after this change.

## Resolution (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.

- **Root cause:** The code appeared before the passive effect armed the controlled poll. Advancing at that point fired zero callbacks.
- **Fix:** `a539bacb1` already waits for one pending timer in `PipelineFlowView.test.tsx` before advancing. Verified that fix here.
- **Reproduced:** no — already repaired at this base. The December 8 review recorded one failure before repair and 63/63 passing afterwards. The current owner passed five runs with the native sessions owner (375/375 combined) and the affected test passed 10/10 with two CPU burners.
- **Stress:** Five owner runs plus ten focused passes under contention as above.

```bash
mise run test:logged -- --name wweb --show-output -- taskset -c 2,3 bun --cwd=apps/web test src/components/build-pipeline/PipelineFlowView.test.tsx src/lib/node-scope/domains/native-sessions.test.ts --parallel=2 --rerun-each=5 --only-failures
mise run test:logged -- --name wpoll --show-output -- bun scripts/test-under-contention.ts --core 0 --burners 2 -- bun --cwd=apps/web test src/components/build-pipeline/PipelineFlowView.test.tsx --parallel=2 --rerun-each=10 --only-failures -t 'switching reviewers drops'
```
