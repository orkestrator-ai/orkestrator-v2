# Seeded preview setup cannot find adjacent free ports

- **ID:** 9902
- **Status:** open
- **Date observed:** 2026-11-09
- **Observing branch base:** `64a5b4cfb207820f07956615e43be7791bb56b05`
- **Test:** `1. the browser button opens the seeded service, which waits for this environment's server and loads once Run starts it`
- **File:** `e2e/agent-testing/service-preview-seeded-electron.spec.ts:567`
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=address-electron-fixed mise run test:logged -- --name address-electron-rerun -- mise run test:agent:electron`
- **Worker configuration:** one Playwright worker on macOS arm64, Electron 45.2.3; commit `54aead6ff`.
- **Failure:** the file's beforeAll threw `No two adjacent free loopback ports` at `freePortPair` line 128, called at line 495. The test body never started. Suite: 63 passed, 1 failed, 5 skipped, 5 did not run; 583.7 s logged.
- **Isolated rerun:** `ORKESTRATOR_AGENT_TEST_RUN_ID=address-seeded-owner mise run test:logged -- --name address-electron-seeded-owner -- mise run test:agent:electron -- e2e/agent-testing/service-preview-seeded-electron.spec.ts` passed unchanged: 6 passed, 12.1 s logged.
- **Evidence:** `output/agent-testing/address-electron-fixed/electron/results.json`, `output/agent-testing/address-seeded-owner/electron/results.json`, and `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.4IsZos/address-electron-rerun.log.gz`.
- **Cause:** not established. The helper rejects base ports at or above 65000 and probes the next port after releasing the base reservation. Candidate ports and bind errors were not captured, so neither a rejected high port nor a competing listener is proven. No application code, assertion, timeout or skip was changed for this observation.
- **Related:** [4470](4470-seeded-preview-moved-port-link-not-printed.md) concerns a later moved-port terminal-link wait, a different failure.

The final exact full-suite rerun passed: 69 passed, 5 skipped, 611.7 s,
`ORKESTRATOR_AGENT_TEST_RUN_ID=address-electron-final mise run test:logged -- --name address-electron-final -- mise run test:agent:electron`.
Evidence: `output/agent-testing/address-electron-final/electron/results.json`.
The allocation helper remains unchanged and this case stays open.

## Observation, 2026-11-15 (a Mac)

A different symptom in the same test. On a Mac (MacBook Pro, macOS 27.2,
Apple M5 Max, two external displays; Electron 45.2.3), observing branch base
`a8b89f154`, one Playwright worker, a host loaded by other builds (load
averages 79 to 169 on 18 cores between runs), the full suite
`ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=5400000 ORKESTRATOR_AGENT_TEST_SHOWN_WINDOWS=1 mise run test:logged -- --name t2181-mac-electron -- mise run test:agent:electron`
failed this test with `electronApplication.firstWindow: Timeout 90000ms
exceeded while waiting for event "window"` (`service-preview-electron-launch.ts:154`;
Vite was ready in 1 s and Electron printed nothing), and the run then reported
`Worker teardown timeout of 120000ms exceeded` for it. Suite: 37 passed,
38 skipped, 7 failed, 952.6 s. The port helper did not fail this time. Rerun
alone after rebasing onto `47110af03`:
`ORKESTRATOR_AGENT_TEST_RUN_ID=t2181-alone-5 mise run test:logged -- --name t2181-alone-5 -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-seeded-electron.spec.ts:567`
passed. Recorded with the rest of that run in to-do
[2181](../../todo/cross-cutting/2181-dev-test-electron-opens-on-the-linux-desktop.md)
(its real-display run of 2026-11-15) and
to-do 8300 (retired 2026-11-17), which filed that run's other flakes as
9938 to 9942 and 9949.
Cause not established; the case stays open.

## Recurrence — 2026-11-18 (label casing review fixes)

On macOS arm64 at `c9dcee2d9`, base `259e88d90c`, the one-worker owner
run repeated `No two adjacent free loopback ports` from `freePortPair` in
`beforeAll`. The run took 2.4 s with one failure and five tests that did
not run. The next owner run passed all six tests with the same worker count.

- Commands `ORKESTRATOR_AGENT_TEST_RUN_ID=label-casing-seeded-owner mise run test:logged -- --name label-casing-seeded-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-seeded-electron.spec.ts --workers=1`,
  then the same command with run ID `label-casing-seeded-owner-rerun`.
- Evidence `orkestrator-test-run.zqTbRs/label-casing-seeded-owner.log.gz`
  in the host temporary directory and `output/agent-testing/label-casing-seeded-owner-rerun/electron/results.json`.
- `mise run flaky:recurrence -- 9902 --base 259e88d90c9cb3e6e24de95d8333dbc5a12cbef2`
  reported the case open. The port selection code is unchanged.

## Recurrence — 2026-12-03 (socket TOS guard review preparation)

On macOS arm64 (Electron 45.4.1) at `50e19ce15`, base `2dda27466a`, the
review preparation's full `mise run test:logged -- --name agent-electron -- mise run test:agent:electron`
repeated `No two adjacent free loopback ports` from `freePortPair` (line 128,
called at line 495) in `beforeAll`. Suite: 75 passed, 1 failed, 11 skipped,
5 did not run, 10.9 min. The branch changes only the socket Type of Service
guard test, its fixture, a comment and the opt-in `--show-output` flag of
`scripts/run-logged.ts`; nothing on this spec's path.

- Owner rerun alone passed all six tests in 15.6 s:
  `ORKESTRATOR_AGENT_TEST_RUN_ID=tos-guard-seeded-owner mise run test:logged -- --name tos-guard-seeded-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-seeded-electron.spec.ts --workers=1`.
- Evidence: the review package's `validation-06.stderr.txt` and
  `output/agent-testing/tos-guard-seeded-owner/electron/results.json`.
- `mise run flaky:recurrence -- 9902 --base 2dda27466ac7c7cafeb39a615d8da09f0ce691da`
  reported the case open. The port selection code is unchanged.

## Triage note (2026-11-15)

Not changed. Recorded failure: `beforeAll` finding no adjacent ports, a host port-availability dependency. Electron specs and their configs were not run or edited in this pass (shared with other groups, and unverifiable here); no spec-local explicit signal could be justified without a live reproduction. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The latest recurrence (2026-12-03, base `2dda27466a`) is on a base that contains every change to the owning spec; nothing since targets this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** which of the two adjacent ports was taken and by what, or a fixture that asks the kernel for a pair it then holds until the check presses Run.

## Port symptom resolved (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Headless Electron, one worker.

- **Root cause:** The helper could exhaust its twenty attempts without a single bind check when the ephemeral allocator returned successive ports at or above 65000. It also demanded adjacency even though the second server may skip ports. The historical candidate list was not recorded.
- **Fix:** Choose one bindable entry in a range with fallback space, surfacing errors other than address conflicts. The moved-port test follows the actual server address (4470).
- **Reproduced:** yes — substitute 65001 + attempt for the old candidate allocator. `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=seed-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts service-preview-seeded-electron.spec.ts --workers=1 --grep '1. the browser button'` failed 0/1 in setup with No two adjacent free loopback ports (`/tmp/orkestrator-test-run.pwpPZY/electron.log.gz`). The new selector no longer consults that allocator. This does not establish the cause of the separate macOS firstWindow timeout.
- **Stress:** `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=seed-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts service-preview-seeded-electron.spec.ts --workers=1 --repeat-each=2` passed 12/12 with the adjacent port occupied. Without injection, 6 passed, 1 failed on startup and 5 did not run. The backend reported ready but Vite returned HTTP 504 Outdated Optimize Dep (`/tmp/orkestrator-test-run.lStzBv/electron.log.gz`). The rerun with run ID seed-check-f848 passed 12/12. To remove the documented shared optimizer race, the seeded and annotation servers now each put their cache inside their own disposable root.
- **Final concurrent run:** `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=seed-own-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts service-preview-seeded-electron.spec.ts --workers=1 --repeat-each=2` passed 12/12 (194.9 s) with separate Vite caches for the two suites, under host load above 30.

## Entry-port lease and status (2026-12-16, review follow-up)

- **Concurrent fixtures:** the 2026-12-16 selector still released its probe
  before Vite started, so two seeded fixtures on one host could pick the same
  entry port, and the second A would then fall back while its test expects the
  original port. The fixture now takes a cross-process lease
  (`e2e/agent-testing/seeded-entry-port-lease.ts`): an exclusive lock file in
  the host's shared temporary directory (the parent of a test process's
  private `TMPDIR`, which concurrent runs would not share) covers a block of five ports (the entry port
  and the dev server's four fallbacks) from before Vite starts until teardown.
  The entry port itself stays unbound, as the waiting-state check requires.
  A lock left by a killed run is skipped rather than reclaimed.
- **Coverage:** `e2e/agent-testing/seeded-entry-port-lease.test.ts` starts
  overlapping leases at the same candidate, in one process and across two,
  and checks they get distinct, non-overlapping blocks. Passed 7/7 with
  `mise run test:files -- e2e/agent-testing/seeded-entry-port-lease.test.ts`
  (8/8 with the lock-directory case).
- **Spec run:** `env -u DISPLAY -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=addr-seeded-lease2 mise run test:logged -- --name seeded-headless -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts service-preview-seeded-electron.spec.ts --workers=1`
  passed 6/6 (64.4 s) on Linux. `/tmp/orkestrator-seeded-entry-ports/18745.lock`
  existed during the run and was removed at teardown. Two overlapping whole
  spec runs were not tried.
- **Status:** reopened. The port symptom is fixed, but the macOS
  `firstWindow` timeout from the 2026-11-15 macOS observation was never
  reproduced or explained, and the reproduction above explicitly excludes it.
  The case stays `open` so open-case sweeps keep surfacing it.
- **Needed:** a macOS real-display run that times out in `firstWindow` with
  Electron's main-process output and the launcher's process list captured.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The seeded spec passed 4 of 4 whole runs. What is left is a macOS `firstWindow`
timeout. This spec already has its own Vite cache, so the cause fixed in
[2399](2399-service-preview-startup-title-timeout.md) does not apply. Needs a Mac.
