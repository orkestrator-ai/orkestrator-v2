# Remote waiting tooltip sometimes fails to open after focus

- **ID:** 1655
- **Status:** open
- **Date observed:** 2026-11-01
- **Test:** `remote waiting follows live activity, transport, container and deletion changes` (desktop-chromium).
- **File:** `e2e/MergeReadyShimmer.spec.ts:110`.
- **Original command:** `mise run test:logged -- --name review-browser -- bunx playwright test --config e2e/playwright.config.ts e2e/RemoteMachineTree.spec.ts e2e/MergeReadyShimmer.spec.ts e2e/SidebarDrag.spec.ts e2e/MergedProjectList.spec.ts e2e/ProjectSearchMachines.spec.ts --workers=2`.
- **Failure:** after `row.focus()`, `getByTestId('environment-tooltip-needs-answer')` was absent for the 5000 ms assertion deadline. The preceding row signal and accessible-description assertions passed.
- **Suite result:** 133 passed, one failed in 121.4 s, using two workers across mobile and desktop Chromium.
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.mYCXow/review-browser.log.gz` and the runner's `output/playwright/test-results/MergeReadyShimmer-remote-w-d5942-tainer-and-deletion-changes-desktop-chromium/trace.zip` (browser output is replaced by later runs).
- **Isolated owner:** `mise run test:logged -- --name review-shimmer-final -- bunx playwright test --config e2e/playwright.config.ts e2e/MergeReadyShimmer.spec.ts --workers=2` passed, exit zero in 10.8 s, on both viewport projects.

No tooltip assertion, timeout or skip was relaxed. The isolated run also checks
that an unconfirmed PR description contains no ready-to-merge signal, using a
substring match now that descriptions carry additional PR state. This does not
change the failing focus flow. A delayed mouse-leave or blur cancelling the
hover timer is a possible explanation, but no root cause is established.

The exact original five-spec command subsequently passed all 134 cases in
115.7 s with two workers. The intermittent focus failure remains open because
this run does not establish its cause or a fix.

## Triage note (2026-11-15)

Class A candidate (Playwright's default 5 s assertion / 30 s test deadline expiring on a loaded host). Not changed. The fix would be hang-watchdog defaults in `e2e/playwright.config.ts` (`expect.timeout` and `timeout`), but that config is shared with every group's component browser specs, so it is left for a separate decision rather than changed in a per-group sweep. Not reproduced; the browser suite was not run. Stays `open`.

## Triage note (2026-11-15, after the config change)

Follow-up: the hang-watchdog defaults this note deferred have now landed (`e2e/playwright.config.ts`: `timeout: 120_000`, `expect: { timeout: 30_000 }`), but this case stays `open`: the tooltip never opened after focus, and the recorded hypothesis is a blur or mouse-leave cancelling its timer, which a longer wait does not fix; cause unclear.

## Investigation (2026-12-08)

Checked on base `922113751`. Of the commits that changed the owning spec since
the last note, `705664c03` only added a failure-palette case, and `0237134fd5`
(EL01) replaced the `/remote-machine-tree` fixture this case failed on with
`/remote-environment-rows` over `RepositoryEnvironmentList`, and the disconnect
step now expects the row to leave the list. The tooltip under test is still
`useHoverTooltip` (`apps/web/src/components/ui/hover-tooltip.tsx`), wired to
the row's `onFocus`/`onBlur` and `onMouseEnter`/`onMouseLeave` in
`apps/web/src/components/environments/EnvironmentRow.tsx`; since the case was
recorded the hook only gained a named delay constant (`7303e6010`). No fix for
this symptom is on main.

How it can fail, from the code: focus starts a 500 ms open timer, and any
`hide` (a blur, or a mouse-leave from a pointer the layout moved under) before
it fires cancels it with nothing to restart it; a remount of the row loses
both the timer and the focus. Which of these happened is not known, and in the
current fixture the pointer rests on the `Signal …` buttons above the list.

- `mise run test:logged -- --name flaky-1655-contention -- bun scripts/test-under-contention.ts --core 10 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-1655 e2e/MergeReadyShimmer.spec.ts --repeat-each=10`
  passed (exit 0, 888.8 s, 140 cases, this case ten times per project).

Not reproduced; cause not established. Stays `open`. Needed: a failing trace
on the current fixture showing whether the row blurred, was remounted or
received a mouse-leave between `row.focus()` and the open delay.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The [six-worker Chromium run](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16) used four cores, four repetitions and no retries. Remote waiting passed 8/8 across both layouts.

Still open. A failing trace needs the row identity and focus, blur and pointer events during the tooltip delay to identify what cancelled it.

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The case passed 26 of 26 under load and 16 of 16 with CPU throttling.

**Still open because** the missing tooltip was not reproduced. A recurrence
needs a trace with the row's identity and the focus, blur and pointer events
during the tooltip's delay.
