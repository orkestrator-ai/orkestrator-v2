# Pooled-socket disconnect (streaming) reported PRECONDITIONS_NEVER_HELD

- **ID:** 10235
- **Status:** resolved
- **Date observed:** 2026-12-08 (flake sweeps #2722 and #2723), reproduced
  2026-12-09 on Linux host C (x64, 12 cores).
- **Base:** `c99e02ba0` (`main`).
- **Test:** `remote gateway > a client disconnect after its upstream finished
  leaves the next request on that socket alone (streaming)`
  (`apps/backend/tests/gateway-proxy.test.ts`).
- **Failure:** `expect(stdout).toContain("SECOND_REQUEST_SERVED")`; the
  scenario child printed `PRECONDITIONS_NEVER_HELD` after all five attempts
  (about 1.6 s). Failed every run on Linux host C in the default suite and
  alone; GitHub CI passed it at `da4296984`.
- **Original command:** `mise run test` (workspace group) in both sweeps; the
  aggregate runner's isolated rerun of the file failed the same way.
- **Isolated rerun:** `mise run test:files -- apps/backend/tests/gateway-proxy.test.ts`
  → 23 pass, 1 fail. With the unpinned Bun 1.4.0 on this host's PATH the same
  file passed, which is why a bare `bun test` did not reproduce it. Not a
  flake: a host dependency of the test's precondition.

## Resolution (2026-12-09)

- **Root cause:** the precondition required `downstreamDelayed`, which the
  test's `ServerResponse.prototype.end` hook sets when the gateway calls
  `end()` on request A's response. Instrumenting the scenario showed, on every
  attempt, `heldPort === bigPort`, `answered: false` and
  `downstreamFinished: false` (the scenario itself held), but
  `downstreamDelayed: false` and `writableEnded: false`: the gateway had
  written 246–262 KiB of gzip and two to four `write()` calls had returned
  `false`. Request A's client is paused, so with this host's loopback socket
  buffers the coded body does not fit, Bun 1.4.4 reports the backpressure, and
  the gateway's pipeline waits for a drain that never comes. It never reaches
  `end()`, so the hook never runs. Bun 1.4.0 buffered the writes without
  backpressure and reached `end()`; CI's buffers apparently absorb the body.
  No gateway bug: the pooled socket was reused and B was served.
- **Fix:** the test also records backpressure on A's response (a refused
  `write()`, cleared on `drain`) and accepts either hold: `end()` deferred by
  the hook, or writes blocked by the paused client. Both keep A's response from
  finishing before A disconnects, and the check runs synchronously right
  before the disconnect. The verdict (`SECOND_REQUEST_SERVED`) and the other
  preconditions are unchanged; no product code changed.
- **Still catches the bug:** with the gateway's
  `if (!proxyRequest.destroyed)` guard in `cancelProxyForDisconnect` removed,
  both the buffered and the streaming cases fail with `SECOND_REQUEST_FAILED
  502 {"error":"Proxy client disconnected"}` (two runs each); restored after.
- **Stress:** `mise exec -- bun test tests/gateway-proxy.test.ts -t "socket
  alone"` (from `apps/backend`) 15 of 15 passed; Bun 1.4.0 8 of 8; four
  concurrent copies of the whole file with `--preload ../../tests/setup-node.ts`,
  three rounds: 12 of 12 passed (24 tests each).
  `mise run test:files -- apps/backend/tests/gateway-proxy.test.ts` passed
  (24 pass).

## Recurrence and resolution (2026-12-31)

- **Base:** `fb076263b`; `mise run flaky:recurrence -- 10235 --base fb076263b`
  reported a real recurrence.
- **Command:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 apps/backend/tests/gateway-proxy.test.ts`:
  one of two runs printed `PRECONDITIONS_NEVER_HELD` after 22 s.
- **Root cause:** request A was held open for one second. On a busy machine
  request B came later than that, so A had been answered in all five attempts.
  The scenario's own 25 s limit also covered loading the gateway, which took 12
  to 18 s there; the scenario itself took under 3 s.
- **Fix:** A is held until its client has left, and B is sent only once A is
  held. The 25 s limit starts after the gateway is loaded; the test kills a child
  that has not exited after 55 s, loading included. The verdict and the
  preconditions are unchanged.
- **Reproduced:** yes — with B sent 1.2 s later the old test failed 2 of 2 and the
  new one passed 2 of 2.
- **Stress:** the complete owner passed 8 of 8 on one core shared with four busy loops.
