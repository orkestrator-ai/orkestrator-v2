# The bounded-delay mail test counts before the second synchronization is due

- **ID:** 10787
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Test:** `AgentMailService > synchronizes within a bounded delay during sustained resource changes`
- **File:** `apps/backend/src/core/agent-mail-service.test.ts:499`
- **Run:** once in 90 repeats of the backend `agent-mail-*` and
  `agent-provider-*` test files at commit `c73ff7cab`, on Linux arm64 with 18
  cores and a load average of 64.58. The exact command and the base commit were
  not recorded.
- **Failure:** `Expected: >= 2`, `Received: 1`.
- **Related:** [0150](0150-agent-mail-service-aggregate-timing-cluster.md) fixed
  other fixed deadlines in the same file.

## Resolution (2026-12-30)

- **Root cause:** the test. The service synchronizes 250 ms after the first
  change and does not restart that delay for later ones. The test sent a change
  every 50 ms, slept 400 ms and counted, so the second synchronization was due
  at about 300 ms, with 100 ms to spare. When the process stalls early in the
  wait, the first change goes out late and its 250 ms start late, but the
  sleep's end does not move. With a 160 ms stall the first change went out at
  220 ms and the count came at 400 ms, before the synchronization due at about
  470 ms. The service was right.
- **Fix:** in the same test file, with no change to the service:
  - The test runs on a fake clock, so the changes, the delay and the count move
    together. The 400 ms bound stays. It is now checked in three windows in a
    row, so a service that synchronizes once and then stops fails too.
  - `automatically dispatches mail received after startup` and `automatically
    starts the coordinator turn when a worker report is released` polled at most
    50 times, 5 ms apart. They now use the file's `eventually`.
  - Two short sleeps before a check that nothing was dispatched are now an
    awaited delivery pass. They could not fail on a busy machine, but could pass
    without having checked anything.
- **Reproduced:** yes, in two ways.
  - A 160 ms block of the thread 20 ms into the wait: the old test failed 10 of 10 with the
    recorded message, the new one passed 10 of 10.
  - Load alone, 60 copies of the test at once on two cores (`taskset`), three
    rounds: the old test failed 10 of 180 with the recorded message (load average
    38 rising to 89), the new one passed 180 of 180 (89 to 95).
  - For the two polling tests, 400 ms added before each delivery pass: both old
    tests failed with no dispatch, both new ones passed.
- **Still fails when it should:** the new test failed with each of these put into
  the service: every change restarts the delay, one synchronization and then no
  more, no synchronization, a 450 ms delay, and timers left running by
  `shutdown()`.
- **Stress:** the 180 of 180 above.
- **Reading a stress run:** `scripts/test-under-contention.ts` did not reproduce
  this in 60 repeats: a steady share of one core slows everything alike, and the
  failure needs a stall. Do not repeat the whole file in one process for more
  than ten minutes either. Most of its tests leave their storage open, and each
  open storage starts its first backup after ten minutes; in one such run about
  2,300 backups failed and an unrelated test reached its 60 s limit.
