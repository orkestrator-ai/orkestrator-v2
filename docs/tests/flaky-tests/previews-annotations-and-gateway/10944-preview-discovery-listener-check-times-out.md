# A listener check over its 2 s limit fails the real-host preview test

- **ID:** 10944
- **Status:** resolved
- **Observed:** 2026-12-31, nightly full run on macOS, one-minute load average 21
  to 194 on 18 cores. Failed once, passed alone.
- **Base:** `e8955630f`
- **Test:** `local preview service discovery on this host > two environments, a restart on the reused port, and an auto-incremented port`
- **File:** `apps/backend/src/core/previews/local-discovery.test.ts`
- **Failure:** a preview endpoint with `target-unverified`. The report kept no more
  of the output, so which step failed is not known.

This is the test of [1145](1145-preview-local-discovery-terminal-exit.md) with
another cause. There the fixture's server ended early (`terminal exited 0`).

## Resolution (2026-12-31)

- **Root cause:** the backend gives each `lsof` and `ps` (on Linux without `lsof`,
  `ss`) 2 s. After that it does not know who listens, reports `listener:
  "unchecked"` with the retryable failure `target-unverified`, and asks again
  later. That is right for the app. The test reads single answers at four steps,
  so one slow look failed it.
- **Fix:** the three real-host tests give a look 30 s
  (`listenerCheckTimeoutMs`, a new option of `PreviewRuntime`), the file's hang
  watchdog. There is no retry, every expected answer is unchanged, and the
  backend keeps its 2 s. The fixture server's stderr is now part of the
  `terminal exited` message, which 1145 needs for its next recurrence.
- **Reproduced:** yes, with an injected delay, on Linux. The real-host block runs
  only on macOS, so a throwaway copy without that condition was used, with an `ss`
  on `PATH` that held one chosen look for 2.5 s. Holding look 3, 6 or 7 failed the
  test with `target-unverified` and `listener: "unchecked"`: at the refusal of the
  other environment, after the stop (which expects `listener: "none"`) and after
  the restart. With the fix the test passed with each of looks 1 to 7 held.
- **Fault put back:** with another environment's server reported as nobody's, all
  three real-host tests failed.
- **Stress:** the copy passed 10 of 10 on Linux with 12 busy loops on its core
  (`scripts/test-under-contention.ts --core 10 --burners 12`). Before the fix it
  passed 3 of 3 under similar load, so the stress run alone proves nothing.
- **Not tested:** nothing was run on macOS. That `lsof` or `ps` took over 2 s in
  the nightly run follows from the error and the load; it was not measured.
