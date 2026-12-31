# Merge-readiness review validation

Current path for the relocated file: `apps/backend/src/core/native-agent/service-reconciliation.test.ts`.

- **ID:** 1254
- **Status:** resolved
- **Date observed:** 2026-10-28
- **Implementation commit:** `92f8a1f92`

The review fixes require confirmation after PR monitoring resumes, veto a
conflicting or unknown monitor reading, clear predecessor mergeability when
setting another PR, and suppress remote readiness until leaf monitor health
is relayed. Regression coverage includes the runtime persistence effect,
persisted/reloaded mergeability, in-memory PR replacement, remote search,
remote sidebar and remote mobile titles.

## Focused validation

All changed-file Bun owners passed through `test:logged`: the readiness
adapter, project search, environment store, AppShell, federation UI, PR monitor
service/lifecycle/runtime and agent-completion integration owners. The slow
integration owner also passed separately (2.3 s). Both package typechecks and
format/lint checks of edited source files passed. The focused
`e2e/MergeReadyShimmer.spec.ts` browser owner passed both viewports (9.0 s),
including normal motion, reduced motion and forced colors.

The preparation command from the repository root matched no integration
tests again because the root test config excludes backend sources. The
corrected invocation passed:

```sh
mise run test:logged -- --name pr-monitor-agent-completion -- bun test --cwd apps/backend ./src/core/git/pr-monitor-agent-completion.integration.test.ts --parallel=1 --only-failures
```

`docs/development/testing-guide.md` now records the package-cwd requirement
and the distinction between `bun test --cwd …` and `bun --cwd … test`.

## Default suite reruns

The final exact `mise run test` rerun ran through:

```sh
mise run test:logged -- --name review-default-final -- mise run test
```

The command exited 1 after 639.9 s with seven failures outside the edited
paths. The renderer suite passed all 10,356 tests; the backend reported 10,161
passes and four failures, bridges two failures, and root tests one failure.
Complete owner reruns:

| Owner | Aggregate failure | Separate owner result |
| --- | --- | --- |
| `bridges/codex-bridge/src/runtime-env.test.ts` | Runtime helper refresh timed out at 15,149.59 ms | Passed, 0.6 s; tracked in 0093 |
| `bridges/codex-bridge/src/commands/codex-command-catalogue.test.ts` | Failed-settling-read case timed out at 2,063.97 ms | Passed, 1.6 s; a preceding two-owner run reproduced the documented pre-plugin stale/ready race (0791) |
| `apps/backend/src/core/native-agent-service-reconciliation.test.ts` | Shared observations fixture received zero HTTP requests | Passed, 15.3 s; tracked in 0672 |
| `apps/backend/src/core/public-api/test-support.test.ts` | Restart case exceeded 5 s | Passed, 6.2 s; tracked in 1240/1245 |
| `apps/backend/tests/standalone-ready.test.ts` | Observed SIGKILL before the first grace-period assertion (136.57 ms) | Passed, 0.9 s; tracked in 0491 |
| `apps/backend/src/core/features/planning.test.ts` | Dispatch-time timeout case saw `failed` instead of `running` (222.85 ms) | Passed, 9.6 s |
| `tests/unit/disk-report.test.ts` | Isolated checkout report/fix case exceeded 5 s | Passed, 6.4 s |

Owner commands use `bun test --cwd <package> ./<owner> --parallel=1
--only-failures` through `test:logged`; disk-report uses its root-relative
`./tests/unit/disk-report.test.ts` path. No implementation, assertions,
timeouts or skips in these owners changed. The cause of the intermittent
failures is not established.

Evidence is under the host temporary directory:
`orkestrator-test-run.iYpePC/` (aggregate group logs) and
`orkestrator-test-run.y3yArt/` (logging wrapper).
The earlier rerun repeated Claude runtime preference retention (1221), whose
unchanged owner passed separately in 2.2 s. Preparation's fsmonitor deadlines
(1253) passed their unchanged owner separately in 12.6 s. Those recurrences
are also recorded in their existing cases.

## Browser and Docker limitations

The default fixture port belonged to another checkout. Its process was left
alone; the browser command was rerun on free fixture ports 24622 and 24623:

```sh
ORKESTRATOR_E2E_PORT=24622 ORKESTRATOR_PUBLIC_E2E_PORT=24623 mise run test:logged -- --name review-browser-final -- mise run test:browser
```

The browser rerun exited 1 after 1,151.0 s: 901 passed, 105 skipped and
10 failed. All four readiness cases passed (mobile and desktop). The failures
were in unchanged owners:

- `AgentLaunchDialog.spec.ts`: native branch suggestion selection, both viewports.
- `ClaudeInteractions.spec.ts`: paused question across reload, mobile.
- `DataSavingGateway.spec.ts`: client-local persistence and event latency, mobile.
- `DesignCanvas.spec.ts`: edit/isolation/reload scenario, both viewports.
- `NativeHeldSend.spec.ts`: device-code recovery, mobile.
- `PaneBreakpoint.spec.ts`: pane-tree moveBefore, appendChild fallback and
  app-shell moveBefore cases, mobile.

These browser failures were not investigated or classified as flakes in this
readiness fix. Their evidence is
`orkestrator-test-run.zvV1LS/review-browser-final.log.gz` in the host temporary
directory and the Playwright artifacts under `output/playwright/test-results/`.
The public-site stage was not reached because the component-browser stage
failed. The e2e typecheck passed before browser execution.

The exact Docker preparation command was also rerun:

```sh
mise run test:logged -- --name agent-docker -- mise run test:agent:docker
```

It retained 14 failures and 4 skips: image
`orkestrator-v2:dev-b6a190ea8d22` was unavailable and the `codex-qa` profile was
offline. Evidence: `orkestrator-test-run.FtIXF6/agent-docker.log.gz` in the host
temporary directory. No Docker lifecycle implementation changed in this fix.


## Leaf checks and credential rotation review — 2026-10-30

The next review round relays bounded leaf check counts and rollup-only health
hints, initializes monitoring from health-enriched summary traffic, invalidates
permission scopes around Settings and container credential writes, and treats an
empty permissions object as unknown. Old in-flight permission answers are
superseded. No browser owner, assertion, timeout or skip changed.

Changed-area validation passed through `test:logged`:

- Backend readiness, runtime, credential rotation, container boundary and node
  read-model owners (`pr-health-backend`, four workers, 2.7 s).
- Cold-start/restart integration with real summary handlers, runtime and node
  relay (`pr-health-cold-start`, one worker, final health-hint-only run 2.0 s).
- Existing environment creation/lifecycle, project, Docker, PR merge and review
  command owners (`pr-health-command-owners`, two workers, 52.8 s).
- Renderer readiness and protocol summary/readiness owners.
- Scoped backend, web and protocol typechecks; edited-file oxlint; repository
  `mise run format:check`; `git diff --check`.

Preparation recorded `mise run test` as incomplete while waiting for host
capacity and the exact browser command as failed (971 passed, 106 skipped,
seven failures across 1,084 cases). Both commands were rerun for this round.
The default fixture port was owned by another checkout, so browser reruns use
`ORKESTRATOR_E2E_PORT=1437`; that other server was left alone.

A six-owner diagnostic run on that port used the complete unchanged
AgentLaunchDialog, DataSavingGateway, KeyboardShortcuts, PipelineFlow,
StreamingTranscript and ToolGroupFold files with nine workers. It reported
178 passed and eight failures in 126.2 s. Native branch selection failed in both
viewports (`rel` rather than `release/2.0`); mobile data saving exceeded its
60-second deadline; four mobile group animation/overscan cases failed, and
desktop waiting-group scrolling stayed at 704 rather than zero. The evidence
is `orkestrator-test-run.XREdRM/browser-preparation-failures.log.gz` under the
host temporary directory. This diagnostic is separate from the exact aggregate
rerun.

Complete owner reruns use a separate fixture port and output directory:

```sh
ORKESTRATOR_E2E_PORT=1457 mise run test:logged -- --name pr-review-<Owner>-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/<Owner>.spec.ts --workers=1 --output output/playwright/pr-review-<Owner>-owner
```

- AgentLaunchDialog: two passed, two failed in 33.8 s. The same native picker
  assertion failed in both viewports; this is a persistent unrelated limitation,
  already recorded above. Evidence: `orkestrator-test-run.2nvlQK/`.
- DataSavingGateway: both cases passed unchanged in 51.9 s, confirming another
  intermittent observation of [1310](../previews-annotations-and-gateway/1310-data-saving-gateway-browser-timeout.md).
- KeyboardShortcuts: the complete unchanged owner passed in 174.7 s. This
  confirms intermittence of preparation's mobile assigned-agent Meta+I
  composer lookup failure; no shortcut code changed.
- PipelineFlow: the complete unchanged owner passed in 131.3 s, confirming a
  recurrence of [1121](../coordinator-and-multi-review/1121-pipeline-flow-rehydrate-load-timeout.md).

- StreamingTranscript: the complete unchanged owner passed in 72.9 s, including
  find convergence in both viewports ([0767](../native-agents-and-transcripts/0767-streaming-find-convergence-aggregate-timeout.md)).
- ToolGroupFold: the complete unchanged owner passed in 98.0 s, including
  preparation's fold-gap failure ([1012](../web-ui/1012-live-tool-fold-threshold-gap.md))
  and the diagnostic's animation/overscan and waiting-group failures (0747/0793).

These owner commands each contain only the named file and run serially with
one worker. The exact aggregate browser rerun and other checkouts' validation
were still active on the host; the observations do not establish contention
as the root cause.

The exact browser rerun completed (exit 1, 632.6 s):

```sh
ORKESTRATOR_E2E_PORT=1437 mise run test:logged -- --name browser -- mise run test:browser
```

It reported **976 passed, 106 skipped and two failed**, both unchanged native
branch-selection cases in AgentLaunchDialog. Every readiness, sidebar,
keyboard, pipeline, streaming and tool-group case passed. Evidence is
`orkestrator-test-run.VyCqpD/browser.log.gz` under the host temporary directory;
Playwright artifacts are under `output/playwright/test-results/`. The chained
public-site stage was blocked by the component failure.

The public-site stage passed separately (10.6 s):

```sh
ORKESTRATOR_PUBLIC_E2E_PORT=4457 mise run test:logged -- --name pr-review-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts
```

Implementation fixes are committed as `deb4c1821`.

The exact `mise run test` rerun obtained host capacity after 744.2 s of waiting.
Its root, bridge and protocol-lockfile groups passed.

The first exact default-suite rerun completed in 912.6 s including that queue
wait. Only two tests failed: scheduler Settings-switch fixtures in
`apps/backend/src/core/scheduled-jobs/service.test.ts` supplied a partial
runtime without the permission cache that Settings writes now use. This was
a fixture integration defect, not a flake. The fixture now supplies a real
`PrViewerPermissionCache` (`150886d88`). Its complete owner passed in 1.0 s;
backend typecheck and file lint/format passed. All renderer tests passed
(10,845 passed, ten skipped), as did the other workspace packages.

The initial default failure evidence is
`orkestrator-test-run.0buP3F/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
under the host temporary directory. After the fixture repair, the exact
`mise run test` command was run again.

The final exact default-suite rerun exited 1 in 449.7 s including an 83.7 s
capacity wait. Backend reported **11,323 passed, 87 skipped and one failed**;
renderer reported **10,845 passed, ten skipped and zero failed**. All other
workspace packages, root, bridges and the protocol lockfile passed. The
scheduler fixture cases and every PR-readiness regression passed.

The remaining failure was the unchanged design browser-profile cleanup case
[1314](../design-canvas-and-artifacts/1314-design-profile-ledger-cleanup-race.md):
a profile had disappeared but its ledger JSON still existed (300.67 ms). The
complete unchanged owner passed alone with one worker in 0.9 s:

```sh
mise run test:logged -- --name pr-review-browser-profiles-owner -- bun test --cwd apps/backend ./src/core/design/browser-profiles.test.ts --parallel=1 --only-failures
```

Evidence is
`orkestrator-test-run.mtfML9/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
under the host temporary directory. No design cleanup implementation,
assertion, timeout or skip changed. The full default and browser commands
remain non-green because of these recorded unrelated failures.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - Codex runtime helper refresh (`bridges/codex-bridge/src/runtime-env.test.ts`):
    [0093](../agent-bridges/0093-runtime-environment-refresh-sources-configured-r.md)
    (open).
  - Codex catalogue settling read
    (`bridges/codex-bridge/src/commands/codex-command-catalogue.test.ts`):
    [9889](../agent-bridges/9889-codex-command-catalogue-stale-race.md) and
    [0800](../agent-bridges/0800-codex-command-catalogue-armed-delay-race.md)
    (resolved). The case's "0791" for this race names an unrelated
    annotation case.
  - Shared observations fixture
    (`apps/backend/src/core/native-agent/service-reconciliation.test.ts`):
    [0672](../native-agents-and-transcripts/0672-shared-observation-http-aggregate-miss.md)
    (resolved).
  - Public API restart case (`apps/backend/src/core/public-api/test-support.test.ts`):
    [1240](../backend-services-and-tooling/1240-public-api-harness-tracking-timeouts.md)
    and [1245](../backend-services-and-tooling/1245-public-api-test-support-harness-timeout-under-load.md)
    (resolved).
  - `escalates SIGTERM to SIGKILL after the grace period`
    (`apps/backend/tests/standalone-ready.test.ts`):
    [0491](../backend-services-and-tooling/0491-standalone-ready-sigkill-escalation-aggregate.md)
    (resolved).
  - Disk-report isolated checkout (`tests/unit/disk-report.test.ts`):
    [0259](../environments-and-containers/0259-disk-report-aggregate-timeout.md)
    (resolved).
  - Claude runtime preference retention
    [1221](../agent-bridges/1221-claude-resumed-root-preferences-retention.md)
    (resolved); fsmonitor deadlines
    [1253](../environments-and-containers/1253-git-fsmonitor-scan-aggregate-timeouts.md)
    (open).
  - Component browser: `ClaudeInteractions.spec.ts` paused question
    [0252](../native-agents-and-transcripts/0252-claude-paused-question-route-disposal.md),
    `DataSavingGateway.spec.ts`
    [1310](../previews-annotations-and-gateway/1310-data-saving-gateway-browser-timeout.md)
    (open), `DesignCanvas.spec.ts` edit/isolation/reload
    [0174](../design-canvas-and-artifacts/0174-design-canvas-parallel-browser-timeout.md),
    `NativeHeldSend.spec.ts` device code
    [0382](../web-ui/0382-component-browser-parallel-load.md) (open),
    `PaneBreakpoint.spec.ts` moveBefore cases
    [0342](../web-ui/0342-pane-breakpoint-terminal-startup.md) and
    [0351](../web-ui/0351-pane-breakpoint-parallel-startup.md) (open),
    `KeyboardShortcuts.spec.ts` mobile Meta+I
    [1902](../web-ui/1902-assigned-composer-shortcut-startup.md),
    `PipelineFlow`
    [1121](../coordinator-and-multi-review/1121-pipeline-flow-rehydrate-load-timeout.md),
    `StreamingTranscript`
    [0767](../native-agents-and-transcripts/0767-streaming-find-convergence-aggregate-timeout.md),
    `ToolGroupFold` [1012](../web-ui/1012-live-tool-fold-threshold-gap.md),
    [0747](../web-ui/0747-tool-group-overflow-follow.md) (open) and
    [0793](../web-ui/0793-live-tool-group-overscan.md) (open); the others
    resolved.
  - Design browser-profile cleanup (`apps/backend/src/core/design/browser-profiles.test.ts`):
    [1314](../design-canvas-and-artifacts/1314-design-profile-ledger-cleanup-race.md)
    (resolved).
  - Not a flake: the `AgentLaunchDialog.spec.ts` native branch selection
    (fails alone; persistent limitation), the Docker scenario suite (image
    unavailable, profile offline), and the scheduler Settings-switch fixture
    defect fixed in `150886d88`.
- **Still uncovered:**
  - `uses dispatch time for reply timeout and resets attempt time on retry`
    (`apps/backend/src/core/features/planning.test.ts`) - last observed
    2026-10-28, `failed` instead of `running` at 222.85 ms; passed alone
    (9.6 s); no owning case.
- **Tried:** searched every group index for the test name and owning file;
  reran it alone on `922113751` with
  `NODE_ENV=test mise run test:files -- apps/backend/src/core/features/planning.test.ts`:
  44 pass, 0 fail (1.53 s).
- **Needed:** an owning case for the feature-planning test in its owning
  group, with an isolated rerun, or a recurrence.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. The planning owner passed in the three-worker backend
run. Need dispatch and attempt timestamps alongside the failed state transition.
The 223 ms state mismatch provides no evidence of a group timeout.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `uses dispatch time for reply timeout and resets attempt time on retry` | `apps/backend/src/core/features/planning.test.ts` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

Cases linked above that are still open:
[0382](../web-ui/0382-component-browser-parallel-load.md),
[0351](../web-ui/0351-pane-breakpoint-parallel-startup.md).

The other 9 unit test files named here that still exist also ran under load; all
passed every run.

Closed: nothing in this file is left without an owner.
