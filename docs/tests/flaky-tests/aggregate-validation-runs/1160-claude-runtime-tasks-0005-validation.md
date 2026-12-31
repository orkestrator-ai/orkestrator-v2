# Claude runtime task ownership (todo 0005) branch validation

- **ID:** 1160
- **Status:** resolved
- **Date observed:** 2026-10-27
- **Branch:** `todo-0005-mid-turn-steer-and-interrupt-78c91fda395a` at
  `dd187e995`, based on `origin/main` `863b57821`. The branch changes only
  `bridges/claude-bridge` and docs; `apps`, `packages`, `scripts`, `tests` and
  `docker` are identical to `origin/main`.
- **Command:** `mise run test` (output kept in `/tmp/ork-0005-run/full-test.log`
  during the run). The Codex protocol lockfile passed; the root/support,
  bridges and workspace groups exited 1. The workspace group waited 1,514 s
  for worker slots and finished at 2,924 s.
- **Host:** shared macOS host, 18 cores, load average 142–176 at the end of
  the run (other sessions' builds and suites in parallel).

## Counts

Web 9,941 passed; CLI 329 passed; backend 11,457 passed, 106 skipped, 37
failed; root/support 3,526 passed, 2 failed; Pi, Codex, ACP and Cursor bridges
passed; Claude bridge 1,710 passed, 6 skipped, 5 failed; desktop 2 failed.

## Failures and what they are

Counts are distinct test names; bun prints each failure twice in the log.

Owners were rerun alone on the branch with
`bun test --preload ../../tests/setup-node.ts <file>` (`--cwd` of the owning
package; the root file without a preload). The `origin/main` column is a
detached worktree of `863b57821` under the host temporary directory, with its
`node_modules` linked to this checkout's (lockfiles identical), removed
afterwards.

| Owning file | Aggregate failures | Owner alone on the branch | `origin/main` alone | Registry |
| --- | --- | --- | --- | --- |
| `bridges/claude-bridge/src/conformance-execution-policy-live.test.ts` | `escape`, `network`, `unavailable`: deadlines at 16–17 s while the real CLI starts | 4 passed | not needed | recorded here |
| `bridges/claude-bridge/src/conformance-coordinator-sandbox-live.test.ts` | `default-sandbox-writes`, `coordinator-sandbox-refuses`: deadlines at 16–17 s | 9 passed | not needed | recorded here |
| `apps/backend/src/core/change-tracking/acceptance-sharing.test.ts` | one case | 15 passed | not needed | recorded here |
| `apps/backend/src/core/public-api/public-api-project-init-cascade.test.ts` | `project.init > initializes a local repository…` (30.9 s) | 11 passed | not needed | recorded here |
| `apps/backend/src/core/public-api/public-api-schedules.test.ts` | environment launch resolving the base branch (64.9 s) | 10 passed | not needed | recorded here |
| `apps/backend/tests/standalone-ready.test.ts` | `escalates SIGTERM to SIGKILL after the grace period` | 6 passed | not needed | [0491](../backend-services-and-tooling/0491-standalone-ready-sigkill-escalation-aggregate.md) (open) |
| `apps/backend/tests/worktree-watcher.test.ts` | `observes a real file write` | 34 passed | not needed | [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md) (open) |
| `apps/backend/tests/commands-registry-environments.test.ts` | two lifecycle cases (7 s each) | 67 passed, 1 failed | 68 passed | comes and goes on identical files, as in [1101](1101-codex-typed-prompts-0211-validation.md) |
| `apps/backend/src/core/environments/move.test.ts` | 20 move and recovery cases, five-second deadlines | 33 passed, 5 failed | 34 passed, 4 failed | [1101](1101-codex-typed-prompts-0211-validation.md) and its linked cases |
| `apps/backend/src/core/worktrees/snapshots-git.test.ts` | two `real Git through the shared owner` cases (5 s) | 1 passed, 3 failed | 1 passed, 3 failed | [0180](../environments-and-containers/0180-worktree-tracked-edit-cache-hit.md), [1101](1101-codex-typed-prompts-0211-validation.md) |
| `apps/backend/src/core/commands/environment-worktree-location.test.ts` | three worktree-root cases (20–23 s) | 8 passed, 1 failed | 8 passed, 1 failed | [1101](1101-codex-typed-prompts-0211-validation.md) |
| `apps/backend/tests/docker-image.test.ts` | two `pinned image identity` cases | 19 passed, 2 failed | 19 passed, 2 failed | recorded here; fails on the base too |
| `apps/backend/tests/staged-input-relay.test.ts` | four relay cases | 5 passed, 4 failed | 5 passed, 4 failed | recorded here; fails on the base too |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` | two `pruneProfiles` cases | 20 passed, 2 failed | 20 passed, 2 failed | [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md) |
| `tests/unit/migrate-copy.test.ts` | two `verified copy helper` cases: extraction status 2, not 0 | 10 passed, 2 failed | 10 passed, 2 failed | [1013](1013-interactive-command-main-merge-validation.md) |

## Conclusion

The two Claude live-CLI qualification files are the only failures in a
directory the branch changes, and they pass alone: their 16–17 s deadlines
cover a real CLI start, which the host's load (about ten times its core count)
stretched past them. The change does not reach their code path (execution
policy and sandbox launch options). Every other owner is outside the change;
those that still fail alone fail the same way on `origin/main`. No assertion,
deadline, skip or implementation was changed.

## Live control metadata review follow-up (2026-10-27)

At `f9eb28571`, the local-settings catalogue regression, warm-CLI authentication
failure regression, runtime eligibility/order/timeout cases and real SDK
initialization contract passed together: 43 tests, zero failures. The final
focused command was:

```sh
mise run test:logged -- --name final-live-control -- bun test ./bridges/claude-bridge/src/services/live-claude-control.test.ts ./bridges/claude-bridge/src/services/claude-sign-in.test.ts ./bridges/claude-bridge/src/services/live-claude-control.live.test.ts --parallel=2 --only-failures
```

`mise run test:logged -- --name check -- mise run check` passed formatting,
lint (existing warnings) and all typechecks. The full non-iOS command was
`mise run test:logged -- --name default-suite -- mise run test`. Its workspace
group received four worker slots after 162.1 seconds; backend and web used two
Bun workers each. The bridge group waited 1,192.9 seconds for two slots.
Observed host load at 03:59 was 89.78/161.13/176.23 on 18 cores.

The root group had 3,526 passes and two failures, both the existing
`migrate-copy` extraction-status assertions. The workspace group had backend
11,476 passes, 106 skips, 18 failures and eight between-test errors; desktop
1,368 passes, 16 skips and three failures. Web, web-public, CLI, protocol and
toolchain tests passed. The separate Codex protocol lockfile check passed.

The new credible flake is
`apps/desktop/tests/artifact-host-manager.test.ts`:
`artifact host lifecycle > a hung artifact frame after readiness is reported unresponsive and closing terminates it`.
The aggregate received no `unresponsive` event after its 80 ms wait
(157.79 ms test duration). The complete unchanged owner passed alone in 1.4 s
with `mise run test:logged -- --name isolated-artifact-host -- bun test --cwd apps/desktop ./tests/artifact-host-manager.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures`.
The passing raw log was removed by the logged runner. Delayed watchdog/event
scheduling under host load is a hypothesis, not a demonstrated cause.

Other unchanged owners were rerun with the same logged-command pattern,
`--parallel=1`, the package cwd and Node preload (no preload/cwd for the root
owner):

| Owner | Isolated result | Duration |
| --- | --- | --- |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` | 20 pass, 2 fail; the same unexpected `keychainWarning` assertions as 1100 | 1.9 s |
| `apps/backend/src/core/environments/move.test.ts` | 15 pass, 23 fail, 21 errors; deadlines and teardown errors, so this recurrence is not newly classified as flaky | 236.3 s |
| `apps/backend/tests/commands-registry-environments.test.ts` | 66 pass, 2 fail, 1 error; fetched-base deadline plus suffix-case hook deadline | 65.8 s |
| `apps/backend/tests/commands-integration.test.ts` | 54 pass, 1 fail, 1 error; scan-cache deadline; the original artifact-excludes case passed | 53.2 s |
| `apps/backend/src/core/diff-stats-tracking.test.ts` | 16 pass, 5 fail, 4 errors; deadlines and missing fixture directories after teardown | 88.2 s |
| `apps/backend/tests/worktree-watcher.test.ts` | 32 pass, 2 fail; real-file observation and linked-index hints | 9.3 s |
| `apps/backend/tests/commands-environment-fork.test.ts` | 23 pass, 1 fail; source-commit fork exceeded five seconds (8,349.32 ms) | 20.4 s |
| `tests/unit/migrate-copy.test.ts` | 10 pass, 2 fail; extraction status `2` rather than `0`, as in the earlier run | 3.1 s |

The aggregate also repeated the two `worktree-snapshots-git`, two
`docker-image` and four `staged-input-relay` failures documented above; these
owners were not rerun in this follow-up. No unrelated assertion or deadline
was changed. Browser, Electron, Docker and iOS scenario suites are outside the
scope of the control metadata fixes.

All bridge packages ultimately passed, including Claude: 1,734 passes, six
skips, zero failures (189.14 s). The full command exited 1 after 1,577.3 s,
solely from the workspace and root groups described above. Compressed group
evidence is in the temporary `orkestrator-test-run.CX0Bro` artifact directory;
the outer logged command retained `orkestrator-test-run.kk9C3O`. The updated
registry owner and final repository formatting check also passed.


## Native-dialog review follow-up (2026-10-31)

On branch `todo-0880-desktop-modal-dialogs-4539ddba3d6a` at `6b123867c`,
`mise run test` exited 1 with exactly one failing test:
`artifact host lifecycle > a hung artifact frame after readiness is reported unresponsive and closing terminates it`
in `apps/desktop/tests/artifact-host-manager.test.ts:945`. The expected
`[{ hostId: "host-1", type: "unresponsive" }]` was still `[]` after the
80 ms wait; the test took 118.56 ms. Desktop used two Bun workers and
reported 1,439 passes, 16 skips and one failure across 101 files. All other
workspace packages, the root/support group, bridges and Codex protocol
lockfile check passed. The run took 1,642.4 s including about 1,223.8 s
waiting for host admission.

The unchanged owner then passed alone in 1.7 s:

```sh
mise run test:logged -- --name artifact-host-manager -- bun test --cwd apps/desktop --preload ../../tests/setup-node.ts ./tests/artifact-host-manager.test.ts --parallel=1 --only-failures
```

The aggregate evidence is retained in
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.PyN34e/`
(`summary.json` and
`workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`).
The logged runner removed the passing isolated output. This repeats the
missing watchdog event recorded above; delayed timer scheduling remains a
hypothesis, not an established cause. No artifact-host source, assertion,
timeout or skip changed in this review fix. Status remains open.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - Claude live-CLI qualification deadlines (`escape`, `network`,
    `unavailable`, `default-sandbox-writes`, `coordinator-sandbox-refuses`;
    `bridges/claude-bridge/src/conformance-execution-policy-live.test.ts`,
    `conformance-coordinator-sandbox-live.test.ts`):
    [1165](../agent-bridges/1165-claude-live-cli-qualification-aggregate-timeouts.md)
    and [1125](../agent-bridges/1125-claude-offline-cli-qualification-deadlines.md)
    (resolved).
  - `acceptance-sharing.test.ts` case:
    [1185](../coordinator-and-multi-review/1185-acceptance-sharing-queued-write-aggregate-timeout.md)
    (resolved).
  - `project.init > initializes a local repository…`
    (`apps/backend/src/core/public-api/public-api-project-init-cascade.test.ts`):
    [1109](../environments-and-containers/1109-project-init-hook-aggregate-timeout.md)
    (resolved).
  - `escalates SIGTERM to SIGKILL after the grace period`
    (`apps/backend/tests/standalone-ready.test.ts`):
    [0491](../backend-services-and-tooling/0491-standalone-ready-sigkill-escalation-aggregate.md)
    (resolved).
  - `observes a real file write` and linked-index hints
    (`apps/backend/tests/worktree-watcher.test.ts`):
    [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md)
    (resolved).
  - `commands-registry-environments.test.ts` lifecycle, fetched-base and
    suffix-hook deadlines:
    [0384](../environments-and-containers/0384-environment-lifecycle-aggregate-git-lock-and-timeout.md),
    [0188](../environments-and-containers/0188-environment-worktree-aggregate-timeouts.md)
    and [0130](../environments-and-containers/0130-electron-command-registry-fixture-shim-timeouts.md)
    (resolved).
  - `environments/move.test.ts` deadlines:
    [1106](../environments-and-containers/1106-environment-move-git-fixtures-under-host-load.md)
    (resolved).
  - `real Git through the shared owner` (`snapshots-git.test.ts`):
    [0180](../environments-and-containers/0180-worktree-tracked-edit-cache-hit.md)
    (open) and
    [0957](../environments-and-containers/0957-worktree-index-and-shared-ref-aggregate-timeouts.md)
    (resolved).
  - Worktree-root cases (`environment-worktree-location.test.ts`):
    [1107](../environments-and-containers/1107-worktree-location-aggregate-timeouts.md)
    (resolved).
  - `commands-integration.test.ts` scan-cache deadline:
    [9854](../environments-and-containers/9854-electron-diff-statistics-aggregate-timeout.md)
    (resolved).
  - `diff-stats-tracking.test.ts` deadlines:
    [0962](../coordinator-and-multi-review/0962-diff-stats-in-flight-baseline-aggregate-timeout.md)
    and [1110](../coordinator-and-multi-review/1110-diff-stats-reset-baseline-deadline.md)
    (resolved).
  - Source-commit fork (`commands-environment-fork.test.ts`, 8,349 ms):
    [1105](../environments-and-containers/1105-environment-fork-source-commit-timeout.md)
    (resolved).
  - `docker-image.test.ts`, `staged-input-relay.test.ts` and
    `migrate-copy.test.ts`: not a flake (failed alone on the branch and on
    `origin/main`; see [1140](1140-direct-history-cursors-0232-validation.md),
    environmental). `profile-cleanup.test.ts`:
    [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md)
    (resolved; not a flake).
- **Still uncovered:**
  - `artifact host lifecycle > a hung artifact frame after readiness is
    reported unresponsive and closing terminates it`
    (`apps/desktop/tests/artifact-host-manager.test.ts`) - last observed
    2026-10-31, no `unresponsive` event after its fixed 80 ms wall-clock wait
    (118.56 ms; also 2026-10-27); no owning case. The test still uses the
    fixed 80 ms wait at HEAD.
  - Environment launch resolving the base branch's newest commit
    (`apps/backend/src/core/public-api/public-api-schedules.test.ts`) - last
    observed 2026-10-27, 64.9 s on the 5 s default, above even the new 60 s
    watchdog; no owning case.
- **Tried:** searched every group index for both tests and files; reran the
  artifact-host owner alone on `922113751` with
  `NODE_ENV=test mise run test:files -- apps/desktop/tests/artifact-host-manager.test.ts`:
  48 pass, 0 fail (1.35 s).
- **Needed:** an owning case in electron-and-desktop for the artifact-host
  watchdog event (a deterministic wait for the event instead of the fixed
  80 ms sleep would close it), and an owning case in
  backend-services-and-tooling for the schedules launch, or a recurrence
  after the 60 s watchdog.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. The hung-frame desktop case passed in the two-worker
selection. Need the unresponsive event time relative to the asserted wait and the
separate launch hook log. The desktop assertion does not use the suite watchdog.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `a hung artifact frame after readiness is…` | `apps/desktop/tests/artifact-host-manager.test.ts` | Fixed: [10852](../design-canvas-and-artifacts/10852-hung-artifact-frame-fixed-sleep.md) |
| Newest-commit case | `apps/backend/src/core/public-api/public-api-schedules.test.ts` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 19 unit test files named here that still exist also ran under load; 17
passed every run.

- `commands-integration.test.ts`: own case, recurred and fixed again,
  [2404](../backend-services-and-tooling/2404-files-panel-scan-under-load.md).
- `conformance-execution-policy-live.test.ts`: two of its four cases need the command
  sandbox's tools, which this host does not have; own case
  [1165](../agent-bridges/1165-claude-live-cli-qualification-aggregate-timeouts.md).
- `conformance-coordinator-sandbox-live.test.ts`: not run, because it needs the
  command sandbox's tools; own case
  [1165](../agent-bridges/1165-claude-live-cli-qualification-aggregate-timeouts.md).

Closed: nothing in this file is left without an owner.
