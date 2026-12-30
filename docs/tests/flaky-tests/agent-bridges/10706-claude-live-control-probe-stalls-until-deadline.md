# Claude live control probe: no result before the test's 45 s deadline

- **ID:** 10706
- **Status:** open
- **Date observed:** 2026-12-30
- **Base commit:** `8bc654a5b`, on branch `test-wait-optimization-80530541e1d5-r1`
  at `e7cbe29cf`
- **Test:** `real SDK initialization fields and local model restrictions match bridge reads`
- **File:** `bridges/claude-bridge/src/services/live-claude-control.live.test.ts`
  (probe `live-claude-control.live-probe.ts`)
- **Original command:** `mise run test:slow` in a pipeline's Test step, on a
  16-core Linux host. The bridges group had 2 worker slots and ran beside the
  workspace (4 slots) and root (1 slot) groups.
- **Failure:** after 45,018 ms the probe exited 1 with nothing on stderr. That
  is the test's own `probe.kill()` at 45 s: the probe's SIGTERM handler exits 1.
  Nothing shows which step it was in.
- **Isolated rerun:** the runner reran the file alone and it passed (7.2 s).
- **Same command earlier that day, same host and branch:** passed in 1.3 s and
  in 6.6 s.

## What is known

- **Not that branch's change.** It changed no file under `bridges/`. A bundle of
  the probe contains none of the `packages/protocol` files it changed.
- **Probably a stall, not a slow host.** The live tests just before and after it
  in the same worker took about as long as in the 6.6 s run: rejoin requests
  3.5 s (4.5 s), steer priority 15.8 s (16.1 s), hardened Git 3.1 s (3.1 s).
  So a longer deadline has no evidence behind it.
- The probe starts several Claude CLIs one after another and waits for each
  one's control answer without naming the step, so the cause is not known.

## Next step

On a recurrence, have the probe report the step it is waiting for when SIGTERM
arrives. The test already prints the probe's stderr on a failure.
