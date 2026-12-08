# Transcript-scroll review validation

- **ID:** 0958
- **Status:** resolved
- **Date observed:** 2026-10-26
- **Change under test:** release follow for idle, unclassified upward departures; document the public at-bottom UI contract; deterministic latest-arrival lifecycle and browser regressions.

`mise run test:logged -- --name repository-tests -- mise run test` exited 1
in 708.2 s. Web reported 9,845 passed, 10 skipped and zero failed. All other
workspace packages except backend passed, as did bridges and the protocol
lockfile. Backend reported 11,785 passed, 97 skipped and two failures in
`apps/backend/src/core/environments/move.test.ts`, both five-second timeouts:

- `move_environment > a failed submodule re-link restores the original checkout`
  (5,049.66 ms).
- `restart recovery re-links submodules of an adopted or abandoned copy`
  (5,048.09 ms), previously tracked in
  [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md).

The complete unchanged backend owner passed with one worker in 41.2 s:
`mise run test:logged -- --name environment-move-owner -- bun test --cwd apps/backend ./src/core/environments/move.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures`.
No backend implementation, assertion, timeout or skip changed.

The original root group exercised an intermediate scroll implementation and
failed the growth/follow-pause hook regression. That implementation was
replaced, not classified as a flake. The final controller regressions and all
90 hook cases passed. The complete root and agent-support group then passed
with two workers in 78.8 s (`final-root-tests`). Compensation fixtures now
model an actual shrinking scroll height, and the pointer-release test also
checks that compensation leaves the navigation generation unchanged.

`mise run test:logged -- --name browser -- mise run test:browser` reported
744 passed, 102 skipped and 20 failed in 381.0 s. Source edits continued during
this intermediate run, so it is not proof of the final implementation. Failures
were in AgentLaunchDialog, desktop MonacoRuntime, eight desktop MultiReviewFlow
phase cases and nine desktop TranscriptArrival cases.

After the final controller change, the complete four owning browser files ran
with one worker on fixture port 1439:
`ORKESTRATOR_E2E_PORT=1439 mise run test:logged -- --name browser-failures-isolated -- bunx playwright test --config e2e/playwright.config.ts AgentLaunchDialog.spec.ts MonacoRuntime.spec.ts MultiReviewFlow.spec.ts TranscriptArrival.spec.ts --workers=1`.
This reported 121 passed, five skipped and two failed in 193.2 s. Only the
native branch suggestion remained broken on both viewports (`rel` rather than
`release/2.0`), matching the previously established base-commit failure in
[0825](0825-dependency-upgrades-0032-validation.md). No assertion, timeout or
skip in those four owners changed.

The final `NativeFollowStability.spec.ts` owner passed all four desktop/mobile
cases in 7.7 s with two workers on port 1439. It covers both streaming without
button flicker and a bare programmatic departure that remains away after the
dock lays out. `mise run check` passed. The initial component failure prevented
the chained public-site suite from starting; its separate one-worker run
passed in 15.5 s (`public-browser`, port 1440).

Evidence under the host temporary directory:

- `orkestrator-test-run.WHy6xi/repository-tests.log.gz` and
  `orkestrator-test-run.h6nVWG/` (original repository group logs).
- `orkestrator-test-run.8qQ7JR/browser.log.gz` (original browser run).
- `orkestrator-test-run.SFkyGa/browser-failures-isolated.log.gz` (owning browser reruns).

The broad commands remain non-green. Backend owner intermittence is confirmed;
shared-host contention is a hypothesis. The final focused scroll checks pass.


## Goal review validation — 2026-10-31

The full component-browser rerun completed with 988 passed, 106 skipped and the
two native branch-picker failures in `e2e/AgentLaunchDialog.spec.ts:18` (mobile
and desktop Chromium). The unchanged owner retained both failures alone, with
two manual-entry cases passing: the field stayed `rel` rather than selecting
`release/2.0`. It is not newly classified as flaky.

The initial default port belonged to another checkout. Both the full rerun and
owner rerun used `ORKESTRATOR_E2E_PORT=54123`; no other checkout's server was
stopped. Evidence: `orkestrator-test-run.uvQKxe/review-browser.log.gz` and
`orkestrator-test-run.6h3q1i/goal-branch-picker.log.gz` in the host temporary
directory. No native-picker code, assertion, timeout or skip changed.

## Triage (2026-11-15)

Left open. `apps/backend/src/core/environments/move.test.ts` calls `setDefaultTimeout(30_000)`, smaller than the shared 60 s default in `tests/default-test-timeout.ts`, so that default does not govern the two submodule-move timeouts; [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md) and [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md) own them. The root-group and browser items in this case are not default-budget failures.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** the two environment-move submodule timeouts are flakes
  tracked by their owning cases. The root hook failure exercised an
  intermediate implementation that was replaced, and the 20-failure browser
  run ran while source edits continued; after the final change every browser
  owner passed alone except the native branch suggestion, a deterministic
  spec bug.
- **Fix:** `ca85b9ce4` (#1530) fixed the native branch suggestion spec; none
  in this change for the rest.
- **Owning cases:**
  - `move_environment > a failed submodule re-link restores the original
    checkout` (`apps/backend/src/core/environments/move.test.ts`):
    [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md)
    (resolved).
  - `restart recovery re-links submodules of an adopted or abandoned copy`
    (same file):
    [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md)
    (resolved).
  - Growth/follow-pause hook regression (root group): not a flake
    (intermediate implementation, replaced in the change).
  - `selects a native branch suggestion with the keyboard and confirms`
    (`e2e/AgentLaunchDialog.spec.ts`): not a flake, fixed by `ca85b9ce4`.
  - `e2e/MonacoRuntime.spec.ts` (desktop):
    [9865](../web-ui/9865-monaco-runtime-browser-startup.md) (resolved).
  - Eight desktop phase cases (`e2e/MultiReviewFlow.spec.ts`):
    [1120](../coordinator-and-multi-review/1120-multireview-flow-parallel-reload-timeouts.md)
    (resolved).
  - Nine desktop cases (`e2e/TranscriptArrival.spec.ts`):
    [0382](../web-ui/0382-component-browser-parallel-load.md) (open).
- **Reproduced:** no - sweep closure from the recorded evidence.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
