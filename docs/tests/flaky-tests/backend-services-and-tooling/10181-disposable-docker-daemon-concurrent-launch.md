# Concurrent disposable Docker daemon start and restart reported the new daemon stopped

- **ID:** 10181
- **Status:** open
- **Date observed:** 2026-12-08
- **Base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`.
- **Observed tree:** branch head `e98da0dbb` merged with `10972e28d`
  in the index and working tree while resolving the scoped Kanban store test.
  The test and launcher files match both parents.
- **Test:** `review regressions > concurrent start and restart cannot reap an in-flight launch`
  (`tests/unit/disposable-docker-daemon.test.ts:512`; line 458 when observed).
- **Failure:** At line 489 (now 543, as `runningState(third)`),
  `expect(isRunning(third)).toBe(true)` received
  `false` after `restartInstance("first")` and `startInstance("third")`
  both returned. The failed case took 556.70 ms.
- **Original command:** `mise run test` on Linux with Bun 1.4.5.
  The root node-only group used one Bun worker and reported 2,809 passed,
  one failed and one skipped across 224 files.
- **Isolated rerun:** `mise run test:files -- tests/unit/disposable-docker-daemon.test.ts`
  used `--parallel=1` and passed all 29 tests in 3.25 s.

## Investigation

The first post-launch liveness check for `third` failed while the restarted
instance's check passed. The result does not establish whether the stub daemon
exited or its process identity was unavailable during the check.

## Reproduction attempt (2026-12-11, not reproduced)

Linux host B (Linux 7.2.15, 16 cores), worktree at `69d101351`. Bun 1.4.4
(the `mise.toml` pin) unless a run says 1.4.5. The case ran 245 times across
the runs below and never failed.

| Run | Command | Concurrent case |
| --- | --- | --- |
| 1 | `bun scripts/test-under-contention.ts --burners 6 -- bun test tests/unit/disposable-docker-daemon.test.ts -t "concurrent start and restart" --rerun-each=40` | 40 of 40 passed |
| 2 | The same with `--burners 4 --rerun-each=20` against an uncommitted copy of the test whose stub first runs `chrt -i -p 0 $$` (SCHED_IDLE, which reproduced [9810](9810-disposable-docker-daemon-marked-process-count.md) 10 of 10) | 20 of 20 passed |
| 3 | `bun scripts/test-under-contention.ts --burners 8 -- bun test tests/unit/disposable-docker-daemon.test.ts --rerun-each=15` (whole file) | 15 of 15 passed |
| 4 | Bun 1.4.5: `bun test tests/unit/disposable-docker-daemon.test.ts -t "concurrent start and restart" --rerun-each=60`, alongside run 3 | 60 of 60 passed |
| 5 | Bun 1.4.5: `bun scripts/test-under-contention.ts --core 3 --burners 4 -- bun test … -t "concurrent start and restart" --rerun-each=100` | 100 of 100 passed |
| 6 | The original group: `ORKESTRATOR_TEST_NODE_ONLY=1 bun test <the 223 default-tier, contention-tolerant root node files from rootNodeTestPaths> --only-failures --parallel=1`, once alone and then nine times, three copies at a time | 10 of 10 passed; every run 2,846 passed, 1 skipped, 0 failed |

Run 3 had 3 other failures out of 435, all timing bounds missed with eight
burners sharing one core (about a ninth of a core each). Two were
`Docker subprocesses > hung info is bounded by the startup deadline and cleans up`
(3,166 ms and 6,563 ms against a 3,000 ms bound). One was
`lifecycle > start, restart and stop own exactly the instance's processes and directories`,
which ran past its 30 s budget (33.8 s). They are not this case and were
left alone.

### What the code rules out

- **The launcher cannot reap or signal `third`.** `startInstance` and
  `restartInstance` both run under the `lifecycle` flock, so they run one
  after the other. The restart signals only processes carrying `first`'s
  marker, and `signalOwned` checks the start time and marker again
  just before each signal. The start's `reapStaleUnlocked` runs before
  `third` has a record. Whichever order the lock admits them in, no launcher
  path reaches `third`'s processes after `spawnDaemon` has seen its marker.
- **A transient `/proc/<pid>/environ` miss is unlikely.** A Bun loop read the
  environment of a shell forking `/bin/true` continuously, 462,663 times in
  5 s, with no miss and no error.
- **Bun does not kill a detached, unreferenced child.** Twenty
  `spawn(..., { detached: true })` children with `unref()` were all still
  sleeping after ten forced `Bun.gc(true)` passes.
- **Bun does not take the numeric stdio descriptor.** `spawnDaemon` passes
  the log descriptor by number and then closes it. After `spawn` the caller's
  descriptor was still open, Bun had opened its own pidfd on the next number,
  and nothing closed the log descriptor again when the child exited.

That leaves three explanations, none observed: the stub shell exited on its
own (for example a refused fork for `sleep 300 &`, which the shell reports
in the daemon log; `/bin/sh` is bash on Linux host B), something outside the
launcher signalled it, or reading its `/proc` entries failed. On Linux host B,
`user@1000.service` and its parents show three `max` events in `pids.events`,
so a process-count limit somewhere in that hierarchy has refused forks at
least three times since boot. That is consistent with the first explanation
but does not show the limit was hit during the failing run, and the original
run's host is not recorded.

### Change: a failure now reports process and log evidence

The test's liveness checks go through a helper, `runningState(record)`,
instead of a bare `expect(isRunning(...)).toBe(true)`. It returns `"running"`
exactly when `isRunning` holds, so each assertion passes and fails exactly as
before. A failure now shows:

- the recorded process's `/proc` state, with a missing stat entry reported as
  gone and other stat read failures reported with their error code;
- its current start time against the recorded one;
- whether its environment still carries the marker, or why it could not be
  read;
- how many processes carry the marker, or the process scan error;
- the last 2,000 characters of the daemon log, or whether it is missing or
  unreadable.

A sample against a deliberately killed instance printed
`not running: pid … state Z, start time 285656757 (recorded 285656757), marker unreadable (ESRCH), 0 marked processes, daemon log ""`.
The case also checks that `second` still records the original process
identity and that the original process is running after the concurrent
restart and start.

**Next step:** at the next recurrence, read the `runningState` message. A
fork error in the log points to the host's process limits. A gone or zombie
shell with an empty log leaves the cause undetermined. The shell can exit
quietly after its sleep child exits, and a signal to the shell can leave the
same evidence. Capture the shell's exit status or terminating signal and the
sleep child's outcome to distinguish those cases. If the stat or environment
probe reports a read error, use its error code and the other available fields
to investigate.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, host reachability checks off. Five fresh runs passed under contention (60 passed per run).

The concurrent start and restart kept the stub daemon live. No real daemon was restarted. Capture the existing runningState diagnostics and the shell and sleep exit statuses on recurrence to distinguish a lost process from a failed identity read.

```sh
mise run test:logged -- --name tools-load --show-output -- bun scripts/test-under-contention.ts --core 6 --burners 3 -- bash -ec 'for i in {1..5}; do bun test ./tests/unit/playwright-webkit-host-libs.test.ts ./tests/unit/disposable-docker-daemon.test.ts --parallel=2 --only-failures; done'
```

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The owner passed 8 of 8 runs under contention. The job logs of 426 failed CI
runs from 2026-12-08 to 2026-12-30 were searched, and this case does not
appear.

**Still open because** the cause is not established. The diagnostics added on
2026-12-11 (process state, marker and daemon log) have had no failure to
report.
