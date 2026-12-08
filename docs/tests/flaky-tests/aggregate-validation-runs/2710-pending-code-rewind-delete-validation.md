# Pending code rewind delete (todo 2120) branch validation

Current paths for the relocated files:

- `apps/backend/src/core/build-pipeline/context.ts`
- `apps/backend/src/core/build-pipeline/service-lifecycle.ts`
- `apps/backend/src/core/build-pipeline/service-rewind-follow-ups.test.ts`

- **ID:** 2710
- **Status:** resolved
- **Date observed:** 2026-11-02
- **Scope:** branch `pipeline-code-rewind-dff407190fa7-r1`, which changes only
  `apps/backend/src/core/build-pipeline-context.ts`,
  `apps/backend/src/core/build-pipeline-service-lifecycle.ts`, their rewind
  test and documentation. No desktop, web or root test owner and no terminal
  code changed.
- **Original command:** `mise run test` (default suite, default worker
  counts) at commit `7414ea213`, run by review preparation while about ten
  other builds shared the host. Exit 1 after 1447.9 s; bridges and the codex
  protocol lockfile group passed.
- **Evidence:** `orkestrator-test-run.Ae16GM/` below the host temporary
  directory (`workspace-…log.gz`, `root-and-agent-support-tests.log.gz`).

## Failures that also fail on `main`

Rerun alone on the branch (`0806109c5`) and in a detached checkout of
`origin/main` at `38d55ee14`, both with
`mise run test:logged -- --name … -- sh -c "cd apps/web && bun test ./src/stores/terminalPortalStore.test.ts --parallel=1"`
and
`mise run test:logged -- --name … -- bun test ./tests/unit/components/ClaudeTmuxInteractiveTerminal.test.tsx --parallel=1`.
Both checkouts fail the same tests, so these are deterministic failures on
`main`, not flakes and not caused by this branch:

| Test | Owning file |
| --- | --- |
| `terminal plain URL addon link routing > routes shifted Control-clicks to an internal browser request` | `apps/web/src/stores/terminalPortalStore.test.ts` |
| `terminal plain URL addon link routing > routes shifted Command-clicks to an internal browser request` | `apps/web/src/stores/terminalPortalStore.test.ts` |
| `terminal OSC 8 constructor option link routing > routes shifted Control-clicks to an internal browser request` | `apps/web/src/stores/terminalPortalStore.test.ts` |
| `terminal OSC 8 constructor option link routing > routes shifted Command-clicks to an internal browser request` | `apps/web/src/stores/terminalPortalStore.test.ts` |
| `ClaudeTmuxInteractiveTerminal > registers OSC 8 routing for modifier {"ctrlKey":true} with source identity` | `tests/unit/components/ClaudeTmuxInteractiveTerminal.test.tsx` |
| `ClaudeTmuxInteractiveTerminal > registers OSC 8 routing for modifier {"metaKey":true} with source identity` | `tests/unit/components/ClaudeTmuxInteractiveTerminal.test.tsx` |
| `ClaudeTmuxInteractiveTerminal > reports a missing environment without creating a terminal session` | `tests/unit/components/ClaudeTmuxInteractiveTerminal.test.tsx` |

## Failures that passed when the owning file was rerun alone

| Test | Owning file | Failure | Existing case | Isolated rerun |
| --- | --- | --- | --- | --- |
| `design service startup > removes the recorded profile of a backend that was killed` | `apps/backend/src/core/design/browser-profiles.test.ts` | Ledger entry still present after profile deletion | 1314 | passed on the branch |
| `Codex sub-agent cards through the bridge and backend projection > each child keeps one card, its transcript and status across a fresh backend and a cold restart` | `apps/backend/tests/codex-subagent-cards.test.ts` | Child cards not yet projected | 0310 | passed on the branch |
| `OpenCode agent-tool configuration > reconciles in the background and memoizes a healthy generation` | `apps/backend/src/core/commands-agent-tools.test.ts` | Configuration count 1 after the fixed 150 ms wait | 0280, 0320 | passed on the branch |
| `a stream that stops its keepalives, or an attempt nothing answers, is given up on` | `apps/desktop/tests/backend-event-stream.test.ts` | `ERR_INVALID_STATE: Controller is already closed` at line 196 | 2409, 2411 | failed once alone on the branch, then passed three times; on `main` failed one of three alone runs |

None of these files imports build-pipeline code. The backend reruns used
`mise run test:logged -- --name branch-<file> -- sh -c "cd apps/backend && bun test --preload ../../tests/setup-node.ts ./<file> --parallel=1"`
(exit 0 each).

The keepalive test races a 40 ms silence limit against 20 ms keepalive ticks.
At a host load average near 46, the same unchanged file failed alone on
`main` (`38d55ee14`, run 1 of 3: states were `["open", "closed"]` at line 199,
the same early close seen from the other side) and on the branch (run 1 of 4,
the line 196 enqueue into the closed controller). This reproduces the timing
failure on the target branch; it is not caused by this change.

## Kanban repair validation, 2026-11-02

After `840738528`, reran the preparation's incomplete `mise run test` through
`test:logged` (`pending-rewind-default-rerun`). It acquired the lease after
155.9 s and finished in 323.5 s with exit 1. Bridges and protocol passed;
workspace failed only the four terminalPortalStore tests above, and root
failed only the three ClaudeTmuxInteractiveTerminal tests above (3418 pass,
3 fail). No new timing failure occurred. The original preparation artifacts
were preserved.

Artifacts under the host temporary directory:

- Aggregate: `orkestrator-test-run.ggkPtI/summary.json` and its group `.log.gz`
  files; wrapper: `orkestrator-test-run.QjNF4u/`.
- Branch isolated terminal component: `orkestrator-test-run.sRROYB/`
  (23 pass, 3 fail); terminal portal: `orkestrator-test-run.l2gvpS/`
  (19 pass, 4 fail).
- Fresh detached `origin/main` at `38d55ee146c5bc29bdfb338c4f93f9de5f0cd787`,
  installed with `mise exec -- bun install --frozen-lockfile`, without linked
  dependencies: component `orkestrator-test-run.9XTjSA/` (23 pass, 3 fail),
  portal `orkestrator-test-run.1rKWfw/` (19 pass, 4 fail). Same assertions:
  component sees two invokes instead of one and no fallback browser request;
  portal sees no browser request. Temporary worktree removed after comparison.

Isolated commands (each through `mise run test:logged -- --name <label> --`)
on both checkouts:

- `bun test ./tests/unit/components/ClaudeTmuxInteractiveTerminal.test.tsx --parallel=1 --only-failures`
- `bun test --cwd apps/web ./src/stores/terminalPortalStore.test.ts --parallel=1 --only-failures`

The changed-owner command
`bun test --cwd apps/backend ./src/core/build-pipeline-service-rewind-follow-ups.test.ts --parallel=1 --only-failures`
passed through `test:logged` (`rewind-kanban-fix`). Touched TypeScript files
passed `bun fmt --check` and oxlint. The already-passing preparation typecheck,
lint and format suites were not repeated.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: covered by
owning-group cases.

- **Root cause:** each intermittent failure is a flake already tracked by its
  owning case. The terminal link-routing and `ClaudeTmuxInteractiveTerminal`
  failures were deterministic on `main` (`38d55ee14`) as well, not flakes.
- **Fix:** none in this change.
- **Owning cases:**
  - Four `terminal plain URL addon` / `OSC 8 constructor option link routing`
    tests (`apps/web/src/stores/terminalPortalStore.test.ts`): not a flake
    (deterministic on `main`); tracked in
    [2412](../web-ui/2412-terminal-link-shifted-click-routing.md) (resolved).
  - Three `ClaudeTmuxInteractiveTerminal` tests
    (`tests/unit/components/ClaudeTmuxInteractiveTerminal.test.tsx`): not a
    flake (deterministic on `main`).
  - `design service startup > removes the recorded profile of a backend that
    was killed` (`apps/backend/src/core/design/browser-profiles.test.ts`):
    [1314](../design-canvas-and-artifacts/1314-design-profile-ledger-cleanup-race.md)
    (resolved).
  - `Codex sub-agent cards through the bridge and backend projection > each
    child keeps one card, its transcript and status across a fresh backend and
    a cold restart` (`apps/backend/tests/codex-subagent-cards.test.ts`):
    [0310](../native-agents-and-transcripts/0310-codex-subagent-cards-projection-wait-timeout.md)
    (open).
  - `OpenCode agent-tool configuration > reconciles in the background and
    memoizes a healthy generation` (`apps/backend/src/core/commands-agent-tools.test.ts`):
    [0280](../native-agents-and-transcripts/0280-agent-tools-background-configuration-timing.md),
    [0320](../native-agents-and-transcripts/0320-opencode-agent-tools-background-reconcile.md)
    (resolved).
  - `a stream that stops its keepalives, or an attempt nothing answers, is
    given up on` (`apps/desktop/tests/backend-event-stream.test.ts`):
    [2409](../electron-and-desktop/2409-backend-event-stream-keepalive-clock.md),
    [2411](../electron-and-desktop/2411-backend-stream-keepalive-closed.md)
    (resolved).
- **Reproduced:** no - sweep closure from the recorded evidence.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
