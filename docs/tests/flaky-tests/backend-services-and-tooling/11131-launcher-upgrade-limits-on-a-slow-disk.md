# Launcher upgrade tests ran out of a 3-second limit on a slow disk

- **ID:** 11131
- **Status:** resolved
- **Test:** `waits for a database upgrade that takes longer than the readiness limit`,
  `stops an upgrade at its own limit, says so, and restores the database`
- **File:** `packages/cli/tests/launcher-upgrade.test.ts`

## Observation (2027-01-01)

The Test step of PR #3196 recorded no pass for two tests of this file on its
last commit. Both had passed in three earlier Test steps on that branch. In one
test's log the fake release missed the 3-second readiness limit twice, and
single database operations took 0.6 and 1.6 seconds. Other tests in that step
logged operations of up to 5 seconds. The change did not touch what these tests
load.

The pull request does not name the two tests, and its log was not available
here. The two above are the ones that fail with a slowed disk in the way it
describes. The base commit and the worker configuration were not recorded.

## Resolution (2027-01-01)

- **Root cause:** The tests, not the launcher. The launcher leaves only the time
  of an announced database upgrade out of its readiness limit. A release opens
  its database before it can announce one, and writes to it again before it is
  ready. The tests shortened the limit from 120 to 3 seconds of real time, so
  the disk decided whether a healthy release made it. Two late boots are a
  rollback, which both tests then reported as a wrong result. The first boot that
  sets up the test had a real limit of 5 seconds, and the wait for the result one
  of 20 seconds, with the same weakness. The product's limit is not wrong:
  it is 40 times as long.
- **Fix:** In `packages/cli/tests/launcher-database-fixture.ts` the launcher
  under test reads a clock that stands still until the fake release moves it: by
  the length of its slow migration, or without end when it hangs. The release
  waits until the launcher has seen each step. The launcher and its limits are
  unchanged. The wait for the result now ends after 20 seconds in which nothing
  happens, or 5 seconds before the test's own budget when something still does,
  and shows the service log either way. The tests of a release that hangs or is
  stuck in its upgrade also check that both its boots got the whole limit and no
  more. This covers every test that uses the fixture; `launcher.test.ts` still
  runs the launcher on the real clock.
- **Reproduced:** yes — with a preloaded library that delays every `fsync` and
  `fdatasync`, each test in its own process:

  | Delay per sync | Before | After |
  | --- | --- | --- |
  | 1000 ms, only in release 2.0.0 | both fail; 2.0.0 misses the limit twice, as recorded | both pass |
  | 500 ms, everywhere | both fail: the wait for the result ran out | both pass (22 and 36 s) |
  | 300 ms, everywhere | both fail: the set-up boot missed its limit | both pass (14 and 22 s) |
  | 150 ms, everywhere | both pass | not run |

  The times are from before the wait kept back 5 of a test's 60 seconds. The
  tests keep that budget, so a disk much slower than 500 ms for every sync can still
  run them out of it.
- **The checks still work:** with a launcher changed to count the upgrade towards
  the readiness limit, to give up after half the limit, or never to give up on a
  release or on an upgrade, the tests for it failed. "Half the limit" was the
  readiness limit; the check on the length of the upgrade limit was added later
  and has not been tried against a changed launcher.
- **Stress:** `bun scripts/test-under-contention.ts --burners 6 -- bun test ./packages/cli/tests/launcher-upgrade.test.ts --isolate -t "takes longer than the readiness limit|stops an upgrade at its own limit" --rerun-each=10`
  passed 20 of 20.
