# Find in the mail fixture: the reveal scroll was undone

- **ID:** 10836
- **Status:** resolved
- **Date observed:** 2026-12-06
- **Test:** `find reveals a match below the mail preview and restores the saved
  expansion choice`
- **File:** `e2e/MailTiles.spec.ts`
- **Failure:** the match was not in view for 30 s, on desktop only since 2026-12-21.
- **First recorded in:**
  [10326](../aggregate-validation-runs/10326-ticket-persistence-review-browser-load-failures.md)

## Resolution (2026-12-31)

- **Root cause:** the fixture, not the app. Every transcript in the app gives its
  list a scroll controller, which keeps a revealed match in place while rows are
  still being measured. The mail fixture had a plain list. Find then falls back
  to one scroll, and the list could undo it when it settled late.
- **Fix:** the test opens `/mail-tiles?variant=transcript`, which renders the same
  mail with the app's own controller (`useVirtuosoScrollState`). The other tests
  keep the plain list.
- **Reproduced:** by load only — 3 of 4 desktop runs failed with ten workers on
  seven cores. The cause was read from the traces.
- **Stress:** the complete owner passed 112 of 112 (eight repeats, both projects,
  five workers on eight busy cores).
