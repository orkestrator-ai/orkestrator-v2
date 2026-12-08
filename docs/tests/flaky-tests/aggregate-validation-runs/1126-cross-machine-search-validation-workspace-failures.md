# Cross-machine search validation: workspace-group backend and desktop failures

- **ID:** 1126
- **Status:** resolved
- **Date observed:** 2026-10-27. The host was a macOS arm64 Mac (Darwin 27)
  with 18 logical cores and Bun 1.4.x, with many other worktrees active.
  `uptime` load averages during the owner reruns were 4 to 52.
- **Branch:** `search-projects-environments-d964ef18680e-r1` (PR #1327). It
  changes web search, the protocol node summaries and the backend read model
  that builds them. It does not change environment move, worktree location,
  worktree snapshots or watchers, the command registry, Docker image
  creation, the container entrypoints or the desktop profile tooling.
- **Target:** `origin/main` at `863b578217fca437c37c53372bec7a4f97719079`,
  checked out as a detached worktree with its own `bun install`.

## Runs

Two `mise run test` verifications of the branch failed in the workspace group.
The first listed 44 workspace failures and the second (at `2df7af3b6`) listed 32.
Every failure was in one of the ten owning files below. None of them is a
search, federation or summary test. Each owner was then rerun alone with
`bun test --preload ../../tests/setup-node.ts <file>`, from `apps/backend`
(`apps/desktop` for profile cleanup), on the branch and on `origin/main`.

| Owner | Branch alone | `origin/main` alone | Known case |
| --- | --- | --- | --- |
| `apps/backend/src/core/environments/move.test.ts` | Run 1: 33 pass, 5 fail. Run 2: 30 pass, 8 fail. The failing set differs between runs, and every failure is a 5 s deadline. The three nested-submodule cases and submodule restart recovery fail in both runs. | 34 pass, 4 fail in both the earlier verification and this rerun: the same nested-submodule and restart re-link timeouts. | [0201](../environments-and-containers/0201-move-submodule-fixture-index-lock.md), [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md), [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md), [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md), [0695](../environments-and-containers/0695-environment-move-no-tmux-timeout.md), [0866](../environments-and-containers/0866-environment-move-interrupted-rename-timeout.md), [0935](../environments-and-containers/0935-environment-move-cursor-read-failure-timeout.md) |
| `apps/backend/src/core/worktrees/snapshots-git.test.ts` | Run 1: 2 pass, 2 fail. Run 2: 3 pass, 1 fail. All are 5 s watcher deadlines. | 3 pass, 1 fail (this rerun); 1 pass, 3 fail (earlier verification). | [0180](../environments-and-containers/0180-worktree-tracked-edit-cache-hit.md), [9892](../environments-and-containers/9892-worktree-git-aggregate-timeouts.md), [0957](../environments-and-containers/0957-worktree-index-and-shared-ref-aggregate-timeouts.md) |
| `apps/backend/src/core/commands/environment-worktree-location.test.ts` | 8 pass, 1 fail: `retargeting an accepted alias …` (5.9 s). | 8 pass, 1 fail: the same case (6.0 s). | none |
| `apps/backend/tests/worktree-watcher.test.ts` | 33 pass, 1 fail: `startWorktreeWatcher > observes a real file write` (2 s). | 33 pass, 1 fail: the same case. | [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md) |
| `apps/backend/tests/commands-integration.test.ts` | 55 pass, 0 fail. | 55 pass, 0 fail (this rerun). In the earlier verification it had 53 pass, 2 fail, with timeouts of 8.5 s and 11.4 s. | [0187](../environments-and-containers/0187-workspace-artifact-git-excludes-timeout.md) recurrence, aggregate only |
| `apps/backend/tests/commands-registry-environments.test.ts` | 68 pass, 0 fail. | 68 pass, 0 fail. | [0188](../environments-and-containers/0188-environment-worktree-aggregate-timeouts.md) recurrence, aggregate only |
| `apps/backend/tests/commands-environment-fork.test.ts` | 24 pass, 0 fail. | 24 pass, 0 fail. | aggregate only |
| `apps/backend/tests/staged-input-relay.test.ts` | 5 pass, 4 fail. | 5 pass, 4 fail, identical assertions. | Host dependence, not a flake: todo 0321, fixed in #1365 (see below) |
| `apps/backend/tests/docker-image.test.ts` | 19 pass, 2 fail (`pinned image identity` `--add-host` cases). | 19 pass, 2 fail, identical assertions. | Host dependence: todo 0321, fixed in #1365 |
| `apps/desktop/scripts/dev/profile-cleanup.test.ts` | 20 pass, 2 fail (an unexpected `keychainWarning`). | 20 pass, 2 fail, identical assertions. This was also recorded in [1013](1013-interactive-command-main-merge-validation.md). | Host dependence: todo 0321, fixed in #1365 |

The non-workspace failures from the same runs are recorded separately. The
migration-copy failures are in todo 0320. The Claude qualification deadlines
are in flake [1125](../agent-bridges/1125-claude-offline-cli-qualification-deadlines.md).
The firewall seed/live/cache timeout recurred as
[0192](../environments-and-containers/0192-firewall-bootstrap-shell-timeout.md).

## Assessment

- Three owners pass alone on both trees: command integration, the
  registry's environment lifecycle and environment fork. Their aggregate
  failures are load-sensitive deadlines, recurrences of the cases listed
  above.
- Four timeout owners also fail alone, on the branch and on `origin/main`
  alike: environment move (submodule cases), worktree snapshots, worktree
  location and the worktree watcher. They need real Git, real file events or
  submodule clones within 2 to 5 s deadlines. They are pre-existing on this host
  and are covered by the open cases above. The branch does not touch them.
- Three owners fail deterministically with identical assertions on both
  trees. Each has a demonstrated macOS cause, set out in todo 0321.

## Host-dependent owners resolved, 2026-10-28

The three host-dependent owners were made host-independent by #1365
(`beb1ec4c8`), and todo 0321 was closed. Now the relay test runs the
entrypoint with Homebrew's GNU tools first on `PATH`
(`tests/unit/gnu-shell-tools.ts`), so it needs the testing guide's macOS
prerequisites. The two `--add-host` cases simulate a Linux host, and the
profile-cleanup cases pass their temporary roots as `keychainRoots`. A re-run
on `main` at `1d1f0a878`, on a macOS arm64 host (Darwin 27) with GNU
coreutils and findutils installed, gave these results.
`staged-input-relay.test.ts` with `docker-image.test.ts` had 30 pass, 0 fail.
`profile-cleanup.test.ts` had 22 pass, 0 fail. The other seven owners in this
case are unchanged by that fix.

No test, deadline or implementation outside the search change was modified.

## Review-fix validation, 2026-10-27

The follow-up changes only search empty-state copy and regression coverage for
actual sidebar reveal wiring and legacy recency. No backend, desktop, migration,
transcript, or close-retention implementation changed.

- `mise run test:logged -- --name search-review-check -- mise run check`
  passed format, lint, and typecheck.
- `mise run test:logged -- --name search-review-focused -- bun test --cwd apps/web ./src/components/sidebar/ProjectSearchBar.test.tsx ./src/components/sidebar/ProjectSearchBar.federation.test.tsx ./src/components/sidebar/HierarchicalSidebar.search.test.tsx --parallel=2 --only-failures`
  passed. An initial invocation omitted `--cwd apps/web` and matched no files;
  the corrected invocation above is the validation evidence.
- `mise run test:logged -- --name search-review-browser -- bunx playwright test --config e2e/playwright.config.ts e2e/ProjectSearchMachines.spec.ts --workers=2`
  passed all 18 desktop/mobile cases.
- `mise run test:logged -- --name search-review-suite -- mise run test`
  failed after 700.6 s. All 9,992 web tests passed (10 skipped); bridges and
  protocol regeneration passed. Backend had 11,484 passed, 106 skipped,
  20 failed; desktop had 1,369 passed, 16 skipped, two failed. Failing owners
  were environment-move, commands-registry-environments, commands-integration,
  worktree-snapshots-git, worktree-watcher, docker-image, staged-input-relay,
  and profile-cleanup: the owners already assessed above. These unchanged
  owners were not rerun again in this follow-up, so current load sensitivity
  is not independently established. Root failures were the two migrate-copy
  extraction-status assertions in todo 0320; a complete isolated owning-file
  rerun (`search-review-copy-owner`, `bun test ./tests/unit/migrate-copy.test.ts
  --parallel=1 --only-failures`) reproduced them: 10 passed, two failed.
- `mise run test:logged -- --name search-review-browser-suite -- mise run test:browser`
  failed after 420.4 s: 790 passed, 103 skipped, five failed. All search cases
  passed. Failures were the native branch suggestion in both viewports
  (expected `release/2.0`, received `rel`), mobile StreamingTranscript find
  convergence ([0767](../native-agents-and-transcripts/0767-streaming-find-convergence-aggregate-timeout.md)),
  mobile ToolGroupFold threshold geometry ([1012](../web-ui/1012-live-tool-fold-threshold-gap.md)),
  and desktop Cursor steering ([0963](../web-ui/0963-close-retention-cursor-cases-under-load.md)).
  Public-site browser tests were short-circuited by the component failure.
- Complete unchanged browser owners were rerun sequentially with
  `mise run test:logged -- --name search-review-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/AgentLaunchDialog.spec.ts e2e/StreamingTranscript.spec.ts e2e/ToolGroupFold.spec.ts e2e/CloseRetention.spec.ts --workers=1`:
  83 passed, 20 skipped, five failed (4.5 minutes). ToolGroupFold passed in
  both viewports, and the original find-convergence case passed. Both native
  branch suggestions and desktop Cursor steering still failed. Two different
  StreamingTranscript reflow cases failed: mobile detached-reader maximum
  anchor error was 91 px (limit 3), and desktop follower bottom distance was
  88 px (limit below 2). These reflow failures remain unclassified; the
  complete StreamingTranscript owner did not pass in this rerun.

Evidence under the host temporary directory: aggregate nested logs in
`orkestrator-test-run.lewQrh/`, outer summary in `orkestrator-test-run.o7E8I9/`,
component browser logs in `orkestrator-test-run.EZd1eB/`, browser-owner logs in
`orkestrator-test-run.IUUO8M/`, and migration-copy rerun in
`orkestrator-test-run.V2BD8C/`. No unrelated assertion, timeout, or skip changed.

### Isolated-stack follow-up

`mise run test:logged -- --name search-review-isolated -- mise run test:agent:browser:isolated`
completed after 538.9 s: 32 passed, 69 skipped, four failed. It ran the same
source content committed as `f3fe04e67` during the run. The failures were:

- `browser-gateway.spec.ts:609`, file rename: the expected existing-destination
  error message was not visible within five seconds.
- `browser-gateway.spec.ts:711`, capped file tree: `fresh.o` was not visible
  within 15 seconds.
- `browser-gateway.spec.ts:2366`, review queueing: status remained `pending`
  instead of `queued` within five seconds.
- `design-canvas.spec.ts:13`, cross-client edits: `Mock up the sidebar` was
  not visible within five seconds.

These unchanged owners were not rerun; the observations remain unclassified
and do not establish a green isolated-stack baseline. Live-provider and Docker
opt-ins remained disabled. The runner stopped and reset its exact profile,
`qa-browser-ad4d17ae-062`, and confirmed disposable profile state was removed.
Artifacts remain under `output/agent-testing/qa-browser-ad4d17ae-062/browser/`;
the bounded log is `orkestrator-test-run.WJGkIS/search-review-isolated.log.gz`
under the host temporary directory.

The updated failure-register indexes passed
`mise run test:logged -- --name search-review-flake-index -- bun test ./tests/unit/flaky-tests-index.test.ts --parallel=1 --only-failures`.
Electron-native, Docker, CLI scenario, preview, and iOS suites were omitted
because the follow-up changes only search copy and renderer regression tests.

## Component browser follow-up (2026-11-18)

Workflow vocabulary review started the component check at `a1289718a` on
base `b2c91abb94de8144c119aeccf4a31cf26b655d3b`. It ran
`mise run test:logged -- --name browser -- mise run test:browser` with five
Chromium workers and no retries. It finished the component suite with 1,773
passed, 155 skipped and four failed in 1,772.8 s. It reproduced the mobile
`a detached reader holds their place through a reflow in either direction`
failure in `e2e/StreamingTranscript.spec.ts:307`. The largest anchor error
at line 346 was 113.75 px, above the 3 px limit.

The same run also failed desktop `scrolling during drag keeps the pointer's
before placement` in `e2e/LinearBoardDrag.spec.ts:6`. The scroll position
reached 174 px against the 200 px threshold at line 22 before the 30 s poll
expired. The two remaining failures were the tool fold threshold in both
viewports ([1012](../web-ui/1012-live-tool-fold-threshold-gap.md)).

The complete owners passed individually with one worker: StreamingTranscript
in 109.3 s (26 cases scheduled) and LinearBoardDrag in 28.4 s. Both used
`mise run test:logged -- --name <name> -- bun scripts/loopback-network.ts
--free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config
e2e/playwright.config.ts <file> --workers=1 --output <directory>`. The
names were `4740-streaming-owner` and `4740-linear-drag-owner`, with the
matching spec paths above and output directories
`output/playwright/workflow-phase-streaming-owner` and
`output/playwright/workflow-phase-linear-drag-owner`. The aggregate log is
`/tmp/orkestrator-test-run.dLX8UW/browser.log.gz`. The source of the
aggregate-only reflow and auto-scroll failures remains undetermined.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** every intermittent failure is a flake already tracked by
  its owning case; the isolated-stack 5 s assertions were Playwright's short
  default observed before 2026-11-16. The staged-input relay, Docker
  `--add-host` and profile-cleanup failures were macOS host dependence, the
  migrate-copy and native branch suggestion failures deterministic; none of
  those is a flake.
- **Fix:** `beb1ec4c8` (#1365) made the three host-dependent owners
  host-independent; `ca85b9ce4` (#1530) fixed the native branch suggestion
  spec; `6302f96c6` (#2306) gave the browser Playwright config a 30 s
  assertion watchdog.
- **Owning cases:**
  - `apps/backend/src/core/environments/move.test.ts` (nested submodules,
    restart re-link and other 5 s deadlines):
    [0201](../environments-and-containers/0201-move-submodule-fixture-index-lock.md),
    [0248](../environments-and-containers/0248-move-restart-recovery-submodule-timeout.md),
    [0291](../environments-and-containers/0291-environment-move-submodule-aggregate-timeout.md),
    [0621](../environments-and-containers/0621-environment-move-nested-submodules-aggregate-timeout.md),
    [0695](../environments-and-containers/0695-environment-move-no-tmux-timeout.md),
    [0866](../environments-and-containers/0866-environment-move-interrupted-rename-timeout.md),
    [0935](../environments-and-containers/0935-environment-move-cursor-read-failure-timeout.md),
    [1106](../environments-and-containers/1106-environment-move-git-fixtures-under-host-load.md)
    (all resolved).
  - `apps/backend/src/core/worktrees/snapshots-git.test.ts` watcher deadlines:
    [0180](../environments-and-containers/0180-worktree-tracked-edit-cache-hit.md)
    (open),
    [9892](../environments-and-containers/9892-worktree-git-aggregate-timeouts.md)
    (resolved),
    [0957](../environments-and-containers/0957-worktree-index-and-shared-ref-aggregate-timeouts.md)
    (resolved).
  - `retargeting an accepted alias keeps creation and cleanup at the original
    physical root` (`apps/backend/src/core/commands/environment-worktree-location.test.ts`):
    [1107](../environments-and-containers/1107-worktree-location-aggregate-timeouts.md)
    (resolved).
  - `startWorktreeWatcher > observes a real file write`
    (`apps/backend/tests/worktree-watcher.test.ts`):
    [0091](../environments-and-containers/0091-startworktreewatcher-observes-a-real-file-write.md)
    (resolved).
  - `apps/backend/tests/commands-integration.test.ts`:
    [0187](../environments-and-containers/0187-workspace-artifact-git-excludes-timeout.md)
    (resolved).
  - `apps/backend/tests/commands-registry-environments.test.ts`:
    [0188](../environments-and-containers/0188-environment-worktree-aggregate-timeouts.md)
    (resolved).
  - `apps/backend/tests/commands-environment-fork.test.ts` (aggregate only):
    [0145](../environments-and-containers/0145-environment-fork-vanished-worktree-fallback.md),
    [1105](../environments-and-containers/1105-environment-fork-source-commit-timeout.md)
    (resolved).
  - `apps/backend/tests/staged-input-relay.test.ts`,
    `apps/backend/tests/docker-image.test.ts` (`--add-host`) and
    `apps/desktop/scripts/dev/profile-cleanup.test.ts`: not a flake (host
    dependence), fixed by `beb1ec4c8`; profile cleanup also
    [1100](../electron-and-desktop/1100-profile-cleanup-macos-keychain-warning.md)
    (resolved).
  - `tests/unit/migrate-copy.test.ts` extraction status: not a flake
    (deterministic on this host, todo 0320).
  - Claude qualification deadlines:
    [1125](../agent-bridges/1125-claude-offline-cli-qualification-deadlines.md)
    (resolved). Firewall seed/live/cache timeout:
    [0192](../environments-and-containers/0192-firewall-bootstrap-shell-timeout.md)
    (resolved).
  - `selects a native branch suggestion with the keyboard and confirms`
    (`e2e/AgentLaunchDialog.spec.ts`): not a flake, fixed by `ca85b9ce4`.
  - `scrollbar departure after find stays put when streaming reapplies
    highlights` (`e2e/StreamingTranscript.spec.ts`):
    [0767](../native-agents-and-transcripts/0767-streaming-find-convergence-aggregate-timeout.md)
    (resolved).
  - `a detached reader holds their place through a reflow in either direction`
    (`e2e/StreamingTranscript.spec.ts:307`, including 2026-11-18):
    [10027](../native-agents-and-transcripts/10027-detached-reader-reflow-anchor-under-load.md)
    (resolved).
  - `a follower stays at the latest row through a reflow` (same file):
    [1601](../native-agents-and-transcripts/1601-streaming-reflow-follow-under-load.md)
    (open).
  - `e2e/ToolGroupFold.spec.ts` fold threshold:
    [1012](../web-ui/1012-live-tool-fold-threshold-gap.md) (resolved).
  - Desktop Cursor steering (`e2e/CloseRetention.spec.ts`):
    [0963](../web-ui/0963-close-retention-cursor-cases-under-load.md)
    (resolved).
  - `scrolling during drag keeps the pointer's before placement`
    (`e2e/LinearBoardDrag.spec.ts`, 2026-11-18):
    [9991](../web-ui/9991-linear-board-drag-edge-scroll.md) (resolved).
  - `e2e/agent-testing/browser-gateway.spec.ts`: capped file tree,
    [2930](../previews-annotations-and-gateway/2930-capped-file-tree-exceeds-test-budget.md)
    (open); file rename (`:609`) and review queueing (`:2366`), 5 s
    assertions: fixed by `6302f96c6`, owning-file case
    [0494](../previews-annotations-and-gateway/0494-gateway-picker-diff-and-fixture-visibility.md)
    (open).
  - Cross-client edits (`e2e/agent-testing/design-canvas.spec.ts:13`, 5 s
    assertion): fixed by `6302f96c6`; also
    [0380](../design-canvas-and-artifacts/0380-design-text-fallback-pane-persistence.md)
    (open).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
