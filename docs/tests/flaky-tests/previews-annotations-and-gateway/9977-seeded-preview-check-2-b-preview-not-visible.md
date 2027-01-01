# Seeded preview check 2 never sees environment B's preview (`e2e/agent-testing/service-preview-seeded-electron.spec.ts`)

- **ID:** 9977
- **Status:** open
- **Date observed:** 2026-11-15
- **Test:** `2. with both servers running each environment opens only its own, and a moved server is offered as a move`
- **File:** `e2e/agent-testing/service-preview-seeded-electron.spec.ts:606`
  (failing assertion at line 321)
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=7062-mac-electron mise run test:logged -- --name agent-electron -- mise run test:agent:electron`
  on a Mac's own display (to-do 7062 (retired), branch
  `electron-network-recovery-6f0e256abdac-r1`, base `0cc406750`).
- **Worker configuration:** macOS 27.2 arm64, Bun 1.4.4, Playwright 1.65.0,
  Electron 45.2.3, one worker, the whole Electron suite. Other worktrees'
  Electron runs were active on the host.
- **Failure:** after 61.5 s, `a visible preview showing
  /^seeded-origin-seeded-b-f39b872db873-(\d+)$/`, `Timeout 60000ms exceeded
  while waiting on the predicate`, last state `[]` (no visible preview view in
  the main window). The later serial checks were skipped. Suite counts: 66
  passed, 4 failed, 15 skipped of 85.
- **Isolated rerun:** `ORKESTRATOR_AGENT_TEST_RUN_ID=7062-rerun-service-preview-seeded-electron mise run test:logged -- --name rerun-service-preview-seeded-electron -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-seeded-electron.spec.ts`
  passed (6 passed, 55.3 s).
- **Evidence:** `output/agent-testing/7062-mac-electron/electron/` in that
  worktree (git-ignored): `results.json`, `error-context.md`,
  `electron-diagnostics.txt` and the trace.
- **Hypothesis:** none established. Same test as
  [4470](4470-seeded-preview-moved-port-link-not-printed.md) but a different
  step: there the moved server's address was never printed; here environment
  B's preview never became visible.
- **Related change:** to-do 7062 (retired) touched only the Electron config's
  spec list and added `startup-recovery-electron.spec.ts`; the seeded spec's
  startup passed and the failure is later.

## Recurrence — 2026-11-18 (label casing review)

Preparation at `ecece3ab3`, base `259e88d90c`, repeated the failure in
the one-worker macOS arm64 Electron suite. After the saved port changed,
`expectShown` waited 60 s for environment B's marker and last saw `[]`.
The test and call site match the previous observation. The suite recorded
69 passed, two failed, 11 skipped and four that did not run.

- Preparation command `mise run test:logged -- --name agent-electron -- mise run test:agent:electron`.
  Evidence `validation-08.stderr.txt` in review package
  `review-validation-8d78d30c-c186-4696-a5c1-9995daac3275`.
- On `c9dcee2d9`, the complete seeded spec passed six tests with one
  worker. Command `ORKESTRATOR_AGENT_TEST_RUN_ID=label-casing-seeded-owner-rerun mise run test:logged -- --name label-casing-seeded-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-seeded-electron.spec.ts --workers=1`.
  Evidence `output/agent-testing/label-casing-seeded-owner-rerun/electron/results.json`.
- `mise run flaky:recurrence -- 9977 --base 259e88d90c9cb3e6e24de95d8333dbc5a12cbef2`
  reported the case open. The label-casing diff in the seeded spec changes
  comments and a failure diagnostic in a later case.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** After the latest recurrence (2026-11-18, base `259e88d90c`) the owning spec changed only in #2421 (label casing); it does not target this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** whether environment B's preview view existed but was hidden or was never created, from the native view list at the failure.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. This check passed once in the headless Electron run (20 passed, 3 skipped, 5 did not run, 0940 failed later). `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=preview-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts service-preview-seeded-electron.spec.ts --workers=1` Both repeats with N+1 occupied also passed (12/12 checks, see 4470). This exercises B's visibility on Linux. A failed macOS native view list is still needed to distinguish lost creation from a hidden view.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The seeded spec passed 4 of 4 whole runs. Not reproduced here, and no cause is established. Seen once on a Mac's own display.
Needs a Mac.
