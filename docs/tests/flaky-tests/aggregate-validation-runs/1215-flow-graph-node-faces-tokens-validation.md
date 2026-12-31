# Flow graph node faces and live pipeline tokens branch validation

Current path for the relocated file: `apps/backend/src/core/native-agent/service-reconciliation.test.ts`.

- **ID:** 1215
- **Status:** resolved
- **Date observed:** 2026-10-27
- **Branch:** `flow-graph-node-faces-tokens-6a89c0a23e19` at `4814836ca`, on
  `origin/main` `405bb445e`. The branch changes the build pipeline supervisor
  and review fan-out (`apps/backend/src/core/build-pipeline-*`), the shared
  flow graph, the pipeline and Multi Review graphs in `apps/web`, the
  `PipelineSession.tokenCount` doc comment, two browser specs and docs. None
  of the owners below is in the change.
- **Command:** `mise run test`, exit 1; groups finished after 751.5 s.
- **Host:** shared macOS host, worktree on an APFS volume mounted `noowners`,
  other sessions' suites running beside it.

## Suite counts

| Group | Passed | Skipped | Failed |
| --- | --- | --- | --- |
| web | 10,193 | 10 | 0 |
| backend | 12,580 | 123 | 23 |
| desktop | — | — | 2 |
| root and agent-support | 3,532 | — | 3 |
| claude-bridge | 1,740 | 6 | 2 |
| codex, acp, cursor, pi bridges | 2,495, 709, 820, 678 | 51, 3, 0, 2 | 0 |
| codex protocol lockfile | passed | | |

## Failures and what they are

The same `mise run test` was run on a fresh clone of `origin/main`
`405bb445e` under `/Volumes/Lexar/orkestrator-baseline.*` (same volume, own
`bun install --frozen-lockfile`, no links into the worktree; deleted
afterwards). It also exited 1: backend 19, desktop 2, root 2, claude-bridge 2.

| Owning file | Branch aggregate | `origin/main` aggregate | Alone | Registry |
| --- | --- | --- | --- | --- |
| `tests/unit/test-diagnostic-bounds.test.ts` | `never passes a DOM-producing query result directly to toBeNull` | passed | **Branch defect**: two new `toBeNull` absence checks in `MultiReviewFlowGraph.test.tsx`. Fixed in `84a6eb160`; 16 passed alone. | — |
| `apps/backend/src/core/environments/move.test.ts` | 12 move, recovery and rollback cases | 5 | Alone with `--parallel=1`: branch 28 passed, 10 failed; `origin/main` 30 passed, 8 failed, with an overlapping but different set each run | [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md), [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md) |
| `apps/backend/src/core/worktrees/snapshots-git.test.ts` | tracked edit, rejected path commit | — | branch 4 passed; `origin/main` 3 passed, 1 failed (shared ref) | [0180](../environments-and-containers/0180-worktree-tracked-edit-cache-hit.md), [0957](../environments-and-containers/0957-worktree-index-and-shared-ref-aggregate-timeouts.md) |
| `apps/backend/src/core/change-tracking/acceptance-sharing.test.ts` | V09 alias watcher and scan; queued-write candidate | queued-write candidate | branch failed V09 once alone, then 15 passed twice; `origin/main` 15 passed three times | [1170](1170-codex-saved-rules-0160-validation.md) |
| `apps/backend/tests/commands-environment-fork.test.ts` | `starts a local fork from the source commit` | passed | branch failed once, then 24 passed twice; `origin/main` 24, 24, then 23 passed and 1 failed | [1122](1122-build-pipeline-flow-graph-validation.md) |
| `apps/backend/src/core/commands/environment-worktree-location.test.ts` | configured roots; alias retargeting | identical | timing failures on both | [1101](1101-codex-typed-prompts-0211-validation.md) |
| `apps/backend/tests/staged-input-relay.test.ts` | 4 owner-only relay cases | identical 4 | identical alone on both, consistent with the `noowners` volume | [1175](1175-codex-default-mode-question-0161-validation.md) |
| `apps/backend/tests/docker-image.test.ts` | 2 `pinned image identity` cases | identical 2 | identical alone on both | [1122](1122-build-pipeline-flow-graph-validation.md) |
| `apps/backend/tests/worktree-watcher.test.ts` | `observes a real file write` | identical | identical alone on both | [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md) |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` | 2 `pruneProfiles` cases | identical 2 | identical alone on both | [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md) |
| `tests/unit/migrate-copy.test.ts` | 2 `times out as extract-failed` cases | identical 2 | identical alone on both | [1101](1101-codex-typed-prompts-0211-validation.md) |
| `bridges/claude-bridge/src/services/session-manager-{lifecycle,persistence}.test.ts` | journal completeness, 2 cases | identical 2 | the two files together fail the same 9 cases on both | [1171](1171-orkestrator-permission-rules-0723-validation.md) |
| `apps/backend/src/core/native-agent-service-reconciliation.test.ts`, `apps/backend/src/core/public-api/public-api-project-init-cascade.test.ts` | passed | shared observations; `project.init` | not rerun | [1175](1175-codex-default-mode-question-0161-validation.md) |

## Conclusion

One failure was the branch's own and is fixed. Every other failing owner is
outside the change, and each either fails the same way on the clean
`origin/main` clone or fails and passes on identical files on both trees
across runs. No assertion, deadline, skip or implementation in an unrelated
owner was changed.


## Review-fix validation, 2026-10-27

On parent `eb6fdc5cc`, the follow-up fixes add bounded delayed-usage polling for
ordinary stages and consolidation, retain terminal error usage, and stamp settled
and paused sessions. The focused supervisor, review fan-out and session-usage
owners passed after the final code edits. The protocol validator, pipeline graph
rendering and five-running-reviewer layout regressions passed as well.
`mise run check` passed, including format, lint and types. The `PipelineFlow`
and `MultiReviewFlow` Playwright specs passed on desktop and mobile (123.0 s).

The aggregate `mise run test` exited 1 after 815.2 s, with failures outside the
changed implementation and regression-test files. Backend finished with 12,580
passed, 123 skipped and 29 failed tests. Its web group passed 10,196 tests
(10 skipped), and protocol passed 2,069 (2 skipped). Root repeated the two
`migrate-copy` extract-status failures; desktop repeated the two profile-cleanup
failures. Backend repeated environment-move, checkout-alias watcher and
lifecycle/Git fixture failures. These overlap the unchanged owners already
investigated above and in [1171](1171-orkestrator-permission-rules-0723-validation.md).
The suite is not green; no unrelated assertion, timeout or skip was changed.

Additional complete-owner reruns with `--parallel=1`:

| Owner | Result |
| --- | --- |
| Claude `session-manager-persistence.test.ts` | 99 passed, 1 skipped, 1 failed: undefined `sessionManagerTestHome` in cleanup. |
| Claude `session-manager-lifecycle.test.ts` | 38 passed, 1 failed: the same undefined cleanup variable. Both offending lines are unchanged in `eb6fdc5cc`. |
| Backend `commands-registry-environments.test.ts` | 63 passed, 5 failed, 1 between-test error: lifecycle hook deadlines and missing expected local Git push configuration. |
| Backend `commands-registry-environments-create.test.ts` | 51 passed, 1 failed: persisted prompt-rename hook deadline. The aggregate hit a different lifecycle hook in this owner, so this rerun does not establish a flake. |

The isolated failed-owner artifacts are `orkestrator-test-run.OPz7Wm`,
`orkestrator-test-run.QZzURC`, `orkestrator-test-run.ZJo2yQ` and
`orkestrator-test-run.Nw7myU` under the host temporary directory. The aggregate
run uses `orkestrator-test-run.4jZ6Sl` with group logs in
`orkestrator-test-run.wzP9nR`.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - Environment move, recovery and rollback cases (`apps/backend/src/core/environments/move.test.ts`): [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md) and [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md) (both resolved).
  - Tracked edit and rejected path commit (`apps/backend/src/core/worktrees/snapshots-git.test.ts`): [0180](../environments-and-containers/0180-worktree-tracked-edit-cache-hit.md) (open) and [0957](../environments-and-containers/0957-worktree-index-and-shared-ref-aggregate-timeouts.md) (resolved).
  - The queued-write candidate (`apps/backend/src/core/change-tracking/acceptance-sharing.test.ts`): [1185](../coordinator-and-multi-review/1185-acceptance-sharing-queued-write-aggregate-timeout.md) (resolved).
  - `fork_environment > starts a local fork from the source commit rather than origin/main` (`apps/backend/tests/commands-environment-fork.test.ts`): [1105](../environments-and-containers/1105-environment-fork-source-commit-timeout.md) (resolved).
  - `project.init` (`apps/backend/src/core/public-api/public-api-project-init-cascade.test.ts`): [1109](../environments-and-containers/1109-project-init-hook-aggregate-timeout.md) (resolved).
  - Not flakes on this evidence: the branch's own `toBeNull` defect (`tests/unit/test-diagnostic-bounds.test.ts`), and the owners that failed identically alone on both the branch and a clean `origin/main` clone on the `noowners` volume (`environment-worktree-location`, `staged-input-relay`, `docker-image`, `worktree-watcher`, `profile-cleanup`, `migrate-copy`, and the Claude session-manager journal cases, whose reruns hit an undefined `sessionManagerTestHome` in cleanup).
- **Still uncovered:**
  - The V09 alias watcher and scan case (`apps/backend/src/core/change-tracking/acceptance-sharing.test.ts`) - last observed 2026-10-27, failed once alone on the branch, then passed twice; symptom not recorded; no owning case.
  - Lifecycle hook deadlines and the missing local Git push configuration (`apps/backend/tests/commands-registry-environments.test.ts`, five failures and a between-test error) and the persisted prompt-rename hook deadline (`apps/backend/tests/commands-registry-environments-create.test.ts`) - last observed 2026-10-27, failed in owner reruns; durations and test names not recorded; no owning case.
- **Tried:** searched every group index for each owning file and test; no
  rerun.
- **Needed:** an owning case in coordinator-and-multi-review for the V09
  alias watcher case, and the names and budgets of the command-registry hook
  failures (which failed alone, so they need a fix or a non-flake
  classification).

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. acceptance-sharing passed in the three-worker backend
selection. Need the V09 alias watcher event sequence and lifecycle hook failures
from the isolated reproduction. Those also occurred outside aggregate admission.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `V09` acceptance case | `apps/backend/src/core/change-tracking/acceptance-sharing.test.ts` | Passed 5 of 5 under load. |
| Local stop case | `apps/backend/tests/commands-registry-environments.test.ts` | Passed 5 of 5 under load. |
| Rename case | `apps/backend/tests/commands-registry-environments-create.test.ts` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 15 unit test files named here that still exist also ran under load;
all passed every run.

Closed: nothing in this file is left without an owner.
