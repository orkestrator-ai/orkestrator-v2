# The Playwright SIGTERM test needs the runner to be fast

- **ID:** 10838
- **Status:** resolved
- **Date observed:** 2026-12-30, reported in the ticket for this fix; the exact
  day of the run was not recorded.
- **Commit:** `85a7b24b3`, in the Test step of pull request #3132, which changes
  only schedules. The file passed on that branch's merge base, whose hash was
  not recorded.
- **Test:** `e2e/playwright.config.ts: terminate stops the webServer process group (exit fallback)`
- **File:** `tests/unit/playwright-sigterm-webserver.integration.test.ts`
- **Original command:** the Test step's run of the file on a very busy Linux
  arm64 machine. The exact command was not recorded.
- **Failure:** 1 of the file's 4 cases. `teardown-started` was missing
  (`Expected: true`, `Received: false`, line 227 at that time).

## Resolution (2026-12-31)

- **Root cause:** the test, not the handler. On SIGTERM the runner starts
  Playwright's SIGINT shutdown and exits 143 after 500 ms if that has not
  finished. Playwright stops its worker process before it runs the global
  teardown. On a starved machine the worker is still stopping when the 500 ms
  are over, so the exit under test ran, and stopped the server, before the
  teardown could write the file the test looked for. The `sigint` cases had the
  same fault: they expected the whole shutdown, worker included, within 500 ms,
  and got 143 instead of 130.
- **Was the server left running?** Not in any starved run. A traced copy of the
  test ran 10 cases with 16 busy processes and 10 with 30, all sharing one core.
  The server's process group was gone after all 20, also in the 13 that exited
  143 before a teardown had started. With 30, the runner exited at most 640 ms
  after the SIGTERM, inside the second `terminate` allows. The original run did
  not record this: its failed assertion came before those checks.
- **What can still leave a server:** a runner that gets no chance to run for the
  whole second. Blocking its thread for 1.2 s did it: the SIGKILL arrived first
  and the server stayed. Code in the runner cannot prevent that, and CPU
  starvation alone did not cause it, so the handler is unchanged. The test fails
  if it happens, and now says so.
- **Fix:** in the test only; no wait changed. The runner records whether it
  SIGKILLed the server's group before or during its own exit. With the exit
  status and the group being gone, that names the path by the order of events.
  It replaces the check that the teardown had started. The `sigint` cases trip
  the output budget from the global setup, so no worker has to stop within the
  500 ms; a running worker is still covered by the `exit fallback` cases. All
  the evidence is compared as one value, so a failure shows whether the server
  survived.
- **Tightened in review:** the runner now sends each signal before it records
  it, and a failed write cannot stop the cleanup. Before that, a server that
  Playwright stopped during startup, before it had written its group id, could
  be left running. Both paths also require that the runner sent itself the
  SIGINT. An immediate exit, which the handler chooses when nothing listens for
  SIGINT, has the same status as the fallback and also kills the server during
  the exit, so the `exit fallback` cases could not tell the two apart. The
  broken-handler and stress results below are from before this change.
- **Still catches a broken handler:** at least one of the two
  `e2e/playwright.config.ts` cases failed with each of these: no handler, no
  SIGINT shutdown, no fallback exit, a fallback after the SIGKILL, a fallback
  that skips Playwright's `exit` handler, and an immediate exit. The `exit
  fallback` case also failed when the teardown did not stall, so that the SIGINT
  path stopped the server.
- **Reproduced:** yes, two ways. A worker that blocks for 700 ms on SIGTERM gave
  the recorded failure on an otherwise working machine, with exit status 143 and
  the server stopped; the new test passes with the same stall. CPU contention
  gave it with nothing injected (next item).
- **Stress:** in a Linux arm64 container,
  `bun scripts/test-under-contention.ts --burners <K> -- bun test tests/unit/playwright-sigterm-webserver.integration.test.ts --rerun-each=<N>`,
  old and new test at the same time on separate cores (`--core`):

  | Burners | Runs of the file | Old test | New test |
  | --- | --- | --- | --- |
  | 16 | 5 | 11 of 20 cases failed | 20 of 20 passed |
  | 30 | 3 | 12 of 12 cases failed | 12 of 12 passed |

  Every old `exit fallback` failure was the recorded one, on the same line.
