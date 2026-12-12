# macOS sleep offset sample missing in the default aggregate

- **ID:** 10261
- **Status:** open
- **Test:** `desktop diagnostic logging > reads the native macOS sleep offset`
- **File:** `apps/desktop/tests/diagnostic-logging.test.ts:157`

## Observation (2026-12-12)

- **Base commit:** `ba5c2c8e33d0ecc2ef2c37db644f0805bd488469`.
- **Aggregate:** `mise run test` on macOS arm64, with the default contention split, six slots granted to the contention-tolerant workspace group, and two Bun workers for the desktop package. The desktop package reported 2,464 passes and one failure. The assertion `expect(typeof before).toBe("number")` received `"object"` after 24.24 ms.
- **Isolated rerun:** `mise run test:files -- apps/backend/src/core/agent-skills.test.ts apps/desktop/tests/diagnostic-logging.test.ts` ran the desktop owning file in its own Bun invocation with `--parallel=1`. All 10 desktop tests passed.

`readMacOsSleepOffsetMs` returns `null` when the native probe exits unsuccessfully or produces no valid sample. Its 250 ms timeout exceeds the duration of the failing test. The aggregate log leaves the probe's exit status and sample unknown.
