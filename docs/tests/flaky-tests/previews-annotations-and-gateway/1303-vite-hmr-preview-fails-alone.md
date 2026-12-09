# Vite HMR preview journey fails alone on this host, on origin/main too

- **ID:** 1303
- **Status:** resolved
- **Date observed:** 2026-10-28
- **Test:** `a Vite app keeps HMR updates made while its tab is hidden, unmounted or reloaded`
- **File:** `e2e/agent-testing/service-preview-electron.spec.ts:1729`
- **Original command:** `mise run test:logged -- --name agent-electron -- mise run test:agent:electron` on branch `uniform-app-keyboard-shortcuts-376ba22a2bd4` (based on `6a6009a09`), macOS 27.0 arm64, one worker, host load averages 11 to 35.
- **Failures:**
  - Full suite: `HMR v2 not applied in place` (30 s predicate).
  - Alone on the branch: `HMR v3 not applied in place`; last state `{"text":"preview-vite v2","updates":"1","kept":"kept"}` (88.6 s for the file, 16 of 17 passed).
  - Alone on a clean `origin/main` worktree (`6a6009a09`, `-g "HMR"`): `expect(received).toEqual(expected)` after a 30 s predicate timeout at line 702 (41.0 s).
- **Not a flake by the registry's rule:** the owner did not pass alone on either tree. It fails on `origin/main` unchanged, so the branch (keyboard shortcut routing) did not cause it.
- **Hypothesis:** Vite's HMR file watcher or update delivery is slow or stalled on this loaded host. Not established. No assertion, timeout or skip changed.


## Uniform app shortcuts review rerun — 2026-10-28

The exact preparation command was repeated after the shortcut fixes:

```sh
mise run test:logged -- --name agent-electron -- mise run test:agent:electron
```

Result: 37 passed, one skipped, one failed and five later serial cases not run
(492.6 seconds, one worker). HMR again failed at the 30-second in-place update
predicate, this time for v2. Artifact, design-canvas, realm shortcut and native
preview keyboard/overlay scenarios passed. Failure evidence:
`orkestrator-test-run.5YBcmg/agent-electron.log.gz` below the host temporary
directory. No HMR implementation, assertion, timeout or skip changed.


The complete unchanged owner also failed alone, with the same v2 predicate:

```sh
mise run test:logged -- --name service-preview-electron-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/service-preview-electron.spec.ts --workers=1
```

11 passed, one failed, five later serial cases not run (137.7 seconds).
Evidence: `orkestrator-test-run.Yvz6n6/service-preview-electron-owner.log.gz`
below the host temporary directory. This remains a failure that reproduces
in the owner, not a newly established aggregate-only flake.

## Hidden-window Electron specs review — 2026-11-13

`mise run flaky:recurrence 1303 --base 17d28238c098b4443d1289df5c4ed75e7cc2802e`
reported `open`. On `electron-hidden-window-9b885cf8c702-r1` (macOS 27.2
arm64, Electron 45.2.3), whose diff adds two Electron specs to the suite's
`testMatch` and leaves this spec and its imports unchanged,
`mise run test:logged -- --name agent-electron -- mise run test:agent:electron`
failed the same way twice: at review preparation on `4a9290b53` (65 passed,
1 failed, 9 skipped, 7 did not run) and again in the address-findings rerun on
`97f0c5dc6` (64 passed, 1 failed, 10 skipped, 7 did not run, 10.3 min). Both
times the only failure was `HMR v2 not applied in place` after the 30 s
predicate, and the five later serial cases did not run. The owner was not
rerun alone again: it already fails alone on this host and on clean `main`
(above).

## 4340 Electron rerun on macOS — 2026-11-13

- **Branch and base:** Branch `electron-suite-rerun-4896909ed3cc-r1`, base `17d28238c` (4340 (retired) task 5, which changes no desktop or Electron spec code). `mise run flaky:recurrence -- 1303 --base 17d28238c`: open, record as a recurrence.
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=electron-4340 mise run test:logged -- --name agent-electron -- mise run test:agent:electron` (one Playwright worker, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`), on this Mac (macOS 27.2, Apple silicon) shared with nine other builds; the failure snapshot's CPU meter read 100 %.
- **Failure:** `HMR v2 not applied in place` (`service-preview-electron.spec.ts:2218`), test 51.3 s. Suite: 43 passed, 4 failed, 6 skipped, 25 not run (serial cases behind a failure), 25.9 min.
- **Owning-file rerun:** `ORKESTRATOR_AGENT_TEST_RUN_ID=electron-4340-solo-service-preview-electron mise run test:logged -- --name solo-service-preview-electron -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron.spec.ts` failed the same way alone (16 passed, 1 failed, 7 skipped, 114.8 s; `orkestrator-test-run.gaZb1A/solo-service-preview-electron.log.gz`), so it still reproduces in the owner on macOS, as on 2026-10-28.
- **Evidence:** `orkestrator-test-run.2kT16D/agent-electron.log.gz` below the host temporary directory; results and traces under `output/agent-testing/electron-4340/electron/`; rerun under `output/agent-testing/electron-4340-solo-service-preview-electron/electron/`.
- **Changes:** evidence only; no HMR implementation, assertion, timeout or skip changed.

## Triage note (2026-11-15)

Not changed. Recorded failure: HMR not applied within 30 s, also failing alone and on clean `origin/main`, so a product or fixture defect rather than load. Electron specs and their configs were not run or edited in this pass (shared with other groups, and unverifiable here); no spec-local explicit signal could be justified without a live reproduction. Stays `open`.

## UI-performance 1003 Electron run on macOS — 2026-12-07

- **Branch and base:** `launch-polish-f518d1c398a3-r1`, base `8c206a56f`. `mise run flaky:recurrence -- 1303 --base 8c206a56f`: open, record as a recurrence. The branch changes startup ordering in the renderer, the main window's background colour and a build-only `index.html` plugin; it does not touch this spec, the service preview code or HMR.
- **Original command:** `ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name agent-electron -- mise run test:agent:electron` (one Playwright worker) on this Mac (macOS 27.2, Apple silicon) with the load average between 20 and 30 from other builds. Suite: 76 passed, 3 failed, 11 skipped, 6 did not run, 12.3 min. This test was one of the three failures (the others were a missing-build precondition and `relayed-events-electron.spec.ts:132`, which also fails alone on the base commit).
- **Rerun alone:** `bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts … service-preview-electron.spec.ts:2243` through `test:logged` passed. Unlike the 2026-11-13 runs, it did not fail alone this time.
- **Changes:** evidence only.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** At the sweep's base, the latest recorded recurrence (2026-12-07, base `8c206a56f`) already included every change to the owning spec. The sweep found no later change targeting this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** the HMR socket's frames in a failing run (whether the update message arrived and whether `label.js` was fetched), which 2881's private-origin case could also provide outside Electron.

## UI-performance 2002 Electron run on macOS — 2026-12-08

- **Branch and base:** `ui-performance-startup-c9c40530f180-r1`, base `f30dc91ae`. `mise run flaky:recurrence -- 1303 --base f30dc91ae`: open, record as a recurrence. The branch changes the renderer's startup surface (title-bar status instead of check overlays, a static frame in `index.html`, a permission hand-off from main); it does not touch this spec, the service preview code or HMR.
- **Original command:** `ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name agent-electron -- mise run test:agent:electron` (one Playwright worker) on this Mac (macOS 27.2, Apple silicon) shared with other builds. Suite: 75 passed, 4 failed, 11 skipped, 6 did not run, 10.6 min. The other failures: a missing-build precondition (`local-gateway-transport-electron.spec.ts`, 3 of 3 passed alone once built), `terminal-input-resume-electron.spec.ts` (passed alone), and `relayed-events-electron.spec.ts:132`, which fails alone on clean `origin/main` too (Kanban ticket filed).
- **Failure:** `HMR v2 not applied in place`.
- **Rerun alone:** `bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron.spec.ts -g "keeps HMR updates"` through `test:logged` failed the same way (0 passed, 1 failed, 41.0 s), as on 2026-11-13.
- **Changes:** evidence only.

## Resolution (2026-12-08)

- **Root cause:** the fixture's Vite never learned of the edit. On macOS
  Vite's bundled chokidar watches through FSEvents (`fsevents` 2.3.3 is
  installed), and on this loaded Mac FSEvents delivered events for a fresh
  temporary directory late or not at all. With no watcher event there is no
  HMR update for the tunnel to carry, so `#app` kept the old label until the
  30 s predicate gave up. Linux uses inotify, which is why all seven Xvfb
  Electron qualification runs since 2026-11-25 passed this test, and why it
  failed only on loaded macOS hosts, sometimes alone and sometimes not. The
  preview tunnel and the hidden, unmounted and reloaded tab handling were not
  involved.
- **Fix:** `startViteApp` (`e2e/agent-testing/service-preview-electron.spec.ts`)
  writes `server: { watch: { usePolling: true, interval: 100 } }` into the
  fixture's `vite.config.mjs`. Every assertion is unchanged: each write must
  still be applied in place through the tunnel, in the same document, with the
  accept handler run again, within 30 s.
- **Reproduced:** yes, outside Electron, on this Mac (macOS 27.2, Apple
  silicon, Node 22.23.1, Vite 8.3.8, load averages 23 to 37 from other
  builds). Two probes, kept under the worktree's git-ignored `output/`:
  - A raw FSEvents probe: `fsevents.watch` on a fresh `mkdtemp` directory
    holding `src/label.js`, rewrite the file 3 s later, wait 30 s. Three
    runs: none delivered the modification. One delivered only the
    directory's creation events, 2.3 s after the watch began; the other two
    delivered nothing.
  - An HMR probe with the spec's own fixture: copy `test-fixtures/preview-vite`
    to a fresh `mkdtemp` directory, write a `vite.config.mjs` like the spec's
    (plus a plugin logging `server.watcher` events and `hotUpdate`), start
    `node apps/web/node_modules/vite/bin/vite.js --host 127.0.0.1 --port <p> --strictPort`
    in it, load the page in Playwright's headless Chromium, then write
    `label.js` as v2, v3 and v4 like the spec, each waited on for 30 s. Without
    polling, 7 runs (first write 0.1, 3 or 8 s after the page loaded): 6
    failed with `#app` still on the previous label and no watcher event logged
    for the write (five at v2, one at v3 after v2 had taken 6.8 s). The one
    that applied all three took 6.3 s, 0.9 s and 3.6 s.
- **Stress:** the same HMR probe with the fix's `usePolling: true,
  interval: 100`: 10 runs of v2, v3 and v4, 30 of 30 updates applied, each in
  54 to 121 ms, under the same load. The Electron spec itself was not run on
  this host: it shows its windows on macOS, and this sweep runs only
  hidden-window Electron specs here. The first macOS `test:agent:electron` run
  after this change is its confirmation; reopen this case if HMR still misses
  the 30 s there.
- **Related:** the opt-in Vite transport checks
  (`apps/backend/src/preview-vite.test.ts`, `e2e/preview/private-origin.spec.ts`)
  drive the pinned fixture installation with its own `vite.config.js` and
  watched through FSEvents too; they were not changed by this fix. See the
  follow-up below.

## Opt-in preview Vite checks moved off FSEvents (2026-12-09)

- **Change:** both opt-in checks now start the pinned fixture through
  `apps/backend/src/preview-vite-fixture.ts`, which runs Vite with
  `--config` pointing at a generated file in a temporary directory. That file
  imports the fixture's own `vite.config.js` and overrides only `server.watch`
  with `{ usePolling: true, interval: 100 }`; Vite 7.3.6's bundled chokidar
  then sets `useFsEvents = !usePolling`, so FSEvents is never started. The
  fixture itself (`test-fixtures/preview-vite`) is unchanged, since it models a
  real application. No assertion or timeout changed.
- **Checked:** `resolveConfig` of the installed Vite 7.3.6 with the generated
  file gives root = the fixture directory and
  `server.watch = { usePolling: true, interval: 100 }`.
  `apps/backend/src/preview-vite-fixture.test.ts` (default suite) checks the
  generated config against the repository fixture and a function config.
- **Before and after on this Mac** (macOS 27.2, Apple silicon, Bun 1.4.4,
  `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`, fixture installed in a `/tmp`
  copy, load averages 10 to 40 from other builds):
  - Before (unchanged code): `preview-vite.test.ts` passed 10 of 10 against
    the shared install and 8 of 8 against a freshly copied install;
    `private-origin.spec.ts` Chromium `-g "Vite HMR" --repeat-each 3` passed
    3 of 3. The FSEvents miss did not reproduce in these checks at this load.
  - After: `preview-vite.test.ts` passed 1 of 1 against the shared install and
    8 of 8 against fresh copies; the Chromium Vite case passed 3 of 3 and the
    whole `private-origin.spec.ts` Chromium project passed.
