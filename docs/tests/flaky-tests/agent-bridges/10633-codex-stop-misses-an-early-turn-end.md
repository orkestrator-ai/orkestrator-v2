# Codex Stop missed a turn end that came before it waited, and restarted app-server

- **ID:** 10633
- **Status:** resolved
- **Date observed:** 2026-12-29
- **Test:** `capacity retry > deleting the last session cancels a starting retry
  before unsubscribe`
  (`bridges/codex-bridge/src/app-server-runtime-capacity-retry.test.ts:485`)
- **Observed in:** CI run 52442057900, job 162227259611 `Tests (root-bridges)`,
  branch `clear-stale-failure-a8a01b36ea3d-r1` at `ecdfb8de5`.
- **Failure:** after 131.82 ms, `Expected: < -1`, `Received: -1`: neither
  `turn/interrupt` nor `thread/unsubscribe` was among the current child's
  requests.
- **Isolated rerun:** passed.

## Resolution (2026-12-30)

- **Root cause:** a fault in the bridge. `AppServerEngine.waitForTurnTerminal`
  only heard a `turn/completed` that arrived while it was waiting. Stop
  (`CodexRuntimeTail.abort`) waits only after `turn/interrupt` is answered and
  the stop is written to disk, so an end reported in that gap was lost. The
  turn itself settled, but Stop's background escalation went on: it waited,
  interrupted the finished turn again, waited, read the thread's history, and
  restarted app-server when history did not list the turn. The harness's waits
  are 30 ms, so a test stalled for about 60 ms looked at the requests of a
  replacement child, which had received neither. In production the waits are
  15 s, so a Stop whose turn had long ended could, 30 s later, restart
  app-server under every other tab when the history read failed or had no such
  turn.
- **Fix:** the engine keeps the last ended turn of each thread (bounded, and
  dropped on unsubscribe), and `waitForTurnTerminal` answers from it at once.
  Otherwise it watches for the end until it returns, so an end reported between
  its waits or during the history read is kept, even if the last tab closes or a
  later turn ends meanwhile. Covered by two engine tests ("a turn that ended
  before the wait began is not escalated", "an end reported while persisted
  history is read prevents the restart"), a runtime test ("a turn that ends
  while Stop is written down leaves nothing to escalate"), and new assertions in
  this test: no escalation timer is left armed and app-server was not replaced.
  With the remembered turn disabled, all four fail without any injected delay.
- **Added in review:** "an end reported while history is read survives when …"
  covers the closed tab and the later turn. Because Stop now hears of an end
  sooner, it also waits for the turn's events still held behind a rollout read
  before it ends the turn itself; otherwise it dropped the last message and the
  turn's error. Covered by "Stop keeps the last message and error of a turn
  whose end waits on a read" and "deleting the last session keeps a
  continuation's end that waits on a rollout read". These faults were found by
  reading the code, not from a recorded failure.
- **Reproduced:** yes. A temporary `await Bun.sleep(100)` before the test reads
  the requests failed it with the recorded `Expected: < -1`, `Received: -1`; at
  0 and 40 ms it passed. With only the bridge fix, the same injection passed at
  0, 40, 62, 100, 200 and 1,000 ms.
- **Stress:** `mise run test:logged -- --name s-retry -- bun
  scripts/test-under-contention.ts --core 17 --burners 6 -- <loop>`, where the
  loop runs the whole file in fresh processes (`bun test
  ./src/app-server-runtime-capacity-retry.test.ts --preload
  ../../tests/setup-node.ts --parallel=1 --only-failures` from
  `bridges/codex-bridge`): 30 of 30, 41.5 s, Linux arm64, Bun 1.5.0, beside
  three other such loops, base `575588b6d`.

## Related

- [10138](10138-codex-capacity-retry-stop-escalation-restart.md): the same
  escalation, reached because the test sent the end late.
- [10642](10642-codex-steer-cancelling-escalation-restart.md): the same
  escalation, in a test where the turn never ends.
