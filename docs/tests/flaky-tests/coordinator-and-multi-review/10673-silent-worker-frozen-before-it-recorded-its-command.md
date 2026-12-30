# The silent-worker tests freeze a worker that has not recorded its command

- **ID:** 10673
- **Status:** resolved
- **Date observed:** December 2026, in local runs; no output was kept.
- **Test:** `a run is not settled while a command of its lost worker still runs`, and
  the suite `a suite with a failed group and one the machine has no room for`
- **File:** `apps/backend/src/core/review/validation-worker.silent.test.ts`

## Resolution (2026-12-30)

The recorded failures had no message left to compare with. These are the two
causes that the file had.

- **Root cause 1:** `frozenRun` froze the worker as soon as its command had
  written its process id. The worker records the command only after it started
  it, so a busy machine can run the command first. The worker was then
  frozen without a record of the command, and once it was killed nothing said
  that the command still ran. In the app that moment is covered: the control
  waits 3 s for the command's own watchdog, which ends it within about a second.
- **Fix 1:** `frozenRun` waits for the next heartbeat, which the worker can only
  write after it recorded the command.
- **Reproduced 1:** yes. With the worker held for 1.5 s between the start of the
  command and its record, the test failed with "Expected promise that rejects,
  received promise that resolved". With the fix the nine tests that use
  `frozenRun` passed under the same delay.
- **Root cause 2:** the suite's tests take seven of eight slots, but the queue
  allows at most four per usable core. On one core they failed at once
  with "Validation resource request exceeds the host budget".
- **Fix 2:** the queue of these tests gets a fixed size (`hardware`).
- **Reproduced 2:** yes. Pinned to one core, both tests failed in both completed
  runs before the fix. After it, both passed in both runs there.
- **Stress:** the whole file passed 6 of 6 times. The load was 24 busy loops on the
  same four cores as the test (`taskset`), on Linux arm64 with 18 cores.
