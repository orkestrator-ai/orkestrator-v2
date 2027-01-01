# a live group crossing the fold threshold folds into its line with no-preference motion

- **ID:** 1012
- **Status:** resolved
- **Date observed:** 2026-10-26
- **Test:** `a live group crossing the fold threshold folds into its line with no-preference motion`
- **File:** `e2e/ToolGroupFold.spec.ts:79`
- **Original command:** `mise run test:browser`, nine browser workers.
- **Failure:** Mobile fold-gap maximum was 80 px instead of at most 2 px at line 147.
- **Suite counts:** 770 passed, three failed, 103 skipped across 876 component cases.
- **Isolated rerun:** `mise run test:logged -- --name browser-tool-fold-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1` passed the complete unchanged owning file (77.9 s).
- **Evidence:** `orkestrator-test-run.pU67Df` below the host temporary directory.
- **Hypothesis:** The post-fold geometry sample can observe an intermediate layout under parallel browser load; the unchanged full owner passes with one worker. Not confirmed; no assertion, timeout or skip changed.

## Recurrence during search review fixes, 2026-10-27

The nine-worker component run reproduced the mobile threshold gap: 57 px
against a 2 px limit. The complete unchanged ToolGroupFold owner then passed
both viewports in a one-worker, four-owner rerun (the combined command failed
in other owners). Aggregate: 790 passed, 103 skipped, five failed; owner batch:
83 passed, 20 skipped, five failed. Exact commands and artifacts are recorded
in [1126](../aggregate-validation-runs/1126-cross-machine-search-validation-workspace-failures.md#review-fix-validation-2026-10-27).
Status remains open; no assertion, timeout, or skip changed.

## Rewind review validation, 2026-10-28

Preparation for the pipeline rewind follow-ups reproduced the mobile gap at
57 px in `mise run test:browser`. The complete unchanged ToolGroupFold owner
passed all 38 cases across both viewports with one worker in a combined
42-case run with AgentLaunchDialog (162.6 s). The two failures in that run
were the previously established native branch suggestion failure (`rel`
instead of `release/2.0`), also recorded in aggregate case 0958.

Command: `ORKESTRATOR_E2E_PORT=24982 mise run test:logged -- --name recorded-browser-failures -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts e2e/ToolGroupFold.spec.ts --workers=1`.
Evidence: `orkestrator-test-run.AJChkk/recorded-browser-failures.log.gz` under
the host temporary directory. No assertion, timeout or skip changed.

## Coordinator PR-tab validation, 2026-10-28

The browser suite on branch `pr-review-process-8b9b35a14ee2-r1` (backend
coordinator prompts and PR commands; no web or fixture code) had a
ToolGroupFold failure. With nine workers and five repetitions at load average
40–86, the merged branch repeated the mobile gap at 57 px, and detached
`origin/main` `4588fa511` repeated it twice at 57 px in ten repetitions (with
0793's line-153 case). Command:
`ORKESTRATOR_E2E_PORT=<free port> bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --repeat-each=10 --workers=9`.
Evidence: `.orkestrator/fix-validation/r2/baseline-toolgroupfold-2.log` and
`branch-toolgroupfold.log` in that checkout. No assertion, timeout or skip
changed.


## Project icon review validation — 2026-10-29

The mobile live-fold case failed in preparation at 57 px against the 2 px limit, then passed in the exact complete browser rerun.
Preparation evidence is `validation-05.stderr.txt` in
`.orkestrator/review-artifacts/review-validation-801e01fe-bc32-4c2d-bbaa-76969f1dcae2/`.

The exact `mise run test:logged -- --name browser -- mise run test:browser`
rerun reported 950 passed, 106 skipped and two failed (418.5 s). Both remaining
failures were the previously established native branch-picker cases, recorded
in [0958](../aggregate-validation-runs/0958-transcript-scroll-review-validation.md).
No assertion, timeout, skip or implementation in this owner changed.
Rerun evidence: `orkestrator-test-run.6s1hQF/browser.log.gz` under the host
temporary directory.

The separate unchanged `AgentLaunchDialog.spec.ts` owner (`native-picker-owner`,
one worker) reported two passed and the same two failed in 22.9 s: `rel`
instead of `release/2.0`. Its log is
`orkestrator-test-run.cjxAtt/native-picker-owner.log.gz`. The separately run
public-site browser suite passed (10.9 s); it was blocked by the chained
component-suite failure in the exact browser command.

## Pipeline validation-history review, 2026-10-30

Preparation's `mise run test:browser` again reported a 57 px mobile fold gap
against a 2 px limit (973 passed, 106 skipped, three failed overall). Evidence:
`.orkestrator/review-artifacts/review-validation-273917ca-9984-4108-8435-62e870238e79/validation-05.stdout.txt`.
The complete unchanged owner passed all 38 cases across both viewports, exit 0
in 100.3 s:

```sh
mise run test:logged -- --name recorded-tool-fold -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1
```

Passing output was removed; the summary remains in
`orkestrator-test-run.YX20cU` below the host temporary directory. No folding
implementation, assertion, timeout or skip changed; the cause is unconfirmed.

## Leaf-check readiness review — 2026-10-30

Preparation repeated the desktop no-preference fold-gap failure at line 147 in
the nine-worker component browser aggregate (971 passed, 106 skipped, seven
failed). The complete unchanged ToolGroupFold owner passed with one worker in
98.0 s:

```sh
ORKESTRATOR_E2E_PORT=1457 mise run test:logged -- --name pr-review-ToolGroupFold-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --output output/playwright/pr-review-ToolGroupFold-owner
```

The exact full browser rerun passed every group-fold case (976 passed, 106
skipped, only the two native branch-picker cases failed), with evidence in
`orkestrator-test-run.VyCqpD/browser.log.gz` under the host temporary directory.
The host still ran other validation during the owner run; the cause remains
unconfirmed. No group implementation, assertion, timeout or skip changed.


## Validation worker review — 2026-10-31

The four-worker browser aggregate passed the fold-threshold cases, but the
complete unchanged one-worker owner subsequently failed mobile with a 9 pixel
gap at line 147 and desktop with a 7 pixel gap at line 122 (both expect at most
2). The owner reported 35 passed and three failed in 166.2 seconds; the third
failure was a mobile live-group-below-reader `scrollend` timeout. Both
waiting-group cases passed (0747). This does not establish a root cause or a
fix. The exact command, concurrent isolated-profile context and retained
artifacts are recorded in the Validation worker review entry in
[0747](0747-tool-group-overflow-follow.md). No assertions or timeouts changed.

## History-loading main merge — 2026-10-31

History-loading main merge on 2026-10-31 repeated fold gaps of 9 px mobile and 15 px desktop; the complete unchanged folding owner passed in the one-worker five-owner rerun (1600).

Exact commands, eight-worker aggregate counts, sequential one-worker results,
failure details and retained evidence are in
[1600](../aggregate-validation-runs/1600-history-loading-main-merge-validation.md).
No owning implementation, assertion, timeout or skip changed between runs.


## Bridge authority review repairs — 2026-11-06

At `451fccdf1`, the nine-worker command
`mise run test:logged -- --name repair-browser -- mise run test:browser`
reported 1,513 passed, 135 skipped and six failed (1,654 cases; 1,225.3 s).
Evidence: host temporary artifact
`orkestrator-test-run.C3ovaT/repair-browser.log.gz`. The browser implementation
and this test are unchanged by the bridge-authority branch.

The mobile no-preference case repeated a 57 px maximum gap against the 2 px
limit at line 147. The complete unchanged owner passed alone (exit 0, 135.0 s):

```sh
mise run test:logged -- --name isolate-fold -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --output output/agent-testing/address-browser-reruns/fold
```

This confirms intermittence; the cause remains unconfirmed. Status stays open.
No assertion, timeout or skip changed.

## Mixed-version CI repair review — 2026-11-10

At `df39c7db3` (base `53340356c`), review preparation's `mise run test:browser`
reported 1,665 passed, 152 skipped and one failed. The desktop no-preference
case had a maximum gap of 8 px at line 122, then 9 px at line 147 on retry,
against the 2 px limit. The branch changes no renderer code, and neither the
spec nor the tool-group implementation changed.

The complete unchanged owner, rerun alone with one worker while a full
`mise run test:full` loaded the host, failed again: gaps of 46 px and 17 px
(desktop and mobile), plus two `scrollend` timeouts. Rerun alone on a quiet
host at `645183531`, it passed (exit 0, 102.6 s):

```sh
NODE_ENV= mise run test:logged -- --name toolgroupfold-alone-quiet -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1
```

This points again to sensitivity to host load. The cause remains unconfirmed,
and the status stays open. No assertion, timeout or skip changed.

## Releases page review repairs — 2026-11-10

Observed 2026-11-10 on `releases-page-b2c7d73cdbc4-r1`, base commit
`53340356c51e6bdb6f86cb6d806575218bbbc6bd`
(`mise run flaky:recurrence -- 1012 --base 53340356c5`: open, record the
recurrence). The branch changes only `apps/web-public` and docs; the review
package's failure triage marked this test `undetermined` with reasons
`known-flaky` and `not-import-traceable`.

Review preparation's `mise run test:browser` (exit 1, 1,219.1 s; 1,664
passed, 152 skipped) failed this case on mobile and desktop with gaps above
2 px. Two complete one-worker owner reruns then also failed it:

```sh
mise run test:logged -- --name toolgroupfold-alone -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1
```

- First rerun, overlapping a `mise run test` run: 31 passed, 7 failed
  (5.9 min). This case failed on mobile (10 px) and desktop (95 px); five
  line-153 `preserves their place` cases timed out or missed their offset.
- Second rerun, after `mise run test` finished: 35 passed, 3 failed
  (3.6 min). This case failed with 5 px on mobile and 9 px on desktop; the
  mobile line-153 `growing below ... with reduce motion` case timed out.

The host load average was about 41 on 16 cores (unrelated agent work) during
both reruns, so the one-worker owner did not get the idle host the earlier
passing reruns had. The cause remains unconfirmed. Status stays open. No
assertion, timeout or skip changed.

## Action-search review repair — 2026-11-10

Preparation for the coordinator action-search branch (`action-search-modal-1162dc5c0a2a-r1`, base `53340356c`, validated at `300105a39`) ran `mise run test:logged -- --name browser -- mise run test:browser`: 5 failed, 5 flaky, 152 skipped, 1656 passed. The branch changes only the coordinator Actions panel, which renders for coordinator tabs; neither spec opens one. Evidence: `validation-11.stdout.txt` under `.orkestrator/review-artifacts/review-validation-985e2298-c3a5-42bd-bd66-83c90557e178/`. Both mobile-chromium and desktop-chromium failed `expect(received).toBeLessThanOrEqual(2)` (desktop received 8, then 51 on retry).

The complete unchanged ToolGroupFold and TranscriptPaging owners then passed together with one worker (exit 0, 296.8 s):

```sh
mise run test:logged -- --name browser-owners -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/TranscriptPaging.spec.ts --workers=1
```

The cause remains unconfirmed. Status stays open. No assertion, timeout or skip changed.

## Transcript history efficiency review repair — 2026-11-11

Branch `transcript-history-efficiency-60750035e24d-r1` (base `498b68766f5c`, validated at `b0dc43135`): this case failed on mobile in the preparation run (9 px, then 141 px on retry) and on both projects in the completed rerun of `mise run test:logged -- --name browser -- mise run test:browser` (11 failed, 1,681 passed; full list in [0382](0382-component-browser-parallel-load.md)). The branch changes `TranscriptScrollController.holdPlaceAcrossReflow`, which this owner runs. The complete ToolGroupFold, TranscriptPaging and MailTiles owners then passed together with one worker, with that change in place (exit 0, 337.3 s). `mise run flaky:recurrence -- 1012 --base 498b68766f5c` reported a recurrence. Status stays open. No assertion, timeout or skip changed.

## Merge button review — 2026-11-11

Preparation for the merge button branch (`merge-button-confusion-7ba4930d15d6-r1`, base `465c473d9`, validated at `ab8580dda`) ran `mise run test:logged -- --name browser -- mise run test:browser`: 4 failed, 2 flaky, 152 skipped, 1694 passed (26.7 m). The branch changes the action bar's merge controls, the ticket view's PR bar and their tests; neither spec renders them. `mise run flaky:recurrence -- 1012 --base 465c473d9` answered "open. Record the failure as a recurrence". Evidence: `validation-05.stderr.txt` under `.orkestrator/review-artifacts/review-validation-085f2243-54bc-4625-8ead-8f255e326766/`. Both mobile-chromium and desktop-chromium failed `expect(received).toBeLessThanOrEqual(2)` (mobile received 95, desktop 8), on the first attempt and the retry.

The complete unchanged ToolGroupFold and TranscriptPaging owners then passed together with one worker (exit 0, 289.0 s):

```sh
mise run test:logged -- --name transcript-browser-alone -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/TranscriptPaging.spec.ts --workers=1
```

The cause remains unconfirmed. Status stays open. No assertion, timeout or skip changed.

## Client-outage restart review — 2026-11-11

Preparation for `linux-host-b-restart-failure-b5978072af7f-r1` (base `963ffa6ab`, validated at `e7e25352f`) ran `mise run test:logged -- --name browser -- mise run test:browser`: 2 failed, 153 skipped, 1719 passed (23.3 m). The branch changes the To pipeline toolbar button and its test; this spec does not render it. `mise run flaky:recurrence -- 1012 --base 963ffa6ab` answered "open. Record the failure as a recurrence". Evidence: `validation-05.stderr.txt` under `.orkestrator/review-artifacts/review-validation-63babffd-7be4-45f4-9eba-00d573593669/`. Both projects failed `expect(received).toBeLessThanOrEqual(2)` at line 122 (received 9 and 15).

The case then passed alone with one worker (exit 0, 16.2 s):

```sh
mise run test:logged -- --name toolgroupfold-alone -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts -g "crossing the fold threshold" --workers=1
```

The cause remains unconfirmed. Status stays open. No assertion, timeout or skip changed.

## Recurrence — 2026-11-11 (Effect adoption follow-ups, second review repairs)

Observed 2026-11-11 on `adoption-follow-ups-0b2001052718-r1` at `f799aaa14`, base `14df96544` (`mise run flaky:recurrence -- 1012 --base 14df96544` answered "open. Record the failure as a recurrence"). The branch changes backend read cancellation, one desktop IPC test and docs; it changes no `apps/web` or `e2e` code. `mise run test:logged -- --name browser -- mise run test:browser`: 6 failed, 153 skipped, 1709 passed (21.9 m), all six in ToolGroupFold and TranscriptPaging (flakes 1012, 0483, 1602). Both mobile-chromium and desktop-chromium failed `expect(received).toBeLessThanOrEqual(2)` (mobile received 8, desktop 15). The complete unchanged owners then passed together with one worker: `mise run test:logged -- --name browser-fold-paging-alone -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/TranscriptPaging.spec.ts --workers=1` (exit 0, 283.0 s). Status stays open; no assertion, timeout or skip changed.

A second browser run on the same branch (at `487e2aa4e`: 9 failed, 1706 passed) failed the same cases again; the two owners again passed together with one worker (295.5 s). See 0382 for that run.

## Recurrence (2026-11-13)

Both projects failed `a live group crossing the fold threshold folds into its line with no-preference motion` (`e2e/ToolGroupFold.spec.ts:127`): the fold gap was 15 px (mobile) and 9 px (desktop), where at most 2 px is allowed. `mise run test:logged -- --name browser-rerun2 -- mise run test:browser` on Linux host A (x64, 16 cores) at load about 12 to 30, base `17d28238c098b4443d1289df5c4ed75e7cc2802e` (`mise run flaky:recurrence` answered open), branch `remove-dead-bridge-be98778b92d1-r1` at `3d8c39043` (7571 (retired) removals), which changes none of the spec's components. The component suite reported 1,726 passed, 4 failed and 154 skipped (21.2 min). The four failures were this case and its sibling cases 1012, 0252 and 6460. The unchanged owners (`ToolGroupFold.spec.ts`, `ClaudeInteractions.spec.ts`, `CloseRetention.spec.ts`) then passed together with one worker: `mise run test:logged -- --name browser-owners-alone -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/ClaudeInteractions.spec.ts e2e/CloseRetention.spec.ts --workers=1` (251.8 s). Evidence: `orkestrator-test-run.qZ6kD5/browser-rerun2.log.gz` under the host temporary directory.

The same branch's review preparation at `c89a22b10` (same base) failed the case again. `mise run test:logged -- --name browser -- mise run test:browser` gave 1,727 passed, 2 failed, 1 flaky and 154 skipped (23.9 min). Fold gaps were 8 to 25 px across the attempts, and `ClaudeInteractions` passed on retry (0252). The complete unchanged owner then passed alone with one worker at load about 2: `NODE_ENV= mise run test:logged -- --name toolgroupfold-owner -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1` (exit 0, 93.6 s, at `bbac0b251`).

## WebKit macOS input review repair — 2026-11-13

On `webkit-macos-input-9c0ac85051e8-r1` (base `17d28238c`, repair at `3d3370c35`), the rerun of the recorded `test:browser` command (`ORKESTRATOR_E2E_PORT=1532 mise run test:logged -- --name browser-rerun -- mise run test:browser`, since another worktree's fixture server held port 1422) failed only the mobile case, at line 195: `expect(received).toBeLessThanOrEqual(2)`, received 57 (2 failed, 154 skipped, 1728 passed, 27.7 m; host load average about 10). `mise run flaky:recurrence 1012 --base 17d28238c` answered "open. Record the failure as a recurrence". The branch changes the transcript scroll controller's upward-input hold, which is armed only by upward reader input and cleared by any navigation; this case drives no reader input. The complete unchanged owner then passed alone with one worker (exit 0, 100.3 s):

```sh
ORKESTRATOR_E2E_PORT=1532 mise run test:logged -- --name tool-group-fold-alone -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1
```

The cause remains unconfirmed. Status stays open. No assertion, timeout or skip changed.

## Recurrence — 2026-11-13 (snapshot head recovery review)

Observed on `mise run test:logged -- --name browser-rerun -- mise run test:browser` (rerun of review preparation's incomplete browser command) at `8f5280090`, branch `snapshot-head-recovery-8d306f0af39d-r1`, base `17d28238c098b4443d1289df5c4ed75e7cc2802e`. The branch changes backend transcript projection, one backend test and docs, plus a comment in `e2e/agent-testing/conditional-reads-live.spec.ts`; it changes no `apps/web` or component-spec code. The run reached case 1,780 of 1,884 before the 1,800 s group deadline (load average 37 to 44) with three failures. The three owners were then rerun together with one worker: `mise run test:logged -- --name browser-three-owners -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ClaudeInteractions.spec.ts e2e/CoordinatorActions.spec.ts e2e/ToolGroupFold.spec.ts --workers=1` (82 passed, 1 failed, 1 skipped; 7.5 min). `mise run flaky:recurrence -- 1012 --base 17d28238c0` answered "open. Record the failure as a recurrence". In the suite, mobile-chromium failed `expect(received).toBeLessThanOrEqual(2)` at line 170 (received 9). In the one-worker owner rerun, still at load about 40, desktop-chromium failed the same assertion (received 25); every other ToolGroupFold case passed. Status stays open; no assertion, timeout or skip changed.

## Recurrence — 2026-11-13 (declarative apt packages, review round 1)

Observed 2026-11-13 on `declarative-apt-packages-7e73967deb64-r1` at `a5191e523`, base `17d28238c` (`mise run flaky:recurrence -- 1012 --base 17d28238c` answered "open. Record the failure as a recurrence"). The branch changes the container package installer, setup, backend container creation, two launcher dialogs and docs; it changes no tool-group or transcript code. `mise run test:logged -- --name browser -- mise run test:browser` at host load about 47 on 16 cores: 4 failed, 154 skipped, 1726 passed (28.8 m). This case failed on mobile-chromium (received 9) and desktop-chromium (received 16) against `toBeLessThanOrEqual(2)`; `ToolGroupFold.spec.ts:201` (`a live group growing below a released reader preserves their place with no-preference motion`, desktop) also failed with `toBeGreaterThan(100)` receiving 19. The complete unchanged owner then passed with `e2e/CloseRetention.spec.ts`, one worker: `mise run test:logged -- --name browser-failed-rerun -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/CloseRetention.spec.ts --workers=1` (exit 0, 244.7 s). An earlier run of the same command at load about 100 hit the 1800 s group deadline after 725 of 1884 tests, with navigation timeouts across unrelated specs. Status stays open; no assertion, timeout or skip changed.

## Rootless Docker copy review repairs — 2026-11-13

Observed 2026-11-13 on `rootless-docker-copy-1c9f451a929a-r1` at `bbd23e34b`, base `17d28238c` (`mise run flaky:recurrence -- 1012 --base 17d28238c` answered "open. Record the failure as a recurrence"). The branch changes backend container code, a root unit test, scripts and docs; it changes no `apps/web` or `e2e` code. `mise run test:logged -- --name review-browser-rerun -- mise run test:browser` with 8 workers at load average about 1: 2 failed, 154 skipped, 1728 passed (21.1 m). Both mobile-chromium and desktop-chromium failed `expect(received).toBeLessThanOrEqual(2)` at line 170 (received 18 and 19). The complete unchanged owner then passed alone with one worker (exit 0, 92.2 s):

```sh
mise run test:logged -- --name toolgroupfold-alone -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1
```

The cause remains unconfirmed. Status stays open. No assertion, timeout or skip changed.

## Recurrence — 2026-11-13 (container live evidence review repairs)

Mobile and desktop `a live group crossing the fold threshold folds into its line with no-preference motion` (`e2e/ToolGroupFold.spec.ts:127`) failed both attempts in (a); the mobile failure is a `toBeLessThanOrEqual` on the fold gap. Both passed in (b) to (e). `mise run flaky:recurrence -- 1012 --base 17d28238c` answered open.

Branch `container-live-evidence-4156bad5e3b0-r1` at `eedd4f1ba`, base `17d28238c098b4443d1289df5c4ed75e7cc2802e`, Linux x86_64 (Linux host B, x64, 16 cores, shared with other worktrees' suites), Bun 1.4.4. The branch changes no file under `apps/web`, `packages`, `apps/desktop` or `e2e` (backend tests, the preview worker's seccomp profile, a CI workflow and docs only). Runs: (a) `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-browser-2 -- mise run test:browser` (one retry per test): 22 failed, 11 flaky, 154 skipped, 1,697 passed (41.1 m), host load average 22 to 50 on 16 cores; (b) the 13 failing owners together with `--workers=2`: 2 failed, 5 skipped, 249 passed (5.1 m); (c) to (e) `mise run test:logged -- --name toolgroupfold-alone -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1` three times on a quiet host (load average 3 to 5): 1 failed, 38 passed (1.5 m); 3 failed, 36 passed (1.7 m); 1 failed, 38 passed (1.5 m). The complete owner never ran green alone in these four runs, and a different case failed each time, so this records intermittence in the unchanged owner, not a branch regression. The cause is unconfirmed. 

## Recurrence — 2026-11-13 (test wall-time review repairs)

Mobile `a live group crossing the fold threshold folds into its line with no-preference motion` (`e2e/ToolGroupFold.spec.ts:127`) failed both attempts in Multi Review preparation's `mise run test:logged -- --name browser -- mise run test:browser` (exit 1 after 1532.7 s; two other cases passed on retry), with the fold gap above the 2 px limit. A focused `bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --project=mobile-chromium` (default workers, load average about 8) failed the same case again at 14 px (19 passed). The complete owner then passed alone with one worker: `mise run test:logged -- --name toolgroupfold-one-worker -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1` (91.8 s). `mise run flaky:recurrence -- 1012` answered open.

Branch `test-core-count-2ea1f7178998-r1` at `ee178dafc`, base `263eea27df362cf541cb9bde9adf7ec4fec1f5fd`, Linux x86_64, Bun 1.4.4. The branch changes no e2e spec and no web component; its only non-test web source edits export two timing constants under new names with unchanged values (`useOpenCodeProviderLogin.ts`, `resource-sync.ts`). No assertion, timeout or skip changed.

## Recurrence — 2026-11-14 (missed-steer review repairs)

Mobile and desktop `a live group crossing the fold threshold folds into its line with no-preference motion` (`e2e/ToolGroupFold.spec.ts:127`) failed in Multi Review preparation's `mise run test:logged -- --name browser -- mise run test:browser` (fold gap 14 px mobile, 17 px desktop, limit 2 px; 1727 passed, 2 failed, 1 flaky, 154 skipped in 27.8 min). The complete owner then passed alone: `mise run test:logged -- --name toolgroupfold -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1` (92.0 s). `mise run flaky:recurrence -- 1012 --base dc90609bfd46ee0302d3c1a2841e0faa99482c64` answered open.

Branch `missed-steer-turn-ecbcaaf15aa3-r1` at `b392ecead`, base `dc90609bfd46ee0302d3c1a2841e0faa99482c64`, Linux x86_64 (Linux host B), Bun 1.4.4. The branch changes no file under `apps/web` and no component spec; its e2e changes are agent-testing specs and scripted models, and the component config `e2e/playwright.config.ts` is unchanged.

## Recurrence — 2026-11-15 (messages history recovery review repairs)

Mobile and desktop `a live group crossing the fold threshold folds into its line with no-preference motion` (`e2e/ToolGroupFold.spec.ts:127`) failed in Multi Review preparation's `mise run test:logged -- --name browser -- mise run test:browser` (failure triage: `undetermined`, reasons `known-flaky`, `not-import-traceable`). The complete owner then failed the same case on both projects alone with one worker at line 170 (`toBeLessThanOrEqual(2)` received 26 mobile and 18 desktop; 2 failed, 1 skipped, 37 passed in 3.4 m), at host load average about 40 on 16 cores: `mise run test:logged -- --name toolgroupfold-owner -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1`. That matches the one-worker failures already recorded under load (about 41 on the releases-page review). `mise run flaky:recurrence -- 1012 --base a8b89f1541e7abb6af36d45121593ae14640a3ca` answered open.

Branch `messages-history-recovery-8fd703ff5288-r1` at `319c6ff95`, base `a8b89f1541e7abb6af36d45121593ae14640a3ca`, Linux x86_64 (Linux host B, shared with other worktrees' suites), Bun 1.4.4. The branch's only `apps/web` change rewrites one comment in `useNativeAgentSession.ts`; it changes no component, no e2e spec and no Playwright config. No assertion, timeout or skip changed.

## Recurrence — 2026-11-15 (Environment Files review fix)

Mobile and desktop `a live group crossing the fold threshold folds into its line with no-preference motion` (`e2e/ToolGroupFold.spec.ts:127`) failed in `mise run test:logged -- --name browser -- mise run test:browser` (mobile fold gap 9 px against the 2 px limit at line 170; 9 failed, 154 skipped, 1,741 passed in 22.7 m). The three failing owners rerun together, `mise run test:logged -- --name browser-owners -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/HtmlPreview.spec.ts e2e/ToolGroupFold.spec.ts e2e/StreamingTranscript.spec.ts` (default workers), failed this case again on both projects (4 failed, 1 skipped, 67 passed in 54.9 s), as the one-worker owner did under load on 2026-11-15. `mise run flaky:recurrence -- 1012 --base f53768371` answered open.

Branch `environment-files-1d94a340e118-r1` at `8dbbf2872`, base `f53768371`, Linux x86_64, Bun 1.4.4. The branch's only `apps/web` change is one Settings help string in `GlobalSettings.sections.tsx`; it changes no component spec and no Playwright config. No assertion, timeout or skip changed.

## Triage note (2026-11-15)

Not changed. The recorded failures are value mismatches in real scroll/layout measurements (scroll offsets, fold gaps, sampled frames), not expired waits, so a larger Playwright budget does not address them; each needs its own live reproduction (WebKit, CPU throttling) first. Stays `open`; nothing verified in this pass.

## Recurrence (2026-11-15): reproduced at moderate load, left open

- **Observed:** during this branch's flake sweep, at host load average 28 to
  41 on Linux, `ToolGroupFold.spec.ts` › `a live group crossing the fold
  threshold folds into its line with no-preference motion` failed at line 170
  (the gap check after the reader reopens the group) on both projects:
  received 10 (mobile) in the component suite, then 7 (desktop) and 9
  (mobile) when the test ran alone.
- **Not caused by the Playwright budget change:** the same test failed 2 of 2
  with this branch's spec against `main`'s unchanged `e2e/playwright.config.ts`
  (a temporary copy, `bunx playwright test --config <copy> e2e/ToolGroupFold.spec.ts:127`).
  The failing check is a per-frame gap sample during a 500 ms animation, which
  no timeout governs.
- **Assessment:** the probe samples the bottom gap every rendered frame; on a
  loaded host a frame is painted after the open animation grows the body but
  before the bottom pin corrects the scroll position, and a reader on a slow
  machine would see that gap too. That makes this a candidate product race
  (the pin's correction should land in the same frame as the height change),
  not a test-timing problem; fixing it needs work in the transcript's pin
  logic, so it is left open here.

## Recurrence — 2026-11-15 (legacy-retirement sweep review)

Mobile and desktop `a live group crossing the fold threshold folds into its line with no-preference motion` (`e2e/ToolGroupFold.spec.ts:127`) failed both attempts in Multi Review preparation's `mise run test:browser` (mobile fold gap 18 px at line 170, limit 2 px; 1745 passed, 3 failed, 2 flaky, 154 skipped of 1904). The complete owner then passed alone: `mise run test:logged -- --name toolgroupfold-owner -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1` (92.2 s). `mise run flaky:recurrence -- 1012 --base a8b89f1541e7abb6af36d45121593ae14640a3ca` answered open.

Branch `legacy-retirement-8d61cbbc6765-r1` at `3bd72faa6`, base `a8b89f1541e7abb6af36d45121593ae14640a3ca`, Linux x86_64, Bun 1.4.4. The branch's only change under `apps/web/src/components/chat` is a comment in `NativeMessage.change-parts.tsx`; it does not change `ToolGroupFold.spec.ts`, its anchor probe or the component config. No assertion, timeout or skip changed.

The same branch's repair rerun at `957d14c7c` (`mise run test:logged -- --name test-browser-rerun -- mise run test:browser`, 5 failed, 1,745 passed, 22.0 m) failed this case again on both projects; the complete owner then passed with `CoordinatorActions.spec.ts` and `TranscriptArrival.spec.ts` under one worker (254.7 s; see [0382](0382-component-browser-parallel-load.md)).

## Worker-count measurement for to-do 8201, 2026-11-16

On Linux host A (16 cores) at `a0920f1a7` (no web or e2e change), the whole
component suite in the loopback namespace (`bun scripts/loopback-network.ts --
bunx playwright test --config e2e/playwright.config.ts --workers N`) failed
this case on both projects at 8 workers (host load median 64) and at 5
workers (median 31), with fold gaps of 9 px mobile and 7 px desktop. The case
alone (`e2e/ToolGroupFold.spec.ts:127 --workers 1`, load about 28) failed
both projects again while the `reduce` variants passed (28.3 s). A later
whole run at 4 workers (median load 22) passed it on both projects. So the
suite's own worker count does not decide it: it failed alone with one worker
at load 28 and passed with four at load 22, which points at what else the
host is doing. No assertion, timeout or skip changed.

## Fold gap during fill-rule validation (2026-11-18)

Mobile Chromium failed `a live group crossing the fold threshold folds into its line with no-preference motion` (`e2e/ToolGroupFold.spec.ts:127`). The last fold-gap assertion at line 195 measured 57 px against a 2 px limit. It passed on the runner retry.

The aggregate command was `ORKESTRATOR_REVIEW_VALIDATION=1 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=9 ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=7200000 mise run test:logged -- --name browser -- mise run test:browser`. The nine-worker component suite completed with 1,783 passed, 155 skipped, and two retry passes among 1,940 cases. All 20 public-site cases passed. The branch base was `259e88d90c9cb3e6e24de95d8333dbc5a12cbef2` and the tested fix was `eac72b3b7`.

The isolated owning spec command `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-fill-rule-tool-fold-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx --no-install playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --retries=0 --output output/address-findings-00005/tool-fold-owner` passed in 184.4 s. `mise run flaky:recurrence` confirmed case 1012 is open on the observing base. The tested fix affects the design evidence page and the Claude tmux approval card. The failure occurred in the streaming transcript fixture. The cause remains open.

## Fold gap during failure-colour validation (2026-11-18)

On `replace-failure-token-cb2bfc48b3c1-r1` at `5f24ec961`, based on
`259e88d90c9cb3e6e24de95d8333dbc5a12cbef2`, mobile Chromium failed
`a live group crossing the fold threshold folds into its line with no-preference motion`
in `e2e/ToolGroupFold.spec.ts:195`. The maximum fold gap was 57 px on the first
attempt and 97 px on the retry, above the 2 px limit.

The aggregate was
`ORKESTRATOR_REVIEW_VALIDATION=1 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=8 ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=5400000 mise run test:logged -- --name browser -- mise run test:browser`.
The component suite reported 1,785 passed, 155 skipped, one failed and one
flaky in 49.0 minutes, with eight workers. The log is
`orkestrator-test-run.P4Cu8y/browser.log.gz` under the host temporary directory.

The mobile owning spec reproduced the gap of 57 px with one worker and
zero retries. It reported 19 passed, one failed in 93.7 s.

```sh
ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name review-browser-tool-fold -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers 1 --retries 0 --project mobile-chromium --output output/address-findings-00002/tool-fold-browser ToolGroupFold.spec.ts
```

`mise run flaky:recurrence -- 1012 --base 259e88d90c9cb3e6e24de95d8333dbc5a12cbef2`
reported the case open. This run reproduced the gap in both configurations.

## Recurrence (2026-11-18): Design 00016 review validation

On Linux at `deb92c491`, based on `259e88d90c9cb3e6e24de95d8333dbc5a12cbef2`,
the five-worker component browser run (`ORKESTRATOR_E2E_HOST_NETWORK=1
mise run test:logged -- --name browser -- mise run test:browser`) failed
`a live group crossing the fold threshold folds into its line with no-preference motion`
on mobile. The frame probe at `e2e/ToolGroupFold.spec.ts:170` measured a 6 px gap
against the 2 px limit. The browser watchdog ended the component suite at
30 minutes with 1,543 passed, 10 failed, 152 skipped, five interrupted and
224 cases that had yet to run.

The one-worker owner run in the loopback namespace (`mise run test:logged
-- --name tool-group-fold-browser-isolation -- bun scripts/loopback-network.ts
--free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config
e2e/playwright.config.ts ToolGroupFold.spec.ts --workers=1
--output output/playwright/tool-group-fold-review`) passed the mobile case
and reproduced the same assertion failure at 7 px on desktop. The owner
finished with 38 passed, one skipped and one failed in 147.5 s.
`mise run flaky:recurrence -- 1012 --base 259e88d90c9cb3e6e24de95d8333dbc5a12cbef2`
reported the case open. Design 00016 changes the quote renderer and has
no edits to the tool group's animation or its test.

## Recurrence (2026-11-18, workflow vocabulary review)

The component check started at `a1289718a` on base
`b2c91abb94de8144c119aeccf4a31cf26b655d3b`. It ran with `mise run test:logged -- --name browser -- mise run test:browser`,
five Chromium workers and no retries. The check reported 1,773 passed, 155
skipped and four failed in 1,772.8 s. The case
`a live group crossing the fold threshold folds into its line with no-preference motion`
in `e2e/ToolGroupFold.spec.ts:127` measured gaps of 4 px on mobile and 9 px on
desktop against a 2 px limit at line 170.

The complete owner ran through `mise run test:logged -- --name
4740-tool-fold-owner -- bun scripts/loopback-network.ts --free-port
ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts
e2e/ToolGroupFold.spec.ts --workers=1 --output
output/playwright/workflow-phase-tool-fold-owner`. It finished with 37 passed,
one skipped and two failed in 158.9 s, measuring 9 px on mobile at line 170 and
41 px on desktop at line 149. A one-worker run that also included the
StreamingTranscript owner exited successfully in 238.4 s. The gap remains
reproducible even with one worker. These repairs do not touch the fold or
transcript implementation.

Failure logs are `/tmp/orkestrator-test-run.dLX8UW/browser.log.gz` and
`/tmp/orkestrator-test-run.h5NAvH/4740-tool-fold-owner.log.gz`.

## Recurrence — 2026-11-18 (label casing review fixes)

On macOS arm64, the mobile no-preference motion case at
`e2e/ToolGroupFold.spec.ts:127` reported a 57 px gap against a 2 px limit at
line 195 on both attempts. The three-worker suite was terminated at the
30-minute group deadline after starting 1,000 of 1,932 cases. It produced no
final suite counts. The complete owner passed with one worker in 181.3 s.

- Branch `label-casing-dcf213648032-r1` at `a7ab819d1`, base `259e88d90c`.
  `mise run flaky:recurrence -- 1012 --base 259e88d90c9cb3e6e24de95d8333dbc5a12cbef2`
  reported the case open.
- Aggregate command `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name review-browser-rerun -- mise run test:browser`.
  Evidence `orkestrator-test-run.1BfJdz/review-browser-rerun.log.gz` in the
  host temporary directory.
- Owner command `mise run test:logged -- --name label-casing-tool-fold-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --output output/playwright/label-casing-tool-fold-owner`.

## Recurrence during Pi branch summary review fixes, 2026-11-18

Linux component validation on `aacb2a5e3`, based on
`85c55358fd5fce578ef704b1660efdcc95db102f`, reported a 7 px desktop
no-preference fold gap against a 2 px limit at `e2e/ToolGroupFold.spec.ts:170`.
The full component command ran with five workers and finished in 24.2 minutes
with 1,880 passed, 155 skipped and five failed. Four failures were in the
hover and status-label fixtures. The public-site suite did not start.

- Aggregate command `mise run test:logged -- --name address-findings-browser -- mise run test:browser`.
  Evidence `output/address-findings-validation/browser.log.gz`.
- The unchanged desktop owner passed with one worker in 60.5 seconds using
  `mise run test:logged -- --name browser-tool-fold-owner -- env -u NODE_ENV bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --project desktop-chromium --workers=1 --output output/playwright/address-findings-tool-fold e2e/ToolGroupFold.spec.ts`.
- `mise run flaky:recurrence -- 1012 --base 85c55358fd5fce578ef704b1660efdcc95db102f --registry-ref origin/main`
  confirmed this case is open. The fold assertion and implementation were untouched.

## Merge validation on 2026-11-19

The merge combined feature head `8073fa0c8a6a4f60c4894312201efc7b6a4dd32d`
with target base `c2af4eebbabc6b130716e0445670639d6e0aada6`. The aggregate
command was `mise run test:logged -- --name merge-browser-suite -- mise run test:browser`.
The five-worker run recorded 1,864 passed, 154 skipped, seven failed, five
interrupted and 50 not run before the 30-minute watchdog.

The case `a live group crossing the fold threshold folds into its line with no-preference motion`
in `e2e/ToolGroupFold.spec.ts:127` reported maximum gaps of 89 px on mobile
and 5 px on desktop against a 2 px limit.

```sh
env -u NODE_ENV mise run test:logged -- --name merge-browser-ToolGroupFold -- \
  bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- \
  bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 \
  --output=output/playwright/merge-ToolGroupFold e2e/ToolGroupFold.spec.ts
```

The owning file passed across both Chromium viewports with one worker in 104.2 seconds. The recurrence check confirmed case 1012 is open on the target base.


## Settings review recurrence (2026-11-19)

On the Settings review branch based on `5e9835d0a6981a8d2c217d8941e2e065abbe3008`,
`mise run test:logged -- --name browser -- mise run test:browser` measured
a 57 px mobile gap against the 2 px limit at line 195. Three workers started
1,031 of 2,130 component cases before the 1,800 s deadline. The browser run
emitted no sealed totals. See `orkestrator-test-run.Md64ZR/browser.log.gz`.

The first owner rerun shared a fixture port with the broader check and was
interrupted when that server stopped. The complete mobile owner passed in
76.5 s on a private port (exit 0, one worker):

```sh
ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name tool-group-fold-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --project mobile-chromium --workers=1 --retries=0 --output output/agent-testing/qa-settings-review-640e/tool-group-fold-isolated
```

`mise run flaky:recurrence -- 1012 --base 5e9835d0a6981a8d2c217d8941e2e065abbe3008`
reported the case open. The Settings branch leaves the fold implementation and
test unchanged.

## Capabilities merge validation on 2026-11-19

The merge combined feature head `daa4699dcab5c2765e8291be914892b92dfd7a1b`
with target parent `75f4aed74cf4cc9a50859d9deef0bc25b7081593`. The branch
base was `fb2c01e830f497e51745bebd8d73a093fb4af90a`. The five-worker
component run, `mise run test:logged -- --name merge-browser -- mise run test:browser`,
finished with 1,964 passed, 155 skipped and three failed. The mobile
no-preference-motion case measured 57 px against a 2 px limit at line 195.

A private-port rerun of `e2e/HoverWashes.spec.ts` and
`e2e/ToolGroupFold.spec.ts` with `--workers 1` through `test:logged` reported
47 passed, one skipped and four failed. This case measured 13 px on mobile
and 11 px on desktop. With one worker on the detached target parent, the
exact case also failed on both viewports, at 12 px on mobile and 95 px on
desktop. The recurrence check confirmed the case was open at the branch base.

## Antigravity branch validation on 2026-11-23

On branch `implement-antigravity-9e7cf43c6d05-r1` (head `ba2775723`, base
`307d193174299a7464d948bb4c49a8d975fd0f2b`), the five-worker
`mise run test:browser` run failed the desktop no-preference case at
line 170 with an 8 px gap. Run alone, it failed on both projects
at 4 px (desktop, line 170) and 57 px (mobile, line 195):

```sh
env -u NODE_ENV bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- \
  bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts \
  -g "crossing the fold threshold" --repeat-each=3
```

The same command, run twice each and back to back, failed 4 of 12 and 4 of 12
on the branch, and 5 of 12 and 3 of 12 on a detached `origin/main`
(`307d19317`). The branch does not touch tool groups. `mise run flaky:recurrence -- 1012`
reported the case open.

## Recurrence — 2026-11-23 (fixture build branch)

On `optimize-browser-tests-3b10dfb32710-r1` (base `6e072c3cf`), which builds
the component suite's fixture page instead of serving it through Vite's dev
server and does not touch tool groups, the case failed on both projects in
two whole runs on Linux host A. With the dev server and 5 workers it failed with
80 px (mobile) and 9 px (desktop) gaps, in 28.7 min. With the fixture build,
`mise run test:browser` and 5 workers at host load 15 to 25, it failed with
57 px (mobile, line 195) and 4 px (desktop, line 170) gaps, in 13.3 min. The
fixture server does not decide it. `mise run flaky:recurrence -- 1012 --base
6e072c3cf` reported the case open.

## Resolution (2026-11-25)

- **Root cause:** the probe, not the transcript. It sampled the gap in a task
  posted from `requestAnimationFrame`. When that task ran late, Chromium moved
  the animation clock forward in it, so reading geometry laid out a fold height
  that no frame had painted, ahead of the scroll correction its next frame makes.
- **Fix:** `e2e/painted-frames.ts` samples only while the animation clock and the
  viewport are still those of the frame that painted; `ToolGroupFold.spec.ts`,
  `TranscriptArrival.spec.ts` and `transcript-anchor-probe.ts` use it, and a
  fold check needs a new sample before it reads the gaps. The 2 px limit is
  unchanged. The reversal step also moved into the page: polled from the runner
  it could miss the whole 500 ms animation (2 of 80 under the same load).
- **Reproduced:** yes. `-g "crossing the fold threshold folds into its line with no-preference" --repeat-each=20 --workers=6`
  pinned to four cores failed 38 of 40. Recording each sample's clock showed
  1,291 of 4,922 samples behind a moved clock, and every sample above 2 px among
  them; none was read at its own frame's clock. With the fix, both motion cases
  under the same load passed 80 of 80.
- **Still detects a real gap:** with a temporary one-frame-late 8 px pin
  injected, the fixed probe failed 6 of 6 (9 px).
- **Stress:** the command above; the five specs that use the probes passed
  (148 passed, 2 skipped, six workers). WebKit and Firefox runs (opt-in) were
  not made.
