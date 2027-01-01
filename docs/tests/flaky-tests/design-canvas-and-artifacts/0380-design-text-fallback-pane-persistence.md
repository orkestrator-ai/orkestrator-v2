# Design text fallback tab missing from persisted pane layout

- **ID:** 0380
- **Status:** resolved
- **Date observed:** 2026-10-17
- **Test:** `real gateway saves a design and rehydrates another client's edits`.
- **Owning file:** `e2e/agent-testing/design-canvas.spec.ts:12`.
- **Original command:** `mise run test:logged -- --name isolated-browser -- mise run test:agent:browser:isolated --no-agent-credentials` on credential-free Codex fixture profile `qa-browser-456a08a1-2d6`, based on `8a2f9444` plus the retired-dispatch recovery fixes.
- **Failure:** the five-second poll at line 183 never found `"filePath":".private/hidden.orkdes"` in `get_pane_layout` after opening the text fallback. The saved layout still contained only the default and design tabs.
- **Owning-file rerun:** `ORKESTRATOR_AGENT_TEST_PROFILE=qa-retired-owner-b37f ORKESTRATOR_AGENT_TEST_RUN_ID=retired-design-owner mise run test:logged -- --name design-owner -- mise run test:agent:browser -- e2e/agent-testing/design-canvas.spec.ts` passed both unchanged tests (68.0 seconds including CLI build) on a fresh credential-free Codex fixture profile.
- **Full isolated result:** 26 passed, 25 opt-in skips, two failed (the other failure is case 0224), 592.1 seconds including startup and cleanup. Both profiles were stopped and reset.
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.SZD34s/isolated-browser.log.gz` and `output/agent-testing/qa-browser-456a08a1-2d6/browser/`; passing rerun results are under `output/agent-testing/retired-design-owner/browser/`.
- **Assessment:** the owning-file pass confirms intermittence; the cause is unconfirmed. No design implementation, assertion, timeout or skip was changed.


## Session lifecycle review validation — 2026-10-23

- `mise run test:logged -- --name isolated-browser -- mise run test:agent:browser:isolated` used disposable profile `qa-browser-610703cf-bf8`, one browser worker and no provider credentials. It reported 28 passed, 51 skipped, one failed out of 80 (722.7 s logged).
- The saved pane layout still lacked `"filePath":".private/hidden.orkdes"` at `design-canvas.spec.ts:184` after five seconds.
- The complete unchanged owner was rerun using `mise run test:logged -- --name design-owner -- mise run test:agent:design:isolated` on fresh profile `qa-browser-7ef96497-b69`: one passed, one failed (103.4 s logged), with the same missing hidden-text tab. This recurrence remains non-green in isolation and is not newly classified as intermittent.
- Evidence: `orkestrator-test-run.4adnVD/isolated-browser.log.gz` and `orkestrator-test-run.82NO6y/design-owner.log.gz` under the host temporary directory; traces and screenshots in each profile's `output/agent-testing/<profile>/browser/artifacts/`.
- Both launchers stopped and both profiles were reset by the isolated runners. No design implementation, assertion, timeout, or skip changed.

## Control MCP voice main merge — 2026-10-24

- **Full command:** `mise run test:agent:browser:isolated` on credential-free Codex fixture `qa-browser-a34c7ac6-c9f`, one worker, with other validation on the host. At `design-canvas.spec.ts:184`, the saved pane layout lacked `"filePath":"d1/d2/d3/d4/d5/d6/d7/d8/deep.orkdes"` after five seconds. The run later reached its browser deadline without a complete suite summary and stopped/reset its profile.
- **Complete unchanged owner:** `ORKESTRATOR_AGENT_TEST_PROFILE=merge-gateway-0041-fc04c130 ORKESTRATOR_AGENT_TEST_RUN_ID=merge-0041-design-owner mise run test:logged -- --name merge-0041-design-owner -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/design-canvas.spec.ts --workers=1` passed both tests (112.9 s, exit 0). This credential-free Codex fixture had completed the gateway owner first; no browser tests ran concurrently against that profile.
- **Evidence:** `output/agent-testing/qa-browser-a34c7ac6-c9f/browser/artifacts/design-canvas-real-gateway-ef5b9-ates-another-client-s-edits/` and passing results under `output/agent-testing/merge-0041-design-owner/browser/`.
- **Assessment:** another unchanged-owner pass confirms this observation is intermittent; the cause remains unconfirmed. No design implementation, assertion, deadline or skip changed. The owner profile was stopped/reset after the checks.


## Runtime-state ownership main merge — 2026-10-24

The merge parents are feature `3b5f889149d8c3603c869cd15b51d67af39c9aa6` and main `0014505caeed69395b3cc996dd541fcc6df12c23`. The renderer and both browser owning files match `origin/main`; no assertion, timeout or skip changed. `mise run test:logged -- --name merge-isolated-browser -- mise run test:agent:browser:isolated` used credential-free Codex profile `qa-browser-a81b23d3-fdf`, one browser worker, alongside other validating worktrees. It reached its 900 s test deadline after starting case 56 of 83, with four recorded failures and no complete Playwright summary (923.2 s including lifecycle). Its runner stopped/reset the profile. Evidence: host temporary artifact `orkestrator-test-run.flXegA/merge-isolated-browser.log.gz`. The pane-layout poll at `design-canvas.spec.ts:184` lacked `d1/d2/d3/d4/d5/d6/d7/d8/deep.orkdes` at five seconds. The complete unchanged design owner ran with `ORKESTRATOR_AGENT_TEST_PROFILE=merge-runtime-docker-1024 ORKESTRATOR_AGENT_TEST_RUN_ID=merge-runtime-docker-1024-design mise run test:logged -- --name merge-design-owner -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/design-canvas.spec.ts --workers=1`: one passed, one failed (106.6 s logged). The text-fallback layout case still lacked `.private/hidden.orkdes` at its five-second poll; the private import-picker case passed. Evidence: host temporary artifact `orkestrator-test-run.CJdR89/merge-design-owner.log.gz` and `output/agent-testing/merge-runtime-docker-1024-design/browser/`. The recurrence remains non-green in isolation; this is not a newly confirmed intermittent observation.


## Transcript-history main refresh through `a566e47cb` — 2026-10-24

This run reached a different assertion in the same owning test: the text-fallback checks passed, but the guided design's `Mock up the sidebar` brief was not visible within five seconds at `design-canvas.spec.ts:287`. `env -u PORT mise run test:logged -- --name main-a566-design -- mise run test:agent:design:isolated` reported one passed and one failed, plus a teardown error because the failed trace exceeded the 16 MiB sanitization bound (46.2 s logged). The sanitizer removed that oversized archive. Profile `qa-browser-d1295004-2eb` was stopped and reset.

After this run's Electron annotation check had closed, the complete unchanged owner was rerun with `env -u PORT mise run test:logged -- --name main-a566-design-alone -- mise run test:agent:design:isolated`. Both cases passed (exit 0, 36.7 s logged); profile `qa-browser-dac7ff70-562` was stopped and reset. This establishes intermittence at the brief-visibility assertion, not a root cause or a new observation of the earlier text-tab failure. No implementation, assertion, timeout or skip changed. The initial result remains failed. Evidence: `orkestrator-test-run.Ju5mb0/main-a566-design.log.gz` under the host temporary directory; profile artifacts remain under `output/agent-testing/qa-browser-d1295004-2eb/browser/` except for the removed oversized trace.

## Keyboard shortcuts review validation — 2026-10-25

`mise run test:logged -- --name design-isolated -- mise run test:agent:design:isolated` repeated the guided-design brief failure at `design-canvas.spec.ts:287`: `Mock up the sidebar` was absent after five seconds. One scenario passed, one failed, and teardown removed the failed trace after it exceeded the 16 MiB sanitization limit (98.3 seconds logged). The runner stopped and reset disposable profile `qa-browser-a7273c35-ebd`. This matches the separately recorded brief-visibility failure above; this observation was not rerun and is not a newly established flake. No design-launch, transcript, assertion or deadline changes were made. Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.5NZ34d/design-isolated.log.gz` and `output/agent-testing/qa-browser-a7273c35-ebd/browser/artifacts/` (excluding the removed oversized trace).

## Local preview discovery review — 2026-10-25

- `mise run test:logged -- --name preview-agent-browser -- mise run test:agent:browser:isolated` ran with one browser worker on disposable credential-free Codex profile `qa-browser-9068b98a-a33`: 31 passed, 58 opt-in skips, one failed (858.8 s including lifecycle). The five-second pane-layout poll at `design-canvas.spec.ts:250` did not contain the overlong text-fallback path `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/overlong.orkdes`; the previous hidden-text tab remained persisted.
- The complete unchanged owner ran separately with `mise run test:logged -- --name preview-design-owner -- mise run test:agent:design:isolated` on fresh profile `qa-browser-8176c36a-ee6`, one browser worker: one passed, one failed (194.8 s including lifecycle). The same poll instead missed `d1/d2/d3/d4/d5/d6/d7/d8/deep.orkdes`, with the previous overlong-text tab still persisted. Other repository/browser validation continued on the host during both runs.
- Both isolated runners stopped and reset their profiles. No design implementation, assertion, timeout, or skip changed. This recurrence remains non-green in the owning suite and is not newly classified as a flake. The preview ownership, discovery, terminal-root, chooser, confirmation, and display regressions passed independently.
- Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.BZJbLy/preview-agent-browser.log.gz`, `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.DWuY2z/preview-design-owner.log.gz`, and `output/agent-testing/<profile>/browser/artifacts/` for each profile above.

## Design opening-prompt review — 2026-10-25

- `mise run test:logged -- --name design-isolated -- mise run test:agent:design:isolated`
  used disposable credential-free Codex profile `qa-browser-8626a8bc-414`.
  The unchanged file-opening case again lacked
  `"filePath":".private/hidden.orkdes"` in the persisted pane layout at
  `design-canvas.spec.ts:250` after five seconds. The run also exposed an
  insufficient readiness wait in the newly added opening-prompt race test.
- After giving the new test's provider startup a bounded 30-second wait,
  `mise run test:logged -- --name design-isolated-rerun -- mise run test:agent:design:isolated`
  used fresh profile `qa-browser-07f55979-0cc`. The same unchanged hidden-file
  case failed again; the other two cases passed, including delayed image-brief
  enqueue acknowledgement across tab unmount and a subsequent failed renderer
  fallback (195.1 seconds including startup and cleanup).
- This observation remains non-green in the owning suite and is not newly
  classified as intermittent. The failing case's assertions, timeouts and
  implementation were not changed.
- Evidence: `output/agent-testing/qa-browser-8626a8bc-414/browser/` and
  `output/agent-testing/qa-browser-07f55979-0cc/browser/`, with compressed logs
  in host temporary directories `orkestrator-test-run.c9Ge59` and
  `orkestrator-test-run.hBv8qd`. Both disposable profiles were stopped and reset.


## Background-message recovery review — 2026-11-05

On commit `49f025562`, the unchanged `real gateway saves a design and rehydrates another client's edits`
case timed out after 15 seconds looking for the `UPPER.ORKDES` button at
`design-canvas.spec.ts:248`. The broader browser run used one worker against
credential-free profile `review-refusal-recovery`:

```sh
ORKESTRATOR_AGENT_TEST_PROFILE=review-refusal-recovery ORKESTRATOR_AGENT_TEST_RUN_ID=review-refusal-recovery mise run test:logged -- --name repair-browser -- mise run test:agent:browser
```

That run was intentionally interrupted to narrow validation: 34 passed, 3 failed,
50 skipped, 1 interrupted, 58 not run (563.6 seconds). Its compressed evidence is
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.LOCmhO/repair-browser.log.gz`.
The other failures were the persisted-diff baseline and graph keyboard-undo cases.

After restarting the profile for the committed source fingerprint, the complete
unchanged owner passed alone (3 passed, 66.7 seconds, one worker):

```sh
ORKESTRATOR_AGENT_TEST_PROFILE=review-refusal-recovery ORKESTRATOR_AGENT_TEST_RUN_ID=refusal-design-owner mise run test:logged -- --name repair-design-owner -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/design-canvas.spec.ts
```

Artifacts: `output/agent-testing/refusal-design-owner/browser/`.
This observation is intermittent; it does not establish a root cause or resolve
prior deterministic observations. No assertion, timeout or skip was changed.

## macOS cleanup evidence (to-dos 0023 and 0248) — 2026-11-13

On base `17d28238c` (no design or renderer change on the branch), Mac A
(Apple M5 Pro, 18 cores; macOS 27.2 arm64, nine other builds on the host), the
first of two runs of

```sh
mise run test:logged -- --name design-0248-mac -- env TMPDIR=<empty private dir> ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:agent:design:isolated --no-agent-credentials --no-host-seed
```

on disposable credential-free Codex profile `qa-browser-1daf6db2-f0d` (one
worker) failed this case: after `page.reload()` the 15-second click on the
`UPPER.ORKDES` button at `design-canvas.spec.ts:248` timed out. The page
snapshot shows the `origin` project expanded with no environment row yet and
the project's Coordinator view in the main pane, so the file panel listed the
project rather than the environment. 2 passed, 1 failed (3.5 min); teardown
then reported `ArtifactBoundError` because the failure's `trace.zip` passed the
64 MiB sanitization limit, and removed it. Compressed evidence:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.FJqTzT/design-0248-mac.log.gz`;
screenshot and error context under
`output/agent-testing/qa-browser-1daf6db2-f0d/browser/artifacts/`.

The complete unchanged owner, rerun at once the same way on fresh profile
(`design2-0248-mac`), passed (exit 0, 288.5 s logged). `mise run
flaky:recurrence 0380 --base 17d28238c` answered "open. Record the failure as a
recurrence". No assertion, timeout or skip was changed; the cause is still
unconfirmed, though this snapshot (no environment row after reload) is a more
specific lead than the earlier missing-pane-layout observations.

## `UPPER.ORKDES` missing from the tree on macOS: cause and fix — 2026-11-14

From to-do 8015 (retired 2026-11-14) task 4, on Mac A (macOS 27.2),
base `dc90609bf`, credential-free profile `t8015-mac` started with
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run dev:test --profile t8015-mac
--fixture --no-agent-credentials --no-host-seed --headless --agent-platforms codex`;
each run below is
`ORKESTRATOR_AGENT_TEST_PROFILE=t8015-mac ORKESTRATOR_AGENT_TEST_RUN_ID=<run> mise run test:logged -- --name <name> -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts design-canvas.spec.ts -g "real gateway saves a design" --workers=1 --repeat-each=<n>`.

- **Cause.** The case writes its text-fallback files with `write_local_file`,
  reloads and looks for them in the environment's tree. A tracked local tree
  stays valid until a watcher hint, and `write_local_file` was the one local
  file mutation that did not invalidate it (delete, move, rename, revert and
  create folder all call `invalidateChanges`). On this Mac `fseventsd` was
  saturated (about 160% CPU) and a fresh `fs.watch` delivered no event within
  60 s, so no hint came either and the tree kept its pre-write listing until the
  120 s safety tick.
- **Not the cause.** The failure screenshot and page snapshot show the project's
  Coordinator and its checkout's files with the environment row greyed. Both are
  captured after the test body's `finally` has asked for the environment's
  deletion, so that is the cleanup reselecting the project, not the state at the
  failed click. The 2026-11-13 macOS snapshot above ("no environment row yet")
  is most likely the same artefact.
- **Fix.** `write_local_file` now calls `invalidateChanges` and requests a
  refresh after every write it attempts, a refused one included
  (`commands-registry-terminal.ts`, unit-tested in
  `file-write-precondition.test.ts`). The spec is unchanged.
- **Evidence.** Before the fix: failed alone on a fresh profile (1 of 1), then
  `--repeat-each=2` and `--repeat-each=3` on a backend without the fix: 1 passed,
  3 failed at the `UPPER.ORKDES` click, 1 failed later at the guided design's
  "Mock up the sidebar" brief (`design-canvas.spec.ts:297`). With the fix:
  `--repeat-each=3` and `--repeat-each=5`, 8 of 8 passed (121.7 s and 178.8 s).
- **Still open.** The guided-brief miss above and this case's earlier
  missing-pane-layout observations are not explained by the tree, so the case
  stays open.


## Triage note (2026-11-15)

Changed, unverified. The pane-layout check after opening each text-fallback file now uses a 30 s `expect.poll` timeout instead of the 5 s default. The poll waits for the real signal, the saved layout containing the file, and the renderer writes the layout with no debounce, so the bound is only a hang watchdog over that backend round trip. That matches this case's original missing-pane-layout symptom. The guided-brief miss recorded on 2026-11-14 is not addressed. The live design suite was not run. Stays `open`.

## Sweep runs on Linux (2026-12-08): two test faults fixed, still open

Six runs of the complete owner on Linux host C (12 cores, headless,
credential-free), base `922113751`, each
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name design-isolated-N -- mise run test:agent:design:isolated --no-agent-credentials --no-host-seed --agent-platforms codex`
on a fresh disposable profile (one worker). `mise run flaky:recurrence -- 0380 --base 922113751 --registry-ref origin/main`
answered "open".

| Run | Spec | This test |
| --- | --- | --- |
| 1 | unchanged | failed: `locator.click: Timeout 15000ms exceeded` waiting for `getByText(/^Design \d+$/)` (line 276), returning to the design after the text-fallback tabs |
| 2 | unchanged | failed the same way |
| 3 | design tab found by name | got past it; failed at the guided design's brief, `strict mode violation` for `Mock up the sidebar` ([10213](10213-design-brief-matches-agent-panel-title.md)) |
| 4 | both fixes | passed (all five tests, exit 0, 214.2 s) |
| 5 | both fixes | passed; another test failed ([10142](10142-design-brief-sidebar-project-after-reload.md)) |
| 6 | both fixes | failed: `Test timeout of 120000ms exceeded` while `getByText('Guided design', { exact: true })` was still waiting (line 304), right after Create design workspace; the run took 9.6 min against 3.6 min for run 4, with the host's load average at 18.9, 29.7 and 28.0 (1, 5, 15 min) when read just after it |

- **Fixed here, deterministic:** since `8548bad9e` (#2392, 2026-11-18) a design
  tab is titled with its design's name (`DraggableTab`), so this test's design
  tab reads `Gateway design N` and `/^Design \d+$/` matched nothing; runs 1 and 2
  failed there every time. The spec now clicks the `Gateway design` tab in the
  `Environment tabs` strip, as the shortcut test in the same file does.
- **Fixed here, a race:** the guided brief's page-wide strict `getByText` also
  matched the docked agent panel's title; recorded and resolved as
  [10213](10213-design-brief-matches-agent-panel-title.md).
- **Still open:** run 6's failure is at the guided design, where the
  2026-11-14 macOS miss also was (then `design-canvas.spec.ts:297`, failure
  text not kept). Run 6 used up the whole 120 s test budget on a loaded host,
  so it may be the budget rather than a lost design; no trace was kept, so
  that is not shown. The test was not given a larger budget: that would
  loosen it, which this sweep does not do.
- **Earlier symptoms:** none of the six runs showed the missing pane layout
  or the missing `UPPER.ORKDES` row.

**Needed:** a failure of the guided-design step with its trace (the traces of
this suite's long tests exceed the 64 MiB sanitization bound and are removed
at teardown, so a recurrence needs `--trace off` plus screenshots, or a run
outside the sanitizer), and a decision whether this test's 120 s budget,
which covers six reloads, several dialogs and two designs, is a hang watchdog
or a speed check.

## Resolution (2026-12-16)

- **Base:** Linux `fc552f5ce0`, one worker, disposable credential-free Codex profiles, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Recurrence check against origin/main returned open.
- **Reproduced:** yes — the whole-test deadline, at a different step. `mise run test:logged -- --name gateway0380 -- mise run test:agent:design:isolated --no-agent-credentials --no-host-seed --agent-platforms codex` failed 1/1 for this case, 2 passed and 3 failed overall (925.7 s, `orkestrator-test-run.fwlMbz/gateway0380.log.gz`). The deadline fired at the project expansion after the fourth reload, before the guided design. The other failures were private quota setup (9868) and the separate inactive image brief expecting one renderer dispatch and seeing zero.
- **Root cause:** The test charged two designs, five reloads and thousands of routed module responses against one 120 s budget. The fourth reload started at 114.6 s on the trace clock. By timeout Playwright had recorded 7,794 route fulfilments and a 505 MB trace stream. Its 195 MiB archive exceeded the 64 MiB sanitizer limit. Even with DOM snapshots disabled, another attempt recorded 360 MiB and expired during the saved-layout poll. There was no evidence of a missing text tab or lost brief in either attempt.
- **Fix:** Give the guided design its own fixture and reload assertion in `design-canvas.spec.ts`. Avoid copying the routed modules into traces the sanitizer discards. Keep failure screenshots, action logs and all per-action and assertion deadlines. The gateway watchdog covers four actual reloads plus the initial page load (240 s), including file routing, persisted layout, undo and redo. This is a completion check, not a latency target.
- **Stress:** Gateway 2/2 (149.0 and 108.8 s), guided brief 2/2 (49.1 and 23.3 s). The first successful gateway duration alone exceeded the old watchdog.
  Shared command: `ORKESTRATOR_AGENT_TEST_PROFILE=qa-design-2a31ba7a-b ORKESTRATOR_AGENT_TEST_RUN_ID=qa-design-2a31ba7a-b-focused mise run test:logged -- --name design-repeat -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/design-canvas.spec.ts -g 'real gateway|a guided design|private canvases survive' --repeat-each=2 --workers=1 --retries=0` passed 6/6 (454.2 s) under concurrent browser load. Profiles used `mise run dev:test --profile <profile> --fixture --no-agent-credentials --no-host-seed --agent-platforms codex --headless` and were stopped and reset.

## Full-file repetition (2026-12-16, review follow-up)

The Multi Review asked for the whole owning file, unfiltered, rather than the
title-filtered runs above.

- **Command:** `ORKESTRATOR_AGENT_TEST_PROFILE=qa-design-2a31ba7a-full ORKESTRATOR_AGENT_TEST_RUN_ID=qa-design-2a31ba7a-full-final mise run test:logged -- --name design-full-final -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/design-canvas.spec.ts --repeat-each=2 --workers=1 --retries=0`, at commit `9fb17a07a` on Linux. The profile was disposable and credential-free, started with `mise run dev:test --profile qa-design-2a31ba7a-full --fixture --no-agent-credentials --no-host-seed --agent-platforms codex --headless` and `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Other agents' work was running on the host (load average 6.0 at the start and 5.5 at the end).
- **Result:** 12 passed and 2 failed out of 14 executions (7.6 min). Every test ran twice in file order. Both runs of the gateway, guided brief, shortcut, rename, quota recovery and unsent-draft tests passed, including the draft test that runs after quota recovery in the same profile.
- **Unrelated failure:** both runs of `an image brief drains after enqueue acknowledgement and fallback failure while inactive` failed at its first poll (`tabDispatches` expected 1, received 0). The test also failed 1 of 1 run alone, so this is not a flake. Since #2828 the backend enqueues the brief, and the renderer request this test intercepts is never sent. The failure's invoke-order attachment shows `design_launch` and no `enqueue_prompt_queue_message` or `dispatch_native_agent_intent`. It was tracked as to-do 8387 (retired; `git show 3f2764db5a:docs/todo/design-canvas/8387-inactive-image-brief-test-predates-backend-launch.md`), whose fix rewrote the test against `design_launch`, and it is the baseline image-brief failure recorded under Resolution above.
- **Tracing:** a probe that turned traces back on for the lighter journeys found that none of them fits under the sanitizer limit. The image brief alone (two page loads) produced a trace over 64 MiB in three runs, including one with `snapshots`, `screenshots` and `sources` all off. Each of those runs also added a teardown `ArtifactBoundError`. Playwright refuses `trace` inside a `describe` block (it forces a new worker), so the spec keeps `trace: "off"` for the whole file. When a test fails, the spec attaches a content-free `invoke-order` log (command names and timings) instead.

## Recurrence and resolution (2026-12-29): brief matched twice after the reload

Reopened and resolved in one change. The recurrence check on base `377ca41c7`
answered "resolved, and the base contains its fix": a real recurrence of the
case, though with a new cause.

- **Failure:** Linux host A (x64, 16 cores), commit `c99f117b8`, a branch
  that changes no design, transcript or renderer code. The check before a merge
  ran `mise run test:agent:browser:isolated` (three shards, one worker each).
  `a guided design keeps the brief in its transcript across reload` failed after
  19 s at `e2e/agent-testing/design-canvas.spec.ts:389`, the brief's check after
  the reload: `strict mode violation … resolved to 2 elements`, a
  `<p class="sr-only">` and a `<p>`, both inside the transcript. Neither is the
  panel title of [10213](10213-design-brief-matches-agent-panel-title.md), and
  the test was nowhere near the 120 s budget of the 2026-12-16 resolution.
- **Root cause:** since `d2afc5120` (#2905, 2026-12-19) a transcript shows its
  saved rows while the session reconnects. Those rows are locked (`inert`), and
  `TranscriptRow` in `apps/web/src/components/chat/VirtualizedMessageList.tsx`
  puts a screen-reader copy of the text beside each one. The brief is therefore
  in the transcript twice until the live rows arrive, and a strict locator fails
  at once instead of waiting. The app behaves as designed; the test's lookup
  was ambiguous.
- **Fix:** `liveMessageText` in the spec finds the text only in a message that is
  not locked, so the check waits for the reconnected conversation. A saved row
  alone does not satisfy it. The image brief test's lookup had the same flaw and
  uses the same helper. No assertion, timeout, skip or app code changed.
- **Reproduced:** yes. Holding `adopt_native_agent_session` back for 5 s after the
  reload gave the recorded violation on the first run. With the fix and the
  same delay, the helper matched nothing while the saved rows showed, then the
  test passed.
- **Stress:** at `e76c500dc`, on a `--headless --fixture --no-agent-credentials
  --no-host-seed --agent-platforms codex` profile, with other work on the host,
  `mise run test:logged -- --name design5 -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts design-canvas.spec.ts -g "a guided design keeps" --repeat-each=5 --workers=1`
  passed 5 of 5 in 13 to 22 s each (load average 9 at the start, 22 at the end),
  and the whole owning file passed 7 of 7 (load average 23 at the end).
- **Isolated suite:** at `a0c83fd28`, which changes only the other spec's budget,
  `mise run test:logged -- --name isolated2 -- mise run test:agent:browser:isolated`
  passed (99 passed, 159 skipped, three shards, one worker each; load average 25
  to 76). This case took 11.4 s. An earlier run at `e76c500dc` reached its
  25-minute limit at a load above 100 before it started this case.
