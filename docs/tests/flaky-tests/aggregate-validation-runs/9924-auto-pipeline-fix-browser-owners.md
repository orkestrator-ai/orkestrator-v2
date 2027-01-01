# Auto-pipeline fix validation: intermittent browser owners and incomplete broad checks

- **ID:** 9924
- **Status:** open
- **Date observed:** 2026-11-10
- **Branch:** `autopipeline-text-boxes-7182fc46ef5e-r1`, fix commit `944b37af1` after reviewed commit `02f72782c`.
- **Base:** `8d0ae2764e0a5875144d15ee0f526608e6c1c1e8` (`git merge-base HEAD origin/main`).

## Broad commands and evidence

The original review package remains unchanged under
`.orkestrator/review-artifacts/review-validation-72c4b295-e477-40fb-9344-8de43141dfa9/`.
Both recorded incomplete commands were rerun; neither completed successfully.

- `mise run test:logged -- --name review-default-tests -- mise run test`:
  exit 1 at 1,801.3 s. Every group waited for another worktree's exclusive
  host lease; no group reached execution before the 1,800 s deadline.
  Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.sAGIQ6/review-default-tests.log.gz`.
  This remains an unresolved validation limitation, not a passing suite or a
  flake classification. No missing tool or `unrelated` triage verdict was established.
- `mise run test:logged -- --name browser -- mise run test:browser` first
  refused the server on port 1422 because it belonged to another checkout
  (HTTP 403 ownership check). That server was left untouched. Evidence:
  `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.2zR0Uu/browser.log.gz`.
- `ORKESTRATOR_E2E_PORT=15182 ORKESTRATOR_PUBLIC_E2E_PORT=15183 mise run test:logged -- --name browser -- mise run test:browser`:
  exit 1 at 1,800.1 s. Nine Playwright workers reached progress 1,194/1,814
  before the runner deadline, reporting 69 named failures across 24 owners.
  There are no final pass/skip totals. The public-site suite was not reached.
  Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.pcV7xY/browser.log.gz`.

This fix's code and test edits are confined to the Auto-pipeline launch component,
its component tests and its browser spec. No named failure is in that spec. Its
complete browser owner passed separately at both viewports:

```sh
ORKESTRATOR_E2E_PORT=15184 mise run test:logged -- --name address-auto-pipeline-browser -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-auto-pipeline-browser e2e/AutoPipeline.spec.ts
```

Exit 0, 106.4 s. The component tests, focused web and E2E typechecks, and
changed-file formatting and lint also passed. This does not establish a
passing default or full browser suite.

## Complete unchanged owner reruns

Every command below runs just one owning file, one worker, both viewport
projects and a separate output directory. All 15 complete unchanged owners
passed. No owning spec, assertion, timeout, retry or skip was changed. Passing
logs are removed by `test:logged`.

- `e2e/BackgroundTaskOutcome.spec.ts`: passed, 173.0 s.
  `ORKESTRATOR_E2E_PORT=15185 mise run test:logged -- --name address-background-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-background-alone e2e/BackgroundTaskOutcome.spec.ts`
- `e2e/DataSavingGateway.spec.ts`: passed, exit 0.
  `ORKESTRATOR_E2E_PORT=15210 mise run test:logged -- --name address-datasavinggateway-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-datasavinggateway-alone e2e/DataSavingGateway.spec.ts`
- `e2e/RemoteMachineTree.spec.ts`: passed, 147.9 s.
  `ORKESTRATOR_E2E_PORT=15186 mise run test:logged -- --name address-remote-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-remote-alone e2e/RemoteMachineTree.spec.ts`
- `e2e/ReviewValidationOutput.spec.ts`: passed, 56.2 s.
  `ORKESTRATOR_E2E_PORT=15187 mise run test:logged -- --name address-validation-output-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-validation-output-alone e2e/ReviewValidationOutput.spec.ts`
- `e2e/RichBlockNotices.spec.ts`: passed, 31.3 s.
  `ORKESTRATOR_E2E_PORT=15188 mise run test:logged -- --name address-rich-notices-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-rich-notices-alone e2e/RichBlockNotices.spec.ts`
- `e2e/SidebarDrag.spec.ts`: passed, 333.4 s.
  `ORKESTRATOR_E2E_PORT=15189 mise run test:logged -- --name address-sidebar-drag-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-sidebar-drag-alone e2e/SidebarDrag.spec.ts`
- `e2e/StaticHtmlArtifact.spec.ts`: passed, exit 0.
  `ORKESTRATOR_E2E_PORT=15211 mise run test:logged -- --name address-statichtmlartifact-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-statichtmlartifact-alone e2e/StaticHtmlArtifact.spec.ts`
- `e2e/StreamingTranscript.spec.ts`: passed, exit 0.
  `ORKESTRATOR_E2E_PORT=15212 mise run test:logged -- --name address-streamingtranscript-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-streamingtranscript-alone e2e/StreamingTranscript.spec.ts`
- `e2e/SuborkGroup.spec.ts`: passed, exit 0.
  `ORKESTRATOR_E2E_PORT=15213 mise run test:logged -- --name address-suborkgroup-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-suborkgroup-alone e2e/SuborkGroup.spec.ts`
- `e2e/TerminalCornerToolbar.spec.ts`: passed, exit 0.
  `ORKESTRATOR_E2E_PORT=15214 mise run test:logged -- --name address-terminalcornertoolbar-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-terminalcornertoolbar-alone e2e/TerminalCornerToolbar.spec.ts`
- `e2e/TerminalLinks.spec.ts`: passed, exit 0.
  `ORKESTRATOR_E2E_PORT=15215 mise run test:logged -- --name address-terminallinks-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-terminallinks-alone e2e/TerminalLinks.spec.ts`
- `e2e/TerminalSelection.spec.ts`: passed, exit 0.
  `ORKESTRATOR_E2E_PORT=15216 mise run test:logged -- --name address-terminalselection-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-terminalselection-alone e2e/TerminalSelection.spec.ts`
- `e2e/ThreadChangesSummary.spec.ts`: passed, exit 0.
  `ORKESTRATOR_E2E_PORT=15217 mise run test:logged -- --name address-threadchangessummary-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-threadchangessummary-alone e2e/ThreadChangesSummary.spec.ts`
- `e2e/TmuxComposeFocus.spec.ts`: passed, exit 0.
  `ORKESTRATOR_E2E_PORT=15218 mise run test:logged -- --name address-tmuxcomposefocus-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-tmuxcomposefocus-alone e2e/TmuxComposeFocus.spec.ts`
- `e2e/TranscriptPaging.spec.ts`: passed, exit 0.
  `ORKESTRATOR_E2E_PORT=15219 mise run test:logged -- --name address-transcriptpaging-alone -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output output/agent-testing/address-transcriptpaging-alone e2e/TranscriptPaging.spec.ts`

A passing complete owner establishes intermittency for its failures. It does
not establish host contention as the cause and does not excuse the incomplete
full command. Cases 0237, 0767, 1310, 5361 and 7272 retain their own observations
and index updates; their recurrence checks against the recorded base and
`origin/main` all reported `open`.

## Named failures

The exact tests below come from the saved full-run log. An owner without a
separate pass remains **undetermined**, not classified as pre-existing,
environmental or flaky. Those failures are left for the verifier because the
reported failure locations do not involve an edited Auto-pipeline file, and
this stage has no evidence tying them to the branch's changes. No reproduction
was run against the target branch.

| Project | Location | Exact test | Disposition |
| --- | --- | --- | --- |
| mobile-chromium | `e2e/BackgroundTaskOutcome.spec.ts:47` | Agent Stop reveals without moving the activity slot or card | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/RemoteMachineTree.spec.ts:157` | remote failed deletion shows one complete failure message and a Retry action | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/RemoteMachineTree.spec.ts:174` | a slow remote delete says how long it has run and which step it is on | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/ReviewValidationOutput.spec.ts:286` | mobile queued status and stop control fit together at 320px after reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/ReviewValidationOutput.spec.ts:286` | mobile queued status and stop control fit together at 390px after reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/RichBlockNotices.spec.ts:4` | diagram failures show the right tone, source and retry controls | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:83` | local folder drag shifts expanded target as one block before release | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:83` | local folder drag shifts collapsed target as one block before release | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:83` | merged folder drag shifts expanded target as one block before release | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:83` | merged folder drag shifts collapsed target as one block before release | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:136` | merged project header drop reorders expanded projects and survives reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:216` | repository drop rule reorders expanded groups and survives reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:216` | repository drop above rule reorders expanded groups and survives reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:216` | repository drop above rule reorders collapsed groups and survives reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:216` | repository drop below rule reorders expanded groups and survives reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:216` | repository drop rule reorders collapsed groups and survives reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:256` | machine name pointer reorder persists and restores focus | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:216` | repository drop below rule reorders collapsed groups and survives reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:256` | machine name keyboard reorder persists and restores focus | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:346` | machine released in empty space below collapsed sections moves to the end | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:381` | keyboard machine reorder from Self visits adjacent unequal-height sections | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SidebarDrag.spec.ts:381` | keyboard machine reorder from Remote visits adjacent unequal-height sections | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/StaticHtmlArtifact.spec.ts:407` | static HTML presentation › over-budget documents say so and keep saved preview and source | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/StreamingTranscript.spec.ts:361` | scrollbar departure after find stays put when streaming reapplies highlights | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/SuborkGroup.spec.ts:82` | maximum targets fit at desktop and 320px and retain Stop and all rows | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TerminalCornerToolbar.spec.ts:72` | touch history is visible and opens on tap at phone and tablet widths | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TerminalLinks.spec.ts:4` | OSC 8 primary Control clicks route through the persistent terminal handler | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TerminalLinks.spec.ts:4` | OSC 8 primary Meta clicks route through the persistent terminal handler | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TerminalSelection.spec.ts:6` | macOS Option selection sends no input in shell mode | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TerminalSelection.spec.ts:6` | macOS Option selection sends no input in mouse mode | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/ThreadChangesSummary.spec.ts:13` | thread strip retains ready status and containment across reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/ThreadChangesSummary.spec.ts:13` | thread strip retains loading status and containment across reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/ThreadChangesSummary.spec.ts:13` | thread strip retains interrupted status and containment across reload | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TmuxComposeFocus.spec.ts:5` | tmux keeps focus after mouse send succeeds | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TmuxComposeFocus.spec.ts:5` | tmux keeps focus after Enter send succeeds | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TmuxComposeFocus.spec.ts:5` | tmux keeps focus after mouse send fails | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TmuxComposeFocus.spec.ts:5` | tmux keeps focus after Enter send fails | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:22` | native: a same-minute page growing row zero holds the original tool position | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:22` | native: paging before prose holds the original tool position | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:22` | native: paging before prose in a byte-bounded view holds the original tool position | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:22` | reviewer: a same-minute page growing row zero holds the original tool position | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:22` | reviewer: paging before prose holds the original tool position | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/TranscriptPaging.spec.ts:430` | native: history pages in without a click, opening with a page and paging near the top | Complete unchanged owner passed separately |
| mobile-chromium | `e2e/DataSavingGateway.spec.ts:18` | data saving survives reload, stays client-local and preserves event latency through resume and reconnect | Complete unchanged owner passed separately |
| desktop-chromium | `e2e/CoordinatorActions.spec.ts:47` | real shell measures viewport cutoff, excludes overscan, navigates and resolves live questions | Undetermined; no isolated result |
| desktop-chromium | `e2e/CoordinatorActions.spec.ts:107` | a jump glows the item at its own width and fades (narrow) | Undetermined; no isolated result |
| desktop-chromium | `e2e/CoordinatorActions.spec.ts:180` | with reduced motion the jump glow shows without fading and is removed | Undetermined; no isolated result |
| desktop-chromium | `e2e/CoordinatorActions.spec.ts:330` | wide header folds the docked panel to its icon, and only the icon or header toggles it | Undetermined; no isolated result |
| desktop-chromium | `e2e/CoordinatorActions.spec.ts:368` | the wide choice persists across reload, other windows and narrow resizes | Undetermined; no isolated result |
| desktop-chromium | `e2e/CoordinatorActions.spec.ts:426` | reduced motion shows and hides without a transition in both modes | Undetermined; no isolated result |
| desktop-chromium | `e2e/CoordinatorActions.spec.ts:445` | a short pane shows the newest whole cards and never scrolls | Undetermined; no isolated result |
| desktop-chromium | `e2e/CoordinatorPaneTree.spec.ts:82` | sortable tab exposes its accessibility attributes and pointer listener | Undetermined; no isolated result |
| desktop-chromium | `e2e/CoordinatorPaneTree.spec.ts:96` | keyboard focus routes Find and Escape between restored native composers | Undetermined; no isolated result |
| desktop-chromium | `e2e/DiffBase.spec.ts:3` | Changes keeps its selected style through comparison, reload and reset | Undetermined; no isolated result |
| desktop-chromium | `e2e/EnvironmentNetworkPolicy.spec.ts:5` | policy 2 explains the override instead of suggesting an image-only rebuild | Undetermined; no isolated result |
| desktop-chromium | `e2e/EnvironmentNetworkPolicy.spec.ts:31` | network state enforced retains its distinct explanation after reload | Undetermined; no isolated result |
| desktop-chromium | `e2e/EnvironmentNetworkPolicy.spec.ts:31` | network state off retains its distinct explanation after reload | Undetermined; no isolated result |
| desktop-chromium | `e2e/EnvironmentNetworkPolicy.spec.ts:31` | network state old retains its distinct explanation after reload | Undetermined; no isolated result |
| desktop-chromium | `e2e/EnvironmentNetworkPolicy.spec.ts:31` | network state missing retains its distinct explanation after reload | Undetermined; no isolated result |
| desktop-chromium | `e2e/EnvironmentNetworkPolicy.spec.ts:31` | network state failed retains its distinct explanation after reload | Undetermined; no isolated result |
| desktop-chromium | `e2e/ExpandedViewers.spec.ts:12` | source viewer preserves its expanded width inside the viewport | Undetermined; no isolated result |
| desktop-chromium | `e2e/ExpandedViewers.spec.ts:12` | file viewer preserves its expanded width inside the viewport | Undetermined; no isolated result |
| desktop-chromium | `e2e/FloatingNotices.spec.ts:133` | coordinator splits keep notices in their conversation pane | Undetermined; no isolated result |
| desktop-chromium | `e2e/FullscreenSettingsLayout.spec.ts:53` | desktop settings sections › a deep-linked last section is visible on mount, reload and a repeated request | Undetermined; no isolated result |
| desktop-chromium | `e2e/GitHubCliSetup.spec.ts:3` | GitHub setup retries status and polling failures and rehydrates after reload | Undetermined; no isolated result |
| desktop-chromium | `e2e/GitHubCliSetup.spec.ts:26` | GitHub setup recovers completion while unmounted | Undetermined; no isolated result |
| desktop-chromium | `e2e/GlobalSettings.spec.ts:25` | Claude background limit persists across reload and clears when reset to default | Undetermined; no isolated result |
| desktop-chromium | `e2e/GlobalSettings.spec.ts:110` | raised detail without backend expiry metadata does not promise automatic reversion | Undetermined; no isolated result |
| desktop-chromium | `e2e/GlobalSettings.spec.ts:137` | keep-raised normalization settles autosave and external changes resync without writes | Undetermined; no isolated result |

## Remaining undetermined owners

- `e2e/CoordinatorActions.spec.ts`
- `e2e/CoordinatorPaneTree.spec.ts`
- `e2e/DiffBase.spec.ts`
- `e2e/EnvironmentNetworkPolicy.spec.ts`
- `e2e/ExpandedViewers.spec.ts`
- `e2e/FloatingNotices.spec.ts`
- `e2e/FullscreenSettingsLayout.spec.ts`
- `e2e/GitHubCliSetup.spec.ts`
- `e2e/GlobalSettings.spec.ts`

## Assessment

Most failures reported 30-second navigation/reload deadlines. Streaming find
also repeated its known unresolved-versus-converged predicate failure, and the
data-saving owner reached its 60-second deadline during context cleanup.
Shared-host contention is a hypothesis, not a demonstrated root cause. The
unexecuted remainder of the broad commands and every undetermined failure
remain validation limitations. No product or test behavior outside the
Auto-pipeline fixes was changed.


## Main merge validation, 2026-11-10

Merge parents: branch `fb3e0831cf3569772a661f51e9c50f1027414602` and
`origin/main` at `04639b12b71d4326a3b8941485367aca197f4966`.
The complete four-path original conflict list was retained before staging in
local Git metadata, tied to those parents. It includes the Auto-pipeline
component and its test, claim 9916, and this group's index. Main keeps claim
9916; this branch's case and references were renumbered to 9919.

- `mise run test:logged -- --name merge-default -- mise run test` exited 1 at
  1,800.0 s, after waiting about 789 s for the host lease. Protocol and bridge
  groups passed. The root group completed with 4,283 passes, 26 skips and one
  failure: `bounded test diagnostics > never passes a DOM-producing query
  result directly to toBeNull`. That failure reproduced alone (one pass, one
  failure) and identified two assertions already in the conflicted
  `AutoPipelineLaunch.test.tsx`. Both now compare the query result to null
  before asserting the boolean; the assertion semantics are unchanged.
  The complete diagnostics owner and Auto-pipeline owner then passed, as did
  `mise run check`. The workspace group was still running at the outer deadline,
  with eleven named failures across eight owning files. There is no final
  workspace total or passing aggregate result.
  Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.KMFO5Y/merge-default.log.gz`.
  Bounded root/workspace failure logs were also compressed into this merge's
  local Git metadata for resume.
- `ORKESTRATOR_E2E_PORT=15290 ORKESTRATOR_PUBLIC_E2E_PORT=15291 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=4 mise run test:logged -- --name merge-browser -- mise run test:browser`
  exited 1 at 1,800.0 s, reaching 1,197/1,814 with four workers. Its one named
  failure was the desktop `CoordinatorActions.spec.ts` test
  `reduced motion shows and hides without a transition in both modes`:
  `aria-expanded` stayed `false` after focus at line 441 (5 s assertion limit).
  There are no final pass/skip totals; the public-site suite was not reached.
  Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.kGUJpB/merge-browser.log.gz`.
- The complete Auto-pipeline browser owner passed at both viewports in 31.4 s:
  `ORKESTRATOR_E2E_PORT=15289 mise run test:logged -- --name merge-auto-pipeline-browser -- bunx playwright test --config e2e/playwright.config.ts e2e/AutoPipeline.spec.ts --workers=2`.
  Registry checks (`number-claims`, `todo-index`, `flaky-tests-index`) also passed.

### Individual workspace owner reruns

Each row runs exactly one unchanged owning file with `--parallel=1` through
`mise run test:logged -- --name <name> -- bun test --cwd <package> ./<path> --parallel=1 --only-failures`.
The aggregate used six workspace slots and one root slot. These are observed
results, not evidence of a common cause or a reproduction on main.

| Name | Package and path | Result | Failure artifact directory under `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/` |
| --- | --- | --- | --- |
| merge-container-exec-alone | apps/backend; tests/commands-container-exec.test.ts | 14 pass, 1 fail, 1 error; 29.2 s. Credential-helper test still hits its 5 s limit. | orkestrator-test-run.T5ZEPJ |
| merge-preview-ownership-alone | apps/backend; src/core/previews/listener-ownership.test.ts | 21 pass, 2 fail; 11.5 s. Both real-listener tests still receive `unchecked`. | orkestrator-test-run.QJ1iee |
| merge-container-readiness-alone | apps/backend; tests/container-readiness.test.ts | 19 pass, 2 fail; 16.9 s. Probe-clipping elapsed time exceeds 1,500 ms; renewed readiness still times out. | orkestrator-test-run.iBRBji |
| merge-shared-skills-alone | apps/backend; tests/portable-inputs-shared-skills.test.ts | 19 pass, 2 fail, 2 errors; 16.3 s. Relay import and linked-skill import hit their 5 s limits. | orkestrator-test-run.jk89ua |
| merge-portable-stamps-alone | apps/backend; tests/portable-inputs-stamps.test.ts | Incomplete: five-minute no-output watchdog; no test totals. The aggregate's changed-tree and planted-link failures remain undetermined. | orkestrator-test-run.IVMpxK |
| merge-diff-baseline-alone | apps/backend; src/core/diff-baseline.test.ts | Passed unchanged, 12.7 s. Aggregate test `a branch that took in newer target history is measured from where it now leaves it` timed out at 5,018.50 ms. Intermittency observed; cause unresolved. | Passing output deleted |
| merge-claude-state-alone | apps/backend; tests/claude-state-signal-integration.test.ts | Passed unchanged, 9.4 s. Aggregate test `hook writers serialize counters and retain a completed turn without any config` timed out at 5,002.13 ms. Intermittency observed; cause unresolved. | Passing output deleted |
| merge-cli-surface-alone | packages/cli; tests/command-surface.test.ts | 18 pass, 1 fail; 15.4 s. `zsh bashcompinit parses option values and offers short flags` still hits its 5 s limit. | orkestrator-test-run.sHzW8S |

`mise run flaky:recurrence -- 9919 --base fb3e0831cf3569772a661f51e9c50f1027414602`
reported `open` against the working-tree registry. The same query against
`--registry-ref origin/main` found no case 9919, as expected for this branch's
newly renumbered case. The two passing individual workspace owners establish
intermittency only for their own aggregate failures. The failing and incomplete
reruns above remain unresolved; no timeout, assertion, retry or skip in those
owners was changed.

### CoordinatorActions complete owner rerun

`ORKESTRATOR_E2E_PORT=15292 mise run test:logged -- --name merge-coordinator-actions-alone -- bunx playwright test --config e2e/playwright.config.ts e2e/CoordinatorActions.spec.ts --workers=1 --output output/agent-testing/merge-coordinator-actions`
finished in 124.8 s with 32 passes and two failures. The same reduced-motion
focus assertion at line 441 failed at both viewport projects. This remains
unresolved, not classified as flaky; the owner was not changed.
Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.UK8bUS/merge-coordinator-actions-alone.log.gz`.

All test processes launched for this merge have finished. No isolated app profile
was started. Real-stack agent qualification and unrelated scenario suites were
not run: this resolution changes the Auto-pipeline presentation and its tests,
plus registry metadata and links. The focused owner passes do not establish a
passing complete default or browser suite.

## Number collision resolution, 2026-11-10

The next main merge retained main’s claim 9919 and moved this case to 9920,
updating its index and incoming links. Earlier commands and number references
in the validation history above retain the IDs used when they were run.

## Spinner main merge validation — 2026-11-10

Merge parents: `42e62ee3c9d85bc462b3aaa2423fae55a279d5aa` and
`2ffeb36487da625e095ac6bb3daa287da184f3fe`. The original three conflicts
(component, unit tests and browser spec) were retained in local Git metadata
before staging. The resolution keeps this branch's form layout, confirmation
validation, cancellation and late-response protection, and incorporates main's
`aria-busy` and accessible status spinners. Overlapping redraft tests retain
the stronger late-response checks plus main's spinner and keyboard assertions.

- `mise run test:logged -- --name merge2-check -- mise run check`: passed, 4.3 s.
- `mise run test:logged -- --name merge2-auto-pipeline -- bun test --cwd apps/web ./src/components/review/AutoPipelineLaunch.test.tsx --parallel=1 --only-failures`: passed, 5.4 s.
- `ORKESTRATOR_E2E_PORT=15330 mise run test:logged -- --name merge2-auto-pipeline-browser -- bunx playwright test --config e2e/playwright.config.ts e2e/AutoPipeline.spec.ts --workers=2 --output output/agent-testing/merge2-auto-pipeline-browser`: passed at both viewports, 24.5 s.
- `mise run test:logged -- --name merge2-default -- mise run test`: passed, 1,273.2 s, including 638.9 s waiting for the host lease. All four groups passed.
- `ORKESTRATOR_E2E_PORT=15331 ORKESTRATOR_PUBLIC_E2E_PORT=15332 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=4 mise run test:logged -- --name merge2-browser -- mise run test:browser`: 1,661 passed, 152 skipped, one failed; 1,294.0 s. The sole failure was the Claude paused-question route disposal; its complete unchanged owner passed alone in 20.7 s. Exact evidence and recurrence check are in [0252](../native-agents-and-transcripts/0252-claude-paused-question-route-disposal.md#auto-pipeline-spinner-main-merge--2026-11-10).
- `ORKESTRATOR_PUBLIC_E2E_PORT=15334 mise run test:logged -- --name merge2-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts`: passed, 10.5 s.
- `ORKESTRATOR_AGENT_TEST_PROFILE=merge-spinner-7182 ORKESTRATOR_AGENT_TEST_RUN_ID=merge-spinner-7182 mise run test:logged -- --name merge2-gateway-smoke -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/browser-gateway.spec.ts --grep 'real browser gateway exercises an authoritative local environment'`: passed, 19.3 s.
- `mise run test:logged -- --name merge2-auto-pipeline-stack -- mise run test:agent:auto-pipeline`: passed, 52.1 s. The real backend, renderer and Pi bridge used a loopback fake model; editing, promotion, inactive-environment completion and reload passed.

Both disposable profiles (`merge-spinner-7182` and `qa-auto-pipeline-b8c9703b`)
were stopped and reset; `dev:status --json` confirmed both missing with no live
processes. No real provider requests were made. Screenshots are under
`output/visual-previews/merge2-*`; browser artifacts are under
`output/agent-testing/merge2-*` and `output/agent-testing/merge-spinner-7182/`.
Electron, Docker, preview and iOS scenario suites were not run because this
resolution affects the Auto-pipeline renderer and its tests. The full component
browser command remains failed despite the successful unchanged-owner rerun.

## Later main refresh, 2026-11-10

The subsequent merge retained main’s claim 9920 and moved this case to 9924,
the next number after the highest file and claim in use. Both sets of
streaming-find observations were retained in case 0767 and its index.
Earlier validation commands and historical IDs above remain unchanged.

## WebKit-scroll review round 2 recurrence — 2026-11-11

Branch `webkit-scroll-fix-d230c4f38350-r1`, base
`498b68766f5c9f357a3a86782406d1e9e0977559`, head `7fac685f4` (a scroll-hook
change for callers that pass `viewKey`; the coordinator-actions fixture does
not use the hook). `ORKESTRATOR_E2E_PORT=1497 mise run test:logged -- --name browser-rerun -- mise run test:browser`,
at host load average about 30, failed `e2e/CoordinatorActions.spec.ts:368`
on desktop: `page.goto` of a second page in the same context exceeded the
30 s test timeout (line 383). The suite was stopped by the 30-minute group
deadline at 1849 of 1852 cases. The complete owner alone at the same load
failed the same case on mobile the same way (33 passed, 1 failed, 114.6 s);
a second complete owner run, at load about 22 to 28, passed (exit 0, 54.4 s):
`ORKESTRATOR_E2E_PORT=1497 mise run test:logged -- --name owner-CoordinatorActions-2 -- bunx playwright test --config e2e/playwright.config.ts e2e/CoordinatorActions.spec.ts --retries=0`.
Intermittent under load; the cause is not established. No assertion or
timeout changed.

## Recurrence — 2026-11-13 (snapshot head recovery review)

Observed on `mise run test:logged -- --name browser-rerun -- mise run test:browser` (rerun of review preparation's incomplete browser command) at `8f5280090`, branch `snapshot-head-recovery-8d306f0af39d-r1`, base `17d28238c098b4443d1289df5c4ed75e7cc2802e`. The branch changes backend transcript projection, one backend test and docs, plus a comment in `e2e/agent-testing/conditional-reads-live.spec.ts`; it changes no `apps/web` or component-spec code. The run reached case 1,780 of 1,884 before the 1,800 s group deadline (load average 37 to 44) with three failures. The three owners were then rerun together with one worker: `mise run test:logged -- --name browser-three-owners -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ClaudeInteractions.spec.ts e2e/CoordinatorActions.spec.ts e2e/ToolGroupFold.spec.ts --workers=1` (82 passed, 1 failed, 1 skipped; 7.5 min). `mise run flaky:recurrence -- 9924 --base 17d28238c0` answered "open. Record the failure as a recurrence". mobile-chromium `e2e/CoordinatorActions.spec.ts:445` (`the wide choice persists across reload, other windows and narrow resizes`) timed out in `page.goto("/coordinator-actions")` for the second page at line 460; desktop passed. The complete unchanged owner passed in both projects in the one-worker rerun. No assertion or timeout changed.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - The component browser failures of 2026-11-10 to 2026-11-13, mostly 30 s
    `page.goto`, `page.reload` and test deadlines (the component suite's then
    default) across the named owners: fixed by `6302f96c6` (component test
    budget 120 s, assertion watchdog 30 s). Owners with their own cases:
    `SidebarDrag` [5361](../web-ui/5361-sidebar-drag-timeouts-under-load.md)
    (resolved); `StreamingTranscript` find predicate
    [0767](../native-agents-and-transcripts/0767-streaming-find-convergence-aggregate-timeout.md)
    (resolved); `DataSavingGateway` 60 s cleanup
    [1310](../previews-annotations-and-gateway/1310-data-saving-gateway-browser-timeout.md)
    (open); `TerminalCornerToolbar`
    [0237](../web-ui/0237-terminal-toolbar-reload-duplicate-ready.md) (open);
    `TranscriptPaging`
    [0483](../native-agents-and-transcripts/0483-transcript-paging-prepend-index-timing.md)
    (resolved); `CoordinatorPaneTree` and `FloatingNotices`
    [7150](../coordinator-and-multi-review/7150-coordinator-browser-navigation-timeouts.md)
    (open); `GitHubCliSetup`
    [9947](../environments-and-containers/9947-github-cli-setup-poll-alert-under-load.md)
    (open); `GlobalSettings` and the other undetermined owners
    [0382](../web-ui/0382-component-browser-parallel-load.md) (open).
  - `reduced motion shows and hides without a transition in both modes`
    (`e2e/CoordinatorActions.spec.ts`, 5 s assertion):
    [9920](../web-ui/9920-coordinator-actions-focus-after-resize.md)
    (resolved). The later `CoordinatorActions` `page.goto` deadlines (lines
    368 and 445, 2026-11-11 and 2026-11-13) were the 30 s default: fixed by
    `6302f96c6`.
  - Claude paused-question route disposal:
    [0252](../native-agents-and-transcripts/0252-claude-paused-question-route-disposal.md)
    (resolved).
  - Workspace reruns of 2026-11-10 at Bun's 5 s default: credential helper
    (`apps/backend/tests/commands-container-exec.test.ts`), shared-skills
    relay and linked-skill imports, `diff-baseline`, `zsh bashcompinit`
    (`packages/cli/tests/command-surface.test.ts`) and `hook writers serialize
    counters…` ([1102](../native-agents-and-transcripts/1102-claude-hook-concurrent-counter-snapshot.md),
    resolved): fixed by `6302f96c6`.
  - Portable stamps no-output watchdog and booting cases
    (`apps/backend/tests/portable-inputs-stamps.test.ts`):
    [5561](../environments-and-containers/5561-portable-input-stamps-spawn-latency-deadline.md)
    (environmental).
  - `bounded test diagnostics > never passes a DOM-producing query result
    directly to toBeNull`: not a flake (a branch test defect, fixed).
- **Still uncovered:**
  - `bounded in-container boot wait > a pending shell probe is clipped to
    the remaining overall deadline` (`apps/backend/tests/container-readiness-boot-wait.test.ts`)
    exceeded its 1,500 ms elapsed assertion. Track the same symptom in
    [6600](6600-live-head-preparation-owners-vary-with-load.md).
  - `bounded in-container boot wait > renews an expired shell wait window
    and accepts readiness in the next exec` (`apps/backend/tests/container-readiness-boot-wait.test.ts`)
    failed inside the readiness wait, which has a 2,000 ms budget. Track
    that test separately in
    [6624](6624-transcript-list-preparation-related-false-match.md).
  - `LoopbackListenerOwnership on this host > attributes a real 127.0.0.1
    listener and refuses another environment` and the other real-listener
    test (`apps/backend/src/core/previews/listener-ownership.test.ts`) - last
    observed 2026-11-10 here (2026-11-17 in case 4843), `unchecked` from the
    checker's 2 s `lsof` deadline, failing alone at that load; no owning case
    outside this group (see case 4843).
- **Tried:** searched every group index for `listener-ownership` and each
  named browser owner. Reran
  `mise run test:files -- apps/backend/src/core/previews/listener-ownership.test.ts`
  alone on `922113751`: 25 pass, 0 fail (0.3 s).
- **Needed:** An owning case or verified repair for each of the recorded boot-wait symptoms.
  Also needed are an owning case for the listener checker's `lsof` deadline in
  previews-annotations-and-gateway (shared with case 4843), with an isolated
  rerun under load or a fix.

## Recurrence 2026-12-13 (feature build flow review validation)

`feature-build-flow-8280dadaafc7-r1`, review validation prepared
2026-12-13T22:29Z against `main` at `7f8f4f9498e791fa588fdec82c35255b4a8620af`.
The branch changes feature planning, story tickets and `FeaturesView`, not the
coordinator mail pill. `cd '.' && mise run test:browser` did not finish (exit
130); in it `e2e/CoordinatorActions.spec.ts:319` "with reduced motion the jump
glow shows without fading and is removed" failed once and passed on the
runner's retry. Review triage: not import-traceable to the branch, verdict
unrelated. `mise run flaky:recurrence -- 9924 --base 5b0c948ee --registry-ref origin/main`
reported `open`. No assertion, deadline, retry or skip changed.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. CoordinatorActions had no failures in the five-worker
batch and boot probes passed under contention. Need the navigation trace and glow
state at failure plus the missing per-owner results from the interrupted run. The
focused selection did not recreate a whole-suite deadline. The 17-spec Chromium
run used five workers and zero retries (223 passed, 32 skipped, one failure in
10326).

## Recurrence 2026-12-21 (dismiss inline questions review validation)

`dismiss-inline-questions-ff7d91a03b04-r1`, review validation of
`2cd4ea6dbc27ab7fdafa7ba47d50267d7945af8c` against `main` at merge base
`689ae27c2059fe5664834304fe7c064b526186fb`. The branch adds a Dismiss action to
Codex inline question cards and treats dismissed cards like sent ones for
coordinator action cards; it does not change the mail pill or its jump glow.
`cd '.' && mise run test:browser` did not finish (exit 130 after about 29
minutes); in it `e2e/CoordinatorActions.spec.ts` "with reduced motion the jump
glow shows without fading and is removed" expected one glow and found none
after 30 seconds. Review triage: undetermined. The complete unchanged owner
passed alone on the same branch (`bun scripts/loopback-network.ts --free-port
ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts
e2e/CoordinatorActions.spec.ts`, 60.0 s). `mise run flaky:recurrence -- 9924
--base 689ae27c2059fe5664834304fe7c064b526186fb` reported `open`. No
assertion, deadline, retry or skip changed.

### Recurrence (2026-12-21) during cross-node video review preparation

`cross-node-video-8fa100f697d9-r1` at `566fc882e`, merge base
`77d76352d90917e813dd5aed5aa68243131905df`. The branch streams workspace
videos across nodes and does not change the mail pill or its jump glow.
`cd '.' && mise run test:browser` stopped at its global deadline (exit 130).
Desktop `e2e/CoordinatorActions.spec.ts:319` "with reduced motion the jump
glow shows without fading and is removed" failed in `measureJumpGlow`
(`:217`, `getBoundingClientRect` of a missing glow element) and passed on
Playwright's retry. Review triage: unrelated (`passed-on-retry`).
`mise run flaky:recurrence -- 9924 --base 77d76352d90917e813dd5aed5aa68243131905df`
reported `open`. No assertion, deadline, retry or skip changed.

### Recurrence (2026-12-22) during failing-check actions review

`fix-pr-checks-da865d12b89c-r1` at `f7de37419`, merge base `27af89592`. The
branch changes the pull request viewer and does not change the mail pill or
its jump glow. `cd '.' && mise run test:browser` was interrupted before it
finished (exit 130). Desktop `e2e/CoordinatorActions.spec.ts:319` "with reduced
motion the jump glow shows without fading and is removed" failed in
`measureJumpGlow` (`:217`, `getBoundingClientRect` of a missing glow element)
and passed on Playwright's retry. Review triage: flaky. The complete owner
then passed in a one-worker run without retries. `mise run flaky:recurrence --
9924 --base 27af89592 --registry-ref origin/main` reported `open`. No
assertion, deadline, retry or skip changed.

### Recurrence (2026-12-23) during keep-awake review

`keep-awake-toggle-900a12e06478-r1`, merge base
`0fc289553933619d741a145f9b25f690f543647b`. The branch adds a title bar button
and its own CSS rules, and does not change the mail pill or its jump glow.
`e2e/CoordinatorActions.spec.ts:319` "with reduced motion the jump glow shows
without fading and is removed" expected one glow and found none for 30 seconds
in `measureJumpGlow` (`:216`): on mobile Chromium in `mise run test:browser` at
`5dcab3d53`, and on desktop Chromium at `104d44435` in a two-shard run (three
workers each) under host load 25 to 45. Both runs hit the 30-minute deadline.
The complete unchanged owner passed alone with one worker (229 s).
`mise run flaky:recurrence -- 9924 --base 0fc289553 --registry-ref origin/main`
reported `open`. No assertion, deadline, retry or skip changed.

### Recurrence (2026-12-23) during worker settings layout review

`responsive-machine-settings-d9089790791c-r1` at `23cef6fa1`, merge base
`0fc289553`. The branch changes the machine settings popup and does not change
the mail pill or its jump glow. `cd '.' && mise run test:browser` stopped at its
global deadline. Mobile `e2e/CoordinatorActions.spec.ts:319` "with reduced
motion the jump glow shows without fading and is removed" expected one glow and
found none after 30 seconds, on both attempts. Review triage: undetermined. The
complete unchanged owner then passed with `ProjectMachineSwitcher.spec.ts` in a
two-worker run without retries (44 passed, 4 skipped, 2.9 min, host load about
27). `mise run flaky:recurrence -- 9924 --base 0fc289553933619d741a145f9b25f690f543647b
--registry-ref origin/main` reported `open`. No assertion, deadline, retry or
skip changed.

### Recurrence (2026-12-30) during the whole-app flake fixes' Test step

`flaky-app-tests-10c342c8be06-r1` at `fcbbecedab`, merge base `fdc1f5c3e`. The
branch changes no transcript, coordinator or style file, and neither this spec,
its fixture nor its Playwright configuration. `cd '.' && mise run test:browser`
ran to its end (2,655 passed, 2 failed, 4 flaky, 41.6 min). Host load was 63 to
87 on 16 cores, averaged over the last 1 to 15 minutes, a minute after it ended.

| Browser project | Case | First attempt | Retry |
| --- | --- | --- | --- |
| mobile-chromium | `:246` jump glow (desktop) | glow already faded to alpha 0 (`:265`) | glow removed before it was measured (`:217`) |
| desktop-chromium | `:246` jump glow (desktop) | glow gone before it was sampled (`:276`) | passed |
| desktop-chromium | `:246` jump glow (narrow) | glow already faded to alpha 0 (`:265`) | passed |
| mobile-chromium | `:319` reduced motion | no glow at the second reading (`:330`) | passed |
| desktop-chromium | `:319` reduced motion | no glow at the second reading (`:330`) | the same |

All of them read the glow too late. It lasts 2.5 s of real time from the jump
(`CONVERSATION_TARGET_HIGHLIGHT_MS`), and the cases measure it in several steps
from outside the page; the reduced-motion case also sleeps 1.5 s of that time
before its second reading. A fix would hold the page's clock while the glow is
measured. Review triage: undetermined. The owner was not rerun alone this time.
`mise run flaky:recurrence -- 9924 --base fdc1f5c3e --registry-ref origin/main`
reported `open`. No assertion, deadline, retry or skip changed.
