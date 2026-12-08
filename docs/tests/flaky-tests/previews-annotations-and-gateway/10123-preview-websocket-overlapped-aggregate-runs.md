# Preview websocket: failed under two overlapped aggregate runs

- **ID:** 10123
- **Status:** resolved
- **Date observed:** 2026-12-06

File: `packages/protocol/src/node/preview-websocket.test.ts`. The failing
test's name and message were not retained (see Observation).

No existing index entry matched this file; this records a new case, not a
counted recurrence.

## Observation

- **Branch:** `concurrency-overlap-test-4ee8277950fb-r1` (efficiency item
  3004), base `5124c9a58` (`main`), tested commit `04809f4ec`. The branch
  changes only the root test group's preloads and the aggregate runner; it
  does not touch `packages/protocol`.
- **Original command:** the item's V-1 experiment, repeat 1 of 3, on beelink2
  (16 cores, 62 GiB): two complete default-tier aggregates started 5 s apart
  from two worktrees of the same commit, each
  `ORKESTRATOR_TEST_SKIP_GUARDS=1 ORKESTRATOR_TEST_ALLOW_CONCURRENT=1 bun scripts/run-logged.ts --show-output -- bun scripts/test-all.ts`,
  with the host aggregate lock lifted for the experiment only. The failure
  was in the second worktree's run, in the workspace group (protocol
  `test:workspace`, two workers).
- **Host:** load average peaked at 25.6 (mean 19.8), CPU pressure
  `some avg10` peaked at 32.9 %; no memory pressure, swap unchanged, no core
  dumps.
- **Counts:** the workspace group failed after 376.0 s with this one failure;
  the run's other failure was `tests/unit/release/package-config.test.ts`,
  which fails alone on `main` at `5124c9a58`.
- **Not retained:** the failing test's name and message were in the part of
  the group log the runner keeps only in its failure artifact directory,
  which this work was not permitted to read.

## Isolated rerun

The aggregate's own rerun of the owning file alone passed (942 ms): "PASSED
ALONE … likely a load flake". A contention run afterwards also passed:

```sh
mise run test:logged -- --name preview-ws-contention --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bash -c 'cd packages/protocol && bun test src/node/preview-websocket.test.ts --preload ../../tests/setup-node.ts --parallel=1 --rerun-each=10'
```

120 pass, 0 fail, 13.6 s.

## Assessment

Unconfirmed. The file has several bounded polls of about 200 ms
(`for (attempt < 100 …) await Bun.sleep(2)`, for example lines 298 and 385)
followed by an assertion; a test process starved of CPU for longer than that
would fail there. It did not fail in the three serial baseline runs, nor in
the other five overlapped runs.

## Next evidence

If it recurs, record the test name and message. Before changing a bound, ask
whether a slow machine would see the same gap in the product (the preview
websocket's close and drain deadlines) or only in the test's poll.

## Resolution (2026-12-08)

- **Root cause:** the test's waits. Every case in the `preview websocket`
  describe waited for bytes, messages or the server's accept with
  `for (attempt < 100) await Bun.sleep(2)` (500 attempts for the 64-bit case),
  about 200 ms of wall clock, then asserted on whatever had arrived. Delivery
  later than that, as on a worker starved of CPU, failed the assertion
  although the endpoint was correct. The failing test's name was not retained,
  so which of these polls failed on 2026-12-06 is not known; every one of them
  has the same shape and fails the same way under delay (below).
- **Fix:** `packages/protocol/src/node/preview-websocket.test.ts` waits on the
  events themselves: a small `signal()` helper wakes waiters from the raw
  client's `data` and `close` events and from the endpoint's `message` event,
  `rawClient().receivedAtLeast(n)` resolves once `n` frame bytes arrived or the
  socket closed (so a closed socket still fails fast on its assertion), and
  `echoServer().firstAccepted` resolves from the server's `upgrade`. The
  test's own timeout is the hang watchdog. The product's close and drain
  deadlines are not involved and are unchanged; no assertion was removed or
  loosened. The two `Bun.sleep(200)` waits in the real-TCP close cases are
  kept: they wait for kernel write callbacks before asserting a full send
  buffer, well inside the 2 s and 600 ms bounds they test.
- **Reproduced:** yes, by injected delay. A test-only preload
  (`output/flaky-sweep/delay-socket-writes.ts`, uncommitted) carries out every
  `net.Socket` write, end and destroy 300 ms late and in order. With it, the
  six polling cases failed 5 of 6 before the fix (`toContain`/`toEqual` on
  missing bytes; the close-handshake case alone passed) and passed 6 of 6
  after. Command shape, from the repository root:
  `env -u NODE_ENV mise run test:logged -- --name repro-10123-after --show-output -- bash -c "cd packages/protocol && bun test --preload ../../tests/setup-node.ts --preload ../../output/flaky-sweep/delay-socket-writes.ts src/node/preview-websocket.test.ts --parallel=1 -t '^preview websocket (echoes|reassembles|unmasked|64-bit|a close frame|close handshake)'"`.
  The real-TCP close cases were excluded from this run because the preload's
  always-`true` write return removes the back-pressure they measure.
- **Stress:** `env -u NODE_ENV mise run test:logged -- --name stress-10123 --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bash -c 'cd packages/protocol && bun test src/node/preview-websocket.test.ts --preload ../../tests/setup-node.ts --parallel=1 --rerun-each=20'`
  passed 240 of 240 (macOS, burners unpinned).

The reproduction preload, saved as `output/flaky-sweep/delay-socket-writes.ts` (git-ignored) for the commands above:

```ts
// Reproduction preload for flake 10123: every TCP write, end and destroy is
// carried out 300 ms late and in order, the way a starved worker delivers it.
import { Socket } from "node:net";
for (const name of ["write", "end", "destroy"] as const) {
  const original = Socket.prototype[name] as (...args: unknown[]) => unknown;
  (Socket.prototype as unknown as Record<string, unknown>)[name] = function (
    this: Socket,
    ...args: unknown[]
  ) {
    setTimeout(() => original.apply(this, args), 300);
    return name === "write" ? true : this;
  };
}
```
