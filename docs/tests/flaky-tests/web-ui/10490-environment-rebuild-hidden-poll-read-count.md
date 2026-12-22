# Rebuild section's hidden-window poll test counts one read, not two

- **ID:** 10490
- **Status:** open
- **Date observed:** 2026-12-22
- **Test:** `environment rebuild section lifecycle events > a rebuild's poll stops while the window is hidden and reads on return`
- **File:** `apps/web/src/components/environments/EnvironmentRebuildSection.events.test.tsx:289`
- **Branch and base:** `package-audit-dc2b48eac4c4-r1` at `cf9d1491c`, base
  `eecab82e1`. The branch updates packages (React types, Radix, Vite and
  others) and does not change this component or its test.
- **Original command:** `mise run test` in a separate worktree on an 18-core
  arm64 Linux host with a load average of 30 to 45 from other work.
- **Failure:** `expect(before).toBeGreaterThan(1)` received `1` (5.48 ms).
- **Suite counts:** web 18,337 tests across 1,322 files: 18,321 passed, 6
  failed. The other five were real regressions of that branch, fixed in
  `897343011`; they share no code with this test.
- **Isolated rerun:** the runner's one-file rerun passed (`PASSED ALONE …
  (881ms)`), and so did a direct `bun test` of the file (8 passed).
- **Hypothesis (from reading the test, not reproduced):** the test waits for
  the first snapshot's text and then advances the fake clock once by
  `REBUILD_BACKSTOP_POLL_MS`. If the poll's timer is not armed yet when the
  clock moves, no second read happens.
- **Next step:** delay the event subscription in a copy of the owner to
  reproduce it, then wait for the poll to be armed before advancing.

## Recurrence, 2026-12-22 (`pr-repo-mismatch`)

- Branch `pr-repo-mismatch-642a4f8bb5a2-r1` at `6781ef844`,
  base `fd9782517` (recurrence check: open). The branch changes pull request
  links and agent instructions, not this component or its test. `mise run test`
  (review preparation) failed the same assertion, `expected > 1, received 1`
  (13.83 ms), as the only failure. The runner's one-file rerun passed
  (`PASSED ALONE`, 476 ms), and the file's rerun on the merge base passed.

## Recurrence, 2026-12-22 (`stacked-work-warnings`)

- **Branch and base:** `stacked-work-warnings-4285cbab6bce-r1`, uncommitted
  work on base `fd9782517`. It changes Coordinator notices and workflow
  cleanup, not this component or its test. `flaky:recurrence` verdict: open.
- **Command:** `mise run test` on beelink (16-core x64 Linux), load average
  about 39 from other work just before it started.
- **Failure:** the same assertion, `expect(before).toBeGreaterThan(1)` received
  `1` (39.40 ms).
- **Suite counts:** web 18,532 tests across 1,330 files: 18,521 passed, 10
  skipped, 1 failed.
- **Isolated rerun:** the runner's one-file rerun passed (8 passed, 402 ms).
