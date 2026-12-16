# Orphaned lock removal beat the stale-lock takeover

- **ID:** 10376
- **Status:** resolved
- **Test:** `release-linux-remote.sh > a build that dies before releasing the lock is reported, and its result kept`
- **File:** `tests/unit/release/release-linux-remote-script.test.ts`

## Observation (2026-12-16)

Seen on branch `worker-environment-7cb1bfb24c70-r1`, base `fc552f5ce`, during a
review fix that did not touch this test. The command was
`mise run test:files -- ./tests/unit/release/release-linux-remote-script.test.ts`,
which runs `bun test <file> --only-failures --parallel=1`. 16 of 17 passed.
The assertion at line 491 failed after 976.82 ms: the next build's output had
`release-desktop build exited with 0` but no
`removed a stale lock left by pid <pid>`.

Across about 40 runs of the file, 2 of 7 `test:files` runs failed one test.
This case is the one whose output was kept. The other run's failing test was
not captured. 16 sequential direct `bun test` runs and 18 runs started six at
a time all passed.

## Hypothesis

`gateLockRemoval()` stubs `rm` with a loop that checks the gate before its
parent: `while [ ! -e "$FAKE_UNLOCK_GATE" ]; do kill -0 "$PPID" || exit 1; sleep 0.05; done`
and then `exec /bin/rm "$@"`. The test SIGKILLs the build, waits for the
follower to exit (it polls every 0.1 s), and then writes the gate. If the
orphaned stub is still sleeping when the gate appears, its next iteration
leaves the loop at the gate check and removes the lock itself. The next build
then finds no stale lock to take over. This has not been confirmed by forcing
the interleaving.

A likely fix is to have the stub record that it gave up (for example
by touching `$FAKE_UNLOCK_GATE.abandoned` before `exit 1`). The test would
wait for that marker before writing the gate.

## Recurrence (2026-12-16)

The recurrence check returned open on both bases. On main at
`b3871fe3d0ededf07e42f9e255f151d7ff147c7e`, five standalone runs of
`mise run test:files -- tests/unit/release/release-linux-remote-script.test.ts`
(one worker) passed 17/17 four times, including the isolated rerun. Run 3
passed 16/17. The takeover message was absent at line 491 (626.01 ms).

PR #2859 at `7404904f2` (base `27c1a1281a2cf8ea826ed29d50d70d7e9aaabd4a`)
changed the neighboring successful unlock test. The commands below with
names `pr2859-solo` and `pr2859-cpu` reproduced the same missing message at
line 485. Standalone passed 19/20 (failure 722.05 ms), and contention on
core 15 passed 15/20 (failures 1225.37–1593.81 ms).

## Resolution (2026-12-16)

- **Root cause:** The follower and the fake `rm` detect the writer's death
  independently. When the follower finished first, the test opened the gate.
  The orphan could then skip the loop's parent check and delete the lock
  before the next build inspected it.
- **Fix:** In `gateLockRemoval()`, the stub signals readiness with its parent
  PID so the test kills the writer only after the stub starts. The test keeps
  the gate closed and waits for the stub's abandonment marker on its exit
  path. It checks the lock still exists before starting the next build.
- **Reproduced:** yes — both stress commands failed on #2859 as above.
  With the fix applied to #2859, each passed 20/20 and the full file passed
  17/17 via the standalone command above.
- **Stress:** Ran these commands on #2859 with the fix.

```sh
mise run test:logged -- --name fixed-solo -- bun test ./tests/unit/release/release-linux-remote-script.test.ts --parallel=1 --isolate --rerun-each=20 -t 'a build that dies before releasing the lock' --only-failures
mise run test:logged -- --name fixed-cpu -- bun scripts/test-under-contention.ts --burners 3 -- bun test ./tests/unit/release/release-linux-remote-script.test.ts --parallel=1 --isolate --rerun-each=20 -t 'a build that dies before releasing the lock' --only-failures
```

On the worker at base `b3871fe3d` with the same patch, five standalone
file runs passed 85/85. Both stress commands (names `worker-solo` and
`worker-cpu`, adding `--show-output`) passed 20/20 each.
