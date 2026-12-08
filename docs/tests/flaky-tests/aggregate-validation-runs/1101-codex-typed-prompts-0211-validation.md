# Codex typed prompts (todo 0211) branch validation

Current path for the recorded account file is `apps/backend/src/core/agent-accounts/accounts.test.ts`.

- **ID:** 1101
- **Status:** resolved
- **Date observed:** 2026-10-26
- **Branch:** `prompt-display-bug-7b20be78777d-r1` at `fdcb5345d`, based on
  `origin/main` `ce205ad34`. The branch changes only `bridges/codex-bridge`,
  `e2e/agent-testing` and docs; `apps/backend`, `apps/desktop`, `packages` and
  `tests` are identical to `origin/main`.
- **Command:** `mise run test` (logs `orkestrator-test-run.Y6HDo7` below the
  host temporary directory). Bridges and the Codex protocol lockfile passed
  (bridges 159.8 s); the workspace group and root/support group exited 1.
- **Host:** shared macOS host, 18 cores, load average 23–30 while the suite
  and the reruns below ran (other sessions' suites in parallel).

## Failures and what they are

Every owner rerun used
`mise run test:logged -- --name 0211-<label> -- bun test --cwd <package> <file> --parallel=1`
on the branch. The `origin/main` column is a detached `origin/main` worktree
(`/private/tmp/orkestrator-verify-main-94c2a263`, since removed): its full
`mise run test` (`orkestrator-test-run.PofpIi`) and focused owner runs
(`g52w2w`, `Rz6D9p`, `M8k3bU`, `MHvg8P`, `Ks8uxh`).

| Owning file | Aggregate failures | Owner alone on the branch | `origin/main` | Registry |
| --- | --- | --- | --- | --- |
| `apps/backend/src/core/environments/move.test.ts` | Nested-submodule moves (same disk, copy), failed submodule re-link, restart re-link, `rejected path commit clears the journal…` (both), Cursor read failure retention; five-second deadlines | 32 passed, 6 failed (all five-second deadlines), 110.2 s | Same deadline failures in the full suite and focused runs, `rejected path commit … (true)` included | [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md), [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md), [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md), [0935](../environments-and-containers/0935-environment-move-cursor-read-failure-timeout.md) (open). `rejected path commit` has no own case; recorded here. |
| `apps/backend/src/core/worktrees/snapshots-git.test.ts` | `real Git through the shared owner`: tracked edit, linked-worktree staging, shared ref baseline; five-second deadlines | 2 passed, 2 failed (tracked edit, linked-worktree staging), 11.7 s | Same cases failed in the full suite and focused run | [0180](../environments-and-containers/0180-worktree-tracked-edit-cache-hit.md) (open); the staging and shared-ref cases recorded here. |
| `apps/backend/tests/worktree-watcher.test.ts` | `startWorktreeWatcher > observes a real file write` | passed, 1.0 s | Failed in the full suite and alone | [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md) (open) |
| `apps/backend/tests/commands-integration.test.ts` | `injects workspace artifact git excludes into local worktrees before status reads`, hook deadline at 13.4 s | passed, 28.7 s | Did not fail in the full suite or the focused rerun | [0187](../environments-and-containers/0187-workspace-artifact-git-excludes-timeout.md), reopened as a recurrence |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` | Two `pruneProfiles` cases with an unexpected `keychainWarning` | 20 passed, 2 failed, deterministic | Same two fail | [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md) (macOS only) |
| `tests/unit/migrate-copy.test.ts` | `verified copy helper > a missing listing/root completion times out as extract-failed`: extraction status 2, not 0 | 10 passed, 2 failed, deterministic | Same two fail | [1013](1013-interactive-command-main-merge-validation.md) (retained alone there too) |

## Conclusion

None of these files is owned or reached by the 0211 change, and every one
except commands-integration fails the same way on `origin/main`. The
backend failures are five-second deadlines on real-Git fixtures under host
load; they reproduce on `origin/main` under the same load, so they are not
excused by isolation and stay open in their own cases. The profile-cleanup
and migrate-copy failures are deterministic on this macOS host and belong to
their owners. No assertion, deadline, skip or implementation was changed.


## Review-fix validation — 2026-10-27

The fix is based on `0c5da781c` on the same branch. It preserves matched empty
user rows, removes the unshipped JSONL fallback, and adds coverage for empty
recovered prompts, recovered context in plan mode, each metadata write failure,
and oversized current records. No backend, desktop, migration, gateway or test
runner implementation was changed.

- `mise run test:logged -- --name typed-prompts-regression -- bun test ./bridges/codex-bridge/src/sessions/typed-prompts.test.ts ./bridges/codex-bridge/src/history/rollout-typed-prompts.test.ts ./bridges/codex-bridge/src/app-server-runtime-typed-prompts.test.ts --parallel=3 --only-failures`: all 26 tests passed, 0.9 s.
- `mise run test:logged -- --name typed-prompts-static -- mise run check`: format, lint and typecheck passed, 3.1 s.
- `mise run test:logged -- --name typed-prompts-suite -- mise run test`: exit 1, 556.4 s. Standard workspace/root/bridges/protocol reservations were 4/1/2/1, with two backend workers, on the shared macOS host. Bridges passed in 138.9 s and the protocol lockfile passed. Backend had 11,435 passed, 101 skipped and 13 failed; desktop had 1,369 passed, 16 skipped and two failed; root/support had 3,526 passed and two failed. Web, web-public, CLI, protocol and toolchain passed. The two unrelated area suites were skipped by the import graph.
- Aggregate evidence: `orkestrator-test-run.rX0u3a` under the host temporary directory; outer bounded log `orkestrator-test-run.ZDiSxG/typed-prompts-suite.log.gz`. These are failed runs, not green qualification.

Every owner below was rerun unchanged through `mise run test:logged -- --name
<label> -- bun test <explicit file> --parallel=1 --only-failures`; backend
owners used `bun test --cwd apps/backend` and package-relative paths.

| Owner | Aggregate observation | Owner result |
| --- | --- | --- |
| `apps/backend/src/core/environments/move.test.ts` | Nine timeouts: both nested-submodule moves, rejected-commit rollback, restart re-link, abandoned final copy, source cleanup, rejected path commit `(false)`, nonzero Git exit after rename, and cleanup retries preserving a new source directory. | `typed-prompts-move-owner`: 34 passed, four failed and four between-test errors, 72.3 s. Both nested moves, failed re-link and restart re-link still time out at five seconds; Git submodule errors accompany cancellation. Artifact `orkestrator-test-run.vvYtRP`. This owner remains non-green; load alone is not an established cause. |
| `apps/backend/tests/commands-integration.test.ts` | Artifact git-excludes injection (5012.79 ms) and enabling Git scan caches (6152.58 ms). | `typed-prompts-integration-owner`: complete owner passed, 26.3 s. Aggregate-only observations; see also [0187](../environments-and-containers/0187-workspace-artifact-git-excludes-timeout.md). |
| `apps/backend/tests/commands-registry-environments.test.ts` | Creating a local worktree from the fetched remote base branch (7149.64 ms). | `typed-prompts-environments-owner`: complete owner passed, 24.3 s. An aggregate-only observation in this run. |
| `apps/backend/tests/worktree-watcher.test.ts` | Zero observed changes after the bounded write loop (2011.66 ms). | `typed-prompts-watcher-owner`: complete owner passed, 2.7 s; recurrence of [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md). |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` | The same two unexpected `keychainWarning` fields. | `typed-prompts-profile-cleanup-owner`: 20 passed, two failed, 0.9 s; artifact `orkestrator-test-run.SoQcV5`. |
| `tests/unit/migrate-copy.test.ts` | The same two extraction-status mismatches (`2`, expected `0`). | `typed-prompts-migrate-copy-owner`: 10 passed, two failed, 2.0 s; artifact `orkestrator-test-run.Uw5R9j`. |

### Browser observations

`mise run test:agent:browser:isolated` started credential-free Codex fixture
`qa-browser-7bf0a674-ae9`, one Playwright worker, alongside the aggregate. The
unchanged gateway file reported three failures: `real browser gateway exercises
an authoritative local environment` saw zero changed files at its 15 s deadline
(line 601); `capped file tree loads subtrees, retries failures and refreshes
across inactive views and reload` did not find `fresh.o` at its 15 s deadline
(line 836); and `review validation queues across worktrees and runs while its
environment is inactive` remained queued at its 5 s deadline (line 2436).

A fresh credential-free profile `typed-prompts-gateway-1027` reran those three
cases from `browser-gateway.spec.ts` with one worker:

`ORKESTRATOR_AGENT_TEST_PROFILE=typed-prompts-gateway-1027 ORKESTRATOR_AGENT_TEST_RUN_ID=typed-prompts-gateway-1027 mise run test:logged -- --name typed-prompts-gateway-owner -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/browser-gateway.spec.ts --workers=1 --grep 'real browser gateway exercises|capped file tree loads|review validation queues'`

Result: one passed, one failed, one skipped, 47.6 s, exit 1. The authoritative
local-environment case passed; the capped-tree case repeated the missing
`fresh.o` failure. The queue case skipped because this manual profile lacked
the private two-slot scheduler fixture, so it was not requalified. This was a
filtered owner rerun, not a complete owning-file pass. Evidence:
`orkestrator-test-run.UEKnCv/typed-prompts-gateway-owner.log.gz` under the host
temporary directory, and `output/agent-testing/typed-prompts-gateway-1027/browser/`.
The manual profile was stopped and reset. No assertion, deadline, skip or
implementation was changed to hide these failures. Live billed provider,
Docker, Electron-specific and iOS qualifications were not run for this bridge
replay fix.


The full isolated browser run reached its 900 s test deadline after starting
case 27 of 106 (persisted diff baselines), without a complete Playwright
summary. It exited 1 after 915.81 s including cleanup. The runner confirmed
`qa-browser-7bf0a674-ae9` was stopped and reset. Partial artifacts remain under
`output/agent-testing/qa-browser-7bf0a674-ae9/browser/`. The interrupted run
cannot establish how the remaining cases behave, and the skipped scheduler
case remains a coverage limitation. The typed-prompt live-provider spec was
not reached; the credential-free run does not opt into billed turns.

## Ship verification — 2026-10-27

Branch at `6771e8855`, based on `ce205ad34`; `apps`, `packages` and `tests`
are still identical to that base. Host load average 21–49 throughout.

- `bun run test:bridge` in `bridges/codex-bridge`: 2,440 passed, 46 skipped,
  none failed.
- `mise run test:logged -- --name 0211-verify-suite -- mise run test`: exit 1.
  Backend 11,431 passed, 101 skipped, 17 failed; desktop two failed
  (profile-cleanup); root/support 3,526 passed, two failed (migrate-copy).
  Every other task passed.

Owners rerun alone (`bun test --preload ../../tests/setup-node.ts <file>
--parallel=1`) on the branch, then on a detached worktree of the base
`ce205ad34` in the host temporary directory with its own `bun install` (no
links into the build worktree; removed afterwards):

| Owner | Branch alone | Base alone |
| --- | --- | --- |
| `apps/backend/src/core/agent-accounts.test.ts` | passed | not needed |
| `apps/backend/src/core/public-api/public-api-projects.test.ts` | passed | not needed |
| `apps/backend/src/core/worktrees/snapshots-git.test.ts` | passed | not needed |
| `apps/backend/src/core/diff-stats-tracking.test.ts` | one retarget timeout; then passed once, failed once | passed |
| `apps/backend/tests/commands-registry-environments.test.ts` | three timeouts; then passed twice | passed |
| `apps/backend/src/core/commands/environment-worktree-location.test.ts` | two failed | one failed (alias retargeting) |
| `apps/backend/tests/commands-integration.test.ts` | one failed (git excludes, 5 s) | one failed (scan caches, 5 s) |
| `apps/backend/src/core/environments/move.test.ts` | three failed | four failed |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` | two failed (1100) | two failed |
| `tests/unit/migrate-copy.test.ts` | two failed | two failed |

The diff-stats and registry-environments failures come and go on identical
files under this load; the others fail on the base too. No assertion,
deadline, skip or implementation was changed.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** the real-Git, watcher and fixture deadlines are flakes (or
  host-load failures that also failed on `origin/main`) tracked by their
  owning cases; the scan-cache, registry and gateway queue failures were
  starved 5 s deadlines (Bun's default, and Playwright's default assertion
  timeout) observed only before 2026-11-16. The profile-cleanup and
  migrate-copy failures were deterministic on this macOS host, not flakes.
- **Fix:** `6302f96c6` (#2306) raised the default test and hook budget to a
  60 s hang watchdog (`tests/default-test-timeout.ts`) and gave the browser
  Playwright config a 30 s assertion watchdog; none in this change for the
  rest.
- **Owning cases:**
  - Nested-submodule moves, same disk and copy
    (`apps/backend/src/core/environments/move.test.ts`):
    [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md)
    (resolved).
  - Failed submodule re-link (same file):
    [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md)
    (resolved).
  - Restart re-link (same file):
    [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md)
    (resolved).
  - `rejected path commit clears the journal and preserves subsequent edits`
    (both; now `apps/backend/src/core/environments/move.recovery.test.ts`):
    [9822](../environments-and-containers/9822-environment-move-rejected-commit-worktree-unregistered.md)
    (open).
  - Cursor read failure retention (same file):
    [0935](../environments-and-containers/0935-environment-move-cursor-read-failure-timeout.md)
    (resolved).
  - Rejected-commit rollback, abandoned final copy, source cleanup, nonzero
    Git exit after rename and cleanup retries (same file):
    [1106](../environments-and-containers/1106-environment-move-git-fixtures-under-host-load.md)
    (resolved).
  - `real Git through the shared owner > a tracked edit that never touches the
    index is detected` (`apps/backend/src/core/worktrees/snapshots-git.test.ts`):
    [0180](../environments-and-containers/0180-worktree-tracked-edit-cache-hit.md)
    (open); linked-worktree staging and shared-ref baseline (same file):
    [0957](../environments-and-containers/0957-worktree-index-and-shared-ref-aggregate-timeouts.md)
    (resolved).
  - `startWorktreeWatcher > observes a real file write`
    (`apps/backend/tests/worktree-watcher.test.ts`):
    [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md)
    (resolved).
  - `injects workspace artifact git excludes into local worktrees before
    status reads` (`apps/backend/tests/commands-integration.test.ts`):
    [0187](../environments-and-containers/0187-workspace-artifact-git-excludes-timeout.md)
    (resolved); enabling Git scan caches (same file, 6152.58 ms): fixed by
    `6302f96c6`.
  - Creating a local worktree from the fetched remote base branch
    (`apps/backend/tests/commands-registry-environments.test.ts`, 7149.64 ms):
    [0384](../environments-and-containers/0384-environment-lifecycle-aggregate-git-lock-and-timeout.md)
    (resolved); fixed by `6302f96c6`.
  - Two `pruneProfiles` cases (`apps/desktop/scripts/dev/profile-cleanup.test.ts`):
    [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md)
    (resolved); not a flake (deterministic macOS host dependence).
  - `verified copy helper > a missing listing/root completion times out as
    extract-failed` (`tests/unit/migrate-copy.test.ts`): not a flake
    (deterministic on this host); later fixture-timeout flake tracked in
    [10009](../environments-and-containers/10009-migrate-copy-fixture-shell-timeout.md)
    (open).
  - `real browser gateway exercises an authoritative local environment`
    (`e2e/agent-testing/browser-gateway.spec.ts`):
    [2401](../previews-annotations-and-gateway/2401-browser-smoke-terminal-history-marker.md)
    (resolved).
  - `capped file tree loads subtrees, retries failures and refreshes across
    inactive views and reload` (same file):
    [2930](../previews-annotations-and-gateway/2930-capped-file-tree-exceeds-test-budget.md)
    (open).
  - `review validation queues across worktrees and runs while its environment
    is inactive` (same file, 5 s assertion): fixed by `6302f96c6`.
  - Unnamed failures in `apps/backend/src/core/agent-accounts/accounts.test.ts`
    and `apps/backend/src/core/public-api/public-api-projects.test.ts` (ship
    verification, both passed alone): owning-file cases
    [0770](../backend-services-and-tooling/0770-agent-account-login-cancel-spawn-wait.md),
    [9850](../backend-services-and-tooling/9850-agent-account-old-result-login-wait.md)
    and
    [0905](../backend-services-and-tooling/0905-public-api-environment-create-replay-timeout.md)
    (all resolved).
  - Retarget timeout (`apps/backend/src/core/diff-stats-tracking.test.ts`):
    [1110](../coordinator-and-multi-review/1110-diff-stats-reset-baseline-deadline.md)
    (resolved).
  - Alias retargeting (`apps/backend/src/core/commands/environment-worktree-location.test.ts`):
    [1107](../environments-and-containers/1107-worktree-location-aggregate-timeouts.md)
    (resolved).
  - The isolated browser run reaching its 900 s suite deadline: not a test
    failure (no case was attributed).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
