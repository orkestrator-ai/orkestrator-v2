# Settings machine-strip validation

- **ID:** 9888
- **Status:** resolved
- **Date observed:** 2026-10-24
- **Change under test:** Settings header machine picker, with every per-machine settings section routed to the chosen machine (web renderer, `apps/web/src/lib/backend/*`, root GlobalSettings/SettingsPage tests).
- **Original command:** `mise run test` (default reservations; other worktrees validating concurrently on the same host).
- **Aggregate result:** failed after 543.3 s. Root/support failures caused by the change (GlobalSettings, SettingsPage and test-diagnostic-bounds expectations) were fixed in the same change and their owners pass. The remaining failures were five-second timeouts in files the change does not touch:
  - `bridges/cursor-bridge/src/initial-run.test.ts`: `replaces an unused warm agent when a read-only prompt changes its policy` (5001.32 ms).
  - `apps/desktop/scripts/dev/coordinator-live.test.ts`: `fixture tree digest > names every class of change a coordinator could make` (5013.68 ms).
  - `apps/backend/src/core/coordinator/service.test.ts`: `project coordinator > fetch force, fast-forward sync, remote switching, and divergence stay safe` (5082.51 ms); see [0165](../coordinator-and-multi-review/0165-coordinator-bound-discard-timeout.md).
  - `apps/backend/src/core/environments/move.test.ts`: `restart recovery re-links submodules of an adopted or abandoned copy` (5166.33 ms); see [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md).
- **Owner reruns:** each complete unchanged owner passed alone with `bun test <file>` from its package: backend pair 93 passed (36.97 s), desktop 48 passed (2.42 s), cursor bridge 18 passed (4.41 s).
- **Evidence:** `orkestrator-test-run.TPZZNA/` under the host temporary directory.

No assertion, timeout or skip was changed for these four tests. Shared-host contention is a possible contributor, not an established cause.

## Triage 2026-10-25

Stays open. Root failures were branch defects fixed in the change; the digest, coordinator and move timeouts are tracked in [0258](../coordinator-and-multi-review/0258-coordinator-fixture-digest-aggregate-timeout.md), [0165](../coordinator-and-multi-review/0165-coordinator-bound-discard-timeout.md) and [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md). Next step: add an agent-bridges owner case for `bridges/cursor-bridge/src/initial-run.test.ts` `replaces an unused warm agent when a read-only prompt changes its policy` (5001.32 ms; owner passed alone, 18 passed), then mark this record resolved as a run record.

## Triage (2026-11-15)

Left open. `apps/backend/src/core/coordinator/service.test.ts` and `apps/backend/src/core/environments/move.test.ts` each call `setDefaultTimeout(30_000)`, a budget smaller than `tests/default-test-timeout.ts` (60 s), so the shared default does not govern them; their per-file cases [0165](../coordinator-and-multi-review/0165-coordinator-bound-discard-timeout.md) and [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md) own the fix. The `coordinator-live.test.ts` digest case ([0258](../coordinator-and-multi-review/0258-coordinator-fixture-digest-aggregate-timeout.md)) and the Cursor `initial-run.test.ts` case set no budget for the failing test, so the shared default now covers them; no Cursor owner case exists yet.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** the Cursor initial-run failure was a starved deadline of
  Bun's 5 s default (no budget set for the test, as the 2026-11-15 triage
  notes), its owner passing alone; the digest, coordinator and move
  timeouts are flakes tracked by their owning cases. The root GlobalSettings,
  SettingsPage and test-diagnostic-bounds failures were branch defects fixed
  in the change, not flakes.
- **Fix:** `6302f96c6` (#2306) raised the default test and hook budget to a
  60 s hang watchdog (`tests/default-test-timeout.ts`).
- **Owning cases:**
  - `replaces an unused warm agent when a read-only prompt changes its
    policy` (`bridges/cursor-bridge/src/initial-run.test.ts`): fixed by
    `6302f96c6` (5001.32 ms against the 5 s default, 2026-10-24); the
    agent-bridges owning case requested in the 2026-10-25 triage now exists,
    [1530](../agent-bridges/1530-cursor-initial-run-reaches-cursor-backend.md)
    (resolved).
  - `fixture tree digest > names every class of change a coordinator could
    make` (`apps/desktop/scripts/dev/coordinator-live.test.ts`):
    [0258](../coordinator-and-multi-review/0258-coordinator-fixture-digest-aggregate-timeout.md)
    (resolved).
  - `project coordinator > fetch force, fast-forward sync, remote switching,
    and divergence stay safe` (`apps/backend/src/core/coordinator/service.test.ts`):
    [0165](../coordinator-and-multi-review/0165-coordinator-bound-discard-timeout.md)
    (open).
  - `restart recovery re-links submodules of an adopted or abandoned copy`
    (`apps/backend/src/core/environments/move.test.ts`):
    [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md),
    [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md)
    (resolved).
  - Root GlobalSettings, SettingsPage and test-diagnostic-bounds expectation
    failures: not a flake (caused by the change and fixed in it).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
