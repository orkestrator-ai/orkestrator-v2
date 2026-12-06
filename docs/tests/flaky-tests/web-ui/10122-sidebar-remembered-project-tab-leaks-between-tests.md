# Sidebar: a project's remembered board tab leaked into a later test

- **ID:** 10122
- **Status:** resolved
- **Date observed:** 2026-12-06
- **Base:** `587da8f8c` (branch `efficiency-follow-ups-85ab3b0a79b0-r1`,
  efficiency plan item 2011, whose ticket reported it).
- **Test:** `HierarchicalSidebar > hidden homes keep project attention and
  activity routes without inflating environment rows or search`
  (`tests/unit/components/HierarchicalSidebar.test.tsx`).
- **Failure:** `Expected "coordinator" Received "notes"` at line 2859, after
  about 13 ms, under `--randomize` only.
- **Original command:** `bun test tests/unit/components/HierarchicalSidebar.test.tsx
  --randomize --seed N` with `NODE_ENV=test`, for seeds 1 to 30 (one process,
  102 tests).
- **Result before the fix:** 6 of 30 seeds failed (1, 2, 5, 11, 20 and 21),
  each with 101 pass and 1 fail. The file passes in its declared order.

## Resolution (2026-12-06)

- **Root cause:** test-state pollution, not a product race. The earlier test
  `project row returns to the project's last tab; Open board opens its
  coordinator` leaves `uiStore`'s `projectBoardTabs` remembering `notes` for
  `project-1`. The file's `beforeEach` reset `projectBoardTab` but not
  `projectBoardTabs`, so when the randomized order ran that test first, the
  hidden-homes test's project click opened on the remembered `notes` tab. That
  is the product's intended behaviour (a project row returns to its last tab),
  so the product was not changed: on a slow machine the same click still
  honours the remembered tab, which is what the user asked for last.
- **Fix:** the `beforeEach` also resets `projectBoardTabs: []`, so every test
  starts with no remembered tabs.
- **Reproduced:** yes, by the seed run above.
- **Verification:** the same 30 seeds after the fix: 30 of 30 pass, each 102
  pass and 0 fail.
