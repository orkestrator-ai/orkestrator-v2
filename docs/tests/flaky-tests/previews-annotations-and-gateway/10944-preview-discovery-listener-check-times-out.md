# One late or stale listener answer fails the real-host preview test

- **ID:** 10944
- **Status:** resolved
- **Observed:** 2026-12-31, nightly full run on macOS, one-minute load average 21
  to 194 on 18 cores. Failed once, passed alone.
- **Base:** `e8955630f`
- **Test:** `local preview service discovery on this host > two environments, a restart on the reused port, and an auto-incremented port`
- **File:** `apps/backend/src/core/previews/local-discovery.test.ts`
- **Failure:** a preview endpoint with `target-unverified`. The report kept no more
  of the output, so neither the failing step nor the endpoint's `listener` value is
  known.

This is the test of [1145](1145-preview-local-discovery-terminal-exit.md) with
another symptom. There the fixture's server ended early (`terminal exited 0`).

## Resolution (2026-12-31)

- **Root cause:** not established for the nightly failure. The test reads single
  answers at four steps, and `target-unverified` is the answer for every listener
  that is refused: `unchecked`, but also `none`, `unattributed` and
  `other-environment`. Two ways to a wrong single answer on a busy machine were
  found, and both are closed:
  - **A look that takes too long (reproduced).** The backend gives each `lsof` and
    `ps` (on Linux without `lsof`, `ss`) 2 s. After that it does not know who
    listens, reports `listener: "unchecked"`, and asks again later. That is right
    for the app.
  - **A stale look (found by reading the code, not reproduced).** After an answer
    such as `none` the registry looks again by itself, first after 1 s. A refresh
    joins a look that is already running. One that read the port before the
    restarted server listened then answers the refresh after it, with `listener:
    "none"`. The report behind this case also names a `listener: "none"` failure
    of this test, under 1145. A look that takes too long does not give that answer.
- **Fix:** the three real-host tests give a look 30 s
  (`listenerCheckTimeoutMs`, a new option of `PreviewRuntime`), the file's hang
  watchdog, and turn the registry's own rechecks off (`probeBackoffMs: []`), so
  every refresh starts its own look. There is no retry, every expected answer is
  unchanged, and the backend keeps its 2 s and its rechecks. `runtime.test.ts`
  checks on every platform that the limit reaches `lsof` and `ps`. The fixture
  server's stderr is now part of the `terminal exited` message, which 1145 needs
  for its next recurrence.
- **Reproduced:** the first way, with an injected delay, on Linux. The real-host
  block runs only on macOS, so a throwaway copy without that condition was used,
  with an `ss` on `PATH` that held one chosen look for 2.5 s. Holding look 3, 6 or 7 failed the
  test with `target-unverified` and `listener: "unchecked"`: at the refusal of the
  other environment, after the stop (which expects `listener: "none"`) and after
  the restart. With the fix the test passed with each of looks 1 to 7 held.
- **Fault put back:** with another environment's server reported as nobody's, all
  three real-host tests failed.
- **Stress:** the copy passed 10 of 10 on Linux with 12 busy loops on its core
  (`scripts/test-under-contention.ts --core 10 --burners 12`). Before the fix it
  passed 3 of 3 under similar load, so the stress run alone proves nothing.
  These runs were made before the rechecks were turned off.
- **Not tested:** nothing was run on macOS. How long `lsof` and `ps` took in the
  nightly run was not measured, so the 2 s limit is a possible cause of it, not a
  proven one. On a recurrence, keep the whole endpoint, `listener` included.
