# Service preview spec times out waiting for the window title

- **ID:** 2399
- **Status:** resolved
- **Date observed:** 2026-11-01
- **Test:** the `beforeAll` of `e2e/agent-testing/service-preview-electron.spec.ts`,
  reported against `the tunnel is advertised and a service loads through its
  credentialed loopback ingress`.
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=session-import mise run test:logged -- --name electron-session-import -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron`,
  on macOS, one worker, on an uncommitted change from `main` at `066fcb497`, with
  the production app and other work running (load average about 10 around that
  time).
- **Failure:** `expect(page).toHaveTitle` expected `Orkestrator AI — DEV
  [service-preview-smoke]` and received `Orkestrator AI` for the full 60 seconds.
  The backend had started and the renderer's document had loaded. No test ran:
  1 failed, 19 did not run.
- **Rerun:** the same command with run ID `session-import-2` passed that stage
  and all 7 tests before an unrelated selector error in a new test, and
  `session-import-3`, after that error was fixed, passed the owning file 20 of 20.
- **Hypothesis (unproven):** a slow or stalled renderer start under host load. The
  title is set by the renderer, so a stall before that point looks like this.
  Nothing recorded in the run shows where it stopped.
- **How to reproduce:** not reproduced; it has been seen once.

## Triage note (2026-11-15)

Not changed. Recorded failure: the window title not updating for 60 s after backend start, in Electron. Electron specs and their configs were not run or edited in this pass (shared with other groups, and unverifiable here); no spec-local explicit signal could be justified without a live reproduction. Stays `open`.

Addendum (2026-11-15): the Electron config's new `expect: { timeout: 30_000 }` does not touch this failure, which was the spec's own 60 s title wait. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in four commits after the last observation (#2588 profile isolation, #2421 label casing, #2355 two macOS failures that recorded 9807, #2319 legacy retirement); none of them targets this symptom.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** renderer start-up markers in a failing run (whether the renderer entry ran and when it set the title) to place the stall.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The full service preview owner passed 23/23 on disposable Xvfb (one worker, 781.4 s). `env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT -u DISPLAY -u OZONE_PLATFORM -u XDG_SESSION_TYPE -u XDG_BACKEND -u GDK_BACKEND -u QT_QPA_PLATFORM PATH="<extracted-Xvfb>/usr/bin:$PATH" ORKESTRATOR_AGENT_TEST_RUN_ID=svc-f848 mise run test:logged -- --name svc --show-output -- xvfb-run -a bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron.spec.ts --workers=1`. The initial setup retained Wayland session settings and Electron could not launch. Clearing them selected the private display. No title stall. A different server in 9902 returned a Vite optimizer 504 after the backend was ready. Need the renderer load status on the affected Mac before attributing this older failure to the same cause.

## Resolution (2026-12-30)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

- **Root cause:** the renderer's Vite server shared `apps/web`'s dependency cache with every
  other dev server started in the same checkout. When another server
  re-commits that cache, the first answers `504 Outdated Optimize Dep`, its
  page never evaluates the app, and the window keeps the static title
  `Orkestrator AI`. This is the mechanism of
  [10160](../electron-and-desktop/10160-local-gateway-vite-outdated-optimize-dep.md); the
  recorded symptom (static title after the backend is up) is what it produces.
- **Fix:** the spec sets `ORKESTRATOR_VITE_CACHE_DIR` to a directory in its own
  temporary root. The other Electron specs that still shared the cache
  (`connection-outage`, `design-canvas`, `multi-node-window`,
  `pull-request-pane`, `relayed-events`, `renderer-log-boundary`,
  `scope-proof`, `startup-handoff`, and the missing-preload window of
  `electron-main`) do the same. No deadline changed.
- **Corrected 2027-01-01:** `renderer-log-boundary` still imported React from the
  shared cache by a fixed path, `/node_modules/.vite/deps/react.js`. It passed only
  where an earlier server had left that folder, and failed 5 of 5 in CI. It now
  imports the URLs its page loaded. No other spec used a fixed path.
- **Reproduced:** yes — with a second dev server re-committing the shared cache in a
  loop, the old spec failed 4 of 8 starts with the static title or
  "Orkestrator couldn't connect" and 15 `504` answers. With the private cache,
  3 of 3 passed under the same loop and there was no `504`.
- **Stress:** the whole `service-preview-electron.spec.ts` passed 24 of 24 cases in each
  of 2 runs with 0 retries, at a load of about 28.
