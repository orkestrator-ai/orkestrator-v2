# Component browser aggregate timeout cluster

- **ID:** 0493
- **Status:** resolved
- **Date observed:** 2026-10-18
- **Original command:** `ORKESTRATOR_E2E_PORT=57255 ORKESTRATOR_PUBLIC_E2E_PORT=57256 mise run test:logged -- --name merge-browser-isolated-ports -- mise run test:browser`, merging `origin/main` into pre-merge HEAD `f2971d54` on the shared macOS host, alongside the complete non-iOS suite, an isolated browser profile and other worktrees.
- **Workers:** nine Playwright workers across mobile and desktop Chromium. Free ports were selected after the default port correctly refused another checkout's fixture server.
- **Result:** 316 passed, 80 skipped and 36 failed across 432 cases; 772.9 seconds logged. Most failures were 30-second navigation/reload or interaction timeouts; the others were missing elements, pane counts or retained UI state after navigation.
- **Evidence:** `orkestrator-test-run.gzKJWo/merge-browser-isolated-ports.log.gz` below the host temporary directory; original traces under `output/playwright/test-results/`.

## Failed cases

- [mobile-chromium] › e2e/AgentUsage.spec.ts:38:3 › subagent compact usage fits alongside the header and remains accessible after reload
- [mobile-chromium] › e2e/AgentUsage.spec.ts:38:3 › task-group compact usage fits alongside the header and remains accessible after reload
- [mobile-chromium] › e2e/BackgroundTaskOutcome.spec.ts:18:5 › Agent outcomes survive launch loading and remount in local environments
- [mobile-chromium] › e2e/BackgroundTaskOutcome.spec.ts:18:5 › Task outcomes survive launch loading and remount in local environments
- [mobile-chromium] › e2e/BackgroundTaskOutcome.spec.ts:18:5 › Task outcomes survive launch loading and remount in container environments
- [mobile-chromium] › e2e/BackgroundTaskOutcome.spec.ts:18:5 › Bash outcomes survive launch loading and remount in local environments
- [mobile-chromium] › e2e/ClaudeInteractions.spec.ts:44:3 › Claude form card rehydrates after an inactive environment and reload, then answers and cancels
- [mobile-chromium] › e2e/ClaudeInteractions.spec.ts:44:3 › Claude url card rehydrates after an inactive environment and reload, then answers and cancels
- [mobile-chromium] › e2e/ClaudeInteractions.spec.ts:100:1 › a paused Claude question stays paused across a reload, then resumes and answers
- [mobile-chromium] › e2e/CodexSubagentCards.spec.ts:163:1 › Codex sub-agent cards stay one per child through reload and a cold restart
- [mobile-chromium] › e2e/DesignCanvas.spec.ts:9:1 › canvas edits, script isolation, missed events, conflict and reload
- [mobile-chromium] › e2e/DesignHistoryLayout.spec.ts:7:1 › unbroken undo and redo labels wrap within the history pane
- [mobile-chromium] › e2e/DiffViewerMobile.spec.ts:38:1 › the diff header fits a phone and the editor uses the full width
- [mobile-chromium] › e2e/DiffViewerMobile.spec.ts:111:3 › the new file state renders accessibly on a phone
- [mobile-chromium] › e2e/DiffViewerMobile.spec.ts:111:3 › the deleted file state renders accessibly on a phone
- [mobile-chromium] › e2e/EnvironmentSettingsDrawer.spec.ts:9:1 › environment settings opened from the projects drawer are usable on a phone
- [mobile-chromium] › e2e/EnvironmentSettingsDrawer.spec.ts:46:1 › closing drawer-opened settings with the keyboard returns focus to the drawer trigger
- [mobile-chromium] › e2e/FullscreenSettingsLayout.spec.ts:91:1 › narrow settings use the selector to reach the last section with the keyboard
- [mobile-chromium] › e2e/GitHubCliSetup.spec.ts:3:1 › GitHub setup retries status and polling failures and rehydrates after reload
- [mobile-chromium] › e2e/GitHubCliSetup.spec.ts:26:1 › GitHub setup recovers completion while unmounted
- [mobile-chromium] › e2e/GlobalSettings.spec.ts:3:1 › Claude background limit persists across reload and clears when reset to default
- [mobile-chromium] › e2e/MobileAppShellLayout.spec.ts:102:1 › the title uses space released when the optional inbox is hidden
- [mobile-chromium] › e2e/MultiReviewFlow.spec.ts:477:3 › a retained clean-review PR notice reflects the current ready snapshot after reload
- [mobile-chromium] › e2e/MultiReviewFlow.spec.ts:477:3 › a retained clean-review PR notice reflects the current interactive snapshot after reload
- [mobile-chromium] › e2e/MultiReviewFlow.spec.ts:477:3 › a retained clean-review PR notice reflects the current reviewing snapshot after reload
- [mobile-chromium] › e2e/NativeHeldSend.spec.ts:3:1 › a device code survives browser-open failure, environment switching and renderer reload without another login
- [mobile-chromium] › e2e/NativeHeldSend.spec.ts:23:1 › a held send survives switching environments, dispatches once on return and stays settled after reload
- [mobile-chromium] › e2e/PaneBreakpoint.spec.ts:98:5 › split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, moveBefore)
- [mobile-chromium] › e2e/PaneBreakpoint.spec.ts:98:5 › split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, appendChild fallback)
- [mobile-chromium] › e2e/PaneBreakpoint.spec.ts:98:5 › split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, moveBefore)
- [mobile-chromium] › e2e/PaneBreakpoint.spec.ts:98:5 › split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, appendChild fallback)
- [mobile-chromium] › e2e/TerminalCornerToolbar.spec.ts:72:1 › touch history is visible and opens on tap at phone and tablet widths
- [desktop-chromium] › e2e/AgentUsage.spec.ts:38:3 › subagent compact usage fits alongside the header and remains accessible after reload
- [desktop-chromium] › e2e/AgentUsage.spec.ts:38:3 › task-group compact usage fits alongside the header and remains accessible after reload
- [desktop-chromium] › e2e/CloseRetention.spec.ts:264:3 › closing a Cursor tab keeps the conversation; resume restores it and the next prompt continues it
- [desktop-chromium] › e2e/DesignCanvas.spec.ts:9:1 › canvas edits, script isolation, missed events, conflict and reload

## Owning-file reruns

Every affected owning file passed unchanged when run separately with one worker and its own free fixture port. Each command used `mise run test:logged -- --name merge-browser-owner-<stem> -- bunx playwright test --config e2e/playwright.config.ts <file> --workers=1 --output output/playwright/merge-owner-<stem>` with `ORKESTRATOR_E2E_PORT` set to that file's free port.

| Owning file | Logged seconds | Exit |
| --- | --- | --- |
| `e2e/AgentUsage.spec.ts` | 60.0 | 0 |
| `e2e/BackgroundTaskOutcome.spec.ts` | 81.4 | 0 |
| `e2e/ClaudeInteractions.spec.ts` | 37.7 | 0 |
| `e2e/CloseRetention.spec.ts` | 67.2 | 0 |
| `e2e/CodexSubagentCards.spec.ts` | 13.1 | 0 |
| `e2e/DesignCanvas.spec.ts` | 20.6 | 0 |
| `e2e/DesignHistoryLayout.spec.ts` | 5.6 | 0 |
| `e2e/DiffViewerMobile.spec.ts` | 16.7 | 0 |
| `e2e/EnvironmentSettingsDrawer.spec.ts` | 6.1 | 0 |
| `e2e/FullscreenSettingsLayout.spec.ts` | 8.9 | 0 |
| `e2e/GitHubCliSetup.spec.ts` | 11.2 | 0 |
| `e2e/GlobalSettings.spec.ts` | 10.3 | 0 |
| `e2e/MobileAppShellLayout.spec.ts` | 6.1 | 0 |
| `e2e/MultiReviewFlow.spec.ts` | 79.3 | 0 |
| `e2e/NativeHeldSend.spec.ts` | 11.9 | 0 |
| `e2e/PaneBreakpoint.spec.ts` | 21.4 | 0 |
| `e2e/TerminalCornerToolbar.spec.ts` | 15.3 | 0 |

The public-site browser smoke, which the failed combined command did not reach, passed separately with `mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` and a free `ORKESTRATOR_PUBLIC_E2E_PORT` (17.6 seconds logged).

The unchanged owning-file passes establish intermittence for this cluster. Shared-host contention is a hypothesis, not a proven cause. No product source, test assertion, timeout or skip changed.


## 2026-10-22 main merge recurrence

Merging `c66604e25` into `78354c54`, `main2-browser` (`mise run test:browser` through `test:logged`, free fixture ports) finished with 378 passed, 81 skipped and 21 failed in 664 seconds. The nine complete owning files then passed unchanged, sequentially with one worker and a separate free fixture port, through `test:logged`. No assertions, skips or timeouts changed. Host contention remains a hypothesis.

| Owning file | Seconds | Exit |
| --- | --- | --- |
| `e2e/AgentUsage.spec.ts` | 35.7 | 0 |
| `e2e/DesignCanvas.spec.ts` | 29.1 | 0 |
| `e2e/GlobalSettings.spec.ts` | 11.1 | 0 |
| `e2e/GlobalStyles.spec.ts` | 10.6 | 0 |
| `e2e/MonacoRuntime.spec.ts` | 7.5 | 0 |
| `e2e/MultiReviewFlow.spec.ts` | 91.4 | 0 |
| `e2e/NativeHeldSend.spec.ts` | 12.7 | 0 |
| `e2e/PaneBreakpoint.spec.ts` | 21.3 | 0 |
| `e2e/SetupRecovery.spec.ts` | 7.0 | 0 |

Aggregate evidence: `orkestrator-test-run.dtZOdW/main2-browser.log.gz` under the host temporary directory. Owner command: `mise run test:logged -- --name main2-owner-<stem> -- bunx playwright test --config e2e/playwright.config.ts <file> --workers=1`, with a free `ORKESTRATOR_E2E_PORT`. The public-site smoke passed separately in 21.1 seconds.

## Agent-interactions main merge recurrence, 2026-10-22

`mise run test:logged -- --name merge-browser -- mise run test:browser` ran 486 component cases with nine workers: 354 passed, 81 skipped and 51 failed (968.1 s). Public-site execution was short-circuited; the separate complete public-site command `mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` passed (18.3 s). Original component evidence: `orkestrator-test-run.evViv8/merge-browser.log.gz` under the host temporary directory.

All complete owners were rerun unchanged as separate commands: `mise run test:logged -- --name merge-owner-<stem> -- bunx playwright test --config e2e/playwright.config.ts --workers=1 <file>`. Nineteen passed. The native branch-suggestion test remains non-green in both viewports (2 passed, 2 failed; expected `release/2.0`, received `rel`) and is not independently classified as a flake. No implementation, timeout, assertion or skip was changed.

| Complete owner | Result | Invocation elapsed |
| --- | --- | --- |
| `e2e/AddProjectDialog.spec.ts` | pass | 4.3 s |
| `e2e/AgentLaunchDialog.spec.ts` | unresolved failure | 22.1 s |
| `e2e/AgentModelPicker.spec.ts` | pass | 3.8 s |
| `e2e/AgentUsage.spec.ts` | pass | 16.3 s |
| `e2e/BackgroundTaskOutcome.spec.ts` | pass | 33.7 s |
| `e2e/ClaudeInteractions.spec.ts` | pass | 15.6 s |
| `e2e/GlobalStyles.spec.ts` | pass | 10.6 s |
| `e2e/MachinesSettings.spec.ts` | pass | 37.0 s |
| `e2e/MailTiles.spec.ts` | pass | 18.3 s |
| `e2e/MultiReviewFlow.spec.ts` | pass | 81.9 s |
| `e2e/NativeHeldSend.spec.ts` | pass | 14.4 s |
| `e2e/OpenCodePipelineTranscript.spec.ts` | pass | 7.2 s |
| `e2e/PaneBreakpoint.spec.ts` | pass | 23.2 s |
| `e2e/PlanUsage.spec.ts` | pass | 5.2 s |
| `e2e/PullRequestCheckStatus.spec.ts` | pass | 6.8 s |
| `e2e/ReadCoordinator.spec.ts` | pass | 13.0 s |
| `e2e/RemoteMachineTree.spec.ts` | pass | 23.7 s |
| `e2e/ReviewLaunchDialog.spec.ts` | pass | 8.1 s |
| `e2e/ReviewValidationOutput.spec.ts` | pass | 13.9 s |
| `e2e/TranscriptPaging.spec.ts` | pass | 43.7 s |

Exact original failed cases:

- 1) [mobile-chromium] › e2e/BackgroundTaskOutcome.spec.ts:18:5 › Agent outcomes survive launch loading and remount in container environments
- 2) [mobile-chromium] › e2e/BackgroundTaskOutcome.spec.ts:18:5 › Bash outcomes survive launch loading and remount in local environments
- 3) [mobile-chromium] › e2e/BackgroundTaskOutcome.spec.ts:18:5 › Task outcomes survive launch loading and remount in local environments
- 4) [mobile-chromium] › e2e/BackgroundTaskOutcome.spec.ts:18:5 › Task outcomes survive launch loading and remount in container environments
- 5) [mobile-chromium] › e2e/AgentUsage.spec.ts:38:3 › task-group compact usage fits alongside the header and remains accessible after reload
- 6) [mobile-chromium] › e2e/AddProjectDialog.spec.ts:50:1 › long GitHub repository text ellipsizes inside the add-project dialog
- 7) [mobile-chromium] › e2e/AgentModelPicker.spec.ts:3:1 › short mobile viewports keep every picker view reachable
- 8) [mobile-chromium] › e2e/AgentUsage.spec.ts:38:3 › subagent compact usage fits alongside the header and remains accessible after reload
- 9) [mobile-chromium] › e2e/BackgroundTaskOutcome.spec.ts:18:5 › Agent outcomes survive launch loading and remount in local environments
- 10) [mobile-chromium] › e2e/MultiReviewFlow.spec.ts:477:3 › a retained clean-review PR notice reflects the current ready snapshot after reload
- 11) [mobile-chromium] › e2e/MultiReviewFlow.spec.ts:477:3 › a retained clean-review PR notice reflects the current interactive snapshot after reload
- 12) [mobile-chromium] › e2e/MultiReviewFlow.spec.ts:477:3 › a retained clean-review PR notice reflects the current reviewing snapshot after reload
- 13) [mobile-chromium] › e2e/MultiReviewFlow.spec.ts:477:3 › a retained clean-review PR notice reflects the current consolidating snapshot after reload
- 14) [mobile-chromium] › e2e/PaneBreakpoint.spec.ts:98:5 › split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, moveBefore)
- 15) [mobile-chromium] › e2e/PaneBreakpoint.spec.ts:98:5 › split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, appendChild fallback)
- 16) [mobile-chromium] › e2e/PaneBreakpoint.spec.ts:98:5 › split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, moveBefore)
- 17) [mobile-chromium] › e2e/NativeHeldSend.spec.ts:3:1 › a device code survives browser-open failure, environment switching and renderer reload without another login
- 18) [mobile-chromium] › e2e/OpenCodePipelineTranscript.spec.ts:34:1 › OpenCode pipeline/reviewer envelopes render as thinking and timed tool rows after backend normalization
- 19) [mobile-chromium] › e2e/RemoteMachineTree.spec.ts:28:1 › drag optimistically reorders within a project, preserves home slots, and reconciles with the summary
- 20) [mobile-chromium] › e2e/PullRequestCheckStatus.spec.ts:57:1 › CI status fits the View PR button in grid presentation
- 21) [mobile-chromium] › e2e/PullRequestCheckStatus.spec.ts:77:1 › CI status applies each dark-theme state color
- 22) [mobile-chromium] › e2e/PullRequestCheckStatus.spec.ts:14:1 › CI status announces running, failed, and successful completion
- 23) [mobile-chromium] › e2e/PaneBreakpoint.spec.ts:181:1 › switching panes on a phone keeps each pane's scroll position and the terminal's size
- 24) [mobile-chromium] › e2e/PlanUsage.spec.ts:3:1 › stale platform and account quotas retain their timestamp and explanation after reload
- 25) [mobile-chromium] › e2e/PaneBreakpoint.spec.ts:98:5 › split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, appendChild fallback)
- 26) [mobile-chromium] › e2e/ReadCoordinator.spec.ts:25:1 › hidden documents stop coordinated reads and resume reconciles critical reads first
- 27) [mobile-chromium] › e2e/RemoteMachineTree.spec.ts:49:1 › truncated summaries have no drag handles and preserve owner order
- 28) [mobile-chromium] › e2e/RemoteMachineTree.spec.ts:58:3 › Unknown rolls back the drag and names the command in the notice
- 29) [mobile-chromium] › e2e/RemoteMachineTree.spec.ts:58:3 › Reject rolls back the drag ──────────
- 30) [mobile-chromium] › e2e/RemoteMachineTree.spec.ts:78:1 › a missing summary expires the optimistic display back to the authoritative order
- 31) [mobile-chromium] › e2e/RemoteMachineTree.spec.ts:91:1 › overlapping drops survive unmount and finish with the latest owner and display order
- 32) [mobile-chromium] › e2e/RemoteMachineTree.spec.ts:112:1 › dragging a project writes the new project order to its own machine
- 33) [mobile-chromium] › e2e/ReviewLaunchDialog.spec.ts:3:1 › short mobile viewports scroll configuration while keeping actions visible
- 34) [mobile-chromium] › e2e/ReviewValidationOutput.spec.ts:12:1 › terminal output title and long command stay inside the dialog and are centered
- 35) [desktop-chromium] › e2e/BackgroundTaskOutcome.spec.ts:47:3 › Agent Stop reveals without moving the activity slot or card
- 36) [desktop-chromium] › e2e/BackgroundTaskOutcome.spec.ts:47:3 › Bash Stop reveals without moving the activity slot or card
- 37) [desktop-chromium] › e2e/AgentUsage.spec.ts:38:3 › subagent compact usage fits alongside the header and remains accessible after reload
- 38) [desktop-chromium] › e2e/ClaudeInteractions.spec.ts:44:3 › Claude form card rehydrates after an inactive environment and reload, then answers and cancels
- 39) [desktop-chromium] › e2e/ClaudeInteractions.spec.ts:44:3 › Claude url card rehydrates after an inactive environment and reload, then answers and cancels
- 40) [desktop-chromium] › e2e/ClaudeInteractions.spec.ts:100:1 › a paused Claude question stays paused across a reload, then resumes and answers
- 41) [desktop-chromium] › e2e/GlobalStyles.spec.ts:136:1 › message actions use viewport and input capability instead of width alone
- 42) [desktop-chromium] › e2e/MailTiles.spec.ts:42:1 › Enter and Space toggle a tile from the keyboard
- 43) [desktop-chromium] › e2e/MailTiles.spec.ts:15:1 › a batched mail prompt renders one compact tile per message, styled by kind
- 44) [desktop-chromium] › e2e/MachinesSettings.spec.ts:6:3 › every machine keeps its actions on screen at 1024px
- 45) [desktop-chromium] › e2e/MachinesSettings.spec.ts:32:5 › ^Settings for Desk keeps the viewport gutter and responsive cap at 1024px
- 46) [desktop-chromium] › e2e/MachinesSettings.spec.ts:58:3 › adding a machine accepts the Unicode name boundary through paste
- 47) [desktop-chromium] › e2e/MachinesSettings.spec.ts:58:3 › adding a machine accepts the Unicode name boundary through typing
- 48) [desktop-chromium] › e2e/MachinesSettings.spec.ts:32:5 › ^Add machine$ keeps the viewport gutter and responsive cap at 1024px
- 49) [desktop-chromium] › e2e/MachinesSettings.spec.ts:32:5 › ^Updates for Desk keeps the viewport gutter and responsive cap at 1024px
- 50) [desktop-chromium] › e2e/TranscriptPaging.spec.ts:15:5 › native: paging before prose holds the original tool position
- 51) [desktop-chromium] › e2e/AgentLaunchDialog.spec.ts:7:1 › selects a native branch suggestion with the keyboard and confirms


## Session lifecycle review validation — 2026-10-23

- **Aggregate:** `mise run test:logged -- --name browser-suite -- mise run test:browser`, nine component-browser workers, alongside repository and disposable-profile validation on a shared host: 485 passed, 94 skipped, 11 failed out of 590 (717.7 s logged). Public-site tests were not reached by this command.
- **Failures:** both native branch-selection cases; the mobile paused-Claude question (a route outlived its disposed request context); both mobile pane-tree terminal variants (zero `.xterm` elements); desktop subagent/task-group usage reloads, design canvas, global settings, Monaco initialization, and native transcript paging. The other failures were interaction, navigation, or initialization timeouts, except transcript paging, whose prepend-index assertion still saw index 1. The log also contains Vite allow-list rejections naming another checkout's fixture, which is evidence of shared-port interference for this run, without establishing the cause of every failure.
- **Evidence:** `orkestrator-test-run.fK8EeG/browser-suite.log.gz` under the host temporary directory; traces in `output/playwright/test-results/`.
- **Owner rerun 1:** `ORKESTRATOR_E2E_PORT=19427 mise run test:logged -- --name browser-failure-owners -- bunx playwright test e2e/PaneBreakpoint.spec.ts e2e/AgentLaunchDialog.spec.ts --config=e2e/playwright.config.ts --workers=1 --output=output/agent-testing/session-lifecycle-browser-owners`: 11 passed, one skipped, two failed in 104.9 s. The complete unchanged pane owner passed. Both native branch-selection cases still received `rel` instead of `release/2.0`; they are not classified as flakes from this rerun. Evidence: `orkestrator-test-run.0Awo2q/browser-failure-owners.log.gz`.
- **Owner rerun 2:** `ORKESTRATOR_E2E_PORT=19428 mise run test:logged -- --name browser-other-owners -- bunx playwright test e2e/ClaudeInteractions.spec.ts e2e/AgentUsage.spec.ts e2e/DesignCanvas.spec.ts e2e/GlobalSettings.spec.ts e2e/MonacoRuntime.spec.ts --config=e2e/playwright.config.ts --workers=1 --output=output/agent-testing/session-lifecycle-other-owners` passed all five complete unchanged owners (exit 0, 149.9 s).
- The lifecycle change's controller files and wired Pi pre-acceptance Stop browser scenario passed separately. No assertion, timeout, or skip in these unrelated browser owners was changed.

- **Paging owner:** `ORKESTRATOR_E2E_PORT=19429 mise run test:logged -- --name transcript-paging-owner -- bunx playwright test e2e/TranscriptPaging.spec.ts --config=e2e/playwright.config.ts --workers=1 --output=output/agent-testing/session-lifecycle-paging-owner` passed the complete unchanged owner (exit 0, 47.2 s).
- **Public-site smoke:** `ORKESTRATOR_PUBLIC_E2E_PORT=19430 mise run test:logged -- --name public-browser -- bunx playwright test --config=e2e/public-site/playwright.config.ts --workers=1` passed (exit 0, 17.5 s).

## Container qualification main-merge validation — 2026-10-23

- **Merged result:** `4eb7b2c80` (parents `3be188aa8` and `459d29441`), macOS arm64, Bun 1.4.3.
- **Aggregate command:** `mise run test:logged -- --name merge-component-browser -- mise run test:browser`, nine workers alongside repository and isolated-profile validation: 507 passed, 95 skipped, two failed in 302.6 s. Both failures were `e2e/AgentLaunchDialog.spec.ts:7`, `selects a native branch suggestion with the keyboard and confirms`, at desktop and mobile widths. The expected branch was `release/2.0`; the input remained `rel` after five seconds.
- **Complete unchanged owner:** `ORKESTRATOR_E2E_PORT=19431 mise run test:logged -- --name merge-native-browser-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1 --output=output/agent-testing/merge-native-browser-owner` reported two passed and the same two failed in 22.2 s. This matches the previously recorded non-green native-dropdown cases; this rerun does not establish a flake. No source, assertion, timeout or skip changed.
- **Evidence:** host temporary directories `orkestrator-test-run.e52ASg/merge-component-browser.log.gz` and `orkestrator-test-run.k1qDoe/merge-native-browser-owner.log.gz`; isolated traces are under `output/agent-testing/merge-native-browser-owner/`.
- **Public-site checks:** the failed aggregate did not reach them. `mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts` passed separately (11.5 s).


## Node event review validation — 2026-10-23

- `mise run test:browser` reported 501 passed, 95 skipped and eight failures. Six sidebar drag cases exposed a fixture that recorded `changes_get_view` reads as reorder writes; the fixture now handles projection and hover reads separately. All 28 cases in the complete `e2e/MergedProjectList.spec.ts` owner then passed with one worker (`sidebar-browser`, 31.3 s).
- The two native Chrome branch suggestion failures reproduced in the complete unchanged `e2e/AgentLaunchDialog.spec.ts` owner with one worker (`native-branch-owner`, 21.6 s): two passed, two failed, input `rel` instead of `release/2.0`. This matches the existing non-green native dropdown limitation; no assertion or skip changed. Evidence: host temporary directory `orkestrator-test-run.nnnkE4/native-branch-owner.log.gz`, traces under `output/playwright/native-branch-review/`.
- The separately run public-site browser suite passed (`public-browser`, 11.1 s).

## Realm title-bar review validation — 2026-10-23

- **Aggregate:** `mise run test:logged -- --name browser-validation -- mise run test:browser`: 506 passed, 95 skipped and three failed out of 604 component cases. Public-site smoke was run separately because the aggregate stopped at component failures.
- **Failures:** both unchanged `AgentLaunchDialog.spec.ts` native branch-suggestion cases retained `rel` instead of selecting `release/2.0`; the desktop 240px `AnnotationDestinationLayout.spec.ts` case also failed in the aggregate.
- **Owner rerun:** `mise run test:logged -- --name browser-failure-isolation -- bunx playwright test --config e2e/playwright.config.ts AgentLaunchDialog.spec.ts AnnotationDestinationLayout.spec.ts --workers=1`: eight passed and both native branch cases failed. All six unchanged annotation-layout cases passed. The branch cases remain non-green independently, as in the previous validation records; only the annotation failure is classified as an aggregate flake.
- **Evidence:** host temporary artifacts `orkestrator-test-run.XqFDpu/browser-validation.log.gz` and `orkestrator-test-run.NHzPRI/browser-failure-isolation.log.gz`.


## Leaf Home main merge — 2026-10-23

- **Merged parents:** `d31dd98b9e16840170f4fad3a46d23207869f6a5` and `58f771281db8644f146cf02ea3ccca5beeb4eab3`; macOS, Bun 1.4.3. The complete original conflict list is retained in local Git metadata; both branches' workspace navigation and title-bar test coverage was preserved.
- **Aggregate:** `mise run test:logged -- --name merge-browser -- mise run test:browser`, nine component workers, alongside the repository and Electron suites: 507 passed, 95 skipped, two failed (293.8 s). Both `e2e/AgentLaunchDialog.spec.ts:7` cases, `selects a native branch suggestion with the keyboard and confirms`, retained `rel` instead of `release/2.0` after five seconds.
- **Complete unchanged owner:** `mise run test:logged -- --name merge-native-branch-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1`, with the aggregate browser and Electron runs finished: two passed and the same two failed (21.6 s). This repeats the existing non-green native branch-selection behavior; it does not establish a flake. No assertion, timeout or skip was changed.
- **Evidence:** host temporary artifacts `orkestrator-test-run.3Jd9kd/merge-browser.log.gz` and `orkestrator-test-run.e5ic3N/merge-native-branch-owner.log.gz`; traces under `output/playwright/test-results/`.
- **Other checks:** format, lint, all-package typechecking, focused merged realm tests, and the complete non-iOS repository suite passed. The aggregate stopped before public-site checks; `mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` passed separately (16.3 s). Electron's independently reproducible Notes-focus limitation is recorded in [0691](0691-main-merge-validation-timeout-cluster.md).


## Node event main merge — 2026-10-23

- **Parents:** `fc0a64b78d426013e29d1e325455723fea6cc2a4` and
  `b36e74b08e8109c3d3f8935ba707ccdfde8d66fa`; macOS, Bun 1.4.3.
  Both original conflicts were prose validation history; both branches' records
  were retained. The complete conflict list and parent IDs remain in local Git
  metadata. Validation assessed the combined delta from common ancestor
  `6038aec050867deb76f89a0bfe71799ea27a70a6`.
- **Component browser:** `mise run test:logged -- --name merge-browser -- mise run test:browser`,
  nine workers alongside repository, Electron and isolated-browser suites:
  507 passed, 95 skipped, two failed (392.1 s). Both unchanged native branch
  suggestion cases retained `rel` instead of `release/2.0` at five seconds.
- **Complete owner:** `mise run test:logged -- --name merge-native-branch-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1`:
  two passed, the same two failed (22.1 s). This remains independently
  non-green; it does not establish a new flake.
- **Public client:** the aggregate stopped before public-site checks;
  `mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1`
  passed separately (15.5 s).
- **Other checks:** `mise run test:logged -- --name merge-check -- mise run check`
  passed formatting, lint and all-package typechecking (9.0 s). The non-iOS
  repository suite passed workspace, root and protocol groups; Cursor HTTP
  failures passed the complete unchanged owner, recorded in
  [0182](../agent-bridges/0182-cursor-auth-readiness-aggregate-timeout.md).
  Electron's nickname reload timeout passed the complete unchanged owner,
  recorded in [9863](../electron-and-desktop/9863-electron-nickname-reload-timeout.md).
- **Evidence:** host temporary artifacts `orkestrator-test-run.z47re3/merge-browser.log.gz`
  and `orkestrator-test-run.mDsJUT/merge-native-branch-owner.log.gz`.
  No assertion, timeout or skip changed. Dedicated iOS, Docker and live-provider
  qualification were outside this merge validation's scope.

- **Isolated stack:** 26 passed, 53 skipped, three gateway failures plus a trace
  sanitization size error (574.7 s). The fresh complete gateway owner had
  13 passed, ten skipped and only the existing narrow Repository settings
  click failure (125.7 s); both profiles were stopped and reset. Commands,
  failure details and evidence are recorded in
  [0224](../previews-annotations-and-gateway/0224-host-picker-narrow-tools-popover.md).
  These scenario checks remain non-green.

## Transcript scroll smoothness validation — 2026-10-24

- `mise run test:browser`: 528 passed, 101 skipped, 3 failed. Both native
  branch suggestion cases (`e2e/AgentLaunchDialog.spec.ts:7`, desktop and
  mobile) failed with `toHaveValue`, and reproduce unchanged with one worker
  on the base commit `f12cc5a53` as well as on this branch, so they are not
  caused by the change. The third failure is case 0252.

## Leaf coordinator review validation — 2026-10-24

- **Original component run:** `mise run test:logged -- --name browser-tests -- mise run test:browser`, nine workers alongside repository checks: 537 passed, 101 skipped and four failed (282.4 s). Mobile DesignCanvas could not find Element inspector within five seconds; mobile DesignHistoryLayout timed out waiting for the undo-label measurement at line 35. Both native branch suggestions retained `rel` instead of `release/2.0`. Evidence: `orkestrator-test-run.E4tM8D/browser-tests.log.gz` in the host temporary directory.
- **Complete unchanged owners, alone:** `ORKESTRATOR_E2E_PORT=14373 mise run test:logged -- --name history-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/DesignHistoryLayout.spec.ts --workers=1 --output=output/playwright/history-owner` passed both viewport cases (5.3 s). The canvas owner also passed both cases alone (16.3 s), recorded in [0174](../design-canvas-and-artifacts/0174-design-canvas-parallel-browser-timeout.md). These are intermittent recurrences; no implementation, assertion, timeout or skip changed in either owner.
- **Native branch selection remains non-green:** `ORKESTRATOR_E2E_PORT=14374 mise run test:logged -- --name native-branch-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1 --output=output/playwright/native-branch-owner` reproduced both failures, with two other cases passing (22.2 s). Evidence: `orkestrator-test-run.vI6VAd/native-branch-owner.log.gz`. This does not establish a new flake.
- **Other validation:** static checks, all 9,173 passing web tests, focused coordinator/realm and project-loading tests, and the separately run public-site browser suite passed. The root diagnostic-bounds guard caught new DOM absence assertions; those assertions were corrected and the guard and complete focused owners then passed. The original repository aggregate remains non-green: 14 unchanged OpenCode conformance cases expect CLI version `1.19.0`, while the installed CLI reports `1.19.4`. Evidence: `orkestrator-test-run.y3lEXI/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`. No conformance source or installed toolchain was changed.

## Multi Review divider validation — 2026-10-24

- **Aggregate:** `mise run test:logged -- --name resize-browser -- mise run test:browser`, nine component workers alongside repository validation: 526 passed, 102 skipped, two failed in 264.0 s. Both unchanged `e2e/AgentLaunchDialog.spec.ts:7` native branch-suggestion cases retained `rel` instead of `release/2.0` after five seconds. All Multi Review browser cases passed.
- **Complete unchanged owner:** `ORKESTRATOR_E2E_PORT=56147 mise run test:logged -- --name launch-dialog-browser-owner-isolated-port -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1` reported two passed and the same two failed in 31.6 s. This repeats the independently non-green native-dropdown behavior, not a new flake. The initial rerun on the shared default port was rejected by the checkout-ownership guard; the rerun used a discovered free port.
- **Evidence:** host temporary artifacts `orkestrator-test-run.fYF3oO/resize-browser.log.gz` and `orkestrator-test-run.pgwMFl/launch-dialog-browser-owner-isolated-port.log.gz`; traces under `output/playwright/test-results/`.
- **Public client:** the aggregate stopped before this suite; `mise run test:logged -- --name resize-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` passed separately (20.8 s).
- No source, assertion, timeout or skip in the native branch-suggestion owner changed.


## Leaf grouping main merge — 2026-10-24

- **Merged parents:** `e35d581044e5627566c5dbe06f908977ced611e3` and `712274379cc0a83226b8d2ab4b04e9a329fbcb14`; common ancestor `8454d18b8648d7482897c2544b538f0d915bc18c`. The complete original conflict list and parent IDs are retained in local Git metadata. The sole conflict was this prose history; both parents' additions were preserved. Validation covered the combined code and test delta, including clean auto-merges.
- **Aggregate:** `ORKESTRATOR_E2E_PORT=53444 ORKESTRATOR_PUBLIC_E2E_PORT=53445 mise run test:logged -- --name merge-browser -- mise run test:browser`, nine workers alongside repository validation on the shared macOS host, Bun 1.4.3: 544 passed, 102 skipped and six failed across 652 component cases (9.4 minutes). All Multi Review cases passed. Both DesignCanvas cases exceeded 30 seconds; mobile pane-tree/moveBefore saw zero terminal elements; desktop Monaco did not initialize within five seconds. Both native branch suggestions retained `rel` instead of `release/2.0`.
- **Complete unchanged owners:** each ran separately with one worker and its own free port: `ORKESTRATOR_E2E_PORT=<port> mise run test:logged -- --name <label> -- bunx playwright test --config e2e/playwright.config.ts <owner> --workers=1 --output=output/agent-testing/<label>`. `e2e/DesignCanvas.spec.ts` passed (`59580`, `merge-design-owner`, 34.3 s); `e2e/PaneBreakpoint.spec.ts` passed (`60453`, `merge-pane-owner`, 35.9 s); `e2e/MonacoRuntime.spec.ts` passed (`61418`, `merge-monaco-owner`, 9.9 s). These are intermittent recurrences; the canvas record is [0174](../design-canvas-and-artifacts/0174-design-canvas-parallel-browser-timeout.md).
- **Native branch selection:** the complete unchanged `e2e/AgentLaunchDialog.spec.ts` owner (`61664`, `merge-native-branch-owner`) reported two passed and the same two failures (33.0 s). This repeats the existing independently non-green behavior and does not establish a flake.
- **Public client:** the failed aggregate did not reach it. `ORKESTRATOR_PUBLIC_E2E_PORT=59616 mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` passed separately (23.6 s).
- **Evidence:** host temporary artifacts `orkestrator-test-run.EtTM9R/merge-browser.log.gz` and `orkestrator-test-run.nC4jic/merge-native-branch-owner.log.gz`; aggregate traces under `output/playwright/test-results/`, native-owner traces under `output/agent-testing/merge-native-branch-owner/`. No implementation, assertion, timeout or skip changed; the original aggregate remains failed.
- **Repository checks:** `mise run test:logged -- --name merge-check -- mise run check` passed formatting, lint and all-package typechecking (9.9 s). `ORKESTRATOR_TEST_AREA_BASE=8454d18b8648d7482897c2544b538f0d915bc18c mise run test:logged -- --name merge-repository -- mise run test` finished in 824.4 s: root (3384 tests), bridges and protocol passed. Workspace had 16 failures: fourteen unchanged OpenCode conformance cases expected CLI `1.19.0` but received installed `1.19.4`, as already recorded in the parent branch; one toolchain probe and one native command-filter read failed intermittently. Their complete unchanged owners passed separately in 5.2 s and 6.1 s, respectively: [0290](../backend-services-and-tooling/0290-toolchain-version-probe-empty-output.md) and [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md). Backend reported 10018 passed, 77 skipped and fourteen failed; web reported 9183 passed, ten skipped and one failed; toolchain reported 90 passed and one failed. Evidence: `orkestrator-test-run.GCa83B/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` and `orkestrator-test-run.N14FKx/merge-repository.log.gz` below the host temporary directory. The original aggregate exits remain failed.
- **Scope:** no Electron, Docker, iOS or live-provider scenario suite was added for this renderer/prose merge. No source, assertion, timeout or skip was changed during resolution or failure isolation.


## Per-machine agent accounts main merge — 2026-10-24

- **Parents:** feature `9f67a5963` and main `5282e441a`, common ancestor `712274379`. The complete original list of 31 conflicted paths and parent IDs is retained in local Git metadata. Validation covered the combined delta from the common ancestor, including clean auto-merges.
- **Component aggregate:** `mise run test:logged -- --name merge-browser -- mise run test:browser`, nine workers alongside repository/isolated-browser validation and other worktrees: 543 passed, 102 skipped and nine failed across 654 cases (551.8 s logged). Two mobile usage-display cases exceeded 30 seconds; mobile canvas exceeded its deadline; mobile review auto-fix could not find the checkbox; both mobile pane-tree variants saw no terminal; desktop Monaco did not initialize within five seconds. Both native branch suggestions retained `rel` instead of `release/2.0`. Evidence: `orkestrator-test-run.IAYrct/merge-browser.log.gz` below the host temporary directory.
- **Complete unchanged owners:** each ran sequentially with one worker using `mise run test:logged -- --name merge-<label>-owner-sequential -- bunx playwright test --config e2e/playwright.config.ts e2e/<owner>.spec.ts --workers=1`. `AgentUsage` passed four cases (14.2 s); `DesignCanvas` passed two (13.8 s); `MultiReviewLaunchDialog` passed nine with one skip (11.9 s); `PaneBreakpoint` passed nine with one skip (22.4 s); `MonacoRuntime` passed its desktop case with the touch case skipped (3.9 s). These confirm intermittent aggregate failures. Earlier simultaneous owner attempts collided in the shared Playwright artifact directory and are excluded from product conclusions; the sequential runs replaced that evidence.
- **Native branch selection remains non-green:** the complete unchanged `AgentLaunchDialog` owner reported two passed and the same two suggestion failures (20.8 s in Playwright). Evidence: `orkestrator-test-run.Tu7e2y/merge-branch-owner-sequential.log.gz`; this does not establish a flake.
- **Public client:** the failed component aggregate did not reach it; `mise run test:logged -- --name merge-public-site -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` passed separately (19.3 s).
- **Repository aggregate:** `mise run test:logged -- --name merge-tests -- mise run test` completed in 790.7 s logged. Root (3384 tests) and protocol passed. Web reported 9224 passed, ten skipped and three failed. Workspace had the existing fourteen OpenCode version assertions (`1.19.0` expected, installed/pinned `1.19.4`), the native command-filter timing failure, and two Settings routing assertions incompatible with the merged Cursor client-browser behavior. Backend reported 10706 passed, 77 skipped and fourteen failed; no backend account/coordinator test failed. The complete unchanged conformance owner reproduced the fourteen version mismatches (56 passed, fourteen failed, 2.5 s logged), artifact `orkestrator-test-run.Wb6BzB/merge-policy-owner-before.log.gz`. No toolchain or conformance source changed.
- **Routing resolution:** updated `machine-sign-in-routing.test.tsx` to require Cursor's client-side `open_in_browser` call and `openBrowser: false` on the selected machine, permit only unrelated background federation discovery in the unscoped case, and flush unmount effects before resetting mocks. Its complete owner passed all three cases (`merge-routing-final`, 1.7 s). Static checks passed afterwards (`merge-final-static`, 32.8 s).
- **Other aggregate recurrences:** ACP fixture lifecycle timeout passed its unchanged complete owner (three tests, 1.0 s), recorded in [0219](../agent-bridges/0219-acp-generalization-hook-timeout.md). Native command-filter projection read passed its unchanged complete owner (5.2 s), recorded in [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md). Full repository evidence is `orkestrator-test-run.jFRynx/`, with wrapper artifact `orkestrator-test-run.iUL7Xh/`. The original aggregate exit remains failed.
- **Isolated stack:** 28 passed, 53 opt-in skips and only the existing narrow settings picker failure (641.3 s including lifecycle); complete unchanged gateway owner reproduced only that failure (13 passed, ten skipped, 218.8 s). Both profiles were stopped and reset. See [0224](../previews-annotations-and-gateway/0224-host-picker-narrow-tools-popover.md). Live-provider, two-machine, Docker and iOS qualification were not run.

## Transcript scroll main merge — 2026-10-24

- **Merged parents:** `623df8ed5f24b5a26d7459809b348b8094987006` and `5282e441ab46bc47aa1a6eafcf71af917729278e`; common ancestor `f12cc5a5382417bf1bfbda2a7fd93e0d6013aa95`. The three original conflicts were prose histories/indexes; both branches' evidence was retained. The complete original conflict list, parents, merge base and staged merge tree are retained in local Git metadata. Validation covers the complete combined delta, including clean auto-merges.
- **Static checks:** `mise run test:logged -- --name merge-check -- mise run check` passed formatting, lint and all-package typechecking (9.4 s). All resolved documentation local links passed and no conflict markers remained.
- **Component aggregate:** `ORKESTRATOR_E2E_PORT=58790 ORKESTRATOR_PUBLIC_E2E_PORT=58791 mise run test:logged -- --name merge-browser -- mise run test:browser`, nine workers alongside repository and isolated-stack validation: 573 passed, 102 skipped and five failed in 496.2 s logged. Both native branch suggestions retained `rel` instead of `release/2.0`; desktop Monaco did not initialize within five seconds; both desktop Virtuoso follow cases retained `false` instead of `auto` after returning to the bottom.
- **Complete separate owners:** each used one worker and a distinct free port: `ORKESTRATOR_E2E_PORT=<port> mise run test:logged -- --name <label> -- bunx playwright test --config e2e/playwright.config.ts <owner> --workers=1 --output=output/agent-testing/<label>`. Native branch owner (`55036`, `merge-native-branch-owner`) reproduced both failures with two other passes (49.0 s logged). Virtuoso follow owner (`62978`, `merge-virtuoso-follow-owner`) retained the first failure, with the small-wheel case passing and two mobile cases skipped (21.4 s). Monaco owner (`63416`, `merge-monaco-owner`) retained the desktop failure with the mobile case skipped (17.8 s). These results do not establish new flakes or passing browser validation. No implementation, assertion, timeout or skip was changed.
- **Public client:** because the component aggregate failed before reaching it, `ORKESTRATOR_PUBLIC_E2E_PORT=63143 mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` ran separately and passed (26.3 s logged).
- **Evidence:** host temporary directories `orkestrator-test-run.XeZzTK` (component aggregate), `orkestrator-test-run.q3lWfY` (native branch), `orkestrator-test-run.tEAaVG` (Virtuoso follow), and `orkestrator-test-run.UeEu9a` (Monaco), each containing its named compressed log. Separate-owner traces are under `output/agent-testing/<label>/`.
- **Isolated real-stack browser:** `mise run test:logged -- --name merge-isolated-browser -- mise run test:agent:browser:isolated` passed (632.9 s logged). Disposable profile `qa-browser-219e72db-293` was stopped and reset; its profile directory was confirmed absent.
- **Additional backend owners:** `merge-mermaid-owner` passed the complete Mermaid render owner (25.2 s), recorded in [9858](../design-canvas-and-artifacts/9858-mermaid-watchdog-elapsed-under-load.md); `merge-public-exec-owner` passed the complete public exec owner (17.0 s), recorded in [0341](../backend-services-and-tooling/0341-public-exec-restart-cleanup-eperm.md); `merge-opencode-host-owner` passed the complete host-start owner (7.8 s), recorded in [0723](../backend-services-and-tooling/0723-opencode-host-shutdown-retry-race.md). Each used `mise run test:logged -- --name <label> -- bun test --cwd apps/backend ./src/core/<owner> --parallel=1 --only-failures`.
- **Backend failures remaining in separate owners:** `merge-conformance-owner` reproduced all fourteen unchanged OpenCode conformance failures (56 passed, fourteen failed; 13.6 s): the test expects `1.19.0` while the installed CLI reports `1.19.4`. `merge-agent-accounts-owner` reproduced the duplicate-login directory-cleanup failure (36 passed, one failed; 4.2 s). The duplicate case has prior intermittent history in [0239](../backend-services-and-tooling/0239-agent-account-duplicate-directory-cleanup.md), but this run did not establish a flake. Failure artifacts: `orkestrator-test-run.6QCga4/merge-conformance-owner.log.gz` and `orkestrator-test-run.FKMDvS/merge-agent-accounts-owner.log.gz` under the host temporary directory.
- **Scope:** no Electron, Docker, iOS or live-provider scenario suite was added for this merge. Standard isolated-browser opt-in skips remained in effect. All manual edits are prose resolution and validation evidence; no source, assertion, timeout or skip changed.
- **Final repository aggregate:** `ORKESTRATOR_TEST_AREA_BASE=f12cc5a5382417bf1bfbda2a7fd93e0d6013aa95 mise run test:logged -- --name merge-repository -- mise run test` exited 1 (905.6 s logged). Root/support passed 3,383 tests; all bridges and protocol regeneration passed. Every workspace package except backend passed, including web (9,324 passed, ten skipped). Backend reported 10,675 passed, 77 skipped and eighteen failed across 630 files (789.98 s): fourteen OpenCode version mismatches, public-exec cleanup, host-start shutdown retry, Mermaid elapsed-time watchdog, and duplicate-account cleanup. Complete-owner outcomes above distinguish the three confirmed intermittent failures from the fifteen failures retained in separate runs. Final evidence: `orkestrator-test-run.k5J28D/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` and `orkestrator-test-run.SB5DvB/merge-repository.log.gz` under the host temporary directory. The aggregate exit remains failed.


## Latest-main refresh of per-machine accounts — 2026-10-24

- **Parents:** merge `e25b612388b23fbd54ecca0ec928cbc0253ef0b5` and main `553da7f5407570c33128d0dc7c5dc519ad079503`; common ancestor `5282e441a`. The two original conflicts were appended prose histories in this case and [0224](../previews-annotations-and-gateway/0224-host-picker-narrow-tools-popover.md); both histories were retained in full, with complete original path list and parent IDs saved in local Git metadata before staging. Combined validation covers all changes from the parents' common ancestor, including the transcript code and clean account-controller merge.
- **Dependencies/static:** `mise exec -- bun install --frozen-lockfile` installed main's pinned/patched Virtuoso. `mise run test:logged -- --name update-main-static -- mise run check` passed formatting, lint and all-package typechecking (18.5 s). Conflicted documentation local links and whole-merge conflict-marker checks passed.
- **Component aggregate:** `mise run test:logged -- --name update-main-browser -- mise run test:browser`, nine workers alongside repository and isolated-browser runs: 576 passed, 102 skipped and four failed across 682 cases (325.0 s logged). Both native branch-suggestion cases retained `rel` instead of `release/2.0`; both desktop follow cases retained `false` instead of `auto` after returning to bottom. Evidence: `orkestrator-test-run.NzXlM1/update-main-browser.log.gz` below the host temporary directory.
- **Complete unchanged browser owners:** sequential one-worker commands `mise run test:logged -- --name update-<label>-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/<owner>.spec.ts --workers=1`: `AgentLaunchDialog` reproduced both suggestion failures with two other passes (21.1 s in Playwright; artifact `orkestrator-test-run.ZTSDPg/update-branch-owner.log.gz`); `VirtuosoFollow` passed both desktop cases with two mobile skips (3.7 s logged), recorded in [0153](../native-agents-and-transcripts/0153-virtuoso-follow-parallel-scroll-release.md). Native suggestions remain non-green; the follow observations are intermittent. No owning implementation, assertion, timeout or skip changed.
- **Public client:** because the aggregate did not reach it, `mise run test:logged -- --name update-public-site -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` ran separately and passed (16.8 s logged).
- **Repository aggregate:** `mise run test:logged -- --name update-main-tests -- mise run test` exited 1 in 601.3 s logged. Root/support, all bridges and protocol regeneration passed. Backend reported 10706 passed, 77 skipped and fourteen unchanged OpenCode conformance failures (`1.19.0` expected, installed/pinned `1.19.4`); web reported 9341 passed, ten skipped and only the native command-filter timing failure; desktop reported 1230 passed, fourteen skipped and only the fixture-digest timeout. Other workspace packages passed. No account, sign-in, coordinator or routing regression test failed. Evidence: `orkestrator-test-run.fA9A1i/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`, wrapper `orkestrator-test-run.BwmrUM/update-main-tests.log.gz`.
- **Complete unchanged timing owners:** native command filtering passed (4.3 s), recorded in [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md); coordinator fixture digest passed (4.9 s), recorded in [0258](../coordinator-and-multi-review/0258-coordinator-fixture-digest-aggregate-timeout.md). These runs confirm intermittent recurrences; no assertion, timeout or skip changed.
- **Isolated browser:** `mise run test:logged -- --name update-main-isolated-browser -- mise run test:agent:browser:isolated` reported 28 passed, 53 skips and the capped-tree failure plus an artifact sanitization size error (534.6 s including lifecycle). A fresh complete unchanged gateway owner passed all fourteen active cases with ten skips (116.2 s); see [0494](../previews-annotations-and-gateway/0494-gateway-picker-diff-and-fixture-visibility.md). Both test profiles were stopped and reset, with their directories removed.
- **Scope:** no live-provider, two-machine, Docker or iOS qualification was run. The original full-suite exits remain failed; the isolated passes above do not change those exits.

- **OpenCode unchanged owner:** `mise run test:logged -- --name update-policy-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/conformance-execution-policy.test.ts --parallel=1 --only-failures` reproduced the fourteen version assertions, with 56 other tests passing (2.7 s logged). Evidence: `orkestrator-test-run.xKYN59/update-policy-owner.log.gz` under the host temporary directory. The test still expects `1.19.0` while the repository pin and installed binary are `1.19.4`; this is a retained deterministic failure, not a flaky classification.


## GitHub HTML renderer regression validation — 2026-10-24

- **Component aggregate:** `mise run test:logged -- --name browser-tests -- mise run test:browser`, nine workers alongside repository validation: 578 passed, 102 skipped and two failed across 682 cases (275.9 s logged). Both `AgentLaunchDialog.spec.ts` native branch-suggestion cases expected `release/2.0` but retained `rel` after 5,000 ms. Evidence: `orkestrator-test-run.2YY2vk/browser-tests.log.gz` below the host temporary directory.
- **Complete unchanged owner:** `mise run test:logged -- --name branch-picker-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1` reproduced both suggestion failures with two other passes (21.2 s logged). Evidence: `orkestrator-test-run.uNCD0z/branch-picker-owner.log.gz`. These retained deterministic failures are not classified as flakes; no branch-picker implementation, assertion, timeout or skip changed.
- **Public client:** the component failure prevented the aggregate from reaching the public-site suite. `mise run test:logged -- --name public-site-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` passed separately (16.6 s logged).
- **Renderer evidence:** all 9,390 web tests passed with ten skips in the repository run. Focused GitHub HTML, `MessageMarkdown` and incremental Markdown tests passed again after replacing three newly added DOM absence assertions with the repository-required boolean form. The bounded-diagnostics guard passed (2.8 s), and the complete root/support group then passed (31.1 s, four workers). Final formatting, lint and typechecking passed (`markdown-static-final`, 7.2 s).
- **Other limitation:** the known Codex runtime-helper aggregate timeout recurred; its complete unchanged owner passed alone. See [0093](../agent-bridges/0093-runtime-environment-refresh-sources-configured-r.md). The original aggregate failures remain explicit.
- **Scope:** Electron, Docker, iOS and live-provider scenario suites were outside this renderer change's scope.

- **Final repository outcome:** `mise run test:logged -- --name repository-tests -- mise run test` exited 1 after 530.7 s. Backend reported 10,707 passed, 77 skipped and fourteen OpenCode conformance failures: the unchanged assertions expect `1.19.0`, while the installed/pinned CLI reports `1.19.4`. Every other workspace package passed. The initial root/support failure was the new DOM assertion style, corrected and verified by the complete passing rerun above; the bridge failure was 0093. Evidence: `orkestrator-test-run.LK8buD/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`, outer `orkestrator-test-run.UvryQg/repository-tests.log.gz`.
- **Complete unchanged policy owner:** `mise run test:logged -- --name opencode-policy-owner -- bun --cwd=apps/backend test ./src/core/conformance-execution-policy.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures` reproduced all fourteen version mismatches, with 56 passes (2.9 s). Evidence: `orkestrator-test-run.9VurTr/opencode-policy-owner.log.gz`. This is a retained deterministic failure, not a flake; no backend implementation, assertion, version pin or skip changed.

## Mixed-version compatibility main merge — 2026-10-24

- **Parents:** `74387453d561230050326610a39850db664952ae` and `0014505caeed69395b3cc996dd541fcc6df12c23`. The seven original conflicts (one TypeScript adapter and six prose documents), parent IDs and common ancestor are retained in local Git metadata before staging. Validation assessed all 377 changed paths from that ancestor, including clean auto-merges.
- **Static and dependencies:** both frozen lockfile installs passed. Formatting, lint, all workspace/root/E2E typechecks and focused catalogue/compatibility tests passed. The first typecheck ran before installing main's patched Virtuoso and failed on its added API; the installed-dependency rerun passed. Original conflict markers and relative documentation links were checked.
- **Component aggregate:** `mise run test:logged -- --name merge-browser -- mise run test:browser`, nine workers alongside repository and isolated-stack validation: 565 passed, 102 skipped and 15 failed across 682 cases (794.4 s logged). Failures: mobile AgentUsage (both cases), BackgroundTaskOutcome (Agent reload and Stop), GlobalSettings and three PaneBreakpoint variants; both DesignCanvas viewports; desktop MonacoRuntime and both VirtuosoFollow cases; both native AgentLaunchDialog suggestions. Reload cases exceeded 30 seconds, pane/Monaco cases missed five-second DOM expectations, follow retained `false` instead of `auto`, and suggestions retained `rel` instead of `release/2.0`.
- **Complete unchanged owners:** each command used `ORKESTRATOR_E2E_PORT=<port> mise run test:logged -- --name merge-owner-<owner> -- bunx playwright test --config e2e/playwright.config.ts e2e/<Owner>.spec.ts --workers=1 --output=output/agent-testing/merge-owner-<owner>`, sequentially: BackgroundTaskOutcome (`59893`, 87.3 s), AgentUsage (`52786`, 52.5 s), DesignCanvas (`55723`, 45.7 s), GlobalSettings (`57097`, 16.3 s), PaneBreakpoint (`57423`, 40.8 s) and MonacoRuntime (`58738`, 12.8 s) passed. This confirms intermittent observations; no owning code, assertions, timeouts or skips changed during resolution.
- **Follow:** the first complete owner on port `59135` still failed both desktop cases (two mobile skips; artifact `orkestrator-test-run.BqHZdn/merge-owner-virtuosofollow.log.gz`). A detached worktree of the exact main parent, with a frozen install, passed both follow cases alongside the two manual branch cases; only native suggestions failed (30.7 s total, `orkestrator-test-run.01VfIO/merge-main-browser-baseline.log.gz`). The merged complete follow owner then passed unchanged: `ORKESTRATOR_E2E_PORT=61245 mise run test:logged -- --name merge-follow-after-baseline -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1 --output=output/agent-testing/merge-follow-after-baseline` (4.0 s logged). See [0153](../native-agents-and-transcripts/0153-virtuoso-follow-parallel-scroll-release.md).
- **Native suggestions:** complete merged owner on port `59864` reproduced two failures, with two manual-entry passes (37.3 s Playwright; `orkestrator-test-run.d9T0ec/merge-owner-agentlaunchdialog.log.gz`). The untouched exact main parent reproduced the same two failures on port `61043`, confirming existing behavior rather than a new flake.
- **Other browser checks:** `mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` passed (31.8 s). `mise run test:logged -- --name merge-agent-browser -- mise run test:agent:browser:isolated` passed (735.8 s); profile `qa-browser-b6a2f3f0-452` was stopped/reset and its directory was verified absent. Live-provider and Docker opt-ins remained disabled; dedicated Electron, CLI scenario and iOS suites were outside the changed runtime scope.
- **Evidence:** component artifact `orkestrator-test-run.eC9jbE/merge-browser.log.gz` under the host temporary directory; original traces under `output/playwright/test-results/` and owner traces under `output/agent-testing/`. The original component aggregate remains failed. Host load measured about 63/65/75 during owner investigation; contention is a hypothesis, not an established root cause.

- **Root/support:** 3372 passed, ten failed and one error across 3382 tests in 162 files (557.29 s execution). Nine firewall shell cases and the isolated disk-report checkout exceeded five seconds, with child exit status null; the disk case also produced an error between tests. These source/test files match the main parent. Complete unchanged owning-file commands `mise run test:logged -- --name <label> -- bun test ./tests/unit/<owner>.test.ts --parallel=1 --only-failures` remained non-green: disk-report first 5.7 s (`orkestrator-test-run.6Za8se`), then 5.8 s (`orkestrator-test-run.sdDYem`), each four passes, one failure and one error; firewall first 23 passed/one failed in 41.9 s (`orkestrator-test-run.9dNIc7`), then 20 passed/four failed in 49.6 s (`orkestrator-test-run.1O2h2e`). This run does not establish new flakes or change the existing [0192](../environments-and-containers/0192-firewall-bootstrap-shell-timeout.md), [0632](../environments-and-containers/0632-firewall-policy-probe-budget.md) and [0259](../environments-and-containers/0259-disk-report-aggregate-timeout.md) classifications; the checks remain failed and no deadlines were changed.
- **Exact-main OpenCode baseline:** detached main `0014505ca` plus frozen dependencies reproduced all fourteen conformance version assertions (56 other tests passed, 5.1 s), using `mise run test:logged -- --name merge-main-policy-baseline -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/conformance-execution-policy.test.ts --parallel=1 --only-failures`. Tests expect `1.19.0`; the CLI reports `1.19.4`. Evidence: `orkestrator-test-run.iTyTu6/merge-main-policy-baseline.log.gz`. Baseline browser traces were retained under `output/agent-testing/merge-main-baseline/`; the temporary worktree was removed.

- **Aggregate wrapper deadline:** the outer `merge-suite` logged command hit its 1800-second deadline after the workspace group waited 755.0 seconds for capacity. Protocol, root/support and bridges had complete results; web (9343 tests), desktop, public web, CLI, protocol and toolchain package tests had completed. Backend execution was interrupted without a summary after the fourteen version assertions and the intermittent Codex snapshot. This original run is incomplete for the backend, not passing; evidence is `orkestrator-test-run.kHvAfp/merge-suite.log.gz`. A complete standalone backend package run was started with the same merged sources, rather than repeating finished groups.

- **Completed backend package:** `mise run test:logged -- --name merge-backend-complete -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src ./tests --parallel=2 --only-failures` finished in 1199.8 s: 10670 passed, 115 skipped, 16 failed and one error across 10801 tests in 636 files. Fourteen failures are the exact-main OpenCode version assertions. The Docker credential-error fixture exceeded five seconds with an error between tests; its complete unchanged owner passed (47.8 s), recorded in [0766](../environments-and-containers/0766-docker-registry-credential-error-aggregate-timeout.md). The recurring-observation baseline exceeded five seconds and still failed in its complete unchanged owner (four passes, one failure, 27.0 s), recorded in [0177](../native-agents-and-transcripts/0177-driven-observation-baseline-timeout.md). The earlier interrupted run's Codex child-card mismatch passed the complete unchanged owner in 2.2 s ([0310](../native-agents-and-transcripts/0310-codex-subagent-cards-projection-wait-timeout.md)). Backend evidence is `orkestrator-test-run.BDDGcj/merge-backend-complete.log.gz`. Together with the completed aggregate groups this covers the combined merged source tree; original failed/incomplete exits remain visible and no test, assertion, deadline or hook was bypassed.

## Runtime-state ownership main merge — 2026-10-24

- **Merge:** feature `3b5f889149d8c3603c869cd15b51d67af39c9aa6` and main `0014505caeed69395b3cc996dd541fcc6df12c23`. All eight original conflicts were captured with the parents in local Git metadata before staging. Resolution adapts main's account/coordinator features to per-backend runtime ownership, including cleanly merged session-account and login-keeper consumers. Whole-merge validation includes the code/configuration/test delta from the common ancestor.
- **Static and focused:** frozen root installation, formatting, lint and all workspace/root/e2e typechecks passed; focused account, coordinator, session, keeper and Cursor login owners passed (21.7 s logged). Focused lint on manually resolved source/test files had no findings.
- **Initial browser infrastructure:** the default port belonged to another checkout. On an allocated port, the normal nine-worker component run encountered widespread 30 s page-load deadlines at host load average 160 and was interrupted (exit 130, 723.9 s logged). Evidence: `orkestrator-test-run.7xWCKX/merge-browser.log.gz` and `orkestrator-test-run.0oA5Hc/merge-browser-retry.log.gz` below the host temporary directory. No other checkout's server or processes were stopped.
- **Complete bounded components:** `ORKESTRATOR_E2E_PORT=61933 mise run test:logged -- --name merge-components-bounded -- bunx playwright test --config e2e/playwright.config.ts --workers=2` ran all 682 cases: 575 passed, 102 skipped and five failed (1188.3 s logged). Failures: both native branch suggestions retained `rel` instead of `release/2.0`; a mobile overflowing tool group scrolled to 704 instead of zero; desktop Monaco did not initialize within five seconds; desktop small-wheel follow retained `false` instead of `auto`. Evidence: `orkestrator-test-run.Qvr7ev/merge-components-bounded.log.gz`.
- **Complete component owners:** single-file, one-worker commands `ORKESTRATOR_E2E_PORT=61933 mise run test:logged -- --name <label> -- bunx playwright test --config e2e/playwright.config.ts e2e/<owner>.spec.ts --workers=1 --output output/playwright/<label>` passed `ToolGroupFold` (68.3 s; case 0747), `MonacoRuntime` (7.0 s; case 0517) and `AgentAccountStatus` (12.1 s, both viewports). `AgentLaunchDialog` retained both suggestion failures and a separate mobile navigation abort: one passed, three failed (41.7 s logged; `orkestrator-test-run.5SGm7H/merge-branch-owner.log.gz`). `VirtuosoFollow`, on fresh port 56474, retained both desktop follow failures with two mobile skips (23.2 s; case 0153). Renderer and browser owners match `origin/main`; no assertion, timeout or skip changed.
- **Public and Docker:** `mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1` passed on allocated public port 61981 (61.9 s). `ORKESTRATOR_AGENT_TEST_PROFILE=merge-runtime-docker-1024 ORKESTRATOR_AGENT_TEST_RUN_ID=merge-runtime-docker-1024-docker mise run test:logged -- --name merge-docker -- mise run test:agent:docker` passed (250.8 s), using the workspace development image and credential-free Codex fixture. The manual profile was stopped/reset: two exact-owner containers, four volumes and one network removed.
- **Isolated real stack:** `mise run test:logged -- --name merge-isolated-browser -- mise run test:agent:browser:isolated` hit its 900 s test deadline after starting case 56/83, with four recorded failures and no complete summary (923.2 s logged). The runner stopped/reset `qa-browser-a81b23d3-fdf`. Gateway and design complete owners retained known maintenance/text-fallback failures; individual host-picker and import-picker cases passed (0224, 0484, 0380, 0208). Evidence: `orkestrator-test-run.flXegA/merge-isolated-browser.log.gz`, `orkestrator-test-run.75cYgS/merge-gateway-owner.log.gz`, `orkestrator-test-run.CJdR89/merge-design-owner.log.gz`.
- **First repository aggregate:** `mise run test:logged -- --name merge-suite -- mise run test` reached the outer 1800 s deadline after workspace/bridge groups waited 1722.2/1781.6 s for admission; these groups were terminated and remain incomplete. Protocol regeneration passed. Root/support completed: 3369 passed, twelve failed and one error across 3381 tests in 161 files (609.28 s execution), after 953.5 s queued. Original command exit remains 1. Evidence: `orkestrator-test-run.OL5DBR/merge-suite.log.gz`; inner root evidence `orkestrator-test-run.BJKk4l/root-and-agent-support-tests.log` (compressed on aggregate finalization).
- **Root owners:** complete unchanged Pi vendoring, firewall-refresh and disk-report owners passed alone (26.0/28.9/5.4 s; 0514, 0199, 0259). Firewall-policy retained four failures with twenty passes in 51.1 s (`orkestrator-test-run.gK2ocG/merge-firewall-policy-owner.log.gz`), consistent with the already-recorded host condition (0632); this is not classified as a new flake.
- **Scope:** no iOS, native Electron or billed-provider scenarios were added: no iOS/Electron implementation differs in this merge delta, and billed cases keep their explicit opt-ins. The repository aggregate was restarted as `merge-suite-retry` after the admission timeout; its final result is recorded below.

- **Repository retry interim outcomes:** `mise run test:logged -- --name merge-suite-retry -- mise run test` passed protocol regeneration. Root/support completed 3,379 passes, two failures and one error across 3,381 tests (378.75 s): GitHub firewall fallback at 5006.46 ms and the disk-report deadline at 5025.41 ms. The previous unchanged disk owner passed; firewall-policy retained host-condition failures. Inner evidence is `orkestrator-test-run.fljCCp/root-and-agent-support-tests.log` (compressed on completion).
- **Bridge retry disposition:** the group was stopped after 300 s without output, with ACP unfinished. Claude, Cursor and Pi tasks completed successfully; Codex had 2,307 passes, forty skips and the one known environment-refresh deadline (0093), whose complete owner passed in 0.1 s. `mise run test:logged -- --name merge-acp-package -- bun run --cwd bridges/acp-bridge test:bridge` then passed the entire ACP package (147.0 s). The original bridge aggregate remains incomplete; a package pass does not change that exit.
- **OpenCode owner:** `mise run test:logged -- --name merge-policy-owner -- bun test --cwd apps/backend ./src/core/conformance-execution-policy.test.ts --parallel=1 --only-failures` reproduced the fourteen version assertions (56 passed, fourteen failed; 15.5 s logged). Evidence: `orkestrator-test-run.cSFzgt/merge-policy-owner.log.gz`. Its unchanged expectation is `1.19.0`, while the repository pin and installed binary are `1.19.4`; no new flaky classification or implementation change was made.
- **Documentation checks:** failure-register consistency passed; 704 local Markdown targets across the whole merge were checked with no missing targets after repairing the existing 0159 cross-group link in the original 0632 conflict file. The complete retained original eight-file list and both merge parents were rechecked, with no conflict markers remaining.

- **Final repository retry result:** exit 1 after 1352.8 s logged. Workspace testing completed: backend 10,678 passed, 115 skipped and fifteen failed across 635 files (948.01 s execution); web 9,342 passed/ten skipped; desktop 1,231 passed/fourteen skipped; protocol 1,835 passed; CLI 227 passed; public web 41 passed; toolchain 91 passed. The only backend failures were the fourteen retained OpenCode version mismatches and the five-second Keychain-fallback deadline (0748). `mise run test:logged -- --name merge-claude-credential-owner -- bun test --cwd apps/backend ./tests/claude-credential-injection.test.ts --parallel=1 --only-failures` passed the complete unchanged owner (4.0 s). Inner summary and compressed group evidence are under `orkestrator-test-run.fljCCp`; wrapper evidence is `orkestrator-test-run.Aly6dQ/merge-suite-retry.log.gz`. Root failures and the bridge watchdog retain their original nonzero dispositions above; this is not an all-green aggregate.
- **Final cleanup and review:** the complete original conflict list and parents remain in local Git metadata. All manually merged source is validated by static checks and focused owners, with package/full-merge evidence above. Test failures were investigated and retained; assertions, deadlines, hooks and opt-in skips were not bypassed. All task-created development profiles were stopped and reset.

## Container state observation main merge — 2026-10-24

- **Original command:** `ORKESTRATOR_E2E_PORT=64846 mise run test:logged -- --name merge-browser -- mise run test:browser`, merging feature `66a9736cc` and main `d6ed0717d`; nine workers alongside repository, isolated-browser, Electron and Docker checks.
- **Result:** 500 passed, 101 skipped and 85 failed across 686 tests and 29 failing owner specs (1410.2 s logged). Failures included navigation/reload, visibility and interaction deadlines, plus the existing native branch-suggestion assertion. The original aggregate remains failed; this observation does not classify all 85 failures as flakes.
- **Changed settings owner:** `ORKESTRATOR_E2E_PORT=64846 mise run test:logged -- --name merge-settings-browser-owner -- bunx playwright test --config e2e/playwright.config.ts GlobalSettings.spec.ts --workers=1 --output output/playwright-merge-settings` passed the complete unchanged owner after both viewport cases timed out at `page.reload` in the aggregate. This confirms an intermittent recurrence for those cases only; no root cause was established.
- **Public browser:** `mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts` passed separately; the failed component command had prevented its chained invocation.
- **Evidence:** `orkestrator-test-run.wLKGfy/merge-browser.log.gz` below the host temporary directory. Other checks, persistent failures, owning-file outcomes and cleanup are recorded in [0751](0751-container-state-main-merge-validation.md).
- **Assessment:** no implementation, assertion, timeout or skip changed for these checks. Unrerun component owners retain failed, unclassified evidence.

## GitHub HTML main merge — 2026-10-24

- **Merge scope:** feature `66dd560f9b4414ed57e3450237c2a2735ca4cdc1` and main `d723429d58c52d8290c951fa113625431ad3c3fb`. The complete original four-file conflict list and parent IDs were retained in local Git metadata before staging. Both histories and index summaries were combined. Validation covered the entire merge delta from the common ancestor, including backend runtime ownership, account sign-in, bridges and the GitHub HTML renderer.
- **Static and focused:** `mise run test:logged -- --name merge-static -- mise run check` passed formatting, lint and all typechecks (10.4 s). `merge-renderer-owners` passed the complete MessageMarkdown, GitHub HTML, AgentInfoButton, AgentNativeTab, AgentAccountsSection and AgentSignInCard owners with two Bun workers (9.0 s).
- **Repository:** `mise run test:logged -- --name merge-combined-suite -- mise run test` exited 1 after 654.1 s logged. Root/support passed all 3,383 tests; every bridge and the Codex protocol check passed. Workspace counts: web 9,440 passed/ten skipped; backend 10,789 passed/77 skipped/fourteen failed; desktop 1,232 passed/fourteen skipped; protocol 1,835 passed; CLI 227 passed; public web 41 passed; toolchain 91 passed. The only failures were the already-recorded OpenCode assertions expecting `1.19.0` while the pinned/installed binary reports `1.19.4`. The complete unchanged owner, `mise run test:logged -- --name merge-opencode-policy-owner -- bun --cwd=apps/backend test ./src/core/conformance-execution-policy.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures`, reproduced all fourteen with 56 passes (3.5 s). Evidence: `orkestrator-test-run.XRfnD9/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`, outer `orkestrator-test-run.sGos9C/merge-combined-suite.log.gz`, owner `orkestrator-test-run.Af0uFu/merge-opencode-policy-owner.log.gz` under the host temporary directory.
- **Components:** `ORKESTRATOR_E2E_PORT=55498 mise run test:logged -- --name merge-browser -- mise run test:browser` ran 686 cases with nine workers: 581 passed, 102 skipped and three failed (366.8 s). Both native branch suggestions retained `rel` instead of `release/2.0`; desktop transcript re-engagement retained `false` instead of `auto`, all at five seconds. Evidence: `orkestrator-test-run.l09gNo/merge-browser.log.gz`.
- **Complete component owners:** one-worker commands on separate allocated ports ran the complete `AgentLaunchDialog.spec.ts` and `VirtuosoFollow.spec.ts` files with distinct output directories. `merge-branch-owner` reproduced both suggestion failures with two passes (22.6 s; `orkestrator-test-run.oRh8Iy/merge-branch-owner.log.gz`), so these remain deterministic failures. `merge-follow-owner` passed both desktop cases with two mobile skips (5.2 s), confirming recurrence of [0153](../native-agents-and-transcripts/0153-virtuoso-follow-parallel-scroll-release.md). No owning implementation, assertion, timeout or skip changed.
- **Public, CLI, Electron and Docker:** `merge-public-browser`, running the complete public-site config with one worker on allocated port 52524, passed (18.5 s). `mise run test:logged -- --name merge-cli-scenarios -- mise run test:cli:scenarios` passed (46.4 s). `mise run test:logged -- --name merge-electron -- mise run test:agent:electron` passed 31 cases with one skip (398.8 s). Credential-free Codex fixture `merge-html-1024` used the workspace development image; `ORKESTRATOR_AGENT_TEST_PROFILE=merge-html-1024 ORKESTRATOR_AGENT_TEST_RUN_ID=merge-html-1024-docker mise run test:logged -- --name merge-docker -- mise run test:agent:docker` passed eleven cases with two opt-in skips (180.0 s).
- **Isolated stack:** `mise run test:logged -- --name merge-isolated-browser -- mise run test:agent:browser:isolated` completed with 28 passes, 54 opt-in skips and the known capped-tree failure, plus a trace-sanitization size-limit error (543.0 s logged). The fresh complete unchanged gateway owner passed all fourteen active cases with ten skips (122.4 s); exact commands and evidence are recorded in [0494](../previews-annotations-and-gateway/0494-gateway-picker-diff-and-fixture-visibility.md#github-html-main-merge--2026-10-24). The original aggregate remains non-green.
- **Documentation and cleanup:** local Markdown targets across the whole merge resolved, and no conflict markers remained. The original conflict list stays retained after staging. All three task profiles (`qa-browser-b4543173-e11`, `merge-html-1024`, `merge-html-gateway-1024`) were stopped/reset and their directories confirmed absent; Docker cleanup removed only the fixture's two containers, four volumes and one network. Foreground launchers exited 143 when explicitly stopped after validation. No iOS code changed; billed-provider scenarios retained their explicit opt-ins. No assertions, deadlines, hooks or skips were bypassed.

## Latest main compatibility refresh — 2026-10-24

- **Merge scope:** feature `37ecb753fa8da75ae546984af7c72ba5e166d503` and main `a3111c7c67e3423b161b77156c070cd105c6a489`, common ancestor `d723429d58c52d8290c951fa113625431ad3c3fb`. All three original conflicts were captured with the parents in local Git metadata before staging. Resolution preserves both histories and index summaries. Validation covers all 96 original whole-merge paths, including auto-merged compatibility accounting, storage, gateway, design recovery, transcript changes and the GitHub HTML renderer.
- **Static and focused:** `mise run test:logged -- --name main-refresh-static -- mise run check` passed formatting, lint and all typechecks (9.6 s). `main-refresh-renderer-owners` passed the complete MessageMarkdown, GitHub HTML, pipeline transcript, AgentNativeTab, transcript-skew and prompt-queue-persistence owners with two Bun workers (10.6 s).
- **Repository:** `mise run test:logged -- --name main-refresh-suite -- mise run test` used the default four/one/two/one workspace/root/bridge/protocol reservations and retained exit 1 (581.6 s logged). Root/support passed 3,382 tests; every bridge and the Codex protocol check passed. Web passed 9,431 tests with ten skips; desktop, protocol, CLI, public web and toolchain packages passed. Backend reported 10,791 passed, 77 skipped and fifteen failed across 10,883 tests in 640 files (500.87 s execution). Fourteen failures were the unchanged OpenCode assertions expecting `1.19.0` while the pinned/installed binary reports `1.19.4`; the complete unchanged `main-refresh-policy-owner` command reproduced all fourteen with 56 passes (3.4 s). The remaining failure was the known PTY resize race; the complete unchanged owner passed (0.1 s), recorded in [0481](../backend-services-and-tooling/0481-pty-resize-before-stty.md#latest-main-compatibility-refresh--2026-10-24). Evidence: host temporary artifacts `orkestrator-test-run.YR13Ws/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`, outer `orkestrator-test-run.ue6ZTF/main-refresh-suite.log.gz`, and `orkestrator-test-run.bwYLxG/main-refresh-policy-owner.log.gz`.
- **Components:** `ORKESTRATOR_E2E_PORT=58417 mise run test:logged -- --name main-refresh-browser -- mise run test:browser` ran 686 cases with nine workers: 581 passed, 102 skipped and three failed (318.4 s). Both native branch suggestions retained `rel` instead of `release/2.0`; desktop StreamingTranscript's find operation retained `unresolved` instead of `converged`, all at five seconds. Evidence: `orkestrator-test-run.qIrBtp/main-refresh-browser.log.gz`.
- **Complete component owners:** on allocated port 53197, `main-refresh-branch-owner` ran all of `AgentLaunchDialog.spec.ts` with one worker and reproduced both suggestion failures with two passes (22.2 s; `orkestrator-test-run.lOflXe/main-refresh-branch-owner.log.gz`). On port 53198, the complete unchanged `StreamingTranscript.spec.ts` owner passed with one worker (44.6 s); exact command and evidence are recorded in new case [0767](../native-agents-and-transcripts/0767-streaming-find-convergence-aggregate-timeout.md). Native suggestions remain deterministic failures; only the complete unchanged owner pass establishes the streaming observation as intermittent.
- **Public browser:** `main-refresh-public-browser` ran the complete public-site Playwright config with one worker on allocated port 52061 and passed (24.0 s).
- **Isolated stack:** `mise run test:logged -- --name main-refresh-isolated-browser -- mise run test:agent:browser:isolated` completed 28 passes, 54 opt-in skips and one failure (532.8 s logged). The narrow host picker repeated the 15-second Repository settings click timeout. A fresh complete unchanged gateway owner passed fourteen active cases with ten skips (118.0 s). Exact commands and evidence are recorded in [0224](../previews-annotations-and-gateway/0224-host-picker-narrow-tools-popover.md#latest-main-compatibility-refresh--2026-10-24). The original aggregate remains non-green.
- **Cleanup and scope:** the one-shot runner stopped/reset `qa-browser-e4907341-6e2`; the manual gateway profile `main-refresh-gateway-1024` was also stopped/reset, and both directories were confirmed absent. Its foreground launcher exited 143 when explicitly stopped after validation. Dedicated Electron, Docker, CLI scenario and iOS suites were outside this delta's platform/lifecycle scope; the isolated suite exercised its credential-free CLI flow, and live-provider opt-ins remained disabled. No source, assertion, timeout, skip or hook was changed to hide a failure.

## Environment-list UI main merge — 2026-10-24

Five complete browser owners passed separately; both native branch-suggestion cases remained non-green in the complete unchanged owner. The Electron realm-focus failure also reproduced in its unchanged owner. Exact commands, durations, merge parents, aggregate results and evidence are retained in [0790](0790-environment-list-main-merge-validation.md). No implementation, assertion, timeout or skip changed.


## MCP management review validation — 2026-10-25

- Original command: `ORKESTRATOR_E2E_PORT=15432 ORKESTRATOR_PUBLIC_E2E_PORT=15433 mise run test:logged -- --name mcp-browser-isolated-ports -- mise run test:browser`. Nine component workers completed 672 passes, 102 skips and eight failures in 670.7 seconds. The public-site suite was not reached by that command; its separate `ORKESTRATOR_PUBLIC_E2E_PORT=15433 mise run test:logged -- --name mcp-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts` passed in 12.3 seconds.
- Failures: both mobile compact-usage cases in `AgentUsage.spec.ts` exceeded the test deadline; mobile `DesignCanvas.spec.ts` did not show `Changed while away` before 30 seconds; mobile `ToolGroupFold.spec.ts` crossed the fold threshold with 57 px movement against a 2 px limit; desktop overflow follow retained scrollTop 704 instead of zero; desktop `VirtuosoFollow.spec.ts` retained `false` instead of `auto`; both native branch suggestions retained `rel` instead of `release/2.0` at five seconds.
- `ORKESTRATOR_E2E_PORT=15432 mise run test:logged -- --name mcp-browser-failure-rerun -- bunx playwright test --config e2e/playwright.config.ts --last-failed --workers=1` passed six cases and retained both native branch failures (46.3 seconds).
- Every complete owner was then run separately and sequentially with `ORKESTRATOR_E2E_PORT=15432 mise run test:logged -- --name mcp-browser-owner-<Owner> -- bunx playwright test --config e2e/playwright.config.ts <Owner>.spec.ts --workers=1`, substituting these exact owner names: `AgentUsage` (all pass, 16.9 seconds), `DesignCanvas` (all pass, 15.6 seconds), `ToolGroupFold` (all pass, 80.0 seconds), `VirtuosoFollow` (both desktop cases pass, existing mobile skips, 3.9 seconds), and `AgentLaunchDialog` (two passes, both native suggestions still fail, 21.9 seconds). The first four unchanged owners confirm intermittent aggregate failures. Native suggestions remain the previously recorded deterministic failures, not confirmed flakes.
- Evidence: `orkestrator-test-run.xAytt6/mcp-browser-isolated-ports.log.gz`, `orkestrator-test-run.a2Xfcn/mcp-browser-failure-rerun.log.gz`, `orkestrator-test-run.SD3GFQ/mcp-browser-owner-AgentLaunchDialog.log.gz`, and the separately retained logged summaries. Concurrent repository validation and other worktrees were active, so shared-host load is a hypothesis for the intermittent failures. No unrelated browser source, assertion, deadline, skip or hook was changed.
- MCP-specific evidence passed: backend and renderer regressions, static checks, the full Claude bridge package after updating its expected local scope, the pinned credential-free OpenCode live reload test, the real-stack gateway check, and the model-facing Codex project add/edit/rename/restart/remove scenario with next-turn adoption assertions. The disposable live profile was stopped and reset.

- Final repository result: `mise run test:logged -- --name mcp-all-tests -- mise run test` completed in 1084.8 seconds, including 494.9 seconds of workspace admission wait. Workspace, root/support and Codex protocol groups passed; backend had 11,043 passes, 81 skips and zero failures across 662 files, and web had 9,570 passes with ten skips. The sole failing group was Claude's old `local`-to-`project` scope expectation, corrected as part of this fix. Both its owning inventory file and the complete Claude bridge package were rerun successfully (`mcp-claude-inventory`, 0.9 seconds; `ORKESTRATOR_TEST_WORKERS=2 mise run test:logged -- --name mcp-claude-suite -- bun run --cwd bridges/claude-bridge test:bridge`, 50.3 seconds). The original aggregate retains its failed exit status; its only failure has a passing complete-package rerun. Evidence: `orkestrator-test-run.Qq2ZHk/summary.json` and its compressed group logs. Static checks and all MCP-specific regression/live checks passed on the final implementation. Dedicated Docker, iOS and Electron scenario suites were outside this change's scope.


## Hidden-resume review validation — 2026-10-26

- **Change:** `153e956e2`, benchmark accounting/CDP cleanup and regression coverage for transcript materialization, hydration retries, and externally driven fixture streaming. Static checks and all focused tests passed, including both viewport cases of the new `RichTranscriptPerf.spec.ts`.
- **Browser command:** `mise run test:logged -- --name browser-tests -- mise run test:browser`. Nine workers completed 746 passes, 102 skips and twelve failures across 860 cases (985.2 s logged). The new stream cases passed. The chained public-site command was not reached; `mise run test:logged -- --name public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1 --output output/playwright/resume-public-browser` passed separately (21.5 s).
- **Browser failures:** mobile `DesignCanvasAccessibility.spec.ts:594` could not attach `plans (h2)` within five seconds; three mobile `PaneBreakpoint.spec.ts:98` variants could not find the terminal or projects drawer within five seconds; both mobile `SetupRecovery.spec.ts` cases could not find the native overlay within five seconds. Mobile `ToolGroupFold.spec.ts:153` (`a live group growing below a released reader preserves their place with reduce motion`) timed out waiting for `scrollend` at 30 seconds; desktop overflow-follow retained inner scrollTop 704 instead of zero at five seconds. Desktop `DesignCanvas.spec.ts:21` and `GlobalStyles.spec.ts:136` exceeded 30 seconds. Desktop native transcript paging retained row index 1 instead of greater than 1; desktop small-wheel transcript follow retained `false` instead of `auto` at five seconds.
- **Complete unchanged browser owners:** each command used `mise run test:logged -- --name <label>-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/<Owner>.spec.ts --workers=1 --output output/playwright/resume-<label>-owner`. Sequential owner results: `canvas` / `DesignCanvasAccessibility` passed (331.1 s), `setup` / `SetupRecovery` passed (16.4 s), `tool-group` / `ToolGroupFold` passed (100.3 s), `design` / `DesignCanvas` passed (18.0 s), `styles` / `GlobalStyles` passed (10.6 s), `paging` / `TranscriptPaging` passed (96.6 s), and `follow` / `VirtuosoFollow` passed (4.2 s, existing mobile skips). These passes establish intermittence for their aggregate failures, without establishing a root cause. An initial `pane` owner run passed its mobile cases but then lost its reused fixture server when the full suite exited; its four desktop connection refusals are a harness interruption, not new application failures. The fresh complete file then passed with its own server: `mise run test:logged -- --name pane-owner-final -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts --workers=1 --output output/playwright/resume-pane-owner-final` (22.5 s). All eight failing browser owners therefore passed unchanged separately.
- **Repository commands:** `mise run test:logged -- --name repository-tests -- mise run test` was started before the initial fake-socket test matcher was corrected. Its root group was stopped while stuck in that test; workspace validation completed in 1240.1 s, with 11,727 backend passes, 135 skips and two failures. Web (9,830 passes), desktop, protocol, CLI, public web, toolchain, every bridge and the protocol lockfile passed. A second invocation of the same command ran the corrected root file: 3,469 passes, eleven failures and one between-test error across 3,480 tests (667.90 s execution). Its bridge/protocol groups passed. The duplicate workspace group was cancelled with SIGINT after the first invocation completed, rather than rerunning the entire backend.
- **Backend failures and complete owners:** agent-mail backlog capacity exceeded five seconds (5023.13 ms); cold Codex child-card projection returned `recovering` instead of `idle` (1544.23 ms). `mise run test:logged -- --name mail-owner -- bun test --cwd apps/backend ./src/core/storage/agent-mail.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures` passed (1.4 s), and the corresponding `codex-cards-owner` command with `./tests/codex-subagent-cards.test.ts` passed (0.8 s). These are recurrences of [0661](../coordinator-and-multi-review/0661-agent-mail-backlog-aggregate-timeout.md) and [0310](../native-agents-and-transcripts/0310-codex-subagent-cards-projection-wait-timeout.md).
- **Persistent root failures:** ten firewall-policy cases and the isolated-checkout disk report exceeded five seconds; the disk assertion also surfaced as an error between tests. Complete owner commands `mise run test:logged -- --name firewall-owner -- bun test ./tests/unit/firewall-policy.test.ts --parallel=1 --only-failures` and the corresponding `disk-owner` / `./tests/unit/disk-report.test.ts` retained failures: firewall 32 passes/two failures (67.7 s), disk five passes/one failure/one error (5.7 s). This observation does not establish new flakes; earlier evidence is retained in [0632](../environments-and-containers/0632-firewall-policy-probe-budget.md) and [0259](../environments-and-containers/0259-disk-report-aggregate-timeout.md).
- **Evidence:** host temporary-directory `orkestrator-test-run.7ZX2fG/browser-tests.log.gz`; first repository group logs `orkestrator-test-run.f6RC8E/`, outer `orkestrator-test-run.hmtTh7/`; corrected root/bridge logs `orkestrator-test-run.9IYTzJ/`, outer `orkestrator-test-run.WJ4BM5/`; persistent owner logs `orkestrator-test-run.ZgS1YD/firewall-owner.log.gz` and `orkestrator-test-run.leZJav/disk-owner.log.gz`. Browser failure traces remain under `output/playwright/test-results/`; owner outputs use distinct `resume-*` directories. Passing text output is deleted by the logged runner.
- **Scope:** no unrelated implementation, assertion, deadline or skip was changed. Shared-host contention is a hypothesis, not a proven cause. The broad suite exits remain failed. Dedicated real-stack, Docker, Electron and iOS scenario suites were outside this harness/test-only change.

## Interactive command/prompt review — 2026-10-26

- `mise run test:browser`: 770 passed, 103 skipped, three failures (nine workers, 478.8 s).
- Tool-fold threshold geometry passed in the unchanged complete one-worker owner (77.9 s); tracked in [1012](../web-ui/1012-live-tool-fold-threshold-gap.md).
- Both native branch-suggestion cases still fail in the unchanged complete one-worker `AgentLaunchDialog.spec.ts` owner (22.4 s): expected `release/2.0`, received `rel`. This recurrence is not classified as a flake.
- Public-site browser suite passed separately (11.0 s). Component evidence: `orkestrator-test-run.pU67Df`; branch-owner evidence: `orkestrator-test-run.g7ileN`, below the host temporary directory.

## On-demand file-tree review validation — 2026-10-26

- **Original component command:** `mise run test:logged -- --name component-browser -- mise run test:browser`, nine Playwright workers, alongside the full non-iOS and disposable-stack browser suites. Result: 763 passed, 103 skipped, ten failed across 876 cases (737.4 s logged). Evidence: host temporary-directory `orkestrator-test-run.fAxUpS/component-browser.log.gz`.
- **Complete unchanged browser owners:** each command used `mise run test:logged -- --name browser-owner-<Owner> -- bunx playwright test --config e2e/playwright.config.ts e2e/<Owner>.spec.ts --workers=1`, sequentially. `AgentUsage` passed (18.1 s), `DesignCanvas` passed (23.4 s), `KeyboardShortcuts` passed (44.7 s), `ReviewValidationOutput` passed (21.4 s), `RichTranscriptPerf` passed (5.3 s), and `SettingsMachineRouting` passed (12.7 s). These confirm aggregate-only failures for those observations. Both native branch suggestions in `AgentLaunchDialog` still failed alone (`rel` instead of `release/2.0`; two passed, two failed, 24.5 s); this is not a new flake classification. Its evidence is `orkestrator-test-run.9nZGMZ/browser-owner-AgentLaunchDialog.log.gz`.
- **Public browser:** the chained public-site suite was not reached after the component failures. `mise run test:logged -- --name public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts` passed separately (11.4 s).
- **Repository command:** `mise run test:logged -- --name repo-tests -- mise run test`, workspace/root/bridges/protocol reservations 4/1/2/1. Web passed. Backend had 11,580 passes, 101 skips, four failures and two between-test errors across 677 files; desktop had two profile-cleanup assertion failures; Codex bridge had the known stale/ready catalogue mismatch. Root/support had 3,521 passes, three failures and one between-test error. The root diagnostic-bounds failure was a branch defect in two new absence assertions, fixed; its complete owner passed afterward (`diagnostic-bounds`, 17.9 s). The full aggregate remains failed (1029.1 s logged); artifacts are `orkestrator-test-run.7ku54G/` and enclosing `orkestrator-test-run.o7QG5Q/repo-tests.log.gz`.
- **Repository owner observations:** the unchanged environment-move owner passed (50.4 s); recurrences are recorded in [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md) and [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md). Codex catalogue remained non-green alone (28 passed, two failed, 3.6 s); desktop profile cleanup reproduced both unexpected `keychainWarning` fields (20 passed, two failed, 3.0 s). Firewall retained two deadlines alone (32 passed, two failed, 62.0 s), and disk-report retained its deadline (seven passed, one failed, one error, 6.3 s). Those observations are not newly classified as flakes. Their failure artifacts are respectively `orkestrator-test-run.6xDEra`, `.GBs5mq`, `.ZSIeeb`, and `.HN2Byd` under the host temporary directory.
- **Other backend owners:** the unchanged OpenCode host-start owner passed alone (6.0 s), tracked in [0723](../backend-services-and-tooling/0723-opencode-host-shutdown-retry-race.md), and the unchanged account owner passed alone (3.5 s), tracked in [0239](../backend-services-and-tooling/0239-agent-account-duplicate-directory-cleanup.md).
- **Real-stack browser:** the full `mise run test:agent:browser:isolated` completed with 30 passed, 68 skipped and six failures (962.4 s logged, `orkestrator-test-run.r7H9Cx/isolated-browser.log.gz`). The new file-tree case initially had an ambiguous loading selector; it was scoped to its directory, the failure injection made persistent until Retry, and mobile navigation awaited shell readiness. The other failures were signed-out Codex recovery, agent mail, narrow host maintenance, stopped-shell recovery and annotation evidence; their full owners were not rerun, so this observation does not classify them as flakes.
- **Final relevant evidence:** static checks, focused subtree store/hook/component/concurrency regressions, the registered local-subtree command test and diagnostic-bounds guard all passed. The corrected real-stack case passed alone in 101.1 s with `ORKESTRATOR_AGENT_TEST_PROFILE=subtree-regression-qa mise run test:logged -- --name focused-subtree-browser -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/browser-gateway.spec.ts --grep 'capped file tree'`. It covers loading, keyboard Retry, unchanged-bounded-tree polling, returning from Changes, ancestor collapse/reopen, and narrow-viewport reload. An earlier manual profile was inadvertently stopped by the logged runner's inactivity watchdog; it was restarted without that wrapper before the passing run. Both disposable profiles were stopped and reset.
- **Assessment:** shared-host contention is a hypothesis for the aggregate-only failures; no unrelated implementation, assertion, deadline or skip was changed. Broad suite exit statuses remain failed. Dedicated Docker, Electron and iOS scenario suites were outside these renderer/store changes.

## Coordinator upstream-send review — 2026-10-28

The exact review command `mise run test:logged -- --name browser -- mise run
test:browser` reran with nine workers: 897 passed, 105 skipped and two failed
in 525.4 seconds logged. Both failures were the established native branch
suggestion case in `e2e/AgentLaunchDialog.spec.ts:18`, on mobile and desktop:
expected `release/2.0`, received `rel`. The preparation-only unrendered-layer
failure did not recur. No browser owner or assertion changed.

Evidence is `orkestrator-test-run.NTA9Xf/browser.log.gz` below the host temporary
directory. The browser command remains non-green and its chained public-site
step was run separately because the component failure prevented it starting.

The separate public-site command passed (exit 0, 10.7 seconds):
`mise run test:logged -- --name public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts`.


## Uniform app shortcut review repairs — 2026-10-28

Implementation is committed as `3b779c667`. The focused protocol and Electron
shortcut tests, individual web/desktop/protocol/e2e typechecks, changed-file
format/lint checks, and all 64 combined shortcut/settings-layout browser cases
passed. The exact repository rerun passed in 204.1 seconds (see 1253).

The exact original component command was repeated through the logged runner:

```sh
mise run test:logged -- --name review-repair-browser -- mise run test:browser
```

With nine workers it finished in 1,155.4 seconds: 911 passed, 105 skipped,
12 failed. Every shortcut case passed. The failures were:

| Owner | Failures |
| --- | --- |
| AgentLaunchDialog | Native branch suggestion, both viewports (`rel` instead of `release/2.0`) |
| DataSavingGateway | Mobile resume/reconnect scenario |
| DesignCanvas | Both viewport cases exceeded the 30-second test deadline |
| DesignCanvasAccessibility | Mobile unrendered-frame layer selection (1249) |
| PipelineFlow | Mobile inactive review-pass rehydration |
| SetupRecovery | Both mobile retry/skip hit-target scenarios |
| ToolGroupFold | Mobile released-reader placement and desktop live fold threshold |
| StreamingTranscript | Desktop scrollbar departure after find |

The complete native-branch/retention owners had already been rerun unchanged
with one worker: 21 passed, 20 skipped, three failed in 144.9 seconds. The two
native branch failures persisted, as did desktop Cursor saturation (0963).
The public-site step was not reached by the failed component chain; it passed
separately in 27.6 seconds:

```sh
mise run test:logged -- --name review-repair-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts
```

Evidence below the host temporary directory:
`orkestrator-test-run.grSN2i/review-repair-browser.log.gz` and
`orkestrator-test-run.E3EaSR/recorded-browser-owners.log.gz`.
No component assertions, timeouts or skips were weakened. An earlier aggregate
was stopped after a new settings-fixture input changed its tab order; the extra
controls now require `?search-ui`, and all 64 owning browser cases passed before
the exact final aggregate above. A separate earlier focused attempt overlapped
artifact directories; the final focused/aggregate runs used the directory
sequentially.

The exact isolated-browser preparation command was also repeated:

```sh
mise run test:logged -- --name review-repair-isolated-browser -- mise run test:agent:browser:isolated
```

It reached case 79/109 and hit its overall command deadline (987.0 seconds),
so there is no complete pass/fail count. Before that it reported failures in
`browser-gateway.spec.ts:711` (capped file tree), `:2718` (persisted diff
baselines), and `design-canvas.spec.ts:13` (UPPER.ORKDES text fallback).
Those real-stack owners were not rerun separately in this repair, and these
observations are not newly classified as flakes. Cleanup stopped and reset
`qa-browser-0908f785-2b8`; a final `dev:status --json` reported `missing` and an
empty `live` object. Evidence:
`orkestrator-test-run.lc35do/review-repair-isolated-browser.log.gz`.

Electron's exact rerun and complete service-preview owner both retained the
existing HMR failure; their commands/counts are recorded in 1303. The earlier
passing full build, full lint and full typecheck preparation commands were not
repeated redundantly.


The complete unchanged design and layer owners then passed sequentially with
one worker (20 passed, exit 0, 77.0 seconds):

```sh
mise run test:logged -- --name design-and-layer-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/DesignCanvas.spec.ts e2e/DesignCanvasAccessibility.spec.ts e2e/SetupRecovery.spec.ts --workers=1
```

This includes both DesignCanvas viewport cases (0174), all 14 accessibility
cases (1249), and all four SetupRecovery cases. It establishes aggregate-only
failure for those observations, without establishing a root cause or fix.
DataSavingGateway, PipelineFlow, ToolGroupFold and StreamingTranscript were
not rerun separately in this repair, so their latest failures remain
unclassified and non-green. All shortcut/settings regression checks passed.


## Scheduling switch review — 2026-10-29

The exact browser retry first refused the default fixture port because it
belonged to another checkout. The same command then ran on free fixture ports:

```sh
ORKESTRATOR_E2E_PORT=63550 ORKESTRATOR_PUBLIC_E2E_PORT=63552 mise run test:logged -- --name scheduling-review-browser -- mise run test:browser
```

The component suite reported 937 passed, 105 skipped and four failed in 9.6
minutes. Both native branch-suggestion cases still received `rel` instead of
`release/2.0`. Desktop ToolGroupFold's waiting-group case received inner
scrollTop 704 instead of zero (existing [0747](../web-ui/0747-tool-group-overflow-follow.md)).
Desktop VirtuosoFollow's re-engagement decision remained `false` instead of
`auto` (existing [0153](../native-agents-and-transcripts/0153-virtuoso-follow-parallel-scroll-release.md)).
Settings cases passed. Preparation's DataSavingGateway and PaneBreakpoint
failures did not recur.

The three complete unchanged owners were rerun with one worker:

```sh
ORKESTRATOR_E2E_PORT=63550 mise run test:logged -- --name scheduling-browser-owners -- bunx playwright test --config e2e/playwright.config.ts AgentLaunchDialog.spec.ts ToolGroupFold.spec.ts VirtuosoFollow.spec.ts --workers=1 --output output/playwright/scheduling-review-owners
```

This reported 42 passed, two skipped and two failed in 1.7 minutes. All 38
ToolGroupFold cases and both desktop VirtuosoFollow cases passed; the two
native branch-suggestion cases still failed. Their failure is not newly
classified as intermittent. No owning implementation, assertion, timeout or
skip changed.

The aggregate did not reach its public-site stage. It passed separately
(exit 0, 16.9 s):

```sh
ORKESTRATOR_PUBLIC_E2E_PORT=63552 mise run test:logged -- --name scheduling-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts --workers=1
```

Evidence under the host temporary directory:
`orkestrator-test-run.NFbZp8/scheduling-review-browser.log.gz` and
`orkestrator-test-run.e92Fv0/scheduling-browser-owners.log.gz`.
The browser aggregate remains non-green.

## Transcript media snapshot review repair — 2026-10-29

Preparation at `63b8a00d7` reported 952 passed, 106 skipped and the two
unchanged native branch-suggestion failures (`rel` rather than `release/2.0`).
The complete one-worker owner reproduced both failures (two passed, two
failed, 23.7 s):

```sh
mise run test:logged -- --name preparation-browser-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1
```

Evidence: `orkestrator-test-run.mHoLpL/preparation-browser-owner.log.gz` under
the host temporary directory. This recurrence is not classified as a newly
confirmed flake. No native branch component, assertion, timeout or skip changed.
The changed attachment browser owner, including snapshot hover and remount
coverage, passed separately in both viewports (9.4 s).

The exact `mise run test:browser` command was rerun after the media fixes:
952 passed, 106 skipped and four failed (exit 1, 415.8 s). Both native branch
cases recurred, along with both viewports of the existing streaming find
convergence case ([0767](../native-agents-and-transcripts/0767-streaming-find-convergence-aggregate-timeout.md)).
The attachment cases, including the new snapshot regression, passed.

```sh
mise run test:logged -- --name review-repair-browser -- mise run test:browser
```

Evidence: `orkestrator-test-run.Tb46kA/review-repair-browser.log.gz` under the
host temporary directory. The public-site stage was blocked by the chained
component-suite failure and was selected separately.

The complete unchanged streaming owner passed alone (44.3 s), confirming the
0767 recurrence. The separately selected public-site browser stage passed
(10.8 s). Their exact commands are recorded in the 0767 case above. The full
repository rerun (`mise run test`) passed in 156.7 s; targeted media backend,
renderer and browser tests, scoped format/lint, and backend/web/e2e types passed.

## External preview review fixes — 2026-10-29

The exact required rerun,
`mise run test:logged -- --name browser -- mise run test:browser`, reported
956 passed, 106 skipped and two failed (455.4 s). Both failures are the
unchanged native branch-suggestion case in `e2e/AgentLaunchDialog.spec.ts`,
at phone and desktop widths: expected `release/2.0`, received `rel`.
All terminal-link browser regressions passed.

The complete unchanged owner reproduces both failures (two passed, two failed,
21.6 s):

```sh
mise run test:logged -- --name native-branch-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1
```

The public-site stage was again blocked by the component failures and passed
separately (exit 0, 11.2 s):

```sh
mise run test:logged -- --name public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts
```

Evidence: `orkestrator-test-run.g2Dbgd/browser.log.gz` and
`orkestrator-test-run.aLrszZ/native-branch-owner.log.gz` in the host temporary
directory. This is a persistent failure, not a newly classified flake. No
native branch implementation, assertion, timeout or skip changed.


## Coordinator timers/account review — 2026-10-30

The exact required browser rerun reported 983 passed, 106 skipped and three
failed (507.4 seconds logged):

```sh
mise run test:logged -- --name review-repaired-browser -- mise run test:browser
```

Both native branch-suggestion cases again expected `release/2.0` and received
`rel`. The third failure was the desktop transcript find-convergence case
tracked in [0767](../native-agents-and-transcripts/0767-streaming-find-convergence-aggregate-timeout.md).
The complete unchanged native branch owner reproduced both failures (two
passed, two failed; 23.4 seconds logged):

```sh
mise run test:logged -- --name native-branch-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1
```

The public-site stage, blocked by the chained component failure, passed
separately (exit 0, 10.5 seconds logged):

```sh
mise run test:logged -- --name public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts
```

Artifacts are `orkestrator-test-run.WutQx0/review-repaired-browser.log.gz`
and `orkestrator-test-run.GCMoTz/native-branch-owner.log.gz` under the host
temporary directory. No native branch implementation, assertion, deadline or
skip changed. The backend-focused fixes, targeted regressions, backend types,
formatting and scoped lint pass; the full default suite passes in 170 seconds.

The complete unchanged streaming owner then passed alone (exit 0, 47.7 s),
confirming the 0767 recurrence for this run. The native branch failures remain
persistent; they are not newly classified flakes.

## PR auto-merge review validation — 2026-10-31

The exact recorded command, `mise run test:logged -- --name browser -- mise run
test:browser`, completed with 982 passed, 106 skipped and eight failed using
nine Playwright workers (634.1 s). The complete repository command, `mise run
test`, passed all four groups after the checkout-local pinned Codex binary was
installed. Auto-merge backend, monitor, launch, startup, and rendered ActionBar
regressions and scoped static checks passed.

The browser failures were in unchanged owners:

- Mobile `PaneBreakpoint.spec.ts:98`: first visible transcript message 35 instead of 36.
- Both viewports, `ToolGroupFold.spec.ts:442`: the appended group retained scrollTop 704 instead of zero.
- Mobile `DataSavingGateway.spec.ts:18`: `gateway-state` was absent after reload.
- Desktop `BackgroundTaskOutcome.spec.ts:18`: container Task outcome card focus timed out.
- Desktop `KeyboardShortcuts.spec.ts:33`: two xterm helper textareas matched a strict locator.
- Both viewports, `AgentLaunchDialog.spec.ts:18`: native branch selection retained `rel` instead of `release/2.0`.

Evidence is `orkestrator-test-run.FPsNFB/browser.log.gz` below the host temporary
directory. The complete unchanged native branch owner also failed alone with
one worker (two passed, two failed, 23.6 s):

```sh
mise run test:logged -- --name native-datalist-isolated -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1
```

Its evidence is `orkestrator-test-run.DXTVKS/native-datalist-isolated.log.gz`.
The remaining five complete browser owners were rerun sequentially in one
worker, without source, assertion, timeout, or skip changes:

```sh
mise run test:logged -- --name browser-failing-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts e2e/ToolGroupFold.spec.ts e2e/DataSavingGateway.spec.ts e2e/BackgroundTaskOutcome.spec.ts e2e/KeyboardShortcuts.spec.ts --workers=1
```

The complete five-owner rerun passed (exit 0, 277.1 s). This confirms the
six non-native-picker aggregate failures were intermittent in this run. The
native picker remains non-green in its separate unchanged owning-file run.
No browser implementation, assertion, timeout, or skip changed. Shared-host
load and concurrent fixture activity were observed, but no root cause was
established. The failed aggregate prevented the chained public-site suite
from starting; no public-site files changed.

## PR auto-merge main-merge validation — 2026-10-31

- **Merge parents:** feature `b5590b25e`, target main `1fac33ff6`. Original merge conflicts were only four prose registry documents; both branches' observations were preserved. Additional checks covered the pre-existing uncommitted toolbar visual adjustment.
- **Static checks:** `mise run format:check`, `mise run lint` (warnings only), and `mise run test:logged -- --name merge-feature-types -- mise run typecheck` passed. Typechecking initially needed the newly merged desktop `@babel/core` dependency; `mise exec -- bun install --frozen-lockfile` installed it without lockfile changes.
- **Default suite:** `mise run test:logged -- --name merge-feature-tests -- mise run test` failed after 374.5 s logged. Root, bridges and protocol passed. All web tests passed (10,989 passed, ten skipped). Backend had two registered source-lock setup failures, case [0932](../backend-services-and-tooling/0932-mcp-source-lock-setup-under-load.md#auto-merge-main-merge-validation-recurrence--2026-10-31); the complete unchanged owner passed alone (1.1 s). Desktop encountered the missing dependency before installation completed; its complete source-hint documentation owner passed afterwards (1.3 s). The original aggregate remains failed.
- **Browser suite:** `mise run test:logged -- --name merge-feature-browser -- mise run test:browser`, nine Playwright workers, finished with 1,019 passed, 108 skipped and three failed (607.7 s logged): both native branch-picker cases retained `rel` instead of `release/2.0`, and mobile ToolGroupFold retained scrollTop 704 instead of zero. The component-stage failure prevented the chained public-site stage from starting; no public-site files changed.
- **Complete unchanged owners:** `mise run test:logged -- --name merge-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/AgentLaunchDialog.spec.ts --workers=1` finished with 40 passed and two failed (103.5 s). All 38 ToolGroupFold cases passed, confirming [0747](../web-ui/0747-tool-group-overflow-follow.md#auto-merge-main-merge-validation--2026-10-31); both persistent native branch-selection failures remained. No owning source, assertion, timeout or skip changed.
- **Evidence:** `orkestrator-test-run.0oakL2/merge-feature-tests.log.gz`, inner `orkestrator-test-run.oLFJHT/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`, `orkestrator-test-run.xHtE03/merge-feature-browser.log.gz`, and `orkestrator-test-run.OdWuh9/merge-browser-owners.log.gz`, below the host temporary directory.

## Tab-launch main merge — 2026-11-04

Merge parents: feature `8fa6d92cc`, main `7abf6ca1a`. Seven original conflicts
were retained in local Git metadata; both shortcut additions and tab-launch
shimmers were preserved alongside main's shared lazy loaders.

- `mise run test:logged -- --name merge-browser -- mise run test:browser`
  finished after 1477.6 s: 1274 passed, 126 skipped, 12 failed. The public-site
  stage did not run after component failures.
- The one-worker scenario rerun below finished after 153.6 s: 20 passed,
  two skipped, two failed. All ten other originally failing cases passed
  unchanged: mobile DataSavingGateway and assigned-composer Meta+I; native
  same-minute paging and automatic history loading in both viewports; desktop
  streaming-find release, tool-fold threshold and both VirtuosoFollow cases.
  This was a filtered scenario rerun, not complete-owner qualification.
- Both SettingsPageLayout cases reproduce: `gaps.length` is 5, expected 4.
  These are not classified as flakes.
- No owning implementation, assertion, timeout or skip changed for reruns.
  Shared-host load is a possible contributor, not an established cause.

```sh
NODE_ENV=development mise run test:logged -- --name merge-browser-failure-rerun -- bunx playwright test --config e2e/playwright.config.ts e2e/DataSavingGateway.spec.ts e2e/KeyboardShortcuts.spec.ts e2e/SettingsPageLayout.spec.ts e2e/StreamingTranscript.spec.ts e2e/ToolGroupFold.spec.ts e2e/TranscriptPaging.spec.ts e2e/VirtuosoFollow.spec.ts --workers=1 --grep 'data saving survives|Meta[+]I focuses|related Debug controls|same-minute page growing row zero|history pages in without a click|scrollbar departure after find|live group crossing the fold threshold|live transcript follow releases|small wheel release stays'
```

Other validation: focused pane/terminal/renderer-shortcut and protocol-shortcut
tests passed, as did formatting and lint. Global typechecking failed with six
errors in two backend test files identical to main. The default suite failed
(1646.8 s): root/support (3551 tests), bridges and protocol lockfile passed;
web/backend groups failed. Backend reported 14601 passed, 109 skipped,
55 failed and 40 errors. Portable-inputs stamps' Grok rotation/sign-out case
also timed out alone after 60 s (62.3 s logged), so it is not classified as
flaky. Broader deterministic failures remain unresolved by this merge task.

Evidence below the host temporary directory:
`orkestrator-test-run.1NFufQ/merge-browser.log.gz`,
`orkestrator-test-run.HlofyN/merge-browser-failure-rerun.log.gz`,
`orkestrator-test-run.LVWG8j/merge-tests.log.gz`,
`orkestrator-test-run.5678za/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`,
`orkestrator-test-run.r3JTBn/merge-portable-inputs-rerun.log.gz`,
and `orkestrator-test-run.TaUoiD/merge-check.log.gz`.

## Status token review — 2026-11-18

- **Base:** `b2c91abb94de8144c119aeccf4a31cf26b655d3b`. The
  recurrence check for 0493 against `origin/main` reported open.
- **Aggregate:** `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name browser -- mise run test:browser`
  used a runner-assigned fixture port and six Chromium workers. The
  30-minute watchdog interrupted the component suite after 731 of 1,932
  cases had started. The run produced no final pass counts and did not
  reach the public-site suite.
- **Assertion:** Mobile `design service host lifecycle › kills a host that
  replies but never exits` (`e2e/design-service-client.spec.ts:28`) measured
  3,215 ms for host shutdown against a limit of 2,000 ms. The retry ran
  before the watchdog interrupted the suite. The interruption reports
  for the later Sidebar specs occurred during runner shutdown.
- **Isolated result:** The complete mobile owning file passed in 5.0 s with
  one worker and retries disabled. The branch diff has no changes to the
  host lifecycle spec, client or fixture. The timing failure did not recur
  in isolation. Its root cause has not been established.
- **Evidence:** `orkestrator-test-run.zv5tC4/browser.log.gz` under the host's
  temporary directory. The four-digit case numbers are exhausted, so the
  timing observation is recorded with this aggregate case.

```sh
ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name design-service-client-isolated -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --project mobile-chromium --workers=1 --retries=0 --output output/agent-testing/design-00004-review-design-service design-service-client.spec.ts
```

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - Component-browser owners observed 2026-10-18 to 2026-11-04 (AgentUsage,
    BackgroundTaskOutcome, ClaudeInteractions, CloseRetention, DesignCanvas,
    DesignHistoryLayout, DiffViewerMobile, EnvironmentSettingsDrawer,
    FullscreenSettingsLayout, GitHubCliSetup, GlobalSettings, GlobalStyles,
    MonacoRuntime, MultiReviewFlow, NativeHeldSend, PaneBreakpoint,
    SetupRecovery, TerminalCornerToolbar, AddProjectDialog, MailTiles,
    OpenCodePipelineTranscript, PlanUsage, ReviewValidationOutput,
    KeyboardShortcuts, PipelineFlow, DataSavingGateway, TranscriptPaging,
    ToolGroupFold, VirtuosoFollow): [0382](../web-ui/0382-component-browser-parallel-load.md)
    (open), plus per-owner cases [0174](../design-canvas-and-artifacts/0174-design-canvas-parallel-browser-timeout.md) (resolved),
    [0351](../web-ui/0351-pane-breakpoint-parallel-startup.md) (open),
    [0749](../web-ui/0749-agent-usage-browser-startup-timeout.md) (resolved),
    [0153](../native-agents-and-transcripts/0153-virtuoso-follow-parallel-scroll-release.md) (open),
    [0747](../web-ui/0747-tool-group-overflow-follow.md) (open),
    [1012](../web-ui/1012-live-tool-fold-threshold-gap.md) (resolved),
    [0767](../native-agents-and-transcripts/0767-streaming-find-convergence-aggregate-timeout.md) (resolved),
    [1249](../design-canvas-and-artifacts/1249-design-layer-tree-unrendered-row.md) (open),
    [1310](../previews-annotations-and-gateway/1310-data-saving-gateway-browser-timeout.md) (open),
    [0963](../web-ui/0963-close-retention-cursor-cases-under-load.md) (resolved),
    [0784](../previews-annotations-and-gateway/0784-annotation-destination-browser-load-timeout.md) (environmental, AnnotationDestinationLayout)
    and [0228](../web-ui/0228-mobile-title-space-tooltip-dismissal.md) (open, MobileAppShellLayout).
    Their 30 s test and 5 s assertion deadlines predate `6302f96c6`, which
    raised the component test budget to 120 s and assertions to 30 s.
  - Native branch suggestion (`e2e/AgentLaunchDialog.spec.ts`), every
    observation: not a flake (failed alone every time; spec defect fixed by
    `ca85b9ce4`, #1530).
  - SettingsPageLayout Debug spacing (2026-11-04): not a flake
    (deterministic `gaps.length`; expectation updated in `1a66d95c3`).
  - Sidebar drag fixture (`e2e/MergedProjectList.spec.ts`, 2026-10-23): not a
    flake (fixture defect fixed on that branch). `e2e/RemoteMachineTree.spec.ts`
    cases: file deleted in `0237134fd`.
  - OpenCode conformance version assertions
    (`apps/backend/src/core/conformance-execution-policy.test.ts`): not a
    flake (deterministic `1.19.0` against the pinned `1.19.4`).
  - Isolated-stack and repository failures recorded with links in the
    sections above: [0224](../previews-annotations-and-gateway/0224-host-picker-narrow-tools-popover.md),
    [0494](../previews-annotations-and-gateway/0494-gateway-picker-diff-and-fixture-visibility.md),
    [0380](../design-canvas-and-artifacts/0380-design-text-fallback-pane-persistence.md),
    [0259](../environments-and-containers/0259-disk-report-aggregate-timeout.md),
    [0632](../environments-and-containers/0632-firewall-policy-probe-budget.md),
    [0192](../environments-and-containers/0192-firewall-bootstrap-shell-timeout.md),
    [0199](../environments-and-containers/0199-firewall-refresh-aggregate-timeouts.md),
    [0766](../environments-and-containers/0766-docker-registry-credential-error-aggregate-timeout.md),
    [0177](../native-agents-and-transcripts/0177-driven-observation-baseline-timeout.md),
    [0310](../native-agents-and-transcripts/0310-codex-subagent-cards-projection-wait-timeout.md),
    [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md),
    [0661](../coordinator-and-multi-review/0661-agent-mail-backlog-aggregate-timeout.md),
    [0258](../coordinator-and-multi-review/0258-coordinator-fixture-digest-aggregate-timeout.md),
    [0290](../backend-services-and-tooling/0290-toolchain-version-probe-empty-output.md),
    [0239](../backend-services-and-tooling/0239-agent-account-duplicate-directory-cleanup.md),
    [0341](../backend-services-and-tooling/0341-public-exec-restart-cleanup-eperm.md),
    [0723](../backend-services-and-tooling/0723-opencode-host-shutdown-retry-race.md),
    [0748](../backend-services-and-tooling/0748-claude-keychain-fallback-aggregate-timeout.md),
    [0481](../backend-services-and-tooling/0481-pty-resize-before-stty.md),
    [0932](../backend-services-and-tooling/0932-mcp-source-lock-setup-under-load.md),
    [9858](../design-canvas-and-artifacts/9858-mermaid-watchdog-elapsed-under-load.md),
    [0514](../design-canvas-and-artifacts/0514-runtime-listener-port-reservation.md),
    [0517](../design-canvas-and-artifacts/0517-container-preview-containment-merge-timeout.md),
    [0093](../agent-bridges/0093-runtime-environment-refresh-sources-configured-r.md),
    [0182](../agent-bridges/0182-cursor-auth-readiness-aggregate-timeout.md),
    [0219](../agent-bridges/0219-acp-generalization-hook-timeout.md),
    [1303](../previews-annotations-and-gateway/1303-vite-hmr-preview-fails-alone.md) and
    [9863](../electron-and-desktop/9863-electron-nickname-reload-timeout.md).
- **Still uncovered:**
  - `design service host lifecycle > kills a host that replies but never
    exits` (`e2e/design-service-client.spec.ts:28`) - last observed
    2026-11-18 (after `6302f96c6`), mobile host shutdown took 3,215 ms
    against the test's own 2,000 ms bound; passed alone; no owning case.
  - Component owners with no owning case in any group, observed 2026-10-18
    or 2026-10-22 with no per-test symptom recorded (so not shown to be a
    30 s deadline): `e2e/MachinesSettings.spec.ts` (six desktop cases),
    `e2e/PullRequestCheckStatus.spec.ts` (three mobile cases),
    `e2e/ReviewLaunchDialog.spec.ts:3`, `e2e/AgentModelPicker.spec.ts:3`,
    `e2e/ReadCoordinator.spec.ts:25` and `e2e/CodexSubagentCards.spec.ts:163`;
    each complete owner passed alone.
- **Tried:** searched every group index for each owning spec and for
  `design-service-client` and `kills a host`; no rerun (Playwright specs are
  outside this sweep's rerun scope).
- **Needed:** an owning case in
  [Design canvas and transcript artifacts](../design-canvas-and-artifacts/0000-index.md)
  for the host-lifecycle timing bound (recorded here only because the
  observer found four-digit numbers exhausted; five-digit cases such as
  10009 exist), and owning cases in [Web UI](../web-ui/0000-index.md) for the six
  component owners above, or evidence they no longer recur; then this case can
  close as covered.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. Included design-service-client in the five-worker
Chromium batch. Neither shutdown bound failed. Measure the time from close to
child exit and parent notification on a recurrence before attributing the
two-second overrun to the runner. The 17-spec Chromium run used five workers and
zero retries (223 passed, 32 skipped, one failure in 10326).

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `kills a host that replies but never exits` | `e2e/design-service-client.spec.ts` | Passed four repeats per project under load. |
| Machine settings, pull request check status, read coordinator and Codex sub-agent card browser cases | `e2e/{MachinesSettings,PullRequestCheckStatus,ReadCoordinator,CodexSubagentCards}.spec.ts` | Passed four repeats per project under load. |
| Review launch and model picker cases (line 3 of each file) | `e2e/{ReviewLaunchDialog,AgentModelPicker}.spec.ts` | Passed four repeats on mobile under load; both tests are for mobile only. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

Cases linked above that are still open:
[0494](../previews-annotations-and-gateway/0494-gateway-picker-diff-and-fixture-visibility.md),
[0382](../web-ui/0382-component-browser-parallel-load.md),
[0351](../web-ui/0351-pane-breakpoint-parallel-startup.md),
[1249](../design-canvas-and-artifacts/1249-design-layer-tree-unrendered-row.md),
[0228](../web-ui/0228-mobile-title-space-tooltip-dismissal.md).

The other 7 unit test files named here that still exist also ran under load; all
passed every run. One of them, `conformance-execution-policy.test.ts`, ran apart
from the rest and passed 5 of 5; see
[0630](0630-modal-width-main-merge-validation.md).

Closed: nothing in this file is left without an owner.
