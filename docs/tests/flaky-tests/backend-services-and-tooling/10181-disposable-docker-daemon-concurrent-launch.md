# Concurrent disposable Docker daemon start and restart reported the new daemon stopped

- **ID:** 10181
- **Status:** open
- **Date observed:** 2026-12-08
- **Base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`.
- **Observed tree:** branch head `e98da0dbb` merged with `10972e28d`
  in the index and working tree while resolving the scoped Kanban store test.
  The test and launcher files match both parents.
- **Test:** `review regressions > concurrent start and restart cannot reap an in-flight launch`
  (`tests/unit/disposable-docker-daemon.test.ts:458`).
- **Failure:** At line 489, `expect(isRunning(third)).toBe(true)` received
  `false` after `restartInstance("first")` and `startInstance("third")`
  both returned. The failed case took 556.70 ms.
- **Original command:** `mise run test` on Linux with Bun 1.4.5.
  The root node-only group used one Bun worker and reported 2,809 passed,
  one failed and one skipped across 224 files.
- **Isolated rerun:** `mise run test:files -- tests/unit/disposable-docker-daemon.test.ts`
  used `--parallel=1` and passed all 29 tests in 3.25 s.

## Investigation

The first post-launch liveness check for `third` failed while the restarted
instance's check passed. The result does not establish whether the stub daemon
exited or its process identity was unavailable during the check.
