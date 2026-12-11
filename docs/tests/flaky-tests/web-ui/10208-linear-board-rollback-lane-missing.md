# Linear board drop rejection: lane missing before rollback assertion

- **ID:** 10208
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`
- **Observed head:** `c23a6825f` on `flaky-sweep-backend-1ba4c1b7af1f-r1`.
- **Test:** `LinearTicketsView board moves > a reorder Linear refuses puts the card back and says why`
- **File:** `apps/web/src/components/linear/LinearTicketsView.board-moves.test.tsx`
- **Failure:** The error-toast wait passed, then the final order assertion could not find an accessible region named `Todo lane` (4,225.76 ms).
- **Original command:** `mise run test:logged -- --name review-default-tests -- mise run test` on Linux x86_64. The workspace group ran with six reserved worker slots.
- **Suite counts:** web reported 16,685 pass, 2 fail and 10 skip. The workspace group reported 47,445 pass, 2 fail and 200 skip. The remaining four groups passed.
- **Isolated rerun:** `mise run test:files -- ./apps/web/src/components/linear/LinearTicketsView.board-moves.test.tsx` ran the owning file with one worker. All 10 tests passed in 8.20 s.
- **Evidence:** `/tmp/orkestrator-test-run.NOLhcO/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` (no longer on disk; it was not available to the 2026-12-11 investigation, so which of the two causes below produced the original failure is not known).

## Hypothesis

The rejection toast is visible before the test reads the lane. The board may still be settling after the drag and error. The log establishes the missing region but does not establish which view transition caused it.

## Resolution (2026-12-11)

The product was not at fault. The shared drag helper,
`apps/web/src/components/linear/linear-board-drag-test-support.ts`, drove the
card in two ways a browser never does. Each one let a slow test end with the
board replaced or hidden. The rejection toast is raised during the drop, so
the toast wait passed in both cases, and the next `getByRole("region", { name:
"Todo lane" })` failed.

- **Cause 1, the release click arrived late.** A browser follows `pointerup`
  with a `click` on the card in the same task. Two guards swallow that click
  after a drag: dnd-kit's capture listener, removed 50 ms after the drag ends
  (`AbstractPointerSensor.detach`), and the card's `wasDraggingRef`, cleared
  100 ms after the card renders as no longer dragging (`LinearIssueBoard.tsx`).
  The helper fired the click in a second `act` after the release. React's
  async `act` yields to a macrotask (`setImmediate`) before it resolves, so a
  descheduled worker could let both guards expire first. The click then
  reached `handleCardClick`, which opened the issue. The issue detail replaces
  the whole board, so no lane region remains.
- **Cause 2, the press was not a mouse press.** happy-dom's default
  `pointerType` is empty. The card's Radix `ContextMenuTrigger` treats any
  type other than `"mouse"` as touch or pen and starts a 700 ms long-press
  timer on `pointerdown`. Only `pointermove`, `pointerup` or `pointercancel`
  on the card clears that timer, and the helper sent its moves and release to
  `document`. A test that ran longer than 700 ms after the press opened the
  card's context menu ("Actions for ENG-…"). The modal menu hides the rest of
  the page from accessible queries, so the board was still in the DOM but the
  lane could not be found.
- **Fix:** the helper sends the release and its click in the same `act`, as a
  browser does, and marks every pointer event of the drag as
  `pointerType: "mouse"`. The test file and its assertions are unchanged; no
  test was skipped, retried or given a longer timeout. The click is still
  sent and must still be swallowed, so the tests still cover the
  click-after-drag guard.
- **Scope:** four test files use the helper: `LinearIssueBoard.test.tsx`,
  `LinearTicketsView.board-moves.test.tsx`,
  `LinearTicketsView.refresh.test.tsx` and `LinearTicketsView.test.tsx`. Under
  load, other drag tests in the board-moves suite failed the same way, with
  the first test failing most often.

### Reproduction (2026-12-11, base `69d101351`, Linux x86_64, 16 cores)

Unchanged helper:

- **Injected delay, cause 1.** A 150 ms `setTimeout` between the release `act`
  and the click `act` made 4 of 10 tests fail with `Unable to find an
  accessible element with the role "region" and name "Todo lane"`, the case
  test among them. A 60 ms delay did not, because the card's 100 ms guard
  still held.
- **Injected delay, cause 2.** An 800 ms wait after the drag made the same 4
  tests fail with the same message, with the context menu open in the DOM
  dump.
- **Parallel load.** 64 concurrent loops of `bun test
  src/components/linear/LinearTicketsView.board-moves.test.tsx` from
  `apps/web`, 4 rounds each (256 runs): 142 runs failed, 158 test failures,
  all of them the `Todo lane` lookup, 12 of them the case test. 78 failing
  runs showed the context menu open and 71 showed the issue detail (some
  showed both). With 32 loops × 6 rounds (192 runs) at a lower host load,
  nothing failed.
- **Contention runner.** `mise run test:logged -- --name repro-orig -- bun
  scripts/test-under-contention.ts --burners 6 -- bun test --cwd apps/web
  src/components/linear/LinearTicketsView.board-moves.test.tsx --isolate
  --rerun-each=10` exited 1 after 536.8 s: 88 pass and 12 fail. The error
  output held 3 `Todo lane` lookups, 3 `In Review lane` waits in `showBoard`,
  5 timeouts at the 60 s test budget and 5 other assertion errors. The log
  showed the issue detail open 9 times.

With the fix:

- Each injected delay (150 ms after the release step and 800 ms after the
  drag): all 10 tests passed.
- **Parallel load.** Two batches of 64 concurrent loops × 4 rounds (512 runs,
  host load average 200–250): every run passed 10 of 10. The first fix alone
  (the click in the same step) still failed 116 of 256 runs, all with the
  context menu open. That is how cause 2 was found.
- **Contention runner.** The same command as above:
  passed (exit 0, 68.2 s; 10 tests × 10 reruns), against 536.8 s and 12
  failures for the unchanged helper.
- Review preparation ran `mise run test:files` on the four helper consumers
  listed above. All 106 tests passed.
