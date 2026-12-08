# Linear board drop rejection: lane missing before rollback assertion

- **ID:** 10150
- **Status:** open
- **Date observed:** 2026-12-08
- **Base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`
- **Observed head:** `c23a6825f` on `flaky-sweep-backend-1ba4c1b7af1f-r1`.
- **Test:** `LinearTicketsView board moves > a reorder Linear refuses puts the card back and says why`
- **File:** `apps/web/src/components/linear/LinearTicketsView.board-moves.test.tsx`
- **Failure:** The error-toast wait passed, then the final order assertion could not find an accessible region named `Todo lane` (4,225.76 ms).
- **Original command:** `mise run test:logged -- --name review-default-tests -- mise run test` on Linux x86_64. The workspace group ran with six reserved worker slots.
- **Suite counts:** web reported 16,685 pass, 2 fail and 10 skip. The workspace group reported 47,445 pass, 2 fail and 200 skip. The remaining four groups passed.
- **Isolated rerun:** `mise run test:files -- ./apps/web/src/components/linear/LinearTicketsView.board-moves.test.tsx` ran the owning file with one worker. All 10 tests passed in 8.20 s.
- **Evidence:** `/tmp/orkestrator-test-run.NOLhcO/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.

## Hypothesis

The rejection toast is visible before the test reads the lane. The board may still be settling after the drag and error. The log establishes the missing region but does not establish which view transition caused it.
