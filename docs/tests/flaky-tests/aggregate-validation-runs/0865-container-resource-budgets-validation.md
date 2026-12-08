# Container resource budgets validation

- **ID:** 0865
- **Status:** resolved
- **Date observed:** 2026-10-25
- **Change under test:** todo 0022. The built-in default container budget
  (`packages/protocol/src/container-resources.ts`,
  `apps/backend/src/core/containers/resources.ts`, `commands-containers.ts`),
  the `setContainerResourceLimits` storage setter, the Settings and
  environment resources UI, and the benchmark and workload harnesses.
- **Original command:** `mise run test` (default reservations). It waited
  578 s for worker slots shared with other worktrees' runs; the host load
  average was about 50 on 18 cores.
- **Aggregate result:** failed after 1729.4 s, with the workspace group
  failing. Backend reported 11292 passed and 2 failed; web 9661 passed and 0
  failed. Every failure is in a file the change does not touch:
  - `apps/backend/src/core/transcript-artifacts/content-server.engines.test.ts`:
    `executable document policy in chromium` (5002.84 ms).
  - `apps/backend/src/core/opencode-host-start.test.ts`: `local OpenCode
    server starts on one host > shutdown between database-lock attempts
    prevents a retry spawn`.
  - `apps/desktop/tests/preview-transport-manager.test.ts`:
    `PreviewTransportManager (desktop tunnel end to end) > hiding does not
    close the listener; the last release retires it and frees the
    attachment`; see
    [9887](../previews-annotations-and-gateway/9887-preview-transport-attachment-release-timing.md).
  - `apps/desktop/scripts/dev/coordinator-live.test.ts`: `fixture tree digest
    > names every class of change a coordinator could make` (5021.15 ms); see
    [0258](../coordinator-and-multi-review/0258-coordinator-fixture-digest-aggregate-timeout.md).
- **Owner reruns (unchanged files, alone, default timeouts):** both backend
  files passed together (48 passed, 0 failed), and both desktop files passed
  together (68 passed, 0 failed).
- **Evidence:** `orkestrator-test-run.ytqcGR/` under the host temporary
  directory.

No assertion, timeout or skip was changed. Shared-host contention is a
possible contributor, not an established cause. The aggregate exit stays
failed.

## Triage (2026-11-15)

Left open. Two of the four failures are five-second timeouts the shared default in `tests/default-test-timeout.ts` now covers, but the `PreviewTransportManager` case is owned by [9887](../previews-annotations-and-gateway/9887-preview-transport-attachment-release-timing.md) and the OpenCode host-start case has no recorded duration, and `coordinator-live.test.ts` carries its own explicit budget for another test; this case is not resolved on the default alone.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** the Chromium engine failure was a starved deadline at Bun's
  5 s default on a loaded host (load about 50 on 18 cores), and its owner
  passed alone; the other three failures are flakes already tracked by their
  owning cases.
- **Fix:** `6302f96c6` (#2306) raised the default test and hook budget to a
  60 s hang watchdog (`tests/default-test-timeout.ts`).
- **Owning cases:**
  - `executable document policy in chromium`
    (`apps/backend/src/core/transcript-artifacts/content-server.engines.test.ts`):
    fixed by `6302f96c6` (5002.84 ms against the 5 s default, 2026-10-25);
    also [0507](../design-canvas-and-artifacts/0507-artifact-engine-chromium-hook-timeout.md)
    (resolved).
  - `local OpenCode server starts on one host > shutdown between
    database-lock attempts prevents a retry spawn`
    (`apps/backend/src/core/opencode-host-start.test.ts`):
    [0723](../backend-services-and-tooling/0723-opencode-host-shutdown-retry-race.md)
    (resolved; test removed with OpenCode 1.x).
  - `PreviewTransportManager (desktop tunnel end to end) > hiding does not
    close the listener; the last release retires it and frees the attachment`
    (`apps/desktop/tests/preview-transport-manager.test.ts`):
    [9887](../previews-annotations-and-gateway/9887-preview-transport-attachment-release-timing.md)
    (resolved).
  - `fixture tree digest > names every class of change a coordinator could
    make` (`apps/desktop/scripts/dev/coordinator-live.test.ts`):
    [0258](../coordinator-and-multi-review/0258-coordinator-fixture-digest-aggregate-timeout.md)
    (resolved).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
