# Validation worker progress-watchdog case exceeds the aggregate deadline

- **ID:** 0302
- **Status:** resolved

Observed: 2026-10-17

- Test: `stdout and stderr progress reset the ordinary command watchdog`
- Owner: `apps/backend/src/core/review-validation-worker.test.ts:633`
- Original command: `bun run test` from `apps/backend` (`bun test --preload ../../tests/setup-node.ts src tests --parallel`) on `53b43e81`, the Multi Review restart-continuation branch after merging `origin/main` at `607d12e2`, macOS arm64 under shared-host load (load average 18–28).
- Aggregate: Backend 8,857 passed, 41 skipped and six failed across 8,904 tests in 475 files (100.52 seconds). All six were five-second timeouts in unchanged owners: this case, 0165 (two cases), 0248 (two cases) and one other new record ([0301](0301-looped-review-lease-takeover-timeout.md)).
- Failure: default 5000 ms timeout, observed duration 5440.14 ms.
- Isolated rerun: `bun test --preload ../../tests/setup-node.ts src/core/review-validation-worker.test.ts` from `apps/backend` passed the unchanged owning file, 46 of 46 in 53.83 seconds.

Hypothesis: the case spawns a real child process whose output cadence slows
under host load, like [0227](0227-validation-cooperative-groups-incomplete.md) and
[0260](0260-validation-worker-stopped-output-empty.md) in the same owner. That is
unconfirmed. No assertion, deadline or skip was changed.

### Resolution — 2026-11-06

- **Root cause:** the test ran under Bun's 5 s default, but its fixed work is
  six 0.3 s progress writes (1.8 s), plus a real Git fixture, a spawned
  validation worker and three Bun control processes. Its own observation bound
  in `completed()` is 12 s. The harness deadline was shorter than the test's own
  wait bounds, so a loaded host timed it out (5440 ms) while it was still making
  progress. The watchdog values it asserts on were never at fault.
- **Fix (test only):** `apps/backend/src/core/review-validation-worker.test.ts`
  now calls `setDefaultTimeout(30_000)` before its `afterEach` registers, which
  matches the 30 s budget other process-heavy owners use
  (`coordinator-service.test.ts`, `diff-stats-tracking.test.ts`). No assertion,
  watchdog or skip changed.
- **Reproduced:** not as a failure. Under one-core contention (the owning tests
  pinned to `taskset -c 11` beside 8 to 12 pinned busy loops) the unchanged test
  took about 4 s per run against the 5 s default, the same margin the aggregate
  overran.
- **Verification:** `coord-rvw-stress` (`taskset -c 11 bun --cwd=apps/backend test ./src/core/review-validation-worker.test.ts -t "...|stdout and stderr progress reset|..." --rerun-each=5`
  under contention): pass. Complete owner alone (`coord-rvw-file2`): 66/66 pass.

## Recurrence (2026-12-13)

On macOS arm64 at base `ea7fb9c71dc489e354d29b02449dc632933d2203`,
`mise run flaky:recurrence -- 0302 --base ea7fb9c71dc489e354d29b02449dc632933d2203 --registry-ref origin/main`
confirmed the base contains `ee2cc84234`. The progress test failed again,
this time inside the command's one-second no-output watchdog window.
The earlier fix addressed Bun's five-second test timeout.

Both observations came from
`apps/backend/src/core/review/validation-worker.lifecycle.test.ts`.

- `a ready foreground service is stopped by the no-output watchdog before its absolute timeout` took 1679.99 ms. The watchdog fired, but `lastOutputAt` was undefined.
- `stdout and stderr progress reset the ordinary command watchdog` took 3255.57 ms. Expected `passed` and received `incomplete`.

The parallel run passed 150 of 153 tests across nine files in 124.87 s.
The third failure came from identical commands in a new transport fixture,
which the worker combined as designed. The fixture now uses distinct commands.

```sh
mise run test:logged -- --name validation-focused -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/review/validation-worker.{cooperative,lifecycle,policy,queue,tests,transport}.test.ts ./src/core/review/validation-service.test.ts ./src/core/review/validation-controllers.test.ts ./src/core/review/graph-interleaving.test.ts --parallel=2 --only-failures
```

The unchanged lifecycle owner passed alone in 21.4 s.

```sh
mise run test:logged -- --name validation-lifecycle-isolated -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/review/validation-worker.lifecycle.test.ts --parallel=1 --only-failures
```

The one-minute load average was above 49 near the run. Both tests give a
real login shell one second to produce output. Delays starting the shell or
processing its output could exhaust that interval. This is a hypothesis.
The watchdog and its tests are unchanged. Kanban ticket
`3d1e0915-470f-48e1-82ce-42bc50b96b66` tracks investigation.

The same nine-file command passed on rerun in 104.4 s after the transport
fixture correction. Both lifecycle tests were unchanged.

### Resolution — 2026-12-13

**Reproduced: yes —** on Linux x86_64 at `132e3f1f8`, delaying the real
validation shell by 1.5 seconds in `BASH_ENV` reproduced both December
assertions. The timer started before Bash reached the command. Separately,
blocking the watchdog callback for 1.2 seconds after the first output made
the progress command incomplete while its writes waited in the pipe.
Either can stop a healthy command. The original macOS run did not record
which delay occurred.

**Fix.** In `apps/backend/src/core/review/validation-worker.ts`, the shell
creates its timing file just before command evaluation. The worker arms the
silence clock on observing that file and confirms expiry on the next tick,
giving queued data a chance to reset it. The absolute timeout covers startup.
The lifecycle tests retain the one-second limit, check each stream separately
and distinguish a silent command from a service that printed readiness.
The file is created with `printf`, and the EXIT trap redirects a `{ times; }`
group, because a redirection error on the special builtins `:` and `times`
exits a POSIX-mode shell with status 1. A file that cannot be created then
ends the command incomplete with exit 75 before it runs, instead of failed.
Tests cover that path and a hung login shell that only the absolute timeout
stops.

**Verification.** Both injected delays passed after the fix. Removing the
resets in a temporary copy made both stream cases incomplete. The lifecycle
and cooperative files passed together with two workers (27/27). The three
watchdog tests passed three times on one core alongside six burners (9/9).

```sh
mise run test:logged -- --name watchdog-final-load --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/review/validation-worker.lifecycle.test.ts --parallel=1 -t 'ready foreground|stdout and stderr progress|busy worker' --isolate --rerun-each=3
```

## Recurrence (2026-12-26, macOS)

macOS arm64, 18 cores, base `d3980183a`, which contains the fix above. The
branch does not change the worker or this test. The second of three
`mise run test:slow` runs, started by a build pipeline on a host other
workspaces were building on, reported two cases incomplete instead of passed:

- `stdout and stderr progress reset the ordinary command watchdog` (5,146 ms)
- `the watchdog drains pending progress after a busy worker misses a silence
  window` (5,559 ms)

The runner then ran the owning file alone and it passed in 24.1 s. The other two
runs passed both cases. The load average during the run was not recorded; it was
85 to 110 less than an hour later. The cause was not investigated.

### Resolution (2026-12-30)

- **Root cause:** the test, not the watchdog. The commands of both tests had the
  fixture's 5 s limit (`command()`), and their work was a fixed number of rounds of
  `sleep 0.3`, after a login shell that is 1.5 s late in one of them. A
  quarter of a second more per round ends them at 5 s as `incomplete`. The recorded
  durations, 5,146 and 5,559 ms, are that limit plus the start of the fixture.
- **Fix:** the commands print for 4 s, however few rounds fit in, compare their output
  with their own count, and have a limit of 60 s. The silence window of these two
  tests is 2 s, because a round that takes a second is real silence for a window
  of one. The watchdog did not change; the test of the ready service still uses 1 s.
- **Reproduced:** yes. With 0.25 s added to every `sleep`, both old tests failed after
  5,111 and 5,109 ms. The new ones passed with 0.25, 0.8 and 1.1 s added.
- **Still caught:** a worker that does not reset its clock on output fails the first
  test, and one that does not look twice before it stops a command fails the second.
- **Stress:** the whole file passed 6 of 6 times. The load was 24 busy loops on the
  same four cores as the test (`taskset`), on Linux arm64 with 18 cores. macOS was not tested.
