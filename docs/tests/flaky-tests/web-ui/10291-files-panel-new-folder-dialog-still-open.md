# Files panel New folder dialog still open after create under load

- **ID:** 10291
- **Status:** open
- **Test:** `files panel views > creates a folder from a folder, file, or empty workspace location`
- **File:** `apps/web/src/components/files-panel/FilesPanelViews.test.tsx:673`

## Observation (2026-12-12)

- **Base:** `1df104514708ff872c0f7f3fa0d95d9c8e2b45ba`
- **Branch:** `limit-review-environment-c08426243df5-r1` at
  `bbf7cf4d9c83fa2020091a5987f397edb64cd831`, a backend storage change
  (Multi Review owner-scoped reads). It does not touch the files panel; the
  test reaches the changed log vocabulary only through three imports.
- **Command:** Multi Review preparation's
  `mise run test:logged -- --name review-default-tests -- mise run test`,
  workspace group (contention-tolerant, 6 worker slots) run alongside the
  root and bridge groups. The web package reported 17498 tests: 17487 pass,
  1 fail (786.9 s).
- **Failure:** after `onCreateFolder` had been called with `("src", "hooks")`,
  `expect(screen.queryByRole("dialog", { name: "New folder" }) === null).toBe(true)`
  received `false` (243.9 ms): the dialog had not closed yet.
- **Isolated rerun:** the aggregate runner's own rerun passed alone (5.5 s),
  and `mise run test:files -- ./apps/web/src/components/files-panel/FilesPanelViews.test.tsx`
  passed 54 of 54 at the same commit. The validation report records that the
  file also passed on the merge base.
- **Hypothesis:** the dialog closes only after the awaited `onCreateFolder`
  promise settles and the view re-renders, while the test asserts its absence
  synchronously right after the `waitFor` for the call. Under parallel load
  that re-render may not have flushed. Waiting for the dialog to disappear
  would remove the ordering assumption. Not reproduced.
