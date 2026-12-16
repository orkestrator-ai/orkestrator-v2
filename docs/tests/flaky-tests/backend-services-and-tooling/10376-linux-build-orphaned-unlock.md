# Orphaned lock removal beat the stale-lock takeover

- **ID:** 10376
- **Status:** open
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
