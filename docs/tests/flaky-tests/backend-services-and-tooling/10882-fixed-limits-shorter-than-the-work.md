# Fixed limits shorter than the work on a busy machine

- **ID:** 10882
- **Status:** resolved
- **Date observed:** 2026-10-19
- **Test:** see the table
- **File:** `apps/backend/src/core/shell.test.ts`,
  `apps/backend/src/core/transcript-artifacts/preview-interactive.test.ts`,
  `apps/backend/tests/agent-mail-store-size-bench.test.ts`,
  `apps/backend/src/core/commands/state-sync.test.ts`,
  `apps/desktop/tests/backend-process.test.ts`,
  `tests/unit/playwright-spec-loading.test.ts`
- **Failure:** each test ran into its own limit while it was still making progress.
- **First recorded in:**
  [0500](../aggregate-validation-runs/0500-agent-mail-main-merge-validation.md),
  [9999](../aggregate-validation-runs/9999-seeded-workflow-records-review-mixed-owners.md)

## Resolution (2026-12-31)

Each limit was measured against the work before it was changed. None of them is
what its test checks.

| Test | Old limit | What was seen | Now |
| --- | --- | --- | --- |
| `bounds stdout/stderr capture and stops a process…` | 2 s | 2.2 to 5.0 s, most of it starting the process | 20 s; the process never ends by itself, so a missing stop still fails |
| `infinite loops before and after ready are killed…` | 9 s in total, 2 s to get ready | 9.0 to 11.4 s; then the healthy page after the loops missed 2 s | 25 s in total; the loops keep their 2 s, the healthy page gets 30 s |
| Mail store size benchmark | 30 s (60 s for the option checks) | the benchmark needs 10 to 15 s of processor time; an invalid option loaded the whole backend before it was refused | 180 s; options are checked before anything is loaded (0.3 s) |
| `accepts twenty attachments…` | 10 s | 10,004 ms | the suite's 60 s |
| Backend starts in `backend-process.test.ts` (among them `rotates the shared HTTP credential…`) | the app's 30 s to become ready | 30.4 s in the first run; under a heavier load one start took over 55 s | 120 s to become ready. The app's own limit is unchanged and tested in `startup-deadline.test.ts`; `rotates the shared HTTP credential…` also failed for another reason, [10903](10903-desktop-token-rotation-inherits-worker-flag.md) |
| `… loads every spec under Node` | 60 s | stopped at 61 s | 150 s |

- **Reproduced:** by load only: the unchanged files on one core shared with four or
  five busy loops. These are raised limits, which is weaker evidence than a race
  that was removed.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>` passed, in the order above,
  8 of 8,
  8 of 8,
  8 of 8,
  8 of 8,
  7 of 7 and
  13 of 13. The last two ran beside three
  and five loops.
