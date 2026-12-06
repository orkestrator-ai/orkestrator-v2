# Preview websocket: failed under two overlapped aggregate runs

- **ID:** 10123
- **Status:** open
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
