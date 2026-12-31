# Settings test clicked Docker buttons while they were disabled

- **ID:** 10842
- **Status:** resolved
- **Date observed:** 2026-11-13
- **Test:** `a remote workspace opens Docker in parent Settings and every action targets
  its selected host`
- **File:** `apps/web/src/components/settings/SettingsPage.test.tsx`
- **Failure:** failed after about 1,250 ms on `Unable to find an element with the text:
  Remote container`, or waited in vain for an action to be sent.
- **First recorded in:**
  [9999](../aggregate-validation-runs/9999-seeded-workflow-records-review-mixed-owners.md)

## Resolution (2026-12-31)

- **Root cause:** two. The first screen had one second to appear, the default of
  Testing Library. And the panel disables its buttons while an action runs: the
  test clicked the next button as soon as the previous command had been sent, and
  a click on a disabled button does nothing.
- **Fix:** each click waits until its button is enabled. The file uses
  `useAsyncUtilHangWatchdog()`, so its waits are hang limits.
- **Reproduced:** yes — with the container list answered 300 ms late, the old test
  never sent the next action and the new one passed. Unchanged, the file failed
  3 of 5 runs on one core shared with five busy loops.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>` passed 8 of 8.
