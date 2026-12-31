# Qualification-tooling review repair: default and browser runs under host load

- **ID:** 9959
- **Status:** resolved
- **Date observed:** 2026-11-13
- **Snapshot:** `ed9e17607` on `qualification-tooling-1ab05fd26c00-r1` (base
  `17d28238c098b4443d1289df5c4ed75e7cc2802e`), the review repair for to-do
  0031's qualification tooling. The branch changes the live coordinator
  suite's `graph-profiles` scenario, the loopback Anthropic model, two opt-in
  agent-testing specs, `NativeMessage.tsx` (system rows with compaction or
  retry parts) and docs. It changes nothing under `apps/backend`.
- **Host:** Linux x86_64, 16 cores, shared with other worktrees' headless
  Chromium suites. Load averages were 117 to 128 during the first default
  run, about 100 during the browser run and 46 to 77 during the second
  default run.

## Runs

### Default suite, first rerun

`mise run test:logged -- --name review-default-tests-rerun -- mise run test`:
exit 1, killed by `test:logged`'s 1,800,000 ms deadline (`timeoutReason:
absolute`) while the runner was rerunning failing files alone. The groups
took 1,754.8 s (the recorded run on the same commit range took 642.9 s in
total). Root, bridges and Codex protocol groups passed; the workspace group
failed:

| Test | Failure | Owner rerun alone |
| --- | --- | --- |
| `remote gateway > releases a proxy buffer reservation when the downstream disconnects while buffering`, `remote gateway > cancels the upstream request when the preview client disconnects` (`apps/backend/tests/gateway-proxy.test.ts`) | 5 s timeouts | Passed (the runner's own rerun, 23.7 s; and `bun --cwd=apps/backend test --preload ../../tests/setup-node.ts ./tests/gateway-proxy.test.ts` through `test:logged`, 22.7 s). |
| `agent mail store size benchmark > rejects malformed, empty, missing and nonpositive sizes` (`apps/backend/tests/agent-mail-store-size-bench.test.ts`) | 5 s timeout; the test spawns six `bun` children | **Failed alone too** (5,001.79 ms, empty stderr from the killed child) at load about 117, so it is not counted as a flake here. It passed in the second default run below. |
| `raw StorageDatabase writers outside StorageService > name the store they write` (`apps/backend/src/core/storage/writer-guards-raw.test.ts`) | 7,648 ms timeout | Passed alone (2.8 s). Recurrence of [1309](../backend-services-and-tooling/1309-storage-writer-guard-raw-scan-timeout.md). |
| `first sends in two tab groups > each keeps its own prompt until its own turn is observed` (`apps/web/src/components/projects/CoordinatorPanel.concurrency.test.tsx`) | `waitFor` timeout | Passed alone. |
| `a command window with a leaf selected only offers scheduling on the window machine` (`apps/web/src/components/settings/SettingsPage.machine-routing.test.tsx`) | 5 s timeout | Passed alone. |
| ``a `latest` view hidden inside an active host > returning to other content in the same list shows its newest message`` (`apps/web/src/hooks/useVirtuosoScrollState.return.test.ts`) | `followOutput(true)` was `false`, not `"auto"` | Passed alone. |

The three web owners were rerun together alone with
`NODE_ENV=test mise run test:logged -- --name web-reruns -- bun --cwd=apps/web test <the three files> --parallel=1`:
exit 0.

### Default suite, second rerun

`ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=3600000 mise run test:logged -- --name review-default-tests-rerun2 -- mise run test`:
exit 1 after the groups finished in 1,195.1 s. Root, bridges and Codex
protocol groups passed. One workspace failure:
`agent-tools peer gate > undecided peers get no parser or Expect replies while admission is pending`
(`apps/backend/src/core/agent-tools-peer-gate.test.ts`), a 5 s timeout
(5,026 ms). The runner's own rerun of the owning file alone passed
(500.7 s, of which about 500 s was queued behind another worktree's
exclusive resource).

### Component browser suite

`ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=5400000 mise run test:logged -- --name browser-rerun -- mise run test:browser`
(the recorded command was incomplete after 1,800 s with no output) reached
592 of 1,884 tests in about 30 minutes with 171 failure lines, nearly all
`page.goto`, `page.reload` or test timeouts at 30 s across about 30 specs.
It was stopped there, since it would not finish before its deadline.

The failing specs that render chat or transcript rows (the area this branch
changes) were then run together with
`NODE_ENV= mise run test:logged -- --name browser-chat-specs -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ChatColumnShift.spec.ts e2e/NativeComposeBar.spec.ts e2e/InspectorTranscriptHide.spec.ts e2e/BackgroundTaskOutcome.spec.ts e2e/NativeResumeSession.spec.ts e2e/NativeChatShellDockNotice.spec.ts e2e/ClaudeInteractions.spec.ts --workers=2`:
89 passed, 1 skipped, 2 failed (11.3 min). Each was rerun alone with
`--project=desktop-chromium --workers=1`:

- `a paused Claude question stays paused across a reload, then resumes and answers`
  (`e2e/ClaudeInteractions.spec.ts:100`), `Request context disposed`: passed
  alone. Recurrence of
  [0252](../native-agents-and-transcripts/0252-claude-paused-question-route-disposal.md).
- `Build Pipeline with a review report keeps a reader's place across another node`
  (`e2e/InspectorTranscriptHide.spec.ts:183`), settled offset 11,855 against
  the reader's 11,655 at line 223: **failed alone too**. Recorded against
  [9981](../web-ui/9981-inspector-reader-place-webkit-restore.md). The
  fixture's transcript is 40 assistant text rows, so the branch's
  `NativeMessage.tsx` change (system rows with compaction or retry parts)
  does not render in it.

## Hypothesis

Shared-host CPU saturation, consistent with every failure being a fixed
deadline or a frame-timing assertion and with every owner but two passing
alone. Not confirmed. No assertion, timeout, retry or skip was changed.

## Not established

`mise run test:browser` did not complete on this snapshot, and the
public-site config did not run. No default-suite run on this snapshot was
green from start to finish.

## Recurrence and repair: `useVirtuosoScrollState.return` (2026-11-13)

The same assertion failed again in Multi Review preparation's `test:full` for
branch `test-core-count-2ea1f7178998-r1` at `5da57d190` (base `263eea27d`),
then passed alone. It is a test race, not host load alone: the navigation to
the end writes `scrollTop = 4400` a frame before its operation settles, and
`followAllowed` requires no operation in flight. The test checked
`followOutput(true)` on the first `waitFor` poll that saw the position. That
branch's 10 ms `waitFor` interval (from 50 ms) made the in-between frame easier
to hit. Under eight-way parallel runs the unchanged test failed 1 of 48. The five tests
with this pattern now wait for the position and the rendered `followEnabled`
together (`waitForFollowingAtEnd`), then assert `followOutput(true)` once as
before; the whole file passed 80 of 80 under the same load. Other owners in
this case are unaffected.

## Recurrence during design-canvas merge validation (2026-11-17)

On macOS, branch `image-copy-download-aeea21f2f5ef-r1`, pre-merge head
`085ea46e84781507245c70dff750f6dea3ce1f43`, base
`00a44c9eb581a28cc7c5462eda5028e0f96c68bf`, merging
`e6ab012facd31f0d3acb86a95d5f03b619e25be1`:

- `mise run test:logged -- --name merge-default -- mise run test` failed.
  The web package ran with `--parallel=2`: 15,100 passed, 10 skipped, one
  failed. `returning a detached reader to their semantic place > a remount
  after a reflow restores the persisted row at its viewport offset`
  (`apps/web/src/hooks/useVirtuosoScrollState.return.test.ts:134`) saw
  `lastOutcome` null instead of `"converged"` after observing the expected
  scroll position (199.60 ms).
- `mise run test:logged -- --name merge-scroll-return-alone -- bun test --cwd apps/web ./src/hooks/useVirtuosoScrollState.return.test.ts --parallel=1 --only-failures`
  passed (0.8 s). The aggregate runner's own isolated rerun also passed:
  15 tests in 535 ms, after 94.3 s queued for the host-wide resource.
- The test and scroll hook are unchanged from the pre-merge head. This is
  consistent with a position becoming observable before navigation settles;
  the cause was not investigated in this merge resolution.
- The root group's seven apt-installer failures reproduced alone and are not
  counted as flakes. Other workspace packages, bridges and the Codex protocol
  group passed.
- Compressed evidence:
  `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.1vkeYg/`.
  `mise run flaky:recurrence -- 9959 --base 00a44c9eb581a28cc7c5462eda5028e0f96c68bf --registry-ref origin/main`
  reported the case open (registry `d3a85023ed`). No product code, assertion,
  timeout or skip was changed for this observation.

## Observation 2026-11-18 (badge typography review repair)

- **Branch and base:** `replace-badges-counts-76b9062d6cda-r1` at `863e9f1cc`,
  base `b2c91abb94de8144c119aeccf4a31cf26b655d3b`. The branch changes
  badge typography, plugin evidence and a Skills header layout.
- **Command:** `ORKESTRATOR_VALIDATION_GRANTED_WORKERS=3 mise run test:logged -- --name browser -- mise run test:browser`.
  The 30-minute watchdog stopped the three-worker run at case 1891 of 1932.
  Six failures printed before the watchdog interrupted three active cases.
  Playwright did not print final totals and the public-site suite did not start.
- **Detached reflow:** mobile `a detached reader holds their place through a reflow in either direction`
  at `e2e/StreamingTranscript.spec.ts:307` had a maximum offset error of
  113.75px versus a 3px limit at line 346.
  The unchanged owner passed all 26 cases in 105 seconds with
  `env -u NODE_ENV mise run test:logged -- --name badges-streaming-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts StreamingTranscript.spec.ts --workers=1 --output output/00010/streaming-owner-results`.
- **Restored fold:** desktop `short and restored open groups have no mount animation with no-preference motion`
  at `e2e/ToolGroupFold.spec.ts:271` could not find the restored open body
  within 30 seconds at line 290. It passed in the one-worker owner run
  `env -u NODE_ENV mise run test:logged -- --name badges-fold-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts ToolGroupFold.spec.ts --workers=1 --output output/00010/fold-owner-results`.
  That run finished in 158.9 seconds with 37 passed, one skipped and two
  failures in a different test, `a live group crossing the fold threshold folds into its line with no-preference motion`
  at line 127. Its fold-gap assertion failed in both the aggregate and the
  owner run.
- **Arrival animation:** desktop `a row arriving for a follower grows in while the transcript stays at its end`
  at `e2e/TranscriptArrival.spec.ts:122` recorded a first frame of 75.15625px
  against a 65.0625px limit at line 138. Its unchanged owner passed the
  isolated 24-case run in 135.4 seconds with
  `env -u NODE_ENV mise run test:logged -- --name badges-arrival-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts TranscriptArrival.spec.ts --workers=1 --output output/00010/arrival-owner-results`.
- **Evidence:** `/tmp/orkestrator-test-run.XQb8AI/browser.log.gz` and
  `/tmp/orkestrator-test-run.gRuIuw/badges-fold-owner.log.gz`.
  `mise run flaky:recurrence -- 9959 --base b2c91abb94de8144c119aeccf4a31cf26b655d3b --registry-ref origin/main`
  reported `open`. The watchdog and the isolated results establish the
  observed run behavior. The causes of the viewport and remount failures
  remain unconfirmed.

## Scroll return recurrence during capability review (2026-11-19)

On Linux, validated commit `c84d647e66f27bda0731ce61fcb8ca6018ff0d80`, base
`fe9d1f5d63541eb7fd3e295909dcbeec8de8a6e4`,
`mise run test:logged -- --name review-default-tests -- mise run test`
failed with six workspace worker slots. The remount-after-reflow test in
`apps/web/src/hooks/useVirtuosoScrollState.return.test.ts:134` saw
`lastOutcome` null instead of `"converged"` (84.54 ms). The aggregate runner
reran the owning file alone with one worker slot and it passed in 560 ms.
The capability repair leaves both the test and the scroll hook untouched.
The log is at `/tmp/orkestrator-test-run.bvmoTF/review-default-tests.log.gz`.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `remote gateway > releases a proxy buffer reservation when the downstream
    disconnects while buffering` and `remote gateway > cancels the upstream
    request when the preview client disconnects`
    (`apps/backend/tests/gateway-proxy.test.ts`), `agent mail store size
    benchmark > rejects malformed, empty, missing and nonpositive sizes`
    (5,001.79 ms), `a command window with a leaf selected only offers
    scheduling on the window machine`
    (`apps/web/src/components/settings/SettingsPage.machine-routing.test.tsx`)
    and `agent-tools peer gate > undecided peers get no parser or Expect
    replies while admission is pending` (5,026 ms): fixed by `6302f96c6`
    (Bun's 5 s default, 2026-11-13).
  - `raw StorageDatabase writers outside StorageService > name the store they
    write` (`apps/backend/src/core/storage/writer-guards-raw.test.ts`):
    [1309](../backend-services-and-tooling/1309-storage-writer-guard-raw-scan-timeout.md)
    (resolved).
  - ``a `latest` view hidden inside an active host > returning to other
    content in the same list shows its newest message``
    (`apps/web/src/hooks/useVirtuosoScrollState.return.test.ts`): fixed by
    `dc90609bf` (#2232), the `waitForFollowingAtEnd` repair this case
    records.
  - The component browser run of 2026-11-13 (171 `page.goto`, `page.reload`
    and test timeouts at the then 30 s default): fixed by `6302f96c6`.
  - `a paused Claude question stays paused across a reload, then resumes and
    answers` (`e2e/ClaudeInteractions.spec.ts`):
    [0252](../native-agents-and-transcripts/0252-claude-paused-question-route-disposal.md)
    (resolved).
  - `Build Pipeline with a review report keeps a reader's place across
    another node` (`e2e/InspectorTranscriptHide.spec.ts`):
    [9981](../web-ui/9981-inspector-reader-place-webkit-restore.md) (open).
  - `a detached reader holds their place through a reflow in either
    direction` (`e2e/StreamingTranscript.spec.ts:307`):
    [10027](../native-agents-and-transcripts/10027-detached-reader-reflow-anchor-under-load.md)
    (resolved).
  - `a live group crossing the fold threshold folds into its line with
    no-preference motion` (`e2e/ToolGroupFold.spec.ts`):
    [1012](../web-ui/1012-live-tool-fold-threshold-gap.md) (resolved).
  - `a row arriving for a follower grows in while the transcript stays at its
    end` (`e2e/TranscriptArrival.spec.ts:122`): owner listed in
    [0382](../web-ui/0382-component-browser-parallel-load.md) (open).
  - The seven apt-installer failures: not a flake (reproduced alone).
- **Still uncovered:**
  - `returning a detached reader to their semantic place > a remount after a
    reflow restores the persisted row at its viewport offset`
    (`apps/web/src/hooks/useVirtuosoScrollState.return.test.ts:134`) - last
    observed 2026-11-19, `lastOutcome` null instead of `"converged"`; no
    owning case.
  - `short and restored open groups have no mount animation with
    no-preference motion` (`e2e/ToolGroupFold.spec.ts:271`) - last observed
    2026-11-18, restored open body not found within 30 s (after the 30 s
    assertion watchdog landed); no owning case.
  - `first sends in two tab groups > each keeps its own prompt until its own
    turn is observed`
    (`apps/web/src/components/projects/CoordinatorPanel.concurrency.test.tsx`)
    - last observed 2026-11-13, `waitFor` timeout (not Bun's test deadline);
    no owning case.
- **Tried:** searched every group index for the three test names,
  `useVirtuosoScrollState.return`, `CoordinatorPanel.concurrency` and
  `ToolGroupFold.spec.ts:271`; no owning cases. No rerun (the sweep's five
  reruns went to other cases).
- **Needed:** owning cases in native-agents-and-transcripts (scroll return
  remount, after 2026-11-16), web-ui (ToolGroupFold restored open group) and
  coordinator-and-multi-review (CoordinatorPanel concurrency), each with an
  isolated rerun.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. The reflow owner passed in the three-worker web
selection. Need the remount and convergence callback order when the outcome stays
null and navigation timings from the stalled browser run. The shorter component
batch reached completion.

## Scroll return recurrence during agent access review (2026-12-23)

On Linux, validated commit `b6e2bb7de8025599ea713466c9310691b23aed30`, base
`2c8a70e4396ce66cf3d8a0413e322c467384fbc2`,
`mise run test:logged -- --name review-default-tests -- mise run test` failed.
The remount-after-reflow test in
`apps/web/src/hooks/useVirtuosoScrollState.return.test.ts:134` saw
`lastOutcome` null instead of `"converged"` (121.85 ms). The aggregate runner
reran the owning file alone with one worker slot and it passed (1.0 s). It also
passed on a checkout of the merge base. The branch changes nothing under
`apps/web`. The cause was not investigated.

## Owning case for `useVirtuosoScrollState.return` (2026-12-30)

The restored-row failure recorded above (`lastOutcome` null instead of
`"converged"`) now has its own case with its cause and fix:
[10686](../native-agents-and-transcripts/10686-scroll-return-outcome-read-before-settled.md).
The other owners in this case are unaffected.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `a remount after a…` | `apps/web/src/hooks/useVirtuosoScrollState.return.test.ts` | Own case: [10686](../native-agents-and-transcripts/10686-scroll-return-outcome-read-before-settled.md) (resolved). |
| `short and restored open groups have no mount animation` | `e2e/ToolGroupFold.spec.ts` | Passed four repeats per project under load. |
| `each keeps its own prompt until its own…` | `apps/web/src/components/projects/CoordinatorPanel.concurrency.test.tsx` | Passed 5 of 5 under load. |
| `a command window with a leaf selected only offers scheduling on the window machine` and its neighbours | `apps/web/src/components/settings/SettingsPage.machine-routing.test.tsx` | Fixed: [10916](../web-ui/10916-component-tests-one-second-waits.md) |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

Cases linked above that are still open:
[0382](../web-ui/0382-component-browser-parallel-load.md).

The other 4 unit test files named here that still exist also ran under load; 2
passed every run.

- `agent-mail-store-size-bench.test.ts`: fixed,
  [10882](../backend-services-and-tooling/10882-fixed-limits-shorter-than-the-work.md).
- `gateway-proxy.test.ts`: own case, recurred and fixed again,
  [10235](../previews-annotations-and-gateway/10235-pooled-disconnect-streaming-preconditions-never-held.md).

Closed: nothing in this file is left without an owner.
