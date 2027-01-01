# Local gateway renderer misses its profile title after Vite rejects optimized dependencies

- **ID:** 10160
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Branch base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`
- **Test:** `a local window on the gateway transport shows terminal output and recovers`
- **File:** `e2e/agent-testing/local-gateway-transport-electron.spec.ts:996`
- **Original command:** `mise run test:logged -- --name address-agent-electron -- mise run test:agent:electron`, one Playwright worker. The suite reported 73 passed, 4 failed, 11 skipped and 8 did not run in 742.1 seconds.
- **Failure:** The renderer kept the static title `Orkestrator AI` for the 60-second startup deadline. Its diagnostics recorded HTTP 504 `Outdated Optimize Dep` on renderer resource loads before the title assertion.
- **Owning file rerun:** `ORKESTRATOR_AGENT_TEST_RUN_ID=startup-review-2002-gateway-owner mise run test:logged -- --name address-gateway-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/local-gateway-transport-electron.spec.ts`, one worker, passed all three tests in 121.2 seconds.
- **Evidence:** `output/agent-testing/electron-smoke/electron/results.json` and its renderer diagnostics, and `output/agent-testing/startup-review-2002-gateway-owner/electron/results.json`.

The failed responses establish that the renderer could not load the optimized
modules. Other startup-title failures are tracked in
[0470](0470-electron-launch-title-timeout-under-load.md).

## Resolution (2026-12-11)

Investigated on a 16-core machine (Linux, Electron under `xvfb-run`) against main at
`69d1013513d1fd6336385285997d3119fe7fec19`. The original run recorded a
profile-title timeout and 504 responses. Its artifacts were no longer on
disk during the investigation, and whether another server was running
alongside it is unknown. Vite can also return the same 504 for stale
optimizer hashes during its own optimization, so the original trigger
remains unconfirmed.

- **Reproduced mechanism:** Vite dev servers started in `apps/web` shared one
  optimized-dependency cache, `apps/web/node_modules/.vite/deps`. Vite keys
  that cache on a config hash that includes `NODE_ENV`. The spec's Vite
  (`local-gateway-transport-stack.ts`) inherits the runner's environment,
  which in a pipeline or build shell carries `NODE_ENV=production`; a
  `dev:test` profile's Vite deletes `NODE_ENV=production`
  (`rendererDevServerEnv`), and a developer shell has none. When a server
  with the other hash starts in the same checkout, it logs `Re-optimizing
  dependencies because vite config has changed` and commits a new deps
  directory over the shared one. The spec's running server still holds its
  own metadata, cannot see the change, and answers the module requests it
  can no longer satisfy with 504 `Outdated Optimize Dep`. It never sends the
  page a reload (it only does that for its own re-optimizations), so the
  window stays on the static `Orkestrator AI` title, and every later page
  load from that server fails the same way.
- **Fix:** `apps/web/vite.config.ts` takes `cacheDir` from
  `ORKESTRATOR_VITE_CACHE_DIR` when it is set, and `startTransportStack`
  sets it to a `vite-cache` directory inside the spec's temporary root, so
  the spec's renderer server owns its optimized dependencies and no other
  server can replace them. The directory is removed with the root. The
  cache starts cold; Vite's startup scan found all 67 dependencies before
  the first page load (no runtime discovery, so no in-process reload), and
  bundling took about 2 s. The transport regression spec checks that Vite
  writes its optimizer metadata under the scenario's private root.
- **Not changed:** the other Electron specs that start their own Vite in
  `apps/web` (`artifact-host`, `connection-outage`, `design-canvas`,
  `electron-main`, `pull-request-pane`, `relayed-events`,
  `renderer-log-boundary`, `service-preview*`, `terminal-input-resume`,
  `web-annotations`, `multi-node-window`, `scope-proof`) still shared the
  cache at that point. [0470](0470-electron-launch-title-timeout-under-load.md)
  later isolated the artifact host, independent-window and terminal-resume
  servers. Since 2026-12-30 every server that a spec listed here starts has its own cache
  ([2399](../previews-annotations-and-gateway/2399-service-preview-startup-title-timeout.md)).

### Reproduction (2026-12-11)

Scripts were run from the worktree's git-ignored `output/repro-10160/`.

1. **Two Vite servers, browser only.** Server A started like the spec's
   (`bun run dev` in `apps/web`, `NODE_ENV=production`, shared cache); a
   fresh headless Chromium context loaded A's page while a server B started
   in `apps/web` with `NODE_ENV` alternating between unset and
   `production`, so each B found the cache's hash stale and re-committed it.
   - Shared cache: 6 of 6 rounds got 504 `Outdated Optimize Dep` from A
     (56 responses, for example `zustand_vanilla.js`,
     `@radix-ui_react-tooltip.js`); after the first, every load of A failed.
   - A with `ORKESTRATOR_VITE_CACHE_DIR` set to a private directory: 0 of 6
     rounds, 0 responses.
   - Control, every B with A's `NODE_ENV=production` (same hash, so B reuses
     the cache): 0 of 4 rounds.
2. **The real Electron spec beside such a B loop**:
   `ORKESTRATOR_AGENT_TEST_RUN_ID=<id> xvfb-run -a env ORKESTRATOR_HOST_REACHABILITY_CHECK=off bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/local-gateway-transport-electron.spec.ts -g "gateway transport shows"`,
   with a loop starting a Vite in `apps/web` every ~7 s with alternating
   `NODE_ENV` for the length of the run.
   - Without the fix: 1 of 1 run failed with title `Orkestrator AI`,
     expected `Orkestrator AI — DEV [electron-transport-gateway]`, and
     `Failed to load resource: the server responded with a status of 504 (Outdated Optimize Dep)`
     in the renderer diagnostics.
   - With the fix: 5 runs (the loop committed the shared cache 7 to 16
     times during each), 0 `Outdated Optimize Dep` lines in any run's
     diagnostics, and the renderer reached its profile title every time.
     4 passed. Run 2 failed later in the test, after the window had
     started: `expect(received).toContain("BACK-ACTIVE-42")` at
     `local-gateway-transport-electron.spec.ts:794`, where the rendered
     terminal after the reload showed the tail of the 200,000-line burst.
     That is a different check, seen only under the extra load of this
     artificial loop and in none of the plain runs below; it is not this
     case and is recorded here only as an observation.
3. **The owning file as the ticket's check runs it, with the fix**:
   `xvfb-run -a env ORKESTRATOR_HOST_REACHABILITY_CHECK=off bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/local-gateway-transport-electron.spec.ts`,
   three consecutive runs: 3 passed each (3.6, 3.7 and 3.3 minutes; host
   load average about 47 on 16 cores from other work).

An idle probe Vite this investigation started in `apps/web` (with
`NODE_ENV=production`, the spec's hash, so it reused the cache rather than
rewriting it) stayed up through the runs above and was stopped afterwards.

A first run before `apps/backend/dist` and `apps/web/dist` were built
failed the gateway test's `file:` window step with `apps/backend/dist/main.js
is missing`; that is setup, not this flake, and the runs above followed the
builds.
