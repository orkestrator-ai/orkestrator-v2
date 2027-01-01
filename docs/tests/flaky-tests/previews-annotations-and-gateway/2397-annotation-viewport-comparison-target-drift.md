# Annotation viewport comparison adds a target difference

- **ID:** 2397
- **Status:** open
- **Date observed:** 2026-11-01
- **Test:** `result captures label stability and comparison differences, and Show on page reports an expired sign-in redirect`
- **File:** `e2e/agent-testing/web-annotations-electron.spec.ts:2326`
- **Original command:** `ORKESTRATOR_AGENT_TEST_PROFILE=agent-session-import-review-fixes ORKESTRATOR_AGENT_TEST_RUN_ID=session-import-review-fixes mise run test:logged -- --name electron-preview-session-import -- mise run test:agent:electron`, one worker on macOS, branch based on `15f22fc6d`.
- **Failure:** the `different viewport` comparison expected `["viewport"]` and received `["target", "viewport"]`. The comparison code and its legacy-preview flow were unchanged by the session-import fixes.
- **Suite counts:** 52 total, 31 passed, 3 failed, 3 skipped, 15 did not run; 259.3 seconds. The other failures were the new import fixture's route ordering (subsequently corrected) and workspace-realm startup.
- **Isolated rerun:** `ORKESTRATOR_AGENT_TEST_PROFILE=agent-session-import-review-fixes ORKESTRATOR_AGENT_TEST_RUN_ID=session-import-review-isolated-annotations mise run test:logged -- --name annotation-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts web-annotations-electron.spec.ts` passed the complete unchanged owner: 14 passed, 1 skipped, 78.1 seconds, one worker.
- **Evidence:** original compressed log `/var/folders/y3/xxg06qlx09d2x3mjf0cv3wjc0000gn/T/orkestrator-test-run.tAculv/electron-preview-session-import.log.gz`; isolated results under `output/agent-testing/session-import-review-isolated-annotations/electron/`.
- **Hypothesis:** target identity or geometry changed across the viewport comparison. The isolated pass establishes intermittent behavior; its cause is not established. No assertion, timeout or skip was changed.

## Triage note (2026-11-15)

Not changed. Recorded failure: an extra target difference in a viewport comparison, a value mismatch rather than an expired wait. Electron specs and their configs were not run or edited in this pass (shared with other groups, and unverifiable here); no spec-local explicit signal could be justified without a live reproduction. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in 11 commits after the last observation (latest #2671 component groups, #2602 capture paint wait for 9806, #2559 focus diagnostics for 10057); none of them targets this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** the two captures' target geometry and identity from a failing comparison, to show whether the target moved or was re-identified across the viewport change.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The comparison passed in `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=anno-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1 --grep 'pins and Show on page|result captures label stability|capture pixels stay'` (2 passed, 1 unrelated pixel failure). The viewport-only step returned [viewport] and same-target. Need the before and after target identities and rectangles on a mismatch.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The comparison passed in two whole runs of the owner. Not reproduced here, and no cause is established. Needs both
captures' target rectangles from a mismatch.
