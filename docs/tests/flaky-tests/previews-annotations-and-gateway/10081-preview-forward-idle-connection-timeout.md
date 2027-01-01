# Preview forwarding times out waiting to register a held connection

- **ID:** 10081
- **Status:** open
- **Date observed:** 2026-11-26
- **Test:** `PreviewExternalForward > reports idle only once no connection is open, then closes cleanly`
- **File:** `apps/desktop/tests/preview-external-forward.test.ts`
- **Host:** Linux, Bun 1.4.4.
- **Observing head:** `211ed17ef`.
- **Observing branch base:** `625bfca0cc7470260e60372339fa4c23fa5cefd9`.

## Observation

`mise run test:logged -- --name review-default-tests -- mise run test`
failed this test in the desktop workspace suite with two Bun workers. The
desktop suite reported 2,295 passes, 1 failure and 14 skips across 151 files.
The test failed after 2,896.72 ms with `Condition was not reached.` at
`preview-external-forward.test.ts:358`. The TCP client had connected, but
the test's polling helper never observed the forward cancel the idle timer
while the client socket was held open.

The unchanged owning file passed in isolation (2.48 s, exit 0):

```bash
env -u NODE_ENV mise run test:logged -- --name preview-external-forward-alone -- \
  bun test --cwd apps/desktop --preload ../../tests/setup-node.ts \
  ./tests/preview-external-forward.test.ts --parallel=1 --only-failures
```

## Assessment

The failure was at the first idle timer transition, before the test destroyed
the socket. The cause remains unconfirmed. A client-side connect callback does
not establish when the server's connection handler ran or whether the timer
transition was visible to the poll. Capture the server-side connection event
and timer bookkeeping under contention to distinguish those possibilities.

## Resolution (2026-12-08)

- **Root cause:** the test, not the forward. `until()` polled
  `timers.pending.size` with at most 2,000 `Bun.sleep(1)` attempts, about
  2 to 3 s of wall clock. The forward clears its idle timer from the server's
  `connection` event, which runs after the client's connect callback. On a
  worker starved of CPU the attempts ran out before that event did, which is
  exactly the recorded `Condition was not reached.` at line 358 after
  2,896.72 ms. The forward has no deadline here; a late `connection` event
  only delays when idleness is counted.
- **Fix:** `ManualTimers` in `apps/desktop/tests/preview-external-forward.test.ts`
  wakes waiters from its own `set` and `clear`, and `settle(size)` waits for
  the forward to arm or clear its timers rather than for a number of polls.
  The three waits on the timer count use it; the test's own timeout is the hang
  watchdog. The waits on `manager.stats()` keep `until()`. No assertion was
  removed or loosened.
- **Reproduced:** yes. A test-only preload
  (`output/flaky-sweep/delay-forward-connection.ts`, uncommitted) delivered the
  forward's connection bookkeeping (`clearIdle` with a socket open) 3.5 s late.
  Before the fix the test failed with `Condition was not reached.` at the same
  first wait after 2,814.64 ms; after it, it passed under the same preload.
  Commands, from the repository root:
  `env -u NODE_ENV mise run test:logged -- --name repro-10081-before -- bun test --cwd apps/desktop --preload ../../tests/setup-node.ts --preload ../../output/flaky-sweep/delay-forward-connection.ts ./tests/preview-external-forward.test.ts --parallel=1 -t "reports idle only once"`
  (and `repro-10081-after`).
- **Stress:** `env -u NODE_ENV mise run test:logged -- --name stress-10081 --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bun test --cwd apps/desktop --preload ../../tests/setup-node.ts ./tests/preview-external-forward.test.ts --parallel=1 --rerun-each=20`
  passed 500 of 500 (macOS, burners unpinned because `taskset` is Linux-only;
  host load average about 30).

The reproduction preload, saved as `output/flaky-sweep/delay-forward-connection.ts` (git-ignored) for the commands above:

```ts
// Reproduction preload for flake 10081: deliver the forward's server-side
// connection bookkeeping 3.5 s late, the way a starved worker would.
import { PreviewExternalForward } from "../../apps/desktop/electron/preview-external-forward";
const proto = PreviewExternalForward.prototype as unknown as { clearIdle(): void };
const original = proto.clearIdle;
proto.clearIdle = function (this: { sockets?: Set<unknown> }) {
  // Only the connection path clears while sockets exist; delay that one.
  if ((this.sockets?.size ?? 0) > 0) {
    setTimeout(() => original.call(this), 3_500);
    return;
  }
  original.call(this);
};
```

## Recurrence (2026-12-22)

- **Host:** Linux, Bun 1.5.0. **Observing head:** `234feb2b5`.
- **Observing branch base:** `a57ae4af7a5a7935b63d5c11dbd33a539f707c9f`, which
  contains the 2026-12-08 fix (`afadd48b1`). `mise run flaky:recurrence`
  reports a real recurrence.
- **Command:** `mise run test:logged -- --name review-default-tests -- mise run test`.
  The contention-sensitive desktop workspace group ran with two Bun workers:
  42 passes and 1 failure across 3 files in 62.19 s.
- **Failure:** `this test timed out after 60000ms.` (60,004.76 ms). The log
  names no line, so which wait hung is not known. The earlier
  `Condition was not reached.` message can no longer come from this test,
  because its waits on the timers now have no deadline of their own.
- **Isolated reruns:** the runner's own rerun of the owning file passed
  (2.6 s), as did a later rerun with the command under Observation. The file
  also passed on a checkout of the base commit.
- **Contention:** `env -u NODE_ENV mise run test:logged -- --name pef-contention --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bun test --cwd apps/desktop --preload ../../tests/setup-node.ts ./tests/preview-external-forward.test.ts --parallel=1 --rerun-each=20 -t "reports idle only once"`
  passed 20 of 20 in 34 s. Not reproduced.
- **Assessment:** cause unknown. A 60 s hang is not explained by the late
  `connection` event of the first resolution, unless the event never arrived.
  The next step is to capture which wait is pending, together with the
  forward's socket and timer counts, when the test times out. The observing
  branch changed only coordinator prompt strings and documentation.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The whole file passed 6 of 6 with six busy processes on its core (150 checks).
The 60 s hang of 2026-12-22 was not reproduced and its waiting step is unknown.
