# Agent interactions (0001) validation: known backend timing flakes

- **ID:** 0900
- **Status:** resolved
- **Date observed:** 2026-10-25
- **Change under test:** todo 0001 (agent interactions and permissions) on branch `todo-0001-agent-interactions-db4f03351da7`, based on `00a0cb82`: OpenCode auto-answer removal, read-only policy reporting, Claude question previews, Claude tmux and Grok pauses, CLI hold, Codex questions. None of the failing owners or their production code was changed.
- **Original command:** `mise run test:logged -- --name full-non-ios -- mise run test` (worktree on an external Lexar drive, other worktrees validating on the same host).
- **Aggregate result:** failed after 1574.9 s. Bridges and the codex protocol lockfile passed; in the workspace group every package but backend reported 0 fail. Backend ran 11519 tests: 11427 pass, 89 skip, 3 fail:
  - `apps/backend/src/core/transcript-artifacts/mermaid-render.test.ts`: `mermaid rendering > the external watchdog ends a blocked render within the deadline and the browser is gone` (5580.05 ms, elapsed over the deadline bound); see [9858](../design-canvas-and-artifacts/9858-mermaid-watchdog-elapsed-under-load.md) and [9866](../design-canvas-and-artifacts/9866-mermaid-watchdog-aggregate-deadline.md).
  - `apps/backend/src/core/environments/move.test.ts`: `move_environment > moves a worktree with nested submodules (copy)` (5062.59 ms) and `restart recovery re-links submodules of an adopted or abandoned copy` (5064.65 ms), five-second timeouts; see [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md) and [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md).
- **Root group:** 3430 pass, 1 fail in `tests/unit/test-diagnostic-bounds.test.ts`. That was a real convention violation in a new test of this change (`NativeAgentQuestionCard.test.tsx` passed a DOM query result to `toBeNull`), corrected in the same change; the owner then passed (16 pass). Not a flake.
- **Owner reruns:** each passed alone: `mise run test:logged -- --name rerun-mermaid -- bun test --cwd apps/backend ./src/core/transcript-artifacts/mermaid-render.test.ts --parallel=1` (28.8 s) and `mise run test:logged -- --name rerun-move -- bun test --cwd apps/backend ./src/core/environments/move.test.ts --parallel=1` (37.8 s).
- **Evidence:** `orkestrator-test-run.aMkTVq/` under the host temporary directory.

No assertion, timeout or skip was changed for these tests. Shared-host and external-drive contention is a possible contributor, not an established cause.

## Triage (2026-11-15)

Left open. `environment-move.test.ts` calls `setDefaultTimeout(30_000)`, smaller than the shared 60 s default in `tests/default-test-timeout.ts`, so [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md) and [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md) own those two timeouts. The Mermaid watchdog elapsed-bound failure is an assertion on a measured deadline, not a test budget, and stays with [9858](../design-canvas-and-artifacts/9858-mermaid-watchdog-elapsed-under-load.md) and [9866](../design-canvas-and-artifacts/9866-mermaid-watchdog-aggregate-deadline.md).

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: covered by
owning-group cases.

- **Root cause:** each failure is a flake already tracked by its owning case:
  the Mermaid watchdog's elapsed-bound assertion and two environment-move
  timeouts at Bun's 5 s default (5,062.59 and 5,064.65 ms). The root-group
  diagnostic failure was a real convention violation in the change under
  test, fixed in that change, not a flake.
- **Fix:** none in this change.
- **Owning cases:**
  - `mermaid rendering > the external watchdog ends a blocked render within the deadline and the browser is gone` (`apps/backend/src/core/transcript-artifacts/mermaid-render.test.ts`): [9858](../design-canvas-and-artifacts/9858-mermaid-watchdog-elapsed-under-load.md) (resolved) and [9866](../design-canvas-and-artifacts/9866-mermaid-watchdog-aggregate-deadline.md) (resolved).
  - `move_environment > moves a worktree with nested submodules (copy)` (`apps/backend/src/core/environments/move.test.ts`): [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md) (resolved).
  - `restart recovery re-links submodules of an adopted or abandoned copy` (`apps/backend/src/core/environments/move.test.ts`): [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md) (resolved).
  - `bounded test diagnostics > never passes a DOM-producing query result directly to toBeNull` (`tests/unit/test-diagnostic-bounds.test.ts`): not a flake (a new test in the change passed a DOM query result to `toBeNull`; corrected in the same change).
- **Reproduced:** no - sweep closure from the recorded evidence.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
