# Auto-merge switch: the result is read before the command is sent

- **ID:** 10681
- **Status:** resolved
- **Date observed:** 2026-12-30 (recorded; GitHub run 52505436995, job
  162437948802)
- **File:** `apps/web/src/components/layout/useAutoMergeToggle.test.tsx`
- **Test:** `turning auto-merge on persists it and mirrors the backend's answer`
  (line 67) and `a failed save leaves the switch where it was` (line 97)
- **Failure:** after the click the test found no `set_environment_auto_merge`
  command, or the switch still disabled.

## Resolution (2026-12-30)

- **Root cause:** the first call to the `pull-requests` backend domain loads its
  contract with a lazy import. The test's `act` returned before that import
  finished, so the command had not been sent yet. The product is not at fault: the
  switch is disabled until the answer arrives.
- **Fix:** the test imports the contract statically and waits after each click
  until the switch is enabled again before it reads the result (`clickAndSettle`).
- **Reproduced:** yes — the unchanged file failed in 4 of 5 fresh processes run
  alone. A 200 ms delay in the loader failed both tests in 5 of 5 runs; with the
  fix both passed in 5 of 5 under the same delay.
- **Stress:** `bun scripts/test-under-contention.ts --core N --burners 3 -- bun
  test src/components/layout/useAutoMergeToggle.test.tsx` in `apps/web`, in 12
  fresh processes on one pinned core, beside eight other files stressed the same
  way: 12 of 12 passed.
