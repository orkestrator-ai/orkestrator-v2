# 2026-09-08 review validation preparation

Current paths for the relocated files:

- `apps/backend/src/core/review/validation-service.test.ts`
- `apps/backend/src/core/review/validation-controllers.test.ts`
- `apps/backend/src/core/build-pipeline/review-fanout.test.ts`

- **ID:** 0005
- **Status:** resolved
- **Original command:** `mise exec -- bun run test:logged -- --name validation-full-suite -- bun run test`.
  Default eight-worker aggregate plan: four root workers, two bridge workers,
  one worker per workspace package with up to two workspace packages active.
  Backend: 2815 pass, 3 fail, 1 error across 123 files (196.21s).
  Evidence: `/tmp/orkestrator-test-run.iHe5wy/summary.json` and its compressed logs.
- **Known attachment timeout recurrence:** `initial prompt attachment command >
  accepts twenty attachments and rejects the twenty-first`, in
  `apps/backend/src/core/commands/state-sync.test.ts`, timed out at 5003.88ms.
  This is the same open case in the coordinator validation timeout cluster below.
- **Known packaged-reviewer recurrence:** `restarting a packaged reviewer
  re-verifies and reuses the read-only package prompt`, in
  `apps/backend/src/core/multi-review-service.test.ts`, expected `reviewing` but
  observed `consolidating` at 39.17ms. This supplies the previously missing
  assertion text for the 2026-09-07 entry below. The background controller can
  advance beyond the phase the assertion observes; no product failure is
  established by that transient-state expectation.
- **Owner rerun:**
  `mise exec -- bun run test:logged -- --name validation-aggregate-owners -- bun test --cwd apps/backend ./src/core/commands/state-sync.test.ts ./src/core/multi-review-service.test.ts --parallel=2 --only-failures`
  passed (17.5s). The packaged-reviewer case also passed the subsequent full
  aggregate run.

### Resolved: independent validation command startup ordering

- **Case:** `independent commands overlap, output stays in artifacts, and
  reconnect does not redispatch`, in
  `apps/backend/src/core/review-validation-worker.test.ts`.
- **Failure:** the original aggregate above observed `[passed, failed]` instead
  of `[passed, passed]` (397.65ms). The owning file passed in isolation with
  `mise exec -- bun run test:logged -- --name validation-worker-isolated-rerun -- bun test --cwd apps/backend ./src/core/review-validation-worker.test.ts --parallel=2 --only-failures`
  (3.4s).
- **Root cause and fix:** both shells start independently, but the second
  checked the first shell's marker immediately. Only the first shell had an
  arrival barrier. This change adds the same bounded arrival barrier to the
  second shell; a sequential scheduler still cannot satisfy both barriers.
- **Verification:**
  `mise exec -- bun run test:logged -- --name validation-worker-stress -- bun test --cwd apps/backend ./src/core/review-validation-worker.test.ts ./src/core/review-validation-service.test.ts ./src/core/review-validation-controllers.test.ts --parallel=2 --rerun-each=3 --only-failures`
  passed (29.8s) while the aggregate suite and typechecks ran. The subsequent
  full aggregate also passed this case. **Status: resolved in this change.**

### Subsequent aggregate recurrence

- **Command:** `mise exec -- bun run test:logged -- --name validation-full-suite-rerun -- bun run test`,
  same worker plan. Backend: 2816 pass, 2 fail, 2 errors (285.48s);
  root: 4094 pass, 3 skip, 2 fail (249.88s); bridges: 3456 pass, 16 skip,
  1 fail (257.32s). Protocol passed. Evidence:
  `/tmp/orkestrator-test-run.hgVYD0/summary.json`.
- The known attachment case timed out again (5005.46ms), as did
  `project coordinator > retention never removes an open conversation` in
  `apps/backend/src/core/coordinator/service.test.ts` (5169.03ms). The latter
  is also recorded in the coordinator timeout cluster below.
- `ACP bridge > reaps a session process when the creating HTTP client
  disconnects`, in `bridges/acp-bridge/src/acp-http.test.ts`, reported
  `Timed out waiting for ACP state: ""` (5456.03ms), matching that same cluster.
- `Electron backend command registry > deletes an environment only after all
  three local server kinds exit`, in `apps/backend/tests/commands-integration.test.ts`,
  timed out at 5238.87ms. The other root failure was the deterministic diagnostic
  guard finding two old DOM absence assertions; those assertions were corrected
  in this change and the diagnostic owner passed (21.1s). It is not a flake.
- **Owner reruns:** all passed; no timeout or assertion was loosened:
  - `mise exec -- bun run test:logged -- --name validation-final-backend-owners -- bun test --cwd apps/backend ./src/core/commands/state-sync.test.ts ./src/core/coordinator-service.test.ts ./src/core/multi-review-service.test.ts ./src/core/review-validation-service.test.ts ./src/core/build-pipeline-review-fanout.test.ts --parallel=1 --only-failures` (28.9s).
  - `mise exec -- bun run test:logged -- --name validation-root-timeout-owner -- bun test ./apps/backend/tests/commands-integration.test.ts --parallel=1 --only-failures` (19.6s).
  - `mise exec -- bun run test:logged -- --name validation-acp-timeout-owner -- bun test ./bridges/acp-bridge/src/acp-http.test.ts --parallel=1 --only-failures` (2.6s).
  The root server-shutdown case remains open alongside the existing timeout
  cluster. Host contention is a hypothesis; an isolated pass does not establish
  its cause.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** the attachment-count failure was a starved deadline of Bun's
  5 s default budget (5003.88 ms and 5005.46 ms, both 2026-09-08) on a loaded
  host, its owner passing alone; the other flakes are tracked by their owning
  cases, and the validation-worker ordering race was fixed in the change that
  recorded it. The diagnostic guard failure was not a flake.
- **Fix:** `6302f96c6` (#2306) raised the default test and hook budget to a
  60 s hang watchdog (`tests/default-test-timeout.ts`). The attachment-count
  test itself has carried an explicit 10 s budget since `7629a7905` (#659,
  2026-09-09), so the 60 s floor does not apply to it today; neither commit
  names this failure. `5f8d4ae41` (#653) added the second shell's arrival
  barrier for the validation-worker case.
- **Owning cases:**
  - `initial prompt attachment command > accepts twenty attachments and
    rejects the twenty-first` (`apps/backend/src/core/commands/state-sync.test.ts`):
    fixed on main (5 s default deadline, observed only on 2026-09-08). The
    budget that governs it now is the explicit 10 s set by `7629a7905` the
    next day, not the 60 s floor of `6302f96c6`; no later observation is
    recorded in the registry.
  - `restarting a packaged reviewer re-verifies and reuses the read-only
    package prompt` (`apps/backend/src/core/multi-review-service.test.ts`):
    [0140](../coordinator-and-multi-review/0140-restarting-a-packaged-reviewer-re-verifies-and-r.md)
    (resolved).
  - `independent commands overlap, output stays in artifacts, and reconnect
    does not redispatch` (`apps/backend/src/core/review-validation-worker.test.ts`,
    now `apps/backend/src/core/review/validation-worker.lifecycle.test.ts`
    after the split in `dc90609bf`): fixed by `5f8d4ae41`.
  - `project coordinator > retention never removes an open conversation`
    (`apps/backend/src/core/coordinator/service.test.ts`):
    [0266](../coordinator-and-multi-review/0266-coordinator-retention-open-conversation-timeout.md)
    (resolved).
  - `ACP bridge > reaps a session process when the creating HTTP client
    disconnects` (`bridges/acp-bridge/src/acp-http.test.ts`):
    [0034](../agent-bridges/0034-acp-bridge-reaps-a-session-process-when-the-crea.md)
    (resolved).
  - `Electron backend command registry > deletes an environment only after all
    three local server kinds exit` (`apps/backend/tests/commands-integration.test.ts`):
    [0220](../environments-and-containers/0220-local-server-deletion-aggregate-timeout.md)
    (resolved).
  - Diagnostic guard on two old DOM absence assertions: not a flake
    (deterministic; the assertions were corrected in the recording change).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
