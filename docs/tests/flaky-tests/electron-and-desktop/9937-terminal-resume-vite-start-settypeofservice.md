# Terminal input resume spec fails with `setTypeOfService EINVAL` while Vite starts (`e2e/agent-testing/terminal-input-resume-electron.spec.ts`)

- **ID:** 9937
- **Status:** open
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
  try/catch when it does. The probe also calls the guarded native setter on
  a separate reset socket so it can verify suppression independently of
  Undici. The [testing guide](../../../development/testing-guide.md#logged-commands-and-failure-artifacts)
  shows how to display the probe's result.

## Worker guard and runtime verification (2026-12-08)

The official macOS arm64 Node 24.22.1 binary reports Undici 7.30.1 via
`node -p process.versions.undici`, matching the
[Node release notes](https://nodejs.org/en/blog/release/v24.22.1/).
The unguarded default-fetch path reproduced on Undici 7.29.1 therefore
does not explain the reported failure on Node 24.22.1. The request and call
stack from that occurrence are still unknown. Keep this case open.

- **Guard:** `e2e/agent-testing/playwright.electron.config.ts` installs the
  socket guard used by Electron main. It keeps the setter best-effort on
  runtimes such as Node 24.21.0 so the fetch rejects normally on a reset.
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
- **Playwright worker coverage:** on macOS arm64, Node 24.21.0 and Undici
  7.29.1, the worker used the Electron config's installed guard and the
  shared loopback reset peer. All 10 fetches reached the TOS setter and
  rejected normally after the reset. Command:
  `mise exec node@24.21.0 -- node node_modules/@playwright/test/cli.js test --config e2e/agent-testing/playwright.electron.config.ts socket-tos-guard-electron.spec.ts --repeat-each=10`.
  Evidence: `output/agent-testing/review-address-socket-worker-fixed/electron/results.json`.
