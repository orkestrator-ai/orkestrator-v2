# Image brief test: sidebar project row absent after reload

- **ID:** 10142
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Test:** `an image brief drains after enqueue acknowledgement and fallback failure while inactive`
- **Owning file:** `e2e/agent-testing/design-canvas.spec.ts` (the first `select(env)`
  after `page.reload()`, line 683), through `ensureProjectExpanded` in
  `e2e/agent-testing/sidebar-project.ts:17`.
- **Base:** `922113751` (`main`), branch `20261208-004236-320feaa13e4c` with
  this sweep's spec changes (they do not touch this step).
- **Host:** Linux (omarchy-hp, 12 cores), headless, credential-free; other
  worktrees' suites were running (load average 18.9, 29.7 and 28.0 over 1, 5
  and 15 minutes, read about 15 minutes after this run).
- **Command:** `ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name design-isolated-N -- mise run test:agent:design:isolated --no-agent-credentials --no-host-seed --agent-platforms codex`
  (run 5 of this sweep, one worker, a fresh disposable profile).

## Failure

`expect(locator).toBeVisible() failed` for
`getByRole('button', { name: 'Expand project origin' }).or(getByRole('button', { name: 'Collapse project origin' }))`
after 30 s (`element(s) not found`): after the reload, the sidebar showed no
row for the fixture project within the helper's 30 s. The suite reported
1 failed and 4 passed in 5.3 min. The test's trace passed the 64 MiB
sanitization limit and was removed at teardown, so only the error text was
kept.

## Reruns

The complete unchanged owner passed this test in the same sweep's runs 2, 4
and 6 with the same command (run 4: all five tests, exit 0, 214.2 s). The
cause is unconfirmed: the step waits for the sidebar to hydrate the project
list after a reload, and the host was loaded, but no measurement shows where
the 30 s went. Nothing was changed.

## Reproduction (2026-12-11)

- **Base:** `69d101351` (`main`), branch
  `sidebar-project-reload-cc5cc1f13c0e-r1`, no other change.
- **Host:** Linux (omarchy-hp, 12 cores), headless, credential-free; load
  average about 4 at the start, under 1 in the 15-minute figure.
- **Profile:** one isolated profile,
  `ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run dev:test --profile flaky-10142-cc5c --fixture --headless --no-agent-credentials --no-host-seed --agent-platforms codex`,
  stopped and started again (`dev:stop`, then the same `dev:test`) before
  each "cold" batch below.
- **Command:** `ORKESTRATOR_HOST_REACHABILITY_CHECK=off ORKESTRATOR_AGENT_TEST_PROFILE=flaky-10142-cc5c ORKESTRATOR_AGENT_TEST_RUN_ID=<id> bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/design-canvas.spec.ts -g "image brief drains" --repeat-each <n> --workers 1 --reporter line`
  (the first batch through `mise run test:logged`).

| Batch | Profile | Spec | Runs | Failed |
| --- | --- | --- | --- | --- |
| 1 | freshly started | unchanged | 3 | 2, both this case: no `origin` project button after the reload |
| 2 | warm (same start) | request logging added | 2 | 0 |
| 3 | warm | request and console logging | 5 | 0 |
| 4 | restarted | request and console logging | 3 | 2: run 1 at the tab-dispatch poll (line 724), run 3 this case |
| 5 | restarted | plus module-route failure logging | 3 | 0 |
| 6 | restarted, typecheck running beside it | plus module-route failure logging | 3 | 0 |

Batch 1's failures showed the sidebar on `Loading projects` and the title bar
on `Checking Docker…` for the full 30 s. The backend logged no slow command,
so the reads were not slow on the backend. Batch 4's failing reload logged, in
the page, `Failed to load resource: net::ERR_FAILED` and then
`[web.startup] renderer.load-failed … Failed to fetch dynamically imported
module: …/src/renderer-entry.tsx` about 20 s after the reload began. No page
request was still pending when the step gave up. Its run 1 failed the same way
one step later: Vite's log has `Failed to fetch dynamically imported module:
…/src/components/native-agent/index.ts` (`lazy-view.failed`), so the design
agent tab never mounted and never dispatched.

## Resolution (2026-12-11)

- **Root cause:** the browser suite fetches the renderer's scripts and styles
  in the test process (`fetchModulesOutsideChromium` in
  `e2e/agent-testing/browser-test.ts`, flake 2340) with `route.fetch`. Given
  no `timeout`, `route.fetch` uses the browser context's default timeout,
  which Playwright's fixture sets from `actionTimeout` (`actionTimeout || 0`;
  checked in Playwright 1.65.1's own source). `design-canvas.spec.ts` sets
  `actionTimeout: 15_000`, so any module Vite took longer than 15 s to serve
  (a cold dev server's first transforms, or a loaded host) was aborted. The
  page saw `net::ERR_FAILED`. A failed dynamic import is not tried again, so
  the code behind it never ran: in batch 4 the renderer entry after the
  reload, so no project button ever rendered. Batch 1 did not log module
  failures. Its shell rendered, but its project and Docker reads never
  finished, which fits a module behind those reads failing the same way.
  Specs that leave `actionTimeout` unset had no module-fetch timeout, so they
  were never exposed to this.
- **Proof:** a loopback page whose module takes 2 s, in a context whose default
  timeout is 1 s, with the suite's module route installed: before the fix the
  route logged `TimeoutError: … Timeout 1000ms exceeded` and the page saw
  `/slow.js net::ERR_FAILED` (module not run). After it, the module ran and no
  request failed.
- **Fix:** the default browser fixture installs the module route with an
  explicit `timeout: 0` for `route.fetch`. This lets a slow module outlast the
  fixture's action timeout. Direct installations inherit their context's
  timeout, including in the Electron relayed-events spec.
  `browser-test.test.ts` covers both installation paths. The case's assertions
  and 120 s test timeout still bound the wait.
- **Other specs:** the module route serves every spec that imports `test`
  from `./browser-test`. The change alters behaviour only where a spec sets
  `actionTimeout`: `design-canvas`, `graph-designer`,
  `graph-designer-editing`, `graph-designer-mock`, `graph-run-view` and
  `web-annotations-gateway` (all `15_000`).
- **Verification:** with the original module-route fix, all six sequential
  repeats of the brief test passed in one batch on a freshly restarted profile
  with `mise run lint` then `mise run typecheck` running beside it
  (`mise run test:logged -- --name brief-fixed -- bunx playwright test … --repeat-each 6 --workers 1`,
  exit 0, 591.6 s).
- **Affected specs:** on the same profile after the stress batch, one run of
  all six `actionTimeout` specs together (`--workers 1`) passed 13, skipped 9
  and failed 4, with no module load failing (no `net::ERR_FAILED` or failed
  dynamic import in the output or Vite's log). Each failing owner was then
  run alone with the fix:
  - `design-canvas.spec.ts` (`real gateway saves a design …`: a
    `page.request.post` invoke ran to the test timeout, see
    [0380](0380-design-text-fallback-pane-persistence.md); `private canvases
    survive reload …`: test timeout inside `ensureProjectExpanded`'s toggle,
    see [9868](9868-private-design-open-after-rename.md))
    passed the whole file (exit 0, 174.6 s).
  - `graph-designer.spec.ts` (`Graphs designer shows built-ins, imports JSON
    and pins diagnostics`: clicking the `review` node timed out at 15 s
    because another node or the canvas pane took the pointer) failed that
    one test once more, then passed 2 of 2 twice. Without the fix it passed
    2 of 2 once. It is not a module failure and is not recorded here.
    Seen again on 2026-12-31 on branch `test-process-cleanup-da2de7ceb3c5-r1`,
    which changes no graph or `e2e/` code: in the isolated browser suite the same
    click timed out at `24846cacc` and `5c7782f5a` and passed at `5ab8a5cd8`.
    The last two commits differ only in a Cursor bridge unit test.
