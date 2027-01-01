# Annotation restart case: an Electron descendant outlives a graceful quit

- **ID:** 7432
- **Status:** open
- **Date observed:** 2026-11-06
- **Test:** `a capture saved without any agent tab survives renderer reload and backend restart`
- **File:** `e2e/agent-testing/web-annotations-electron.spec.ts` (`closeElectron`, the final `expect.poll(() => children.filter(alive).length, { timeout: 20_000 }).toBe(0)`)
- **Original command:** `env -u DISPLAY -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT PATH="$PWD/apps/desktop/scripts/dev/docker-qualification-bin:$PATH" ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_ELECTRON_CONTAINER=1 ORKESTRATOR_AGENT_TEST_RUN_ID=q0044-linux-electron-12 mise run test:logged -- --name q0044-electron-12 -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts --workers=1`, one worker, Linux 7.1.8 (x86_64), Electron 45.0.0 headless, host network namespace, branch `web-annotation-qualification-a80b5e3582bd-r1` from `main` at `c1724ab74`, load average about 13–20 with other pipelines' Docker work.
- **Failure:** `expect(received).toBe(expected)`, expected `0`, received `1`, after 20 s. `app.quit()` had exited gracefully (`electron-quit-ms 413`); one descendant of the Electron process recorded before the quit was still alive 20 s later. The case failed at 23.5 s; the 16 cases after it did not run. The run's Electron diagnostics held no `net::ERR_NETWORK_CHANGED`, so it is not [2340](../aggregate-validation-runs/2340-chromium-network-changed-under-docker-churn.md).
- **Suite counts:** 18 total, 1 passed, 1 failed, 16 did not run (34.5 s).
- **Isolated rerun:** the complete unchanged owning file passed twice the same day inside a loopback-only network namespace (`q0044-linux-electron-3`: 14 passed, 1 skipped, before that branch's new cases; `q0044-linux-electron-10`: 16 passed, 2 skipped), this case included. The next host-namespace run of the same command (`q0044-linux-electron-13`) failed earlier, on 2340 (72 `ERR_NETWORK_CHANGED` lines after the startup reload), so it says nothing about this case.
- **Evidence:** `output/agent-testing/q0044-linux-electron-12/electron/` in that worktree (results, trace, Electron diagnostics).
- **Hypothesis:** none established. The poll does not name the surviving process; a first step is to record its command line (`ps -o pid=,args= -p <pid>`) in the failure message. No assertion, timeout or skip was changed.

## Triage note (2026-11-15)

Not changed. Recorded failure: an Electron descendant still alive 20 s after a graceful quit, an assertion about process lifetime. Electron specs and their configs were not run or edited in this pass (shared with other groups, and unverifiable here); no spec-local explicit signal could be justified without a live reproduction. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in 11 commits after the last observation (latest #2671 component groups, #2602 capture paint wait for 9806, #2559 focus diagnostics for 10057); none of them targets this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** the surviving descendant's command line in the failure message (`ps -o pid=,args= -p <pid>`), as the case's hypothesis section proposes.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. This check passed once in the headless Electron run (20 passed, 3 skipped, 5 did not run, 0940 failed later). `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=preview-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts web-annotations-electron.spec.ts service-preview-seeded-electron.spec.ts --workers=1` Shutdown and restart completed. Need process identity and lifetime for a descendant still alive at the quit deadline.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The restart case passed in two whole runs of the owner. Not reproduced here, and no cause is established. Needs the surviving
process's name from a failing run.
