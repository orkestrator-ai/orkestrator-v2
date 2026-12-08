# Federation remote project and folder tests fail together in one aggregate

- **ID:** 2395
- **Status:** resolved
- **Date observed:** 2026-11-01
- **Tests:**
  - `apps/web/src/components/federation/WorkspaceRealmHost.test.tsx`: `grouped by repository, remote project name opens Home in a leaf realm`; `grouped by repository, remote project Open Board opens Coordinator in a leaf realm`; `grouped by machine, remote project name opens Coordinator in a leaf realm`; `grouped by machine, remote project Open Board opens Coordinator in a leaf realm`; `grouped by project, remote project name opens Coordinator in a leaf realm`.
  - `apps/web/src/components/federation/federation-ui.test.tsx`: `CL-05: machine identity visual rules > CL-05: an environment row is named by environment, machine and activity`; `CL-05: machine identity visual rules > another machine's clean PR stays plain without leaf monitor health`; `remote folder actions submit owner-specific changes and expand the destination`; `remote folder actions roll back failed writes`.
- **Original command:** `mise run test` on branch `shared-logger-foundation-and-electron-r1-slice-1-2a438948d729` based on `2d183a53c`. Web: 9 failed.
- **Failures:** elements not found in the realm host tests, `expect(describedBy).toBeNull()` receiving `_r_5t_` at `federation-ui.test.tsx:756`, and `waitFor` timeouts of about 1,000 ms in the folder actions.
- **Isolated rerun:** `mise run test:logged -- --name federation-web -- bun --cwd=apps/web test src/components/federation/WorkspaceRealmHost.test.tsx src/components/federation/federation-ui.test.tsx --parallel=2 --only-failures` passed (2.2 s), after rebasing onto `066fcb497`.
- **Later aggregate:** `mise run test` on the rebased branch: web 11,124 passed, 0 failed.
- **Hypothesis:** not established. The isolated rerun and the later aggregate are on the newer base, so a fix in `406f5074b` or `066fcb497` is not ruled out; the owners were not rerun alone on `2d183a53c`. The branch changes nothing under `apps/web`.

## Investigation — 2026-11-06

Still open, no new evidence. On this branch (base c1724ab74),
`mise run test:logged -- --name web-2395-owners -- bun --cwd=apps/web test src/components/federation/WorkspaceRealmHost.test.tsx src/components/federation/federation-ui.test.tsx --parallel=2 --rerun-each=5`
passed (exit 0, 13.1 s). There is still only the single 2026-11-01 observation
on base 2d183a53c, and no cause is established.

## Triage note (2026-11-15)

Partly closed; stays `open`. `WorkspaceRealmHost.test.tsx` no longer exists: `ad283290e` (#1983) deleted it with `WorkspaceRealmHost` (replaced by `NodeWorkspaceHost`), so its five recorded tests are gone. In `federation-ui.test.tsx` the folder-action `waitFor` timeouts (about 1 s) are now covered by `useAsyncUtilHangWatchdog()` (30 s), and an explicit 2 s `findByTestId` timeout is removed in its favour. The recorded `expect(describedBy).toBeNull()` mismatch at the then line 756 is a value assertion that a longer wait does not address, and its cause is not established.

## Resolution (2026-12-08)

- **Root cause:** not a flake. On the observation base `2d183a53c` all nine
  recorded failures were deterministic: `980719e6c` (#1553, 18:09 on
  2026-11-01, an ancestor of `2d183a53c`) changed the environment and project
  rows without updating these tests. Rows gained a state description
  (`Pull request ${prState}`, referenced from the row's `aria-describedby`, so
  the "clean PR" row always carried `_r_5t_`), remote project buttons were
  renamed `Open <project> on <machine>`, and folder moves became
  `arrange_projects_by_intent`. The realm host tests could not find the old
  names, `expect(describedBy).toBeNull()` received the description id, and the
  folder-action `waitFor`s waited for an `arrange_projects` call that never
  came.
- **Fix:** `066fcb497` (#1549, 2026-11-01 19:22, the base the isolated rerun
  used) updated the tests to match: it scopes the CL-05 subtitle lookup to the
  row, replaces the `describedBy` null check with "the row's description does
  not say ready to merge", and switches the realm host and folder-action tests
  to the new names and to `arrange_projects_by_intent`. `ad283290e` later
  deleted `WorkspaceRealmHost.test.tsx`. Nothing in the current file races: the
  assertion that replaced the recorded one reads the row's own description
  elements synchronously after render.
- **Reproduced:** yes, alone and without load. `git archive 2d183a53c` into a
  throwaway directory, `bun install --frozen-lockfile --ignore-scripts`, then
  `NODE_ENV=test bun --cwd=apps/web test src/components/federation/WorkspaceRealmHost.test.tsx src/components/federation/federation-ui.test.tsx --parallel=2`
  (Bun 1.4.4) failed the same nine tests three times out of three
  (104 pass, 9 fail), with `Received: "_r_5t_"` at
  `federation-ui.test.tsx:756` and the folder actions failing after 1,003 ms.
  The directory was deleted afterwards.
- **Stress:** on this branch (base `922113751`),
  `mise run test:logged -- --name flaky-2395-rerun20 -- bun test --cwd apps/web src/components/federation/federation-ui.test.tsx --rerun-each=20 --isolate`
  passed (52.0 s), and
  `mise run test:logged -- --name flaky-2395-contention-3 -- bun scripts/test-under-contention.ts -- bun test --cwd apps/web src/components/federation/federation-ui.test.tsx --rerun-each=3 --isolate`
  passed (171.1 s). A `--rerun-each=20` and a `--rerun-each=5` run under
  contention were stopped by the logged runner's 300 s no-output watchdog
  (one pass of the file takes about 74 s at one seventh of a core on this
  host), not by a test failure.
