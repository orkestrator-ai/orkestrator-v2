# Codex capacity retry: Stop's escalation restarted the fake app-server and lost the request's journal record

- **ID:** 10138
- **Status:** resolved
- **Date observed:** 2026-12-07
- **Test:** `capacity retry > Stop while the continuation is starting interrupts
  it once app-server names it`
  (`bridges/codex-bridge/src/app-server-runtime-capacity-retry.test.ts:300`)
- **Observed in:** CI run 47928448467, job 147010024785 `Tests (root-bridges)`,
  pull request #2685 (branch `launch-polish-f518d1c398a3-r1`, head
  `f6dc6870e`, base `8c206a56f`). The pull request does not touch
  `bridges/codex-bridge`.
- **Original command:** the CI `Tests (root-bridges)` shard of the complete
  non-iOS suite; the bridges group had two worker slots beside the root group
  and the Codex protocol lockfile check, and the Codex bridge ran
  `test:bridge` (one Bun worker).
- **Failure:** after 363.77 ms,
  `expect(h.runtime.getJournal().get("req-1")).toMatchObject({ terminalStatus:
  "interrupted" })` failed with `received value must be a non-null object`:
  the dispatch journal no longer held the request. The status assertion on
  the line before (`idle`) had passed.
- **Suite counts:** Codex bridge 2,936 passed, 73 skipped, 1 failed across
  3,010 tests in 146 files (41.15 s).
- **Isolated rerun:** the runner's rerun of the file alone passed (636 ms).

## Resolution (2026-12-08)

- **Root cause:** the test raced Stop's interrupt escalation, which ran on
  wall-clock timers the harness sets to 30 ms
  (`interruptTimeoutMs: 30` in `app-server-runtime-test-harness.ts`). After
  Stop interrupts the continuation turn, the runtime waits for its terminal
  event (`waitForTurnTerminal`). If none arrives in 30 ms it asks again, waits
  another 30 ms, reads the thread's persisted turns (`thread/read`), and as a
  last resort restarts app-server. The test delivered the `turn/completed`
  event itself, after `waitForRequest("turn/interrupt")` resumed it, so a
  runner that stalled the test process for about 60 ms let both windows
  expire. The scripted child's `thread/read` reported no turns, unlike a real
  app-server, which has persisted the interrupted turn by then. The engine
  therefore restarted the child. Restart recovery reconciled the turn by its
  continuation id, found it absent, and `forget`ed `req-1`. Depending on
  where the stall landed, the test then saw a missing journal record (the CI
  failure), a `failed` status, or a `session.error`. The product followed its
  documented escalation; the fake app-server was the part that did not
  behave like app-server.
- **Fix:** the test's scripted app-server now records the turn it is asked to
  interrupt and reports it as `interrupted` from `thread/read`, so a late
  terminal event resolves the escalation from persisted state, as it would
  against app-server, instead of restarting the child. The test also asserts
  that app-server was never replaced (`h.children` has length 1). No product
  code, deadline or other assertion changed.
- **Reproduced:** yes. A temporary `await Bun.sleep(CR_DELAY)` before the test
  sends `turn/completed` (run alone,
  `bun test src/app-server-runtime-capacity-retry.test.ts --preload ../../tests/setup-node.ts -t 'continuation is starting'`
  from `bridges/codex-bridge`) made the unchanged test fail at every delay
  from 62 ms up (62–67 ms: a `session.error`; 68–72 ms and 75–100 ms: status
  `failed`; at the moment of the delay the journal record was already
  `undefined` and a second child had been spawned). At 0, 45, 55, 60 and
  61 ms it passed. With the fix, the same injection passed at 0, 45, 62, 65,
  70, 100 and 200 ms. The exact CI interleaving (status `idle` with the
  record gone) was not hit, because it depends on where the stall falls
  within recovery. All of these outcomes come from the same restart.
- **Stress:** `mise run test:logged -- --name stress-10138 -- mise exec -- bun
  scripts/test-under-contention.ts -- <loop>`, where the loop ran `bun test
  ./src/app-server-runtime-capacity-retry.test.ts --preload
  ../../tests/setup-node.ts --parallel=1 --only-failures` from
  `bridges/codex-bridge` in 40 fresh processes. Six burners were pinned with
  it to one core, on base `922113751`. Result: PASS, 40 of 40, 51.6 s. Before
  the fix, the same 40-run loop also passed (46.8 s). Contention did not
  stall the test for the 60 ms the race needs. The committed regression
  test now withholds the terminal event and checks that Stop reads the
  persisted result, records the interruption, and keeps the original child.

`--rerun-each` is not usable for this file: from the third repetition every
test fails within a few milliseconds (seen on the unchanged file too, for
`continues a turn the model refused for capacity and succeeds`), so the stress
runs use fresh processes.

## Related

- The sibling test `deleting the last session cancels a starting retry before
  unsubscribe` in the same file has its scripted `turn/interrupt` notify
  `turn/completed`, and its `thread/read` also reports no turns. It failed on
  2026-12-29 through a fault in the bridge:
  [10633](10633-codex-stop-misses-an-early-turn-end.md).
- The harness no longer runs Stop's escalation on real time
  ([10642](10642-codex-steer-cancelling-escalation-restart.md)).
