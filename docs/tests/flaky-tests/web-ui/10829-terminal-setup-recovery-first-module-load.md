# Terminal view: failed-setup overlay not shown within one second

- **ID:** 10829
- **Status:** resolved
- **Date observed:** 2026-12-31 (reported that day from the test run before pull
  request #3126 was merged)
- **File:** `apps/web/src/components/terminal/TerminalContainer.view.test.tsx`
- **Tests:** `TerminalContainer > hydrates a failed local setup and renders retry
  and skip recovery actions` and `TerminalContainer > keeps setup recovery visible
  for a live container reported as errored`
- **Original command and worker configuration:** not recorded. The run was on a
  Linux arm64 machine under heavy load.
- **Base commit:** not recorded. The commit before #3126 on `main` is
  `8997172a5`.
- **Failure:** the report names only the file, and the environment that ran it is
  gone. The two cases above are the only ones that failed in the reproduction
  below. That they are what failed in that run is inferred, not seen. Both fail
  with `Unable to find an element with the text: Environment setup failed.`, and
  the overlay's layer is on the page but empty.
- **Isolated rerun:** the file passed alone, as reported.

## Resolution (2026-12-31)

- **Root cause:** a fault in the tests. The content of the failed-setup overlay
  (`SetupPendingOverlay`) is a lazy module, and nothing in the file loaded it
  before the first of these cases rendered it.
  - The first case gave the overlay Testing Library's one second to appear, which
    included loading that module and everything it imports. This takes about 0.2 s
    on an idle core. On a starved one it took 4.2 to 4.5 s, and the text was on the
    page 0.1 to 0.3 s later.
  - The second case did not wait at all. It relied on the first case having loaded
    the module, so it failed when that load was late, and always when run alone:
    5 of 5 on an idle core.
- **Not caused by #3126:** with that pull request's three changed source files put
  back to `8997172a5`, both cases failed in 4 of 4 runs with the same message. The
  test file is the same on both commits. The first case has waited this way since
  the overlay became lazy in #1747.
- **The app is not at fault:** the overlay always appeared once its module had
  loaded. Until then its layer is empty.
- **Fix:** the test file loads the module before its first case, and the second
  case waits for the text as the first does. No wait is longer and no check was
  removed.
- **The cases still catch their faults:** each was run with a fault put into the
  app. The first fails when the overlay is hidden for a local environment and when
  the setup output is missing. The second fails when the overlay is hidden for a
  running container and when its layer loses `z-20`. Both fail when the retry button
  is missing and when the module never loads.
- **Reproduced:** yes. In a Linux arm64 container with Bun 1.5.0, the file ran in
  fresh processes pinned to one core beside busy loops on the same core.

  | Busy loops | Old test: runs failed | Fixed test: runs failed |
  | --- | --- | --- |
  | 6 | 8 of 8 | 0 of 20 |
  | 12 | 5 of 6 | 0 of 8 |
  | 25 | 3 of 3 | 0 of 5 |

  The first case failed in all 16 failing runs and the second in 11 of them. No
  other case failed.
- **Stress:** the last column above. To repeat it on Linux, from the repository
  root:

  ```bash
  mise run test:logged -- --name setup-recovery -- bash -c 'cd apps/web && for i in $(seq 10); do bun ../../scripts/test-under-contention.ts --burners 6 -- bun test src/components/terminal/TerminalContainer.view.test.tsx || exit 1; done'
  ```
