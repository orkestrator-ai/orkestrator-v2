# Component browser failures during parallel validation

- **ID:** 0382
- **Status:** open
- **Date observed:** 2026-10-18
- **Original command:** `ORKESTRATOR_E2E_PORT=49295 ORKESTRATOR_PUBLIC_E2E_PORT=49296 mise run test:logged -- --name merge-browser-isolated-ports -- mise run test:browser`. Separate ports avoided another checkout's existing fixture server.
- **Workers:** nine Playwright workers alongside the full non-iOS suite, isolated browser validation and other worktrees.
- **Suite counts:** 303 passed, 80 skipped and 49 failed across 432 cases (906.4 seconds logged).
- **Failure evidence:** `orkestrator-test-run.SRa0G8/merge-browser-isolated-ports.log.gz` below the host temporary directory.
- **Owning-file rerun:** `ORKESTRATOR_E2E_PORT=49295 mise run test:logged -- --name merge-15f6cd-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentUsage.spec.ts e2e/BackgroundTaskOutcome.spec.ts e2e/ClaudeInteractions.spec.ts e2e/ConnectionsSettings.spec.ts e2e/CoordinatorPaneTree.spec.ts e2e/DesignCanvas.spec.ts e2e/DesignHistoryLayout.spec.ts e2e/DiffViewerMobile.spec.ts e2e/EnvironmentSettingsDrawer.spec.ts e2e/FullscreenSettingsLayout.spec.ts e2e/GitHubCliSetup.spec.ts e2e/GlobalSettings.spec.ts e2e/GlobalStyles.spec.ts e2e/MonacoRuntime.spec.ts e2e/MultiReviewFlow.spec.ts e2e/NativeHeldSend.spec.ts e2e/OpenCodePipelineTranscript.spec.ts e2e/PaneBreakpoint.spec.ts e2e/PlanUsage.spec.ts e2e/ReviewValidationOutput.spec.ts e2e/TerminalCornerToolbar.spec.ts --workers=1` passed all 21 unchanged owning files, exit 0, in 428.8 seconds (236 cases selected, including skips). Passing raw logs were deleted by the runner; its result is in `orkestrator-test-run.WzmeyL/summary.json`.
- **Assessment:** confirmed intermittent failures. The failures span navigation, startup, layout and interaction deadlines; shared-host contention remains a hypothesis. No implementation, timeout, assertion or skip was changed to make the rerun pass. The public-site production smoke suite passed separately.
- **Related existing cases:** [0173](0173-diff-viewer-parallel-monaco-startup.md), [0174](../design-canvas-and-artifacts/0174-design-canvas-parallel-browser-timeout.md), [0278](0278-environment-settings-drawer-browser-timeout.md), [0254](../coordinator-and-multi-review/0254-multi-review-flow-goto-timeout-under-load.md), [0351](0351-pane-breakpoint-parallel-startup.md). Their corresponding owners are included in the same rerun. This record preserves the additional owners from this one cross-suite observation.

## Failures in the original run

| Project | Owner | Test | Reported failure |
| --- | --- | --- | --- |
| mobile-chromium | e2e/DiffViewerMobile.spec.ts:38 | the diff header fits a phone and the editor uses the full width | Error: expect(locator).toBeVisible() failed; Expected: visible; Error: element(s) not found |
| mobile-chromium | e2e/DesignCanvas.spec.ts:9 | canvas edits, script isolation, missed events, conflict and reload | Test timeout of 30000ms exceeded.; Error: page.goto: Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/DesignHistoryLayout.spec.ts:7 | unbroken undo and redo labels wrap within the history pane | Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/DiffViewerMobile.spec.ts:111 | the new file state renders accessibly on a phone | Error: expect(locator).toBeVisible() failed; Expected: visible; Error: element(s) not found |
| mobile-chromium | e2e/DiffViewerMobile.spec.ts:111 | the deleted file state renders accessibly on a phone | Test timeout of 30000ms exceeded.; Error: expect(locator).toBeVisible() failed; Expected: visible |
| mobile-chromium | e2e/EnvironmentSettingsDrawer.spec.ts:9 | environment settings opened from the projects drawer are usable on a phone | Test timeout of 30000ms exceeded.; Error: expect(locator).toBeVisible() failed; Expected: visible |
| mobile-chromium | e2e/EnvironmentSettingsDrawer.spec.ts:46 | closing drawer-opened settings with the keyboard returns focus to the drawer trigger | Test timeout of 30000ms exceeded.; Error: expect(locator).toBeVisible() failed; Expected: visible |
| mobile-chromium | e2e/GitHubCliSetup.spec.ts:3 | GitHub setup retries status and polling failures and rehydrates after reload | Test timeout of 30000ms exceeded.; Error: expect(locator).toHaveText(expected) failed; Expected: "Poll temporarily unavailable" |
| mobile-chromium | e2e/GitHubCliSetup.spec.ts:26 | GitHub setup recovers completion while unmounted | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/GlobalSettings.spec.ts:3 | Claude background limit persists across reload and clears when reset to default | Test timeout of 30000ms exceeded.; Error: locator.click: Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/MultiReviewFlow.spec.ts:477 | a retained clean-review PR notice reflects the current ready snapshot after reload | Test timeout of 30000ms exceeded.; Error: page.goto: Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/MultiReviewFlow.spec.ts:477 | a retained clean-review PR notice reflects the current interactive snapshot after reload | Test timeout of 30000ms exceeded.; Error: page.goto: Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/MultiReviewFlow.spec.ts:477 | a retained clean-review PR notice reflects the current reviewing snapshot after reload | Test timeout of 30000ms exceeded.; Error: page.goto: Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/MultiReviewFlow.spec.ts:477 | a retained clean-review PR notice reflects the current consolidating snapshot after reload | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/NativeHeldSend.spec.ts:3 | a device code survives browser-open failure, environment switching and renderer reload without another login | Test timeout of 30000ms exceeded.; Error: locator.click: Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/NativeHeldSend.spec.ts:23 | a held send survives switching environments, dispatches once on return and stays settled after reload | Test timeout of 30000ms exceeded.; Error: expect(locator).toBeEmpty() failed; Expected: empty |
| mobile-chromium | e2e/PaneBreakpoint.spec.ts:98 | split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, appendChild fallback) | Error: expect(locator).toHaveCount(expected) failed; Expected: 1; Received: 0 |
| mobile-chromium | e2e/NativeHeldSend.spec.ts:43 | a held send refused by authentication retains its text and unsent feedback across remount | Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/PaneBreakpoint.spec.ts:98 | split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, moveBefore) | Error: expect(locator).toHaveCount(expected) failed; Expected: 1; Received: 0 |
| mobile-chromium | e2e/OpenCodePipelineTranscript.spec.ts:34 | OpenCode pipeline/reviewer envelopes render as thinking and timed tool rows after backend normalization | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/PaneBreakpoint.spec.ts:98 | split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, moveBefore) | Error: expect(locator).toBeVisible() failed; Expected: visible; Error: element(s) not found |
| mobile-chromium | e2e/PlanUsage.spec.ts:3 | stale platform and account quotas retain their timestamp and explanation after reload | Test timeout of 30000ms exceeded.; Error: expect(locator).toHaveCount(expected) failed; Expected: 0 |
| mobile-chromium | e2e/ReviewValidationOutput.spec.ts:286 | mobile queued status and stop control fit together at 320px after reload | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| mobile-chromium | e2e/ReviewValidationOutput.spec.ts:286 | mobile queued status and stop control fit together at 390px after reload | Test timeout of 30000ms exceeded.; Error: expect(locator).toHaveText(expected) failed; Expected: "waiting for capacity" |
| mobile-chromium | e2e/TerminalCornerToolbar.spec.ts:72 | touch history is visible and opens on tap at phone and tablet widths | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/AgentUsage.spec.ts:38 | subagent compact usage fits alongside the header and remains accessible after reload | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/AgentUsage.spec.ts:38 | task-group compact usage fits alongside the header and remains accessible after reload | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/BackgroundTaskOutcome.spec.ts:47 | Bash Stop reveals without moving the activity slot or card | Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/ClaudeInteractions.spec.ts:44 | Claude url card rehydrates after an inactive environment and reload, then answers and cancels | Test timeout of 30000ms exceeded.; Error: apiRequestContext.post: Target page, context or browser has been closed |
| desktop-chromium | e2e/ClaudeInteractions.spec.ts:100 | a paused Claude question stays paused across a reload, then resumes and answers | Test timeout of 30000ms exceeded.; Error: expect(locator).toBeVisible() failed; Expected: visible |
| desktop-chromium | e2e/ConnectionsSettings.spec.ts:39 | rename accepts the Unicode nickname boundary through typing | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/ConnectionsSettings.spec.ts:39 | rename accepts the Unicode nickname boundary through paste | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/CoordinatorPaneTree.spec.ts:82 | sortable tab exposes its accessibility attributes and pointer listener | Test timeout of 30000ms exceeded.; Error: page.goto: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/CoordinatorPaneTree.spec.ts:94 | keyboard focus routes Find and Escape between restored native composers | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/DesignHistoryLayout.spec.ts:7 | unbroken undo and redo labels wrap within the history pane | Test timeout of 30000ms exceeded.; Error: page.goto: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/DesignCanvas.spec.ts:9 | canvas edits, script isolation, missed events, conflict and reload | Test timeout of 30000ms exceeded.; Error: page.goto: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/DiffViewerMobile.spec.ts:126 | the mounted diff switches exactly at the mobile breakpoint | Error: expect(locator).toBeVisible() failed; Expected: visible; Error: element(s) not found |
| desktop-chromium | e2e/DiffViewerMobile.spec.ts:154 | the desktop diff keeps its mode controls and full-ref tooltip | Error: expect(locator).toBeVisible() failed; Expected: visible; Error: element(s) not found |
| desktop-chromium | e2e/FullscreenSettingsLayout.spec.ts:53 | desktop settings sections › a deep-linked last section is visible on mount, reload and a repeated request | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/GitHubCliSetup.spec.ts:3 | GitHub setup retries status and polling failures and rehydrates after reload | Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/GlobalSettings.spec.ts:3 | Claude background limit persists across reload and clears when reset to default | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/GlobalStyles.spec.ts:136 | message actions use viewport and input capability instead of width alone | Test timeout of 30000ms exceeded.; Error: browserContext.close: Target page, context or browser has been closed |
| desktop-chromium | e2e/MonacoRuntime.spec.ts:3 | real Monaco defaults and every Vite worker route initialize in Chromium | Error: expect(locator).toBeVisible() failed; Expected: visible; Error: element(s) not found |
| desktop-chromium | e2e/MultiReviewFlow.spec.ts:197 | fits the 32-reviewer maximum and zooms within bounds | Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/MultiReviewFlow.spec.ts:477 | a retained clean-review PR notice reflects the current ready snapshot after reload | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/MultiReviewFlow.spec.ts:477 | a retained clean-review PR notice reflects the current interactive snapshot after reload | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/MultiReviewFlow.spec.ts:477 | a retained clean-review PR notice reflects the current reviewing snapshot after reload | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/MultiReviewFlow.spec.ts:477 | a retained clean-review PR notice reflects the current consolidating snapshot after reload | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |
| desktop-chromium | e2e/OpenCodePipelineTranscript.spec.ts:34 | OpenCode pipeline/reviewer envelopes render as thinking and timed tool rows after backend normalization | Test timeout of 30000ms exceeded.; Error: page.reload: Test timeout of 30000ms exceeded. |

## Transcript-paging main merge — 2026-10-18

The default-port browser run refused another checkout's fixture server. The retry, `ORKESTRATOR_E2E_PORT=50649 ORKESTRATOR_PUBLIC_E2E_PORT=50650 mise run test:logged -- --name merge-browser-ports -- mise run test:browser`, used nine workers and repeated navigation, startup and Monaco failures. It was interrupted to reduce concurrency; it has no complete suite count. Evidence: `orkestrator-test-run.xz2YKV/merge-browser-ports.log.gz` below the host temporary directory.

`ORKESTRATOR_E2E_PORT=50649 mise run test:logged -- --name merge-component-browser-two-workers -- bunx playwright test --config e2e/playwright.config.ts --workers=2` completed: 357 passed, 80 skipped and three failed across 440 cases (957.8 s). DesignCanvas and DiffViewerMobile recurred; the new transcript-paging observation is recorded in 0483. Evidence: `orkestrator-test-run.5S9NY7/merge-component-browser-two-workers.log.gz`.

Each original failing owner was then run individually, unchanged, using `ORKESTRATOR_E2E_PORT=50649 mise run test:logged -- --name merge-browser-owner-<name> -- bunx playwright test --config e2e/playwright.config.ts e2e/<name>.spec.ts --workers=1 --output output/playwright/merge-browser-owners/<name>`. All passed: AddProjectDialog (29.9 s), AgentModelPicker (26.0 s), AgentUsage (107.7 s), BackgroundTaskOutcome (183.3 s), ClaudeInteractions (42.0 s), DesignCanvas (62.1 s), DiffViewerMobile (38.6 s), EnvironmentSettingsDrawer (8.4 s), FullscreenSettingsLayout (14.8 s), and GitHubCliSetup (28.0 s). Public-site production smoke passed separately. No implementation, assertion, timeout or skip changed; shared-host contention remains a hypothesis.

## Electron preview main merge — 2026-10-18

`ORKESTRATOR_E2E_PORT=49321 ORKESTRATOR_PUBLIC_E2E_PORT=49322 mise run test:logged -- --name merge-browser-free-ports -- mise run test:browser` reported 304 passed, 80 skipped and 48 failed with nine workers (exit 1, 882.4 seconds), alongside full-suite and isolated-stack validation and other worktrees. The default-port attempt first refused another checkout's server; neither that server nor its processes were stopped.

Owning-file rerun: `ORKESTRATOR_E2E_PORT=49321 mise run test:logged -- --name merge-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/AddProjectDialog.spec.ts e2e/AgentUsage.spec.ts e2e/BackgroundTaskOutcome.spec.ts e2e/CoordinatorPaneTree.spec.ts e2e/DesignCanvas.spec.ts e2e/DesignHistoryLayout.spec.ts e2e/DiffViewerMobile.spec.ts e2e/EnvironmentSettingsDrawer.spec.ts e2e/FullscreenSettingsLayout.spec.ts e2e/GitHubCliSetup.spec.ts e2e/GlobalSettings.spec.ts e2e/GlobalStyles.spec.ts e2e/MultiReviewFlow.spec.ts e2e/NativeHeldSend.spec.ts e2e/OpenCodePipelineTranscript.spec.ts e2e/PaneBreakpoint.spec.ts e2e/PlanUsage.spec.ts e2e/ReviewValidationOutput.spec.ts e2e/TerminalCornerToolbar.spec.ts --workers=1` reported 165 passed, 32 skipped and one failed (exit 1, 471.0 seconds). All 18 other unchanged owners passed. Only `DiffViewerMobile.spec.ts` still failed, at the mobile header's missing `.monaco-diff-editor`; this occurrence does not independently establish a flake for that owner. The other owner passes confirm intermittent aggregate failures. No assertion, timeout, skip or implementation changed.

Evidence: `orkestrator-test-run.PP3VWQ/merge-browser-free-ports.log.gz` and `orkestrator-test-run.ZidvSF/merge-browser-owners.log.gz` below the host temporary directory. Public-client unit tests passed all 41 cases; the separate production public-site smoke passed all eight cases (exit 0, 28.9 seconds).

The credential-free real-stack run `mise run test:logged -- --name merge-realstack -- mise run test:agent:browser:isolated` used profile `qa-browser-285a7771-f50`. It failed the signed-out Codex recovery sign-in-button check and the persisted diff-baseline title check, then reached its 900-second suite deadline during terminal-input recovery (exit 1, 927.5 seconds including setup and cleanup). Its supervisor stopped and reset the disposable profile. Evidence: `orkestrator-test-run.cYrctL/merge-realstack.log.gz`. Neither owning file was rerun for this observation, so these remain unresolved validation limitations, not new flake classifications. Electron, Docker and iOS scenario suites were omitted because the incoming merge did not change those product areas.

The full non-iOS cold aggregate exited 1 in 1318.3 seconds with workspace, root and bridge failures (`orkestrator-test-run.ItrRrn/`). A subsequent standalone desktop build passed in 35.5 seconds after overlapping build writers had finished. The warm aggregate completed in 320.7 seconds with workspace, bridges and protocol passing; its sole failure was the subsequently corrected flake-index link described in [0178](../agent-bridges/0178-pi-vendor-runtime-aggregate-timeout.md). No product code or test assertions were changed during conflict resolution.

## Design live-cycle second main merge — 2026-10-18

- **Original command:** `mise run test:logged -- --name merge-browser -- mise run test:browser`, merging `origin/main` at `c85ab60a` into pre-merge HEAD `0ee3569b`.
- **Workers:** nine Playwright workers alongside full non-iOS validation, isolated real-stack browser validation, and other worktrees on the shared macOS host.
- **Aggregate result:** 326 passed, 80 skipped and 26 failed across 432 cases; exit 1, 726.6 seconds logged. The failures were missing/hidden UI, unmet counts or accessible names, and navigation/test deadlines. No component implementation changed in conflict resolution.
- **Evidence:** `orkestrator-test-run.IQUMgq/merge-browser.log.gz` below the host temporary directory. The failed assertions and their traces are retained there and under `output/playwright/`.
- **Owning-file commands:** each file below was run in its own separate invocation: `ORKESTRATOR_E2E_PORT=<unused-loopback-port> mise run test:logged -- --name merge-owner-<owner> -- bunx playwright test --config e2e/playwright.config.ts <file> --workers=1`. The two final reruns used names `merge-post-suite-diffviewermobile` and `merge-post-suite-designcanvas` after the aggregate finished.
- **Assessment:** every unchanged owning file eventually passed alone. The first DiffViewer rerun failed one case (77.4 seconds logged), and the first DesignCanvas rerun failed both viewport cases (87.6 seconds logged, with an EPIPE diagnostic). Those first reruns do not independently establish a flake; the later unchanged post-aggregate passes below do. Shared-host contention remains a hypothesis. No implementation, assertion, timeout or skip was changed.

### Owning-file results

All final results below exited 0; times include wrapper overhead.

| Owning file | Final seconds | Initial rerun |
| --- | --- | --- |
| `e2e/DiffViewerMobile.spec.ts` | 16.6 | failed; post-aggregate rerun passed |
| `e2e/DesignCanvas.spec.ts` | 18.4 | failed; post-aggregate rerun passed |
| `e2e/PaneBreakpoint.spec.ts` | 95.4 | passed |
| `e2e/TerminalCornerToolbar.spec.ts` | 53.3 | passed |
| `e2e/AgentUsage.spec.ts` | 71.2 | passed |
| `e2e/CloseRetention.spec.ts` | 118.0 | passed |
| `e2e/DesignHistoryLayout.spec.ts` | 21.8 | passed |
| `e2e/GlobalSettings.spec.ts` | 21.5 | passed |
| `e2e/GlobalStyles.spec.ts` | 27.3 | passed |
| `e2e/MultiReviewFlow.spec.ts` | 131.9 | passed |
| `e2e/NativeHeldSend.spec.ts` | 16.7 | passed |
| `e2e/OpenCodePipelineTranscript.spec.ts` | 8.2 | passed |
| `e2e/PlanUsage.spec.ts` | 6.4 | passed |
| `e2e/TerminalLinks.spec.ts` | 14.9 | passed |

### Failures in the aggregate

| Project | File | Test |
| --- | --- | --- |
| mobile-chromium | `e2e/DiffViewerMobile.spec.ts:38:1` | the diff header fits a phone and the editor uses the full width |
| mobile-chromium | `e2e/DesignCanvas.spec.ts:9:1` | canvas edits, script isolation, missed events, conflict and reload |
| mobile-chromium | `e2e/PaneBreakpoint.spec.ts:98:5` | split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, moveBefore) |
| mobile-chromium | `e2e/PaneBreakpoint.spec.ts:98:5` | split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, appendChild fallback) |
| mobile-chromium | `e2e/PaneBreakpoint.spec.ts:98:5` | split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, moveBefore) |
| mobile-chromium | `e2e/PaneBreakpoint.spec.ts:98:5` | split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, appendChild fallback) |
| mobile-chromium | `e2e/TerminalCornerToolbar.spec.ts:72:1` | touch history is visible and opens on tap at phone and tablet widths |
| desktop-chromium | `e2e/AgentUsage.spec.ts:38:3` | subagent compact usage fits alongside the header and remains accessible after reload |
| desktop-chromium | `e2e/AgentUsage.spec.ts:38:3` | task-group compact usage fits alongside the header and remains accessible after reload |
| desktop-chromium | `e2e/CloseRetention.spec.ts:264:3` | closing a Cursor tab keeps the conversation; resume restores it and the next prompt continues it |
| desktop-chromium | `e2e/DesignHistoryLayout.spec.ts:7:1` | unbroken undo and redo labels wrap within the history pane |
| desktop-chromium | `e2e/DiffViewerMobile.spec.ts:126:1` | the mounted diff switches exactly at the mobile breakpoint |
| desktop-chromium | `e2e/DesignCanvas.spec.ts:9:1` | canvas edits, script isolation, missed events, conflict and reload |
| desktop-chromium | `e2e/DiffViewerMobile.spec.ts:154:1` | the desktop diff keeps its mode controls and full-ref tooltip |
| desktop-chromium | `e2e/GlobalSettings.spec.ts:3:1` | Claude background limit persists across reload and clears when reset to default |
| desktop-chromium | `e2e/GlobalStyles.spec.ts:136:1` | message actions use viewport and input capability instead of width alone |
| desktop-chromium | `e2e/MultiReviewFlow.spec.ts:477:3` | a retained clean-review PR notice reflects the current ready snapshot after reload |
| desktop-chromium | `e2e/MultiReviewFlow.spec.ts:477:3` | a retained clean-review PR notice reflects the current interactive snapshot after reload |
| desktop-chromium | `e2e/MultiReviewFlow.spec.ts:477:3` | a retained clean-review PR notice reflects the current reviewing snapshot after reload |
| desktop-chromium | `e2e/MultiReviewFlow.spec.ts:477:3` | a retained clean-review PR notice reflects the current consolidating snapshot after reload |
| desktop-chromium | `e2e/NativeHeldSend.spec.ts:23:1` | a held send survives switching environments, dispatches once on return and stays settled after reload |
| desktop-chromium | `e2e/OpenCodePipelineTranscript.spec.ts:34:1` | OpenCode pipeline/reviewer envelopes render as thinking and timed tool rows after backend normalization |
| desktop-chromium | `e2e/NativeHeldSend.spec.ts:3:1` | a device code survives browser-open failure, environment switching and renderer reload without another login |
| desktop-chromium | `e2e/PlanUsage.spec.ts:3:1` | stale platform and account quotas retain their timestamp and explanation after reload |
| desktop-chromium | `e2e/TerminalLinks.spec.ts:4:3` | OSC 8 primary Control clicks route through the persistent terminal handler |
| desktop-chromium | `e2e/TerminalLinks.spec.ts:4:3` | OSC 8 primary Meta clicks route through the persistent terminal handler |

### Other validation for this merge

Formatting, lint, all typechecks, the production desktop build, and the separate public-site production browser smoke suite passed. The full non-iOS aggregate exited 1 after 1443.9 seconds logged: web reported 7965 passed, 10 skipped and one failed; backend reported 9065 passed, 41 skipped and 22 failed; root/support reported 3091 passed, one skipped and one failed. The failing owning unit files all subsequently passed unchanged. See 0451 (resource sync), 0178 (Pi staging), 0162 (command integration), 0194 (environment lifecycle), 0248 (submodule moves), 0165 (coordinator), 0151 (environment status), and 0177 (recurring baseline). The bridge and protocol groups and the other workspace packages passed.

The credential-free isolated browser command `mise run test:logged -- --name merge-isolated-browser -- mise run test:agent:browser:isolated` was incomplete: profile `qa-browser-22d46b7c-460` hit the fifteen-minute suite deadline (923.2 seconds including startup/cleanup), after reporting a narrow host-picker failure in `browser-gateway.spec.ts:147` (the SSH socket picker `Select file` button stayed disabled at its five-second deadline). The run reached case 53 of 62 before termination. This is an unresolved validation limitation, not a passing suite or a newly confirmed flake. Evidence is `orkestrator-test-run.Lw9GgH/merge-isolated-browser.log.gz`. The runner stopped and reset the profile; `dev:status --profile qa-browser-22d46b7c-460 --json` then returned `status: "missing"` and an empty `live` object.

Credentialed provider scenarios, dedicated Electron, Docker, CLI scenario and iOS suites were omitted: this merge changes no Electron main/preload, container lifecycle, published CLI or iOS implementation, and live-provider suites remain opt-in. Component and isolated browser validation were run as described above.

## CLI matrices second main merge — 2026-10-18

- **Original command:** `ORKESTRATOR_E2E_PORT=49381 ORKESTRATOR_PUBLIC_E2E_PORT=49382 mise run test:logged -- --name merge2-browser -- mise run test:browser`, nine Playwright workers alongside the full non-iOS suite and isolated browser validation.
- **Aggregate result:** 339 passed, 80 skipped and 13 failed across 432 cases (8.2 minutes).
- **Owning-file rerun:** `ORKESTRATOR_E2E_PORT=49381 mise run test:logged -- --name merge2-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/DesignCanvas.spec.ts e2e/DiffViewerMobile.spec.ts e2e/GlobalSettings.spec.ts e2e/GlobalStyles.spec.ts e2e/MonacoRuntime.spec.ts e2e/MultiReviewFlow.spec.ts e2e/NativeHeldSend.spec.ts e2e/OpenCodePipelineTranscript.spec.ts e2e/TerminalLinks.spec.ts --workers=1`.
- **Rerun result:** 96 passed, 15 skipped and three failed across 114 cases (588.0 seconds logged). Seven unchanged owners passed completely: GlobalSettings, GlobalStyles, MonacoRuntime, MultiReviewFlow, NativeHeldSend, OpenCodePipelineTranscript and TerminalLinks. Their original failures were reload/startup/interaction deadlines; MultiReviewFlow had four retained-PR snapshot failures and NativeHeldSend had two cases.
- **Unresolved owners:** DesignCanvas timed out at 30 seconds in both viewport cases; DiffViewerMobile failed the mobile `.monaco-diff-editor` visibility check at five seconds. The aggregate failed desktop canvas and desktop breakpoint switching; these two owning files did not pass alone, so this observation does not establish a flake for them. See 0173 and 0174.
- **Evidence:** `orkestrator-test-run.FHlHZX/merge2-browser.log.gz` and `orkestrator-test-run.W1VIZy/merge2-browser-owners.log.gz` below the host temporary directory.
- **Public-site suite:** the component failure short-circuited the combined task; the separate `ORKESTRATOR_PUBLIC_E2E_PORT=49382 mise run test:logged -- --name merge2-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts` passed all eight production smoke cases (57.2 seconds logged).
- **Assessment:** the seven completely passing owners establish intermittent aggregate failures. The canvas and diff-viewer observations remain unresolved. No implementation, assertion, timeout or skip changed. Playwright stopped its owned fixture and preview servers.

## MCP overlay review validation — 2026-10-23

- **Aggregate:** `mise run test:logged -- --name browser-components -- env ORKESTRATOR_E2E_PORT=14632 ORKESTRATOR_PUBLIC_E2E_PORT=14633 mise run test:browser` reported 477 passed, 85 skipped and ten failed across 572 component cases (688.4 s logged), alongside repository and disposable-container checks. The public-site suite was then run separately and passed.
- **Unchanged owning files:** separate `mise run test:logged` commands ran `bunx playwright test --config e2e/playwright.config.ts e2e/<owner>.spec.ts --workers=1 --output output/agent-testing/overlay-<owner>` on dedicated fixture ports. AgentUsage passed all four cases (16.8 s), DesignCanvas both cases (16.7 s), GlobalSettings both cases (9.7 s), the complete PaneBreakpoint owner (22.1 s), and MonacoRuntime both cases (4.4 s). No implementation, assertion, timeout or skip changed in these owners.
- **Unresolved:** AgentLaunchDialog native suggestion selection still returned `rel` instead of `release/2.0` in both viewports in its separate one-worker run (two passed, two failed, 21.2 s). This is not classified as a newly confirmed flake. Initial concurrent owner attempts also collided in the default Playwright artifact directory; the results above use separate output directories.
- **Evidence:** host temporary directory `orkestrator-test-run.u8ce7o/browser-components.log.gz`; native-owner failure `orkestrator-test-run.RkKHQY/browser-native-picker-alone.log.gz` and `output/agent-testing/overlay-native-picker/`. The full aggregate remains failed; shared-host or startup contention is a hypothesis for the owners that passed alone.


## Account sign-in review validation — 2026-10-24

- **Original command:** `ORKESTRATOR_E2E_PORT=58969 mise run test:logged -- --name review-browser -- mise run test:browser`.
- **Workers and result:** nine workers; 534 passed, 102 skipped, 20 failed across 656 component cases (839.5 s logged). Public-site smoke was not reached after the component failure. Other repository and isolated-stack validations were running on the shared host.
- **Settings failure:** `e2e/GlobalSettings.spec.ts`, “Claude background limit persists across reload and clears when reset to default”, timed out at its final `page.reload()` on mobile after its configuration assertions had passed. The first one-worker owning-file rerun still timed out on the same reload on desktop (five passed, one failed, 1.9 min); that attempt alone did not establish a flake.
- **Confirmed owning-file rerun:** after the bulk browser suite finished, `ORKESTRATOR_E2E_PORT=<free-loopback-port> mise run test:logged -- --name review-settings-browser-final -- bunx playwright test --config e2e/playwright.config.ts e2e/GlobalSettings.spec.ts --workers=1 --output <private-temporary-directory>` passed all six cases, including both disabled-Cursor sign-in cases (29.6 s logged). No assertion, timeout, skip or product implementation changed between these browser attempts.
- **Other owners:** AgentUsage still failed two mobile cases in its one-worker rerun (two passed, two failed, 123.2 s). DesignCanvas still failed both viewport cases in its one-worker rerun. Those failures remain unresolved validation limitations; this observation does not classify them as flakes.
- **Evidence:** host-temporary log directories `orkestrator-test-run.uTXArg` (bulk), `orkestrator-test-run.au1skM` (first settings rerun), `orkestrator-test-run.p5pEeA` (usage), and `orkestrator-test-run.PqYb0f` (canvas). Passing logs were removed by the logged runner. Shared-host load is a hypothesis; the observed intermittent settings failure is navigation completion, not a failed sign-in assertion.


## Shared Codex state review fixes — 2026-10-26

- **Implementation:** `74841142b`, account-local journal/evidence migration and stored-login recovery.
- **Original command:** `ORKESTRATOR_E2E_PORT=49385 ORKESTRATOR_PUBLIC_E2E_PORT=49386 mise run test:logged -- --name browser-isolated-ports -- mise run test:browser`, nine Playwright workers alongside repository validation and disposable real-stack profiles. Dedicated ports avoided another checkout's fixture server.
- **Confirmed recurrence:** `e2e/NativeHeldSend.spec.ts:3`, mobile `a device code survives browser-open failure, environment switching and renderer reload without another login`, reached 30 seconds during `page.reload` waiting for `load`. Its complete unchanged owner passed all six cases with one worker (40.6 s): `ORKESTRATOR_E2E_PORT=62459 mise run test:logged -- --name codex-auth-held-send-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/NativeHeldSend.spec.ts --workers=1 --output output/playwright/codex-auth-held-send-owner`.
- **Confirmed recurrence:** both mobile `e2e/SetupRecovery.spec.ts` cases could not find the laid-out native setup overlay at the five-second deadline. The complete unchanged owner passed all four cases with one worker (15.3 s): `ORKESTRATOR_E2E_PORT=62459 mise run test:logged -- --name codex-auth-owner-setuprecovery -- bunx playwright test --config e2e/playwright.config.ts e2e/SetupRecovery.spec.ts --workers=1 --output output/playwright/codex-auth-owner-setuprecovery`.
- **Evidence:** original log `orkestrator-test-run.2DAvia/browser-isolated-ports.log` beneath the host temporary directory (compressed on completion); browser artifacts under `output/playwright/test-results/`. Passing owner raw logs were deleted by `test:logged`.
- **Assessment:** fixture navigation/startup deadlines are intermittent; concurrent host work is an observation, not an established cause. No production implementation, assertion, timeout or skip in these owners changed. Other failures and complete suite results are recorded in [0995](../aggregate-validation-runs/0995-agent-accounts-sign-in-0003-qualification.md).


The complete component run finished with 744 passed, 102 skipped and 12 failed (978.1 s). Its desktop `e2e/VirtuosoFollow.spec.ts:57` case also missed `auto` (received `false`); the complete unchanged owner passed with one worker in 5.0 s: `ORKESTRATOR_E2E_PORT=62460 mise run test:logged -- --name codex-auth-owner-virtuosofollow -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1 --output output/playwright/codex-auth-owner-virtuosofollow`. KeyboardShortcuts, PaneBreakpoint and CloseRetention owners were not wholly green; their failures remain explicit in 0995 and are not treated as new isolated passes.


## Failed-turn attention review repair — 2026-10-30

The completion-reconciler implementation is `90fc74138`; no renderer or browser spec changed. Preparation had already failed both native branch-selection cases in `AgentLaunchDialog.spec.ts`. The first rerun refused another checkout's fixture server on port 1422; that server was left alone. The isolated-port rerun was:

```sh
ORKESTRATOR_E2E_PORT=15427 ORKESTRATOR_PUBLIC_E2E_PORT=15428 mise run test:logged -- --name failed-turn-browser-suite -- mise run test:browser
```

It finished with 965 passed, 106 skipped and 11 failed (exit 1, 1036.5 s, nine workers). The failures covered both AgentLaunchDialog branch-selection cases, both mobile AgentUsage cases, mobile DesignCanvas, both mobile EnvironmentSettingsDrawer cases, the mobile assigned-composer Meta+I shortcut, a mobile ToolGroupFold reduced-motion released-reader case, desktop TranscriptPaging before prose, and desktop VirtuosoFollow small-wheel release. The public-site portion of the chained command was not reached.

Every failed owner was then run unchanged sequentially with one worker:

```sh
ORKESTRATOR_E2E_PORT=15427 mise run test:logged -- --name failed-turn-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts e2e/AgentUsage.spec.ts e2e/DesignCanvas.spec.ts e2e/EnvironmentSettingsDrawer.spec.ts e2e/KeyboardShortcuts.spec.ts e2e/ToolGroupFold.spec.ts e2e/TranscriptPaging.spec.ts e2e/VirtuosoFollow.spec.ts --workers=1
```

The rerun finished with 142 passed, five skipped and three failed (exit 1, 496.7 s). All cases in AgentUsage, DesignCanvas, EnvironmentSettingsDrawer, KeyboardShortcuts, TranscriptPaging and VirtuosoFollow passed, confirming their aggregate failures were intermittent. Both AgentLaunchDialog native selection cases still returned `rel` instead of `release/2.0`; these remain unresolved, not newly classified flakes. The original ToolGroupFold released-reader case passed, but that owner failed its separate mobile waiting-group overflow-follow case (the existing 0747 record); the complete owner was not green.

Evidence below the host temporary directory: `orkestrator-test-run.1Bd5Xm/failed-turn-browser-suite.log.gz` and `orkestrator-test-run.twT6KM/failed-turn-browser-owners.log.gz`. No implementation, assertion, timeout or skip in these owners changed. Host contention is a hypothesis, not an established cause. Both the complete browser command and the owner rerun remain failed.


## Resolve tab reuse review — 2026-10-31

The exact component-browser command was rerun for the Resolve retry repairs
(code commit `527d6edab`), using free fixture ports because port 1422 belonged
to another checkout:

```sh
ORKESTRATOR_E2E_PORT=14220 ORKESTRATOR_PUBLIC_E2E_PORT=14423 mise run test:logged -- --name review-browser-rerun -- mise run test:browser
```

It finished with 973 passed, 106 skipped and 17 failed (exit 1, 1385.4 s,
nine workers). All failures were in unchanged browser owners: native branch
selection, AgentUsage, DataSavingGateway, DesignCanvas, environment settings,
global settings, keyboard shortcuts, PipelineFlow, setup recovery, streaming,
tool-group folding, transcript paging and Virtuoso following. The public-site
part of the chained command was not reached. The host load average was
observed at 45.86 during this run; this observation does not establish a
cause for any individual failure.

The three preparation-failure owners were then rerun unchanged with one worker:

```sh
ORKESTRATOR_E2E_PORT=14220 mise run test:logged -- --name browser-preparation-owners -- bunx playwright test --config e2e/playwright.config.ts AgentLaunchDialog.spec.ts ToolGroupFold.spec.ts MarkdownEditorDiagram.spec.ts --workers=1 --output=output/playwright/resolve-review-owners
```

That run finished with 50 passed, one skipped and three failed (exit 1,
180.2 s). Both native branch-picker cases still received `rel` instead of
`release/2.0`; the mobile waiting-group overflow case retained scrollTop 704
instead of zero (existing case 0747). The diagram owner passed, including the
arrow-key case that failed during preparation. The other failed owners were
not individually rerun in this backend-only repair; their failures are not
newly classified as flakes. No browser assertion, timeout, skip or owning
source was changed.

Evidence below the host temporary directory:
`orkestrator-test-run.fHVVkg/review-browser-rerun.log.gz` and
`orkestrator-test-run.PdSHXQ/browser-preparation-owners.log.gz`.
Owner traces are in `output/playwright/resolve-review-owners/`.

## Hidden flow graph review — 2026-10-31

The requested hidden-selection centering and scroll-race fixes passed their
focused unit tests, scoped lint, web/e2e typechecks, repository formatting, and
the complete MultiReviewFlow/GraphRunFlow browser owners in both Chromium and
WebKit (two workers). The fixes are in commit `13100a29e`.

The required exact recorded browser rerun was:

```sh
mise run test:logged -- --name browser -- mise run test:browser
```

It reported 989 passed, 106 skipped and 11 failed (exit 1, 1166.0 s,
nine workers). Failures were both native branch-selection cases; mobile
DataSavingGateway; desktop DesignCanvas, DiffBase reload, GitHubCliSetup,
GlobalSettings, GlobalStyles message actions, TranscriptPaging reviewer paging
before prose, and both VirtuosoFollow cases. The MultiReviewFlow and
GraphRunFlow cases passed.
The chained public-site suite was not reached.

All nine complete unchanged owning specs were then run sequentially:

```sh
mise run test:logged -- --name recorded-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts e2e/DataSavingGateway.spec.ts e2e/DesignCanvas.spec.ts e2e/DiffBase.spec.ts e2e/GitHubCliSetup.spec.ts e2e/GlobalSettings.spec.ts e2e/GlobalStyles.spec.ts e2e/TranscriptPaging.spec.ts e2e/VirtuosoFollow.spec.ts --workers=1
```

The sequential run reported 57 passed, nine skipped and four failed
(exit 1, 414.8 s). The complete DataSavingGateway, DesignCanvas, DiffBase,
GitHubCliSetup, GlobalSettings, GlobalStyles and TranscriptPaging owners were
green unchanged. Both native branch cases still received `rel` instead of
`release/2.0`; both desktop VirtuosoFollow cases still received `false`
instead of `auto`. Those two owners were not green, and these results alone
do not classify their failures as intermittent.

Owner evidence: `orkestrator-test-run.0Fo1AI/recorded-browser-owners.log.gz`.
No implementation, assertion, timeout or skip in these owners changed.

Aggregate evidence: `orkestrator-test-run.lvKDJR/browser.log.gz` below the host
temporary directory. The exact default-suite rerun also retained the existing
backend timing failures in [0491](../backend-services-and-tooling/0491-standalone-ready-sigkill-escalation-aggregate.md)
and [1314](../design-canvas-and-artifacts/1314-design-profile-ledger-cleanup-race.md);
both complete unchanged backend owners passed with one worker.

The complete VirtuosoFollow owner was also run by itself and retained both
desktop failures (exit 1, two skipped, 32.6 s):

```sh
mise run test:logged -- --name recorded-virtuoso-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1
```

Evidence: `orkestrator-test-run.oWOYrZ/recorded-virtuoso-owner.log.gz` below
the host temporary directory. This is a failed owning-file rerun, not a new
flake confirmation; the prior follow history remains in
[0153](../native-agents-and-transcripts/0153-virtuoso-follow-parallel-scroll-release.md).
No cause was established. The broad browser command remains non-green.

## Settings layout review — 2026-10-31

- **Original command:** `ORKESTRATOR_E2E_PORT=18237 ORKESTRATOR_PUBLIC_E2E_PORT=18238 mise run test:logged -- --name browser -- mise run test:browser`, implementation commit `d639571b2`, nine Playwright workers alongside other validation on the shared host.
- **Aggregate result:** 982 passed, 108 skipped, 14 failed; exit 1 in 1388.6 seconds logged. The component failure short-circuited the public-site command. All new layout measurement cases passed.
- **Settings failures:** both mobile drawer-opening cases in `e2e/EnvironmentSettingsDrawer.spec.ts` failed to find `Projects and environments` at the five-second visibility deadline, before opening Settings. `Claude background limit persists across reload and clears when reset to default` in `e2e/GlobalSettings.spec.ts` exceeded the 30-second test deadline during its final `page.reload()`.
- **Complete owning-file confirmation:** the following one-worker run passed (exit 0, 44.7 seconds logged), including all cases in both affected owners and the two layout specs. The drawer and GlobalSettings spec sources were unchanged by this review; the GlobalSettings fixture gained only the Debug/Platforms responses and section selector needed by the new layout coverage. Passing raw output was removed by the bounded logger.

```sh
ORKESTRATOR_E2E_PORT=18237 mise run test:logged -- --name settings-review-final-browser -- bunx playwright test --config e2e/playwright.config.ts e2e/EnvironmentSettingsDrawer.spec.ts e2e/GlobalSettings.spec.ts e2e/FullscreenSettingsLayout.spec.ts e2e/SettingsPageLayout.spec.ts --workers=1
```

- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.DCiIXp/browser.log.gz`.
- **Assessment:** the drawer and settings reload failures are intermittent in this observation. Host contention is a hypothesis, not an established cause; no assertion, timeout or skip was changed. The full browser command remains failed.

Other aggregate failures were the two native branch suggestion cases, mobile DataSavingGateway, both DesignCanvas cases, two mobile KeyboardShortcuts composer-focus cases, mobile SetupRecovery, mobile ToolGroupFold threshold folding, desktop GlobalStyles message actions and desktop VirtuosoFollow. Those complete owners were not rerun in this review; this observation does not classify them as new flakes or claim they are green. Their original failures remain in the aggregate artifact.

## Claude sign-in replay review — 2026-10-31

The eight-worker rerun of `mise run test:logged -- --name browser -- mise run test:browser`
failed the mobile `e2e/NativeAttachments.spec.ts:6` case, `attachments retain names
until decoded, wrap, and survive remount and reload`. After reload the loading
image still showed `loading.png`; the case exceeded its 30 s deadline at line 75.
The complete unchanged owner passed both viewport cases with one worker (82.0 s):

```sh
ORKESTRATOR_E2E_PORT=14492 mise run test:logged -- --name recovery-attachments-browser -- bunx playwright test --config e2e/playwright.config.ts e2e/NativeAttachments.spec.ts --workers=1 --output output/playwright/recovery-attachments
```

The broad component run completed with 809 passed, 106 skipped and 177 failed
(25.8 minutes, exit 1); the chained public-site suite was not reached. Its evidence
is `/tmp/orkestrator-test-run.utMrMj/browser.log.gz`. This confirms an intermittent
attachment-owner failure; it does not classify the broad run's other failures as
flakes. A separate
one-worker `NativeHeldSend.spec.ts` rerun failed before fixture controls appeared,
including a Vite dynamic-import fetch failure; that owner remains non-green
(`/tmp/orkestrator-test-run.i7n9E6/recovery-held-send-browser.log.gz`). No assertion,
timeout, or implementation in either browser owner changed.

The final stable-source rerun of `mise run test:logged -- --name recovery-default -- mise run test`
passed all four default-tier groups (681.2 s including an approximately 414 s
admission wait). The complete controller owner, the eight-file focused renderer
and store check, web typechecking, affected-file lint, and repository formatting
also passed. No source, assertion, timeout, or skip changed after those focused
checks; the subsequent changes only recorded this evidence.


## Renderer efficiency review — 2026-11-02

The exact `mise run test:logged -- --name browser -- mise run test:browser` rerun at `a3382d6c9` used nine workers: 1035 passed, 53 failed, 116 skipped, 1519.9 s, exit 1. Failures included mobile `NativeAttachments.spec.ts:6`, `NativeHeldSend.spec.ts:3`, and six `BackgroundTaskOutcome.spec.ts` launch/remount/stop cases. Attachment and held-send failures occurred on reload; the broad run's other failures remain unresolved, rather than presumed to share a cause.

A one-worker rerun of the complete three owners passed all 32 cases (66.3 s, exit 0): `mise run test:logged -- --name review-fixes-native-owners -- bunx playwright test NativeHeldSend.spec.ts NativeAttachments.spec.ts BackgroundTaskOutcome.spec.ts --config=e2e/playwright.config.ts --workers=1`. No code, timeout, assertion or skip changed between runs. This confirms intermittence in these owners; host load is only a hypothesis.

Broad failure evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.XG8r46/browser.log.gz`. The passing logged runner deleted its raw output as designed. The original review package remains untouched.

## E16 address findings — 2026-11-05

`e2e/GlobalSettings.spec.ts`, `raised detail without backend expiry metadata does not promise automatic reversion` (mobile-chromium), failed after its second reload: `log-detail-expiry` was absent for the 5 s assertion. Command: `ORKESTRATOR_E2E_PORT=14761 mise run test:logged -- --name e16-settings-browser-final -- bunx playwright test --config e2e/playwright.config.ts e2e/GlobalSettings.spec.ts --workers=2`. Result: 15 passed, 1 failed, 66.8 s. Evidence: `/tmp/orkestrator-test-run.gjU0vq/e16-settings-browser-final.log.gz`.

The complete unchanged owner then passed all 16 cases in 125.0 s with `ORKESTRATOR_E2E_PORT=14761 mise run test:logged -- --name e16-settings-browser-serial -- bunx playwright test --config e2e/playwright.config.ts e2e/GlobalSettings.spec.ts --workers=1`. Passing output was deleted by the logged runner. No assertions, deadlines or retries were changed. A concurrent isolated dev profile was stopped during the serial rerun; a mount/load interaction is a hypothesis, not a demonstrated cause. Both new E16 regression tests passed on both viewports in the failing and passing runs.


## Browser churn review fixes — 2026-11-06

The missing task-level validation was attempted with
`mise run test:logged -- --name fix-browser-task-resumed -- mise run test:browser`
(eight workers). The wrapper reported a private loopback-only namespace. The
runner stopped it at its absolute 1,800-second deadline: 1,270 of 1,618 cases
had started and sixteen failures had been printed. There are no final pass/skip
counts. The chained public-site suite was not reached. This is an **incomplete,
non-green qualification**, not a successful task run or an established
environmental failure. The cause of the overall deadline remains undetermined.
An earlier attempt was interrupted when the session was paused; its partial log
is `/tmp/orkestrator-test-run.1dsPKd/fix-browser-task.log`.

The authoritative failed result is `/tmp/orkestrator-test-run.fCYQ6R/summary.json`
and its evidence is
`/tmp/orkestrator-test-run.fCYQ6R/fix-browser-task-resumed.log.gz`.
The original preparation package and its five passing checks were left intact.
No component owner or product implementation was changed by this branch.

### Failures printed before the task deadline

| Project | Owner and line | Test | Failure |
| --- | --- | --- | --- |
| mobile-chromium | `e2e/DesignCanvas.spec.ts:50` | canvas edits, script isolation, missed events, conflict and reload | Test timeout of 45601ms exceeded. |
| mobile-chromium | `e2e/GlobalSettings.spec.ts:25` | Claude background limit persists across reload and clears when reset to default | Test timeout of 30000ms exceeded. |
| mobile-chromium | `e2e/GlobalSettings.spec.ts:110` | raised detail without backend expiry metadata does not promise automatic reversion | Test timeout of 30000ms exceeded. |
| mobile-chromium | `e2e/InteractionSourceLayout.spec.ts:7` | MCP source wraps above the remember panel and survives reload | Test timeout of 30000ms exceeded. |
| mobile-chromium | `e2e/KeyboardShortcuts.spec.ts:308` | Meta+I focuses the assigned agent composer and leaves the terminal chord usable | Error: expect(locator).toBeEditable() failed; Expected: editable |
| mobile-chromium | `e2e/MailTiles.spec.ts:92` | find reveals a match below the mail preview and restores the saved expansion choice | Error: expect(received).toBe(expected) // Object.is equality; Expected: true; Received: false |
| mobile-chromium | `e2e/MultiReviewFlow.spec.ts:961` | a retained clean-review PR notice reflects the current reviewing snapshot after reload | Test timeout of 30000ms exceeded. |
| mobile-chromium | `e2e/MultiReviewFlow.spec.ts:1079` | divider follows a captured mouse at 100% application CSS zoom | Test timeout of 30000ms exceeded. |
| mobile-chromium | `e2e/ToolGroupFold.spec.ts:79` | a live group crossing the fold threshold folds into its line with no-preference motion | Error: expect(received).toBeLessThanOrEqual(expected); Expected: <= 2; Received: 8 |
| mobile-chromium | `e2e/ToolGroupFold.spec.ts:153` | a live group growing below a released reader preserves their place with no-preference motion | Test timeout of 30000ms exceeded. |
| mobile-chromium | `e2e/TranscriptArrival.spec.ts:293` | an entry entrance settles together with the automatic three-call fold | Error: expect(received).toBeLessThanOrEqual(expected); Expected: <= 1; Received: 92 |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:228` | native: paging folds a visible short group during held-place restoration with reduce motion | Error: expect(locator).toHaveAttribute(expected) failed; Expected: "false" |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:414` | native: history pages in without a click, opening with a page and paging near the top | Error: expect(received).toBe(expected) // Object.is equality; Expected: 1; Received: 0 |
| mobile-chromium | `e2e/DataSavingGateway.spec.ts:18` | data saving survives reload, stays client-local and preserves event latency through resume and reconnect | Test timeout of 60000ms exceeded. |
| desktop-chromium | `e2e/DesignCanvas.spec.ts:50` | canvas edits, script isolation, missed events, conflict and reload | Test timeout of 43137ms exceeded. |
| desktop-chromium | `e2e/MultiReviewFlow.spec.ts:961` | a retained clean-review PR notice reflects the current ready snapshot after reload | Test timeout of 30000ms exceeded.; Expected: 0 |

### Complete owning-file reruns

Each owner below ran separately through the same namespace wrapper with one
worker, without changing code, assertions, deadlines, skips or retries. The exact
command template was (substitute each owner from the table):

```bash
env -u NODE_ENV PLAYWRIGHT_JSON_OUTPUT_FILE="$PWD/output/review-address/$owner.json" mise run test:logged -- --name "fix-owner-$owner" -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts "e2e/$owner.spec.ts" --workers=1 --reporter=json --output "output/review-address/$owner"
```

Reports and browser artifacts were moved after completion into
`output/agent-testing/review-address/` so they remain outside the change set.
Passing raw logs were deleted by the logged runner.

| Owner | Passed | Failed | Skipped | Browser duration (s) |
| --- | ---: | ---: | ---: | ---: |
| `DesignCanvas` | 4 | 0 | 0 | 28.5 |
| `GlobalSettings` | 16 | 0 | 0 | 52.1 |
| `InteractionSourceLayout` | 2 | 0 | 0 | 6.3 |
| `KeyboardShortcuts` | 60 | 0 | 0 | 125.0 |
| `MailTiles` | 12 | 0 | 0 | 36.1 |
| `MultiReviewFlow` | 110 | 0 | 4 | 293.4 |
| `ToolGroupFold` | 35 | 3 | 0 | 169.1 |
| `TranscriptArrival` | 24 | 0 | 0 | 57.4 |
| `TranscriptPaging` | 38 | 0 | 0 | 249.8 |
| `DataSavingGateway` | 2 | 0 | 0 | 40.0 |

Nine complete owners passed. Their original failures are confirmed intermittent;
shared-host contention is only a hypothesis. **ToolGroupFold remains non-green**:
35 passed and three failed in its one-worker rerun (169.6 s logged). Both mobile
and desktop `a live group crossing the fold threshold folds into its line with
no-preference motion` measured an 8 px gap against a 2 px limit at line 122.
Desktop `a live group growing above a released reader preserves their place with
reduce motion` timed out waiting for `scrollend` at line 173 (30 seconds).
The mobile growing-below/no-preference case from the broad run passed this time.
Related open cases are [1012](1012-live-tool-fold-threshold-gap.md) and
[0793](0793-live-tool-group-overscan.md); their existence does not establish the
cause of these current failures. Evidence:
`/tmp/orkestrator-test-run.jLlcA8/fix-owner-toolgroupfold.log.gz` and
`output/agent-testing/review-address/ToolGroupFold.json`.
These failures and the task deadline are left for verification, not excused as
an environmental problem or repaired by weakening tests.

The public-site namespace command passed separately (34.2 s logged):
`mise run test:logged -- --name fix-public-site -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/public-site/playwright.config.ts`.
The new login-renewal, four-load orchestration/budget, signal forwarding and
spawn-error regression tests, focused typechecks, affected-file lint and
formatting all passed. No isolated app profile was started for this stage.

## Unavailable-platform coordinator review — 2026-11-05

At repair commit `823590c73`, the five-worker component rerun
`mise run test:logged -- --name address-browser -- env ORKESTRATOR_E2E_PORT=24371 mise run test:browser`
reached case 610 of 1,590 before the logged runner's 1,800,000 ms absolute
deadline. It named 18 failures and produced no closing test summary; the public
site suite was not reached. Evidence is preserved separately from preparation
at `.orkestrator/review-artifacts/address-findings-403b728a/address-browser.log.gz`.

Three mobile failures were in these complete owners:

- `e2e/NativeComposeBar.spec.ts`: `non-steerable head actions can be reached and activated by keyboard`.
- `e2e/NativeHeldSend.spec.ts`: `a device code survives browser-open failure, environment switching and renderer reload without another login`.
- `e2e/NativeHeldSend.spec.ts`: `a held send survives switching environments, dispatches once on return and stays settled after reload`.

Both complete owners passed with one worker, exit 0, in 194.6 s:

```sh
mise run test:logged -- --name address-native-browser -- env ORKESTRATOR_E2E_PORT=24372 bunx playwright test --config e2e/playwright.config.ts e2e/NativeHeldSend.spec.ts e2e/NativeComposeBar.spec.ts --workers=1
```

The run selected 20 viewport cases; the existing desktop skip for the
mobile-only compose layout remained. Neither owner, assertion, timeout nor skip
was changed. Navigation or reload exceeded the 30-second deadline in each of the three
cases; the passing owner rerun establishes intermittence for them, without establishing a cause. The broad command's other 15 failures and
its absolute deadline remain unresolved, not classified by this observation.

## Coordinator unavailable-platform review — 2026-11-06

The repeat used a free fixture port, resolving the original HTTP 403 ownership
failure without stopping another checkout. It ran five browser workers, named
nine failures, and hit the 1800000 ms group deadline after starting 708/1596
cases. Complete broad-suite pass totals were not available.

Original command:

```sh
ORKESTRATOR_E2E_PORT=61386 mise run test:logged -- --name browser -- mise run test:browser
```

Named failures were both AgentUsage compact-usage cases; the unrendered-frame
layer-tree case; Claude background-limit settings reload; both mobile Meta+I
composer cases; Markdown diagram arrow entry; attachment reload; and pipeline
review-pass rehydration. Broad evidence: `/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.8yBzhf/browser.log.gz`.

Complete owners were rerun individually with one worker and separate output
paths, preserving the broad-run traces:

| Owner | Result | Duration |
| --- | --- | --- |
| e2e/AgentUsage.spec.ts | passed | 31.6 s |
| e2e/DesignCanvasAccessibility.spec.ts | passed | 179.2 s |
| e2e/GlobalSettings.spec.ts | passed | 53.9 s |
| e2e/KeyboardShortcuts.spec.ts | passed | 301.1 s |
| e2e/MarkdownEditorDiagram.spec.ts | passed | 59.2 s |
| e2e/NativeAttachments.spec.ts | passed | 28.5 s |
| e2e/PipelineFlow.spec.ts | 84 passed, 1 skipped, 1 failed | 337.3 s |

Exact rerun commands:

```sh
ORKESTRATOR_E2E_PORT=61386 mise run test:logged -- --name review-agent-usage-browser-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentUsage.spec.ts --workers=1 --output output/agent-testing/review-address-owners/usage
ORKESTRATOR_E2E_PORT=61386 mise run test:logged -- --name review-design-browser-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/DesignCanvasAccessibility.spec.ts --workers=1 --output output/agent-testing/review-address-owners/design
ORKESTRATOR_E2E_PORT=61386 mise run test:logged -- --name review-settings-browser-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/GlobalSettings.spec.ts --workers=1 --output output/agent-testing/review-address-owners/settings
ORKESTRATOR_E2E_PORT=61386 mise run test:logged -- --name review-shortcuts-browser-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/KeyboardShortcuts.spec.ts --workers=1 --output output/agent-testing/review-address-owners/shortcuts
ORKESTRATOR_E2E_PORT=61386 mise run test:logged -- --name review-diagram-browser-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/MarkdownEditorDiagram.spec.ts --workers=1 --output output/agent-testing/review-address-owners/diagram
ORKESTRATOR_E2E_PORT=61386 mise run test:logged -- --name review-attachments-browser-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/NativeAttachments.spec.ts --workers=1 --output output/agent-testing/review-address-owners/attachments
ORKESTRATOR_E2E_PORT=61386 mise run test:logged -- --name review-pipeline-browser-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/PipelineFlow.spec.ts --workers=1 --output output/agent-testing/review-address-owners/pipeline
```

The PipelineFlow owner retained a different desktop failure, `completion in
fullscreen lands in the overlay and then the panel`: the Notes node was not
on screen after exiting fullscreen (line 1134). Its evidence is
`/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.yAfPM6/review-pipeline-browser-owner.log.gz`.
The original rehydration case was not among its failures. The owner remains
non-green, and the fullscreen failure is not classified as a flake or excused
as environmental.

Passing output was deleted by the logged runner; per-case passing counts for
those six owners were not retained. Existing cases 0749, 1249, 1902, 2392 and
1121 retain their focused history. No assertions, timeouts, skips or product
implementation were changed to hide these failures. Broad validation remains
incomplete and non-green.


## Unavailable-platform merge notice-owner recurrence — 2026-11-06

The resumed `merge-browser-owners` run selected 42 cases from AgentUsage,
BackgroundTaskOutcome and FloatingNotices with one worker. Its saved desktop
error context for `128px panes contain long-label pills and their opened cards`
(`e2e/FloatingNotices.spec.ts:111`) records a 30-second timeout while waiting
for `getByTestId("constrained-pane").boundingBox()`. The retained log stops at
case 39/42 without closing totals or a final exit status. The original shell
invocation was not retained; its log is
`/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.2PtUJj/merge-browser-owners.log`,
and the error context and trace are under
`output/agent-testing/merge-unavailable-ff79/browser-owners/FloatingNotices-128px-pane-a4e21-ills-and-their-opened-cards-desktop-chromium/`.

The complete unchanged FloatingNotices owner then passed alone with one worker,
exit 0, in 77.8 seconds, on the final merged tree:

```sh
ORKESTRATOR_E2E_PORT=51587 mise run test:logged -- --name merge-final-notices-browser -- bunx playwright test --config e2e/playwright.config.ts e2e/FloatingNotices.spec.ts --workers=1 --output output/agent-testing/merge-unavailable-ff79/final-notices
```

Passing output was deleted by the logged runner; per-case totals were not
retained. No product code, assertion, timeout or skip changed between these
runs. This shows intermittence for this notice case, without establishing its
cause or excusing the other owners' failures or incomplete broad validation.

## Approval-card markers validation — 2026-11-06

Branch base `ee2cc8423` (`mise run flaky:recurrence -- 0382` verdict: open).
A focused run of `InteractionSourceLayout`, `ClaudeInteractions` and
`InteractionPolicyChecks` with the config's default workers (Linux, private
loopback namespace; 15 passed, 3 failed in 1.3 min) failed two
`e2e/ClaudeInteractions.spec.ts:44` mobile cases: the form card's title was
not visible after the reload, and the URL card's `page.reload` exceeded the
30 s test timeout. The third failure is case
[0252](../native-agents-and-transcripts/0252-claude-paused-question-route-disposal.md).
The change under test touched approval cards only, not form or URL cards.

```sh
ORKESTRATOR_E2E_PORT=1497 mise run test:logged -- --name e2e-interaction-card -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/InteractionSourceLayout.spec.ts e2e/ClaudeInteractions.spec.ts e2e/InteractionPolicyChecks.spec.ts
```

The complete owner passed alone, exit 0, in 28.9 s:

```sh
ORKESTRATOR_E2E_PORT=1497 mise run test:logged -- --name e2e-claude-interactions-rerun -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ClaudeInteractions.spec.ts
```

No assertion, timeout or skip changed. Evidence:
`orkestrator-test-run.OyQ3Ys/e2e-interaction-card.log.gz` below the host
temporary directory.


## Notes delivery context teardown — 2026-11-10

- **Base:** `c98b20e6f6332895320b84b8edfd1f3cc9542ba0`.
- **Observed head:** `13f709bc787ee6118c0cfca44369f3c48e562916`.
- **Recurrence check:** `mise run flaky:recurrence -- 0382 --base c98b20e6f6332895320b84b8edfd1f3cc9542ba0`
  reports this aggregate case open.
- **Broad command:** `mise run test:logged -- --name delivery-browser -- mise run test:browser`,
  nine component workers, exit 1 in 1,245.2 s: 1,665 passed, 152 skipped,
  one failed. The public-site stage did not run in that command.
- **Case:** desktop `native: history pages in without a click, opening with a page and paging near the top`,
  `e2e/TranscriptPaging.spec.ts:430`.
- **Exact error:** `Tearing down "context" exceeded the test timeout of 30000ms.`
  This is a cleanup failure, distinct from the paging-assertion failures in
  [1602](../native-agents-and-transcripts/1602-automatic-paging-reaches-first-row-timing.md).
- **Trace:** the first-row paging poll completed successfully in 21,696 ms,
  and the final Load earlier messages count assertion passed. `Close context`
  did not settle before the context fixture failed after 30,002 ms. Worker
  browser cleanup then completed in 36 ms. The runner reported no failed UI
  assertion; failed intermediate attempts inside the successful poll are not
  final assertion failures.
- **Evidence:** bounded log `orkestrator-test-run.N3WSzA/delivery-browser.log.gz`
  under the host temporary directory. The 16 KiB trace/context directory was
  moved, without duplicating the trace, to
  `output/agent-testing/delivery-validation/transcript-paging-original/`.

The complete unchanged owner passed alone (39 passed, one skipped, no flaky
count reported; exit 0, 196.2 s):

```sh
mise run test:logged -- --name delivery-paging-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptPaging.spec.ts --workers=1 --output output/agent-testing/delivery-validation/paging-owner
```

The implicated case also passed three repeats in both viewport projects with
three workers (exit 0, 52.3 s; passing counts were not retained):

```sh
mise run test:logged -- --name paging-cleanup-stress-selected -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptPaging.spec.ts --grep 'native: history pages in without a click' --repeat-each=3 --workers=3 --output output/agent-testing/delivery-paging-cleanup-stress
```

The initial diagnostic used an anchored selector that matched no tests and
exited 1 in 0.7 s; it ran no cases. The command above corrected that selector.
The separate public-site portion passed all eight cases in 9.9 s:

```sh
mise run test:logged -- --name delivery-public-browser -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/public-site/playwright.config.ts
```

**Assessment:** the owner and repeated checks establish intermittence, not a
cause or branch attribution. No paging implementation, UI assertion, timeout,
retry or skip changed. The broad command on the observed head remains failed;
focused passes do not replace it. Context teardown needs its own reproducer
before changing the runner or its deadline. This record does not classify the
failure as environmental or excuse it from qualification.


## Explicit paging fixture lifetime — 2026-11-10

The later qualification on `7c7a8b02e61188fc89742e26c66022a8c1b18fd2`
repeated the same desktop context teardown failure in
`e2e/TranscriptPaging.spec.ts:430`. Command:
`mise run test:logged -- --name qualification-browser -- mise run test:browser`.
Nine workers: 1,665 passed, 152 skipped, one failed, exit 1 in 1,241.2 s.
The first-row poll succeeded in 21,616 ms; context teardown failed after
30,003 ms. No paging assertion failed. Evidence:
`orkestrator-test-run.QFwHN6/qualification-browser.log.gz` below the host
temporary directory and
`output/agent-testing/qualification-validation/transcript-paging-original/`.

The complete unchanged owner passed (39 passed, one skipped, 195.4 s):

```sh
mise run test:logged -- --name qualification-paging-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptPaging.spec.ts --workers=1 --output output/agent-testing/qualification-validation/paging-owner
```

The separate public-site portion passed eight cases in 10.2 s. These results
do not replace the failed broad command.

### Fixture cleanup

The fixture had left its transcript mounted throughout browser-context
teardown. It now exposes an explicit view disposer; the paging owner's
`afterEach` invokes it while the page can still service React cleanup, then
verifies the disposed state and absence of the transcript scroller. This ends
the view's lifetime before closing its browser context. It does not stop
provider work or delete a conversation, and all paging assertions run before
cleanup. Existing test, assertion and teardown deadlines, retries and skips
are unchanged.

At `b667bb50a1689ef6bb5b95ee933d62cbc12a7264`, E2E typechecking passed,
the complete paging owner passed with three workers (82.2 s), and the
implicated case passed five repeats in both viewport projects with nine
workers (53.8 s). Passing per-case counts were not retained:

```sh
mise run test:logged -- --name paging-dispose-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptPaging.spec.ts --workers=3 --output output/agent-testing/paging-dispose-owner
mise run test:logged -- --name paging-dispose-stress -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptPaging.spec.ts --grep 'native: history pages in without a click' --repeat-each=5 --workers=9 --output output/agent-testing/paging-dispose-stress
```

This makes fixture ownership explicit and verifies cleanup before context
shutdown. The underlying Chromium/Playwright close stall's cause remains
unconfirmed; the aggregate case stays open. Final committed-head qualification
is reported in the implementation handoff, without discarding prior failures.

## Action-search review repair — 2026-11-10

Preparation for the coordinator action-search branch (`action-search-modal-1162dc5c0a2a-r1`, base `53340356c`, validated at `300105a39`) ran `mise run test:logged -- --name browser -- mise run test:browser`: 5 failed, 5 flaky, 152 skipped, 1656 passed. The branch changes only the coordinator Actions panel, which renders for coordinator tabs; neither spec opens one. Evidence: `validation-11.stdout.txt` under `.orkestrator/review-artifacts/review-validation-985e2298-c3a5-42bd-bd66-83c90557e178/`. Two TranscriptPaging cases outside their own case files also failed: mobile-chromium `native: a same-minute page growing row zero holds the original tool position` (held-place assertion), and desktop-chromium `native: paging folds a visible short group during held-place restoration with reduce motion` (the `Show 60 tool calls` button lacked `aria-expanded=false`). ToolGroupFold (1012) and paging-near-the-top (1602) failures from the same run are recorded in their cases.

The complete unchanged ToolGroupFold and TranscriptPaging owners then passed together with one worker (exit 0, 296.8 s):

```sh
mise run test:logged -- --name browser-owners -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/TranscriptPaging.spec.ts --workers=1
```

The cause remains unconfirmed. Status stays open. No assertion, timeout or skip changed.

## Transcript history efficiency review repair — 2026-11-11

Preparation for the transcript history efficiency branch (`transcript-history-efficiency-60750035e24d-r1`, base `498b68766f5c`, validated at `b0dc43135`) ran `mise run test:logged -- --name browser -- mise run test:browser`, which was killed at its 1,800,000 ms group deadline after 1,696 of 1,844 tests had started; ToolGroupFold line 79 had failed on mobile (9 px, then 141 px on retry). Evidence: `validation-10.stderr.txt` under `.orkestrator/review-artifacts/review-validation-5150afb1-3b56-4856-9919-a454adaddfb6/`. The exact command was rerun once and completed (exit 1, 27.9 min): 11 failed, 152 skipped, 1,681 passed. The failures:

| Project | Spec | Case |
| --- | --- | --- |
| mobile-chromium | `e2e/ToolGroupFold.spec.ts:79` | a live group crossing the fold threshold folds into its line with no-preference motion (1012) |
| mobile-chromium | `e2e/ToolGroupFold.spec.ts:153` | a live group growing above a released reader preserves their place with no-preference motion (0793) |
| mobile-chromium | `e2e/ToolGroupFold.spec.ts:153` | a live group growing below a released reader preserves their place with reduce motion (0793) |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:42` | native: paging before prose holds the original tool position (0483) |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:264` | native: paging folds a visible short group during held-place restoration with no-preference motion |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:450` | native: history pages in without a click, opening with a page and paging near the top (1602) |
| desktop-chromium | `e2e/MailTiles.spec.ts:92` | find reveals a match below the mail preview and restores the saved expansion choice |
| desktop-chromium | `e2e/ToolGroupFold.spec.ts:79` | a live group crossing the fold threshold folds into its line with no-preference motion (1012) |
| desktop-chromium | `e2e/ToolGroupFold.spec.ts:153` | a live group growing above a released reader preserves their place with no-preference motion (0793) |
| desktop-chromium | `e2e/TranscriptPaging.spec.ts:42` | native: paging before prose in a byte-bounded view holds the original tool position (0483) |
| desktop-chromium | `e2e/TranscriptPaging.spec.ts:450` | native: history pages in without a click, opening with a page and paging near the top (1602) |

This branch does change code these owners run: `TranscriptScrollController.holdPlaceAcrossReflow` now returns early while a history recovery is pending. The three complete owners then passed together with one worker, with that change in place (exit 0, 337.3 s):

```sh
mise run test:logged -- --name browser-owners -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/TranscriptPaging.spec.ts e2e/MailTiles.spec.ts --workers=1
```

Every failing case also failed in earlier branches' browser runs that did not carry the change (see this file and 1012, 0793, 0483, 1602). The cause remains unconfirmed. Status stays open. No assertion, timeout or skip changed.

## Recurrence — 2026-11-11 (Effect adoption follow-ups, second review repairs)

Observed 2026-11-11 on `adoption-follow-ups-0b2001052718-r1` at `487e2aa4e`, base `14df96544` (`mise run flaky:recurrence -- 0382 --base 14df96544` answered "open. Record the failure as a recurrence"). The branch changes no `apps/web` or `e2e` code. A second `mise run test:logged -- --name browser -- mise run test:browser` on that branch: 9 failed, 153 skipped, 1706 passed (21.3 m), all in ToolGroupFold and TranscriptPaging (flakes 1012, 0483, 1602, 0793 and this case). Both desktop-chromium `native: paging folds a visible short group during held-place restoration` cases (`e2e/TranscriptPaging.spec.ts:264`) failed `toHaveAttribute("false")` with the element not found. The complete unchanged owners then passed together with one worker: `mise run test:logged -- --name browser-fold-paging-alone-2 -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/TranscriptPaging.spec.ts --workers=1` passed (exit 0, 295.5 s). Status stays open; no assertion, timeout or skip changed.

## Recurrence — 2026-11-13 (container live evidence review repairs)

Branch `container-live-evidence-4156bad5e3b0-r1` at `eedd4f1ba`, base `17d28238c098b4443d1289df5c4ed75e7cc2802e` (`mise run flaky:recurrence -- 0382 --base 17d28238c` answered open), Linux x86_64 (Linux host B, x64, 16 cores, shared with other worktrees' suites), Bun 1.4.4. The branch changes no file under `apps/web`, `packages`, `apps/desktop` or `e2e`.

- `mise run test:logged -- --name address-browser -- mise run test:browser`, eight workers, no retries, host load average 52 to 85 on 16 cores: 614 failed, 154 skipped, 1,116 passed (1.6 h), almost all `page.goto`/`page.reload` or locator waits hitting the 30 s test timeout. Five failing owners (`AgentAccountStatus`, `NativeAttachments`, `NativeHeldSend`, `NativeResumeSession`, `OpenCodePipelineTranscript`) then passed together with `--workers=2` (120.8 s).
- `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-browser-2 -- mise run test:browser` (one retry per test), load average 22 to 50: 22 failed, 11 flaky, 154 skipped, 1,697 passed (41.1 m). Failed on both attempts: mobile `AgentUsage.spec.ts:38`, `BackgroundTaskOutcome.spec.ts:47` (Agent and Bash Stop), `ChangeTracking.spec.ts:137`, `ClaudeInteractions.spec.ts:44` (form and url cards), `CoordinatorActions.spec.ts:445`, `DesignCanvas.spec.ts:50`, `DiffBase.spec.ts:3`, `MultiReviewFlow.spec.ts:1011` (four snapshots) and `:1129` (three zooms), `NativeAttachments.spec.ts:6`, `NativeHeldSend.spec.ts:3`, `OpenCodePipelineTranscript.spec.ts:34`, `ToolGroupFold.spec.ts:127`; desktop `PullRequestTranscriptPane.spec.ts:117` and `ToolGroupFold.spec.ts:127`. The errors were four `toBeLessThanOrEqual` geometry checks, `page.waitForEvent` and `page.reload` 30 s timeouts, and one closed browser context.
- Those 13 owning files together with `--workers=2` (load average about 8): 2 failed, 5 skipped, 249 passed (5.1 m). Every test above passed; the two failures were other `ToolGroupFold.spec.ts` cases, recorded with the owner's isolated runs in [0747](0747-tool-group-overflow-follow.md), [0793](0793-live-tool-group-overscan.md), [9980](9980-tool-group-inner-viewport-entries-absent.md) and [1012](1012-live-tool-fold-threshold-gap.md).

No implementation, assertion, timeout or skip changed between these runs. The failure count followed the host's load; the cause is unconfirmed.

## Triage note (2026-11-15)

Not changed; stays `open`. Umbrella case for component browser failures across 21 owners under parallel load; it is closed only as its owners are. The likely common lever is hang-watchdog defaults (`expect.timeout`, `timeout`) in the shared `e2e/playwright.config.ts`, left for a separate decision because the config serves every group's specs. Browser suites were not run.

## Recurrence — 2026-11-15 (legacy-retirement sweep review repairs)

Branch `legacy-retirement-8d61cbbc6765-r1` at `957d14c7c`, base `a8b89f1541e7abb6af36d45121593ae14640a3ca`, Linux x86_64, Bun 1.4.4. The branch's web changes do not touch these owners: its only change under `apps/web/src/components/chat` is a comment, and it changes none of the specs below or the component config.

- `mise run test:logged -- --name test-browser-rerun -- mise run test:browser` (default workers, one retry): 5 failed, 154 skipped, 1,745 passed (22.0 m). Failed on both attempts: desktop `CoordinatorActions.spec.ts:4` ("floating actions fit their icon, reopen with keyboard, and navigate": `getByTestId('anchor')` stayed empty instead of "assistant" for 5 s), desktop `TranscriptArrival.spec.ts:293` ("an entry entrance settles together with the automatic three-call fold": 89 against a limit of 1), desktop `ToolGroupFold.spec.ts:201` ("a live group growing below a released reader preserves their place with no-preference motion") and both projects' `ToolGroupFold.spec.ts:127` (recorded in [1012](1012-live-tool-fold-threshold-gap.md)). Neither `CoordinatorActions` nor `TranscriptArrival` failed in the same branch's review-preparation browser run.
- The three owning files together with one worker: `mise run test:logged -- --name browser-failing-owners -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/CoordinatorActions.spec.ts e2e/TranscriptArrival.spec.ts --workers=1` passed (exit 0, 254.7 s).

No implementation, assertion, timeout or skip changed. The cause is unconfirmed.

## Recurrence — 2026-11-16 (worker-count measurement for to-do 8201)

Branch `worker-saturation-82f71cefa2c7-r1`, base `a0920f1a7` (`mise run flaky:recurrence -- 0382 --base a0920f1a7` answered open), Linux host A (16 cores), no web or e2e change. Whole component suite in the loopback namespace, `--workers N`, no retries, the 120 s test budget, the host shared with other worktrees' builds:

- 8 workers, load median 64: 1,754 passed, 4 failed, 154 skipped (35.8 m). Besides 1012's two cases, desktop `MailTiles.spec.ts:92` (find reveals a match below the mail preview) and desktop `ToolGroupFold.spec.ts:201` (reduce motion), both assertion deadlines.
- 5 workers, load median 31: 1,755 passed, 3 failed (29.1 m). Besides 1012's two cases, desktop `CoordinatorActions.spec.ts:4` (`anchor` stayed empty for the 30 s assertion budget).
- 4 workers, load median 22: 1,758 passed, none failed (22.8 m).

Against the 150 failures of the 2026-11-15 Linux host C (x64, 12 cores) run (30 s budget, six workers), the 120 s budget leaves one or two load failures per whole run. The full table is in [testing-guide.md, Component suite workers](../../../development/testing-guide.md#component-suite-workers). No implementation, assertion, timeout or skip changed.

## Recurrence 2026-11-17 (frame clipboard review repair)

- **Branch and base:** `image-copy-download-aeea21f2f5ef-r1` at `8b05d8bcb`,
  base `00a44c9eb581a28cc7c5462eda5028e0f96c68bf`. The branch changes design
  copying and desktop clipboard validation, not the floating-notice implementation
  or this owner.
- **Complete command:** `ORKESTRATOR_REVIEW_VALIDATION=1 ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=7200000 mise run test:logged -- --name browser -- mise run test:browser`
  passed (2153.2 s), including the public-site phase. The component run scheduled
  1,922 cases with six workers and one retry. Passing raw output is deleted by
  the logged runner, so per-status totals were not retained.
- **Observed failure:** `[desktop-chromium] coordinator splits keep notices in their conversation pane`
  (`e2e/FloatingNotices.spec.ts:133`) timed out after 30 s at line 150:
  the minimized first-pane notice was expected to be focused but was inactive.
  It recovered on the configured retry.
- **Evidence:** `output/fix-validation/browser-complete-summary.json`,
  `output/fix-validation/browser-complete-status.json`, and
  `output/fix-validation/browser-complete-attempt/FloatingNotices-coordinato-29255--in-their-conversation-pane-desktop-chromium/trace.zip`
  in the observing worktree.
- **Unchanged owner alone:** `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name fix-notices-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/FloatingNotices.spec.ts --workers=1 --retries=0`
  passed (22.3 s).
- **Recurrence check:** `mise run flaky:recurrence -- 0382 --base 00a44c9eb581a28cc7c5462eda5028e0f96c68bf --registry-ref origin/main`
  reported `open`. No notice implementation, assertion, deadline or skip was
  changed. The cause remains unconfirmed.

## Recurrence 2026-12-06 (terminal identity deadline review repair)

- **Branch and base.** `fix-failing-tests-6c06d4845153-r1` at `aaea21bc0`,
  base `a6acb1ed3664794fd129b2cb9006abc9b0c806b4`. The failing fixture
  renders the actions panel with a local React state callback for navigation.
- **Aggregate run.** `mise run test:logged -- --name findings-browser -- mise run test:browser`
  used five Chromium workers. The component suite reported 2,049 passed,
  166 skipped and one failure in 871.9 s. The command exited 1 before the
  public-site phase.
- **Failure.** The mobile Chromium case `floating actions fit their icon, reopen with keyboard, and navigate`
  (`e2e/CoordinatorActions.spec.ts:4`) timed out after 30 s at line 26.
  The navigation's `anchor` output stayed empty when the test expected `assistant`.
  The compressed log is `/tmp/orkestrator-test-run.4JjosM/findings-browser.log.gz`.
- **Isolated run.** `mise run test:logged -- --name findings-coordinator-owner --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/CoordinatorActions.spec.ts --workers=1 --output output/playwright/findings-coordinator-owner`
  passed all 38 tests in 123.5 s. The failure matches the previously recorded
  empty-anchor assertion. Its cause remains unconfirmed.
- **Recurrence check.** `mise run flaky:recurrence -- 0382 --base a6acb1ed3664794fd129b2cb9006abc9b0c806b4 --registry-ref origin/main`
  reported `open`.

## Recurrence 2026-12-07 (terminal drag and find review)

- **Branch and base.** `terminal-drag-paint-29e61dfb19cc-r1` at reviewed commit
  `ce6ff45eb62b086d05a274840be2ba5d7858fa5f`, base
  `8c206a56f3e1489958ed343f6a007d7662edd3c0`.
- **Aggregate run.** `mise run test:logged -- --name browser -- mise run test:browser`
  ran 2,236 component cases with eight workers. It reported 2,067 passed,
  166 skipped, one flaky and two failed (15.6 minutes).
- **Failure.** Mobile Chromium's `floating actions fit their icon, reopen with
  keyboard, and navigate` in `e2e/CoordinatorActions.spec.ts:4` timed out after
  30 s at line 26. The `anchor` output remained empty when the test expected
  `assistant`. The review package labels the case flaky because it passed on
  retry. The diagnostic is in its `validation-03.stderr.txt` artifact.
- **Isolated run.**
  `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name findings-coordinator-owner --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/CoordinatorActions.spec.ts --workers=1 --retries=0 --output output/playwright/findings-coordinator-owner`
  passed all 40 tests in 121.0 s. The spec and action navigation code stayed
  intact. The cause of the empty anchor remains unconfirmed.
- **Recurrence check.** `mise run flaky:recurrence -- 0382 --base 8c206a56f3e1489958ed343f6a007d7662edd3c0 --registry-ref origin/main`
  reported `open`.

## Observation 2026-12-07 (loading primitives review)

Review preparation at `a03b68546864101ed982f7963636c2c22dc67393`, base
`8c206a56f3e1489958ed343f6a007d7662edd3c0`, ran
`mise run test:logged -- --name browser -- mise run test:browser` with eight
workers. Playwright reported 2,064 passed, four failed, two flaky and 166
skipped in 17.8 minutes. The following cases passed the runner's retry:

- Mobile `e2e/ProjectMachineSwitcher.spec.ts:25`, “touch opens the Machine
  list inside Tools and returns focus on dismissal”. The Machine combobox
  remained unfocused at the 30-second assertion deadline.
- Desktop `e2e/TranscriptArrival.spec.ts:288`, “content updates and another
  append preserve an active entrance and following”. Four samples showed the
  entrance animating, and the test expected more than four.

Each complete owner then exited successfully with one worker and no retries.
The commands used the repository's free-port launcher:

```sh
mise run test:logged -- --name findings-machine-owner -- env PLAYWRIGHT_HTML_OPEN=never bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/ProjectMachineSwitcher.spec.ts --workers=1 --retries=0 --reporter=line --output=output/playwright/findings-machine
mise run test:logged -- --name findings-arrival-owner -- env PLAYWRIGHT_HTML_OPEN=never bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptArrival.spec.ts --workers=1 --retries=0 --reporter=line --output=output/playwright/findings-arrival
```

The owner runs took 13.0 seconds and 50.3 seconds respectively. The initial
diagnostics are in `validation-07.stderr.txt` in review package directory
`review-validation-c71c7d45-ad8a-4917-91fd-92d75fa274ef`. The recurrence check
reported case 0382 open. The cause of either intermittent assertion remains
unconfirmed.

## 2026-12-08 environment switch review recurrence

Review preparation at `10bc04616872acd09cf1b3ad109bd0539cab38c7`,
base `e8b97dc8533103b86b954323d9b6ecabc2e952e6`, ran
`mise run test:logged -- --name browser -- mise run test:browser`.
Playwright used eight workers and reported 2,083 passed, two failed, one
flaky and 166 skipped. Mobile `e2e/ProjectMachineSwitcher.spec.ts:25`, “touch opens the Machine
list inside Tools and returns focus on dismissal”, failed after 33.3 s
because the Machine combobox was still unfocused at the 30 s assertion.
Retry 1 passed in 3.5 s.

The complete owner exited 0 in 26.9 s with one worker and retries disabled
during Address Findings. The test and its focus handling were left intact.
`mise run flaky:recurrence -- 0382 --base e8b97dc8533103b86b954323d9b6ecabc2e952e6`
classified it as an open recurrence.

```sh
mise run test:logged -- --name findings-machine-owner -- env PLAYWRIGHT_HTML_OPEN=never bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/ProjectMachineSwitcher.spec.ts --workers=1 --retries=0 --reporter=line --output=output/playwright/findings-machine
```

## Sweep note (2026-12-08, web-ui flake sweep)

Stays `open`; not worked directly. This umbrella closes only as its owners
do, and its recent recurrences (2026-12-06 and 2026-12-07) name owners with
causes of their own rather than one shared lever:

- `e2e/CoordinatorActions.spec.ts:4` (the `anchor` output stayed empty), the
  most frequent owner since 2026-11-15. Not investigated: the Coordinator
  panel is being changed by the in-flight ui-performance 2003 work, which this
  sweep was told to leave alone. It needs its own case once that lands.
- `e2e/ProjectMachineSwitcher.spec.ts:25` (Machine combobox not focused at
  the deadline). The same sweep resolved
  [10118](10118-project-search-machine-filter-focus.md), a Radix menu whose
  focus moves in a timeout after the key, which a loop pressing keys faster
  than that loses; this owner presses no ArrowDown loop, so that cause is
  not assumed here.
- `e2e/TranscriptArrival.spec.ts:288` (four entrance samples, more
  expected). Not investigated.

Owners resolved by this sweep that the umbrella's earlier runs listed:
`ToolGroupFold.spec.ts` growing groups ([0793](0793-live-tool-group-overscan.md))
and `InspectorTranscriptHide.spec.ts` ([9981](9981-inspector-reader-place-webkit-restore.md)).
`mise run flaky:recurrence -- 0382 --base 922113751 --registry-ref origin/main`
answered `open`. Needed: one case per remaining owner with its trace.


## Observation 2026-12-09 (sidebar navigation review)

Review preparation at `9152d3444356bb68c27c60d31a2c529f20c40605`, base
`c99e02ba0c402d1128360f123031099f24ce8fb7`, ran `mise run test:browser`
with six workers and one retry. Playwright reported 2,115 passed, six failed,
one flaky and 168 skipped in 47.4 minutes. Mobile
`e2e/TranscriptArrival.spec.ts:288`, “content updates and another append
preserve an active entrance and following”, observed four animating samples
and expected more than four. It failed in 5.4 s and passed on retry in 5.7 s.
The desktop variant failed both attempts and remains undetermined in the
review package.

The complete mobile owner passed with one worker and retries disabled
(38.8 s). The test and animation code remain as before. The cause of the
intermittent sample count is unconfirmed. The recurrence check against the
recorded base reported case 0382 open.

```sh
mise run test:logged -- --name address-transcript-arrival-mobile-owner -- env -u NODE_ENV bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptArrival.spec.ts --project mobile-chromium --workers 1
```

The original diagnostics are in `validation-06.stdout.txt` in review package
directory `review-validation-cef267bd-fb83-444b-8c32-f94f17f49ec3`.

## Mobile Machine switcher focus (2026-12-12)

The federation network-bytes Address Findings browser run on reviewed commit
`6fc9f491c86df42ffb92fb9ffe825e2d2bde3904` plus fixes, based on
`ba5c2c8e33d0ecc2ef2c37db644f0805bd488469`, ran with five workers and no
retries. Mobile `e2e/ProjectMachineSwitcher.spec.ts:25`, “touch opens the
Machine list inside Tools and returns focus on dismissal”, timed out after
30 s at the focus assertion on line 58. The Machine combobox stayed inactive
after dismissal. The complete owner passed with one worker in 29.1 s
(four passed and four skipped across the two viewport projects):

```sh
mise run test:logged -- --name address-machine-switcher-isolated --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --output output/playwright/address-machine-switcher --workers=1 e2e/ProjectMachineSwitcher.spec.ts
```

The recurrence check against `origin/main` classified it as an open recurrence.

## Mobile Machine switcher focus, default build model review (2026-12-12)

The default-build-model Multi Review ran `mise run test:browser` on reviewed
commit `69a5327ee916ef113d0b4b63e83ab7ebd74d0480`, based on
`625172b47e918257ee6e20e9a3b298fdb9ace9be`. Mobile
`e2e/ProjectMachineSwitcher.spec.ts:25`, “touch opens the Machine list inside
Tools and returns focus on dismissal”, failed after 34.8 s at the focus
assertion on line 58: the Machine combobox stayed `inactive` after dismissal.
Its runner retry passed in 5.7 s. The run reported 2159 passed, 1 flaky,
2 failed (unrelated `KeyInformationTab` hydration) and 168 skipped in 24.2 min.
The branch changes agent settings only; it touches no Machine switcher,
Tools dialog or focus code. `mise run flaky:recurrence -- 0382 --base
625172b47e918257ee6e20e9a3b298fdb9ace9be` reported the case open. The original
diagnostics are in `validation-06.stdout.txt` in review package directory
`review-validation-1e09e480-7007-4f01-8c05-cb3d9f1cc130`.

## Recurrence 2026-12-12 (coordinator animation review repair)

The coordinator-animation Address Findings browser run (`mise run test:logged
-- --name browser -- mise run test:browser`) on branch
`coordinator-animation-c2049ca52329-r1` at `c017b876e`, based on
`ae7e3209d0f8d6416ee2a143c05ee8136c2e865e`, reached the 30-minute group
deadline after about 2,030 of 2,332 starts, as the review's own run at
`104e18a58` had. Before the deadline it named three assertion failures in
owners the branch does not touch:

- mobile `e2e/NativeTranscriptAnnotations.spec.ts:42`, “Enter in an
  annotation comment returns to the draft and the next Enter sends” (the
  composer still held the draft after Enter, 30 s);
- desktop `e2e/NativeTranscriptAnnotations.spec.ts:42`, the Escape variant;
- mobile `e2e/TranscriptArrival.spec.ts:288`, “content updates and another
  append preserve an active entrance and following”.

The desktop cases reported after the deadline (RepositoryEnvironmentList and
RemoteEnvironmentRows) were interrupted by the runner's SIGTERM ("Test was
interrupted", "Target page, context or browser has been closed"), not
assertion failures. Both owners passed complete with one worker, together
with KeyInformationTab, KeyboardShortcuts and RepositoryEnvironmentList (160
passed, 2 skipped; the only failures were the KeyInformationTab read-error
fixture, repaired in `c017b876e`):

```sh
mise run test:logged -- --name browser-owners -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts --workers 1 e2e/RepositoryEnvironmentList.spec.ts e2e/KeyInformationTab.spec.ts e2e/NativeTranscriptAnnotations.spec.ts e2e/TranscriptArrival.spec.ts e2e/KeyboardShortcuts.spec.ts
```

`mise run flaky:recurrence -- 0382 --base ae7e3209d` classified it as an open
recurrence.

### 2026-12-13 — multiline decision options

On base `ea7fb9c71`, `mise run test:logged -- --name decision-test-browser -- mise run test:browser`
ran five workers without retries. Mobile Chromium failed
`e2e/ProjectMachineSwitcher.spec.ts:25`, “touch opens the Machine list inside Tools and returns focus on dismissal”.
At line 58, after the outside tap dismissed the list, the Machine combobox
remained inactive for the 30,000 ms focus assertion. The component run
reported 2,171 passed, 168 skipped and one failure in 20.0 minutes.
Evidence is in `/tmp/orkestrator-test-run.MUfFMH/decision-test-browser.log.gz`.
Both decision wrapping cases passed. The public-site suite passed separately.

The complete switcher file passed with one worker in 18.8 seconds.
`mise run flaky:recurrence -- 0382 --base ea7fb9c71` reported the case open.
The observation matches the prior dismissal failure. Its cause remains unknown.

```sh
mise run test:logged -- --name machine-switcher -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --output=output/agent-testing/decision-cb5d26/machine --workers=1 e2e/ProjectMachineSwitcher.spec.ts
```

Review validation of the same branch (commit `da90f6d08`, merge base
`ea7fb9c71`) ran `mise run test:logged -- --name browser -- mise run test:browser`
for 18.8 minutes. Mobile Chromium failed both
`e2e/NativeTranscriptAnnotations.spec.ts:42` cases, “Enter in an annotation
comment returns to the draft and the next Enter sends” and its Escape variant,
and both failed again on the runner retry. Each waited 30,000 ms at line 84 for
the “Message Codex” composer to empty after Enter; it still held “Please revise
this header”. Desktop Chromium passed both. This is the composer symptom
recorded above for the coordinator-animation review. The branch changes only
the Codex question card, its fixture and its own spec; nothing the annotation
fixture renders.

The complete annotation owner then passed on both projects, beside the question
card and message-spacing specs, in 12.6 seconds:

```sh
mise run test:logged -- --name question-card-browser -- bash -c 'bun check -p e2e/tsconfig.json && bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/NativeAsyncQuestionCard.spec.ts e2e/NativeMessageSpacing.spec.ts e2e/NativeTranscriptAnnotations.spec.ts'
```

`mise run flaky:recurrence -- 0382 --base ea7fb9c71` reported the case open.

### Recurrence 2026-12-13: durable project removal review fixes

Observed on branch `durable-project-removal-b6440f536fa3-r1` (base
`132e3f1f8`) while rerunning `mise run test:browser` after the review fixes.
The component suite ran 2,342 cases with the default workers: 2,173 passed,
168 skipped and one failed, the mobile
`e2e/ProjectMachineSwitcher.spec.ts:25` case ("touch opens the Machine list
inside Tools and returns focus on dismissal"). It failed with
`expect(locator).toBeFocused()` against the Tools dialog's Machine combobox
(`inactive` after 30 s), as in the earlier recurrences. The branch changes
project removal and its dialog; nothing the Machine switcher renders.

The complete owner then passed with one worker (4 passed, 4 skipped, 10.7 s):

```sh
bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/ProjectMachineSwitcher.spec.ts --workers=1
```

`mise run flaky:recurrence -- 0382 --base 132e3f1f8` reported the case open.

### Project sync integrity review (2026-12-13)

Review preparation for reviewed commit `0999ab8a559b388a593545b1867ce34dae18ec5a`
(merge base `7b778826866dfece4c650a7f6c090b4ac4b19cc0`) ran
`mise run test:logged -- --name browser -- mise run test:browser`, which exited
1 after 1,148.9 s: 2,173 passed, 168 skipped and one failed. Desktop
`e2e/TranscriptArrival.spec.ts:288` ("content updates and another append
preserve an active entrance and following") sampled three animating frames at
line 334 where it expects more than four, and failed its retry too. The
triage labelled it `undetermined` (`not-import-traceable`); the branch changes
settings saves and project notes, not the transcript. The Address Findings
stage reran the complete owner with one worker:

```sh
bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptArrival.spec.ts --workers=1
```

It passed on both projects in 101.8 s. `mise run flaky:recurrence -- 0382 --base 7b778826866dfece4c650a7f6c090b4ac4b19cc0`
reported the case open.

### Recurrence 2026-12-13: queued-prompt transfer review fixes

Branch `queued-prompt-recovery-6df3de2be639-r1`, base `7b7788268`.
`mise run test:browser` with the default workers reached the 30-minute group
deadline at 2,153 of 2,342 starts. Before it, three cases failed:

- mobile `e2e/NativeTranscriptAnnotations.spec.ts:42` (Enter): the composer
  kept "Please revise this header" after Enter;
- mobile `e2e/TranscriptArrival.spec.ts:288`: `toBeGreaterThan(4)` received 3;
- desktop `e2e/RichTranscriptPerf.spec.ts:4`: the perf stream row was not
  found within 30 s.

A three-owner rerun with the default workers failed mobile
`TranscriptArrival.spec.ts:288` and desktop `NativeTranscriptAnnotations.spec.ts:42`
(Escape) the same way (30 passed, 2 failed, 59.8 s). The three complete owners
then passed with one worker (85.5 s):

```sh
bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 e2e/NativeTranscriptAnnotations.spec.ts e2e/TranscriptArrival.spec.ts e2e/RichTranscriptPerf.spec.ts
```

The owners the deadline cut short (desktop `StaticHtmlTranscript` onward, 30
files) passed in a desktop-only run (187.5 s), and the public-site suite passed
(45.5 s). The branch changes queued-prompt transfer and compose-draft
persistence; the same annotation cases failed the same way on 2026-12-12 and
earlier on 2026-12-13 on branches without it (see above). `mise run flaky:recurrence -- 0382 --base 7b7788268` reported the case
open.
### Recurrence 2026-12-13: fleet update review fixes

Observed on branch `fleet-update-orchestration-683b9f498377-r1` (base
`161227e2a`) while rerunning `mise run test:browser` after the review fixes,
with the host load average between 45 and 59. A first run hit the 30-minute
`test:logged` absolute deadline after naming NativeTranscriptAnnotations
`:42` (mobile Enter and Escape), mobile TranscriptArrival `:288` and
TranscriptArrival `:260`, and DesignCanvasAccessibility `:364`; it was
rerun with `ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=5400000`. That run completed
the component suite in 33.5 minutes: 2,173 passed, 168 skipped and one
failed, desktop `e2e/TranscriptArrival.spec.ts:288` ("content updates and
another append preserve an active entrance and following"), which counted
four animating samples (`expect(...).toBeGreaterThan(4)`, received 4). The
branch changes the fleet update coordinator, the Machines settings page and
its fixture; nothing a transcript renders.

The first one-worker owner rerun failed the same assertion on mobile (23
passed, one failed, 1.9 min). A second one-worker owner rerun passed all 24
cases on both projects (82.2 s):
```sh
bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptArrival.spec.ts --workers=1
```

`mise run flaky:recurrence -- 0382 --base 161227e2a` reported the case open.
The animation sampling case still needs a case of its own.

### Project sync integrity Address Findings rerun (2026-12-14)

On branch `project-sync-integrity-a6059d12e8ee-r1` at `08c182b5f` (merge base
`473c88c49`), the Address Findings stage reran
`mise run test:logged -- --name browser -- mise run test:browser` while the
host's 15-minute load average was about 40. The group hit the runner's
1,800,000 ms deadline at test 2,073 of 2,348 and was terminated. Before
that, three tests had failed: `e2e/NativeTranscriptAnnotations.spec.ts:42`
("Enter in an annotation comment returns to the draft and the next Enter
sends") on both projects, where the composer was still not empty 30 s after
Enter (line 84), and its mobile "Escape" variant. The deadline also interrupted
five tests that were running at that moment, in `SidebarActivitySort.spec.ts:52`
and `SidebarActivityProbe.spec.ts`. Each failed with "Test was interrupted"
or a closed page. A mobile AutoPipeline failure from the same run is recorded
in case 10279.

Once load had fallen to about 3, the four owners passed together with two
workers (`PASS browser-owners`, 58.0 s):

```sh
bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/NativeTranscriptAnnotations.spec.ts e2e/AutoPipeline.spec.ts e2e/SidebarActivitySort.spec.ts e2e/SidebarActivityProbe.spec.ts --workers=2
```

The exact recorded command then passed in full (`PASS browser`, 1,164.8 s).
`mise run flaky:recurrence -- 0382 --base 473c88c49` reported the case open.

### Environment lifecycle review fixes (2026-12-13)

Review validation of `distributed-env-lifecycle-667c023795f0-r1` (base
7b7788268) ran `mise run test:browser`: 2,168 passed, 3 flaky, 3 failed. The
branch changes environment lifecycle commands, the sidebar and the create
dialog, but no transcript, annotation or composer code.

- Desktop CoordinatorActions `:319` ("with reduced motion the jump glow shows
  without fading and is removed") threw `getBoundingClientRect` of null in
  `measureJumpGlow`, then passed on the Playwright retry.
- Desktop NativeTranscriptAnnotations `:42` (Enter and Escape) failed both
  attempts: "Message Codex" stayed non-empty.
- Desktop TranscriptArrival `:288` failed both attempts: 1 animating sample,
  more than 4 expected.

On 2026-12-14 the four owners were rerun together with one worker, at head
b00526991 (71 passed, 3 failed, 6.7 min):

```sh
bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/GitHubCliSetup.spec.ts e2e/CoordinatorActions.spec.ts e2e/NativeTranscriptAnnotations.spec.ts e2e/TranscriptArrival.spec.ts --workers=1
```

CoordinatorActions passed in full. The desktop annotation and arrival cases
passed, but the mobile NativeTranscriptAnnotations `:42` cases (Enter and
Escape; the draft was not cleared) and mobile TranscriptArrival `:288`
(3 animating samples) failed. These are not flakes by this register's rule,
since they failed alone; with the 2026-12-13 annotation failure recorded
above for another branch, they look like a failure shared with origin/main,
but that was not checked here. They remain unresolved.
`mise run flaky:recurrence -- 0382 --base 7b7788268 --registry-ref origin/main`
reported the case open.

### Recurrence 2026-12-14: durable backend sessions review fixes

Observed on branch `durable-backend-sessions-2e83a7befd17-r1` (base
`f7bfeb4b4`) while rerunning `mise run test:logged -- --name browser -- mise
run test:browser` after the review fixes, with the host's load average
around 30 to 50. Both mobile `e2e/NativeTranscriptAnnotations.spec.ts:42`
cases failed again: after Enter the `Message Codex` composer still held the
draft (`toBeEmpty` timed out after 30 s). The run then reached the runner's
30-minute group deadline at 1,971 of 2,342 starts. The desktop
`RemoteEnvironmentRows` and `ReadCoordinator` cases were in progress, and
Playwright reported them as interrupted (`Target page, context or browser
has been closed`). The branch changes tab actions, forks and terminal
launches, not the annotation composer.

The complete annotation owner then passed on both projects with one worker
(13.7 s):

```sh
mise run test:logged -- --name annotations-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --output=output/agent-testing/addr-2e83/annotations --workers=1 e2e/NativeTranscriptAnnotations.spec.ts
```

The 62 desktop spec files that run from `ReadCoordinator` onward, which the
deadline cut off, passed together on `desktop-chromium` with the default
workers (174.4 s). The public-site suite also passed (23.7 s).

`mise run flaky:recurrence -- 0382 --base f7bfeb4b4` reported the case open.

Feature build flow review fixes (2026-12-14, `feature-build-flow-8280dadaafc7-r1`
at `bbcd63fd8`, merge base `5b0c948ee`; the branch does not touch the native
composer or annotations). A first `mise run test:browser` under `test:logged`
reached the 30-minute absolute deadline at 1,446 of 2,348 tests; before that,
mobile `e2e/NativeTranscriptAnnotations.spec.ts:42` "Enter in an annotation
comment returns to the draft and the next Enter sends" kept the draft after
Enter, and the four DesignCanvas failures were contexts closed by the deadline
kill. The complete owner then passed alone with `--workers=1` (23.2 s). The
rerun with `ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=6600000` (four workers, no
retries) finished: 2,177 passed, 168 skipped, 3 failed in 51.2 min; the same
Enter case failed on both mobile and desktop. The complete owner, run together
with `e2e/AutoPipeline.spec.ts` with `--workers=1`, passed on both projects
(128.9 s). `mise run flaky:recurrence -- 0382 --base 5b0c948ee --registry-ref origin/main`
reported the case open.

## Web UI sweep (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The recurrence check against origin/main reported open.
The six-worker Chromium selection (`wcase`, four cores, four repetitions,
no retries) passed 124, skipped 24 by project and failed 12 in 8.9 minutes.
The logged failure was `/tmp/orkestrator-test-run.P7SStM/wcase.log.gz`.
The load average exceeded 80 during the run.

- **Annotation send.** 12/16 passed. On mobile Escape twice and desktop
  Enter and Escape once each, the draft stayed after Enter for 30 seconds.
  The trace showed a session read refusal. After the first two tokens,
  background refresh asks for state and transcript together. The held-send
  fixture threw on that command, invalidating session state before dispatch.
  A temporary probe delayed typing six seconds and recorded rejected
  command names. Both mobile paths failed before with
  `get_native_agent_live_update` rejected and both passed after
  `NativeHeldSendFixture.tsx` answered it from the same snapshots as the
  separate reads. The probe was removed.
- **Arrival.** 1/8 passed. The other runs counted zero to three animating
  samples against a minimum of five. The painted-frame probe discards late
  callbacks, so 300 ms of wall time does not guarantee five usable paints.
  `TranscriptArrival.spec.ts` holds the animation clock across both commits,
  checks identity and start time, steps the entrance through five sampled
  paints, then lets it finish. The sample minimum and every bottom-gap
  assertion remain in place.
- **Stress.** After rebuilding the fixture, `wfix` passed 48/48 including
  12/12 annotation sends and 6/6 arrivals under six-worker contention.
  The complete annotation, held-send and arrival files passed 72/72 with
  three workers and two repetitions.
- **Still open.** Mobile Machine Switcher passed 3/4. Escape restored focus
  but after the outside tap at (35, 67), the closed combobox remained
  inactive for 30 seconds at line 58. The unchanged mobile owner passed
  twice (6 passes, 2 desktop skips). A temporary event probe with four
  workers on two cores passed 10/10. In every passing probe the compatibility
  mousedown preceded combobox focus. The failing trace lacks that order.
  Capture focus, blur and pointer targets during a failing dismissal before
  changing focus restoration. The older aggregate startup and deadline
  failures also remain unattributed.

### Reproduction commands

Run the build and exports for each revision, then run `wcase` on the base
and the other selections on the repaired tree. Other cases in this folder
cite this setup. Each invocation has its own Playwright output directory.

```bash
export ORKESTRATOR_HOST_REACHABILITY_CHECK=off
D=$(mktemp -d)
RUNNER_TEMP=$D GITHUB_OUTPUT=$D/build mise run test:logged -- --name wfixture -- bash scripts/build-component-fixture.sh
source "$D/build"
export ORKESTRATOR_E2E_FIXTURE_SERVER=prebuilt ORKESTRATOR_E2E_FIXTURE_OUT_DIR=$directory ORKESTRATOR_E2E_FIXTURE_DIGEST=$digest
mise run test:logged -- --name wcase --show-output -- taskset -c 6-9 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=6 --retries=0 --repeat-each=4 --output=output/playwright/wcase --reporter=list e2e/{GlobalStyles,MobileAppShellLayout,MergeReadyShimmer,PaneBreakpoint,ToolGroupFold,ChangeTracking,ProjectMachineSwitcher,NativeTranscriptAnnotations,TranscriptArrival,TranscriptListRenders,CloseRetention}.spec.ts -g 'connecting NativeChatShell|real 16px|long mobile titles|remote waiting|split panes keep|nearby inner scrolling|short and restored|a waiting group that fits|unreachable image|touch opens the Machine|in an annotation comment returns|content updates and another append|rows hold still|closing a Pi tab'
mise run test:logged -- --name wfix --show-output -- taskset -c 6-9 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=6 --retries=0 --repeat-each=3 --output=output/playwright/wfix --reporter=list e2e/{TranscriptArrival,NativeTranscriptAnnotations,ComposerNarrowTools,NativeHeldSend}.spec.ts -g 'content updates and another append|in an annotation comment returns|chat column|a held send survives|a held send refused'
mise run test:logged -- --name wfullowners --show-output -- taskset -c 2-5 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=3 --retries=0 --repeat-each=2 --output=output/playwright/wfullowners --reporter=list e2e/{TranscriptArrival,NativeTranscriptAnnotations,NativeHeldSend}.spec.ts
mise run test:logged -- --name wfocus --show-output -- taskset -c 10-12 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --repeat-each=2 --output=output/playwright/wfocus --reporter=list e2e/ProjectMachineSwitcher.spec.ts --project=mobile-chromium
```

### Rework recurrence (2026-12-16)

On Linux at `5f3a059d8`, base `fc552f5ce`, the six-worker run on four CPUs
passed 130/132 in 195.1 s. Both failures were in mobile Chromium in
`e2e/TranscriptArrival.spec.ts`. The repaired content-update test at line
288 passed all six executions. The complete file passed 24/24 alone in
57.5 s. `mise run flaky:recurrence -- 0382 --base fc552f5ce` returned open.

- “a row arriving for a follower grows in while the transcript stays at its end”
  (line 151) counted three animating samples where it expected more than
  four. Capture discarded frame timestamps alongside animation progress to
  distinguish delayed probe samples from a shortened entrance.
- “a short tool body handles an arriving call when crossing” (line 373)
  missed `data-transcript-arrival` at line 428 within 30 s. Trace snapshots
  showed the marker at 33453 and 33676 ms around the assertion start at
  33585 ms. The marker can disappear between browser and runner reads.
  Check the entry identity and mutation timing in the page during a miss
  before changing the crossing test.

```bash
export ORKESTRATOR_HOST_REACHABILITY_CHECK=off
mise run test:logged -- --name webui-r2-repeat --show-output -- taskset -c 6-9 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=6 --retries=0 --repeat-each=3 --output=output/playwright/webui-r2-repeat --reporter=dot e2e/{ComposerNarrowTools,NativeTranscriptAnnotations,NativeHeldSend,TranscriptArrival}.spec.ts
mise run test:logged -- --name webui-r2-arrival --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output=output/playwright/webui-r2-arrival --reporter=dot e2e/TranscriptArrival.spec.ts
```

### Recurrence 2026-12-19 (composer focus-hold review, address findings)

Recorded review validation of branch `prevent-draft-input-4c8d25157aad-r1`
(base `f4f3297a4`) ran the browser suite with the default worker count.
`e2e/NativeTranscriptAnnotations.spec.ts:42`, “Escape in an annotation
comment returns to the draft and the next Enter sends”, failed once and
passed on the runner retry, which labelled it flaky. The branch changes
when the composer reports focus to the backend (`useMailDraftFocus`). It
does not change annotation or draft-clearing behaviour. The complete
owner then passed alone with one worker and no retries
(`annotations-owner`, 21.1 s). `mise run flaky:recurrence -- 0382 --base
f4f3297a4` returned open.

```bash
NODE_ENV= ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name annotations-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/NativeTranscriptAnnotations.spec.ts --workers=1 --retries=0 --output=output/rerun/annotations-owner --reporter=line
```

### Recurrence 2026-12-21 (home-composer mentions, address findings)

Rerunning the recorded browser validation of branch
`project-environment-mentions-3c50ac94ca5e-r1` (base `689ae27c2`, tested
at `cbdad1925`) on free ports, with host load around 26–37 on 18 cores,
`[mobile-chromium] e2e/MultiReviewFlow.spec.ts:1099`, “findings and
reviewer actions share one row at the wrap threshold”, failed its row
assertion: the badge's vertical offset from the actions was 28.5 px where
the test allows at most 1. The branch changes the home composer's mention
menu, not the Multi Review layout. The complete owner then passed alone
(mobile project, with `e2e/TranscriptPaging.spec.ts` in the same
invocation; the two failures in that run were TranscriptPaging cases that
also fail with every branch source change reverted to the base, so they
are not part of this flake). The same aggregate run hit its 30-minute
group deadline before finishing. `mise run flaky:recurrence -- 0382
--base 689ae27c2` returned open.

```bash
ORKESTRATOR_E2E_PORT=<free> ORKESTRATOR_PUBLIC_E2E_PORT=<free> mise run test:logged -- --name browser -- mise run test:browser
```

### Recurrence 2026-12-22 (failing-check actions review, address findings)

Branch `fix-pr-checks-da865d12b89c-r1` (base `27af89592`), which changes the
pull request viewer and not the Tools popover or the machine picker. Mobile
`e2e/ProjectMachineSwitcher.spec.ts:25`, “touch opens the Machine list inside
Tools and returns focus on dismissal”, failed both attempts (33.3 s and
33.5 s) in the recorded `cd '.' && mise run test:browser` at `f7de37419`, which
was interrupted before it finished (exit 130). Review triage: undetermined.

It also failed without the rest of the suite, so parallel suite load is not
needed. With `origin/main` at `a98e479ee` merged in, it failed once in a
one-worker run of three owners, and 3 of 8 repeats failed in the run below
(two workers, host load about 19 on 12 cores). Every failure whose output was
read is at `:58`: after the tap on the Tools panel's padding closes the list,
the Machine combobox never gets focus back. The same assertion after Escape
(`:49`) passed. The cause is not confirmed. No assertion, deadline, retry or
skip changed. `mise run flaky:recurrence -- 0382 --base 27af89592
--registry-ref origin/main` returned open.

```bash
mise run test:logged -- --name machine-switcher-repeat -- env NODE_ENV= PLAYWRIGHT_HTML_OPEN=never bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --output=output/playwright/findings-machine --workers=2 --retries=0 --repeat-each=8 --project=mobile-chromium --reporter=line e2e/ProjectMachineSwitcher.spec.ts:25
```

## Progress note validation (2026-12-22)

- Base `120eaf34a9ff3887499bcef654330872f825d0b0`, head `dcc117a62a74f367542bfaefad205b958050fa1d`. The recurrence check returned `open`.
- `e2e/ProjectMachineSwitcher.spec.ts:25` — `touch opens the Machine list inside Tools and returns focus on dismissal`.
- `mise run test:logged -- --name note-test-browser --show-output -- mise run test:browser` on Linux with five workers. The component run had 2,367 passes, 179 skips and two failures (21.4 min).
- Mobile Chromium timed out at line 58 after the outside tap closed the list. The Machine combobox was inactive after 30 seconds (expected focused). The same dismissal has failed in earlier runs. The cause is unconfirmed.
- Isolated rerun with `mise run test:logged -- --name note-switcher --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts ProjectMachineSwitcher.spec.ts` — 4 passed, 4 skipped (5.5 s).

## Worker settings layout review (2026-12-23)

- Base `0fc289553`, head `23cef6fa1` (`responsive-machine-settings-d9089790791c-r1`), which changes the machine settings popup and not the Tools popover or the machine picker. The recurrence check returned `open`.
- Mobile `e2e/ProjectMachineSwitcher.spec.ts:25` — `touch opens the Machine list inside Tools and returns focus on dismissal` — failed once and passed on the runner's retry in the recorded `cd '.' && mise run test:browser`, which stopped at its 30-minute deadline (1,434 passed, 1 failed, 1 flaky, 5 interrupted, 1,044 not run). Review triage: flaky.
- The complete owner passed in a two-worker run without retries, together with `CoordinatorActions.spec.ts` (44 passed, 4 skipped, 2.9 min; see case 9924). No assertion, deadline, retry or skip changed.

```bash
mise run test:logged -- --name findings-recorded-owners --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/CoordinatorActions.spec.ts e2e/ProjectMachineSwitcher.spec.ts --workers=2 --retries=0 --output=output/playwright/findings-owners
```

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux, Chromium, more Playwright workers than cores (eight
workers on two to four cores). Three of the owners listed here had a cause of
their own and are fixed:

| Owner | Cause | Before | After |
| --- | --- | --- | --- |
| `ProjectMachineSwitcher.spec.ts` “touch opens the Machine list…” | A fault in the product. The tap that closes the list sends its `mousedown` when the finger lifts. If the list had already closed and given focus back by then, that `mousedown` took it away again. | 1 of 14 failed; 11 of 120 traced taps lost focus | 14 of 14 |
| `TranscriptArrival.spec.ts` entrance cases | The test sampled a short CSS animation on the real clock, and a busy page had finished it. | 12 of 24 failed | 24 of 24 |
| `CoordinatorActions.spec.ts` glow cases | The same, for the glow around the target message. | 8 of 24 failed | 36 of 36 |

- **Machine switcher fix:** `apps/web/src/components/ui/dismissing-touch.ts`,
  used by the shared `Select` and by modal dropdown menus, stops the closing
  tap's own `mousedown` from moving focus. The new case “a finger that lifts after the list has closed
  leaves focus on the Machine switcher” orders the events itself: it failed 6
  of 6 without the fix and passed 6 of 6 with it. Those runs slept 100 ms
  after the lift; since the review it waits for the `mousedown` itself
  (`e2e/slow-tap.ts`). `FocusVisibility.spec.ts` has the same case for the
  dropdown menu; its own failure is [11123](11123-menu-misses-touch-as-it-opens.md).
- **Animation fix:** `e2e/held-time.ts` pauses the animation, or the page's
  clock, until the test has read it. No assertion was removed. Pausing the
  clock is tried again when the host took longer than a second to get to it.

**Why the case stays open:** two single failures are not explained.

- `NativeTranscriptAnnotations.spec.ts` Escape (2026-12-19). `d25af9262` fixed
  this owner on 2026-12-16 and that run's base contains it. It passed 40 of 40
  under load and 32 of 32 at 3 to 12 times CPU throttling.
- `MultiReviewFlow.spec.ts:1099`, the 28.5 px row offset (2026-12-21). It
  passed 40 of 40 under load. The badge and the three actions had the same
  position in every sampled frame, also at 8 times throttling.

A recurrence needs a Playwright trace of the failing attempt. Record a failure
of any other owner as a case of its own, not here.
