# Tool-group overflow follows an appended call in the aggregate

- **ID:** 0747
- **Status:** resolved
- **Date observed:** 2026-10-24
- **Test:** `a waiting group that fits its cap follows appended calls as it starts overflowing`
- **Owning file:** `e2e/ToolGroupFold.spec.ts:245` (mobile Chromium).
- **Original command:** `ORKESTRATOR_E2E_PORT=61933 mise run test:logged -- --name merge-components-bounded -- bunx playwright test --config e2e/playwright.config.ts --workers=2`.
- **Failure:** the inner group's `scrollTop` was 704 instead of zero at the five-second poll (`:274`).
- **Suite counts:** 682 total, 575 passed, 102 skipped, five failed (1188.3 s logged).
- **Complete unchanged owner:** `ORKESTRATOR_E2E_PORT=61933 mise run test:logged -- --name merge-tool-group-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --output output/playwright/merge-tool-group-owner` passed (68.3 s logged). Its `.last-run.json` reports `passed` and no failed tests.
- **Evidence:** host temporary artifact `orkestrator-test-run.Qvr7ev/merge-components-bounded.log.gz`; original browser artifacts under `output/playwright/test-results/`; passing owner output under `output/playwright/merge-tool-group-owner/`.
- **Context:** merge parents `3b5f889149d8c3603c869cd15b51d67af39c9aa6` and `0014505caeed69395b3cc996dd541fcc6df12c23`. Renderer and owning spec match `origin/main`.
- **Hypothesis:** browser timing or follow-state interaction under shared-host load; no cause has been established. The initial nine-worker run also suffered widespread navigation timeouts at host load average 160 and was interrupted before this bounded run. No assertion, timeout or skip changed.

## Multi Review inspector validation recurrence, 2026-10-24

- `mise run test:logged -- --name browser-suite -- mise run test:browser`
  ran 690 component cases with nine workers: 585 passed, 102 skipped and
  three failed (317.2 s). This case failed on desktop Chromium with the same
  `scrollTop` mismatch: 704 instead of zero at `:274`. The other two failures
  were the previously recorded native branch-suggestion cases in
  `e2e/AgentLaunchDialog.spec.ts`; all Multi Review cases passed.
- Both complete unchanged owners were rerun sequentially with
  `mise run test:logged -- --name browser-failure-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/AgentLaunchDialog.spec.ts --workers=1`.
  All sixteen ToolGroupFold cases passed. Both native branch-suggestion cases
  reproduced (`release/2.0` expected, `rel` received), leaving the combined
  rerun at eighteen passes and two failures (40.7 s). No assertions, skips or
  timeouts changed.
- Evidence: host temporary artifacts
  `orkestrator-test-run.3eBrrh/browser-suite.log.gz` and
  `orkestrator-test-run.r0ASNK/browser-failure-owners.log.gz`.
  The separate public-site browser suite passed (11.1 s).

## Transcript arrival validation — 2026-10-25

- `ORKESTRATOR_E2E_PORT=1462 mise run test:logged -- --name arrival-final-browser -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptArrival.spec.ts e2e/ToolGroupFold.spec.ts --workers=2 --output output/playwright/arrival-final`
  ran 62 cases: 61 passed and this mobile case failed in 105.9 s. At
  `ToolGroupFold.spec.ts:471`, inner `scrollTop` was 704 instead of zero after
  the reader left the end of the virtualized body. All 24 arrival cases passed.
- The complete unchanged owning file passed all 38 cases in 116.1 s:
  `ORKESTRATOR_E2E_PORT=1462 mise run test:logged -- --name fold-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --output output/playwright/fold-owner`.
- Evidence: host temporary artifacts `orkestrator-test-run.A2vguk/arrival-final-browser.log.gz`
  and `orkestrator-test-run.sbeXTO/summary.json`; browser failure artifacts are
  under `output/playwright/arrival-final/`. Repository and isolated application
  suites were also running. Timing or follow-state interaction under load
  remains a hypothesis. No owner assertion, timeout or skip changed.

## Resume cleanup coverage validation — 2026-10-25

The desktop waiting-group case received inner scrollTop 704 instead of zero in the five-worker component run and again in the complete unchanged one-worker owner rerun. No new owner pass was established; both results remain failed.

The original component run reported 734 passed, 102 skipped and six failed. The six complete owning files ran sequentially with one worker: 80 passed, one skipped and three failed (307.4 s). Exact commands, per-owner results and artifact paths are in [0822](../aggregate-validation-runs/0822-resume-cleanup-coverage-validation.md). No owning implementation, assertion, deadline or skip changed.

## Triage 2026-10-25

- **Disposition:** open.
- **Evidence:** three recurrences (two-worker, nine-worker, and two-worker on 2026-10-25), each with `scrollTop` 704 instead of zero and a passing one-worker owner rerun. The resume-cleanup recurrence above also failed in the unchanged one-worker owner, so this case does not always pass in isolation. The test is now at `ToolGroupFold.spec.ts:442` after #1227. [0825](../aggregate-validation-runs/0825-dependency-upgrades-0032-validation.md) also reported a painted-gap failure at `ToolGroupFold.spec.ts:79` in the same file.
- **Next step:** record the group's follow state and inner `scrollTop` on each frame during the append, so the next failure shows whether follow was lost or never set.


## Hidden-resume review recurrence — 2026-10-26

- **Failure:** Desktop `a waiting group that fits its cap follows appended calls as it starts overflowing` retained inner scrollTop 704 instead of zero at five seconds.
- **Complete unchanged owner:** `mise run test:logged -- --name tool-group-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --output output/playwright/resume-tool-group-owner` passed (100.3 s logged).
- **Aggregate command, workers, counts and evidence:** [hidden-resume review validation](../aggregate-validation-runs/0493-component-browser-aggregate-timeout-cluster.md#hidden-resume-review-validation--2026-10-26). The backend used two Bun workers; the component suite used nine Playwright workers. Concurrent worktree validation was active.
- **Assessment:** confirmed intermittent recurrence; no owning source, assertion, deadline or skip changed. The original aggregate remains failed; no root cause was established.

## Title-tooltip (todo 0202) validation recurrence — 2026-10-27

- **Failure:** Mobile `a waiting group that fits its cap follows appended calls as it starts overflowing` retained inner scrollTop 704 instead of zero (`ToolGroupFold.spec.ts:471`) in `mise run test:browser` with nine Playwright workers (774 passed, 103 skipped, three failed).
- **Complete unchanged owner:** `mise run test:logged -- --name toolgroupfold -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts` passed (23.9 s logged).
- **Aggregate evidence:** [1155](../aggregate-validation-runs/1155-webkit-title-tooltip-0202-validation.md). The branch changes only `MobileAppShellLayout` and its tests, which this spec does not render.
- **Assessment:** intermittent recurrence; no owning source, assertion, deadline or skip changed.


## AGENTS.md review-fix validation recurrence — 2026-10-27

- **Failure:** Desktop `a waiting group that fits its cap follows appended calls
  as it starts overflowing` retained inner scrollTop 704 instead of zero at
  `ToolGroupFold.spec.ts:471` after five seconds.
- **Aggregate:** `mise run test:logged -- --name agents-md-browser-full -- mise run test:browser`,
  nine Playwright workers; 858 passed, 105 skipped, three failed (493.0 s).
  Both other failures were the native branch picker. All ten AGENTS.md approval
  browser cases passed.
- **Complete unchanged owner:**
  `mise run test:logged -- --name agents-md-baseline-fold -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts`
  passed (exit 0, 19.6 s).
- **Evidence:**
  `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.ypVY2E/agents-md-browser-full.log.gz`;
  the original Playwright trace is under
  `output/playwright/test-results/ToolGroupFold-a-waiting-gr-d43b9-ls-as-it-starts-overflowing-desktop-chromium/trace.zip`.
- **Assessment:** intermittent recurrence during concurrent repository and
  browser validation. No owning code, assertion, deadline or skip changed;
  status remains open. Case 1220 records the complete validation run.


## Structured-ticket main merge recurrence — 2026-10-28

- **Aggregate:** `mise run test:logged -- --name merge-browser -- mise run test:browser`,
  nine Playwright workers; 896 passed, 105 skipped and three failed (591.5 s).
  The mobile waiting-group case at `ToolGroupFold.spec.ts:471` received inner
  `scrollTop` 704 instead of zero after five seconds. Both other failures were
  the existing native branch-suggestion cases in `AgentLaunchDialog.spec.ts`.
- **Complete unchanged owner:**
  `mise run test:logged -- --name merge-tool-group-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --output=output/playwright/merge-tool-group-owner`
  passed all 38 cases (85.2 s).
- **Evidence:**
  `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.K0vppX/merge-browser.log.gz`;
  rerun output is under `output/playwright/merge-tool-group-owner/`.
- **Context:** merge parents `265bc5719507a52fd47758a528e05a807ff8b2db`
  and `72a5d8a1fcdce5e6d877ff11e962e158d4835708`. The conflict resolution
  changes ticket-dialog width classes; this owner and its implementation were
  unchanged. The default repository suite, static checks, public-site browser
  suite and 12 actual ticket-dialog viewport checks passed.
- **Assessment:** confirmed intermittent recurrence; no root cause established
  and no owning implementation, assertion, deadline or skip changed.
- **Native branch owner:**
  `mise run test:logged -- --name merge-native-branch-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1 --output=output/playwright/merge-native-branch-owner`
  retained both native suggestion failures (`rel` instead of `release/2.0`);
  both manual-entry cases passed (23.4 s). Evidence:
  `orkestrator-test-run.vucbt3/merge-native-branch-owner.log.gz` under the same
  host temporary directory. This remains the known non-green native picker
  limitation, not a new confirmed flake.

## Coordinator PR-tab validation, 2026-10-28

- **Recurrence:** with nine workers and five repetitions, detached
  `origin/main` `4588fa511` failed this case three times (mobile and desktop,
  704 instead of 0 at line 471); the merged branch
  `pr-review-process-8b9b35a14ee2-r1`, which changes no web or fixture code,
  failed it twice the same way.
- **Evidence:** `.orkestrator/fix-validation/r2/baseline-toolgroupfold.log`
  and `branch-toolgroupfold.log` in that checkout.
- **Assessment:** pre-existing on the target branch; no assertion, deadline or
  skip changed.


## Queued-prompt keyboard review recurrence — 2026-10-28

Preparation at `91513d96d` repeated mobile inner `scrollTop` 704 instead
of zero at line 471. `mise run test:browser` ran 1,006 cases using nine
workers, alongside the repository tests: 897 passed, 105 skipped and four
failed (478.7 s). Evidence:
`.orkestrator/review-artifacts/review-validation-23a7a6f9-6912-45a3-b66d-327817cf8f1d/validation-05.stdout.txt`.

The complete unchanged tool-group, pane and native branch owners ran
sequentially with one worker (133.8 s):

```sh
mise run test:logged -- --name recorded-browser-owners -- bunx playwright test --config e2e/playwright.config.ts AgentLaunchDialog.spec.ts PaneBreakpoint.spec.ts ToolGroupFold.spec.ts --workers=1
```

All tool-group and pane cases passed; the run reported 49 passed, one skipped
and only the two established native branch-suggestion failures. Evidence:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.t9A9Lw/recorded-browser-owners.log.gz`.
No tool-group implementation, assertion, deadline or skip changed. The
aggregate timing cause remains unproven.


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

After that final aggregate recurrence, the complete unchanged owner passed
again (exit 0, 79.0 s):

```sh
mise run test:logged -- --name tool-group-final-owner -- bunx playwright test --config e2e/playwright.config.ts ToolGroupFold.spec.ts --workers=1
```

The passing logged runner discarded its detailed output. The known native
branch-suggestion failures remain unrepaired; no unrelated implementation,
assertion, deadline or skip was changed.

## Remote project-search review recurrence — 2026-10-28

Preparation at `8ac47666e` repeated the mobile waiting-group overflow failure
at line 471 (`scrollTop` 704 instead of zero at five seconds). The recorded
`mise run test:browser` used nine workers alongside the default repository
suite: 920 passed, 105 skipped, nine failed (490.5 seconds). Six other failures
were the search assertions repaired in this change, and two were native branch
suggestions. Evidence is `validation-05.stdout.txt` under
`.orkestrator/review-artifacts/review-validation-567e75fe-4f47-4151-9031-8f6c94a373ce/`.

After the search fixes, the exact browser command was rerun through
`test:logged`: 930 passed, 105 skipped, three unrelated failures (565.0 seconds).
All tool-group cases passed in that aggregate. The complete unchanged owner
also passed alone (exit 0, 79.3 seconds):

```sh
mise run test:logged -- --name tool-group-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --output output/playwright/search-review-tool-group
```

The exact aggregate rerun's evidence is
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.ciI5We/review-repair-browser.log.gz`.
No tool-group implementation, assertion, deadline, or skip changed. This case
remains open; the aggregate cause is unproven.

## Looped Review retirement repair validation — 2026-10-29

- Original command: `mise run test:logged -- --name review-fix-browser -- mise run test:browser`.
  The component suite used nine workers and reported 926 passed, 105 skipped
  and three failed in 530.6 s. The mobile waiting-group case at
  `e2e/ToolGroupFold.spec.ts:442` received inner scrollTop 704 instead of zero
  at the five-second deadline (`:471`). Both other failures were the existing
  native branch-suggestion cases in `e2e/AgentLaunchDialog.spec.ts`.
- Complete unchanged owners: `mise run test:logged -- --name review-fix-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/AgentLaunchDialog.spec.ts --workers=1 --output output/playwright/review-fix-browser-owners`.
  All 38 ToolGroupFold cases passed. The two branch-suggestion cases still
  failed (`release/2.0` expected, `rel` received), leaving 40 passed and two
  failed in 106.7 s. The public-site stage was not reached by the aggregate.
- Evidence under the host temporary directory:
  `orkestrator-test-run.mJNZC3/review-fix-browser.log.gz` and
  `orkestrator-test-run.EKfNAV/review-fix-browser-owners.log.gz`.
- No owning implementation, assertion, timeout or skip changed. Concurrent
  worktree validation was active; timing under load remains a hypothesis,
  not an established cause. The aggregate remains failed.


## Account usage sorting review — 2026-10-29

- **Scope:** review repair `3878c7a0f` restores the private-account notice and
  adds mixed usage-row ordering coverage. The failing browser owners and their
  implementations were unchanged.
- **Preparation:** `mise run test:logged -- --name browser -- mise run test:browser`
  used nine workers: 935 passed, 105 skipped and six failed (538.0 s).
  This case failed on desktop with inner `scrollTop` 704 instead of zero.
- **Exact command rerun:** the same command used nine workers: 937 passed,
  105 skipped and four failed (518.4 s). This case recurred on mobile with
  the same mismatch. The other failures were both native branch-picker cases
  and desktop Cursor steering. The public-site stage did not run because the
  component stage failed.
- **Complete unchanged owner rerun:**
  `mise run test:logged -- --name browser-failure-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/AgentLaunchDialog.spec.ts e2e/CloseRetention.spec.ts e2e/PaneBreakpoint.spec.ts e2e/StreamingTranscript.spec.ts --workers=1 --output output/playwright/account-review-owners`
  ran the five files sequentially with one worker: 93 passed, 21 skipped and
  four failed (283.8 s). All active ToolGroupFold and PaneBreakpoint cases
  passed. Both native branch selections still received `rel` instead of
  `release/2.0`; desktop Cursor steering still reported no running turn;
  desktop streaming-find still received `unresolved` instead of `converged`.
  Those failures remain limitations, with no new isolated pass established.
- **Evidence:** preparation logs in
  `.orkestrator/review-artifacts/review-validation-2913e577-990b-4a04-8669-dd3ee445e52c/validation-05.stderr.txt`;
  rerun logs under the host temporary directory in
  `orkestrator-test-run.DHprkW/browser.log.gz` and
  `orkestrator-test-run.uneHBw/browser-failure-owners.log.gz`.
  Owner traces are under `output/playwright/account-review-owners/`.
- **Assessment:** the unchanged ToolGroupFold owner pass confirms recurrence
  of this intermittent case. No assertion, deadline, skip or owning code was
  changed. The root cause remains unestablished.

## Provider-upgrade review — 2026-10-30

The exact `mise run test:browser` repeat hit the mobile waiting-group overflow
assertion at `ToolGroupFold.spec.ts:471`: `scrollTop` stayed 704 instead of 0.
Aggregate: 981 passed, 106 skipped, five failed (8.4 min). Evidence:
`orkestrator-test-run.x5T4jf/review-browser-suite.log.gz` under the host
temporary directory. The complete unchanged owner passed alone with one
worker (78.5 s):

```sh
mise run test:logged -- --name review-browser-tool-group-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1
```

No source, assertion, timeout or skip changed. The root cause remains
unestablished; this is the existing intermittent overflow-follow case.


## Resolve tab reuse review — 2026-10-31

Preparation repeated the mobile scrollTop 704-versus-zero assertion at
`ToolGroupFold.spec.ts:471`. The exact browser-suite repeat passed this case
but failed the separate fold-threshold case (1012). The complete unchanged
ToolGroupFold owner was then included in the one-worker preparation-owner
rerun and again failed this mobile waiting-group case; all its other cases
passed. This recurrence remains unresolved and was not hidden by changing
source, assertions, deadlines or skips.

The combined three-owner rerun finished with 50 passed, one skipped and three
failed in 180.2 s (the other two failures were native branch selection).
Command and evidence are recorded in the 2026-10-31 Resolve entry in
[0382](0382-component-browser-parallel-load.md).


## Validation worker review — 2026-10-31

The exact browser check ran with `ORKESTRATOR_REVIEW_VALIDATION=1` and
`ORKESTRATOR_VALIDATION_GRANTED_WORKERS=4`:

```sh
mise run test:logged -- --name browser -- mise run test:browser
```

The mobile waiting-group case initially failed and passed its single retry;
the desktop case failed both attempts. The whole run reported 1,002 passed,
108 skipped, 13 failed and three flaky in 569.9 seconds. Evidence:
`/tmp/orkestrator-test-run.ZCNLHR/browser.log.gz`.

Both waiting-group viewport cases passed in the complete unchanged owner,
with retries disabled:

```sh
ORKESTRATOR_REVIEW_VALIDATION=0 mise run test:logged -- --name tool-group-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1 --output output/playwright/review-tool-group-owner
```

The owner remained non-green: 35 passed and three failed in 166.2 seconds.
Mobile and desktop fold-threshold cases failed with 9 and 7 pixel gaps
(1012), and the mobile live-group-below-reader case timed out awaiting
`scrollend` at line 173. A separate isolated application browser run was active
on its own profile and server. Evidence:
`/tmp/orkestrator-test-run.j3n9O4/tool-group-owner.log.gz`.
No source, assertion, timeout or skip changed. Overflow-follow remains open.

## Auto-merge main-merge validation — 2026-10-31

The nine-worker `mise run test:logged -- --name merge-feature-browser -- mise run test:browser` run repeated the mobile waiting-group failure at line 471 (`scrollTop` 704 instead of zero). It finished with 1,019 passed, 108 skipped and three failed in 607.7 s logged; the other two failures were native branch selection.

The complete unchanged ToolGroupFold and AgentLaunchDialog owners ran sequentially with one worker:

```sh
mise run test:logged -- --name merge-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts e2e/AgentLaunchDialog.spec.ts --workers=1
```

All 38 ToolGroupFold cases passed; both native branch-selection cases still failed (40 passed, two failed overall; 103.5 s logged). This confirms the existing intermittent overflow-follow recurrence. No owning source, assertion, timeout or skip changed. Evidence under the host temporary directory: `orkestrator-test-run.xHtE03/merge-feature-browser.log.gz` and `orkestrator-test-run.OdWuh9/merge-browser-owners.log.gz`. The aggregate remains failed.

### Environment terminology preparation (2026-11-02)

- **Run:** `mise run test:browser` during preparation of `rename-environment-kinds-fbee095fc40a-r1` (wording-only branch; no ToolGroupFold source or spec change). The aggregate reported 9 failed, 3 flaky and 1,147 passed in 11.1 min.
- **Failure:** desktop `a waiting group that fits its cap follows appended calls as it starts overflowing` (now `e2e/ToolGroupFold.spec.ts:442`) failed its first attempt on a `toBe` comparison and passed on retry.
- **Isolated rerun:** `ORKESTRATOR_E2E_PORT=1488 mise run test:logged -- --name ek-branch-stream-4 -- bunx playwright test --config e2e/playwright.config.ts e2e/StreamingTranscript.spec.ts:361 e2e/ToolGroupFold.spec.ts:442 --retries=0` passed, exit 0, in 4.3 s; the same pair also passed three earlier logged runs.
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.KtcBbJ/browser.log.gz`. Cause remains unconfirmed.


## Resolution — 2026-11-06

- **Root cause:** a follow from the previous append was still live when the
  reader scrolled to the top. Virtuoso delivers `atBottomStateChange` through
  a 50 ms debounce, so the group's `following` state was still true, and it
  keeps `scrollingInProgress` true for at least 150 ms after a follow's last
  list refresh (up to 1.2 s). `INNER_FOLLOW` ignored the at-end flag Virtuoso
  passes it, which is `isAtBottom || scrollingInProgress`, so an append inside
  that window scrolled the reader back to the end. A per-frame probe of the
  failing run showed the click 15 to 30 ms after the reader's scroll event,
  and the same scroller then jumping to 704.
- **Fix:** `apps/web/src/components/chat/NativeMessage.tool-group.tsx`.
  `INNER_FOLLOW` honours Virtuoso's flag, and an upward scroll away from the
  inner end while following calls the patched `cancelPendingNavigation` and
  stops following at once, as `transcript-scroll-controller.ts` already does
  for the transcript.
- **Before:** `mise run test:logged -- --name tgf442-repro2 -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts:442 --repeat-each=40 --workers=5 --retries=0`
  failed 4 of 80 (scrollTop 704 instead of 0 at `:471`) on the
  `transcript-list-rerender` branch. With only the `INNER_FOLLOW` change,
  80 repeats failed 2 of 160.
- **After:** the same command with `--repeat-each=80` passed 160 of 160
  (367.5 s), as did a 160-run diagnostic copy of the case. The complete owner
  passed with one worker (`--workers=1 --retries=0`, 145.0 s).

## Recurrence check — 2026-11-11 (no recurrence; stays resolved)

Today's nine-worker `mise run test:browser` failures in this owner were
recorded against 1012, 0793 and 9980; none was this case's `scrollTop` 704
instead of 0. `mise run flaky:recurrence -- 0747 --base "$(git merge-base HEAD origin/main)" --registry-ref origin/main`
(base `51456e887`) answered "resolved, and the base contains its fix
(`e1b83430d7`)", so a failure would be a real recurrence, but none was found:

- `ORKESTRATOR_E2E_PORT=1493 mise run test:logged -- --name tgf-full-before -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --repeat-each=5 --workers=9 --retries=0`
  passed 190 of 190 (host load average 28 to 96 from other worktrees).
- The same case under 80 unpinned burners
  (`bun scripts/test-under-contention.ts --burners 80`, `--repeat-each=10 --workers=9`)
  and under CDP CPU throttling (`Emulation.setCPUThrottlingRate` 6, 10 and 20
  on a scratch copy of the spec) failed only by page-load or 30 s test
  timeouts at 20x and under 80 burners, never by the recorded assertion.

Status stays `resolved`.

## Recurrence — 2026-11-13 (container live evidence review repairs)

Desktop `a waiting group that fits its cap follows appended calls as it starts overflowing` (`e2e/ToolGroupFold.spec.ts:518`) failed in (b) and (d): `expect(locator).toBeVisible()` found no element. It passed in (a), (c) and (e). `mise run flaky:recurrence -- 0747 --base 17d28238c` answered that the base contains the fix (`e1b83430d7`) and that this is a real recurrence, so the case is reopened.

Branch `container-live-evidence-4156bad5e3b0-r1` at `eedd4f1ba`, base `17d28238c098b4443d1289df5c4ed75e7cc2802e`, Linux x86_64 (Linux host B, x64, 16 cores, shared with other worktrees' suites), Bun 1.4.4. The branch changes no file under `apps/web`, `packages`, `apps/desktop` or `e2e` (backend tests, the preview worker's seccomp profile, a CI workflow and docs only). Runs: (a) `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name address-browser-2 -- mise run test:browser` (one retry per test): 22 failed, 11 flaky, 154 skipped, 1,697 passed (41.1 m), host load average 22 to 50 on 16 cores; (b) the 13 failing owners together with `--workers=2`: 2 failed, 5 skipped, 249 passed (5.1 m); (c) to (e) `mise run test:logged -- --name toolgroupfold-alone -- bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts --workers=1` three times on a quiet host (load average 3 to 5): 1 failed, 38 passed (1.5 m); 3 failed, 36 passed (1.7 m); 1 failed, 38 passed (1.5 m). The complete owner never ran green alone in these four runs, and a different case failed each time, so this records intermittence in the unchanged owner, not a branch regression. The cause is unconfirmed. 

## Triage note (2026-11-15)

Not changed. The recorded failures are value mismatches in real scroll/layout measurements (scroll offsets, fold gaps, sampled frames), not expired waits, so a larger Playwright budget does not address them; each needs its own live reproduction (WebKit, CPU throttling) first. Stays `open`; nothing verified in this pass.

## Recurrence — 2026-12-06 (efficiency 2008 build)

The mobile/desktop case `a waiting group that fits its cap follows appended calls as it starts overflowing` (`e2e/ToolGroupFold.spec.ts:572`) failed once in the full component suite. The failure message was not read because the runner's artifact directory is off limits to this worker. `mise run flaky:recurrence -- 0747 --base 064bbf4bb` answered "open. Record the failure as a recurrence".

Branch `gateway-terminal-work-79e4287be5c5-r1` at `a298886b8`, base `064bbf4bb`, Linux x86_64 (Linux host A, shared with other worktrees' suites; load average 11 to 18 on 16 cores afterwards), Bun 1.4.4. The branch changes the gateway, push hub, terminal history and runtime, the renderer terminal transport and the legacy terminal buffer save; it changes nothing under `apps/web/src/components/chat` or `e2e`. Runs:

- `mise run test:logged -- --name test-browser -- mise run test:browser`: 1 failed (this case), 166 skipped, 2,049 passed (15.3 m).
- `mise run test:logged -- --name toolgroupfold -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/ToolGroupFold.spec.ts`: the complete owner passed (23.1 s).

Status stays `open`; the cause is unconfirmed.

## Investigation (2026-12-08)

Branch `flaky-web-ui-9dd57a63722b-r1`, base `922113751` (`main`). No commit on
`main` since 2026-11-13 changes this test or the inner group's follow:
`055d961ac` changed other tests in the spec. Not reproduced; stays `open`.

- **Runs** (test now at `e2e/ToolGroupFold.spec.ts:615`):
  - The complete owner alone, `mise run test:logged -- --name tgf-owner -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts --workers=1 --retries=0 --output output/playwright/flaky-tgf e2e/ToolGroupFold.spec.ts`:
    passed (80.2 s).
  - `--workers=8 --repeat-each=10 -g "growing|survives nearby|waiting group"`:
    this case passed 20 of 20 (host load average 10 to 30).
  - With Chromium throttled 6x (`Emulation.setCPUThrottlingRate`, temporary
    `beforeEach` in the spec), `--workers=8 --repeat-each=40 -g "waiting group"`
    (`--name tgf-0747-thr6-unpatched`): 80 of 80 passed; at 10x
    (`--name tgf-9980-0747-thr10`, `--repeat-each=16`): 32 of 32 passed.
  - With case 0793's Virtuoso patch, 80 of 80 passed at 6x and 32 of 32 at 10x,
    and the whole owner passed `--repeat-each=5 --workers=9` (one unrelated
    failure, see 0793).
  - `bun scripts/test-under-contention.ts --burners 16` could not start the
    fixture server within Playwright's 120 s `webServer` timeout, so it gave no
    result.
- **A mechanism that produces this test's failure:** a first draft of 0793's
  patch kept Virtuoso's scroll direction "up" after the browser clamped the
  inner list. A follow's `scrollTo` past the new end is clamped when appended
  calls measure shorter than their 40 px estimate (936 → 896), and Virtuoso
  reads 480 → 448 as an upward move. Its upward compensation then answered
  the follow's own measurement with `scrollBy(-8)`. The inner list stopped
  8 px from its end and stopped following, and 14 of 80 runs failed the
  `gap <= 2` polls (lines 632 and 636). Without the patch, the stock 50 ms reset
  ran before that measurement in every run here. A recurrence whose
  measurement lands inside that 50 ms window would fail the same way, and
  later the `tool-5027` or `Fold 36` locators would find nothing (2026-11-13
  `toBeVisible` "no element"). This is a candidate only: no unpatched run
  failed, and the 2026-12-06 message was never read.
- **Needed:** the failure message and trace of the next recurrence. If it is
  `gap` 8 or a lost follow, a probe of the inner scroller's `scrollBy` calls
  with Virtuoso's direction would confirm the mechanism above. The fix would
  then belong in the inner list's follow (re-pin while `following` after a
  compensation) or in the patch's clamp rule.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The [six-worker Chromium run](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16) used four cores, four repetitions and no retries. Overflow follow passed 8/8 across both layouts.

Still open. Capture scroll writes around the upward gesture on a miss to distinguish follow from size compensation. No pull back to 704 or shortfall appeared.

## Progress note validation (2026-12-22)

- Base `120eaf34a9ff3887499bcef654330872f825d0b0`, head `dcc117a62a74f367542bfaefad205b958050fa1d`. The recurrence check returned `open`.
- `e2e/ToolGroupFold.spec.ts:664` — `a waiting group that fits its cap follows appended calls as it starts overflowing`.
- `mise run test:logged -- --name note-test-browser --show-output -- mise run test:browser` on Linux with five workers. The component run had 2,367 passes, 179 skips and two failures (21.4 min).
- Desktop Chromium timed out at line 673 after 30 seconds waiting for tool-5011 to be visible. The inner viewport contained no matching element. This failed before the first append, so it gives no evidence about scroll compensation during overflow.
- Isolated rerun with `mise run test:logged -- --name note-group --show-output -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts ToolGroupFold.spec.ts` — 41 passed, 1 skipped (22.0 s).

## Selective test pipeline address-findings (2026-12-23)

- Base `bd810837c4bfc1c34fa1d3bf39b09149ff7407d5`, head `70bc3edb4` on `selective-test-pipeline-5e73c901476a-r1`. The recurrence check returned `open`.
- `mise run test:logged -- --name fix-browser-4 -- mise run test:browser` on Linux with six workers and no retries: 2,484 passed, 193 skipped, one failed (10.0 min). Three full runs earlier that evening, on the same branch, passed this case.
- Desktop Chromium failed at line 673 as on 2026-12-22: 30 seconds without an element for tool-5011, before the first append.
- The unchanged file passed alone with the default workers: 41 passed, 1 skipped (15.4 s).
- The branch changes no transcript code. No assertion, deadline or skip changed.

## Resolution (2026-12-30)

- **Root cause:** a product fault: the click was lost. Playwright scrolls the
  button into view (44 px up) and presses before the browser has sent the `scroll`
  event, so the list still counted the reader as following the end. It then
  mounted the focus-protected rows during the press instead of after it. The list
  shrank by 465 px, the browser clamped the offset, the button moved, and the
  release hit another element. The group therefore never opened, and tool-5011 was
  never on the page. This matches both sightings of 22 and 23 December, which
  failed before the first append with no element for tool-5011.
- **Fix:** the press rule asks whether the list is following *and* at its end
  (`followsAtEnd` in
  `apps/web/src/lib/transcript-scroll/transcript-scroll-controller.ts`, used by
  `VirtualizedMessageList.tsx`). A list that is not at its end waits for the press
  to finish. `ToolGroupFold.spec.ts` has a test that scrolls and presses in one
  task.
- **Reproduced:** yes — a probe logged the pointer targets of one lost click in
  640 on the old build. The new test failed 20 of 20 on the old build (the button
  moved 43.5 to 44 px) and passed 20 of 20 after. The click probe then lost 0 of
  1,280. The older symptom, a scroll offset of 704 instead of zero, was not
  reproduced; it was repaired on 2026-11-06 and no later sighting records that
  offset. The 2026-11-13 failure was also a missing element, and the message of
  2026-12-06 was never read.
- **Stress:** `bunx playwright test --config e2e/playwright.config.ts
  e2e/ToolGroupFold.spec.ts e2e/StreamingTranscript.spec.ts
  e2e/VirtuosoFollow.spec.ts e2e/GraphRunFlow.spec.ts --workers=14
  --repeat-each=10 --retries=0` against a prebuilt fixture, both Chromium
  projects, load average 78 to 137 on 16 cores: 860 passed, 20 existing skips,
  none failed. In WebKit, some `ToolGroupFold.spec.ts` cases fail on both the
  original and the fixed build. CI does not run this spec in WebKit. macOS was not
  tested.
