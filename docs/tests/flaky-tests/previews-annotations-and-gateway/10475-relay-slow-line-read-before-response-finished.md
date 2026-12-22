# The relay timing line is read before the gateway's response has finished

- **ID:** 10475
- **Status:** resolved
- **Date observed:** 2026-12-22
- **Test:** `an identity relay and a failed leaf report what they observed, not defaults`
- **File:** `apps/backend/tests/gateway-relay-compression.test.ts`
- **Base:** `370b5d043f5c9b586692dc56a3d9385c5670a0b1`; observed at `3e2d0d7d8`,
  which changes model catalogues and no gateway code.
- **Original command:** review preparation's
  `mise run test:logged -- --name review-default-tests -- mise run test` on a
  Linux arm64 worker.
- **Failure:** 302 ms,
  `expect(pipe).toMatchObject({ command: "get_projects", mode: "pipe", … })`:
  `received value must be a non-null object`. Workspace group: 50,383 tests,
  50,186 passed, 4 failed, 193 skipped.
- **Isolated rerun:** the aggregate runner's one-file rerun passed
  (`PASSED ALONE … (1.9s)`).

## Resolution (2026-12-22)

- **Root cause:** in the test, not the gateway. Two gaps give exactly the
  recorded error, and the run's log does not say which one it hit:
  - The gateway writes `relay.slow` from its response's `finish` event or its
    close signal (`core/nodes/relay-timing.ts`). The client can have the whole
    reply before that runs, and the test looked for the line at once.
  - `recordTiming` writes one such line a minute per command. The test relayed
    `get_projects`, as most of the file does, so an earlier relay that took
    150 ms on a loaded host used up the line.
- **Fix:** `slowRelayFields` waits for the line of a named command
  (`LogCapture.waitForRecord`), and each caller relays a command no other test
  in the file does. Its neighbour, `a slow relayed read joins the leaf timing
  without logging arguments or body`, had the first gap and uses it too. No
  assertion was loosened.
- **Reproduced:** yes. Delaying both `emit` calls in `relay-timing.ts` by 25 ms
  failed both tests with the recorded matcher error (20 pass, 2 fail); with the
  same delay the fixed file passes (22 pass). For the second gap, repeating the
  tests in one process (`--rerun-each=20`) left `get_projects`' line unwritten
  in 13 of 20 runs, however long the test waited. That command cannot stress
  this file for the same reason.
- **Stress:** the complete fixed file in 40 fresh processes, four at a time:
  40 of 40 passed.
