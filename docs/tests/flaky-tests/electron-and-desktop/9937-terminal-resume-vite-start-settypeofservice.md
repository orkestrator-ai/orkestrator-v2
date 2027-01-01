# Terminal input resume spec fails with `setTypeOfService EINVAL` while Vite starts (`e2e/agent-testing/terminal-input-resume-electron.spec.ts`)

- **ID:** 9937
- **Status:** resolved
- **Date observed:** 2026-11-15
- **Test:** `Electron keeps a lost terminal write fenced until Resume, without restarting the PTY`
- **File:** `e2e/agent-testing/terminal-input-resume-electron.spec.ts:108`
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=7062-mac-b-electron mise run test:logged -- --name agent-electron -- mise run test:agent:electron`
  on Mac B's own display (to-do 7062 (retired), branch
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
- **Evidence:** `output/agent-testing/7062-mac-b-electron/electron/` in that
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
  try/catch when it does. The probe also calls the guarded native setter on
  a separate reset socket so it can verify suppression independently of
  Undici. The [testing guide](../../../development/testing-guide.md#logged-commands-and-failure-artifacts)
  shows how to display the probe's result.

## Resolution (2026-12-08)

- **Root cause:** the Playwright worker polls Vite with `fetch`. On macOS,
  undici can call `setTypeOfService` after the peer has reset the socket.
  The native setter throws `EINVAL` inside undici's socket event handler,
  outside the promise the polling code catches. A loopback reset reproduced
  the recorded exception and identified undici's `writeH1` on the stack.
  The specific request from the original failure was not captured.
- **Fix:** commit `4989a8f862` installs the socket guard used by Electron
  main in `e2e/agent-testing/playwright.electron.config.ts`. It keeps the
  setter best-effort so the fetch rejects normally after a reset and the poll
  can retry.
- **Reproduced:** on macOS arm64, the official binary for the failure's Node
  version reports Undici 7.30.1 via `node -p process.versions.undici`,
  matching the [Node release notes](https://nodejs.org/en/blog/release/v24.22.1/).
  The reset-socket fixture under that runtime reproduced uncaught
  `setTypeOfService EINVAL` in 10 of 10 unguarded runs. In all 10 guarded
  runs the native setter still threw and the fetch rejected normally.
  Evidence: `output/address-findings-runtime/node-24-22-1-reset-results.json`.
  The same probe under Node 24.21.0 with Undici 7.29.1 reproduced 19 of 20
  unguarded failures and 20 of 20 normal guarded rejections.
- **Playwright worker coverage:** the Electron config installed the guard
  in the actual worker. The regression forced the loopback reset before
  delegating to the installed setter and asserted the fetch rejected
  normally. It passed 10 of 10 under each Node version via
  `node node_modules/@playwright/test/cli.js test --config e2e/agent-testing/playwright.electron.config.ts socket-tos-guard-electron.spec.ts --repeat-each=10`.
  Evidence: `output/agent-testing/review-address-socket-worker-24-22-1/electron/results.json`
  and `output/agent-testing/review-address-socket-worker-24-21-0/electron/results.json`.
