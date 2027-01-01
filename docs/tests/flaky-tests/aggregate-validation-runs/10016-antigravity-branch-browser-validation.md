# Antigravity branch validation: component-browser failures not caused by the branch

- **ID:** 10016
- **Status:** resolved
- **Date observed:** 2026-11-23
- **Branch:** `implement-antigravity-9e7cf43c6d05-r1`, head `ba2775723`
  plus the test fixes committed with this case.
- **Base:** `307d193174299a7464d948bb4c49a8d975fd0f2b` (merge base with
  `origin/main`).
- **Host:** Linux host B, Linux 7.2.15, 16 logical CPUs, Playwright 1.65.0
  Chromium, five workers.

## Original failures

Two `mise run test:browser` runs on the branch each failed cases whose
owning files the branch does not touch and which passed when rerun alone.

- `e2e/NativeChatShellDockNotice.spec.ts:119` "refresh moves between the
  pinned notice and footer as the reader returns to latest" (mobile):
  `session-refresh-shimmer-pinned` was not found for 30 s after the
  upward wheel at line 155. This run was stopped by SIGTERM at test
  699 of 2,174, after three failures.
- `e2e/CompactRepositoryPopover.spec.ts:86` "closing restores focus and
  makes the exiting rows inert" (desktop): `compact-repository-popover` was
  not found for 30 s while waiting for `data-state="closed"` at line 102.
  This run completed: 2,005 passed, 165 skipped, four failed in 26.2 min.

The other failures in those runs had other owners:

- `CoordinatorActivity.spec.ts:360` (bar) and `HoverWashes.spec.ts:71`:
  deterministic failures, also on `origin/main`, fixed in this change.
- `LinearBoardDrag.spec.ts:25`: recorded as a recurrence of
  [9991](../web-ui/9991-linear-board-drag-edge-scroll.md).
- `ToolGroupFold.spec.ts:127`: recorded as a recurrence of
  [1012](../web-ui/1012-live-tool-fold-threshold-gap.md).

## Isolated reruns

```sh
env -u NODE_ENV mise run test:logged -- --name browser-three-specs -- \
  bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- \
  bunx playwright test --config e2e/playwright.config.ts \
  e2e/CoordinatorActivity.spec.ts e2e/LinearBoardDrag.spec.ts \
  e2e/NativeChatShellDockNotice.spec.ts --repeat-each=3
```

Every `NativeChatShellDockNotice` case passed all three repeats on both
projects, and passed twice more in a later two-repeat run.

```sh
env -u NODE_ENV mise run test:logged -- --name browser-four -- \
  bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- \
  bunx playwright test --config e2e/playwright.config.ts \
  e2e/HoverWashes.spec.ts e2e/CompactRepositoryPopover.spec.ts \
  e2e/ToolGroupFold.spec.ts --repeat-each=2
```

Every `CompactRepositoryPopover` case passed both repeats on both projects.

## Hypothesis

Both are waits for an element that never appeared under a five-worker
suite. The cause is unconfirmed. Neither owner nor its fixture is changed
by the branch.

## Recurrences

### 2026-12-06, efficiency 3002 branch

- **Base:** `5124c9a58` (`mise run flaky:recurrence -- 10016 --base 5124c9a58`
  answered "open. Record the failure as a recurrence").
- **Command:** `mise run test:logged -- --name browser-off --show-output --
  mise run
  test:browser` on Linux host A (Linux x64), the suite's default workers, with the branch's default build (byte-identical to `main`'s; the branch adds
  only an opt-in React Compiler experiment that was off for this run).
- **Failure:** `[desktop-chromium] › e2e/CompactRepositoryPopover.spec.ts:86:1 ›
  closing restores focus and makes the exiting rows inert`:
  `getByTestId('compact-repository-popover')` not found for 30 s while
  waiting for `data-state="closed"` at line 102, as in the original run.
- **Suite counts:** 2,051 passed, 1 failed, 166 skipped in 16.5 min; the
  public-site suite did not run because the component suite failed first.
- **Isolated rerun:** `env -u NODE_ENV mise run test:logged -- --name
  popover-alone -- bun scripts/loopback-network.ts --free-port
  ORKESTRATOR_E2E_PORT -- bunx playwright test --config
  e2e/playwright.config.ts e2e/CompactRepositoryPopover.spec.ts
  --repeat-each 3`: 18 passed, 18 skipped, 15.5 s.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `scrolling during drag keeps the pointer's before/after placement`
    (`e2e/LinearBoardDrag.spec.ts`):
    [9991](../web-ui/9991-linear-board-drag-edge-scroll.md) (resolved).
  - `e2e/ToolGroupFold.spec.ts:127`:
    [1012](../web-ui/1012-live-tool-fold-threshold-gap.md) (resolved), as
    recorded above.
  - `e2e/CoordinatorActivity.spec.ts:360` and `e2e/HoverWashes.spec.ts:71`:
    not a flake (deterministic, also on `origin/main`, fixed in the branch).
- **Still uncovered:**
  - `refresh moves between the pinned notice and footer as the reader returns
    to latest` (`e2e/NativeChatShellDockNotice.spec.ts:119`, mobile) - last
    observed 2026-11-23, `session-refresh-shimmer-pinned` not found within
    30 s; no owning case.
  - `closing restores focus and makes the exiting rows inert`
    (`e2e/CompactRepositoryPopover.spec.ts:86`, desktop) - last observed
    2026-12-06, `compact-repository-popover` not found within 30 s while
    waiting for `data-state="closed"`; no owning case.
- **Tried:** searched every group index for both spec names and test names;
  no matching case. No rerun (Playwright specs are outside this sweep's rerun
  scope).
- **Needed:** owning cases in web-ui (or the feature group that owns these
  components) with the isolated reruns recorded above, or fixes for the two
  waits; this case can then close.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. Both notice and popover specs ran in the five-worker
Chromium selection without failure. Need the scroll position and focus target at
the two missed locators to establish whether their waits share a cause. The
17-spec Chromium run used five workers and zero retries (223 passed, 32 skipped,
one failure in 10326).

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `refresh moves between the pinned notice and footer…` | `e2e/NativeChatShellDockNotice.spec.ts` | Passed four repeats per project under load. |
| `closing restores focus and makes the exiting rows inert` | `e2e/CompactRepositoryPopover.spec.ts` | Passed four repeats on desktop under load; the spec runs in no other project. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

Closed: nothing in this file is left without an owner.
