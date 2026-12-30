# The Codex watchdog timed out on an exited shell

- **ID:** 10305
- **Status:** open
- **Date observed:** 2026-12-13
- **Test:** `child hang watchdog > settles with the work when the child closes and counts multibyte output`
- **File:** `bridges/codex-bridge/src/testing/child-hang-watchdog.test.ts:22`
- **Base:** `b509c4a92b968b8d2cccad497135cf4f86c97d93` on `verify-codex-persistence-e57421abb049`

## Observation

`mise run test:logged -- --name full --show-output -- mise run test` ran the
bridges group with two slots. Codex ran with Bun 1.4.4 and one parallel worker
on macOS. It reported 2,667 passed, 74 skipped and one failed across 140 files
in 95.80 s. The failing test took 45,199.23 ms.

```text
child process did not settle within 45000 ms: quick: pid=75191 alive=reaped spawn=+0ms exit=never close=never exitCode=0 signalCode=null stdout=0B open stderr=0B open
```

The shell had already exited successfully, but the watcher had seen neither
the exit event nor any pipe activity. The command only prints one character on
each stream. A delay or loss in child event delivery under load is possible.
The observation does not establish the cause.

## Isolated rerun

`mise run test:logged -- --name watchdog --show-output -- bun test --cwd bridges/codex-bridge ./src/testing/child-hang-watchdog.test.ts --parallel=2 --only-failures`
passed both tests with 14 assertions in 86 ms.

## Investigation (2026-12-16)

On `fc552f5ce`, macOS arm64 with Bun 1.4.4 and host reachability off,
the three Codex owners passed 100 repetitions in one invocation and
100 fresh invocations under six unpinned CPU burners. Another 25 fresh
invocations at background priority ran beside two account-switch suites.
All 225 runs passed (2,925/2,925 tests across the three files).

```sh
mise run test:logged -- --name codex-before --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts ./src/testing/child-hang-watchdog.test.ts --preload ../../tests/setup-node.ts --parallel=3 --only-failures --rerun-each=100
mise run test:logged -- --name codex-fresh --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bash -ec 'for i in {1..100}; do bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts ./src/testing/child-hang-watchdog.test.ts --preload ../../tests/setup-node.ts --parallel=3 --only-failures; done'
mise run test:logged -- --name cold-child --show-output -- taskpolicy -b bash -ec 'for i in {1..25}; do bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts ./src/testing/child-hang-watchdog.test.ts --preload ../../tests/setup-node.ts --parallel=3 --only-failures; done'
```

The quick-shell case passed 225/225 times. A separate logged probe
(`watchdog-gap`) also passed 200/200 real shells. It inserted
`Bun.sleepSync(25)` after spawn and before attaching the watcher, then
required exit code zero, close and both ended streams with 2 and 3 bytes.
Even giving the shell a head start did not recreate the lost events.
Keep open for a failing fresh worker with the lifecycle report and a trace
of when its first child and pipes were registered and drained. A test
that synthesized the events could not establish what the runtime lost.

## Investigation (2026-12-30) — left open

**A Bun 1.4.4 fault is the likely cause, but it has not been shown to produce
the recorded state.** Bun 1.4.4 lost child-process events: when an event-loop
tick ran inside another (an awaited `expect(promise).resolves` or `.rejects`
did this in `bun test`), the outer tick skipped the rest of its ready events. A
child's output pipes, and on macOS its exit, are watched one-shot, so a skipped
event never came again and `close` never fired
([upstream notes](../../../upstream-issues/bun-nested-tick-loses-child-process-events.md)).
Bun 1.5.0, the project's pin since `42d2db26c` (2026-12-19), no longer runs
that nested tick. The same fault resolved [0093](0093-runtime-environment-refresh-sources-configured-r.md)
and [0210](0210-fake-codex-process-timeout.md).

| Evidence | Child | `exit` event | `close` event |
| --- | --- | --- | --- |
| This case, macOS, Bun 1.4.4 | reaped, `exitCode=0` | never | never |
| Injected loss, Linux arm64, Bun 1.4.4 | reaped | seen | never |
| Lost exits in the upstream macOS probe, Bun 1.4.4 | unreaped zombie | never | never |

No reproduction shows a child that was reaped, with its exit code known, and no
`exit` event. A second fault, which the upgrade may not have fixed, is not ruled
out.

- **Injection:** a scratch test spawned two children at a time as this test
  does (`spawn("/bin/sh", ["-c", "printf …"])` on pipes), then awaited
  `expect(Bun.sleep(1)).resolves` while they finished. Bun 1.4.4 hung 2 of 60
  and 39 of 250 rounds; without the nested tick, 0 of 60. Bun 1.5.0 hung 0 of
  1,060. The committed probe (`scripts/lost-child-event/nested-tick.ts`, 500
  iterations) agrees: 1.4.4 lost 82 of 1,000 closes in `sleep` mode and 75 of
  1,500 in `resolves`; 1.5.0 lost none. All of this ran on Linux arm64.
- **No recorded recurrence since the upgrade:** none of the 45 failed
  `root-bridges` CI jobs from 2026-12-19 to 2026-12-30 lists this test.
- **Stress:** `mise run test:logged -- --name s-child -- bun
  scripts/test-under-contention.ts --core 14 --burners 6 -- <loop>` over
  `runtime-env.test.ts`, `fake-codex-app-server.test.ts` and
  `child-hang-watchdog.test.ts` in fresh processes: 30 of 30, 24.0 s, Bun
  1.5.0, base `575588b6d`.

To close this case, run the injection on macOS with Bun 1.4.4 until the watchdog
reports the recorded state (`alive=reaped exit=never close=never exitCode=0`),
then show that the same run on the current pin does not; or explain from Bun's
source how the nested tick leads to that state. A recurrence on Bun 1.5.0 or
later rules the nested tick out.
