# Output-limit framing test reaches its 5 s wall limit first

- **ID:** 10514
- **Status:** resolved
- **Date observed:** 2026-12-22
- **Test:** `stdout framing: output-limit`
- **File:** `apps/backend/src/core/transcript-artifacts/preview-supervisor.test.ts:29`
- **Branch and base:** `package-audit-dc2b48eac4c4-r1` merged with `main` at
  `2fe3b20ec`, and `2fe3b20ec` itself.
- **Original command:** `bun test ./src/core/transcript-artifacts --parallel=4`
  in `apps/backend`, on an 18-core arm64 Linux host with a load average near 60
  from other work.
- **Failure:** expected `{ type: "crashed", reason: "output-limit" }`, received
  `{ type: "timeout", phase: "wall" }` (6.3 to 6.9 s). `main` failed the same
  way when both trees ran four owner files at the same time.
- **Isolated rerun:** the file alone passed on both trees (26 passed each).
- **Hypothesis (from reading the test, not reproduced):** the fake worker has
  5 s (`workerWallMs`) to start and write past the output limit. On a loaded
  host the wall limit is reached first.
- **Next step:** reproduce with `scripts/test-under-contention.ts`, then give
  this case a wall limit that is only a hang watchdog.

## Recurrence (2026-12-30)

- **Base commit:** `8bc654a5b`, on branch `test-wait-optimization-80530541e1d5-r1`.
- **Command:** `mise run test:slow` in a pipeline's Test step, on a 16-core
  Linux host with other work.
- **Failure:** the same, after 6,651 ms. The file then also failed alone: the
  case failed 2 of 3 times (7,262 and 6,217 ms) at a load average near 46. So
  the hypothesis above was incomplete.

## Resolution (2026-12-30)

- **Root cause:** `superviseWorker` kept the unfinished output line in one
  string, and joined and searched all of it again for every chunk. The fixture
  writes one line past the 48 MiB limit, so the work grew with the square of
  the line's length and took most of the 5 s wall limit. Host load did the rest.
- **Fix:** `preview-supervisor.ts` searches each chunk once and joins a line's
  pieces only when the line ends. No limit or timeout was changed.
- **Reproduced:** yes. The case failed 2 of 3 times alone before the fix. After
  it, at the same load, it passed 5 of 5.
- **Stress:** in `apps/backend`,
  `bun test ./src/core/transcript-artifacts/preview-supervisor.test.ts --preload ../../tests/setup-node.ts -t "stdout framing" --rerun-each=5`
  passed 15 of 15 in 9.4 s.

A second branch found and fixed the same fault the same day. Its measurements: the
whole-line search cost 1.8 to 2.1 s of the backend's event loop for a line at the
limit, about 0.1 s after the fix; with `--core 13 --burners 4` the case failed 4 of
4 before and passed 24 of 24 after. It added a case that bounds the CPU time.
