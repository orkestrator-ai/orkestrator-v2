# Electron launch title check times out under heavy host load

- **ID:** 0470
- **Status:** resolved
- **Date observed:** 2026-10-18
- **Tests:**
  - `real Electron main process shares one backend across independent windows`
    and `remote nicknames refresh all native titles and Window menu entries` in
    `e2e/agent-testing/electron-main.spec.ts`;
  - `Electron keeps a lost terminal write fenced until Resume, without
    restarting the PTY` in `e2e/agent-testing/terminal-input-resume-electron.spec.ts`.
- **Original command:**
  `ORKESTRATOR_AGENT_TEST_RUN_ID=svc-preview-c6ca-suite mise run test:logged -- --name agent-electron -- mise run test:agent:electron`,
  one Playwright worker, on a macOS 27.0 arm64 host shared with other
  live-test worktrees (load average 34 to 56).
- **Failure:** `expect(page).toHaveTitle(profile.electronTitle)` with
  Playwright's default 5-second timeout received `Orkestrator AI` (the window
  before the renderer set its profile title) or `""` (the second window in
  `testIndependentWindows`, line 363). Suite counts: 8 passed, 4 failed, 1
  skipped, 9 did not run. The fourth failure was
  [0272](../previews-annotations-and-gateway/0272-annotation-home-reload-native-view.md).
- **Alone at the same load:** each owning file rerun alone failed the same way
  (electron-main 1 passed, 2 failed; terminal-input-resume 0 passed, 1 failed).
  So by the registry's rule this is not yet a credible flake. It is recorded
  because the load dependence below is.
- **Alone at lower load (12 to 17), minutes later:** with `main`'s product code
  (`a5d338c1` for the five changed product files) electron-main passed 3/3 and
  terminal-input-resume 1/1. With this branch's code they passed 3/3 (26.6 s)
  and 1/1 (12.0 s). Neither branch touches window titles.
- **Hypothesis:** the renderer sets the profile title after Vite serves and
  React mounts the first route. On a saturated host that exceeds the
  assertions' 5-second default. The same specs' first-window path is
  [0157](0157-electron-first-window-startup-timeout.md). Not confirmed. No
  timeout was raised and no test was skipped.
- **Evidence:** `output/agent-testing/svc-preview-c6ca-suite/electron/results.json`
  (failing suite), `output/agent-testing/svc-preview-c6ca-alone`,
  `svc-preview-c6ca-base` and `svc-preview-c6ca-branch` (alone runs).

## Preview path provenance validation — 2026-10-18

`mise run test:logged -- --name agent-electron -- mise run test:agent:electron`
(one worker) reported 18 passed, one skipped and three failed in 265.1 s.
Both main-window cases and the terminal-resume case received `Orkestrator AI`
at the five-second profile-title deadline. All seven service-preview cases
passed, including inactive-tab reattach and renderer reload. Failure artifacts:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.T1XMVW/`.

The unchanged main-process owning file still failed alone:
`ORKESTRATOR_AGENT_TEST_RUN_ID=preview-provenance-electron-rerun mise run test:logged -- --name electron-main-rerun -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/electron-main.spec.ts --workers=1`
reported one passed, one skipped and two failed in 45.2 s at the same title
assertion. This does not establish a new flaky classification for those cases.

The terminal owning file passed alone:
`ORKESTRATOR_AGENT_TEST_RUN_ID=preview-provenance-terminal-rerun mise run test:logged -- --name terminal-resume-rerun -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/terminal-input-resume-electron.spec.ts --workers=1`
(exit 0, one passed, 15.5 s logged). Host load was about 47 while other
worktrees validated. Startup under contention remains an unconfirmed hypothesis;
no assertion or timeout changed.

## Upgrade-channel second main merge — 2026-10-18

`ORKESTRATOR_AGENT_TEST_RUN_ID=merge2-electron-129e3887 mise run test:logged -- --name merge2-electron -- mise run test:agent:electron` reported 18 passed, one skipped and three failed (one worker, 4.0 minutes). Both main-window cases and terminal resume received `Orkestrator AI` at the five-second profile-title deadline. All seven service-preview and all ten annotation cases passed. Evidence: `output/agent-testing/merge2-electron-129e3887/electron/results.json` and `orkestrator-test-run.4oprtX/merge2-electron.log.gz` below the host temporary directory.

The unchanged owning-file reruns also failed:

- `ORKESTRATOR_AGENT_TEST_RUN_ID=merge2-electron-main-owner mise run test:logged -- --name merge2-electron-main-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts electron-main.spec.ts --workers=1`: one passed, one skipped, two failed, exit 1 after 268.4 seconds. The independent-windows case reached its 120000 ms test deadline and worker teardown also timed out; the nickname case still failed the five-second title check. The test-deadline failure is retained separately from the initial title symptom; its cause is unclassified.
- `ORKESTRATOR_AGENT_TEST_RUN_ID=merge2-electron-terminal-owner mise run test:logged -- --name merge2-electron-terminal-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts terminal-input-resume-electron.spec.ts --workers=1`: one failed at the same title check, exit 1 after 17.3 seconds.

These observations do not independently establish a flake. Host load rose above 40 during validation, but the cause remains unconfirmed. Electron main-window and terminal validation remain unresolved; no implementation, assertion, deadline or skip changed. Owning-file evidence is under `output/agent-testing/merge2-electron-main-owner` and `output/agent-testing/merge2-electron-terminal-owner`, and temporary log directories `orkestrator-test-run.rP7QNe` and `orkestrator-test-run.QSO8si`.

## Keep-open picker main merge — 2026-10-19

`ORKESTRATOR_AGENT_TEST_RUN_ID=merge-picker-installed-20261019 mise run test:logged -- --name merge-electron-installed -- mise run test:agent:electron` ran with one worker alongside the full repository and isolated browser suites. It reported 18 passed, one skipped and three failed in 162.2 seconds. The two main-window cases and terminal-resume case saw `Orkestrator AI` at the five-second profile-title deadline; all seven service-preview and all ten annotation cases passed. Evidence: `output/agent-testing/merge-picker-installed-20261019/electron/results.json` and `orkestrator-test-run.GOz8Af/merge-electron-installed.log.gz` below the host temporary directory.

After the other browser suites ended, `ORKESTRATOR_AGENT_TEST_RUN_ID=merge-main-owner-20261019 mise run test:logged -- --name merge-electron-main-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts electron-main.spec.ts --workers=1` passed the unchanged owning file (exit 0, 23.4 seconds logged). No implementation, assertion, timeout or skip changed.

`ORKESTRATOR_AGENT_TEST_RUN_ID=merge-terminal-owner-20261019 mise run test:logged -- --name merge-electron-terminal-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts terminal-input-resume-electron.spec.ts --workers=1` also passed unchanged (exit 0, 10.6 seconds logged). These passes confirm intermittent startup-title recurrences; shared-host contention remains a hypothesis.

## Rich transcript fixes — 2026-10-20

`mise run test:logged -- --name review-electron -- mise run test:agent:electron`
reported 19 passed, one skipped, and three failed in 166.6 seconds. The two
main-window cases and the interactive artifact host's initial `toHaveTitle`
saw `Orkestrator AI` at the existing five-second deadline. The artifact host
owner passed unchanged alone (`review-electron-artifact-alone`, 5.9 seconds).
Both main-window cases passed in a focused rerun (14.4 seconds), and the whole
`electron-main.spec.ts` owner then passed unchanged (`review-electron-main-owner`,
24.3 seconds). No timeout or assertion was relaxed.

Failure evidence: `orkestrator-test-run.Q4hGyo/review-electron.log.gz` under the
host temporary directory; screenshots and JSON under
`output/agent-testing/electron-smoke/electron/`. The aggregate ran beside the
repository and browser suites; contention remains a hypothesis.

## Resolution — 2026-10-20

Every recurrence was the first `toHaveTitle` after launch (or after the New
Window accelerator), which waits for Vite to serve and run `renderer-entry.tsx`
while `index.html`'s `Orkestrator AI` is still shown. The service-preview and
web-annotations Electron specs already give this exact startup wait 60 seconds
and never recorded the symptom; the three failing owners used expect's 5-second
default. `electron-main.spec.ts` (both windows), `terminal-input-resume-electron.spec.ts`
and `artifact-host-electron.spec.ts` now use the same 60-second startup deadline.
Later title assertions (Window menu entries, nicknames) are unchanged.

`title-deadline-electron` (`mise run test:agent:electron`, one worker) passed
in 117.1 seconds. Host load was low (about 2), so that run shows no regression
rather than proving the loaded case; reopen this entry if the startup title
still misses 60 seconds under contention.


## Reopened during design qualification main merge — 2026-10-21

`ORKESTRATOR_AGENT_TEST_RUN_ID=merge-main-20261021-dab5ea29 mise run test:logged -- --name merge-electron -- mise run test:agent:electron` ran with one Playwright worker while repository/browser/Docker validation and other worktrees were active. Host load averages reached 132 on 18 logical cores.

The suite reported 19 passed, one skipped and three failed, exit 1 in 1157.2 seconds. The independent-window and remote-nickname cases reached their 120-second test deadlines. Terminal resume received `Orkestrator AI` instead of `Orkestrator AI — DEV [electron-resume]` after the now-60-second startup-title deadline at line 155. This meets the recorded condition for reopening; the exact cause remains unproven. No assertion, deadline or skip changed.

Evidence: `orkestrator-test-run.jYz5SO/merge-electron.log.gz` below the host temporary directory; sanitized results and traces under `output/agent-testing/merge-main-20261021-dab5ea29/electron/`.


Owning-file rerun: `ORKESTRATOR_AGENT_TEST_RUN_ID=merge-main-electron-owner-dab5ea29 mise run test:logged -- --name merge-electron-owners -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts electron-main.spec.ts terminal-input-resume-electron.spec.ts --workers=1` reported two passed, one skipped and two failed, exit 1 in 382.8 seconds. Terminal resume passed unchanged; both independent-window and nickname cases again reached 120 seconds. Native main-window validation remains unresolved, without a new flaky classification for those test-deadline failures. Evidence: `orkestrator-test-run.pwITdf/merge-electron-owners.log.gz` below the host temporary directory and `output/agent-testing/merge-main-electron-owner-dab5ea29/electron/`.

## 2026-11-04 recurrence during headless qualification

The exact `mise run test:logged -- --name agent-electron -- mise run
test:agent:electron` rerun (one Playwright worker) finished with 38 passed,
six failed, one skipped and 15 not run in 513.5 s. Terminal resume failed at
its 60-second startup-title assertion (`Orkestrator AI` instead of
`Orkestrator AI — DEV [electron-resume]`), before any editor or fault injection.
Connection outage, remote backend-exit wiring, renderer-log reload and workspace
realm also hit title waits. Service-preview crash recovery failed separately.
Evidence: `/tmp/orkestrator-test-run.RgYAxH/agent-electron.log.gz`.

The terminal owning file then passed alone unchanged (one test, 13.3 s):
`mise run test:logged -- --name terminal-electron-owner -- bunx playwright test
--config e2e/agent-testing/playwright.electron.config.ts
e2e/agent-testing/terminal-input-resume-electron.spec.ts --workers=1`.
This supports recurrence of the existing startup symptom; it does not establish
a root cause or excuse the other Electron failures. No title assertion or
startup timeout was changed.

## Partial change, 2026-11-15 (unverified, case stays open)

The first-title waits already use `startup.waitForTitle(..., 60_000)` (with the ERR_NETWORK_CHANGED reload). The remaining 120 s test-deadline and 60 s title failures were recorded at host load 132 and no test-side wait explains them, so no further assertion changed for this case. Launch and `firstWindow` now carry a 60 s watchdog in the owning specs (see 0157), and the nickname reload poll was fixed under [0515](0515-electron-nickname-reload-deadline.md). Nothing was run.

## Load evidence and qualification (2026-12-08)

The October 21 title and 120 s test deadlines were missed at a recorded
load average of 132 on 18 logical cores. Treat those observations as
environmental. On November 4 several specs missed their title waits in the
same headless run and the owning file passed alone. That run has no recorded
load measurement or confirmed cause, so it stays unclassified and this case
stays open. The title waits use a 60 s watchdog on the first title, with
the `ERR_NETWORK_CHANGED` reload of `watchElectronStartup`.

Since then, seven runs of `.github/workflows/electron-qualification.yml` (the whole `mise run test:agent:electron` suite under `xvfb-run` on `ubuntu-latest`, one worker) ran between 2026-11-25 and 2026-12-07 (runs 45517819970, 46091207436, 46450708732, 47592531531, 47639200085, 47649684107 and 47853451976; the 2026-11-30 and 2026-12-07 ones are the weekly schedule on `main`). Their `results.json` artifacts, read for this sweep, show this case's three tests passing in all seven, first attempt, no retries. Two full `test:agent:electron` runs on a shared macOS host at load averages 20 to 30 list their failures, and none has this case's startup-title or test-deadline symptom (terminal resume failed in the second, with the stand-in symptom of [1320](1320-terminal-resume-environment-entry-startup.md)): the UI-performance 1003 run of 2026-12-07, recorded in [1303](../previews-annotations-and-gateway/1303-vite-hmr-preview-fails-alone.md), and the UI-performance 2002 run of 2026-12-08, recorded on that branch (`ui-performance-startup-c9c40530f180-r1`, not yet on `main`). Those runs were not made in this sweep.

For the next matching failure, record host load and logical core count,
capture the startup diagnostics, and rerun the owning file alone. Use the
measured load when assessing whether the host contributed to the failure.

## Resolution (2026-12-16)

Base `fc552f5ce`, macOS arm64, 10 logical CPUs. One Playwright worker per
command, no retries, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off` throughout.

- **Root cause:** The three tests launched separate Vite servers in
  `apps/web` with one optimized dependency directory. A server with another
  `NODE_ENV` could replace React's development runtime after the first
  server had compiled JSX against it. Its renderer logged
  `_jsxDEV is not a function` in `renderApp`. This breaks startup even if
  the title changes before the first render. Compare the stale dependency
  responses in [10160](10160-local-gateway-vite-outdated-optimize-dep.md).
- **Fix:** `testIndependentWindows`, the terminal resume test and the
  artifact host test set `ORKESTRATOR_VITE_CACHE_DIR` to `vite-cache` under
  each scenario's temporary root. The existing teardown stops Vite and
  removes that root. No launch, title or test deadline changed.
- **Regression check:** each of those journeys now asserts, before teardown,
  that `deps/_metadata.json` exists under its private cache
  (`e2e/agent-testing/private-vite-cache.ts`), as the gateway spec already
  did. A journey also passes from the shared cache, so this catches a lost
  override. Removing the override from `testIndependentWindows` failed the
  independent-windows test with that assertion (1/1, 2026-12-16).
- **Reproduced:** yes — 0/3 passed with a competing server before the change,
  3/3 passed with the same intervention after. Each of terminal resume and
  artifact host reported the static title and the failed startup screen.
  Remote nicknames reached its title but never mounted Global settings.
  All three had the same JSX error. The trigger in the November 4 logs
  remains unknown. The October run at load 132 remains environmental.

### Controlled cache replacement

In temporary copies, immediately after `waitForUrl(rendererUrl)`, fetch
`/src/main.tsx` and wait for the first server's `deps/_metadata.json`.
Run the spec with `NODE_ENV=development` and a fresh inherited cache path.
Start a second `bun run dev` in `apps/web` on an ephemeral loopback port
with the same inherited cache path and `NODE_ENV=production`. Fetch its
entry, verify the shared metadata has a different `configHash`, then stop
that server before launching Electron. With the fix the first server's
metadata lives under the scenario root. Reversing the two modes in a
pre-fix terminal control passed 1/1. These were individual logged runs
(`race-before`, `race-artifact`, `race-main`, `race-reverse` and
`race-after`, `race-after-artifact`, `race-after-main`), with the main
file limited to `--grep 'remote nicknames'`.

A separate terminal probe restored the original 60 s `toHaveTitle`
assertion from before `d85d651f5`. In the first pair the title arrived
but the JSX error prevented the project row from mounting (0/1 before,
1/1 after). The current startup watcher can report this earlier.
Warming the first server's React module before the competing launch also
failed at project expansion (a root TypeError, 0/1 before, 1/1 after).

The third pair reproduced the **exact** 60 s title timeout. For that
pair, keep the same historical title assertion and run the competing
server with a smaller dependency set. In `apps/web` use `bunx vite --config`
with the shared `cacheDir`, the reserved loopback port and
`optimizeDeps: { noDiscovery: true, include: ["react"] }`. The first
server now named files the second one removed. Before the fix
(`subset-before`, 0/1) the renderer logged two HTTP 504
`Outdated Optimize Dep` responses and a failed dynamic import. The
assertion still saw `Orkestrator AI` at 60,000 ms. After the fix
(`subset-after`, 1/1) the complete journey passed in 23.8 s.
All intervention code was temporary.

### Repeated runs

- **Stress:** four unpinned burners, without cache replacement. Before the
  fix the four affected cases passed 8/8 (12 passed overall, two Wayland
  skips, 331.8 s). After it the three complete files passed 24/24 runnable
  tests, including 8/8 affected cases (352.1 s). Four platform skips were
  the Wayland and Linux headless cases twice each. One-minute host load was
  21.72 at the start of the latter command and 30.59 at completion.

```sh
export ORKESTRATOR_HOST_REACHABILITY_CHECK=off
ORKESTRATOR_AGENT_TEST_RUN_ID=c28e-loaded mise run test:logged -- --name loaded -- bun scripts/test-under-contention.ts --burners 4 -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts artifact-host-electron.spec.ts electron-main.spec.ts terminal-input-resume-electron.spec.ts relayed-events-electron.spec.ts renderer-log-boundary-electron.spec.ts --grep 'Run interactive|real Electron main process|remote nicknames|fractional scale|Electron keeps a lost|main takes a node|a real window sends' --workers=1 --repeat-each=2 --retries=0
ORKESTRATOR_AGENT_TEST_RUN_ID=c28e-startup-after mise run test:logged -- --name startup-after -- bun scripts/test-under-contention.ts --burners 4 -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts artifact-host-electron.spec.ts electron-main.spec.ts terminal-input-resume-electron.spec.ts --workers=1 --repeat-each=2 --retries=0
```
