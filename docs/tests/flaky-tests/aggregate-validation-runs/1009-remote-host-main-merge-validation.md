# Remote host upgrades main-merge validation

Current path for the relocated file: `apps/backend/src/core/native-agent/command-catalogue-scale.test.ts`.

- **ID:** 1009
- **Status:** resolved
- **Date observed:** 2026-10-26
- **Scope:** merging `origin/main` (`0a2ea7e3bfc4f0ae6190b884f0cdc67be6ad1061`) into remote host upgrades (`7a808817b017b8682a80372479e3d201d87b7b71`). The only code conflict was `apps/web/src/components/layout/AppDialogHost.test.tsx`; its unchanged section-navigation and restart assertions were combined and the complete owner passed. All failing owners below match `origin/main`.
- **Original command:** `mise run test:logged -- --name merge-default-suite -- mise run test`, Bun 1.4.4 on Linux x64. Workspace/root/bridges/protocol reservations were 4/1/2/1 workers; web and backend used two Bun workers. Other worktrees were validating concurrently. The workspace and root groups waited 831.7 seconds for capacity; bridges waited 1088.1 seconds. Load average during owner checks was approximately 23–24.
- **Evidence:** inner run `/tmp/orkestrator-test-run.CpFgAB/`; enclosing output `/tmp/orkestrator-test-run.XtuDEu/merge-default-suite.log`. The enclosing logging process ended before the inner run; use the inner run's final summary and compressed group logs for authoritative results.

## Failures and unchanged owner reruns

| Owner | Aggregate result | Complete owner rerun |
| --- | --- | --- |
| `apps/web/src/components/settings/DiskUsageSettings.test.tsx`: `picks, saves and resets both locations; cancelled picks make no write` | Path-picker request assertion received `null` instead of a truthy value after 1778.62 ms. | `mise run test:logged -- --name merge-disk-usage-owner -- bun test --cwd apps/web ./src/components/settings/DiskUsageSettings.test.tsx --parallel=1 --only-failures` passed (2.0 seconds logged). |
| `apps/backend/src/core/container-worktree-signal-install.test.ts`: `orkestrator-worktree-signal > start writes a private config from stdin and launches the watcher` | Received only `lost`, missing `ready`, after 81.74 ms. | `mise run test:logged -- --name merge-worktree-signal-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/container-worktree-signal-install.test.ts --parallel=1 --only-failures` passed (72.2 seconds logged). Recurrence of [0946](../environments-and-containers/0946-worktree-signal-start-ready-ring.md). |
| `apps/backend/src/core/opencode-coordinator-research-live.test.ts`: `OpenCode coordinator research servers > registers a research server and allows exactly its tools` | Timed out after 40003.45 ms. | `mise run test:logged -- --name merge-research-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/opencode-coordinator-research-live.test.ts --parallel=1 --only-failures` also timed out (40015.45 ms, 0 passed, 1 failed, one dangling fixture process killed). Evidence: `/tmp/orkestrator-test-run.2ccJ2n/`. Recurrence of [0785](../coordinator-and-multi-review/0785-opencode-research-server-registration-timeout.md); this observation remains non-green in isolation. |
| `apps/backend/src/core/design/renderer.test.ts`: `DesignRenderer with real Chromium > (unnamed)` | The cold-start hook failed on `page.screenshot` with `Target crashed` after 971.59 ms. | `mise run test:logged -- --name merge-design-renderer-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/design/renderer.test.ts --parallel=1 --only-failures` passed (8.6 seconds logged). This is a browser crash, distinct from the resolved cold-start deadline in 0246. |
| `claude-bridge:test:bridge` | Process terminated by SIGKILL, exit 137; no failing assertion identified. The other four bridge packages passed. | `mise run test:logged -- --name merge-claude-bridge-rerun -- bun run --cwd bridges/claude-bridge test:bridge` passed (144.0 seconds logged, default one Bun worker). Cause of the kill is unconfirmed. |
| `apps/backend/src/core/commands-registry-coordinator.test.ts`: `coordinator command registry > deduplicates concurrent build starts` | Rejected with `Associated build pipeline was not found` after 169.18 ms. | `mise run test:logged -- --name merge-coordinator-registry-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/commands-registry-coordinator.test.ts --parallel=1 --only-failures` passed (6.6 seconds logged). |
| `apps/backend/src/core/native-agent-command-catalogue-scale.test.ts`: `command catalogue under load > 256 maximal inventories stay within the byte budget with exact accounting and LRU eviction` | Five-second deadline expired after 5517.02 ms. | `mise run test:logged -- --name merge-command-catalogue-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/native-agent-command-catalogue-scale.test.ts --parallel=1 --only-failures` passed (5.9 seconds logged). Recurrence of [0826](../native-agents-and-transcripts/0826-command-catalogue-maximal-inventories-timeout.md). |
| `apps/backend/tests/container-readiness.test.ts`: `an exited container's final boot record > a fail-closed boot that exited reports its own code, not container-exited` | Received `container-exited` instead of `firewall-missing` after 111.50 ms. | `mise run test:logged -- --name merge-container-readiness-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./tests/container-readiness.test.ts --parallel=1 --only-failures` failed identically (89.40 ms; 10 passed, 1 failed; 2.1 seconds logged). Evidence: `/tmp/orkestrator-test-run.5BDiII/`. This observation is non-green in isolation, not an established flake. |
| `apps/backend/src/core/transcript-artifacts/service-gaps.test.ts` | Bun reported `worker crashed: SIGKILL`, without an assertion report. | `mise run test:logged -- --name merge-artifact-service-gaps-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/transcript-artifacts/service-gaps.test.ts --parallel=1 --only-failures` passed (21.7 seconds logged). Cause of the kill is unconfirmed. |

The disk-usage, worktree-signal, renderer, coordinator-registry and command-catalogue observations are confirmed intermittent failures because their complete unchanged owners passed separately. No implementation, assertion, timeout, deadline or skip was changed to make these checks pass. Both killed owners passed when rerun separately; their SIGKILL cause is unknown. The aggregate remains non-green. No root cause was established for the new disk-usage, renderer and coordinator-registry observations. Container readiness and OpenCode remain non-green in isolation.

## Final aggregate result

The inner runner completed after approximately 1919.2 seconds including queue time. Its `summary.json` records workspace exit 1, root/support exit 0, bridges exit 137 and protocol exit 0; no output bound or infrastructure-error flag fired. The workspace execution itself took 18 minutes 7 seconds.

- Backend: 11,836 passed, 143 skipped, 7 failed across 11,986 tests in 711 files (939.37 seconds). Six reported failures were the assertion/hook/deadline owners above; the seventh was a SIGKILL of the worker executing `src/core/transcript-artifacts/service-gaps.test.ts`.
- Web: 9,869 passed, 10 skipped, 1 failed across 9,880 tests in 622 files (388.40 seconds).
- Root/support: 3,521 passed, zero failed (345.49 seconds).
- Desktop, public web, CLI, protocol and toolchain package tests passed. Four bridge packages passed; Claude was killed and its complete suite passed on the independent rerun.
- Final failure artifacts: `/tmp/orkestrator-test-run.CpFgAB/summary.json`, `workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`, `bridges.log.gz`, `root-and-agent-support-tests.log.gz`, `codex-protocol-lockfile.log.gz`.

The focused conflict test, format, lint, typecheck and flake-registry metadata checks passed. Browser, Docker, Electron and iOS scenario suites were not added for this test-and-documentation conflict resolution.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `orkestrator-worktree-signal > start writes a private config from stdin
    and launches the watcher` (`apps/backend/src/core/containers/worktree-signal-install.test.ts`):
    [0946](../environments-and-containers/0946-worktree-signal-start-ready-ring.md)
    (resolved).
  - `OpenCode coordinator research servers > registers a research server and
    allows exactly its tools` (`apps/backend/src/core/opencode-coordinator-research-live.test.ts`):
    [0785](../coordinator-and-multi-review/0785-opencode-research-server-registration-timeout.md)
    (resolved); the file was deleted in `c7538c7a9`.
  - `command catalogue under load > 256 maximal inventories …`
    (`apps/backend/src/core/native-agent/command-catalogue-scale.test.ts`):
    [0826](../native-agents-and-transcripts/0826-command-catalogue-maximal-inventories-timeout.md)
    (resolved).
  - `an exited container's final boot record > a fail-closed boot that exited
    reports its own code, not container-exited` (`apps/backend/tests/container-readiness.test.ts`):
    the file's owning cases are
    [0230](../environments-and-containers/0230-container-readiness-aggregate-timeouts.md),
    [1461](../environments-and-containers/1461-container-readiness-early-probe-count.md)
    and [1490](../environments-and-containers/1490-container-boot-wait-spacing-one-probe.md)
    (all resolved); none names this case. It failed alone on 2026-10-26; the
    complete owner passed alone on `922113751` (see Tried).
- **Still uncovered:**
  - `picks, saves and resets both locations; cancelled picks make no write`
    (`apps/web/src/components/settings/DiskUsageSettings.test.tsx`) - last
    observed 2026-10-26, path-picker request `null` after 1778.62 ms; no
    owning case.
  - `DesignRenderer with real Chromium > (unnamed)` hook
    (`apps/backend/src/core/design/renderer.test.ts`) - last observed
    2026-10-26, `page.screenshot` `Target crashed` after 971.59 ms; the file's
    cases [0246](../design-canvas-and-artifacts/0246-design-renderer-real-chromium-launch-deadline.md)
    and [2403](../design-canvas-and-artifacts/2403-renderer-killed-backend-sweep.md)
    track other failures, and this case calls the crash distinct from 0246.
  - `coordinator command registry > deduplicates concurrent build starts`
    (`apps/backend/src/core/commands/registry-coordinator.test.ts`) - last
    observed 2026-10-26, `Associated build pipeline was not found` after
    169.18 ms; no owning case.
  - `claude-bridge:test:bridge` - last observed 2026-10-26, task killed with
    SIGKILL (exit 137) with no failing assertion; cause unknown, no owning case.
  - `apps/backend/src/core/transcript-artifacts/service-gaps.test.ts` - last
    observed 2026-10-26, Bun `worker crashed: SIGKILL` without an assertion;
    cause unknown, no owning case.
- **Tried:** searched every group index for each test name and owning file;
  reran two owners alone on `922113751`:
  `NODE_ENV=test mise run test:files -- apps/backend/tests/container-readiness.test.ts`:
  16 pass, 0 fail (2.20 s);
  `NODE_ENV=test mise run test:files -- apps/web/src/components/settings/DiskUsageSettings.test.tsx`:
  14 pass, 0 fail (1.29 s).
- **Needed:** owning cases in web-ui (DiskUsageSettings),
  design-canvas-and-artifacts (renderer `Target crashed`) and
  coordinator-and-multi-review (registry dedupe) with an isolated rerun; for
  the two SIGKILLs, a recurrence that captures the killing signal source, or a
  lead decision that an unexplained one-off worker kill needs no tracking.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. The registry-coordinator and artifact service-gaps
owners passed with three and two workers respectively. DiskUsageSettings passed at
two workers. Need sender or memory-pressure evidence for the Claude task and
worker kills. Exit 137 alone cannot establish a timeout.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `picks, saves and resets both locations` | `apps/web/src/components/settings/DiskUsageSettings.test.tsx` | Passed 5 of 5 under load. |
| `DesignRenderer with real Chromium` setup hook | `apps/backend/src/core/design/renderer.test.ts` | Passed 5 of 5 under load. |
| `deduplicates concurrent build starts…` | `apps/backend/src/core/commands/registry-coordinator.test.ts` | Passed 5 of 5 under load. |
| Worker killed with SIGKILL | `apps/backend/src/core/transcript-artifacts/service-gaps.test.ts` | Passed 5 of 5 under load. |
| Claude bridge worker killed with SIGKILL | — | No test was named, so there is nothing to follow. A failure that returns gets a case of its own. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 4 unit test files named here that still exist also ran under load; all
passed every run.

Closed: nothing in this file is left without an owner.
