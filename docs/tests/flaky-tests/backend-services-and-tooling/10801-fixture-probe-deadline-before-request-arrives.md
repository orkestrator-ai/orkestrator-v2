# The fixture server probe's deadline passes before its request arrives

- **ID:** 10801
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Base commit:** not recorded for the original run, which tested the branch
  of #3117. Reproduced at `f1bc84140`.
- **Test:** `the component suite's fixture server > a real Node probe times out without interrupting and recovers on the next tick`
- **File:** `tests/unit/playwright-fixture-server-exit.integration.test.ts`
- **Original command:** the tests Orkestrator ran before #3117 merged, on a busy
  Linux x64 host.
- **Failure:** "failed, then passed when it ran alone". The output was not kept,
  so which of the file's two tests failed is not known. The test named above is
  the only one that failed under load here.
- **Isolated rerun:** the file passed alone.

## Resolution (2026-12-30)

- **Root cause:** the test gave a real probe 100 ms and started that time with
  the request. On a starved host the time was up before the server had the
  request, so the test found 0 requests where it expected 1 (`server must accept
  the hanging request`). The answered probe after it had the same 100 ms and
  could end as `inconclusive` instead of `up`. The watcher
  (`tests/playwright-fixture-server-watch.ts`) was right both times: a probe
  without an answer in time does not count. It is unchanged.
- **Fix:** in the test only. The probe's deadline is still Node's own timeout of
  the length the watch asks for, but it starts when the server has the request,
  for the answered probe as well as the hanging one. When it runs out, the abort
  waits for one round of I/O, so a stall of the whole process cannot abort a
  probe whose answer is already there to be read. The test also checks that
  every probe asks for exactly one interval and that each of those deadlines
  started. No check was removed and no limit was raised.
- **Reproduced:** yes. The old test, run with
  `bun scripts/test-under-contention.ts --burners <n> -- bun test tests/unit/playwright-fixture-server-exit.integration.test.ts -t "real Node probe" --rerun-each=20`,
  failed 14 of 80 with 6 burners and 80 of 80 with 20, showing both forms. A
  150 ms stall just after either request was sent failed it 10 of 10 each.
- **Stress:** the same command passed 80 of 80 with 6 burners and 40 of 40 with
  20. The test also passed 6 of 6 with 40 burners. The whole file passed 6 of 6
  with 6 burners. A 150 ms stall just after the answer was sent passed 10 of 10;
  without the round of I/O it failed 10 of 10. An answer held back for 250 ms
  fails the test 10 of 10, as it should.
- **Limit:** with 60 burners on one core the test failed 6 of 66, each time
  because the child reached its 8 s limit (exit 143). An earlier version of the
  fix, which did not start the answered probe's deadline, passed 66 of 66 there
  and failed the same way in 3 of 6 with 80. Run side by side at 60, both passed
  48 of 48 and took equally long. That is far more load than this registry has
  recorded for a host, so the limit stays.

### A second effect: a request from elsewhere

While other copies of this file ran, the server twice counted one request more
than the probe had sent. It did not happen again in several hundred runs, and
servers that nobody called received nothing, so the sender is not known. The
probe now has a path of its own and only requests to it are counted. An added
request to `/` failed the old test 5 of 5; the new one passed 5 of 5.

### The other test in the file

`a run whose fixture server exits stops within a few probes and says why` never
failed under load, with up to 20 burners. It also passed when the server exited
as soon as the run's setup had checked it (5 of 5), and when the interrupt could
land between short cases (12 of 12). It still fails when the watcher does not
send its interrupt.

It does fail if another process listens on the closed port, because the watcher
then gets answers. In a private network namespace with 80 ports, a new listener
was given the closed port in 1 of 20 rounds that used up every free port. That
is unlikely among a host's normal range and was not seen in a run, so nothing
was changed for it.
