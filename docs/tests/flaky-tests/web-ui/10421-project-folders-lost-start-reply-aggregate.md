# ProjectFolders lost start reply misses "Folder moved." under aggregate load

- **ID:** 10421
- **Status:** resolved
- **Date observed:** 2026-12-20
- **Test:** `a start whose reply was lost shows only the outcome of the job it started`
- **File:** `apps/web/src/components/settings/ProjectFolders.test.tsx:301`
- **Branch and base:** `kanban-ticket-priority-11cafe282edd-r1` at
  `8f3316fe7`, base `2164996f4bc1b995cf8645118deab11deaa4d9cd`. The branch
  adds Kanban ticket priority; it changes no settings or project-folder code.
- **Original command:** review preparation's
  `mise run test:logged -- --name review-default-tests -- mise run test` on
  macOS (Darwin 27.2.0), with other worktrees' runs holding the host's test
  capacity.
- **Failure:** the text `Folder moved.` was not found at line 301.
- **Suite counts:** workspace group 49,932 tests, 49,692 passed, 7 failed
  (five were this branch's own legacy round-trip regressions, since fixed),
  233 skipped; root, node-only, bridge and contention-sensitive groups passed.
- **Evidence:** `validation-05.stderr.txt` under
  `.orkestrator/review-artifacts/review-validation-f64bd9a9-1e45-422f-ac16-d8bcf673ca21/`.
- **Isolated rerun:** the aggregate runner's one-file rerun of the complete
  unchanged owner passed (`PASSED ALONE … ProjectFolders.test.tsx (1.4s)`).
  The exact command rerun at `cc8179dae` passed this file (the workspace
  group's only failure there was case 10411).
- **Hypothesis:** none established. Seen once under aggregate load and not
  reproduced; no assertion, timeout or skip changed.

## Resolution (2026-12-22)

- **Root cause:** the same failure as
  [10408](10408-project-folders-move-preview-path.md): same test, same line,
  same base. `findByText` matched the open "Move to" preview before the
  refresh read had cleared it.
- **Fix:** `c8d43bce8` (#2932), made for 10408. The observing base
  `2164996f4` predates it. Nothing else changed here.
- **Reproduced:** no — not repeated for this case; 10408 records its own
  reproduction.
- **Stress:** `bun --cwd=apps/web test src/components/settings/ProjectFolders.test.tsx --isolate --parallel=1 --only-failures --rerun-each=20`
  passed 180 of 180, beside seven other owners' stress runs.
