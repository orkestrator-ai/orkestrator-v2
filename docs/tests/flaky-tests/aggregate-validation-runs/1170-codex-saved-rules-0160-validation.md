# Codex saved rules (todo 0160) branch validation

- **ID:** 1170
- **Status:** resolved
- **Date observed:** 2026-10-27
- **Branch:** `todo-0160-codex-saved-rules-94d86804329e` at `0d325203a`,
  based on `origin/main` `863b57821`. The branch changes
  `bridges/codex-bridge` (approvals and their tests),
  `apps/backend/src/core/http-bridge/interactions.ts` and its test, one e2e
  comment and docs. None of the files below imports the changed code.
- **Command:** `mise run test` (logs `orkestrator-test-run.dNockB` below the
  host temporary directory). The Codex protocol lockfile passed; the
  workspace, root/support and bridges groups exited 1.
- **Counts:** backend 11,437 passed, 106 skipped, 55 failed; desktop 1,369
  passed, 16 skipped, 2 failed; root/support 3,526 passed, 2 failed;
  claude-bridge 1,696 passed, 6 skipped, 10 failed. Web, web-public, CLI,
  protocol, toolchain and the codex, acp, cursor and pi bridges passed
  (codex-bridge 2,441 passed, 48 skipped).
- **Host:** shared macOS host, 18 cores, load average about 150 while the
  suite and the reruns ran (other sessions' builds in parallel). The
  worktree is on an external APFS volume with **Owners: Disabled**
  (`diskutil info /Volumes/Lexar`), so files report no real owner or mode
  bits there.

## Failures and what they are

Owners were rerun unchanged with
`mise run test:logged -- --name <label> -- bun test --cwd <package> ./<file> --parallel=1`
(root files without `--cwd`). The base column reran the same files in this
worktree switched to a detached `863b57821` (same `node_modules`; the branch
changes no dependency), then switched back.

| Owning file | Aggregate failures | Owner alone on the branch | Base `863b57821` alone | Registry |
| --- | --- | --- | --- | --- |
| `apps/backend/src/core/environments/move.test.ts` | 29 `move_environment`, `interrupted move recovery` and `move failure boundaries` cases | 14 failed, 614.4 s | Failed, 191.2 s | 1101, 0692, 0790 (open) |
| `apps/backend/src/core/worktrees/snapshots-git.test.ts` | Two hook timeouts (`(unnamed)`) | 0 passed, 2 failed | Failed | 0957, 0180 (open) |
| `apps/backend/tests/worktree-watcher.test.ts` | `startWorktreeWatcher > observes a real file write` | Failed (no change seen) | Failed | 0091 (open) |
| `apps/backend/src/core/commands/environment-worktree-location.test.ts` | Two location cases | 1 failed (`retargeting an accepted alias…`) | Failed | 1101 |
| `apps/backend/tests/docker-image.test.ts` | `pinned image identity > a restricted runtime on a gateway image joins its egress gateway…`, `… a rootless daemon names the host address…` | 2 failed, deterministic | Failed | Recorded here |
| `apps/backend/tests/staged-input-relay.test.ts` | Four `staged input relay` cases (owner-only copy mode, relay removal) | 4 failed, deterministic | Failed | Recorded here; the mode checks cannot hold on an owners-disabled volume |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` | Two `pruneProfiles` cases | 2 failed | Failed | [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md) |
| `tests/unit/migrate-copy.test.ts` | `verified copy helper > a missing listing/root completion times out as extract-failed` | 2 failed | Failed | 1101 |
| `apps/backend/tests/commands-integration.test.ts` | Git excludes injection (5.0 s), `backend-owned diff statistics` scan caches (33.3 s) and config-retarget counts | Failed twice (git excludes; scan caches) | Failed twice of three (git excludes) | [0187](../environments-and-containers/0187-workspace-artifact-git-excludes-timeout.md) (open) |
| `apps/backend/tests/commands-registry-environments.test.ts` | `creates local worktrees from the fetched remote base branch`, `queues a local stop behind a background start` | Failed twice | Passed twice, failed once (fetched remote base branch) | Recorded here |
| `apps/backend/src/core/diff-stats-tracking.test.ts` | Seven retarget and candidate cases, 13–21 s | Failed once, then passed (40.8 s) | Passed | 0962, 1101 |
| `apps/backend/src/core/change-tracking/acceptance-sharing.test.ts` | `V09: environments aliasing one checkout share one watcher and scan…` (28.4 s) | Failed once, then passed | Passed | Recorded here |
| `apps/backend/src/core/public-api/public-api-project-init-cascade.test.ts` | `project.init > initializes a local repository with one commit and no remote…` (14.2 s) | Failed once, then passed | Passed | Recorded here |
| `bridges/claude-bridge/src/conformance-coordinator-sandbox-live.test.ts` | Eight qualification cases at 17 s | Passed, 41.6 s | Not needed | Recorded here |
| `bridges/claude-bridge/src/conformance-execution-policy-live.test.ts` | `escape`, `unavailable` at 17 s | Passed, 9.6 s | Not needed | Recorded here |

## Conclusion

No failing file is owned or reached by the 0160 change. Eight owners fail
the same way on the base when run alone: real-Git and file-watch fixtures at
their deadlines under this load (environment move, worktree snapshots,
worktree watcher, worktree location), and the docker-image,
staged-input-relay, profile-cleanup and migrate-copy cases, which are
deterministic on this host. The remaining owners pass alone on the branch
(diff-stats, acceptance-sharing, project-init, the two Claude live
conformance files) or fail and pass on identical files on both the branch
and the base (commands-integration, commands-registry-environments): timing
under host load, not the change. No assertion, deadline, skip or
implementation was changed.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `move_environment`, `interrupted move recovery` and `move failure
    boundaries` (`apps/backend/src/core/environments/move.test.ts`):
    [1106](../environments-and-containers/1106-environment-move-git-fixtures-under-host-load.md)
    (resolved) and the file's other move cases.
  - Hook timeouts (`apps/backend/src/core/worktrees/snapshots-git.test.ts`):
    [0957](../environments-and-containers/0957-worktree-index-and-shared-ref-aggregate-timeouts.md)
    (resolved),
    [0180](../environments-and-containers/0180-worktree-tracked-edit-cache-hit.md)
    (open).
  - `startWorktreeWatcher > observes a real file write`
    (`apps/backend/tests/worktree-watcher.test.ts`):
    [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md)
    (resolved).
  - `retargeting an accepted alias…`
    (`apps/backend/src/core/commands/environment-worktree-location.test.ts`):
    [1107](../environments-and-containers/1107-worktree-location-aggregate-timeouts.md)
    (resolved).
  - Two `pinned image identity` cases (`apps/backend/tests/docker-image.test.ts`),
    four `staged input relay` cases (`apps/backend/tests/staged-input-relay.test.ts`)
    and `verified copy helper > a missing listing/root completion times out
    as extract-failed` (`tests/unit/migrate-copy.test.ts`): not a flake
    (deterministic on that host, failing alone on the base too; the relay
    mode checks cannot hold on an owners-disabled volume). The migrate-copy
    test also has
    [10009](../environments-and-containers/10009-migrate-copy-fixture-shell-timeout.md)
    (open).
  - `pruneProfiles` (`apps/desktop/scripts/dev/profile-cleanup.test.ts`):
    [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md)
    (resolved).
  - Git excludes injection, diff-statistics scan caches and config-retarget
    counts (`apps/backend/tests/commands-integration.test.ts`):
    [0187](../environments-and-containers/0187-workspace-artifact-git-excludes-timeout.md)
    and
    [9854](../environments-and-containers/9854-electron-diff-statistics-aggregate-timeout.md)
    (resolved).
  - `creates local worktrees from the fetched remote base branch`
    (`apps/backend/tests/commands-registry-environments.test.ts`):
    [0384](../environments-and-containers/0384-environment-lifecycle-aggregate-git-lock-and-timeout.md)
    (resolved).
  - Retarget and candidate cases (`apps/backend/src/core/diff-stats-tracking.test.ts`):
    [0962](../coordinator-and-multi-review/0962-diff-stats-in-flight-baseline-aggregate-timeout.md)
    (resolved).
  - `V09: environments aliasing one checkout share one watcher and scan…`
    (`apps/backend/src/core/change-tracking/acceptance-sharing.test.ts`):
    [1185](../coordinator-and-multi-review/1185-acceptance-sharing-queued-write-aggregate-timeout.md)
    (resolved; records the V09 repeat).
  - `project.init > initializes a local repository with one commit and no
    remote…` (`apps/backend/src/core/public-api/public-api-project-init-cascade.test.ts`):
    [1109](../environments-and-containers/1109-project-init-hook-aggregate-timeout.md)
    (resolved).
  - Claude coordinator sandbox and execution policy live qualification
    (`bridges/claude-bridge/src/conformance-*-live.test.ts`):
    [1165](../agent-bridges/1165-claude-live-cli-qualification-aggregate-timeouts.md)
    (resolved).
- **Still uncovered:**
  - `queues a local stop behind a background start`
    (`apps/backend/tests/commands-registry-environments.test.ts`) - last
    observed 2026-10-27, failed in the aggregate and twice alone on the
    branch, symptom and duration not recorded; no owning case.
- **Tried:** searched every group index and case file for the test name and
  `local stop`; no owning case. Reran the owner alone on `922113751` with
  `mise run test:files -- apps/backend/tests/commands-registry-environments.test.ts`:
  73 pass, 0 fail (2.8 s).
- **Needed:** an owning case for `queues a local stop behind a background
  start` in environments-and-containers with the failure symptom, or a
  recurrence after the 60 s floor showing it was a starved default deadline.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. commands-registry-environments passed in the
two-worker backend selection. The old queued-stop failure also occurred twice
alone. Need the original start and stop sequence and rejection before attributing
it to parallelism.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `queues a local stop behind a background start…` | `apps/backend/tests/commands-registry-environments.test.ts` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 13 unit test files named here that still exist also ran under load; 11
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
