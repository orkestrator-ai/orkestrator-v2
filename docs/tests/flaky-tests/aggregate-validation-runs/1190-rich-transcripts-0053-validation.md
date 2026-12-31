# Rich transcripts preview worker pin (todo 0053) branch validation

- **ID:** 1190
- **Status:** resolved
- **Date observed:** 2026-10-27
- **Branch:** `todo-0053-rich-transcripts-eb2983a9cff6`, based on
  `origin/main` `863b57821`. The branch changes the transcript-artifact
  preview worker preparation (`apps/backend/src/core/transcript-artifacts/`),
  `apps/backend/scripts/build.ts`, `docker/artifact-preview-worker/`, a new
  workflow, `turbo.json`, `tests/unit/ci-workflows.test.ts` and docs. None of
  the owners below is touched or imported by the change.
- **Command:** `mise run test` (logs `orkestrator-test-run.T4DKSJ` below the
  host temporary directory). The Codex protocol lockfile passed; workspace,
  root/support and bridges exited 1 (workspace 2,533 s).
- **Host:** shared macOS host, 18 cores, load average 110–170 during the
  suite and the reruns (several other sessions' suites in parallel).

## Failures and what they are

Owners were rerun alone with `bun test --preload ../../tests/setup-node.ts
<file>` from their package. The `origin/main` column is the same worktree
switched to a detached `origin/main` (`863b57821`) for the rerun, then
switched back.

| Owning file | Aggregate failures | Owner alone on the branch | `origin/main` alone |
| --- | --- | --- | --- |
| `tests/unit/test-suite-ownership.test.ts` | Root tests importing backend sources: the branch's new `tests/unit/preview-worker-pin.test.ts` and an import in `ci-workflows.test.ts`. | A real defect of the branch, fixed: the pin-writer test moved to `apps/backend/src/core/transcript-artifacts/preview-worker-pin-writer.test.ts` and the workflow test uses the label literal. 4 passed after the fix. | Not applicable |
| `apps/backend/src/core/environments/move.test.ts` | 18 move, recovery and failure-boundary cases, deadlines of 6–33 s | Not rerun (unchanged owner) | 33 passed, 5 failed |
| `apps/backend/tests/commands-registry-environments.test.ts` | 4 local-worktree creation cases, 14–34 s | Not rerun | 67 passed, 1 failed |
| `apps/backend/tests/commands-integration.test.ts` | Git-excludes injection, Git scan caches | Not rerun | 53 passed, 2 failed |
| `apps/backend/src/core/diff-stats-tracking.test.ts` | 7 retarget and candidate cases, 15–35 s | 18 passed, 3 failed | 20 passed, 1 failed |
| `apps/backend/src/core/worktrees/snapshots-git.test.ts` | 2 cases | 0 passed, 1 failed (file aborted) | 1 passed, 3 failed |
| `apps/backend/src/core/commands/environment-worktree-location.test.ts` | Explicit and configured roots; alias retarget | 7 passed, 2 failed | 7 passed, 2 failed |
| `apps/backend/tests/docker-image.test.ts` | `pinned image identity`: restricted runtime on a gateway image; rootless host address | 19 passed, 2 failed | 19 passed, 2 failed |
| `apps/backend/tests/staged-input-relay.test.ts` | Four `staged input relay` cases, under 1 s each | 5 passed, 4 failed | 5 passed, 4 failed |
| `apps/backend/tests/worktree-watcher.test.ts` | `startWorktreeWatcher > observes a real file write` | 33 passed, 1 failed | 33 passed, 1 failed |
| `apps/backend/src/core/control-mcp/operator-tools.test.ts` | `launch_environment returns the created environment…`, 29.8 s | 7 passed | Not rerun |
| `apps/backend/tests/commands-environment-fork.test.ts` | `starts a local fork from the source commit…`, 9.2 s | 24 passed | Not rerun |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` | Two `pruneProfiles` cases | Not rerun | 20 passed, 2 failed ([1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md)) |
| `tests/unit/migrate-copy.test.ts` | `verified copy helper > a missing listing/root completion…`: extraction status 2, not 0 | Not rerun | 10 passed, 2 failed |
| `bridges/claude-bridge/src/conformance-coordinator-sandbox-live.test.ts` | `unavailable-hook-refuses-abbreviation`, 15.4 s | 9 passed | 9 passed |
| `bridges/claude-bridge/src/conformance-execution-policy-live.test.ts` | `escape`, 17.0 s | 4 passed | 4 passed |

## Conclusion

Apart from the ownership test, which caught a real defect of the branch (now
fixed), no failing owner is reached by the change. The Claude bridge
qualifications, operator tools and environment fork owners pass alone, so
their failures here are aggregate-only observations at load 110–170.
`docker-image`, `staged-input-relay`, `commands-environment-worktree-location`,
`worktree-watcher`, `worktree-snapshots-git`, `diff-stats-tracking`,
`environment-move`, the two command suites, profile-cleanup and migrate-copy
fail alone on unchanged `origin/main` too, so they belong to their owners
(see also [1101](1101-codex-typed-prompts-0211-validation.md)). `docker-image`
and `staged-input-relay` fail in well under a second, which is not a load
deadline; they were not failing in 1101 and may come from the rootless
runtime change merged just before (`1aabf049e`, todo 0109). No assertion,
deadline, skip or implementation outside the branch's own files was changed.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - Root tests importing backend sources
    (`tests/unit/test-suite-ownership.test.ts`): not a flake (a real defect of
    the branch, fixed on the branch).
  - Move, recovery and failure-boundary cases
    (`apps/backend/src/core/environments/move.test.ts`):
    [1106](../environments-and-containers/1106-environment-move-git-fixtures-under-host-load.md) (resolved) and
    [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md) (resolved).
  - Local-worktree creation cases
    (`apps/backend/tests/commands-registry-environments.test.ts`):
    [0188](../environments-and-containers/0188-environment-worktree-aggregate-timeouts.md) (resolved).
  - Git-excludes injection and Git scan caches
    (`apps/backend/tests/commands-integration.test.ts`):
    [0187](../environments-and-containers/0187-workspace-artifact-git-excludes-timeout.md) (resolved) and
    [9854](../environments-and-containers/9854-electron-diff-statistics-aggregate-timeout.md) (resolved).
  - Retarget and candidate cases
    (`apps/backend/src/core/diff-stats-tracking.test.ts`):
    [1110](../coordinator-and-multi-review/1110-diff-stats-reset-baseline-deadline.md) (resolved) and
    [0962](../coordinator-and-multi-review/0962-diff-stats-in-flight-baseline-aggregate-timeout.md) (resolved).
  - Two `real Git through the shared owner` cases
    (`apps/backend/src/core/worktrees/snapshots-git.test.ts`):
    [0180](../environments-and-containers/0180-worktree-tracked-edit-cache-hit.md) (open) and
    [5061](../environments-and-containers/5061-real-git-owner-saturated-fseventsd.md) (open).
  - Explicit and configured roots; alias retarget
    (`apps/backend/src/core/commands/environment-worktree-location.test.ts`):
    [1107](../environments-and-containers/1107-worktree-location-aggregate-timeouts.md) (resolved).
  - `pinned image identity` restricted-runtime and rootless-host-address cases
    (`apps/backend/tests/docker-image.test.ts`) and the four `staged input
    relay` cases (`apps/backend/tests/staged-input-relay.test.ts`): not a
    flake (deterministic, failing alone on unchanged `origin/main`;
    recorded as such in environmental
    [1140](1140-direct-history-cursors-0232-validation.md)).
  - `startWorktreeWatcher > observes a real file write`
    (`apps/backend/tests/worktree-watcher.test.ts`):
    [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md) (resolved).
  - `fork_environment > starts a local fork from the source commit ...`
    (`apps/backend/tests/commands-environment-fork.test.ts`):
    [1105](../environments-and-containers/1105-environment-fork-source-commit-timeout.md) (resolved).
  - Two `pruneProfiles` cases (`apps/desktop/scripts/dev/profile-cleanup.test.ts`):
    [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md) (resolved).
  - `verified copy helper > a missing listing/root completion ...`
    (`tests/unit/migrate-copy.test.ts`):
    [10009](../environments-and-containers/10009-migrate-copy-fixture-shell-timeout.md) (open).
  - Claude coordinator-sandbox and execution-policy qualifications
    (`bridges/claude-bridge/src/conformance-coordinator-sandbox-live.test.ts`,
    `conformance-execution-policy-live.test.ts`):
    [1165](../agent-bridges/1165-claude-live-cli-qualification-aggregate-timeouts.md) (resolved).
- **Still uncovered:**
  - `launch_environment returns the created environment and replays its
    receipt` (`apps/backend/src/core/control-mcp/operator-tools.test.ts`,
    then `control-mcp-operator-tools.test.ts`) - last observed 2026-10-27,
    failed at 29.8 s in the aggregate under an explicit 60 s test budget
    (so the 60 s default floor does not cover it), passed alone; no owning
    case.
- **Tried:** searched every group index and case file for
  `operator-tools`, `control-mcp-operator` and `launch_environment` (no
  owner); reran
  `NODE_ENV=test mise run test:files -- apps/backend/src/core/control-mcp/operator-tools.test.ts`
  alone on `922113751`: 19 pass, 0 fail.
- **Needed:** an owning case in
  [Backend services, CLI and tooling](../backend-services-and-tooling/0000-index.md)
  (or Coordinator and Multi Review) for the `launch_environment` failure,
  with the aggregate symptom and an isolated rerun; then this case can close
  as covered.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. The operator-tools owner passed in the 133-test
backend selection with two workers. Need elapsed launch and receipt replay times
when the 29.8 s symptom occurs to tell which step stalled.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `returns the created environment and replays its…` | `apps/backend/src/core/control-mcp/operator-tools.test.ts` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 15 unit test files named here that still exist also ran under load; 13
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
