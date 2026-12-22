# Output-limit framing test reaches its 5 s wall limit first

- **ID:** 10514
- **Status:** open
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
