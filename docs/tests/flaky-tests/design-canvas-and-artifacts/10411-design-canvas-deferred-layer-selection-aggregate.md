# DesignCanvasTab deferred layer selection fails under aggregate load

- **ID:** 10411
- **Status:** open
- **Date observed:** 2026-12-20 (twice)
- **Tests:** two `inspecting=true` cases of the same describe block:
  - `DesignCanvasTab > deferred layer selection > a newer hit test wins before or during layer inspection (inspecting=true)`
  - `DesignCanvasTab > deferred layer selection > Escape dismisses a narrow pending layer before or during inspection (inspecting=true)`
- **File:** `apps/web/src/components/design/DesignCanvasTab.test.tsx` (describe
  block at line 700)
- **Branch and base:** `kanban-ticket-priority-11cafe282edd-r1`, base
  `2164996f4bc1b995cf8645118deab11deaa4d9cd`. The branch adds Kanban ticket
  priority; it changes no design canvas code or test.
- **Original command:** review preparation's
  `mise run test:logged -- --name review-default-tests -- mise run test` at
  `8f3316fe7` on macOS (Darwin 27.2.0), with other worktrees' runs holding the
  host's test capacity.

## Observations

1. **Review preparation, `8f3316fe7`.** `a newer hit test wins … (inspecting=true)`
   failed in a `waitFor` (1220.86 ms). Workspace group: 49,932 tests, 49,692
   passed, 7 failed (five were this branch's own legacy round-trip
   regressions, since fixed), 233 skipped. The runner's one-file rerun
   passed (`PASSED ALONE … DesignCanvasTab.test.tsx (7.5s)`). Evidence:
   `validation-05.stderr.txt` under
   `.orkestrator/review-artifacts/review-validation-f64bd9a9-1e45-422f-ac16-d8bcf673ca21/`;
   the captured stderr was truncated before this failure's assertion text.
2. **Address-findings rerun, `cc8179dae`.** The exact command, renamed
   `review-default-tests-rerun`. `Escape dismisses a narrow pending layer …
   (inspecting=true)` failed with `expect(received).toBeNull()`, received
   `"c13"` (1082.51 ms): a pending layer selection was still set when the
   test expected it dismissed. Workspace group: 49,939 tests, 49,705 passed,
   1 failed (this case), 233 skipped; every other group passed. The runner's
   one-file rerun passed (`PASSED ALONE … (5.5s)`).

- **Isolated rerun:** the aggregate runner's own one-file rerun of the
  complete unchanged owner, both times (above).
- **Hypothesis:** none established. Both failures are `inspecting=true`
  variants that race a deferred layer inspection against a newer hit test or
  Escape, and both took over a second under load against a few milliseconds
  alone, so a timing window in the test's deferred inspection is plausible.
  Not reproduced; no assertion, timeout or skip changed.
