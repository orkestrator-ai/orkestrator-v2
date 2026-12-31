# The validation control reads the claim while the test replaces it

- **ID:** 10953
- **Status:** resolved
- **Observed:** 2026-12-31, nightly full run on macOS, one-minute load average 21
  to 194 on 18 cores. Failed once, passed alone.
- **Base:** `e8955630f`
- **Test:** `a startup failure never rewrites a newer claim of this run that replaced the claim`
- **File:** `apps/backend/src/core/review/validation-worker.transport.test.ts`
- **Failure:** expected `"planned"`, received `false`, after 10.4 s.

## Resolution (2026-12-31)

- **Root cause:** the test. It deleted `state.json` and then wrote the newer claim.
  The control reads that file every 25 ms while it waits for its worker. On a busy
  machine a read fell between the two steps, found no file, and the control ended
  with "Validation control failed". `false` means that it returned an error. The
  app never deletes this file while a control waits; its later writes move a
  complete file into place.
- **The 10.4 s** are not the cause. The failed test left the newer claim behind,
  and the cleanup's cancel waits 10 s for a worker that does not exist.
- **Fix in the test:** the child process moves a prepared file into place in one
  step and then exits. The control's clock stands still until the child has started,
  for 15 s at most, so its 10 s wait cannot end before a slow child got that far; a
  child 11 s late failed all three tests of this group before. The clock then runs,
  so a child that hangs still ends the wait.
- **Fault in the app, found while checking:** a control that saw its worker fail
  compared the claim first, then wrote the failure to a temporary file and moved
  it over the claim. A newer claim or a cancellation that arrived during the write
  was lost. It now compares after the write, and it compares and moves under a lock
  (`review/state-lock.ts`) that a cancelling control takes too. That one reads the
  state again under the lock and keeps a run that is already settled. This did not
  cause the recorded failure.
- **Reproduced:** yes. The unchanged test failed 1 of 6 times with the recorded
  message under 12 busy loops on its core. With 200 ms between the delete and the
  write it failed every time after 10.7 s, and a log in the control showed `ENOENT`
  for `state.json`. The app fault: the new test
  `a startup failure never rewrites a newer claim that arrives while it is being written down`
  failed on the old code (`"failed"` for `"planned"`) and passes now.
- **Also covered:** two tests race a real cancellation against the startup failure,
  once between its comparison and its move and once before the comparison, and
  `state-lock.test.ts` covers the lock.
  The runs named in this record were made before the lock and the clock's restart.
- **Fault put back:** with the comparison removed, the recorded test and the new one
  failed.
- **Stress:** after the fix the four tests of the group passed 15 of 15 times,
  with 12 and 20 busy loops on their core:
  `bun scripts/test-under-contention.ts --core 14 --burners 12 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/review/validation-worker.transport.test.ts -t "a startup failure never rewrites" --rerun-each=5`
  A longer run of ten repeats was stopped by its own 115 s limit, without a failure
  up to then.
- **Not tested:** macOS.
