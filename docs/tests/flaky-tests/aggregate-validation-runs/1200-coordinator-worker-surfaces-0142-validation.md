# Coordinator worker surfaces (todo 0142) branch validation

- **ID:** 1200
- **Status:** resolved
- **Date observed:** 2026-10-27
- **Branch:** `todo-0142-coordinator-product-surfaces-1d2b5f278d51` at
  `1d08f0e01`, based on `origin/main` `863b57821`. The branch changes
  coordinator code in `apps/backend` (Control MCP coordinator tools,
  coordinator store receipts, node action requests, pane-layout helpers), the
  approval dialog in `apps/web/src/components/federation`, and
  `packages/protocol` (`coordinator.ts`, the new `coordinator-surfaces.ts`
  and its export). It does not touch `bridges/`, `apps/desktop`,
  `packages/cli` or `tests/unit`.
- **Command:** `mise run test` (logs `orkestrator-test-run.9SvbWc` below the
  host temporary directory). Only the Codex protocol lockfile group passed.
- **Host:** shared macOS host, 18 cores, load average 58–79 during the run
  and 194–290 during the owner reruns, with other sessions' suites running in
  parallel. The workspace group waited about 6.5 minutes for worker slots
  before starting.

## Failures and what they are

| Owning file | Aggregate failures | Owner alone on the branch | `origin/main` | Registry |
| --- | --- | --- | --- | --- |
| `tests/unit/migrate-copy.test.ts` | `verified copy helper > a missing listing/root completion times out as extract-failed`: extraction status 2, not 0 | 10 passed, 2 failed, deterministic | Same two fail alone in a detached `origin/main` worktree | [1101](1101-codex-typed-prompts-0211-validation.md), [1013](1013-interactive-command-main-merge-validation.md) |
| `bridges/claude-bridge/src/conformance-coordinator-sandbox-live.test.ts` | `coordinator-hook-refuses`: "Operation aborted" at 15.6 s (real pinned Claude CLI, scripted local model) | Failed twice alone: 6 passed / 3 failed, then 2 passed / 7 failed, a different set each time, every one at the 17 s mark | 1 passed, 8 failed alone, same 17 s mark | Recorded here only: it fails alone too, so it is not a flake by the registry's rule; the varying set points to CLI start-up time under load. |
| `apps/backend` (workspace group) | 14 failures, all five- or six-second deadlines (environment-move, coordinator-service Git status cases, worktree location, terminal history, change-tracking regressions, review-validation worker, agent-accounts containers, leaf-node MCP lists, storage writer guards), then the group's 1,800 s deadline killed the backend task before it reported totals | `storage-writer-guards` and `coordinator-service` passed alone on a second run (the first, at load 194+, failed 1 and 4 by deadline); `agent-accounts-containers` and `control-mcp-leaf-nodes` passed alone; `environment-move` (6), `review-validation-worker` (1), `change-tracking/review-regressions` (2), `commands-environment-worktree-location` (1) and `terminal-history` (1) still failed alone by deadline | `environment-move` and the worktree owners are already open in 1101 as failing on `origin/main` under load | 1101 and the cases it links |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` | Two `pruneProfiles` cases | Not rerun | Deterministic on macOS | [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md) |
| `packages/cli/tests/command-surface.test.ts` | `native shell completion execution > fish parses collisions …`, five-second deadline | Not rerun | Not compared | Recorded here |
| `apps/web` | `AgentNativeTab commands > typing after the sigil filters a maximal list…` (2.7 s) and `long transcript fixture > … 20 scroll/expand cycles` (120 s) | Not rerun | Not compared | Recorded here |

## Conclusion

The only owners the change reaches (`storage-writer-guards`,
`coordinator-service`, `control-mcp-leaf-nodes`, `control-mcp-server`,
`coordinator-review-actions`, the node action request suites and the
federation dialog test) pass alone. Every remaining failure is a deadline on
a saturated host or a known deterministic failure on `origin/main`. No
assertion, timeout or skip was changed. The backend totals are missing
because the group deadline killed the task; the affected-test run that
followed is recorded below.

## Affected-test run

`mise run test:changed` (logs `orkestrator-test-run.jBbWup`), load average
175–290, completed every group this time:

- Codex protocol lockfile passed. Root/support: the same two `migrate-copy`
  failures. Bridges: Claude 7 of the 9 `conformance-coordinator-sandbox-live`
  cases at the 15–17 s mark; Codex 2,441, Pi 651, Cursor and ACP all passed.
- Workspace: web 9,942 passed, 0 failed; protocol 1,938 passed, 1 failed
  (`WorkspaceChangeProbe > stops measuring a repository whose snapshots are
  repeatedly slow`, 5.2 s deadline); desktop the two `pruneProfiles` cases;
  backend 12,014 passed, 120 skipped, 55 failed.
- Of the 55 backend failures, 48 are real-Git deadlines (environment move and
  move recovery, worktree location and aliases, fork, worktree creation,
  diff-statistics scans, the worktree watcher). The fast ones:
  `opencode-host-start.test.ts` and `native-agent-service-activity-batch.test.ts`
  passed alone; `tests/docker-image.test.ts` (2) and
  `tests/staged-input-relay.test.ts` (4) fail alone, and fail identically
  (19/2 and 5/4) in a detached `origin/main` worktree.
- Every backend test file that imports a module the branch changes, plus the
  coordinator, status-wake, node-file and writer-guard suites (25 files, 417
  tests), passed 414 with three real-Git deadlines
  (`commands-environment-worktree-location` twice, `coordinator-service`
  once); `coordinator-service` passed in full on an earlier rerun and fails a
  different Git case at the 5 s mark on each loaded run.


## Review-fix validation (2026-10-27)

The receipt recovery, tab-close admission, root-change application, and approval
coverage fixes passed `mise run check`. Focused runs passed all affected owners:
coordinator surface actions, coordinator review actions, feature-planning
commands/service/scheduling/storage, looped-review service, native close
admission, node action requests/coordination, root changes, and the federation
approval-dialog component.

The new regression cases cover owner death before receipt completion, terminal
workflow recovery, startup failures with the same request ID, native close
admission during delayed writes/preflight, retryable teardown failure, exact
quoted UTF-8 paths, serialized local/container apply, worker-move exclusion,
and content-free diff failures through stored approval results and notices.
Container command routing is tested using a Docker substitute backed by real
Git; no live Docker or Electron scenario was needed for these backend and
component-test changes.

`mise run test:logged -- --name repository-tests -- mise run test` again
reported the existing non-green validation pattern. Aggregate group logs are
in `orkestrator-test-run.2JIWtv` in the host temporary directory; the outer
logged runner uses `orkestrator-test-run.87v1hq`.

- Root/support repeated the two `migrate-copy` extraction-status mismatches.
  The unchanged owner repeated them alone: 10 passed, 2 failed (2.1 s).
- Desktop repeated the two macOS `profile-cleanup` Keychain-warning
  mismatches. The unchanged owner repeated them alone: 20 passed, 2 failed
  (1.3 s), matching case 1100.
- Claude's offline execution-policy `network` fixture hit its 17 s abort
  deadline. The complete unchanged owner passed alone (4 tests, 25.2 s);
  this confirmed timing flake is recorded in
  [1201](../agent-bridges/1201-claude-execution-policy-network-timeout.md).
- Backend environment moves, Git status/cache setup, worktree-location and
  change-probe fixtures exceeded their five-second deadlines. The unchanged
  environment-move owner remained non-green alone (27 passed, 11 deadline
  failures, 11 follow-on errors, 171.0 s); this is not newly classified as
  flaky. The move-fence and root-apply regressions passed separately.

No assertion, timeout, or skip was relaxed. These results retain the existing
validation limitation rather than claiming the whole repository suite is green.


The final aggregate completed in 1,007.7 s. Web passed 9,949 tests and protocol
passed 1,939; backend passed 12,092 with 22 failures and 12 follow-on errors.
The workspace, root/support, and bridge groups were non-green; the Codex
lockfile group passed. In addition to the deadlines above, the unchanged
`tests/docker-image.test.ts` host-address fixtures repeated two failures alone
(19 passed, 2 failed, 3.1 s). Four unchanged `tests/staged-input-relay.test.ts`
permission fixtures also failed in the aggregate; they were not rerun and are
not classified as flaky here.

A final close-failure hardening check added durable pending-teardown refusal
for native prompts and new coordinator delegations, so a retained tab cannot
start fresh work while reconciliation still owns its teardown intent. The
close/coordinator regression run passed (16.9 s), followed by all 30 native
agent service test files (11.8 s) and another complete `mise run check` (5.0 s).

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** the backend, protocol and CLI failures were five- or
  six-second deadlines of Bun's 5 s default budget on a host at load 58-290
  (2026-10-27); the owners the case does not name a test for set no explicit
  budget at `863b57821`. Every named failure is tracked by its owning case.
  The migrate-copy, profile-cleanup, docker-image and staged-input-relay
  failures were deterministic on this macOS host and on `origin/main`, not
  flakes.
- **Fix:** `6302f96c6` (#2306) raised the default test and hook budget to a
  60 s hang watchdog (`tests/default-test-timeout.ts`).
- **Owning cases:**
  - Environment move and move-recovery deadlines
    (`apps/backend/src/core/environments/move.test.ts`):
    [1106](../environments-and-containers/1106-environment-move-git-fixtures-under-host-load.md)
    (resolved).
  - Coordinator-service Git status cases
    (`apps/backend/src/core/coordinator/service.test.ts`):
    [0945](../coordinator-and-multi-review/0945-coordinator-dirty-submodule-switch-timeout.md)
    (resolved) and
    [0461](../coordinator-and-multi-review/0461-coordinator-fetch-remotes-submodule-timeout.md)
    (resolved).
  - Worktree location and alias deadlines
    (`apps/backend/src/core/commands/environment-worktree-location.test.ts`):
    [1107](../environments-and-containers/1107-worktree-location-aggregate-timeouts.md)
    (resolved).
  - Terminal history deadline (`apps/backend/src/core/terminal-history.test.ts`):
    [0213](../backend-services-and-tooling/0213-terminal-history-aggregate-timeout.md)
    (resolved) and
    [0954](../backend-services-and-tooling/0954-terminal-history-paging-aggregate-timeout.md)
    (resolved).
  - Change-tracking review-regression deadlines
    (`apps/backend/src/core/change-tracking/review-regressions.test.ts`):
    [0512](../coordinator-and-multi-review/0512-change-tracking-deadline-wall-clock.md)
    (resolved).
  - Review-validation worker deadline
    (`apps/backend/src/core/review-validation-worker.test.ts`, split into
    `apps/backend/src/core/review/validation-worker.*.test.ts` in
    `dc90609bf`): fixed by `6302f96c6`.
  - Agent-accounts containers deadline
    (`apps/backend/src/core/agent-accounts-containers.test.ts`, now
    `apps/backend/src/core/agent-accounts/containers.test.ts`): fixed by
    `6302f96c6`.
  - Leaf-node MCP list deadline (`apps/backend/src/core/control-mcp/leaf-nodes.test.ts`):
    [9900](../backend-services-and-tooling/9900-control-mcp-pagination-fixture-commits.md)
    (resolved).
  - Storage writer-guard deadline (`apps/backend/src/core/storage/writer-guards.test.ts`):
    [1309](../backend-services-and-tooling/1309-storage-writer-guard-raw-scan-timeout.md)
    (resolved); also fixed by `6302f96c6`.
  - Fork, worktree creation, diff-statistics and watcher deadlines in the
    affected-test run: [1105](../environments-and-containers/1105-environment-fork-source-commit-timeout.md),
    [0188](../environments-and-containers/0188-environment-worktree-aggregate-timeouts.md),
    [0962](../coordinator-and-multi-review/0962-diff-stats-in-flight-baseline-aggregate-timeout.md),
    [1110](../coordinator-and-multi-review/1110-diff-stats-reset-baseline-deadline.md)
    and [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md)
    (all resolved).
  - `opencode-host-start.test.ts` and `native-agent-service-activity-batch.test.ts`
    fast failures (`apps/backend/src/core/`):
    [0723](../backend-services-and-tooling/0723-opencode-host-shutdown-retry-race.md),
    [1000](../backend-services-and-tooling/1000-opencode-host-start-concurrent-launch.md)
    and [0247](../native-agents-and-transcripts/0247-activity-batch-sweep-no-requests.md)
    (all resolved).
  - `native shell completion execution > fish parses collisions …`
    (`packages/cli/tests/command-surface.test.ts`):
    [0955](../backend-services-and-tooling/0955-cli-fish-completion-aggregate-timeout.md)
    (resolved).
  - `AgentNativeTab commands > typing after the sigil filters a maximal list…`
    (`apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx`):
    [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md)
    (resolved).
  - `long transcript fixture > … 20 scroll/expand cycles`
    (`apps/web/src/components/chat/rich-transcript.long-fixture.test.tsx`):
    [0627](../native-agents-and-transcripts/0627-long-transcript-fixture-aggregate-timeout.md)
    (open).
  - `WorkspaceChangeProbe > stops measuring a repository whose snapshots are
    repeatedly slow` (`packages/protocol/src/node/workspace-change-probe.test.ts`,
    5.2 s): [0256](../backend-services-and-tooling/0256-workspace-change-probe-aggregate-timeout.md)
    (resolved); also fixed by `6302f96c6`.
  - Claude coordinator sandbox cases
    (`bridges/claude-bridge/src/conformance-coordinator-sandbox-live.test.ts`):
    [1165](../agent-bridges/1165-claude-live-cli-qualification-aggregate-timeouts.md)
    (resolved) and
    [1125](../agent-bridges/1125-claude-offline-cli-qualification-deadlines.md)
    (resolved).
  - `Claude CLI execution policy qualification > network`
    (`bridges/claude-bridge/src/conformance-execution-policy-live.test.ts`):
    [1201](../agent-bridges/1201-claude-execution-policy-network-timeout.md)
    (resolved).
  - Two `pruneProfiles` cases (`apps/desktop/scripts/dev/profile-cleanup.test.ts`):
    [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md)
    (resolved; deterministic on macOS, not a flake).
  - Two `verified copy helper` cases (`tests/unit/migrate-copy.test.ts`),
    two `pinned image identity` cases (`apps/backend/tests/docker-image.test.ts`)
    and four `staged input relay` cases (`apps/backend/tests/staged-input-relay.test.ts`):
    not a flake (failed alone and on `origin/main`; recorded as deterministic
    `main` failures in [1140](1140-direct-history-cursors-0232-validation.md),
    environmental).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
