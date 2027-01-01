# Environment tab semantics: component browser specs failing under host load

- **ID:** 6460
- **Status:** resolved
- **Date observed:** 2026-11-05
- **Change under test:** to-do 5200, which gives the environment tab strip tab
  semantics (`DraggableTab.tsx`, `DraggableTabBar.tsx`, `PaneLeafContainer.tsx`).
  A renderer change, so the fixture specs that mount the real strip were run by
  hand; only the failures below are recorded here.
- **Host:** shared Linux host with other worktrees validating; load averages of
  50 to 72 during every run below.

## Commands and results

All through `mise run test:logged -- --name <name> -- env -u NODE_ENV bunx
playwright test --config e2e/playwright.config.ts <specs> --reporter=line`, with
`ORKESTRATOR_E2E_PORT` set to a free port.

| Run | Renderer | Specs | Project | Workers | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | Branch | `PaneBreakpoint`, `CloseRetention`, `SetupRecovery`, `CoordinatorPaneTree`, `KeyInformationTab`, `PipelineFlow` | Both | Default | 123 passed, 31 skipped, at least 10 failed (the output kept was cut off above the total) |
| 2 | Branch | `PipelineFlow`, `CloseRetention` | Desktop | Default | 14 failed, 49 passed |
| 3 | Branch | `PipelineFlow`, `CloseRetention` | Desktop | 2 | 12 failed, 51 passed |
| 4 | Main (`41f9eb638`) | `PipelineFlow`, `CloseRetention` | Desktop | Default | 7 failed, 56 passed |
| 5 | Branch | `PipelineFlow` alone | Desktop | 1 | Passed |
| 6 | Branch | `CloseRetention` alone | Desktop | 1 | 1 failed, 19 passed; the failure passed when rerun alone |
| 7 | Branch | `PipelineFlow`, `CloseRetention` | Mobile | 1 | 3 failed, 39 passed, 21 skipped; all three passed when rerun alone |

Run 4 swapped main's `apps/web/src` into the working tree, so its specs and
fixtures were the branch's and its renderer was main's. No failing test in runs
1 to 7 failed the same way on every run, and the set of failures differed each
time.

## Failures

- `e2e/CloseRetention.spec.ts`: `getByRole('button', { name: 'New agent tab' })`
  not found within the test's wait, in `closing a … tab keeps the conversation`
  (`:328`), `a … tab that started its own session closes it when a resume
  replaces it` (`:290`), `closing a … tab during a turn stops it and keeps the
  conversation` (`:432`), `closing a Cursor tab while its agent is still starting
  does no late work, and the tab stays closed` (`:603`) and `stopping a Pi prompt
  before Pi accepts it stops the turn, across a switch away and a reload, and the
  next prompt runs` (`:848`). Compare
  [0471](../web-ui/0471-close-retention-fixture-startup.md).
- `e2e/CloseRetention.spec.ts:815`, `a Cursor transcript shed from persistence
  comes back truncated after a bridge restart, on the same conversation`: an
  answer's count was wrong in run 6, and the test passed alone (26.3 s logged).
  The same test is listed in
  [0963](../web-ui/0963-close-retention-cursor-cases-under-load.md).
- `e2e/PipelineFlow.spec.ts`: a node under `getByRole('tablist', { name: 'Build
  pipeline' })` not found or a `locator.click` timing out at 30 s, across
  `:172`, `:206`, `:251`, `:311`, `:338`, `:362`, `:372`, `:440`, `:551`,
  `:675`, `:700`, `:776`, `:809`, `:841`, `:861`, `:945`, `:986` and `:1108`.
  On main: `:632`, `:668`, `:700` and `:709`. Compare
  [1121](../coordinator-and-multi-review/1121-pipeline-flow-rehydrate-load-timeout.md).
- `e2e/PaneBreakpoint.spec.ts:103`, `split panes keep terminal output, scroll
  positions and the draft across the breakpoint`: `.xterm` count wrong, at one
  worker, on a different variant each time. Three runs of this one test on each
  renderer, one after the other, with load falling from about 41 to 28: main
  failed in two of three (two variants, then one), the branch in none. It had
  also failed once in each of three branch runs before that, at load above 50.
  Recurrence of the missing terminals in
  [0342](../web-ui/0342-pane-breakpoint-terminal-startup.md) and
  [0351](../web-ui/0351-pane-breakpoint-parallel-startup.md).

## Hypothesis

Host load, with evidence for it and no root cause. Main shows the same kinds of
failure, the tests pass with fewer workers or alone, and the failing set moves.
This does not show that the branch and main fail at the same rate: one main run
had 7 failures and two branch runs had 14 and 12, under load that was not
controlled.

## Not a flake

`e2e/PaneBreakpoint.spec.ts`, `switching panes on a phone keeps each pane's scroll
position and the terminal's size`, failed deterministically with a strict mode
violation because `getByRole('tab', { name: /Shell/ })` also matched the new
environment tab. The same change scoped that lookup to the `Split panes` tablist.

## Recurrence (2026-11-13)

Desktop `closing a OpenCode tab during a turn stops it and keeps the conversation` (`e2e/CloseRetention.spec.ts:432`) failed at line 462: within 5 s the fake OpenCode vendor had recorded only the first prompt, not the held one. `mise run test:logged -- --name browser-rerun2 -- mise run test:browser` on a 16-core x64 Linux machine at load about 12 to 30, base `17d28238c098b4443d1289df5c4ed75e7cc2802e` (`mise run flaky:recurrence` answered open), branch `remove-dead-bridge-be98778b92d1-r1` at `3d8c39043` (7571 (retired) removals), which changes none of the spec's components. The component suite reported 1,726 passed, 4 failed and 154 skipped (21.2 min). The four failures were this case and its sibling cases 1012, 0252 and 6460. The unchanged owners (`ToolGroupFold.spec.ts`, `ClaudeInteractions.spec.ts`, `CloseRetention.spec.ts`) then passed together with one worker: `mise run test:logged -- --name browser-owners-alone -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/ClaudeInteractions.spec.ts e2e/CloseRetention.spec.ts --workers=1` (251.8 s). Evidence: `orkestrator-test-run.qZ6kD5/browser-rerun2.log.gz` under the host temporary directory.

## Recurrence — 2026-11-13 (declarative apt packages, review round 1)

Observed 2026-11-13 on `declarative-apt-packages-7e73967deb64-r1` at `a5191e523`, base `17d28238c` (`mise run flaky:recurrence -- 6460 --base 17d28238c` answered "open. Record the failure as a recurrence"). The branch changes no close or OpenCode code. The first `mise run test:logged -- --name browser -- mise run test:browser`, at host load about 100 on 16 cores, hit the 1800 s group deadline after 725 of 1884 tests, with 114 failures, mostly `page.reload` and visibility timeouts of 30 s in MultiReviewFlow, PipelineFlow, SidebarDrag and others. A run of four of those owners (`e2e/PipelineFlow.spec.ts e2e/SidebarDrag.spec.ts e2e/MultiReviewFlow.spec.ts e2e/CreateEnvironmentDialog.spec.ts`) at load 72 to 85 still failed 31 and passed 262, a different set. `e2e/CreateEnvironmentDialog.spec.ts` then passed alone with two workers (56.4 s). The full suite run again at load about 47 completed: 4 failed, 1726 passed. One of the four was `closing a OpenCode tab during a turn stops it and keeps the conversation` (`e2e/CloseRetention.spec.ts:432`, desktop, a `toMatchObject` mismatch after a five-second predicate timeout); the others were flake 1012. `e2e/CloseRetention.spec.ts` passed with `e2e/ToolGroupFold.spec.ts`, one worker (exit 0, 244.7 s). Status stays open; no assertion, timeout or skip changed.

## Recurrence — 2026-11-13 (PipelineFlow nested rewinds)

- **Branch:** `reviewer-failure-c64fd66ac37e-r1` at `4ed678dcc`, base
  `17d28238c`. `mise run flaky:recurrence -- 6460 --base 17d28238c` returned
  "open. Record the failure as a recurrence". The branch's one change to
  `PipelineFlowGraph.tsx` is a "could not review" status for a failed node
  whose error carries the reviewer-blocked prefix; the nested-rewinds
  scenario has no such node.
- **Test:** `nested rewind history retains every transcript and validation across reload`
  (`e2e/PipelineFlow.spec.ts:781`, desktop), at load average about 80 to 105.
- **Runs:** failed in the two-worker run of `MultiReviewFlow.spec.ts` and
  `PipelineFlow.spec.ts` (see
  [1120](../coordinator-and-multi-review/1120-multireview-flow-parallel-reload-timeouts.md)),
  then in a one-worker rerun of the failed set, then in two of three
  `--repeat-each=3 --workers=1 --project=desktop-chromium` runs of this test
  alone (1 passed, 1.8 min). Every failure was a `locator.click` on a
  `getByRole('tablist', { name: 'Build pipeline' })` tab timing out at 30 s,
  and each stopped at a different step (`:788` after the reload, `:806` near
  the end), the same symptom this case lists at `:776` and `:809`.

## Recurrence (2026-11-18)

Desktop Chromium failed `a Grok tab that started its own session closes it when a resume replaces it` (`e2e/CloseRetention.spec.ts:289`). At line 320, the restored answer count stayed at zero instead of one for the 30-second assertion window. It passed on the runner retry.

The aggregate command was `ORKESTRATOR_REVIEW_VALIDATION=1 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=9 ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=7200000 mise run test:logged -- --name browser -- mise run test:browser`. The nine-worker component suite completed with 1,783 passed, 155 skipped, and two retry passes among 1,940 cases. All 20 public-site cases passed. The branch base was `259e88d90c9cb3e6e24de95d8333dbc5a12cbef2` and the tested fix was `eac72b3b7`.

The isolated owning spec command `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-fill-rule-close-retention-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx --no-install playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts --workers=1 --retries=0 --output output/address-findings-00005/close-retention-owner` passed in 258.8 s. `mise run flaky:recurrence` confirmed case 6460 is open on the observing base. The tested fix affects the design evidence page and the Claude tmux approval card. The failure occurred in the Grok session resume fixture. The cause remains open.

## Sweep note (2026-12-08)

The startup-button observations remain covered by case 0471. Two later failures in CloseRetention reached subsequent steps and remain open.

- **Covered:**
  - `closing a … tab keeps the conversation` (`:328`), `a … tab that started
    its own session closes it when a resume replaces it` (`:290`), `closing a
    … tab during a turn stops it and keeps the conversation` (`:432`),
    `closing a Cursor tab while its agent is still starting does no late
    work, and the tab stays closed` (`:603`), `stopping a Pi prompt before Pi
    accepts it …` (`:848`) (`e2e/CloseRetention.spec.ts`, `New agent tab`
    missing):
    [0471](../web-ui/0471-close-retention-fixture-startup.md) (open; the
    same startup symptom) and, for `:328`,
    [3600](../web-ui/3600-close-retention-pi-composer-missing-under-load.md)
    (open).
  - `a Cursor transcript shed from persistence comes back truncated after a
    bridge restart, on the same conversation` (`e2e/CloseRetention.spec.ts:815`):
    [0963](../web-ui/0963-close-retention-cursor-cases-under-load.md)
    (resolved).
  - PipelineFlow tablist node and 30 s click timeouts, including `nested
    rewind history retains every transcript and validation across reload`
    (`:781`, 2026-11-13) (`e2e/PipelineFlow.spec.ts`):
    [1121](../coordinator-and-multi-review/1121-pipeline-flow-rehydrate-load-timeout.md)
    (resolved; that spec's load-timeout case).
  - `split panes keep terminal output, scroll positions and the draft across
    the breakpoint` (`e2e/PaneBreakpoint.spec.ts:103`):
    [0342](../web-ui/0342-pane-breakpoint-terminal-startup.md) (resolved),
    [0351](../web-ui/0351-pane-breakpoint-parallel-startup.md) (open).
  - `switching panes on a phone keeps each pane's scroll position and the
    terminal's size` (`e2e/PaneBreakpoint.spec.ts`): not a flake (strict-mode
    violation from the branch, fixed in it).
  - The 2026-11-13 high-load run's `page.reload` and visibility timeouts in
    MultiReviewFlow, PipelineFlow, SidebarDrag and others:
    [1120](../coordinator-and-multi-review/1120-multireview-flow-parallel-reload-timeouts.md),
    [1121](../coordinator-and-multi-review/1121-pipeline-flow-rehydrate-load-timeout.md)
    (resolved) and
    [0382](../web-ui/0382-component-browser-parallel-load.md) (open).
  - The sibling failures named in the 2026-11-13 recurrences:
    [1012](../web-ui/1012-live-tool-fold-threshold-gap.md) (resolved) and
    [0252](../native-agents-and-transcripts/0252-claude-paused-question-route-disposal.md) (resolved).
- **Still uncovered:**
  - `closing a OpenCode tab during a turn stops it and keeps the conversation`
    (`e2e/CloseRetention.spec.ts`), twice on 2026-11-13. The fake vendor did
    not receive the second, held prompt.
  - `a Grok tab that started its own session closes it when a resume replaces
    it` (same spec), 2026-11-18. Session selection succeeded but the restored
    answer did not appear within the 30 s assertion window. Recurred
    2026-12-16 (see below).
- **Tried:** The OpenCode owners passed with one worker. The Grok retry and isolated owner both passed.
- **Needed:** An owning case or verified repair for each CloseRetention symptom.

## Recurrence (2026-12-16): loading-indicator review preparation

- **Base:** `40cc2609cdb139d82f22ff67e1886b02716354cd`;
  `mise run flaky:recurrence -- 6460 --base 40cc2609cdb139d82f22ff67e1886b02716354cd`
  reported the case open and asked for this entry.
- **Command:** review preparation's `mise run test:browser` at `5e01ec423`
  (review package `review-validation-1bb4b2b3-e018-4664-a84f-9fccd9832986`,
  `validation-06.stdout.txt`), eight workers. The run hit Playwright's global
  timeout after 1,737 s with 12 tests not run.
- **Failure:** `[desktop-chromium] a Grok tab that started its own session closes it when a resume replaces it`
  (`e2e/CloseRetention.spec.ts:289`) failed after 38.5 s at
  `CloseRetention.spec.ts:320`: `Answer to: Remember the harbour …` never
  appeared within 30 s after the resume. The other three platforms passed.
- **Reruns:** Playwright's retry passed (6.6 s). The reviewed branch touched
  this path (a tab that started its own session briefly showed the history
  skeleton); its review fix removed that. With the fix, the case for every
  platform and project, repeated three times with retries off, passed:
  `mise run test:logged -- --name close-retention-own-session -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts --grep "started its own session closes it" --repeat-each 3 --retries 0`
  (exit 0, 25.8 s).
- **Status:** stays `open`; no CloseRetention code or test changed.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. CloseRetention and PaneBreakpoint had no failures in
the five-worker Chromium selection. Need the second prompt receipt and resume
response on a failing close, plus the selected tab at a stalled rewind. No common
cause was visible in this sample. BackgroundTaskOutcome, StructuredReviewLayout
and PipelineFlow ran at three workers without retries (127 passed, one skipped).
The 17-spec Chromium run used five workers and zero retries (223 passed, 32
skipped, one failure in 10326).

## Recurrence (2026-12-19): merge dropdown wrapping review fixes

- **Base:** `e451e8e1ec27002aface14cf3c803503f65e5521`;
  `mise run flaky:recurrence -- 6460 --base e451e8e1ec27002aface14cf3c803503f65e5521`
  reported the case open and asked for this entry.
- **Command:** `ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=5400000 mise run test:logged -- --name rerun-browser-2 -- mise run test:browser`
  at `362ed057e` on macOS, three workers, no retries (not review
  validation), host load about 18. The run completed in 38.8 min: 2,234
  passed, 7 failed, 169 skipped. Six failures were the StartupShape font
  cases, which fail on this host because FiraCode Nerd Font is installed
  locally (`local()` wins, so the `.woff2` is never requested).
- **Failure:** `[desktop-chromium] closing a OpenCode tab keeps the conversation; resume restores it and the next prompt continues it`
  (`e2e/CloseRetention.spec.ts:327`) failed at `CloseRetention.spec.ts:377`:
  after `page.reload()`, `getByRole('button', { name: /^Close / })` still
  resolved to one element for 30 s (expected 0). The mobile run of the same
  case and the other three platforms passed.
- **Rerun:** the owner alone passed:
  `mise run test:logged -- --name close-retention-alone -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts CloseRetention`
  (exit 0, 75.7 s).
- **Status:** stays `open`; the branch changed only the pull request merge
  menu and its tests, no CloseRetention code or test.

## Recurrence (2026-12-19): PR target change review preparation

- **Base:** `e451e8e1ec27002aface14cf3c803503f65e5521`;
  `mise run flaky:recurrence -- 6460 --base e451e8e1ec27002aface14cf3c803503f65e5521`
  reported the case open and asked for this entry.
- **Command:** review preparation's `mise run test:browser` at `7d68a9b16`
  (review package `review-validation-b47140df-c118-41df-ba85-1051046fb6d8`,
  `validation-07`), macOS host network. Totals: 2,232 passed, 1 flaky,
  2 failed (an unrelated MultiReviewFlow layout case), 169 skipped (26.3 min).
- **Failure:** `[desktop-chromium] closing a OpenCode tab keeps the conversation; resume restores it and the next prompt continues it`
  (`e2e/CloseRetention.spec.ts:327`) failed after 40.0 s at
  `CloseRetention.spec.ts:377`: after the reload, one `Close …` button was
  still present when 0 were expected (30 s timeout).
- **Reruns:** Playwright's retry passed (17.0 s). The case alone, repeated
  three times with retries off, passed:
  `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name close-retention-opencode -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts --grep "closing a OpenCode tab keeps the conversation" --repeat-each 3 --retries 0`
  (exit 0, 17.9 s).
- **Status:** stays `open`; the branch changed only pull request viewer
  code, and no CloseRetention code or test changed.

## Recurrence (2026-12-20): flow node long-press review preparation

- **Base:** `2164996f4bc1b995cf8645118deab11deaa4d9cd`;
  `mise run flaky:recurrence -- 6460 --base 2164996f4bc1b995cf8645118deab11deaa4d9cd`
  reported the case open and asked for this entry.
- **Command:** review preparation's `mise run test:browser` at `2874bef86`
  (review package `review-validation-81ef9905-c532-4416-aa23-aae001d9abc4`,
  `validation-07`), Linux host. The run was interrupted after suite and
  teardown timeouts (exit 130 after 59 min), so it printed no totals line.
- **Failure:** `[desktop-chromium] closing a OpenCode tab keeps the conversation; resume restores it and the next prompt continues it`
  (`e2e/CloseRetention.spec.ts:327`) failed after 22.0 s at
  `CloseRetention.spec.ts:400`: after the reload,
  `getByText('Answer to: What did I ask before …')` hit a strict mode
  violation, resolving to two elements, a `p.sr-only` copy and the visible
  answer `<p>`. This is a different symptom from the earlier `:377` entries.
  The desktop Grok case in the same run failed the same way and was not
  retried to a pass.
- **Reruns:** Playwright's retry passed (22.1 s). No isolated rerun was made
  by this stage.
- **Status:** stays `open`; the branch changed only the flow graph node
  button's classes and the PipelineFlow spec, and no CloseRetention code or
  test changed.

## Recurrence (2026-12-21): inline-question dismissal address-findings rerun

- **Base:** `689ae27c2059fe5664834304fe7c064b526186fb`;
  `mise run flaky:recurrence -- 6460 --base 689ae27c2059fe5664834304fe7c064b526186fb`
  reported the case open.
- **Command:** `mise run test:logged -- --name browser -- mise run test:browser`
  on branch `dismiss-inline-questions-ff7d91a03b04-r1`, Linux host. The run hit
  `test:logged`'s 30-minute deadline (1,296 passed, 4 failed, 4 interrupted,
  1,000 not run).
- **Failure:** desktop `closing a Pi tab keeps the conversation; resume
  restores it and the next prompt continues it` (`e2e/CloseRetention.spec.ts:327`)
  at `:400`: `getByText('Answer to: What did I ask before …')` resolved to the
  `p.sr-only` copy an inert saved row carries
  (`VirtualizedMessageList.tsx`, from #2905) and the visible answer. The
  Cursor case of the same test failed the same way.
- **Reruns:** the owning spec alone (with TranscriptPaging and
  CreateEnvironmentDialog) failed the Cursor and OpenCode cases the same way
  and passed the others; a third run failed only the Pi case. With every
  `apps/web/src` file the branch changes restored to the base, the Cursor and
  Pi cases still failed. Not a pass alone, so the case's flake framing is
  doubtful: the duplicate text looks like a test locator that predates inert
  rows.
- **Status:** stays `open`; the branch changes no CloseRetention code, test or
  transcript list code.

## Recurrence (2026-12-21): touch composer gap review preparation

- **Base:** `689ae27c2059fe5664834304fe7c064b526186fb`;
  `mise run flaky:recurrence -- 6460 --base 689ae27c2059fe5664834304fe7c064b526186fb`
  reported the case open and asked for this entry.
- **Command:** review preparation's `mise run test:browser` at `871c64586`
  (review package `review-validation-4ea229d7-3d1d-48c5-91fe-b050f79257c6`,
  `validation-07`), Linux host: 5 failed (TranscriptPaging, fixed on the
  branch), 1 flaky, 177 skipped, 2257 passed in 21.0 min.
- **Failure:** `[desktop-chromium] a Cursor transcript shed from persistence comes back truncated after a bridge restart, on the same conversation`
  (`e2e/CloseRetention.spec.ts:834`) failed after 10.0 s at
  `CloseRetention.spec.ts:855`: `getByText('Answer to: Turn 3 of the harbour log …')`
  hit a strict mode violation, resolving to a `p.sr-only` copy and the
  visible answer `<p>`. Same symptom as the 2026-12-20 entry, now on the
  Cursor truncation case.
- **Reruns:** Playwright's retry passed (8.5 s). No isolated rerun was made
  by this stage.
- **Status:** stays `open`; the branch changed only a coarse-pointer CSS rule
  and the TranscriptPaging spec and fixture, and no CloseRetention code or
  test changed.

## 2026-12-21 — OpenCode close across reload

On macOS arm64, base `689ae27c2059fe5664834304fe7c064b526186fb`,
`mise run flaky:recurrence -- 6460 --base 689ae27c2 --registry-ref origin/main`
reported open. The three-worker `mise run test:logged -- --name browser --show-output -- mise run test:browser`
hit the 30-minute deadline after starting 1,584 of 2,440 cases, with nine
failures and three interrupted. In desktop Chromium,
`e2e/CloseRetention.spec.ts:327`, “closing a OpenCode tab keeps the conversation; resume restores it and the next prompt continues it”,
still found one button matching `/^Close /` after reload at line 377
(expected zero within 30 s). Whether the tab reappeared or the locator
matched another control was not established.

With a free `ORKESTRATOR_E2E_PORT`,
`mise run test:logged -- --name CloseRetention --show-output -- bunx playwright test --config e2e/playwright.config.ts CloseRetention.spec.ts --workers=1 --output=output/agent-testing/sidebar-bg-d6fafd/CloseRetention`
passed 20 desktop cases and skipped 20 mobile cases in 3.2 minutes.

## Recurrence (2026-12-21): worker GitHub trust review preparation

- **Base:** `ce24f806a0575ccbcde26b773fb7503fb40370da`;
  `mise run flaky:recurrence -- 6460 --base ce24f806a0575ccbcde26b773fb7503fb40370da`
  reported the case open and asked for this entry.
- **Command:** review preparation's `mise run test:browser` at `ccf9e424f`
  (review package `review-validation-a1bb50e7-3501-4803-8813-e7aa24439fa0`,
  `validation-06`), Linux host: 2,268 passed, 4 failed, 1 flaky, 177 skipped
  (28.6 min).
- **Failure:** `[desktop-chromium] closing a Grok tab keeps the conversation; resume restores it and the next prompt continues it`
  (`e2e/CloseRetention.spec.ts:327`) failed after 13.8 s at
  `CloseRetention.spec.ts:400` with the same strict mode violation as the
  2026-12-20 entry: `getByText('Answer to: What did I ask before …')`
  resolved to a `p.sr-only` copy and the visible answer `<p>`.
- **Reruns:** Playwright's retry passed (18.0 s). No isolated rerun was made
  by this stage.
- **Status:** stays `open`; the branch changed only the project copy dialog,
  the machine settings GitHub access form and the portable worker's Git
  failure advice, and no CloseRetention code or test changed.

## Recurrence (2026-12-21) during cross-node video validation

On `cross-node-video-8fa100f697d9-r1`, base `85c96015734ef0cfaa19b7f775ba2525c8e5a8bd`,
`mise run flaky:recurrence -- 6460 --base 85c96015734ef0cfaa19b7f775ba2525c8e5a8bd`
reported this case open.

- `mise run test:logged -- --name browser --show-output -- mise run test:browser`
  with five workers on Linux reached case 2,455 of 2,466 when the absolute
  deadline stopped the run at 1,800.7 s. Five desktop cases in
  `WorkflowAgents.spec.ts` and `WorkspaceBarHeight.spec.ts` lost their browser
  at shutdown. No final pass or skip totals were printed.
- Before shutdown, desktop `closing a OpenCode tab keeps the conversation; resume restores it and the next prompt continues it`
  (`e2e/CloseRetention.spec.ts:327`) failed at line 400. After reload,
  `getByText` resolved to both the `p.sr-only` answer and the visible paragraph,
  a strict mode violation. The log gives no per-case duration.
- `mise run test:logged -- --name retention --show-output -- env -u NODE_ENV bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts --workers=1 --output=output/agent-testing/video-8fa1/CloseRetention`
  passed the OpenCode case. Desktop `closing a Cursor tab keeps the conversation; resume restores it and the next prompt continues it`
  hit the same duplicate match at line 400. A repeat with name `retention2`
  and output folder `CloseRetention-repeat` gave the same result. Each run
  had 19 passed, 20 skipped and one failed (6.1 and 3.8 minutes).
  The provider changed between runs while the duplicate answer remained.
  The case stays open.

## Recurrence (2026-12-21) during cross-node video review preparation

On `cross-node-video-8fa100f697d9-r1` at `566fc882e`, merge base
`77d76352d90917e813dd5aed5aa68243131905df`,
`mise run flaky:recurrence -- 6460 --base 77d76352d90917e813dd5aed5aa68243131905df`
reported this case open.

- Review preparation's `cd '.' && mise run test:browser` on Linux stopped at
  its 1,738 s global deadline (exit 130): 2,169 passed, 177 skipped, 122 did
  not run, four flaky. Desktop `closing a Cursor tab …` and `closing a Grok tab
  keeps the conversation; resume restores it and the next prompt continues it`
  (`e2e/CloseRetention.spec.ts:327`) and `a Cursor transcript shed from
  persistence comes back truncated after a bridge restart, on the same
  conversation` (`:834`) each hit the same strict mode violation: `getByText`
  for the restored answer resolved to two elements. Each passed on
  Playwright's retry. Review triage: unrelated (`passed-on-retry`).
- The branch changes the video viewer, media gateway routes and the nodes
  contract; no CloseRetention code or test changed. No isolated rerun was made
  by this stage. No assertion, deadline, retry or skip changed.

## Recurrence (2026-12-22) during worker update helper review preparation

On `ork-worker-update-f3281afd8799-r1` at `f26d505c5`, merge base
`2dd4df2d827c2ebb1425ff4b8d5b98ae4432c5e6`,
`mise run flaky:recurrence -- 6460 --base 2dd4df2d827c2ebb1425ff4b8d5b98ae4432c5e6`
reported this case open.

- Review preparation's `cd '.' && mise run test:browser` on Linux ended with
  2,299 passed, 179 skipped, one flaky and nine failed (26.5 minutes). Desktop
  `closing a Pi tab keeps the conversation; resume restores it and the next
  prompt continues it` (`e2e/CloseRetention.spec.ts:327`) failed on both
  attempts (12.6 s and 14.4 s) with the same strict mode violation: after the
  reload, `getByText` matched the `p.sr-only` answer and the visible paragraph.
- The unchanged case then passed alone with one worker and no retries (13.9 s):
  `mise run test:logged -- --name retention-pi --show-output -- env -u NODE_ENV bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts -g "closing a Pi tab" --project=desktop-chromium --workers=1 --retries=0`.
- In the same run, mobile `keyboard-only journey keeps focus through
  acknowledgement, panels, culling and errors`
  (`e2e/DesignCanvasAccessibility.spec.ts:364`) waited 30 s at line 529 for the
  `Design revision conflict:` alert, and passed on Playwright's retry (57.2 s).
- The other eight failures of that run were not flaky. They are
  `e2e/PipelineFlow.spec.ts` cases that expect the model label `opus`, which
  the catalogue has named `Opus` since `2f3d38523`.
- The branch changes the portable worker and its update settings, no
  CloseRetention or design canvas code. No assertion, deadline, retry or skip
  changed.

## Recurrence (2026-12-22) during the December package batch

On `package-audit-dc2b48eac4c4-r1` at `cd15221b1`, base `eecab82e1`, on an
18-core arm64 Linux host at load 35 to 60. `mise run flaky:recurrence -- 6460
--base eecab82e1` was run first.

- `closing a OpenCode tab keeps the conversation; resume restores it and the
  next prompt continues it` (`e2e/CloseRetention.spec.ts:327`, desktop) failed
  in both full desktop runs. In the second, one `Close` button was still there
  30 s after the reload (line 377). The case then passed alone on the branch
  (28.6 s) and on the base (17.0 s).
- `remote row arming expires and child-frame focus revokes it`
  (`e2e/SidebarCrossMachineSelect.spec.ts:160`) and `root CSS zoom … keeps pins
  in layout pixels` (`e2e/SidebarMotion.spec.ts:225`) failed in the first full
  run and in a run of just those two files, on the branch and on the base
  alike. Both passed in the second full desktop run (1,186 passed, 57 skipped,
  5 failed in 9.2 minutes).
- The other four failures of that run were the `e2e/PipelineFlow.spec.ts` cases
  that expect the model label `opus`; they fail on the base too.
- The branch updates packages. No assertion, deadline, retry or skip in these
  specs changed.

## Recurrence (2026-12-22) during top-level status question review preparation

On `orchestrator-status-185135234269-r1` at `1164d5b49`, merge base
`342943630cdf80e24f81c208692818612b19fbcd`,
`mise run flaky:recurrence -- 6460 --base 342943630cdf80e24f81c208692818612b19fbcd --registry-ref origin/main`
reported this case open.

- Review preparation's `cd '.' && mise run test:browser` on Linux ended with
  2,339 passed, 179 skipped, one flaky and one failed (57.5 minutes). Desktop
  `closing a Pi tab keeps the conversation; resume restores it and the next
  prompt continues it` (`e2e/CloseRetention.spec.ts:327`) failed on both
  attempts (34.9 s and 37.5 s) at line 400 with the same strict mode violation:
  `getByText` for the restored answer matched two elements. Desktop `a Cursor
  transcript shed from persistence comes back truncated after a bridge restart,
  on the same conversation` (`:834`) failed at line 855 (26.3 s) and passed on
  Playwright's retry (22.3 s).
- Both unchanged cases then passed alone with one worker and no retries
  (23.2 s together), on that branch with its review fixes:
  `mise run test:logged -- --name retention-pi --show-output -- env -u NODE_ENV bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts -g "closing a Pi tab keeps|a Cursor transcript shed" --project=desktop-chromium --workers=1 --retries=0`.
- The branch changes the top-level Orkestrator's waiting list and status
  questions, no CloseRetention code. No assertion, deadline, retry or skip
  changed.
- **Cause of this symptom, and its fix.** Since #2905 (`d2afc5120`) a reload
  shows the saved rows while the session reconnects. Each is inert and carries
  a second, screen-reader copy of its text (`VirtualizedMessageList.tsx`), so
  a visibility check made in that window matches two elements and throws at
  once. `e2e/CloseRetention.spec.ts` now waits for the single live row and then
  checks it is visible (`expectReloadedAnswer`). Reproduced first: the two
  cases with `--workers=4 --repeat-each=5 --retries=0` failed 2 of 10 with the
  recorded error, both the Pi case; after the fix `--repeat-each=15` passed 30
  of 30. The Cursor case was not reproduced, but failed on the same check. The
  other symptoms in this file are untouched, so the case stays open.

## Recurrence (2026-12-23) during event automations address-findings

On `event-automations-f1464f267780-r1` at `ce2dd3c55`, merge base
`0fc289553`, on a Linux machine (12 cores, shared, load about 23), six workers and
no retries. `mise run flaky:recurrence -- 6460` reported this case open.

- `mise run test:browser` ended its component suite with 2,424 passed, 183
  skipped and one failed (36.6 minutes). Mobile `remote row arming expires and
  child-frame focus revokes it` (`e2e/SidebarCrossMachineSelect.spec.ts:160`)
  waited 30 s at line 182 for the `alertdialog` that Control+Backspace opens.
- The unchanged owning file passed alone with two workers and no retries
  (53.3 s), and the case passed in two other suite runs the same day.
- **Hypothesis, not proven:** the spec installs its fake clock only after this
  first confirmation. Until then the row stays armed for a real 1.5 s
  (`ROW_DELETE_ARM_MS` in `row-delete-shortcut.ts`), so a stall between the
  click and the key press lets it expire and no dialog opens. Waiting longer
  for the dialog cannot help. Installing the clock before the first click is
  the change to try.
- The branch changes event automations, no sidebar code. No assertion,
  deadline, retry or skip changed.

## Recurrence (2026-12-23) during auto-merge warning address-findings

On `auto-merge-warning-3d4607432589-r1`, uncommitted fixes on `14c6f1b8c`,
merge base `7bfd213d3`, on a shared 12-core Linux host.
`mise run flaky:recurrence -- 6460` reported this case open.

- Mobile `root CSS zoom 0.8 …` and `root CSS zoom 1.25 keeps pins in layout
  pixels` (`e2e/SidebarMotion.spec.ts:225`) both failed at line 239 with
  `NaN`: the pinned width was already gone when the test read it. The run was
  `mise run test:logged -- --name ame-e2e -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/AutoMergeError.spec.ts e2e/CompactRepositoryPopover.spec.ts e2e/SidebarMotion.spec.ts e2e/MergeButton.spec.ts`
  (default workers; 48 passed, 18 skipped, 2 failed), beside a typecheck, the
  guards and a unit run.
- The unchanged spec then passed alone on both projects (24.2 s).
- The branch moves this hook's reading of the root zoom into a shared helper
  that returns the same value. No assertion, deadline, retry or skip changed.

## Recurrence (2026-12-23) during phone Coordinator toolbar review

On `mobile-layout-5c7961c55232-r1`, merge base `bd810837c`, on a shared Linux
host. `mise run flaky:recurrence -- 6460` reported this case open.

- Desktop `closing a OpenCode tab keeps the conversation; resume restores it
  and the next prompt continues it` (`e2e/CloseRetention.spec.ts:338`) still
  found one `Close` button after the reload, for the full 30 s, at line 388.
  This was in `mise run test:browser` on `0e6591c4b` (2,476 passed, 194
  skipped, one unrelated failure); the runner's retry passed.
- **Host load does not explain it.** The same assertion failed again with one
  worker and no retries, with load averages of 1.6 to 6.2 read just after the
  run: `mise run test:logged -- --name close-ret -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts --project desktop-chromium --workers=1 --retries=0`
  (19 passed, one failed). The case alone, with
  `--grep "closing a OpenCode tab keeps" --repeat-each 3`, failed one of three,
  then passed three of three.
- The test reloads right after an OpenCode close: the other platforms first
  wait for their bridge's close request, OpenCode waits for nothing. Whether
  the reload overtakes saving the closed tab is **not proven**; start there.
- The branch changes only the Coordinator toolbar. No assertion, deadline,
  retry or skip changed.

## Recurrence (2026-12-31): the row's arming expires, fixed in 10830

- Mobile `remote row arming expires and child-frame focus revokes it`
  (`e2e/SidebarCrossMachineSelect.spec.ts:160`) failed twice, the retry included, at
  line 182 in `mise run test:browser` at `23a195d54`, merge base `e8955630f` (2,698
  passed, 199 skipped, one failed). `mise run flaky:recurrence -- 6460` reported this case
  open.
- The traces support the hypothesis of the earlier recurrence. The click on the row took
  3.0 and 3.4 s, and the chord came after it, while a click arms the row for 1.5 s.
- **Fix:** [10830](../web-ui/10830-sidebar-remote-row-disarmed-before-shortcut.md), made
  separately, covers this recurrence. The test stops the page's clock before the first
  click and moves it only to check that the arming expires. That case has the
  reproduction and the stress runs.
- The run above did not have that fix. The branch changes no sidebar code, and the other
  specs of this case are not affected.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| The close and resume cases: held OpenCode prompt, restored Grok answer | `e2e/CloseRetention.spec.ts` | Passed four repeats on desktop under load; the spec runs in no other project. |
| One `Close` button left after the reload | `e2e/CloseRetention.spec.ts` | Fixed by `a2c24ed51`: the close now waits until the layout without the tab is saved. Before that the reload could overtake the save. Passed four repeats on desktop under load; the spec runs in no other project. |
| The answer matched twice (`p.sr-only` and the visible one) | `e2e/CloseRetention.spec.ts` | Passed four repeats on desktop under load; the spec runs in no other project. |
| `root CSS zoom … keeps pins in layout pixels` | `e2e/SidebarMotion.spec.ts` | Fixed: [10908](../web-ui/10908-sidebar-zoom-pins-read-after-release.md) |
| `remote row arming expires and child-frame focus revokes it` | `e2e/SidebarCrossMachineSelect.spec.ts` | Fixed: [10830](../web-ui/10830-sidebar-remote-row-disarmed-before-shortcut.md) |
| `keyboard-only journey keeps focus…` | `e2e/DesignCanvasAccessibility.spec.ts` | Own case: [10478](../design-canvas-and-artifacts/10478-design-canvas-keyboard-journey-resize-handle-focus-loss.md) (open). |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

Cases linked above that are still open:
[0351](../web-ui/0351-pane-breakpoint-parallel-startup.md),
[3600](../web-ui/3600-close-retention-pi-composer-missing-under-load.md),
[0382](../web-ui/0382-component-browser-parallel-load.md).

Closed: nothing in this file is left without an owner.
