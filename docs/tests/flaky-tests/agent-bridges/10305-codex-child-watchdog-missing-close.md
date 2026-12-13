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
