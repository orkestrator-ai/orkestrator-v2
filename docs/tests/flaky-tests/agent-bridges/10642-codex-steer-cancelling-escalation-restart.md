# Codex steer during cancelling: Stop's escalation restarted the scripted child mid-test

- **ID:** 10642
- **Status:** resolved
- **Date observed:** 2026-12-29
- **Test:** `steering > a steer during cancelling is decided by the engine,
  never assumed`
  (`bridges/codex-bridge/src/app-server-runtime-prompt.test.ts:3494`)
- **Observed in:** CI run 52617581665, job 162823520713 `Tests (root-bridges)`.
- **Failure:** after 136.49 ms the status was `phase: "recovering"`,
  `engineGeneration: 2` instead of `phase: "cancelling"`.
- **Isolated rerun:** passed.

## Resolution (2026-12-30)

- **Root cause:** a fault in the test harness. The test stops a turn that never
  ends, then checks that it is still `cancelling`. The harness gave Stop's
  escalation 30 ms per wait on real time, and its scripted `thread/read` lists
  no turns, so 60 ms after the Stop the bridge correctly restarted app-server
  as a last resort. A runner that stalled the test for that long saw the
  restart (generation 2) instead of `cancelling`. The bridge did what it
  documents.
- **Fix:** `AppServerEngine` takes `interruptTimers`, and
  `app-server-runtime-test-harness.ts` passes a `ManualClock` nobody advances,
  so no test's Stop escalates because the host was slow. The three tests that
  need the escalation pass real timers (`unrefTimers`): "a failed interrupt
  after cancelling an approval surfaces a terminal error", "Stop while the
  continuation is starting settles through persisted state" and "a slow end of
  the stop does not replace what the restart it caused found". Production
  timing is unchanged (15 s, unref'd). No assertion changed.
- **Reproduced:** yes. A temporary sleep after each `abort` failed the
  unchanged test at 100 ms and passed at 0 and 40 ms. With the
  [10633](10633-codex-stop-misses-an-early-turn-end.md) fix alone it still
  failed at 62, 100, 200 and 1,000 ms. With the harness clock it passed at 0,
  40, 62, 100, 200, 1,000 and 2,000 ms.
- **Stress:** the loop of 10633 over
  `./src/app-server-runtime-prompt.test.ts` (`--name s-steer`, `--core 16`):
  12 of 12 whole-file runs, 77.0 s, base `575588b6d`.
