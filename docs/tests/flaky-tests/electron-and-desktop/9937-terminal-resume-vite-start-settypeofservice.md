# Terminal input resume spec fails with `setTypeOfService EINVAL` while Vite starts (`e2e/agent-testing/terminal-input-resume-electron.spec.ts`)

- **ID:** 9937
- **Status:** resolved
- **Date observed:** 2026-11-15
- **Test:** `Electron keeps a lost terminal write fenced until Resume, without restarting the PTY`
- **File:** `e2e/agent-testing/terminal-input-resume-electron.spec.ts:108`
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=7062-mbp3-electron mise run test:logged -- --name agent-electron -- mise run test:agent:electron`
  on mbp3's own display (to-do 7062 (retired), branch
  `electron-network-recovery-6f0e256abdac-r1`, base `0cc406750`).
- **Worker configuration:** macOS 27.2 arm64, Bun 1.4.4, Node 24.22.1 for the
  Playwright worker, Playwright 1.65.0, Electron 45.2.3, one worker. Other
  worktrees' Electron runs were active on the host.
- **Failure:** after 1.6 s, `Error: setTypeOfService EINVAL`, with no source
  location. The trace and the run's Electron diagnostics end while the spec's
  Vite server is still starting, before Electron is launched, so the error was
  thrown in the test worker, not in Electron's main. Suite counts: 66 passed,
  4 failed, 15 skipped of 85.
- **Isolated rerun:** `ORKESTRATOR_AGENT_TEST_RUN_ID=7062-rerun-terminal-input-resume-electron mise run test:logged -- --name rerun-terminal-input-resume-electron -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts terminal-input-resume-electron.spec.ts`
  passed (1 passed, 62.6 s).
- **Evidence:** `output/agent-testing/7062-mbp3-electron/electron/` in that
  worktree (git-ignored): `results.json`, `error-context.md`,
  `electron-diagnostics.txt` and the trace.
- **Hypothesis (unconfirmed):** the same undici defect that
  `apps/desktop/electron/socket-tos-guard.ts` guards in Electron's main: on
  macOS `setsockopt` returns EINVAL once the peer has reset the connection,
  and undici 7 calls `setTypeOfService` without a try/catch. Here it would be
  the worker's own `fetch` polling a server that was not yet listening or
  reset the connection. Which request it was was not observed.
- **Related change:** to-do 7062 (retired) touched only the Electron config's
  spec list and added `startup-recovery-electron.spec.ts`; nothing on this
  spec's Vite start path.
- **Runtime evidence (2026-12-03, macOS 27.2 arm64):** the reset-socket
  fetch fixture behind `apps/desktop/tests/socket-tos-guard.integration.test.ts`
  crashes with an uncaught `setTypeOfService EINVAL` under Node 24.21.0
  (undici 7.29.1), but under Electron 45.4.1's Node 24.22.3 (undici 7.30.2)
  undici never calls the setter for a default `fetch` and wraps it in a
  try/catch when it does. Which undici the Playwright worker's Node 24.22.1
  bundles was not checked; if it is 7.30.x this hypothesis no longer applies
  to that runtime. The probe also calls the guarded native setter on a
  separate reset socket so it can verify suppression independently of
  Undici. The [testing guide](../../../development/testing-guide.md#logged-commands-and-failure-artifacts)
  shows how to display the probe's result.

## Resolution (2026-12-08)

- **Root cause:** the Playwright worker's own `fetch`. The spec polls its Vite
  server with `fetch` while Vite starts (`waitForUrl`). The undici bundled
  with Node 24 up to 24.21 (7.29.x) calls `socket.setTypeOfService` on every
  HTTP/1.1 request without a try/catch, and on macOS `setsockopt` answers
  EINVAL once the peer has reset the connection. The exception is thrown from
  a socket event handler, so the poll's `.catch(() => false)` never sees it;
  it escapes as an uncaught `Error: setTypeOfService EINVAL` with no source
  location, which Playwright charges to the running test. The worker's Node is
  whatever `node` the runner's PATH gives `bunx playwright`; mbp3's was
  24.22.1, whose undici was not checked. Node 22 (undici 6.27.0, on this host's
  PATH) has no `setTypeOfService` at all.
- **Fix:** `e2e/agent-testing/playwright.electron.config.ts`, which every
  worker of the Electron suite loads, installs the guard Electron's main
  already uses (`installSocketTypeOfServiceGuard`,
  `apps/desktop/electron/socket-tos-guard.ts`). That makes the call
  best-effort, so a poll that meets a reset connection rejects with
  `fetch failed` and is retried like a refused connection. No wait,
  assertion or timeout changed.
- **Reproduced:** yes, at the fetch level, on this Mac (macOS 27.2, Apple
  silicon). The repository's reset-socket fixture
  (`apps/desktop/tests/fixtures/socket-tos-guard-runtime.ts`, bundled with
  `bun build --target=node`) run under plain Node 24.21.0 (undici 7.29.1):
  `unguarded` died with the uncaught `setTypeOfService EINVAL` (exit 1),
  `guarded` rejected the fetch normally. The spec itself was not made to
  meet a reset connection on purpose.
- **Stress:** 20 runs of each mode under Node 24.21.0:
  `unguarded` 19 of 20 uncaught `setTypeOfService` EINVAL (the 20th lost the
  race and rejected normally); `guarded` 0 of 20 uncaught, 20 of 20 rejected
  as `fetch failed`. The terminal resume spec, whose worker now loads the
  guard, then passed the ×10 stress run recorded in
  [1320](1320-terminal-resume-environment-entry-startup.md#resolution-2026-12-08)
  under this host's Node 22, which only shows the config still loads; it
  does not exercise the guard.
