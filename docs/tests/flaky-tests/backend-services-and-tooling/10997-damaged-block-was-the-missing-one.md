# The test damaged the one block that had not arrived

- **ID:** 10997
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Base:** `9459fc71d`
- **Test:** `recovery > a temporary file damaged on disk never appears; its bad block is sent again`
- **File:** `apps/backend/src/core/file-transfers/engine.test.ts:396`
- **Run:** CI of pull request #3157, run 53025331939, attempt 1 (`Tests (backend)`).
- **Failure:** after 453 ms, `expect(sent).toHaveLength(2)` received length 1.
- **Isolated rerun:** the runner's own rerun of the file passed (22.8 s).

## Resolution (2026-12-31)

- **Root cause:** the test. It let any five of six blocks through, restarted, and
  damaged block 1 on disk. Several blocks travel at once, so the one left out is the
  last to arrive: mostly block 5, on a busy machine any of them. When it was
  block 1, the damage fell into the gap where block 1 was still missing. No block was
  damaged then, and only block 1 was left to send.
- **Not the cause:** a sixth block that slipped through. The cut counts a write
  before it starts, so there were never more than five.
- **The app** noticed every damaged block. The finished file was identical to the
  source in every run of the unchanged app below, those that failed included.
- **Fix:** in the test only. `cutExcept` lets exactly blocks 0 to 4 through and
  loses the connection for block 5 once those are written. The test checks that the
  journal holds these five before it does the damage, and expects exactly blocks 1
  and 5 to be sent.
- **Reproduced:** yes. With the source 60 ms late for one block, the old test failed
  for block 1 with the recorded message and passed for each of the five others.
  Without any delay, 13 of 1,440 runs of it failed under load; the journal
  lacked block 1 in those 13 and in no other run. With the source 1.2 s late for
  any one block, the new test passes.
- **Fault put back:** with the comparison of the whole file's SHA-256 removed from
  `destination-end.ts`, the new test fails: only block 5 is sent.
- **Stress:** the new test passed 1,440 of 1,440 times under the load that made the
  old one fail: three rounds of six processes at once, 80 repeats each
  (`-t "a temporary file damaged on disk" --rerun-each=80`), beside eight busy loops
  on the same four cores (`taskset`), on Linux arm64 with 18 cores.
  `scripts/test-under-contention.ts` does not show the fault: on its single core the
  blocks stay in order (40 of 40 passed before the fix).
- **Not tested:** macOS.
