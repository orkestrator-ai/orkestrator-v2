# Modal-width main-merge validation

Current path for the recorded account file is `apps/backend/src/core/agent-accounts/accounts.test.ts`.

- **ID:** 0630
- **Status:** resolved
- **Observed:** 2026-10-21
- **Merge baseline:** `1a365c12069dc8f8b2333a9cc608434378e28f8c`
- **Merged main:** `4608d8299`
- **Scope:** All 311 merged paths changed from the pre-merge HEAD, plus this validation record.
- **Conflict:** `PreviewServiceDialog.tsx` retains `sm:max-w-md` and main's
  `onCloseAutoFocus` callback. No test assertion, timeout or skip was changed.

## Confirmed flakes

The complete repository command (`mise run test`, through `test:logged`)
finished in 1023 seconds. Bridge and protocol-lockfile groups passed; workspace
and root/support groups failed on the five cases discussed below. No group
hit its watchdog or output bound. The workspace package results were: protocol
1721 passed, public web 41 passed, desktop 1105 passed, toolchain 91 passed,
CLI 148 passed, web 8618 passed/1 failed, and backend 9903 passed/2 failed.
The root/support group reported 3171 passed, 1 skipped, 2 failed and one error
associated with the disk-report timeout.

The component browser command used dedicated ports because port 1422 belonged
to another checkout:

```sh
ORKESTRATOR_E2E_PORT=21422 ORKESTRATOR_PUBLIC_E2E_PORT=24423 mise run test:logged -- --name merge-browser-owned-port -- mise run test:browser
```

It reported 367 passed, 80 skipped and seven mobile failures: one DesignCanvas
timeout, three PaneBreakpoint startup failures, two SetupRecovery missing-overlay
failures, and one TerminalCornerToolbar touch-history failure. Every complete,
unchanged owning file then passed sequentially with one worker (74.6 seconds):

```sh
ORKESTRATOR_E2E_PORT=21422 mise run test:logged -- --name merge-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/DesignCanvas.spec.ts e2e/PaneBreakpoint.spec.ts e2e/SetupRecovery.spec.ts e2e/TerminalCornerToolbar.spec.ts --workers=1
```

The public-site suite, which the initial component failure prevented from
starting, passed separately with `ORKESTRATOR_PUBLIC_E2E_PORT=24423` and
`--config e2e/public-site/playwright.config.ts --workers=1` (18.4 seconds).
Related existing cases are 0174, 0342, 0351 and 0237.

The repository aggregate also reported these failures whose unchanged owners
passed on rerun:

| Owner | Aggregate failure | Rerun |
| --- | --- | --- |
| `tests/unit/disk-report.test.ts` | Five-second timeout, subprocess status null | Passed in a sequential two-owner run with Pi vendoring; the Pi case still failed. Related case 0259. |
| `apps/web/src/components/chat/rich-transcript.long-fixture.test.tsx` | `bounded concurrency and queues; caches converge within bounds over 20 scroll/expand cycles` exceeded 120 seconds | Whole owner passed alone in 44.1 seconds. |
| `apps/backend/tests/tmux-commands.test.ts` | `generated blocking hooks use an integer timeout and fail closed on expiry` expected three timeout records, observed two | Whole owner passed alone in 16.2 seconds. Related case 0141. |
| `apps/backend/src/core/agent-accounts.test.ts` | `the same login cannot be added twice` left an extra account directory | Whole owner passed alone in 8.8 seconds. Related case 0239. |

Reruns used `mise run test:logged` and `bun test` with explicit file paths and
`--parallel=1 --only-failures`; the backend owner used the Node-only preload.
Host contention is a hypothesis, not an established cause.

The isolated-stack browser command reported 28 passed, 42 skipped and one
failure in `browser-gateway.spec.ts`: the narrow host-picker case could not
click Repository settings within 15 seconds. Its disposable profile
`qa-browser-d853a9d5-266` was stopped and reset by the runner. The complete,
unchanged gateway owner then passed alone on a fresh credential-free fixture
profile in 188.1 seconds:

```sh
ORKESTRATOR_AGENT_TEST_PROFILE=merge-modal-gateway-173c590 ORKESTRATOR_AGENT_TEST_RUN_ID=merge-modal-gateway-173c590 mise run test:logged -- --name merge-gateway-owner -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/browser-gateway.spec.ts --workers=1
```

That profile was stopped and reset after the rerun. This occurrence is a
confirmed flake; earlier unresolved gateway observations remain in case 0623.

## Pi vendoring reruns

Pi runtime vendoring timed out in the aggregate and the first two unchanged owner
reruns, including one after the component and isolated-stack browser suites
finished. The latter reported three passed and one failed in 31.8 seconds.
After the entire repository aggregate finished, the complete unchanged owner
passed alone in 10.9 seconds:

```sh
mise run test:logged -- --name merge-pi-owner-after-aggregate -- bun test ./tests/unit/pi-bridge-vendor.test.ts --parallel=1 --only-failures
```

This final rerun establishes a flake for this occurrence (related cases 0178
and 0514). No Pi implementation, dependency or assertion changed during this
merge. Every failing owning file eventually passed unchanged; the original
aggregate and browser suite exit statuses remain failed.

## Evidence

Private artifacts under the host temporary directory:

- `orkestrator-test-run.SO82HY/merge-browser-owned-port.log.gz`
- `orkestrator-test-run.jDNmj8/`: repository aggregate group logs.
- `orkestrator-test-run.LnLLy3/merge-root-failed-owners.log.gz`: disk-report
  passed, Pi runtime staging still hit its 30-second deadline (8 passed, 1 failed).
- `orkestrator-test-run.B5TowQ/merge-pi-owner-after-browser.log.gz`: Pi staging
  remained non-green on the second owner rerun, before the final passing rerun.
- `orkestrator-test-run.P7rIlw/merge-real-stack-browser.log.gz`: isolated-stack
  browser failure and successful profile cleanup.

Passing checks also included both frozen dependency installations, version drift,
formatting after the imported ActionBar prose was formatted, lint, all typechecks,
all workspace builds, focused modal regression tests and the complete Electron
suite. iOS, Docker opt-in and billed-provider suites were outside this merge's
validation scope.

## Subsequent main refresh — 2026-10-21

Merged `40dd964b1` into pre-merge HEAD `26004e12e`. The only conflict was the
index: main and this branch had independently allocated 0626. Both records
were retained; this record became 0627. The register test also caught the
missing `Status` field in this earlier record; adding it made the complete
unchanged `tests/unit/flaky-tests-index.test.ts` owner pass (1.5 seconds).
That was a documentation defect, not a flake.

The 49 changed paths, including automatically merged source and tests, were
included in validation. Formatting, lint, all typechecks and focused renderer
owners passed. No runtime code, assertion, timeout or skip was changed to
address the observations below.

- `main-refresh-browser` (`mise run test:browser`, dedicated ports 21422 and
  24423) reported 373 passed, 81 skipped and 16 failures. All complete affected
  owners passed unchanged sequentially with one worker in 150.6 seconds:
  `AgentUsage`, `DesignCanvas`, `GitHubCliSetup`, `NativeHeldSend`,
  `PaneBreakpoint`, `SetupRecovery`, `ClaudeInteractions`, `GlobalStyles` and
  `MonacoRuntime` under `e2e/`. Public-site browser coverage passed separately
  with one worker in 33.0 seconds.
- The isolated full browser suite reported 27 passed, 42 skipped and two
  failures: the narrow gateway picker and the design-canvas hidden-file pane
  persistence assertion (the latter matches case 0380). The complete gateway
  owner passed unchanged on fresh profile `merge-main-refresh-173c590` in
  272.2 seconds. The complete design owner passed through
  `mise run test:agent:design:isolated` in 69.3 seconds. All three disposable
  profiles were stopped and reset.
- The aggregate fake Codex subprocess probe exceeded five seconds; its complete
  unchanged owner passed alone with the Node preload in 0.4 seconds (case 0210).
- Disk-report timed out at five seconds; its complete unchanged owner passed
  alone in 5.2 seconds.
- The long-transcript fixture exceeded 120 seconds; its complete unchanged
  owner passed alone in 43.5 seconds.
- OpenCode execution-policy conformance exceeded 20 seconds and the Mermaid
  watchdog exceeded its nine-second elapsed bound. Both complete unchanged
  backend owners passed sequentially with the Node preload in 47.2 seconds.
- Pi runtime vendoring exceeded 30 seconds in the aggregate; its complete
  unchanged owner passed alone after the aggregate finished in 10.8 seconds.

The complete aggregate finished in 1151.9 seconds. Its original workspace,
root/support and bridge group exits remained failed; the protocol lockfile
check passed. Every failing test passed on a complete owning-file rerun;
the registry metadata case required the correction described above, and all
other owners passed unchanged. The initial concurrent `build:all` also hit
ENOENT reading a generated renderer asset during precompression; this was
tracked separately from test failures. The final standalone `build:all` passed
after the other jobs ended (cached production builds were restored).

All commands used `test:logged`; direct Bun reruns used explicit paths and
`--parallel=1 --only-failures`. Private failure artifacts:
`orkestrator-test-run.Xf0fAN` (aggregate groups),
`orkestrator-test-run.zj23KS` (component browser), and
`orkestrator-test-run.TV7Wnr` (isolated browser), below the host temporary
directory. Electron, Docker opt-in, iOS and billed-provider suites were not
rerun because this refresh changed none of their owning code.

## ScheduleWakeup follow-up main merge — 2026-10-21

Merged main `01752fea471465b65eb79a442f111c968093a2d0` into pre-merge
HEAD `6976195373e3cbbb0683128269b0f9bacb05d2ca`. Reviewed every merged path
relative to that baseline, including the attachment geometry cache, review
columns, browser fixtures/tests and flake records. Conflict resolutions retain
both branches' Pi observations and index history; the streaming-selection case
was renumbered to 0631 because main already uses 0628. Main's modal-width case
rename to 0630 is retained. No product or test source was edited during resolution.

- `mise run format:check`, `mise run lint`, `mise run typecheck`, and production `mise run build` passed. Lint retained warnings with no errors.
- Focused complete owners `NativeMessage.test.tsx`, `image-preview-cache.test.ts` and `StructuredReviewReportView.test.tsx` passed (`merge-ui-owners`, 3.3 seconds). The flake-index contract, changed-document local links and tracked-file conflict-marker scans passed.
- The testing guide's GNU-tool PATH with `mise run test:logged -- --name merge-full-tests -- mise run test` completed in 575.5 seconds. Bridges and protocol regeneration passed. Web passed 8702 tests, desktop 1105, protocol 1722, public web 41, CLI 148 and toolchain 91. Backend reported 9894 passed, 80 skipped and one failed across 9975 tests; root reported 3186 passed, one skipped and one failed across 3188 tests.
- Both repository failures passed their complete unchanged owners: the firewall GitHub-range deadline in 32.3 seconds (`merge-firewall-owner`, case 0192), and the cooperative validation-worker `incomplete` result in 40.3 seconds (`merge-validation-worker-owner`, case 0227). No assertion, timeout or skip changed. The aggregate exit remains failed.
- `ORKESTRATOR_E2E_PORT=21521 ORKESTRATOR_PUBLIC_E2E_PORT=24521 mise run test:logged -- --name merge-browser -- mise run test:browser` reported 398 passed, 81 skipped and one failed (268.4 seconds). The changed attachment and review-layout cases passed at both viewport sizes.
- The mobile native branch-picker test in `e2e/AgentLaunchDialog.spec.ts:7` expected `release/2.0` but retained `rel` after its five-second wait. Its complete unchanged owner reproduced the same failure with `ORKESTRATOR_E2E_PORT=21521 mise run test:logged -- --name merge-branch-picker-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts --workers=1` (three passed, one failed; 17.8 seconds logged). This is an unresolved validation limitation, not a confirmed flake. The branch-picker test and implementation were not changed by this merge.
- Public-site browser coverage passed separately with `ORKESTRATOR_PUBLIC_E2E_PORT=24521 mise run test:logged -- --name merge-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts` (12.2 seconds), because the component failure prevented the combined task from reaching it.
- `mise run test:logged -- --name merge-isolated-browser -- mise run test:agent:browser:isolated` passed (516.1 seconds). Its credential-free profile `qa-browser-4f5142bf-dbe` was stopped and reset by the runner. Provider scenarios unavailable without credentials remain explicit skips. No live launcher for this profile remains.

Evidence below the host temporary directory: `orkestrator-test-run.d10zQ4/`
contains the complete group logs and summary; outer full-suite evidence is
`orkestrator-test-run.ARLkL2/merge-full-tests.log.gz`. Component browser evidence
is `orkestrator-test-run.FX8kG3/merge-browser.log.gz`; persistent branch-picker
owner evidence is `orkestrator-test-run.98Ltem/merge-branch-picker-owner.log.gz`.
Passing isolated-suite summary is in `orkestrator-test-run.OjQyhR/summary.json`.

Dedicated Electron, Docker lifecycle, billed provider and iOS qualification
were not selected: the incoming code changes affect attachment/review layout,
with no Electron, Docker lifecycle or iOS implementation changes. Browser
coverage includes transcript remount geometry and the isolated app flows.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - Mobile `DesignCanvas` timeout (`e2e/DesignCanvas.spec.ts`):
    [0174](../design-canvas-and-artifacts/0174-design-canvas-parallel-browser-timeout.md)
    (resolved).
  - `PaneBreakpoint` startup failures (`e2e/PaneBreakpoint.spec.ts`):
    [0342](../web-ui/0342-pane-breakpoint-terminal-startup.md) (resolved),
    [0351](../web-ui/0351-pane-breakpoint-parallel-startup.md) (open).
  - `SetupRecovery` missing overlay and `NativeHeldSend` (`e2e/*.spec.ts`):
    [0382](../web-ui/0382-component-browser-parallel-load.md) (open).
  - `touch history is visible and opens on tap at phone and tablet widths`
    (`e2e/TerminalCornerToolbar.spec.ts`):
    [0237](../web-ui/0237-terminal-toolbar-reload-duplicate-ready.md) (open).
  - Disk report timeouts (`tests/unit/disk-report.test.ts`):
    [0259](../environments-and-containers/0259-disk-report-aggregate-timeout.md)
    (resolved).
  - `bounded concurrency and queues; caches converge within bounds over 20
    scroll/expand cycles`
    (`apps/web/src/components/chat/rich-transcript.long-fixture.test.tsx`):
    [0627](../native-agents-and-transcripts/0627-long-transcript-fixture-aggregate-timeout.md)
    (open).
  - `generated blocking hooks use an integer timeout and fail closed on expiry`
    (`apps/backend/tests/tmux-commands.test.ts`):
    [0141](../backend-services-and-tooling/0141-tmux-generated-blocking-hooks-under-the-aggregat.md)
    (resolved).
  - `the same login cannot be added twice`
    (`apps/backend/src/core/agent-accounts/accounts.test.ts`):
    [0239](../backend-services-and-tooling/0239-agent-account-duplicate-directory-cleanup.md)
    (resolved).
  - Narrow gateway host picker (`e2e/agent-testing/browser-gateway.spec.ts`):
    [0494](../previews-annotations-and-gateway/0494-gateway-picker-diff-and-fixture-visibility.md)
    (open).
  - Pi runtime vendoring (`tests/unit/pi-bridge-vendor.test.ts`):
    [0178](../agent-bridges/0178-pi-vendor-runtime-aggregate-timeout.md)
    (resolved).
  - Main-refresh component owners: `AgentUsage`
    [0749](../web-ui/0749-agent-usage-browser-startup-timeout.md) (resolved),
    `GitHubCliSetup`
    [9947](../environments-and-containers/9947-github-cli-setup-poll-alert-under-load.md)
    (open), `ClaudeInteractions`
    [0252](../native-agents-and-transcripts/0252-claude-paused-question-route-disposal.md)
    (resolved), `GlobalStyles`
    [9856](../web-ui/9856-globalstyles-reduced-motion-page-crash.md) and
    [0206](../web-ui/0206-globalstyles-touch-geometry-not-coarse-pointer.md)
    (open), `MonacoRuntime`
    [9865](../web-ui/9865-monaco-runtime-browser-startup.md) (resolved), and
    the rest as above.
  - Design-canvas hidden-file pane persistence
    (`e2e/agent-testing/design-canvas.spec.ts`):
    [0380](../design-canvas-and-artifacts/0380-design-text-fallback-pane-persistence.md)
    (open).
  - Fake Codex subprocess probe
    (`bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts`):
    [0210](../agent-bridges/0210-fake-codex-process-timeout.md) (open).
  - Mermaid watchdog elapsed bound
    (`apps/backend/src/core/transcript-artifacts/mermaid-render.test.ts`):
    [9866](../design-canvas-and-artifacts/9866-mermaid-watchdog-aggregate-deadline.md)
    (resolved).
  - Firewall GitHub-range deadline (`tests/unit/firewall-policy.test.ts`):
    [0192](../environments-and-containers/0192-firewall-bootstrap-shell-timeout.md)
    (resolved).
  - Cooperative validation-worker `incomplete` result
    (`apps/backend/src/core/review-validation-worker.test.ts`):
    [0227](../coordinator-and-multi-review/0227-validation-cooperative-groups-incomplete.md)
    (resolved).
  - `selects a native branch suggestion with the keyboard and confirms`
    (`e2e/AgentLaunchDialog.spec.ts`): not a flake (reproduced in the
    complete owner alone). The register metadata failure and the
    `build:all` ENOENT are not test flakes.
- **Still uncovered:**
  - OpenCode execution-policy conformance
    (`apps/backend/src/core/conformance-execution-policy.test.ts`) - last
    observed 2026-10-21, exceeded the file's explicit 20 s budget
    (`timeoutMs: 20_000`, still set on `HEAD`); no owning case. Case
    [0740](0740-agent-accounts-sign-in-0003-validation.md) records a version
    mismatch in this file, a different symptom.
- **Tried:** searched every group index for `conformance-execution-policy`,
  `execution policy` and `opencode`; only Claude live qualification cases
  (1125, 1165, 1201) and aggregate records match. No rerun (the file runs the
  real pinned OpenCode CLI).
- **Needed:** an owning case for the OpenCode execution-policy conformance
  timeout in agent-bridges or backend-services-and-tooling, with an isolated
  rerun, or a note there that no recurrence has been seen since 2026-10-21.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. Checked vendor CLI selection. The PATH installation is
under 2.2.5 and the manifest requires 2.5.1. Default discovery reads the installed
app toolchain, excluded here. Repeat the offline policy owner with a disposable
pinned executable and measure CLI startup separately from the 20 s operation.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| OpenCode execution policy, 20 s limit | `apps/backend/src/core/conformance-execution-policy.test.ts` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

Cases linked above that are still open:
[0351](../web-ui/0351-pane-breakpoint-parallel-startup.md),
[0382](../web-ui/0382-component-browser-parallel-load.md),
[0494](../previews-annotations-and-gateway/0494-gateway-picker-diff-and-fixture-visibility.md),
[9856](../web-ui/9856-globalstyles-reduced-motion-page-crash.md),
[0206](../web-ui/0206-globalstyles-touch-geometry-not-coarse-pointer.md).

The other 15 unit test files named here that still exist also ran under load; 13
passed every run.

- `accounts.test.ts`: own case, fixed on `main` during these runs,
  [10742](../backend-services-and-tooling/10742-accounts-post-login-lookup-not-awaited.md).
- `rich-transcript.long-fixture.test.tsx`: over its 120 s limit in both runs on a fifth of
  a core; own case, reopened,
  [0627](../native-agents-and-transcripts/0627-long-transcript-fixture-aggregate-timeout.md)
  (open).

Closed: nothing in this file is left without an owner.
