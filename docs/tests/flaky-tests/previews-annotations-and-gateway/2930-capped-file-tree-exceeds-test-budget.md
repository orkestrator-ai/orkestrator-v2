# Capped file-tree browser journey runs at its 120 s test budget

- **ID:** 2930
- **Status:** resolved
- **Date observed:** 2026-11-02
- **Test:** `capped file tree loads subtrees, retries failures and refreshes across inactive views and reload`
- **File:** `e2e/agent-testing/browser-gateway.spec.ts:751`
- **Revision:** environment-terminology branch `rename-environment-kinds-fbee095fc40a-r1` (`9940fb04a`, then `619c7476d`), and detached `origin/main` at `d7cdfaa8b`. The branch changes no file-tree, gateway or e2e code.
- **Original command:** `mise run test:agent:browser:isolated` (review preparation), a Mac (macOS), worktree on an external volume.
- **Failure:** `Test timeout of 120000ms exceeded`, at a different step each time: `cap-source.ts` visibility at line 900 (branch, preparation); expanding `build` at line 838 via line 892 (main, isolated suite).
- **Reruns, the case alone** (`ORKESTRATOR_AGENT_TEST_PROFILE=<profile> mise run test:logged -- --name <name> -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts -g "capped file tree"`, three times each against fresh `--fixture --no-agent-credentials` profiles):
  - Branch (`ek-filetree-br`): passed in 123.3 s; timed out in 127.2 s (line 898, `inactive.o`); timed out in 126.4 s (line 895, the cap notice).
  - `origin/main` (`ek-filetree-main`): timed out in 127.8 s (line 897); failed in 121.2 s (line 838, `build` not visible); passed in 119.3 s.
- **Assessment:** intermittent on both branch and target branch by the registry's rule, with the same one-in-three pass rate. Passing runs take 119–123 s against the config's 120 s `timeout`, so the journey (5,100 files written into the worktree, two reloads, a viewport change) consumes the whole budget on this host, and whichever step is running when the budget expires reports the failure. No implementation, assertion, timeout or skip changed.
- **Evidence:** per-run `results.json` copies under `output/agent-testing/env-kinds-review-fix/filetree/` in the terminology worktree (git-ignored).
- **Recurrence, a 16-core x64 Linux machine, 2026-11-03,** on the branch for to-do [2181](../../../todo/cross-cutting/2181-dev-test-electron-opens-on-the-linux-desktop.md), based on `main` at `4d9ff8690`, against a `dev:test --headless` profile with one worker. It failed in the whole file (`bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/browser-gateway.spec.ts --workers=1`; 12 passed, 11 skipped, 2 failed) and again alone (`-g "capped file tree"` with one other case), both with a new symptom: `Could not load folder.` not visible within the assertion's 5 s at line 864, not the 120 s test timeout. Alone it then passed once on a control profile with only `--ozone-platform=headless`, and three of three with `--repeat-each=3` at about 83 s each on a profile with the full headless switches. The switches therefore do not explain it. The passing runs did not press the 120 s budget on this host, so the budget is not the whole story. Load average was about 7 at the control run; it was not recorded at the two failures.
- **Root cause and fix, 2026-11-04.** Two budgets were too small for this journey. The 120 s test budget is the original symptom: passing runs on the Mac took 119–123 s. The 5 s assertion is the symptom on the Linux host. In the failed isolated run at `b16b51da1`, the first `folder.load-failed` was logged 95 ms after that assertion began, but the page's next one was logged 17.5 s after its 500 response, 4 ms after the assertion failed, with the failure snapshot showing `Loading folder…`. The assertion itself took 17.7 s rather than 5 s, which is consistent with a stalled renderer (the page showed host CPU at 100%), so its last check came before the page had handled a response it had already received. The fix gives this case a 240 s test budget and 30 s for each tree assertion once the rows exist. No assertion was removed. What the page was doing during the stall was not investigated.
- **Verification.** `-g "capped file tree" --repeat-each=3 --workers=1` on a `--headless --fixture` profile on a 16-core x64 Linux machine passed 3 of 3 at 81–84 s. It was not rerun on the Mac; reopen this if it recurs there inside the new budget.
- **Recurrence, a 16-core x64 Linux machine, 2026-11-06.** Run 6 of the to-do 4222 task 3 qualification (isolated suite, one worker, load average about 60 while a component suite ran beside it, with Docker network churn) failed this case after 146 s at the 30 s wait for the `hidden.o` row (line 975). Its trace has no `net::ERR_NETWORK_CHANGED`. It passed in the other six full runs that night (runs 1, 3 to 5 and 7; in run 2 its page lost its modules to churn before the fix). Not rerun alone; the host was far busier than in the 2026-11-04 verification, so this is the same load sensitivity rather than a new cause.
- **Recurrence, a 16-core x64 Linux machine, 2026-11-13 (reopened).** Base `17d28238c` (contains fix `d3479c9e84`; `mise run flaky:recurrence` said reopen), branch `remove-dead-bridge-be98778b92d1-r1`, which changes no file-tree code. It edits one other test in this spec (line 621 calls `changes_refresh`). Two `mise run test:agent:browser:isolated` runs failed this case, each at a different step. In review preparation at `1a4d2f06a`, `fresh.o` was not visible within 30 s at line 977 (the run was then killed at 88 of 185). At `98ff78d0f`, at load about 40 to 90, it hit the 240 s test budget at line 923: the startup "Checking Docker availability..." overlay of `App.tsx` intercepted the projects-drawer click, while the page showed a machine copy saved three minutes earlier, still refreshing. That run finished 54 passed, 2 failed and 129 skipped; its 240 s trace also exceeded the artifact sanitizer's 64 MiB limit at teardown. Against a fresh `--fixture --headless --no-agent-credentials --no-host-seed --agent-platforms codex` profile at load about 7, `bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/browser-gateway.spec.ts:845 --workers=1` passed, twice (2.1 min the second time). The stalls track host load and backend responsiveness. The cause was not found.

## Triage note (2026-11-15)

Not changed. Recorded failure: capped-tree waits already given larger budgets on 2026-11-04. The specs run through `e2e/preview/playwright.preview.config.ts` or `e2e/agent-testing/playwright.browser.config.ts`, which this pass did not change (shared configs; a global assertion budget could loosen latency rules like the banner delay). Not run. Stays `open`.

## Observation on 2026-12-03

The release credential branch at `c382f2e19`, based on `2dda27466a`, reproduced
the timeout in `e2e/agent-testing/browser-gateway.spec.ts:851`. The recurrence
check found the case open and the earlier fix in the base.

- With `ORKESTRATOR_AGENT_TEST_PROFILE=credential-attention-r1` and matching
  run ID, `mise run test:logged -- --name findings-browser-smoke -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts browser-gateway.spec.ts backend-owned-state.spec.ts`
  ran with one worker. It reported 15 passed, 10 skipped, and this failure.
  The 240 s budget expired while `retry.focus()` at line 973 retried a detached
  Retry button. Playwright recorded 260.5 s including cleanup.
- With `ORKESTRATOR_AGENT_TEST_PROFILE=credential-attention-r1-final` and run
  ID `credential-attention-r1-tree-rerun`, `mise run test:logged -- --name findings-file-tree-rerun -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts browser-gateway.spec.ts --grep 'capped file tree loads subtrees'`
  ran the case by itself with one worker. The 240 s budget expired at the
  `hidden.o` visibility assertion on line 976 after pressing Enter. Playwright
  recorded 260.8 s including cleanup. This attempt did not establish a
  passing isolated run.

Both teardown runs rejected the trace at the 64 MiB sanitization bound. The
command logs are in `/tmp/orkestrator-test-run.8N0BiR` and
`/tmp/orkestrator-test-run.fwEKkl`. The branch changed no file-tree code.
The failure moved between two steps of the same retry workflow, and the cause
of the stall remains unconfirmed.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in seven commits after the 2026-11-02 observation; the latest recurrence (2026-12-03) is on a base that contains all of them.
- **Tried:** Not run in this sweep: it needs a real-stack `dev:test` profile, and its last two runs exceeded the 240 s budget.
- **Needed, from the 2026-12-03 note:** why the Retry button detached and why `hidden.o` stayed hidden after Enter, with a trace small enough to stay under the 64 MiB sanitization bound (for example tracing only this case).

## Recurrence on 2026-12-13

On macOS, `verify-codex-persistence-e57421abb049` based on
`b509c4a92b968b8d2cccad497135cf4f86c97d93`, the test
`capped file tree loads subtrees, retries failures and refreshes across inactive views and reload`
in `e2e/agent-testing/browser-gateway.spec.ts:851` exhausted 240,000 ms at
`retry.focus()` (line 973, "Retry loading build/.turbo"). The runner also
reported a trace larger than the 64 MiB sanitization limit. The run had
14 passes, 10 skips and one failure in 14.9 minutes. The other suites were
running concurrently. Load may have delayed the retry, but the cause is unconfirmed.

Both runs used the credential-free `codex-effort-e57421ab` fixture profile.
After a profile restart, the isolated rerun passed in 110.4 s. The commands were

```sh
mise run test:logged -- --name smoke --show-output -- env ORKESTRATOR_AGENT_TEST_PROFILE=codex-effort-e57421ab ORKESTRATOR_AGENT_TEST_RUN_ID=codex-effort-e57421ab bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts browser-gateway.spec.ts --workers=1
mise run test:logged -- --name treeretry --show-output -- env ORKESTRATOR_AGENT_TEST_PROFILE=codex-effort-e57421ab ORKESTRATOR_AGENT_TEST_RUN_ID=codex-effort-e57421ab-tree bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts browser-gateway.spec.ts --grep 'capped file tree loads subtrees' --workers=1
```

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Reproduced three times with one worker and a credential-free Codex fixture. No tree assertions or timeouts changed.

- `ORKESTRATOR_AGENT_TEST_PROFILE=flake-f848 ORKESTRATOR_AGENT_TEST_RUN_ID=f848-gw mise run test:logged -- --name gw --show-output -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts browser-gateway.spec.ts terminal-size-ownership.spec.ts --workers=1 --grep 'host picker creates|capped file tree|persisted diff baselines|the client the user last'` missed the truncated-folder message after expanding build (30 s). Two passed, three failed. Log `/tmp/orkestrator-test-run.uRRd4H/gw.log.gz`.
- `ORKESTRATOR_AGENT_TEST_PROFILE=flake-f848 ORKESTRATOR_AGENT_TEST_RUN_ID=f848-tree mise run test:logged -- --name gw --show-output -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts browser-gateway.spec.ts --workers=1 --grep 'capped file tree'` failed alone (0/1, 250.8 s), waiting 30 s for Could not load folder. Both traced runs also exceeded the 64 MiB sanitizer bound. Log `/tmp/orkestrator-test-run.MDq5v5/gw.log.gz`.
- Diagnostic only, `ORKESTRATOR_AGENT_TEST_PROFILE=flake-f848 ORKESTRATOR_AGENT_TEST_RUN_ID=f848-diagnostic mise run test:logged -- --name gw --show-output -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts browser-gateway.spec.ts --workers=1 --grep 'capped file tree' --trace=off` failed alone (0/1, 251.9 s). The error message appeared, then the 240 s test deadline expired at retry.focus(), line 966. Log `/tmp/orkestrator-test-run.xrcBas/gw.log.gz`.

Trace overhead alone cannot account for this. The three failures span rendering the 5,100-file fixture and handling the injected response. Need bounded renderer timings for the tree commit and Retry button attachment versus Playwright role lookup, with host load controlled. Reducing the fixture below the 5,000-node cap would lose the behavior under test.

## Recurrence on 2026-12-26

Linux, base `d3980183a`, branch
`targeted-test-selection-20ceba31e09f-r1`, which changes no file-tree, renderer
or gateway code. The Test step of a build ran
`mise run test:agent:browser:isolated` with one worker three times, at
`9b6cc4d5c`, `751441eeb` and `d9149a7e6`. Each time `Could not load folder.` was
not visible within 30 s at `e2e/agent-testing/browser-gateway.spec.ts:964`, the
symptom of the 2026-12-16 sweep, which also saw it with the case run alone. The
page showed host CPU at 77% in the first run and 67% in the third. The case was
not rerun alone, so these occurrences have no passing isolated run. On this host
the failure now looks steady rather than intermittent.

## Recurrence on 2026-12-29

Linux, base `c18ccd245`, branch `lost-turn-error-e78634de9bea-r1` at
`967eb9622`, which changes no file-tree, renderer or gateway code. The Test step
of a build ran `mise run test:agent:browser:isolated` once, with its three parts
side by side. `Could not load folder.` was not visible within 30 s at
`e2e/agent-testing/browser-gateway.spec.ts:969`, the symptom of 2026-12-26 on
the same host. The page showed host CPU at 79%, and its `.turbo` folder already
listed `hidden.o` instead of the injected error. The case was not rerun alone.

A second build that day, base `dd53e5cd7`, branch
`lost-turn-error-675c4304a228-r1` at `9701a2e98`, changes no file-tree, renderer
or gateway code either. Its Test step ran the same command once and failed at the
same line with the same symptom: `.turbo` listed `hidden.o` and no error. The page
showed host CPU at 58%. The case was not rerun alone.

## Second recurrence on 2026-12-29

macOS, base `dd53e5cd7e`, branch `claude-tab-error-6845c625a4b4-r1` at
`43ed87e1e8`, which changes no file-tree or gateway code. The Test step of a
build ran `mise run test:agent:browser:isolated` once, with its three parts side
by side. The error message appeared, then the 240 s budget expired at
`retry.focus()`, `e2e/agent-testing/browser-gateway.spec.ts:971`, after the
Retry button was detached: the step of 2026-12-03 and 2026-12-13. At the end the
page's `.turbo` folder listed `hidden.o` instead of the injected error, as in
the Linux run of the same day, so a read the test does not intercept may have
filled the folder before the test pressed Retry (not confirmed). The trace
again exceeded the 64 MiB sanitizer limit. The case was not rerun alone.

## Third recurrence on 2026-12-29

Linux, base `eedb54fee`, branch `agent-stop-reason-a33ab1c96c6f-r1`
at `0a9644c39`, which changes no file-tree, files-panel or gateway code. The
Test step of a build ran `mise run test:agent:browser:isolated` once.
`Could not load folder.` appeared, then the 240 s budget expired at
`retry.focus()` (`e2e/agent-testing/browser-gateway.spec.ts:971`), the symptom
of 2026-12-03 and 2026-12-13. In the failure snapshot the Retry button was gone:
`.turbo` already listed `hidden.o` although the test was still answering its
own subtree reads with an error, as in the first recurrence of this date. The
page showed host CPU at 83%, and the trace exceeded the 64 MiB sanitizer bound.
The case was not rerun alone.

## Fourth recurrence on 2026-12-29

Linux (the host of the first), base `5dc320918`, branch `failed-turn-test-9bc7ab686043-r1` at
`cddb3dbdf`, which changes only another live spec, a sidebar helper this spec
does not import, and documents. The Test step of a build ran
`mise run test:agent:browser:isolated` once, with its three parts side by side.
`Could not load folder.` was not visible within 30 s at
`e2e/agent-testing/browser-gateway.spec.ts:969`, the symptom of the first
recurrence of this date. In the failure snapshot `.turbo` already listed
`hidden.o` instead of the injected error, and the page showed host CPU at 100%.
The trace exceeded the 64 MiB sanitizer bound. The case was not rerun alone.

## Fifth recurrence on 2026-12-29, with a cause for the Retry symptom

Linux, base `b32f25617`, commit `5278908c8`, a branch that changes only
the isolated suites' launcher, its test and docs. The Test step of a build ran
`mise run test:agent:browser:isolated` (three shards, one worker each). This case
hit its 240 s budget at `retry.focus()`, `e2e/agent-testing/browser-gateway.spec.ts:971`,
the symptom of 2026-12-03, 2026-12-13 and the third run of 2026-12-16. The
recurrence check says open. The trace again exceeded the 64 MiB sanitizer limit.
The case was not rerun alone.

- **Evidence:** the assertion before it had seen `Could not load folder.`, but the
  page snapshot at the timeout shows `.turbo` expanded with `hidden.o` listed and
  no Retry button. The test was still failing every `get_local_file_subtree` read
  of that folder, so the contents came another way.
- **Cause, from the code:** the Files panel's poll (`FILES_PANEL_POLL_INTERVAL_MS`,
  5 s) reads failed folders too (`filesPanelPollDirectories` in
  `apps/web/src/lib/files-panel-poll.ts`), inside one `get_files_panel_snapshot`
  request. The test does not intercept that command. The poll loads the folder and
  removes the Retry button for good, so the test must focus it and press Enter
  before the next poll. A page slowed by 5,100 rows can miss that. The app is
  right to recover by itself; the test's simulated failure is incomplete.
- **Not explained:** the runs where `Could not load folder.` never appeared. The
  same poll may have won earlier, but that was not checked.
- **Next step:** keep the folder failing in the poll as well while the test wants
  a failure (for example by answering `get_files_panel_snapshot` with the folder
  in `failedDirectories`), then let both succeed before pressing Enter. Reproduce
  it first by delaying the focus by more than 5 s. Not tried here.

## Sixth recurrence on 2026-12-29

Linux, base `377ca41c7`, commit `c99f117b8`, the branch of the fifth.
The check before the merge ran `mise run test:agent:browser:isolated` (three
shards, one worker each). `Could not load folder.` was not visible within 30 s
at `e2e/agent-testing/browser-gateway.spec.ts:969`. In the failure snapshot
`.turbo` already listed `hidden.o`. The recurrence check says open. An earlier
run of the suite that evening in the same worktree failed at the same line. The
case was not rerun alone on that commit.

## Resolution (2026-12-29)

- **Root cause:** the test failed only one of the panel's two ways to read a
  folder. Since `9689a1d0b` (#2781, 2026-12-12) the 5 s poll is one
  `get_files_panel_snapshot` request that also re-reads failed folders
  (`filesPanelPollDirectories` in `apps/web/src/lib/files-panel-poll.ts`). The
  test intercepted `get_local_file_subtree` alone, so the first poll after the
  simulated failure loaded `build/.turbo` and removed the error and its Retry
  button for good. The app is right to recover; the simulation was incomplete.
- **One cause, two symptoms.** The error stays on the page only until the next
  poll, at most about 5 s. In a probe it was in the page for 5.5 s, and
  Playwright first saw it 3.7 s after it appeared. A page or host slower than
  that sees no error at all (`Could not load folder.` missing); one slightly
  faster sees the error and then finds no Retry button (`retry.focus()` until
  the budget ends).
- **Fix:** in `e2e/agent-testing/browser-gateway.spec.ts` the poll's answer now
  reports the folder in `failedDirectories`, as the backend does for a folder it
  cannot read, until the read that Retry starts reaches the gateway. The poll
  therefore cannot load the folder in Retry's place, and `hidden.o` can appear
  only because Retry worked. No assertion, skip or app code changed.
- **A second cause, the whole budget (2026-12-29).** With that fix, the isolated
  suite at `e76c500dc` still failed this case, at the 240 s test budget with no
  action or assertion named. Its screenshot shows the last phase: the phone
  layout after the final reload, with `fresh.o` and `inactive.o` listed, so the
  error and Retry steps had passed. Other work on the host held the load average
  between 54 and 131 around that time, and the same part of the suite then ran
  out of its own 25 minutes. Timing each step at a load of 60 to 137 gave passing runs of 231.3 s, and 213.2 s with tracing
  off. The time goes to the page rendering the 5,100 rows again after each step
  (for example 24 to 32 s to show the reopened `build`, 14 to 16 s for the
  viewport change), not to one stalled step. Fewer rows would no longer exceed
  the cap under test. So the budget is now 360 s, as a hang watchdog above the
  measured time; each wait keeps its own 30 s limit.
- **Reproduced:** yes, both symptoms on the unfixed test, one run each. With 7 s
  added before `retry.focus()`, the poll's answer removed the button and the
  focus timed out. With 7 s added before the error check, `Could not load
  folder.` was missing for the whole 30 s and the snapshot showed `.turbo` with
  `hidden.o`. With the fix and 12 s added before `retry.focus()`, more
  than two poll intervals, the case passed (150.8 s).
- **Stress:** at `e76c500dc`, on a `--headless --fixture --no-agent-credentials
  --no-host-seed --agent-platforms codex` profile, with other work on the host,
  `mise run test:logged -- --name files5 -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts browser-gateway.spec.ts -g "capped file tree" --repeat-each=5 --workers=1`
  passed 5 of 5 in 149 to 175 s each (load average 9 at the start, 12 at the
  end). The whole owning file passed on a second profile (15 passed, 10 skipped;
  this case took 185.7 s; load average 37 at the end).
- **Isolated suite:** at `a0c83fd28`, which adds the 360 s budget,
  `mise run test:logged -- --name isolated2 -- mise run test:agent:browser:isolated`
  passed (99 passed, 159 skipped, three shards, one worker each; load average 25
  to 76). This case took 205.5 s.
- **Not explained by this cause:** the failures on bases before `9689a1d0b`, when the
  poll used separate reads that the test did intercept: `hidden.o` or `fresh.o`
  missing after 30 s (2026-11-06, 2026-11-13, 2026-12-03), the Docker-check
  overlay (2026-11-13) and the detached Retry button of 2026-12-03. Nor
  does it explain the one run of 2026-12-16 that missed the truncated-folder
  message after expanding `build`, a step before the simulated failure. At a load
  above 100 one 30 s wait came within a second of its limit, so a slower host can
  still fail this case at a single step.

## Recurrence and resolution (2026-12-30), the Docker dialog in the phone layout

- **Observed:** `mise run test:agent:browser:isolated` (three shards, one worker
  each) at `3ea61483e`, base `79769d4c8`, which contains the fixes above, on a
  host whose user may not use the Docker socket. The case failed after 204.8 s:
  after the last reload, in the phone layout, neither `Expand project origin` nor
  the environment's row was visible within 30 s. The page snapshot shows the
  projects drawer closed. The trace again exceeded the sanitizer's 64 MiB limit.
  The case was not rerun alone.
- **Root cause:** a third one, in the test. Without Docker access the app opens a
  dialog on every load, once its Docker check answers. `openFiles` waits until
  the button of the projects drawer is visible and then asks `isVisible()`
  whether to click it. A dialog that opens between the two hides the button from
  role queries, so the test never opened the drawer. The next wait dismissed the
  dialog and then looked for a row that only the drawer shows.
- **Fix:** both reloads of the case now go through `watchDockerCheck`
  (`e2e/agent-testing/docker-startup-dialog.ts`), which waits for the app's Docker
  answer and for the dialog to be gone before the sidebar is read. No assertion or
  time limit changed.
- **Reproduced:** yes, with a temporary spec that ran the same reload and the same
  drawer steps, without the 5,100 files, on an isolated profile on that host. With
  3 s added between the wait and `isVisible()`, the old steps failed 3 of 3 with
  the drawer closed, and the steps with `watchDockerCheck` passed 3 of 3. Without
  the pause the old steps passed 5 of 5. Dismissing the dialog over an open drawer
  left the drawer open, so that is not the cause.
- **Stress:** none. The whole case was not run with this fix when it was written.

## Recurrence on 2026-12-30, measured (reopened)

**These measurements are of older code.** Every run in this section used a base
without #3129 (`71df45594`, merged 2026-12-31), which draws only the file rows
near the view (`apps/web/src/components/files-panel/FileTreeList.tsx`). The last
section has the later failures and why the case is resolved.

A shared Linux host (x86_64, 16 cores), base `8bc654a5b`, which contains the
fixes above.

- **Observed:** `mise run test:agent:browser:isolated` in a build's Test step at
  `4eea8dfbe`: `fresh.o` was not visible within 30 s after the rename. Both
  `build` and `.turbo` still said "Loading folder…", and `hidden.o` was listed.
- **Alone:** `-g "capped file tree" --repeat-each=5` on two `--headless --fixture`
  profiles side by side, load average 40 to 100: 9 of 10 passed. The failure was
  `inactive.o` not visible within 30 s, after `build` was closed and opened again.
- **Cause of that one, from its trace:** the page, not the backend. The backend
  answered every read in that stretch within 23 ms, apart from one group of four
  that took 0.35 s. After the answer for `build` the page needed 23.4 s before it
  asked for `.turbo`. It had that answer, with `inactive.o`, 4 ms later and still
  did not show the row in the 6.6 s that were left. The recorded failure looks
  the same but has no trace, so it is only likely to be this.
- **What the page spends it on**, measured in the page at a load average of about
  90, with 10,055 buttons in the document: opening the folder again and showing the
  nested row took 7.9 and 8.7 s by itself, and 18.8 and 20.8 s while Playwright
  looked for a button by its role, as each wait of the test does. One such lookup
  took 6.6 s on average. The test's tracing adds to that.
- **Not a case for a longer wait.** The app built a row for every file, visible or
  not. Drawing only the visible rows should shorten both parts; #3129 now does
  that, and its effect on this case has not been measured. Finding rows inside
  the panel by something cheaper than a role lookup over the whole page would
  shorten the second.
- **Not changed here:** the spec was out of bounds for this work, and the tree's
  rendering was a change of its own, made separately in #3129.
- **Repeated later the same day:** the same command on two profiles side by side,
  load average 55 to 97. 9 of 10 passed at `ea7848b39` and 9 of 10 at `20b7bdc9b`
  (base `fdc1f5c3e`). One failure was `build` itself: a single role lookup did not
  return within 30 s (`Received: undefined`). The other was `fresh.o`, with both
  folders at "Loading folder…" and `hidden.o` still listed, as in the recorded
  failure. Its trace was over the sanitizer's 64 MiB limit and was not kept.

## Recurrence on 2026-12-31 (reopened)

Linux, base `9459fc71d`, branch `webkit-fold-timeout-f6ec3c6ba436-r1` at `fec8608d4`,
which changes only a component browser spec, two helpers this spec does not
import, and documents. The recurrence check says the base contains the fix, so
this is a real recurrence. The Test step of a build ran
`mise run test:agent:browser:isolated` once (three shards, one worker each).
The case failed after 78.9 s, so not on its time budget: `cap-source.ts` was not
visible within 30 s at `e2e/agent-testing/browser-gateway.spec.ts:1042`, the last
assertion, in the phone layout after the final reload.

- **Seen in the failure snapshot:** `build` and `.turbo` were expanded with
  `fresh.o` and `inactive.o` listed. `src` was expanded too, but its list was
  empty, with no error and no loading text.
- **Not known:** why the list stayed empty. The causes above concern
  `build/.turbo` and the projects drawer, not this folder. The trace again
  exceeded the 64 MiB sanitizer limit. The case was not rerun alone.

## Second recurrence on 2026-12-31, the same empty `src`

Linux, base `f6c3deff8`, branch `webkit-scroll-jump-4208da2ad5c4-r1` at
`293e8348c`, which changes only the transcript scroll controller and its helpers,
two component browser specs with a helper, and documents. The Test step of a build
ran `mise run test:agent:browser:isolated` once (three shards, one worker each):
50, 36 and 12 cases passed and this one failed, at the same last assertion
(`e2e/agent-testing/browser-gateway.spec.ts:1042`) with the same message.

- **Seen in the failure snapshot:** the same state as above. `build` and `.turbo`
  were expanded with `fresh.o` and `inactive.o` listed, and `src` was expanded
  with an empty list, no error and no loading text. The open tab was a terminal
  and no transcript was on the page.
- **Not caused by that branch:** no file panel component, nor `useFilesPanel`,
  imports the changed scroll modules, and the earlier recurrence shows the same
  state without them.
- **Not known at the time:** why the list stayed empty; the last section has the
  cause. The trace again exceeded the 64 MiB sanitizer limit, which
  the run also reported as an error outside any test. The case was not rerun alone.

## Third recurrence on 2026-12-31

Linux, base `a28917561`, branch `test-process-cleanup-da2de7ceb3c5-r1` at
`19da061c7`, which changes only tests outside `e2e/`, their helpers, a Docker
smoke script and documents. `mise run flaky:recurrence` said the base contains
the fixes above and to reopen the case.

- **Observed:** the Test step of a build ran `mise run test:agent:browser:isolated`
  once (three shards, one worker each). `cap-source.ts` was not visible within
  30 s at `e2e/agent-testing/browser-gateway.spec.ts:1042`, the last assertion,
  in the phone layout after the final reload. The error and Retry steps had
  passed. That shard then ran out of its own 25 minutes with 57 of 60 cases
  started.
- **Evidence:** the page snapshot shows `src` expanded with an empty list, while
  `.turbo` lists `fresh.o` and `inactive.o`. The screenshot shows
  `Could not load folder.` with a Retry button on both `build` and `.turbo`, so
  reads that the test no longer fails on purpose were failing by then. Pages of
  the shard beside it showed host CPU at 96 to 99% earlier in the run.
- **Not known:** why those reads failed. The case was not rerun alone.

## Fourth recurrence on 2026-12-31

Linux, the host and branch of the third, at `24846cacc`, which merges `main` at
`6dfe89849` and still changes no file-tree, renderer, gateway or `e2e/` code.

- **Observed:** the Test step ran `mise run test:agent:browser:isolated` once
  (three shards, one worker each). `cap-source.ts` was again not visible within
  30 s at `e2e/agent-testing/browser-gateway.spec.ts:1042`, the last assertion.
  This time the shard finished (50 passed, 9 skipped, this case failed). The
  trace exceeded the sanitizer's 64 MiB limit.
- **Evidence:** the page snapshot shows `src` expanded with an empty list, and
  `fresh.o` and `inactive.o` listed, as in the earlier runs of this date. A page
  of the shard beside it showed host CPU at 98%. Four runs on three branches
  have now stopped at this one step, so it looks like one cause of its own rather
  than load hitting a random step.
- **Not known:** why the list of `src` stays empty after the reload. The case was
  not rerun alone.

## Fifth and sixth recurrence on 2026-12-31

Linux, the same host and branch, at `5ab8a5cd8` and `5c7782f5a`. Of the files
this case loads, the branch still changes none.

- **Observed:** the Test step ran `mise run test:agent:browser:isolated` once at
  each commit. Both times the case stopped at the same last assertion,
  `browser-gateway.spec.ts:1042`, and the trace exceeded the sanitizer's limit.
- **Evidence (`5c7782f5a`):** the page snapshot again shows `src` expanded with an
  empty list. The screenshot shows `Loading folder…` on both `build` and
  `.turbo`, above rows that were already listed, so folder reads had not
  been answered by then. In the third recurrence the same two folders showed
  `Could not load folder.`
- **Not known:** why those reads are slow or fail after the last reload. The case was
  not rerun alone.

## Seventh recurrence on 2026-12-31, the same empty `src`

Linux, base `a5d1ed3e8`, branch `recovery-copies-error-86b4fff9609b-r1` at
`23c55d280`, which changes the recovery copies section of Environment settings,
its tests and the container rebuild spec, but no file-tree, files-panel or
gateway code. The recurrence check says open. The Test step ran
`mise run test:agent:browser:isolated` once (three shards, one worker each).
The case failed after 57.4 s at the same line as above
(`e2e/agent-testing/browser-gateway.spec.ts:1042`): `cap-source.ts` was not
visible within 30 s in the phone layout after the final reload.

- **Seen in the failure snapshot:** the same page as in the first recurrence of
  this date. `src` was expanded with an empty list, and `build` and `.turbo` listed
  `fresh.o` and `inactive.o`.
- **Not known at the time:** the cause; the next section has it. The trace again
  exceeded the 64 MiB sanitizer limit, and the case was not rerun alone.

## Recurrence and resolution (2026-12-31), `src` open but out of view

- **Answers the recurrences of this date above:** same assertion, same layout, and
  every base contains the change named below and not the fix. It does not explain
  the failed or unanswered reads of `build` and `.turbo` seen in the third and
  sixth; the wait for `cap-source.ts` fails without them.
- **Observed:** on `main` at `45a9b88dc` the case failed on every run, also
  alone: after the last reload, at phone width, `cap-source.ts` was not visible
  within 30 s. This was a steady failure, not a flake.
- **Root cause:** in the test. Since `71df45594` (#3129) the file tree draws only
  the rows near the view. After the reload `build` (5,000 rows) and `src` are
  still open. The test's `expandFolder("src")` saw an open folder and did
  nothing, so `src` stayed far below the view and its contents were not drawn.
- **Fix:** `expandFolder` in `e2e/agent-testing/browser-gateway.spec.ts` focuses
  the folder before it checks whether it is open. Focus scrolls to the folder, as
  a person would. No app code, assertion or time limit changed.
- **Reproduced:** yes, on one isolated profile with one worker. The old helper
  failed at that wait and the new one passed. With the new helper and an app
  temporarily changed not to draw the contents of `src` at phone width, the case
  still failed at the same wait.
- **Stress:** `mise run test:logged -- --name repeat3 -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts browser-gateway.spec.ts -g "capped file tree" --workers=1 --repeat-each=3`
  passed 3 of 3 in 95 s (load average 44 to 62).
