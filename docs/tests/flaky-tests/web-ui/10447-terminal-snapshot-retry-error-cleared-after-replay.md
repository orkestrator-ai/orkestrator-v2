# useTerminal snapshot retry still shows the old error just after its replay

- **ID:** 10447
- **Status:** resolved
- **Date observed:** 2026-12-21
- **Test:** `useTerminal reconnect behavior > preserves the current view on snapshot failure and retries after reconnect`
- **File:** `apps/web/src/hooks/useTerminal.test.tsx:1690`
- **Branch and base:** `cross-node-video-8fa100f697d9-r1` at `566fc882e`, base
  `77d76352d90917e813dd5aed5aa68243131905df`. The branch streams workspace
  videos across nodes; it changes no terminal code. The failure triage found
  the test reaches a changed file only through five imports (the nodes
  contract), and the file passed on the merge base.
- **Original command:** review preparation's
  `mise run test:logged -- --name review-default-tests -- mise run test` on
  Linux (7.2.15), with other worktrees' runs on the same host.
- **Failure:** `expect(result.current.error).toBeNull()` received
  `"Failed to synchronize terminal output: snapshot unavailable"` (30.01 ms).
- **Suite counts:** workspace group 50,297 tests across 3,494 files: 50,107
  passed, 1 failed, 189 skipped. Root, node-only, contention-sensitive and
  bridge groups passed.
- **Evidence:** `validation-08.stderr.txt` under
  `.orkestrator/review-artifacts/review-validation-47423820-2ff5-4f94-9c3d-b142d2d335f3/`.
- **Isolated rerun:** the aggregate runner's one-file rerun of the complete
  unchanged owner passed (`PASSED ALONE … useTerminal.test.tsx (2.5s)`).
- **Hypothesis (from reading the code, not reproduced):** `useTerminal.ts`
  replays the retried snapshot (`applyReplay`, which calls the test's
  `onReplay`) and only then awaits `acknowledgeTerminalSnapshot` before it
  calls `setError(null)`. The test's `waitFor` completes on the replay alone
  and reads `result.current.error` once, outside the `waitFor`. On a loaded
  host the read can land between the replay and the acknowledgement's
  resolution. No assertion, deadline or skip was changed.
- **Next step:** reproduce by delaying `acknowledgeTerminalSnapshot` in a copy
  of the owner. If that is the cause, wait for the cleared error rather than
  reading it once.

## Resolution (2026-12-22)

- **Root cause:** the hypothesis above. The error clears after
  `acknowledgeTerminalSnapshot` resolves, which follows the replay the test
  waited for. The hook behaves as designed.
- **Fix:** the test waits for the cleared error instead of reading it once.
- **Reproduced:** yes — with the acknowledgement delayed 40 ms the test failed
  with the recorded message before the fix and passed after it.
- **Stress:** `bun --cwd=apps/web test src/hooks/useTerminal.test.tsx --isolate --parallel=1 --only-failures --rerun-each=10`
  passed 1,150 of 1,150, beside seven other owners' stress runs.
