# OpenCode job stop outlasts a 250 ms settle window under load

- **ID:** 10497
- **Status:** resolved
- **Date observed:** 2026-12-22
- **Base commit:** `3779490eac7c89a1dd2dc3286ebe7d4c6e56aa29`
- **Test:** `background jobs from job events > a stop cancels sub-agent and media jobs and reads working until they settle`
- **File:** `apps/backend/src/core/opencode2/job-events.test.ts`
- **Original command:** `mise run test` in a Build pipeline's package validation on macOS.
- **Failure:** `ProviderUnavailableError: OpenCode 2.x stop is still pending`
  from `provider.ts` `abort`, after 382.69 ms.
- **Suite counts:** 50,608 tests, 50,369 pass, 2 fail, 237 skip. The other
  failure is [10487](../backend-services-and-tooling/10487-remote-shell-interrupt-before-sleep-starts.md).
- **Isolated rerun:** `mise run test:files -- apps/backend/src/core/opencode2/job-events.test.ts`
  passed (9 tests). The test alone also passed 175 runs in eight parallel loops.

## Resolution (2026-12-22)

- **Root cause:** the test's window, not the stop. Cancelling the jobs makes
  their reports wake the session, so this stop needs a second sweep to
  interrupt that run. The sweeps share `stopSettleMs`, which is wall-clock
  time: 3 s in production, 250 ms in this file. `OpenCode2BackgroundWork.stop`
  starts another sweep only when the last one's cost still fits, and answers
  "still pending" otherwise, which is the right answer for a slow server.
  [9816](9816-opencode-stop-settle-window-past-cleanup-abort.md) and
  [10090](10090-opencode-stop-slow-parent-interrupt-skips-sweep.md) are earlier
  cases of the same window.
- **Reproduced:** yes. With a temporary delay on every client call during the
  stop, 250 ms failed with the recorded error at 10, 20 and 30 ms per call and
  passed at 5 ms. A 1 s window passed at all four.
- **Fix:** this test asks for a 1 s window, a third of production's. The
  other tests in the file do not need a second sweep and keep 250 ms.
- **Stress:** the whole file in 24 runs, eight at a time: all passed.
