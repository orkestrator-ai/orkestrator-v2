# macOS sleep offset sample missing in the default aggregate

- **ID:** 10261
- **Status:** resolved
- **Test:** `desktop diagnostic logging > reads the native macOS sleep offset`
- **File:** `apps/desktop/tests/diagnostic-logging.test.ts:157`

## Observation (2026-12-12)

- **Base commit:** `ba5c2c8e33d0ecc2ef2c37db644f0805bd488469`.
- **Aggregate:** `mise run test` on macOS arm64, with the default contention split, six slots granted to the contention-tolerant workspace group, and two Bun workers for the desktop package. The desktop package reported 2,464 passes and one failure. The assertion `expect(typeof before).toBe("number")` received `"object"` after 24.24 ms.
- **Isolated rerun:** `mise run test:files -- apps/backend/src/core/agent-skills.test.ts apps/desktop/tests/diagnostic-logging.test.ts` ran the desktop owning file in its own Bun invocation with `--parallel=1`. All 10 desktop tests passed.

`readMacOsSleepOffsetMs` returns `null` when the native probe exits unsuccessfully or produces no valid sample. Its 250 ms timeout exceeds the duration of the failing test. The aggregate log leaves the probe's exit status and sample unknown.

## Resolution (2026-12-16)

Base `fc552f5ce`, macOS arm64, 10 logical CPUs. All commands here ran with
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.

- **Root cause:** The child took one uptime reading between two continuous
  clock readings. It rejected the whole sample if the interval reached
  100 µs. A scheduling pause inside those three calls could therefore
  produce no output even when Bun exited successfully well inside 250 ms.
  The original log cannot identify which rejection path it took.
- **Fix:** In `apps/desktop/electron/macos-sleep-clock.ts` one child now takes
  five measurements and uses the tightest valid interval. This bounds the
  midpoint error and excludes a preempted reading. The precision cutoff,
  child deadline and fallback to `null` when none qualifies are intact.
- **Regression check:** the child prints its raw readings and the parent
  picks the bracket (`sleepOffsetMsFromBrackets`), so
  `apps/desktop/tests/macos-sleep-clock.test.ts` drives the selection with
  scripted readings: a preempted first bracket, the 100 µs cutoff on both
  sides, all brackets invalid, zero and backwards readings. The native test
  in `diagnostic-logging.test.ts` still reads the real child. Keeping the
  last valid bracket instead of the narrowest failed two of the new tests
  (2026-12-16).
- **Reproduced:** yes — in a temporary copy of the probe insert
  `if (!globalThis.delayed) { globalThis.delayed = true; Bun.sleepSync(1); }`
  just before `const awake` in the child. Point a copy of the owner at that
  probe. With the command below the native test failed 5/5 before (20–31 ms,
  `"object"` for `typeof before`, 45 passes and 5 failures in the file) and
  passed 5/5 after (50/50). A separate control delayed **every** measurement
  in the new probe and got `null` 5/5 times. No injection remains.
- **Stress:** the unchanged owner passed 100/100 times with six unpinned
  burners before the fix. With nine burners the complete owner passed
  500/500 times both before (21.1 s) and after (32.7 s). Only the controlled
  interruption distinguished the versions.

```sh
mise run test:logged -- --name interrupted-after -- bun test --cwd apps/desktop --preload ../../tests/setup-node.ts ../../output/clock-probe/clock.test.ts --parallel=1 --rerun-each=5
mise run test:logged -- --name clock-stress-after -- bun scripts/test-under-contention.ts --burners 9 -- bun test --cwd apps/desktop --preload ../../tests/setup-node.ts ./tests/diagnostic-logging.test.ts --parallel=1 --rerun-each=500
```
