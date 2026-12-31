# Component tests with one second for work that is only queued

- **ID:** 10848
- **Status:** resolved
- **Date observed:** 2026-10-24
- **Test:** `GlobalSettings > copies the gateway token` and the other cases listed below
- **File:** `tests/unit/components/GlobalSettings.test.tsx`,
  `tests/unit/components/HierarchicalSidebar.test.tsx`,
  `apps/web/src/components/settings/SettingsPage.machine-routing.test.tsx`,
  `apps/web/src/components/terminal/TerminalContainer.view.test.tsx`,
  `apps/web/src/stores/coordinatorLaunchOverrideStore.test.ts`
- **Failure:** `Unable to find …` after 1 to 4 s; for the store, no read when one was
  expected.
- **First recorded in:**
  [1003](../aggregate-validation-runs/1003-legacy-migration-0058-validation.md),
  [1248](../aggregate-validation-runs/1248-project-landing-tab-review-validation.md),
  [9959](../aggregate-validation-runs/9959-qualification-tooling-review-runs-under-host-load.md)

## Resolution (2026-12-31)

| Owner | Cause | Fix |
| --- | --- | --- |
| `GlobalSettings`, token copy | The label changes when the clipboard promise settles. The test read it straight after the call. | It waits for the label. |
| `GlobalSettings` (account usage), `HierarchicalSidebar`, `SettingsPage.machine-routing`, `TerminalContainer.view` | Testing Library's default wait of one second. The component was only queued behind other work. | `useAsyncUtilHangWatchdog()`, the hang limit other suites use. |
| `coordinatorLaunchOverrideStore` | The first read loads its command contract from disk. The tests step a fake clock, which does not wait for a disk. | The contract is loaded once, in real time, before the tests. |

- **Reproduced:** yes for the token copy — with the clipboard answering 200 ms
  late the old test failed and the new one passed. The others failed in one or
  both runs of the unchanged file on one core shared with four busy loops.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>` passed, in the order above,
  8 of 8,
  8 of 8,
  8 of 8,
  8 of 8 and
  8 of 8.
