# Remote Rebuild: settings dialog still loading when the one-second wait ends

- **ID:** 11072
- **Status:** resolved
- **Date observed:** 2027-01-01, in the checks before pull request #3165 was
  merged
- **File:** `apps/web/src/components/federation/NodeWorkspaceHost.test.tsx`
- **Test:** `remote Updates Rebuild reaches the node's visible Container section
  without starting a stopped environment`
- **Original command and worker configuration:** not recorded.
- **Commit:** `02ae7bdf0`, base `63b5e2b42`.
- **Failure:** `TestingLibraryElementError: Unable to find role="button" and name
  "Rebuild (keeps files)…"`, after 1,226 ms for the whole test. The page showed
  only the `lazy-dialog-loading` overlay with "Loading environment settings…". The
  other 39 tests of the file passed.
- **Isolated rerun:** the test passed alone, as reported.

## Resolution (2027-01-01)

- **Root cause:** a fault in the test. `AppDialogHost` loads
  `EnvironmentSettingsDialog` with a dynamic `import()` on first use, and this is
  the only test in the file that renders it. So the wait for the Rebuild button
  (Testing Library's default of one second) also covered loading the dialog and
  everything it imports.
- **What is not proven:** that other work on the processor slowed the load in the
  recorded run. Load does cause the same failure, as shown below.
- **The app is not at fault:** the dialog appears once its module has loaded, and
  until then the overlay says that it is loading.
- **Fix:** the test file loads the module before its first test, as case
  [10829](10829-terminal-setup-recovery-first-module-load.md) does. No wait is
  longer and no check was removed.
- **Other waits in the file:** none includes the first load of a dialog. With every
  project module that loads after the first test starts held for 1.5 s, only this
  test failed before the fix and none after it. The only other late modules were
  `environment-work-observer.ts` and the coordinator contract.
- **The test still catches its faults:** it fails with the message above when the
  Rebuild button is missing, and when the dialog does not open at the Container
  section.
- **Reproduced:** yes, in two ways, on Linux with Bun 1.5.0.
  - With only the import of `EnvironmentSettingsDialog.tsx` held for 1.5 s (a
    temporary Bun preload with an `onLoad` hook), the old file failed with the
    recorded message and overlay, and its other 39 tests passed. The fixed file
    passed 6 of 6.
  - In fresh processes pinned to one core beside busy loops on that core:

    | Busy loops | Old file: runs failed | Fixed file: runs failed |
    | --- | --- | --- |
    | 6 | 0 of 6 | not run |
    | 12 | 0 of 4 | 0 of 6 |
    | 25 | 5 of 5 | 0 of 18 |

- **Margin left:** the wait now covers only the render. In 10 of the fixed runs it
  was timed: 43 to 334 ms beside 12 busy loops and 164 to 749 ms beside 25. A much
  slower host could still pass one second. If this test fails again without the
  loading overlay on the page, that is the cause to check, and
  `useAsyncUtilHangWatchdog()` is the remedy.
- **Stress:** the last column above. To repeat it on Linux, from the repository
  root:

  ```bash
  mise run test:logged -- --name remote-rebuild -- bash -c 'cd apps/web && for i in $(seq 4); do bun ../../scripts/test-under-contention.ts --burners 25 -- bun test src/components/federation/NodeWorkspaceHost.test.tsx || exit 1; done'
  ```
