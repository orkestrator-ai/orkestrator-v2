# Five-hour account switching branch validation

- **ID:** 5702
- **Status:** resolved
- **Date observed:** 2026-11-05
- **Branch:** `auto-switching-window-b27fbfabc033-r1` at `e480b72d0`, on merge base `00948752f`.
- **Original command:** `mise run test`, run by review validation with the package-configured workers. The exact worker grant is not in the review package.
- **Duration and counts:** the suite took 3527.5 s and exceeded the 1,800,000 ms group deadline, so Bun printed no closing summary and has no total counts. The triage lists 60 failures: 51 in 15 named owner files and 9 with no file named.
- **Evidence:** `.orkestrator/review-artifacts/review-validation-0db88652-dc4d-4555-a3b6-e9dc66c31b65/validation-04.stdout.txt`, in that worktree.

The triage marked 21 of the failures `related`, each with the reason
`imports-changed-file`. That reason records an import path, not a cause. The
branch's edits to `packages/protocol/src/multi-review.ts` and
`packages/protocol/src/review-fanout.ts` change comments only, and none of the
seven `related` owners names `agent-account-auto-switch`, `multi-review` or
`review-fanout`.

Rerun alone at `81346e6fb` (the same branch rebased on `af2e566e5`, with the
later switching commits), one worker each, through `mise run test:logged` with
`bun test <owner> --parallel=1 --only-failures`. Host load average was about 12
at the start of this batch and 3.6 near its end.

| Owner | Recorded failure | Alone |
| --- | --- | --- |
| `tests/unit/workspace-setup-preserve.test.ts` (5) | Null subprocess status at the 5 s deadline | Pass, 6.5 s |
| `apps/backend/tests/container-readiness.test.ts` (2) | 1586.95 ms against a 1500 ms bound; a renewed wait failed at 3573.76 ms | Pass, 4.9 s |
| `apps/backend/tests/portable-inputs-stamps.test.ts` (8) | Entrypoint boots hit the 60 s deadline | Pass, 128.3 s |
| `apps/backend/tests/portable-inputs-user-extensions.test.ts` (2) | Null subprocess status at the 5 s deadline | Pass, 2.0 s |
| `apps/backend/tests/claude-state-signal-integration.test.ts` (1) | `working 5 0` where `working 20 0` was expected. See [1102](../native-agents-and-transcripts/1102-claude-hook-concurrent-counter-snapshot.md) | Pass, 0.4 s |
| `apps/backend/tests/commands-container-exec.test.ts` (1) | Credential helper check timed out at 5 s | Pass, 2.4 s |
| `packages/cli/tests/command-surface.test.ts` (2) | Shell completion timed out at 5 s | Pass, 1.3 s |
| `tests/unit/workspace-setup-git-mirror.test.ts` (14) | `git push` and hook timeouts at 5 s | Pass, 7.6 s |
| `tests/unit/container-account-markers.test.ts` (1) | Timed out at 5 s | Pass, 0.2 s |
| `apps/backend/tests/staged-input-relay.test.ts` (5) | Timed out at 5 s | Pass, 0.8 s |
| `apps/backend/src/core/shell-process-state.test.ts` (1) | Expected `false`, got `true`, at 403.40 ms | Pass, 1.0 s |
| `apps/desktop/scripts/dev/fixture.test.ts` (6) | Timed out at 5 s | Pass, 4.3 s |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` (2) | Timed out at 5 s | Pass, 0.9 s |
| `apps/backend/src/core/commands/files-local-scan.test.ts` (1) | Timed out at 5 s | Pass, 2.4 s |
| `apps/backend/src/core/coordinator/mail-attachments.test.ts` (1) | Timed out at 5 s | Pass, 2.6 s |
| `apps/backend/src/core/change-tracking/measurement-file-cap.test.ts` (1) | Timed out at 5 s | Pass, 2.2 s |
| `apps/web/src/components/chat/NativeResumeSessionDialog.test.tsx` (1) | Timed out at 5 s | Pass, 3.4 s |

The next aggregate, started at 11:20 UTC on the same branch, finished its
workspace group in 587.9 s. Backend 15,501 passed and 0 failed, web 12,551
passed and 0 failed, desktop 1,775 passed and 0 failed, CLI 475 passed and 0
failed. None of the owners above failed in it.

Four more 5 s timeouts have no located owner and were not rerun alone:
`cleanup after failed container start removes only successfully created
resources`, `stop_worker_turn > an idle tab answers plainly, and nothing is
marked or stopped`, `git fsmonitor > project-home status auto-starts and
preserves the configured daemon` and `reset and orphan prune preserve linked
worktrees without external ownership`. None failed in that next aggregate.

**Hypothesis:** host load slowed real `git`, shell and entrypoint subprocesses
past their deadlines: the same owners passed in the next aggregate, which took
about a sixth as long. Not established, because the original run recorded no
host load. Next recurrence: record load and the subprocess's own duration.

These are not flakes and stay out of this case:

- `packages/protocol/src/node/standalone-service-install.test.ts`, `a release without a published lockfile still installs, resolving afresh`: fails alone too (`node_modules/leaf/package.json` is absent), in a file this branch does not change.
- `tests/unit/flaky-tests-index.test.ts`: the case 4312 and 5701 files lacked their ID lines, which is a register defect rather than a timing failure.

No assertion, timeout or skip changed in any owner.

## Sweep note (2026-12-08)

Most failures in the 2026-11-05 run hit Bun's 5 s default under load. The original readiness owner passed alone in 4.9 s.

- **Covered:**
  - 5 s default timeouts in `tests/unit/workspace-setup-preserve.test.ts` (5),
    `apps/backend/tests/portable-inputs-user-extensions.test.ts` (2),
    `apps/backend/tests/commands-container-exec.test.ts` (credential helper),
    `tests/unit/workspace-setup-git-mirror.test.ts` (14),
    `tests/unit/container-account-markers.test.ts` (1),
    `apps/backend/tests/staged-input-relay.test.ts` (5),
    `apps/desktop/scripts/dev/fixture.test.ts` (6),
    `apps/backend/src/core/commands/files-local-scan.test.ts` (1),
    `apps/backend/src/core/coordinator/mail-attachments.test.ts` (1),
    `apps/backend/src/core/change-tracking/measurement-file-cap.test.ts` (1),
    and the four unlocated tests (`cleanup after failed container start
    removes only successfully created resources`, `stop_worker_turn > an idle
    tab answers plainly, and nothing is marked or stopped`, `git fsmonitor >
    project-home status auto-starts and preserves the configured daemon`,
    `reset and orphan prune preserve linked worktrees without external
    ownership`): fixed by `6302f96c6`.
  - Shell completion, 5 s (`packages/cli/tests/command-surface.test.ts`):
    fixed by `6302f96c6`; also
    [0955](../backend-services-and-tooling/0955-cli-fish-completion-aggregate-timeout.md)
    and
    [9944](../backend-services-and-tooling/9944-cli-bash-completion-aggregate-timeout.md)
    (resolved).
  - `pruneProfiles`, 5 s (`apps/desktop/scripts/dev/profile-cleanup.test.ts`):
    fixed by `6302f96c6`; also
    [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md)
    (resolved).
  - `NativeResumeSessionDialog`, 5 s
    (`apps/web/src/components/chat/NativeResumeSessionDialog.test.tsx`):
    fixed by `6302f96c6`; also
    [1653](../native-agents-and-transcripts/1653-resume-dialog-archived-restore-timeout.md)
    (resolved).
  - Entrypoint boots at the 60 s deadline
    (`apps/backend/tests/portable-inputs-stamps.test.ts`):
    [5561](../environments-and-containers/5561-portable-input-stamps-spawn-latency-deadline.md)
    (environmental).
  - `working 5 0` hook counter
    (`apps/backend/tests/claude-state-signal-integration.test.ts`):
    [1102](../native-agents-and-transcripts/1102-claude-hook-concurrent-counter-snapshot.md)
    (resolved).
  - Empty group reported live (`apps/backend/src/core/shell-process-state.test.ts`,
    now `packages/protocol/src/node/shell-process-state.test.ts`):
    [9840](../backend-services-and-tooling/9840-empty-process-group-observation.md)
    (resolved).
  - `a release without a published lockfile still installs, resolving afresh`
    (`packages/protocol/src/node/standalone-service-install.test.ts`): not a
    flake (fails alone).
  - `tests/unit/flaky-tests-index.test.ts`: not a flake (missing ID lines).
- **Still uncovered:**
  - `bounded in-container boot wait > a pending shell probe is clipped to
    the remaining overall deadline` (`apps/backend/tests/container-readiness-boot-wait.test.ts`)
    exceeded its 1,500 ms elapsed assertion. Track the same symptom in
    [6600](6600-live-head-preparation-owners-vary-with-load.md).
  - `bounded in-container boot wait > renews an expired shell wait window
    and accepts readiness in the next exec` (`apps/backend/tests/container-readiness-boot-wait.test.ts`)
    failed inside the readiness wait, which has a 2,000 ms budget. Track
    that test separately in
    [6624](6624-transcript-list-preparation-related-false-match.md).
- **Needed:** An owning case or verified repair for each of the recorded boot-wait symptoms.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. Boot probes passed the contention exercise. The slow
owner already waits for capacity. Need a shell probe timeline across clipping and
renewal during a failing run to explain the original long aggregate. The complete
container-readiness-boot-wait owner passed three times each on cores 9 and 7 with
three burners and one Bun worker (24/24 on core 7). These are real shell probes
against fake Docker.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `a pending shell probe is clipped to the remaining overall deadline` | `apps/backend/tests/container-readiness-boot-wait.test.ts` | Fixed: [10824](../environments-and-containers/10824-boot-wait-shell-start-counted-as-wait.md) |
| `renews an expired shell wait window…` | `apps/backend/tests/container-readiness-boot-wait.test.ts` | Fixed: [10824](../environments-and-containers/10824-boot-wait-shell-start-counted-as-wait.md) |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 19 unit test files named here that still exist also ran under load;
all passed every run.

Closed: nothing in this file is left without an owner.
