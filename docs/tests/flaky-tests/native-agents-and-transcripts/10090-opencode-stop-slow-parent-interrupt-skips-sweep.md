# OpenCode Stop: a slow parent interrupt used up the settle window before any sweep

- **ID:** 10090
- **Status:** resolved
- **Date observed:** 2026-11-25
- **Base:** `055d961ac` (a push to `main`; CI run 45654500463, job
  139347444742 `Tests (backend)`).
- **Test:** `background shells (2.3.1) > a stop terminates a sub-agent's
  background shell too`
  (`apps/backend/src/core/opencode2/background-subagents.test.ts`).
- **Failure:** `ProviderUnavailableError: OpenCode 2.x stop is still pending`
  from `provider.ts` `abort`, after 470.01 ms.
- **Original command:** the CI `Tests (backend)` shard of the complete
  non-iOS suite (the backend's `test:workspace`).
- **Isolated rerun:** the runner's lone rerun of the file passed (2.3 s,
  "likely a load flake").

## Resolution (2026-12-03)

- **Root cause:** a product bug. `OpenCode2BackgroundWork.stop`
  (`background-subagents.ts`) set its settle deadline before it read the
  session's input head and interrupted the parent. When those took longer
  than the settle window (250 ms in the test, 3 s in production), the poll
  loop broke before its first sweep. The stop never interrupted the running
  child or removed its shell, so the final check found them and the user's
  Stop answered "still pending". A loaded host was enough to hit it in the
  test; a slow OpenCode server could hit it in production.
- **Fix:** parent preparation and descendant cleanup each have a 4 s
  deadline in production. The second phase starts after the parent interrupt
  and allows 3 s for polling and 1 s for final reconciliation. Manual-clock
  tests cover slow parent interrupts followed by a delayed final read, and
  hung requests in each phase.
  New test: `a parent interrupt that outlasts the settle window still stops
  the children and shells` (manual clock; fails without the fix with
  `false`, passes with it).
- **Reproduced:** yes — a temporary `await Bun.sleep(300)` after
  `interruptParent` (reverted) failed the original test with the same
  `stop is still pending` error; with the fix and the same delay it passed.
- **Stress:** `bun scripts/test-under-contention.ts --burners 6 -- bash -c
  'for i in $(seq 15); do bun test src/core/opencode2/background-subagents.test.ts || exit 1; done'`
  (from `apps/backend`): 15 fresh processes, all passed. The `opencode2`
  folder with `service-opencode-stop.test.ts`: 541 pass, 0 fail.
