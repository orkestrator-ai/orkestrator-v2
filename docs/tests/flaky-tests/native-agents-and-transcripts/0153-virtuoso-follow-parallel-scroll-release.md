# Live transcript follow releases on scroll-up (e2e/VirtuosoFollow.spec.ts)

- **ID:** 0153
- **Status:** resolved
- **Date observed:** 2026-09-21
- **Original command:** `mise run test:logged -- --name browser -- mise run test:browser`
- **Worker configuration:** Playwright full browser suite with 9 workers across the mobile and desktop Chromium projects
- **Failure:** `distanceFromBottom(scroller)` was expected to become greater than 50 after scroll release but remained 0 until the 5-second poll expired (suite duration: 21.2s)
- **Suite counts:** 114 total, 71 passed, 42 skipped, 1 failed
- **Isolated rerun:** `mise run test:logged -- --name virtuoso-browser-isolated -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts` → passed both projects in 2.5s
- **Hypothesis:** The failure is sensitive to the full suite's parallel browser load: the owning file passed unchanged and promptly in isolation, while the aggregate desktop project observed the virtual scroller remain pinned to the bottom after the release action. The current evidence does not distinguish a delayed input/measurement update from an application follow-state race.


## Latest-main refresh of per-machine accounts — 2026-10-24

- **Parents:** merge `e25b6123` and main `553da7f54`.
- **Original command:** `mise run test:logged -- --name update-main-browser -- mise run test:browser`, nine component workers alongside repository and isolated-browser validation.
- **Failures:** both desktop cases retained `false` instead of `auto` after returning to the bottom and appending a message (`VirtuosoFollow.spec.ts:43` and `:86`), exceeding the five-second assertion deadline. The suite reported 576 passed, 102 skipped and four failed across 682 cases (325.0 s logged); the other failures were the already-recorded native branch suggestions.
- **Complete unchanged owner:** `mise run test:logged -- --name update-follow-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1` passed both desktop cases with two mobile skips (3.7 s logged), run sequentially after the branch owner.
- **Evidence:** `orkestrator-test-run.NzXlM1/update-main-browser.log.gz` under the host temporary directory; original browser artifacts under `output/playwright/test-results/`.
- **Assessment:** confirms an intermittent recurrence in follow re-engagement, rather than the original scroll-release symptom. The cause is not established. No owning implementation, assertion, timeout or skip changed during resolution.


## Mixed-version compatibility main merge — 2026-10-24

Both desktop follow cases retained false instead of auto in the aggregate and the first one-worker owner. The exact main-parent baseline passed both follow cases, and the final unchanged merged owner passed in 4.0 s on port 61245. This confirms intermittent behavior; the first isolated failure is retained in the evidence. Full commands, worker configuration, original failures and artifacts are recorded in [0493](../aggregate-validation-runs/0493-component-browser-aggregate-timeout-cluster.md#mixed-version-compatibility-main-merge--2026-10-24). No assertion, timeout or skip changed.

## Runtime-state ownership main merge — 2026-10-24

`ORKESTRATOR_E2E_PORT=61933 mise run test:logged -- --name merge-components-bounded -- bunx playwright test --config e2e/playwright.config.ts --workers=2` reported 575 passed, 102 skipped and five failed across 682 cases (1188.3 s logged). The desktop small-wheel case retained `false` rather than `auto` after returning to bottom and appending (`:86`, five seconds). Evidence: host temporary artifact `orkestrator-test-run.Qvr7ev/merge-components-bounded.log.gz`.

The complete unchanged owner, on its own newly allocated fixture port, also failed: `ORKESTRATOR_E2E_PORT=56474 mise run test:logged -- --name merge-follow-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1 --output output/playwright/merge-follow-owner` reported two failed desktop cases and two mobile skips (23.2 s logged). Both `:43` and `:86` retained `false` at five seconds. Evidence: host temporary artifact `orkestrator-test-run.pqBwTh/merge-follow-owner.log.gz` and `output/playwright/merge-follow-owner/`. The renderer and spec match main `0014505ca`; no assertion, timeout or skip changed. This recurrence remains non-green in isolation and is not newly classified as intermittent.


## Agent accounts main merge — 2026-10-24

`mise run test:logged -- --name merge-browser-fixed -- mise run test:browser`
(nine workers) reported 577 passed, 102 skipped and seven failed in 694.4 s.
The complete unchanged owner passed in the sequential one-worker command
`mise run test:logged -- --name merge-browser-owners -- bunx playwright test --config e2e/playwright.config.ts AgentUsage.spec.ts DesignCanvas.spec.ts PaneBreakpoint.spec.ts AgentLaunchDialog.spec.ts MonacoRuntime.spec.ts VirtuosoFollow.spec.ts --workers=1`.
That combined command reported twenty passed, four skipped and two failures
(127.0 s), both in AgentLaunchDialog; this owner had no failures. Evidence:
`orkestrator-test-run.BIyzun/merge-browser-fixed.log.gz` and
`orkestrator-test-run.ngoXeT/merge-browser-owners.log.gz` below the host temporary
directory. No assertion, timeout, skip or implementation changed in this owner.

The desktop follow-release case failed in the aggregate.

## GitHub HTML main merge — 2026-10-24

- **Parents:** feature `66dd560f9b4414ed57e3450237c2a2735ca4cdc1` and main `d723429d58c52d8290c951fa113625431ad3c3fb`.
- **Original command:** `ORKESTRATOR_E2E_PORT=55498 mise run test:logged -- --name merge-browser -- mise run test:browser`, nine component workers alongside repository, Electron and isolated-browser validation.
- **Failure:** the desktop follow-release case at `VirtuosoFollow.spec.ts:43` retained `false` instead of `auto` after five seconds. The complete component suite reported 581 passed, 102 skipped and three failed across 686 cases (366.8 s logged); the other two failures were the recorded native branch suggestions.
- **Complete unchanged owner:** `ORKESTRATOR_E2E_PORT=52522 mise run test:logged -- --name merge-follow-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1 --output output/playwright/merge-follow-owner` passed both desktop cases with two mobile skips (5.2 s logged).
- **Evidence:** `orkestrator-test-run.l09gNo/merge-browser.log.gz` under the host temporary directory; passing owner summary in `orkestrator-test-run.4PLw6Z/summary.json`.
- **Assessment:** confirms an intermittent recurrence of follow re-engagement on the merged tree. Host contention remains a hypothesis. No implementation, assertion, timeout or skip changed.

## Selected-machine settings validation — 2026-10-24

The nine-worker command
`ORKESTRATOR_E2E_PORT=15374 ORKESTRATOR_PUBLIC_E2E_PORT=15375 mise run test:logged -- --name settings-browser-components -- mise run test:browser`
repeated the desktop follow-release failure at line 43: the decision remained
`false` rather than `auto` after five seconds. The aggregate reported 584 passed,
102 skipped and six failed in 546.9 s logged; other repository/browser checks
were active on the host.

The complete unchanged owner passed both desktop cases, with both mobile cases
skipped as already configured, in 4.2 s:
`ORKESTRATOR_E2E_PORT=15377 mise run test:logged -- --name settings-follow-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1 --output output/playwright/settings-follow-owner`.
Original evidence: host temporary directory
`orkestrator-test-run.xfA2Oh/settings-browser-components.log.gz` and
`output/playwright/test-results/VirtuosoFollow-live-transc-300c0-up-and-re-engages-at-bottom-desktop-chromium/`.
No follow implementation, assertion, timeout or skip changed.

## Transcript arrival validation — 2026-10-25

- Original command: `mise run test:logged -- --name browser-suite -- mise run test:browser`.
  Nine component workers ran 760 cases: 655 passed, 102 skipped and three
  failed in 424.9 s. Desktop follow re-engagement at `VirtuosoFollow.spec.ts:43`
  retained `false` instead of `auto` after five seconds; the other two failures
  were the already recorded native branch suggestions.
- The complete unchanged owner passed both desktop cases, with two existing
  mobile skips, in 4.0 s:
  `ORKESTRATOR_E2E_PORT=1462 mise run test:logged -- --name follow-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1 --output output/playwright/follow-owner`.
- Evidence: `orkestrator-test-run.A0y1lR/browser-suite.log.gz` in the host
  temporary directory and `output/playwright/follow-owner/.last-run.json`.
  Repository and isolated application validation were active during the
  aggregate. Host contention remains a hypothesis; no owning spec, assertion,
  timeout or skip changed.

## Recurrence on 2026-10-26 (todo 0035 validation)

`mise run test:logged -- --name browser -- mise run test:browser` on branch
`todo-0035-mobile-layout-gaps-49509c5f9933` (head `87a6751fd`; it does not
touch transcripts), at a host load average of about 40, failed in
`desktop-chromium`: `expect(locator).toHaveText("auto")` received `"false"`.
The unchanged owner passed both projects in
`mise run test:logged -- --name browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/CloseRetention.spec.ts e2e/VirtuosoFollow.spec.ts --workers=1 --output output/playwright/owners-0035`.
See [0963](../web-ui/0963-close-retention-cursor-cases-under-load.md) for
that run's other result. Evidence: `orkestrator-test-run.sKTHlZ/`. No
assertion, timeout or skip changed.

## Hidden-resume review recurrence — 2026-10-26

- **Failure:** Desktop `a small wheel release stays unfollowed through growth inside the bottom band` retained `false` instead of `auto` at five seconds.
- **Complete unchanged owner:** `mise run test:logged -- --name follow-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1 --output output/playwright/resume-follow-owner` passed (4.2 s logged).
- **Aggregate command, workers, counts and evidence:** [hidden-resume review validation](../aggregate-validation-runs/0493-component-browser-aggregate-timeout-cluster.md#hidden-resume-review-validation--2026-10-26). The backend used two Bun workers; the component suite used nine Playwright workers. Concurrent worktree validation was active.
- **Assessment:** confirmed intermittent recurrence; no owning source, assertion, deadline or skip changed. The original aggregate remains failed; no root cause was established.


## Mobile-title coverage review — 2026-10-27

The nine-worker component suite repeated the desktop small-wheel `false` instead of `auto` assertion. The complete unchanged owner passed with one worker in 9.5 seconds. Exact command, aggregate counts and related failure evidence are in [1155](../aggregate-validation-runs/1155-webkit-title-tooltip-0202-validation.md#coverage-review-validation--2026-10-27). No follow implementation, assertion, timeout or skip changed.


## Second-backend review fixes — 2026-10-30

The exact `mise run test:logged -- --name browser -- mise run test:browser`
rerun retained desktop `false` instead of `auto` at line 43 with nine workers
(972 passed, 106 skipped, 4 failed; 797.1 s). Evidence:
`orkestrator-test-run.Frb08t/browser.log.gz` under the host temporary directory.
The complete unchanged owner passed both desktop cases, with two existing
mobile skips (exit 0, 4.1 s), sequentially after the other browser owners:

```sh
mise run test:logged -- --name transcript-follow-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1
```

This repeats the existing intermittent re-engagement symptom. The cause is
unconfirmed; no implementation, assertion, timeout or skip changed.

## Pipeline validation-history review, 2026-10-30

`mise run test:logged -- --name repaired-browser-suite -- mise run test:browser`
repeated the desktop follow-decision failure at line 43 (`false` instead of
`auto`, five-second deadline). Full component totals were 974 passed, 106
skipped and four failed (764.2 s). The complete unchanged owner passed with
exit 0 in 5.4 s (two desktop cases, two mobile skips):

```sh
mise run test:logged -- --name recorded-virtuoso-follow -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1
```

Aggregate evidence is `orkestrator-test-run.CtuZX3/repaired-browser-suite.log.gz`
below the host temporary directory. Passing owner output was removed. No
owner implementation, assertion, timeout or skip changed; no cause was established.


## Hidden flow graph review — 2026-10-31

Both desktop cases received `false` instead of `auto` at the re-engagement
assertions (lines 43 and 86) in the required full browser rerun. Both also
failed in the sequential nine-owner run (57 passed, nine skipped, four failed;
414.8 s). The complete unchanged VirtuosoFollow owner then failed by itself
(exit 1, two failed, two mobile skips; 32.6 s):

```sh
mise run test:logged -- --name recorded-virtuoso-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --workers=1
```

Evidence: `orkestrator-test-run.oWOYrZ/recorded-virtuoso-owner.log.gz` below
the host temporary directory. No follow implementation, assertion, timeout
or skip changed. This run does not establish intermittence or a cause.
Full outcomes and the seven browser owners that passed sequentially are in
[0382](../web-ui/0382-component-browser-parallel-load.md).


## History-loading main merge — 2026-10-31

History-loading main merge on 2026-10-31 repeated desktop small-wheel false/auto; the complete unchanged follow owner passed in the one-worker five-owner rerun (1600).

Exact commands, eight-worker aggregate counts, sequential one-worker results,
failure details and retained evidence are in
[1600](../aggregate-validation-runs/1600-history-loading-main-merge-validation.md).
No owning implementation, assertion, timeout or skip changed between runs.


## PR pane review — 2026-11-02

Preparation browser validation reported desktop `false` instead of `auto`. The complete unchanged StreamingTranscript and VirtuosoFollow owners passed with one worker on detached `origin/main` d7cdfaa8b (`baseline-scroll-owners`, 51.5 s). The exact two desktop cases also passed three repeats each with two workers (`baseline-scroll`, 7.6 s). No cause established. Preparation evidence remains in `.orkestrator/review-artifacts/review-validation-d66c3b2c-a4b1-42da-b180-8fa7b6582c7b/` (validation-04.stdout.txt and validation-05.stderr.txt). Browser preparation reported 1146 passed, 10 failed, 117 skipped, 3 flaky. Default-suite preparation reported two failed owners; aggregate worker grants were not retained in the package. No assertion, timeout, skip or implementation was changed in these owners.

## PR pane fix round 2 — 2026-11-02

Reproduced on detached `origin/main` `d7cdfaa8b` (fresh worktree, own
`bun install --frozen-lockfile`), host load average 17–25:
`ORKESTRATOR_E2E_PORT=14874 bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --project=desktop-chromium --workers=12 --repeat-each=40`
failed this case twice with `false` instead of `auto` at
`VirtuosoFollow.spec.ts:43`, the same line as the PR pane branch's browser
run; 78 passed (35.3 s). Lighter runs on main (8 and 10 workers, 26 repeats
in total) and a full `test:browser` component run on main (1148 passed,
11 failed in other owners) did not hit it. On the branch (`eb1ec4499`) the
complete unchanged owner passed with one worker (`branch-scroll-owners`,
52.3 s). The fixture renders only `useVirtuosoScrollState` and Virtuoso,
which that branch does not change. No assertion, timeout, skip or
implementation changed.


## Workflow vocabulary review — 2026-11-04

- **Reviewed head:** `f735aabd0b4cbd3b3c38da602c3aa8b79b8357d0`.
- **Original command:** `ORKESTRATOR_E2E_PORT=55208 mise run test:logged -- --name review-browser-isolated-port -- mise run test:browser`.
- **Worker configuration and result:** nine component Playwright workers; 1,274 passed, 122 skipped and four failed in 24.4 minutes. The public-site stage did not run because the component stage failed.
- **Failure evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.fFxacM/review-browser-isolated-port.log.gz` and the validation summary `output/agent-testing/review-validation-f735aabd0.md`.
- **Failures:** desktop `live transcript follow releases on scroll-up and re-engages at bottom` (`e2e/VirtuosoFollow.spec.ts:43`) and `a small wheel release stays unfollowed through growth inside the bottom band` (`:86`) retained `false` instead of `auto` until the five-second assertion deadline.
- **Complete unchanged owner:** `ORKESTRATOR_E2E_PORT=54833 mise run test:logged -- --name review-follow-diagnostic -- bunx playwright test --config e2e/playwright.config.ts e2e/VirtuosoFollow.spec.ts --project desktop-chromium --workers=1 --output output/playwright/review-follow-diagnostic` passed. Passing counts and duration were not retained by the logged wrapper.
- **Assessment:** unchanged isolated passes confirm intermittent recurrence. The cause of this run is unconfirmed; no implementation, assertion, timeout or skip changed in these owners. The original aggregate remains failed.

## Transcript restoration repair — 2026-11-06

The combined paging/follow run (37 passed, three failed, two skipped, 80.8 s)
and the complete one-worker follow owner (one passed, one failed, two skipped,
18.4 s) retained `false` after the DOM-only return to the end, at line 43.
Evidence: `orkestrator-test-run.7sBWhR/repair-transcript-browser.log.gz` and
`orkestrator-test-run.tMgYZn/repair-follow-alone.log.gz` under the host temporary directory.

Commit `f04262139` changes both return-to-tail steps to a real wheel gesture.
`TranscriptScrollController.handleScroll` deliberately permits re-arming follow
only during reader input; a programmatic scroll arriving after the earlier
wheel's input window expires cannot do so. The assertions and deadlines are
unchanged. This corrects the return driver's dependence on timing rather than
loosening the follow contract.

`ORKESTRATOR_E2E_PORT=14862 mise run test:logged -- --name repair-follow-alone -- bunx playwright test --config e2e/playwright.config.ts --output output/playwright/repair-follow-fixed e2e/VirtuosoFollow.spec.ts --workers=1`
passed the complete owner, exit 0, in 11.5 s. The subsequent exact combined
command passed both follow cases (39 passed, one automatic-paging failure,
two skips in 75.4 s; `orkestrator-test-run.IBipuK`). The case remains **open**
for the distinct original scroll-release symptom; this result does not establish
its cause or claim that every historical failure is resolved.

## Triage note (2026-11-15)

Left `open` by the Playwright default-deadline triage. The recorded failures are a wrong follow state (`false` instead of `auto`, scroll distance stuck at 0), and the owner also fails alone and under `--repeat-each`; a longer assertion budget does not address a decision that never changes. The 2026-11-15 config change (`expect: { timeout: 30_000 }` in `e2e/playwright.config.ts`) is not a fix for this case.

## Sweep note (2026-12-08): not reproduced, stays open

On `922113751` (macOS arm64, 18 cores, host load average 15–44 from other sessions), the unchanged `StreamingTranscript.spec.ts` and `VirtuosoFollow.spec.ts` passed 560 of 560 with `--workers=18 --repeat-each=20` (`mise run test:logged -- --name streaming-stress2 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts e2e/VirtuosoFollow.spec.ts --workers=18 --repeat-each=20`), and an earlier `--workers=12 --repeat-each=8` run of `StreamingTranscript.spec.ts` alone also passed. Temporary copies of both specs with Chromium CPU throttling (`Emulation.setCPUThrottlingRate`, removed afterwards) reproduced only the history-jump `expired` failure, fixed under [10128](10128-streaming-detached-reader-painted-frames-under-load.md#resolution-2026-12-08); with that fix they passed 280 of 280 at 6x (`--workers=12 --repeat-each=10`) and 168 of 168 at 12x (`--workers=12 --repeat-each=6`). Neither recorded symptom (distance stuck at 0 after the release, or follow `false` instead of `auto` after returning) appeared. Since the last observation the component fixture is served as a static build (`ab25de23e`, #2551, 2026-11-23) and the transcript rows keep their identity across updates (`5124c9a58`, #2654); neither is claimed as a fix. Needed to close: a reproduction on a current base; a recurrence should keep its Playwright trace and the scroller's `orkTranscriptScrollDiagnostics()` at the failing poll.

## Sweep note (2026-12-16)

Base `fc552f5ce`, Linux x86_64, reachability check off. Both desktop scenarios passed 5/5. Neither wheel release stuck at the bottom and both re-engaged. The mobile skips are pre-existing.
The unchanged owners ran together under contention with no retries (150 passed, 10 existing skips in 184.8 s).

`mise run test:logged -- --name native-browser -- env ORKESTRATOR_E2E_PORT=18643 bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts e2e/VirtuosoFollow.spec.ts e2e/RichTranscriptPerf.spec.ts --workers=8 --repeat-each=5 --retries=0 --reporter=dot`

Still open. The earlier failure did not reproduce. On recurrence retain the trace and `orkTranscriptScrollDiagnostics()` around the failed assertion to distinguish a missing row or scroll event from an incorrect follow decision.

## Resolution (2026-12-30)

- **Root cause:** the test wheeled before the list was shown. An empty list is
  also at its end, so the first check passed at once, and Virtuoso placed the list
  at its latest row after the wheel. The distance then stayed at 0. The
  re-engagement failures were repaired on 2026-11-06, and the first release
  sighting (2026-09-21) predates the scroll controller (#1212).
- **Fix:** both tests wait until the last message is visible inside the list
  before they scroll (`expectOpenedAtLastMessage` in `VirtuosoFollow.spec.ts`).
- **Reproduced:** yes — random frame delays failed the same assertion in 22 of 480
  rounds; with the new condition 0 of 480, twice.
- **Stress:** `bunx playwright test --config e2e/playwright.config.ts
  e2e/ToolGroupFold.spec.ts e2e/StreamingTranscript.spec.ts
  e2e/VirtuosoFollow.spec.ts e2e/GraphRunFlow.spec.ts --workers=14
  --repeat-each=10 --retries=0` against a prebuilt fixture, both Chromium
  projects, load average 78 to 137 on 16 cores: 860 passed, 20 existing skips,
  none failed. CI does not run this spec in WebKit. macOS was not tested.
