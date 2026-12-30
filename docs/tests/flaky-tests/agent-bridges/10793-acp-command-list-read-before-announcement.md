# ACP old command list: the test read the list before the agent had sent it

- **ID:** 10793
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Test:** `ACP provider commands > mixed-version: old backend, current bridge >
  the enhanced session catalogue still reads as the old command list`
  (`bridges/acp-bridge/src/acp-http.test.ts:1028`)
- **Observed in:** CI run 52827919631 (pull request #3112, which does not change
  the file), job 163529926579 `Tests (root-bridges)`, at `9690a2064`, base
  `abbb9b166`.
- **Failure:** after 91.18 ms, `Expected: "ready"`, `Received: "stale"`.
- **Isolated rerun:** passed (5.5 s, "PASSED ALONE").

## Resolution (2026-12-30)

- **Root cause:** a fault in the test. An ACP agent sends its commands in a
  message of its own after it answers `session/new`. The bridge answers
  `/session/create` on the first message and reports `stale` until the second
  arrives (`commandCatalogue` in `acp-commands.ts`). The fake agent reads its
  commands file between the two writes, so on a busy machine it can be
  descheduled there. The test read `/commands` once, straight after creating
  the session, and saw `stale`. The bridge is right: ACP does not promise a
  list, so creating a session cannot wait for one.
- **Fix:** `commandBridge` in the test file has `announced()`, which waits for
  the catalogue to be `ready` and names a list that never arrives. The test
  waits there, then makes the same read with the same assertions. The other
  command tests already waited and now use the same helper. The tests that
  check `stale` on purpose are unchanged.
- **Added:** `a list announced after the session was created turns stale into
  ready` holds the announcement with the fake agent's new
  `FAKE_ACP_COMMANDS_RELEASE_FILE`, so the late order is covered on every run.
  Only that file sends the held list; no timeout does, so a release that goes
  wrong fails the test.
- **Reproduced:** yes, in two ways on the unchanged test at `fdc1f5c3e`.
  - Load only: `bun ../../scripts/test-under-contention.ts --core 15 -- bun test
    ./src/acp-http.test.ts -t "enhanced session catalogue" --rerun-each=60` from
    `bridges/acp-bridge` failed 1 of 60 with the recorded values.
  - Forced order: a temporary 500 ms delay before the fake agent's announcement
    failed this test 3 of 3 times, and no other `ACP provider commands` test.
  - With the fix, all 15 `ACP provider commands` tests passed 3 of 3 with a
    500 ms and with a 2 s delay. With the announcement removed, the test failed
    after its 60 s wait with `No command list arrived from the agent` and the
    last `stale` answer.
- **Stress:** 66 of 66 whole-file runs in 245 s, Linux arm64, Bun 1.5.0, 18 cores,
  load average 48 to 61, base `fdc1f5c3e`. Six lanes ran at once, one each on
  cores 12 to 17: `bun scripts/test-under-contention.ts --core <n> --burners 3
  -- <loop>`, where the loop runs the file 11 times in fresh processes (`bun
  test ./src/acp-http.test.ts --preload ../../tests/setup-node.ts --parallel=1
  --only-failures` from `bridges/acp-bridge`).
