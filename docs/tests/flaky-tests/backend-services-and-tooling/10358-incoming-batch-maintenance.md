# A maintenance tick can fall inside the startup sweep

- **ID:** 10358
- **Status:** resolved
- **Test:** `receive-only lifecycle expires abandoned incoming batches on startup and maintenance`
- **File:** `apps/backend/src/core/nodes/node-coordination.test.ts`

## Observation (2026-12-16)

Run 49760334234, job 153293382286, PR #2848, base `44e7ae5c1`. `ORKESTRATOR_TEST_GROUPS=backend mise run test:full`, three workers, 21,346 passed, 164 skipped and one failed. Line 101 expected true, received false after 837.96 ms. The CI runner retried this file alone with one worker and passed in 4.1 s. The focused owner run on this branch passed 43 tests.

## Resolution (2026-12-16)

- **Root cause:** The test inferred completion from the first directory removal. The timer ignores ticks during an active sweep, so the next abandoned directory could survive.
- **Fix:** `3f888ab71` observes both real sweep promises and checks ENOENT after completion.
- **Reproduced:** no — this session verified the original CI log and the repaired test, without forcing the overlap locally.
- **Stress:** 25/25 passed on branch base `7da8e2f13` with `mise run test:logged -- --name mail-sweeps --show-output -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/nodes/node-coordination.test.ts --parallel=1 --rerun-each=25 --test-name-pattern='receive-only lifecycle expires' --only-failures`.
