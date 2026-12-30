# The third command is still queued when the second one has timed out

- **ID:** 10665
- **Status:** resolved
- **Date observed:** 2026-12-29
- **Test:** `a slow evidence collector leaves command status, heartbeat, timeout and cancellation responsive`
- **File:** `apps/backend/src/core/review/validation-worker.tests.test.ts:304`
- **Run:** pull request CI, run 52554049887, job 162605014583 (`Tests (backend)`),
  Bun 1.5.0.
- **Failure:** after 1,617 ms, the third command's status was `queued` where the
  test expects `running`.
- **Isolated rerun:** the runner's own rerun of the file passed (5.3 s).

## Resolution (2026-12-30)

- **Root cause:** the test. It waited until the first command had passed and the
  second had reached its 1 s limit, and took for granted that the third, which
  starts independently, was running by then. Before a command runs, the worker
  looks for older test reports in a process of its own, which may take 2 s. On a
  16 GB machine the third also waits for the first to end: each command asks
  for 4 GiB and the queue lends 65% of the memory. The worker was right to
  say `queued`.
- **Fix:** the test waits for all three states, within the same 8 s. The collector
  sleeps for 10 s, so the third command still has to start while it does. The
  fixed 1,050 ms sleep before the heartbeat is read again is now a wait for a
  newer heartbeat, for at most 5 s.
- **Reproduced:** yes. With 1.5 s added before the third command's look for
  reports, the old test failed after 1,586 ms with the recorded message. The new one
  passed with the same delay.
- **Stress:** 25 of 25 with the queue's memory set to 10,400 MiB, as on a
  GitHub runner. The load was 24 busy loops on the
  same four cores as the test (`taskset`), on Linux arm64 with 18 cores.
- **Reading a stress run:** the queue allows at most four slots per usable core.
  `scripts/test-under-contention.ts` pins to one core, so there the commands of
  this file and of `validation-worker.lifecycle.test.ts` run one after another,
  and tests that need them to overlap fail every time. Pin to four cores instead.
