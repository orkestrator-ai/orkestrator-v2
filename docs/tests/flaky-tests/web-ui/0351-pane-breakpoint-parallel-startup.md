# Pane breakpoint fixtures during parallel browser startup

- **ID:** 0351
- **Status:** open
- **Date observed:** 2026-10-17
- **Test:** `split panes keep terminal output, scroll positions and the draft across the breakpoint`
- **File:** `e2e/PaneBreakpoint.spec.ts:98`
- **Original command:** `mise run test:logged -- --name browser -- mise run test:browser`
- **Failure:** Three mobile variants failed their unchanged five-second startup
  checks. The pane-tree `moveBefore` and `appendChild fallback` variants found
  zero `.xterm` elements instead of one; the app-shell `moveBefore` variant
  found no `Projects and environments` dialog.
- **Suite result:** 335 passed, 80 skipped, five failed across 420 cases using
  nine browser workers alongside repository tests and other worktrees.
- **Owning-file rerun:** `mise run test:logged -- --name browser-pane-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts --workers=1`
  passed the entire unchanged file (exit 0, 33.8 seconds). Browser owning-file
  reruns ran sequentially, with no shared output-directory collision.
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.iMEuX0/browser.log.gz`.

The isolated pass establishes intermittence. Host contention is a hypothesis,
not a confirmed cause. No assertion, timeout, or skip changed.

## Preview path provenance validation — 2026-10-18

`mise run test:logged -- --name browser -- mise run test:browser` ran 432
cases with nine workers: 348 passed, 80 skipped and four failed in 329.2 s.
Both pane-tree variants (`moveBefore` and `appendChild fallback`) found zero `.xterm` elements at the five-second startup assertion.
Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.kKsMFU/browser.log.gz`.

The unchanged owning files passed sequentially with one worker:
`mise run test:logged -- --name browser-rerun -- bunx playwright test --config e2e/playwright.config.ts e2e/DiffViewerMobile.spec.ts e2e/PaneBreakpoint.spec.ts e2e/CloseRetention.spec.ts --workers=1`
(exit 0, 96.6 s logged). Other worktrees and real-stack checks were active on
the host. Startup contention remains an unconfirmed hypothesis; no assertion
or timeout changed.

## Landing-page main merge recurrence — 2026-10-18

`ORKESTRATOR_E2E_PORT=49295 ORKESTRATOR_PUBLIC_E2E_PORT=49296 mise run test:logged -- --name merge-browser-isolated-ports -- mise run test:browser` reported 303 passed, 80 skipped and 49 failed with nine workers alongside other host validation. This owner failed in:

- `split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, appendChild fallback)`
- `split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, moveBefore)`
- `split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, moveBefore)`

All 21 failing owners, including this unchanged file, passed with one worker in 428.8 seconds (exit 0). The complete rerun command, individual failure messages and evidence paths are in [0382](0382-component-browser-parallel-load.md). No timeout, assertion, skip or owning source changed.

## Async question prefix review recurrence — 2026-10-18

The nine-worker component suite again found zero terminal elements at the
five-second startup deadline in both mobile pane-tree variants. The suite
reported 357 passed, 80 skipped and three failed (283.1 seconds logged).
Both unchanged owning files passed sequentially with one worker in 35.4 seconds.
Commands and the aggregate evidence path are recorded in
[0173](0173-diff-viewer-parallel-monaco-startup.md#async-question-prefix-review-recurrence--2026-10-18).
No assertion, timeout or skip changed.

## Agent-mail main merge recurrence — 2026-10-19

The aggregate failed this owner and its unchanged owning file passed with one worker. Exact commands, symptoms, counts, timings and bounded evidence are recorded in [0500](../aggregate-validation-runs/0500-agent-mail-main-merge-validation.md). No implementation, assertion, timeout or skip changed.


## Session lifecycle review recurrence — 2026-10-23

Both mobile pane-tree variants again found zero `.xterm` elements at their five-second startup deadline in the nine-worker component suite. The complete unchanged owner passed with one worker on a separate fixture port. Exact aggregate counts, owner command, duration, and evidence are recorded in [0493](../aggregate-validation-runs/0493-component-browser-aggregate-timeout-cluster.md#session-lifecycle-review-validation--2026-10-23). No assertion, timeout, or skip changed.

## Keyboard shortcuts validation — 2026-10-25

The nine-worker `ORKESTRATOR_E2E_PORT=1447 mise run test:logged -- --name browser-suite-isolated-port -- mise run test:browser` run missed both mobile pane-tree terminal startup deadlines at `PaneBreakpoint.spec.ts:121` (zero `.xterm` elements instead of one). Both complete unchanged owning files then passed sequentially with one worker: `ORKESTRATOR_E2E_PORT=1448 mise run test:logged -- --name browser-failed-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts e2e/ToolGroupFold.spec.ts --workers=1 --output output/playwright/browser-failed-owners` (168.5 seconds logged). No pane implementation, assertion, timeout or skip changed. Initial evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.rMjVIf/browser-suite-isolated-port.log.gz`; screenshots/traces: `output/playwright/test-results/PaneBreakpoint-split-panes-*/`.


## Hidden-resume review recurrence — 2026-10-26

The nine-worker component suite repeated the mobile pane-tree `moveBefore` and `appendChild fallback` missing-terminal assertions and the mobile app-shell `moveBefore` missing-projects-drawer assertion, all at five seconds. The complete unchanged file passed with one worker and its own fixture server: `mise run test:logged -- --name pane-owner-final -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts --workers=1 --output output/playwright/resume-pane-owner-final` (22.5 s). An earlier owner attempt reused the full suite's server and lost it when that suite ended; its desktop connection refusals are a harness interruption. Exact aggregate counts, commands and evidence are in [0493](../aggregate-validation-runs/0493-component-browser-aggregate-timeout-cluster.md#hidden-resume-review-validation--2026-10-26). No owning source, assertion, timeout or skip changed; cause remains unconfirmed.


## Queued-prompt keyboard review recurrence — 2026-10-28

The same unchanged owner had a different symptom in this preparation:
mobile `pane tree, appendChild fallback` reached the transcript assertion at
line 140 but showed `Transcript message 48.` instead of saved
`Transcript message 49.`. This is an anchor mismatch, not the previously
recorded missing-terminal symptom; its root cause is not established.

Preparation's `mise run test:browser` ran 1,006 cases using nine workers,
alongside `mise run test`: 897 passed, 105 skipped and four failed (478.7 s).
Evidence: `.orkestrator/review-artifacts/review-validation-23a7a6f9-6912-45a3-b66d-327817cf8f1d/validation-05.stdout.txt`.

The complete unchanged pane, tool-group and native branch owners ran
sequentially with one worker (133.8 s):

```sh
mise run test:logged -- --name recorded-browser-owners -- bunx playwright test --config e2e/playwright.config.ts AgentLaunchDialog.spec.ts PaneBreakpoint.spec.ts ToolGroupFold.spec.ts --workers=1
```

All pane and tool-group cases passed. The run reported 49 passed, one skipped
and the two established native branch failures (`rel` instead of
`release/2.0`). Compressed evidence:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.t9A9Lw/recorded-browser-owners.log.gz`.
No pane code, assertion, deadline or skip changed.


The exact original browser command was rerun after the queue fixes:

```sh
mise run test:logged -- --name review-repair-browser -- mise run test:browser
```

It reported 904 passed, 105 skipped and three failed in 490.7 s with nine
workers: both known native branch-suggestion cases and the desktop waiting
tool-group overflow case (704 instead of zero). All new queue regressions
passed in both viewports; the pane owner passed. The public-site stage was
not reached because the component suite failed. Evidence:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.my4kyi/review-repair-browser.log.gz`.


## Account usage sorting review — 2026-10-29

Preparation's nine-worker browser run failed the mobile pane-tree `moveBefore`
and app-shell `appendChild fallback` variants at `PaneBreakpoint.spec.ts:140`:
expected first visible `Transcript message 36.`, received message 35. The exact
aggregate rerun and complete unchanged one-worker PaneBreakpoint owner passed
these cases. This confirms an intermittent anchor mismatch; it does not establish
a startup failure or a root cause. No assertion, deadline, skip or owning code
changed. Commands, suite counts, durations and evidence are recorded in
[0747's account usage review](0747-tool-group-overflow-follow.md#account-usage-sorting-review--2026-10-29).

## Provider-upgrade review — 2026-10-30

The exact `mise run test:browser` rerun repeated the mobile pane-tree
`moveBefore` one-row anchor mismatch (`Transcript message 36.` expected,
message 35 received). Aggregate: 981 passed, 106 skipped, five failed,
8.4 min. Evidence: `orkestrator-test-run.x5T4jf/review-browser-suite.log.gz`
under the host temporary directory. The complete unchanged owner passed
alone with one worker (23.2 s):

```sh
mise run test:logged -- --name review-browser-pane-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts --workers=1
```

No source, assertion, timeout or skip changed; the root cause is not established.


## MCP provenance review — 2026-11-02

The four-worker `ORKESTRATOR_E2E_PORT=15473 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=4 mise run test:logged -- --name browser -- mise run test:browser` run repeated the mobile app-shell `appendChild fallback` anchor mismatch at line 140: expected `Transcript message 49.`, received message 48. The complete unchanged owner passed alone with two workers in 77.7 s:

```sh
ORKESTRATOR_E2E_PORT=15475 mise run test:logged -- --name pane-owning-rerun -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts --workers=2 --output=output/visual-previews/pane-owning-results
```

A separately installed detached `origin/main` at `38d55ee14` also passed the complete owner with two workers in 85.8 s (port 15476, logged name `main-pane-breakpoint`). This confirms intermittence, not a main reproduction of the failure. Aggregate evidence: host temporary directory `orkestrator-test-run.ZlAiMU/browser.log` (compressed at finalization). No pane code, assertion, timeout or skip changed.

Final MCP provenance browser rerun: the wrapper hit its 1,800-second deadline after starting case 995 of 1,206, so no final pass total is available. Both source-layout viewport cases ran; the separate source-layout owner passed. Eleven browser failures were reported before termination, including two design-canvas failures. Compressed evidence: `orkestrator-test-run.ZlAiMU/browser.log.gz` under the host temporary directory, copied to `output/visual-previews/review-validation-evidence/` in the provenance worktree. The public-site stage was not reached. This incomplete run remains failed.

## Auto-pipeline editing review — 2026-11-09

Observed on `review-pipeline-acb77a487d3d-r1`, whose base is
`448e9fffb992c3b6306aa6562c88e23c59fb74d8`. The read-only
`mise run flaky:recurrence -- 0351 --base 448e9fffb` check returned `open`.

The exact command `mise run test:logged -- --name browser -- mise run test:browser`
ran 1,726 component cases with nine workers alongside repository validation:
1,572 passed, 151 skipped and three failed (1,404.3 seconds logged).
The mobile case `split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, appendChild fallback)`
failed at `e2e/PaneBreakpoint.spec.ts:145`: expected first visible
`Transcript message 36.`, received `Transcript message 35.`. The other two
failures were the repeatable remote-sidebar keyboard case in both viewports.
The public-site stage was not reached because the component suite failed.

The complete unchanged pane owner passed alone with one worker in 107.8 seconds:

```sh
mise run test:logged -- --name pane-breakpoint-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts --workers=1 --output output/playwright/auto-pipeline-pane-owner
```

Aggregate evidence:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.0EWA6D/browser.log.gz`.
Failure trace:
`output/playwright/test-results/PaneBreakpoint-split-panes-c1009-shell-appendChild-fallback--mobile-chromium/trace.zip`.
No pane source, assertion, timeout or skip changed. The isolated pass confirms
intermittence; it does not establish the cause of the anchor mismatch.

## macOS loopback-wrapper qualification — 2026-11-13

Observed on `qualify-browser-suites-636969d215a9-r1`, whose base is
`17d28238c098b4443d1289df5c4ed75e7cc2802e`, on a Mac (macOS 27.2, 18 cores,
Playwright 1.65.0) shared with about nine other builds. The read-only
`mise run flaky:recurrence -- 0351 --base 17d28238c` check returned `open`.

The command, for to-do 7020 (retired) task 2:

```sh
ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=7000000 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=6 ORKESTRATOR_E2E_PORT=14722 ORKESTRATOR_PUBLIC_E2E_PORT=14723 mise run test:logged -- --name browser-wrapper-macos-3 -- bash -o pipefail -c "mise run test:browser 2>&1 | tee >(tail -n 800 > output/agent-testing/7020-macos/run3.tail.txt)"
```

It ran all 1,884 component cases with six workers at a load average of 48 to
51: 1,729 passed, 154 skipped and one failed (37.6 min). The mobile case
`split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, appendChild fallback)`
failed at `e2e/PaneBreakpoint.spec.ts:145`: expected first visible
`Transcript message 36.`, received `Transcript message 35.`. The public-site
stage was not reached because the component suite failed.

The complete unchanged owner then passed twice with `--repeat-each=3` and the
default workers at a load average of 40: 33 passed in 57.5 s through
`scripts/loopback-network.ts`, and 33 passed in 49.4 s with
`ORKESTRATOR_E2E_HOST_NETWORK=1`:

```sh
ORKESTRATOR_E2E_PORT=14724 mise run test:logged -- --name pane-wrapper -- bash -o pipefail -c "mise exec -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts --repeat-each=3 2>&1 | tee >(tail -n 30 > output/agent-testing/7020-macos/pane-wrapper.tail.txt)"
```

On macOS the wrapper runs the command on the host network, so this is the
first record of the anchor mismatch on macOS rather than evidence about the
wrapper. Aggregate evidence:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.9X99pc/browser-wrapper-macos-3.log.gz`.
No pane source, assertion, timeout or skip changed; the cause is still not
established.

## Triage note (2026-11-15)

Class A candidate (Playwright's default 5 s assertion / 30 s test deadline expiring on a loaded host). Not changed. The fix would be hang-watchdog defaults in `e2e/playwright.config.ts` (`expect.timeout` and `timeout`), but that config is shared with every group's component browser specs, so it is left for a separate decision rather than changed in a per-group sweep. Not reproduced; the browser suite was not run. Stays `open`.

## Triage note (2026-11-15, after the config change)

Follow-up: the hang-watchdog defaults this note deferred have now landed (`e2e/playwright.config.ts`: `timeout: 120_000`, `expect: { timeout: 30_000 }`), but this case stays `open`: later observations are anchor value mismatches (`Transcript message 36.` expected, 35 received), not expired waits.

## Fork-card review repair recurrence — 2026-11-16

Observed with repair `0967f5b2e` on base
`c1fcc573bc079b4d856d53e31c45d5ebf2485d11`. The read-only command
`mise run flaky:recurrence -- 0351 --base c1fcc573bc079b4d856d53e31c45d5ebf2485d11`
reported this case open.

Command: `ORKESTRATOR_E2E_PORT=15383 ORKESTRATOR_PUBLIC_E2E_PORT=15384
mise run test:logged -- --name browser -- mise run test:browser`.
The component suite scheduled 1,908 cases with nine workers alongside default
runtime validation. The mobile test
`split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, appendChild fallback)`
failed at `e2e/PaneBreakpoint.spec.ts:145`: expected `Transcript message 36.`,
received `Transcript message 35.`. This fixture's transcript is plain text in a
Codex tab; it has no Claude agent launches, and neither the spec nor its pane
fixture changed on this branch.

The complete unchanged owner then passed with one worker (exit 0, 157.4 s):

```sh
ORKESTRATOR_E2E_PORT=15383 mise run test:logged -- --name fix-pane-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts --output output/agent-testing/8303-fix/pane-owner --workers=1
```

Passing raw output was deleted, so counts are not inferred. Aggregate evidence:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.Ni6dzT/`
(browser log); trace:
`output/playwright/test-results/PaneBreakpoint-split-panes-c1009-shell-appendChild-fallback--mobile-chromium/trace.zip`.
No pane source, assertion, timeout or skip changed. The pass establishes
intermittence, not the cause or a repair.

The full component command ultimately ended at the logged runner's absolute
30-minute deadline: `summary.json` reports `elapsedMs: 1801031`,
`timeoutReason: "absolute"`, `outputLimitExceeded: false`, and
`infrastructureError: false`. The last announced case was 1,638 of 1,908;
active tests were interrupted, and no complete pass/fail/skip totals were
printed. The deadline is not treated as an environmental excuse or as evidence
of a branch defect; aggregate completion remains unverified. The new fork-card
browser owner passed separately at both viewports, as did the public-site
suite, which the interrupted aggregate did not reach. The preserved aggregate
log is now `orkestrator-test-run.Ni6dzT/browser.log.gz` under the temporary root
above, alongside its `summary.json`.

## Sidebar attention repair — 2026-11-19

The branch base was `0007f0e669b0f9ac0c1abc215ff466c17c3bfc07`. Running
`mise run flaky:recurrence -- 0351 --base 0007f0e669b0f9ac0c1abc215ff466c17c3bfc07 --registry-ref origin/main`
confirmed the case was still open at that base.

With six workers, `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name browser-tests -- mise run test:browser`
again hit the mobile app-shell `appendChild fallback` anchor mismatch at
`e2e/PaneBreakpoint.spec.ts:145`. The assertion expected `Transcript message 36.`
and read `Transcript message 35.` The unchanged pane fixture had no pending
interactions. The command reached case 1,810 of 2,066 before the absolute
deadline ended it at 1,800.7 seconds, so it produced no final pass, fail or skip
totals.

The complete owning file passed with one worker (exit 0, 48.4 seconds).

```sh
ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name findings-pane-breakpoint -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --output=output/playwright/address-findings-pane-breakpoint e2e/PaneBreakpoint.spec.ts
```

The aggregate report is in
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.GmSFXR/browser-tests.log.gz`.
The owner passed without changes to the pane fixture, assertions, skips or
timeouts. The cause of the intermittent anchor shift remains undetermined.

## Startup shape review recurrence, 2026-12-08

On reviewed head `06f233aa89c4b769a49a35f9472601419a94ecb0`, with base
`10972e28d61df472c36c53f99c3c8d2dd28a90bc`, the eight-worker preparation
command `mise run test:logged -- --name browser -- mise run test:browser`
reported 2,082 passed, 2 flaky, 2 failed and 166 skipped (19.9 minutes).
The mobile test `split panes keep terminal output, scroll positions and the
draft across the breakpoint (pane tree, moveBefore)` at
`e2e/PaneBreakpoint.spec.ts:103` expected `Transcript message 36.` and
received `Transcript message 35.` at line 145. It passed on its automatic
retry. The preserved diagnostic is
`validation-06.stderr.txt` in review package `review-validation-6ed21dff-ba7e-43c7-9813-a768ec012d45`.

The complete owning file passed (exit 0, 36.9 s) with one worker:

```sh
ORKESTRATOR_E2E_PORT=56429 mise run test:logged -- --name startup-pane-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts --workers=1 --output output/playwright/startup-pane-owner-final
```

`mise run flaky:recurrence -- 0351 --base 10972e28d61df472c36c53f99c3c8d2dd28a90bc --registry-ref origin/main`
reported the case open. The transcript anchor mismatch recurred. Its cause
remains unconfirmed. The owning spec and fixture kept their existing assertions.

## Recurrence — 2026-12-08

Review of `bc43ee4cb` on base `922113751a` observed this on 2026-12-08.
The recorded command was `cd '.' && mise run test:logged -- --name browser -- mise run test:browser`
with eight Playwright workers. The component suite reported 1,295 passed, 12
flaky, 10 failed, 139 skipped and 786 not run when the command hit its group
deadline. The automatic Playwright retry passed. The review package
`review-validation-c913780b-cf05-4f5c-8918-0a84f28ed906`, `validation-06.stderr.txt`, contains
the original failure and retry. No separate owning-file rerun was recorded.

The mobile case `split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, appendChild fallback)` (`e2e/PaneBreakpoint.spec.ts:103`) observed transcript message 35 in place of 36 at the breakpoint (6.1 s total).

The recurrence check against `922113751a` and `origin/main` reported this case open.

## Investigation (2026-12-08)

Checked on base `922113751`. Since the 2026-11-19 observation, the only change
to the owner or its fixture is `0c0b50427`, which dropped the fixture's
`get_native_agent_sync_capabilities` answer when that capability probe was
retired; it does not touch scrolling or the breakpoint move. The static
fixture build (`ab25de23e`, 2026-11-23) makes the page lighter but does not
change how the transcript keeps its place. No fix for the anchor shift is on
main.

The shifted read is a single, unpolled `firstVisibleMessage` straight after
the viewport crosses the breakpoint (`e2e/PaneBreakpoint.spec.ts`,
`expectAgentPaneKept`); it takes the first item whose bottom is more than 1 px
below the scroller's top, so a restored offset a few pixels short, or an item
above that reflowed taller at the new width before the transcript
re-anchored, reads as the previous message. Which of these happens is not
established, and polling the read would hide a visible one-row jump, so the
assertion was left as it is.

- `mise run test:logged -- --name flaky-0351-contention -- bun scripts/test-under-contention.ts --core 10 --burners 3 -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-0351 e2e/PaneBreakpoint.spec.ts --project mobile-chromium --grep "split panes keep" --repeat-each=5`
  passed (exit 0, 303.3 s, 20 cases: the four mobile variants five times).

Not reproduced; cause not established. Stays `open`. Needed: a failing trace
that records the scroller's `scrollTop` and the first item's offset just
before and after the crossing, to tell an offset restored short from a
re-anchor that lands a frame late.

## Recurrence on 2026-12-13

On base `ea7fb9c71dc489e354d29b02449dc632933d2203`,
`ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:browser` (six workers,
2,338 scheduled cases) failed the mobile Chromium case
`split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, appendChild fallback)`
at `e2e/PaneBreakpoint.spec.ts:103` after 8.8 s. The expected first message
was 36 and the observed message was 35. The retry passed in 12.4 s.

`ORKESTRATOR_REVIEW_VALIDATION=1 bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/PaneBreakpoint.spec.ts --project=mobile-chromium --workers=1 --output=output/agent-testing/create-lag-202b3a/PaneBreakpoint`
passed the six mobile cases in 37.3 s through the logged runner. The
one-row shift matches the earlier observations. Its cause remains unknown.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The [six-worker Chromium run](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16) used four cores, four repetitions and no retries. All 32 split-pane runs passed, including both mobile fallback paths.

Still open. A failing frame trace needs to pair the first visible row offset with the scroll position and measured heights across the breakpoint. The one-row shift did not recur.

## Recurrence on 2026-12-24

On base `ab6d099b4a171b68457b919dfcaca932f41e8690`, a review preparation's
`mise run test:browser` (2,507 passed, 194 skipped, 2 flaky, 1 failed) failed
the mobile Chromium case
`split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, moveBefore)`
at `e2e/PaneBreakpoint.spec.ts:145`, after crossing back to the phone width. The
expected first message was 37 and the observed message was 35, two rows rather
than one. The retry passed.

`mise run test:logged -- --name graph-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/GraphRunFlow.spec.ts e2e/PaneBreakpoint.spec.ts --workers=2 --retries=0`
passed both owners in 22.2 s. The cause remains unknown.

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The owner passed 48, 40 and 40 runs under load. With heavy CPU throttling 21
of 40 ran out of the 120 s test budget, and none showed the recorded one-row
anchor mismatch. `93d67f08a` (#3095, in this base) changed how the transcript
follows and keeps its anchor.

**Still open because** the mismatch was not reproduced before that change
either, so nothing links the two.
