# Environment and disk cleanup (0023) validation: aggregate failures under load

- **ID:** 1010
- **Status:** resolved
- **Date observed:** 2026-10-26
- **Change under test:** commit `d0de935d` on
  `todo-0023-environment-disk-cleanup-7f4af662efb4` (parent main `93018933`):
  test temp-directory cleanup in five test files, a `disk:report` ledger row,
  and the macOS Keychain step of `removeProfile`. None of the failing owners
  below, or the code they test, changed.
- **Host:** Linux host C, Arch/Omarchy Linux x86_64, 12 CPUs, 30 GB RAM, shared
  with other workers. The same host had restarted Claude twice that morning
  under another worker's test service.
- **Original command:** `TMPDIR=/tmp/ork0023-full-tmp mise run test:logged -- --name full-test -- mise run test`
  (a private `TMPDIR`, to find leaked test directories), default reservations.
- **Aggregate result:** exit 1 after 973.5 s of test groups. Backend: 11,718
  passed, 142 skipped, 5 failed across 11,865 tests in 703 files (867.63 s).
  Web: one file's worker was killed (SIGKILL). Root and agent-support: 3,472
  passed, 2 failed. Bridges, desktop, protocol, toolchain, CLI and web-public
  passed.
- **Evidence:** was `/tmp/ork0023-full-tmp/orkestrator-test-run.CCTMJZ/` on
  Linux host C; that private directory was cleared before the second run, so
  only the counts and messages recorded here remain.

| Owning file | Failing test | Aggregate failure | Complete unchanged owner alone |
| --- | --- | --- | --- |
| `apps/backend/src/core/commands-project-creation.test.ts` | `create_project_from_scratch > serializes two requests for the same canonical path` | `A project already uses this local path` (161.86 ms). | Passed (7.4 s). |
| `apps/backend/src/core/storage/writer-guards.test.ts` | `raw StorageDatabase writers outside StorageService > name the store they write` | Five-second timeout (5,549.65 ms). | Passed (4.9 s). |
| `apps/backend/src/core/transcript-artifacts/content-server.engines.test.ts` | `executable document policy in chromium > through the shell, every self-navigation, popup, form and redirect reaches the sink zero times` | Chromium frame load (4,304.25 ms). Recurrence of [0672](../design-canvas-and-artifacts/0000-index.md). | Passed (50.4 s). |
| `apps/backend/src/core/transcript-artifacts/preview-interactive.test.ts` | `interactive preview in Chromium > resource escape > the sink detects requests from a deliberately unrestricted page` | `setting frame content, waiting until "load"` (3,496.04 ms). Recurrence of [0672](../design-canvas-and-artifacts/0000-index.md). | Passed (32.5 s). |
| `apps/backend/src/core/opencode-coordinator-research-live.test.ts` | `OpenCode coordinator research servers > registers a research server and allows exactly its tools` | 40-second deadline (40,005.77 ms). Recurrence of [0785](../coordinator-and-multi-review/0785-opencode-research-server-registration-timeout.md). | Failed twice, then passed (2.3 s); see 0785. |
| `apps/web/src/components/projects/CoordinatorPanel.test.tsx` | whole file | `worker crashed: SIGKILL`. | Passed (3.8 s). |
| `tests/unit/release/release-desktop.test.ts` | `release checkout guards > rejects a mismatching remote annotated tag despite a matching local tag` | The git fixture command exited non-zero with empty stderr (73.38 ms). | Passed (1.4 s). |
| `tests/unit/flaky-tests-index.test.ts` | `environments-and-containers index lists every case file …` | Not a flake: `main` at `93018933` had two cases numbered 0887, one without its metadata lines. `main` has since renumbered it [0953](../environments-and-containers/0953-container-rebuild-dialog-after-reload.md); passes after rebasing. | Passed. |

Rerun commands (one isolated Bun worker each; the backend ones ran without
the Node preload except the OpenCode case, which needs it):

```sh
mise run test:logged -- --name rerun-commands-project-creation -- bun test --cwd=apps/backend ./src/core/commands-project-creation.test.ts --parallel=1
mise run test:logged -- --name rerun-storage-writer-guards -- bun test --cwd=apps/backend ./src/core/storage/writer-guards.test.ts --parallel=1
mise run test:logged -- --name rerun-content-server.engines -- bun test --cwd=apps/backend ./src/core/transcript-artifacts/content-server.engines.test.ts --parallel=1
mise run test:logged -- --name rerun-preview-interactive -- bun test --cwd=apps/backend ./src/core/transcript-artifacts/preview-interactive.test.ts --parallel=1
mise run test:logged -- --name rerun-coordinator-panel -- bun test --cwd apps/web ./src/components/projects/CoordinatorPanel.test.tsx --parallel=1 --only-failures
mise run test:logged -- --name rerun-release-desktop -- bun test ./tests/unit/release/release-desktop.test.ts --parallel=1 --only-failures
```

- **Assessment:** load-induced timeouts and a worker kill on a shared host,
  plus one deterministic register defect inherited from `main` (since fixed
  on `main`). No
  implementation, assertion, deadline or skip changed for the flakes.

## Second run, after rebasing (2026-10-26)

- **Change under test:** `85b42e17` (the branch rebased onto main
  `f1223e0b`), adding the `recurring-live-ab-cli-*` fix and these docs.
- **Command:** `mise run test:logged -- --name full-test -- mise run test`
  (default `TMPDIR`). Host load average 40 to 52 on 12 CPUs from other workers.
- **Result:** exit 1 after 1462.0 s of test groups. Root and agent-support,
  bridges and protocol passed. Workspace: web 9,833 passed, 10 skipped, 4
  failed plus one worker killed; backend 11,741 passed, 3 failed; desktop,
  protocol, toolchain, CLI and web-public passed. Evidence:
  `/tmp/orkestrator-test-run.MAKR4a/` on Linux host C.

| Owning file | Failing test | Owner alone |
| --- | --- | --- |
| `apps/web/src/App.test.tsx` | `App Docker availability > keeps the first startup diagnostic when the confirming probe fails differently` (1,149.20 ms) | Passed (13.4 s). |
| `apps/web/src/components/build/BuildLaunchDialog.radix.test.tsx` | worker crashed (SIGKILL) | Passed (1.7 s). |
| `apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx` | `AgentNativeTab commands > typing after the sigil filters a maximal list without fetching, refreshing or scanning` (2,706.50 ms) | Passed (7.9 s). |
| `apps/web/src/components/chat/rich-transcript.long-fixture.test.tsx` | `long transcript fixture > bounded concurrency and queues; caches converge within bounds over 20 scroll/expand cycles` (120,177.75 ms) | Passed (115.5 s). |
| `apps/backend/src/core/commands-project-creation.test.ts` | `create_project_from_scratch > add_project serializes two clones of the same missing local path` (270.40 ms) | Failed once alone (`serializes two requests for the same canonical path`), then passed twice (15.9 s, and 17.5 s with `main`'s versions of the branch's files). |
| `apps/backend/src/core/storage/writer-guards.test.ts` | `raw StorageDatabase writers outside StorageService > name the store they write` (5,513.20 ms timeout) | Timed out alone three times at load 44 to 52, including with `main`'s versions of the branch's files checked out; it had passed alone in 4.9 s at lower load. A five-second deadline on a whole-source scan, not caused by this change. |
| `apps/backend/src/core/opencode-coordinator-research-live.test.ts` | flake 0785 (40,003.87 ms) | Timed out alone again (40,024.77 ms). |

Web reruns used `bun test --cwd apps/web ./<file> --parallel=1 --only-failures`;
backend reruns added `--preload ../../tests/setup-node.ts`, each through
`mise run test:logged`.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `create_project_from_scratch > serializes two requests for the same
    canonical path` (`apps/backend/src/core/commands-project-creation.test.ts`):
    [9845](../environments-and-containers/9845-project-creation-canonical-path-unhandled-second.md)
    (resolved).
  - `create_project_from_scratch > add_project serializes two clones of the
    same missing local path` (same file):
    [3670](../environments-and-containers/3670-add-project-same-path-clone-serialization.md)
    (resolved).
  - `raw StorageDatabase writers outside StorageService > name the store
    they write` (`apps/backend/src/core/storage/writer-guards.test.ts`):
    [1309](../backend-services-and-tooling/1309-storage-writer-guard-raw-scan-timeout.md)
    (resolved).
  - `executable document policy in chromium > through the shell, every
    self-navigation, popup, form and redirect reaches the sink zero times`
    (`apps/backend/src/core/transcript-artifacts/content-server.engines.test.ts`):
    [9878](../design-canvas-and-artifacts/9878-artifact-shell-policy-aggregate-stall.md)
    (open).
  - `interactive preview in Chromium > resource escape > the sink detects
    requests from a deliberately unrestricted page`
    (`apps/backend/src/core/transcript-artifacts/preview-interactive.test.ts`):
    [9876](../design-canvas-and-artifacts/9876-preview-interactive-chromium-page-crash.md)
    (resolved).
  - `OpenCode coordinator research servers > registers a research server and
    allows exactly its tools` (`apps/backend/src/core/opencode-coordinator-research-live.test.ts`):
    [0785](../coordinator-and-multi-review/0785-opencode-research-server-registration-timeout.md)
    (resolved; test removed with OpenCode 1.x).
  - `CoordinatorPanel.test.tsx` worker SIGKILL
    (`apps/web/src/components/projects/CoordinatorPanel.test.tsx`): file
    match only,
    [1326](../coordinator-and-multi-review/1326-coordinator-shortcut-focus-transfer.md)
    (resolved, an assertion case in the same file).
  - `App Docker availability > keeps the first startup diagnostic when the
    confirming probe fails differently` (`apps/web/src/App.test.tsx`): the
    file's Docker-availability rows
    [0082](../web-ui/0082-app-docker-availability-polls-every-60-seconds-a.md),
    [2407](../web-ui/2407-app-docker-confirmation-startup.md),
    [6061](../web-ui/6061-app-docker-poll-dedupe-aggregate.md) (resolved).
  - `AgentNativeTab commands > typing after the sigil filters a maximal list
    without fetching, refreshing or scanning`:
    [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md)
    (resolved).
  - `long transcript fixture > bounded concurrency and queues; caches
    converge within bounds over 20 scroll/expand cycles`:
    [0627](../native-agents-and-transcripts/0627-long-transcript-fixture-aggregate-timeout.md)
    (open).
  - `tests/unit/flaky-tests-index.test.ts`: not a flake (duplicate case
    number on `main`, as recorded).
- **Still uncovered:**
  - `release checkout guards > rejects a mismatching remote annotated tag
    despite a matching local tag` (`tests/unit/release/release-desktop.test.ts`) -
    last observed 2026-10-26, the Git fixture command exited non-zero with
    empty stderr (73.38 ms); no owning case.
  - Whole file (`apps/web/src/components/build/BuildLaunchDialog.radix.test.tsx`) -
    last observed 2026-10-26, `worker crashed (SIGKILL)`; no owning case.
- **Tried:** searched every group index for `release-desktop`,
  `BuildLaunchDialog` and `SIGKILL|worker crash` (no matching row). Reran
  both owners alone on `922113751`:
  `NODE_ENV=test mise run test:files -- tests/unit/release/release-desktop.test.ts`
  passed 91 of 91, and
  `NODE_ENV=test mise run test:files -- apps/web/src/components/build/BuildLaunchDialog.radix.test.tsx`
  passed 1 of 1. `release-desktop.test.ts` is now in the slow tier
  (`scripts/test-tiers.ts`), which is context, not a fix.
- **Needed:** owning cases for the release-desktop Git-fixture failure
  (backend-services-and-tooling) and the BuildLaunchDialog worker kill
  (web-ui or coordinator-and-multi-review). Then this record can be
  resolved.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. release-desktop passed twice with three workers and
BuildLaunchDialog passed 186/186 in three one-worker runs. Need Git exit signal
and worker termination provenance for the empty stderr and SIGKILL observations.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `rejects a mismatching remote annotated tag` | `tests/unit/release/release-desktop.test.ts` | Passed 4 of 4 under load. |
| Worker killed with SIGKILL | `apps/web/src/components/build/BuildLaunchDialog.radix.test.tsx` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

Cases linked above that are still open:
[0953](../environments-and-containers/0953-container-rebuild-dialog-after-reload.md),
[9878](../design-canvas-and-artifacts/9878-artifact-shell-policy-aggregate-stall.md).

The other 7 unit test files named here that still exist also ran under load; 5
passed every run.

- `preview-interactive.test.ts`: fixed,
  [10882](../backend-services-and-tooling/10882-fixed-limits-shorter-than-the-work.md).
- `rich-transcript.long-fixture.test.tsx`: over its 120 s limit in both runs on a fifth of
  a core; own case, reopened,
  [0627](../native-agents-and-transcripts/0627-long-transcript-fixture-aggregate-timeout.md)
  (open).

Closed: nothing in this file is left without an owner.
