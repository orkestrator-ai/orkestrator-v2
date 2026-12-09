# Efficiency review: implementation plan

This board breaks [`docs/reports/2026-12-05-efficiency.md`](../../docs/reports/2026-12-05-efficiency.md)
into work items. The report holds the analysis, the measurements and the
evidence for each finding. Each file here holds one item: its goal, the
findings it covers, a checklist, tests, the decisions it needs and a record of
the work.

- **Report status:** not started. Written 2026-12-05.
- **Plan verified against:** `main` at `6c04a7431` (release 2.40.0), on
  2026-12-05. Every file and line citation in the report was checked
  mechanically against that commit (the file exists and is at least as long as
  the cited line). The code behind a finding marked *measured* or *re-checked*
  was also opened a second time. Findings marked *traced* were read by one
  reviewer only, so each item's first box is to re-open its sites.
- **Item count:** 21 items in 3 phases. All 107 findings of the report are
  assigned to exactly one item, with three splits. V-1 is split between
  [1005](1005-validation-plan-and-tooling.md) and
  [3004](3004-test-concurrency.md). R-4 is split between
  [2009](2009-multi-machine-relay-and-projections.md) and
  [2010](2010-shell-federation-selectors.md) (added 2026-12-06).
  D-4 is split between [3001](3001-launch-path.md) and
  [3005](3005-window-during-backend-start.md) (added 2026-12-06).
  [2011](2011-efficiency-follow-ups.md) (added 2026-12-06) takes what 2003,
  2005 and 2008 recorded as left of U-2, L-1 and G-2.

## How to use this board

- **IDs.** Each item has a four-digit ID whose first digit is its phase. File
  names are `NNNN-kebab-case.md`. Finding IDs (`S-1`, `T-1`, …) are the
  report's.
- **Status.** An item's status lives in its front matter, and this index
  mirrors it, as in `plans/unified/`:
  - `not-started`;
  - `in-progress` (set `owner` and `branch`);
  - `blocked` (set `blocked_by`);
  - `done` (set `pr`, and no open boxes remain);
  - `dropped` (a dated reason in Notes).
- **One item, one pipeline, one pull request.** The items are grouped so that
  related fixes share one validation run. Do not split an item into several
  pull requests unless a box turns out to need its own review; if it does,
  give it a new ID in the same phase.
- **Ready.** An item is ready when every item in its *Depends on* column is
  `done` on `main`, and nothing in [Do not run these in parallel](#do-not-run-these-in-parallel)
  is in progress.
- **Branches and PRs.** Put the ID in the branch name and the PR title, for
  example branch `efficiency-1001-backend-event-loop-stalls` and title
  `perf(backend): 1001 event-loop stalls`.
- **Updating status.** A status change reaches `main` with the PR that does
  the work. The PR that finishes an item sets `status: done`, its row here,
  and the status of any to-do the item names under *To-dos to update*.
- **Dropping a finding.** If a re-check shows a finding is wrong or already
  fixed, strike its box with a dated reason in the item's Notes. Do not
  delete the box.
- **Never tick partial work.** Work outside an item's scope gets a new item,
  numbered with the next free ID in its phase.
- **Measure where the item says so.** The rule is the maintainer's, from
  [efficiency-harness.md](../../docs/development/efficiency-harness.md#rules-for-efficiency-changes):
  a small fix whose mechanism is plain ships without a measurement; a
  structural change gets a baseline first. Each item says which of its boxes
  need one.
- **Validation.** Follow `AGENTS.md` ("Choosing validation for a change").
  Each item lists the scenario suites its area adds.

## Phases

| Phase | What it holds | Items |
| --- | --- | --- |
| 1, small and local | Fixes whose mechanism is plain and whose change is confined to a few files each. No baseline needed. | 1001–1005 |
| 2, medium projects | Changes across several files or with a new small mechanism. Most need a counter or a test seam first. | 2001–2011 |
| 3, structural | Changes to ordering, cadence or build shape. Measure before changing. | 3001–3005 |

## What can run in parallel

### Start immediately

All five Phase 1 items share no files and can start today, together:
[1001](1001-backend-event-loop-stalls.md),
[1002](1002-backend-process-spawns-and-idle-sweeps.md),
[1003](1003-bridges-small-fixes.md),
[1004](1004-shell-rerenders-and-polls.md),
[1005](1005-validation-plan-and-tooling.md).

These Phase 2 and 3 items depend on nothing in Phase 1 and can also start
today: [2002](2002-container-read-and-start-path.md),
[2006](2006-bridge-write-paths.md),
[2009](2009-multi-machine-relay-and-projections.md),
[3001](3001-launch-path.md).

Each pipeline runs the full validation and only one complete test run holds a
host at a time, so starting more than three or four items on one host mostly
queues them.

### Suggested order by payoff

1. [1001](1001-backend-event-loop-stalls.md): the measured 0.9–1.0 s freeze.
2. [2002](2002-container-read-and-start-path.md): Docker spawns on every
   container read.
3. [1004](1004-shell-rerenders-and-polls.md): the shell re-rendering on every
   environment change.
4. [2001](2001-row-level-store-writes.md): whole-board Kanban writes.
5. [1005](1005-validation-plan-and-tooling.md): it shortens every later
   validation run.
6. [2003](2003-startup-bundle-and-cli-load.md): the startup closure.

### Do not run these in parallel

Pairs that edit the same files. Run the first to `main` before starting the
second.

| First | Then | Shared files |
| --- | --- | --- |
| [1001](1001-backend-event-loop-stalls.md) | [2001](2001-row-level-store-writes.md) | `apps/backend/src/core/index.ts` (startup and job registration), `storage/database.ts` |
| [1001](1001-backend-event-loop-stalls.md) | [2008](2008-gateway-and-terminal-per-frame-work.md) | `apps/backend/src/core/terminals/history.ts` |
| [1001](1001-backend-event-loop-stalls.md) | [3003](3003-idle-tabs-container-prs-and-scope-scans.md) | `change-tracking/capture.ts`, `change-tracking/service.ts` |
| [1002](1002-backend-process-spawns-and-idle-sweeps.md) | [2001](2001-row-level-store-writes.md) | `apps/backend/src/core/commands/pr-monitor.ts` |
| [1004](1004-shell-rerenders-and-polls.md) | [2003](2003-startup-bundle-and-cli-load.md) | `AppDialogHost.tsx`, `AgentInfoButton.tsx`, the action bar |
| [1004](1004-shell-rerenders-and-polls.md) | [2004](2004-transcript-row-identity.md) | `VirtualizedMessageList.tsx`, `NativeMessage.*` |
| [1004](1004-shell-rerenders-and-polls.md) | [2010](2010-shell-federation-selectors.md) | `HierarchicalSidebar.tsx`, `AgentInfoButton.tsx`, `AppDialogHost.tsx` |
| [2010](2010-shell-federation-selectors.md) | [2003](2003-startup-bundle-and-cli-load.md) | `AppDialogHost.tsx`, `AgentInfoButton.tsx` |
| [2011](2011-efficiency-follow-ups.md) | [2010](2010-shell-federation-selectors.md) | `AgentInfoButton.tsx` (split into `AgentInfoPopover.tsx` by 2011), `tests/source-guards/baseline.json` |
| [2002](2002-container-read-and-start-path.md) | [2005](2005-pipeline-and-observer-reads.md) | `push/native-session-push-topic.ts`, `native-agent/session-operations.ts` |
| [1005](1005-validation-plan-and-tooling.md) | [2007](2007-ci-caches-and-job-gating.md), [3004](3004-test-concurrency.md) | `scripts/test-all.ts`, `turbo.json`, `mise.toml` |

## Phase 1: small and local

| ID | File | Status | Depends on | Findings | Summary |
| --- | --- | --- | --- | --- | --- |
| 1001 | [1001-backend-event-loop-stalls.md](1001-backend-event-loop-stalls.md) | done (S-11 approved by the maintainer, 2026-12-06) | — | S-1, S-11, S-12, S-13, L-3, L-10, D-5 | Yield during a warm host capture; take the tmux sweep and terminal-history prune off the awaited start path; use indexed overlap seeks, retain row caches and avoid full idle sweeps. |
| 1002 | [1002-backend-process-spawns-and-idle-sweeps.md](1002-backend-process-spawns-and-idle-sweeps.md) | done | — | S-6, S-9, S-14, S-15, L-6, L-9, G-5 | Memoise the diff baseline check, stop content edits re-walking the tree, bound PR-monitor git spawns, remember a missing `lsof`, back off two idle loops. |
| 1003 | [1003-bridges-small-fixes.md](1003-bridges-small-fixes.md) | done (B-12 approved by the maintainer, 2026-12-06) | — | B-3, B-4, B-5, B-8, B-9, B-10, B-12, B-13, B-14 | Codex sub-agent cards, unused resume history and token-first routes; ACP usage updates and chunk appends; Cursor list and persist; Pi tool card. |
| 1004 | [1004-shell-rerenders-and-polls.md](1004-shell-rerenders-and-polls.md) | done | — | R-1, R-2, R-5, R-6, R-8, R-9, R-10, R-11, R-12, U-4, U-6, U-9, U-10 | Stop the root and sidebar re-rendering on every environment change; narrow broad subscriptions; gate three ungated polls; memoise message parts, file tree nodes and diff lines. |
| 1005 | [1005-validation-plan-and-tooling.md](1005-validation-plan-and-tooling.md) | done | — | V-1 (root allowance), V-2, V-8, V-9, V-10, V-11, M-1 | Measure a larger root test group allowance (it slowed the run, so root keeps one worker), size the CI workspace shard for its runner, remove duplicate builds and typechecks, make the efficiency harness exit 0. |

## Phase 2: medium projects

| ID | File | Status | Depends on | Findings | Summary |
| --- | --- | --- | --- | --- | --- |
| 2001 | [2001-row-level-store-writes.md](2001-row-level-store-writes.md) | done | 1001, 1002 | S-2, S-3, S-4, S-10, L-4, L-8 | Kanban and pane-layout writes touch one row; the PR monitor stops parsing the board; coordinator and mailbox reads stop decoding whole stores on a 2 s timer; an idle prompt-queue drain scans every 30 s (a pass while work is pending still decodes every queue, to-do 6020). |
| 2002 | [2002-container-read-and-start-path.md](2002-container-read-and-start-path.md) | done (D-7 approved by the maintainer, 2026-12-06) | — | T-1, T-3, T-4, D-1, D-6, D-7, D-8, D-11 | Reuse the checked bridge connection for container reads; shorten container start and the egress gateway boot; ship only `dist` in the bridge layers. |
| 2003 | [2003-startup-bundle-and-cli-load.md](2003-startup-bundle-and-cli-load.md) | done | 1004 | U-2, D-12, D-13 | Bring the renderer startup closure back down, give its guard a size budget, keep Effect Schema out of the CLI's start. |
| 2004 | [2004-transcript-row-identity.md](2004-transcript-row-identity.md) | done | 1004 | U-1, U-5, U-7, U-8, R-3 | Keep derived transcript row identity, stop re-measuring every coordinator row, reconcile only the tool rows a change event names. |
| 2005 | [2005-pipeline-and-observer-reads.md](2005-pipeline-and-observer-reads.md) | done (T-9 sealing inside a turn kept as is by the maintainer, 2026-12-06) | 2002 | L-1, T-2, T-5, T-6, T-7, T-8, T-9 | Let pipeline passes use the state revision gate; cut OpenCode's requests per round; remove repeated hashing, sizing and ledger reads from each transcript read. |
| 2006 | [2006-bridge-write-paths.md](2006-bridge-write-paths.md) | done (B-2 option A approved by the maintainer, 2026-12-06) | — | B-1, B-2, B-6, B-7, B-11 | Append-only run events for Cursor, no per-Bash-call preference rewrites for Claude, cached rollout metadata and environment reads for Codex. |
| 2007 | [2007-ci-caches-and-job-gating.md](2007-ci-caches-and-job-gating.md) | done: hosted CI evidence and full replay with a fresh cache remain open | 1005 | V-3, V-4, V-5, V-6 | Restore Turbo and install caches in CI, path-gate the narrow jobs, make bridge vendoring its own cached task, narrow build cache keys. |
| 2008 | [2008-gateway-and-terminal-per-frame-work.md](2008-gateway-and-terminal-per-frame-work.md) | done | 1001 | G-2, G-4, G-7, G-8, G-9, G-10, U-11 | Update the terminal stream filter in place; serialise a terminal checkpoint once; remove repeated serialising and measuring per frame and per PTY chunk. |
| 2009 | [2009-multi-machine-relay-and-projections.md](2009-multi-machine-relay-and-projections.md) | done | — | G-1, G-3, G-6, G-11, R-4 (except 2010's part), R-7 | Compress relayed responses, stop whole-node re-reads on one mail change, read only the node an event names, compute machine views once. |
| 2010 | [2010-shell-federation-selectors.md](2010-shell-federation-selectors.md) | not-started | 2009 | R-4 (remainder) | Move the sidebar, agent info button and dialog host off the whole-state `useFederation()` onto selector hooks; empty the guard's baseline. Run after 1004. |
| 2011 | [2011-efficiency-follow-ups.md](2011-efficiency-follow-ups.md) | done | 2003, 2005, 2008 | U-2 (remainder), L-1 (remainder), G-2 (remainder) | Keep the log vocabulary and the Agent Info popover out of first paint and lower the closure budget; read reviewer polls through the conditional state read; change the desktop's leaf terminal stream filter in place; fix flaky case 10122. |

## Phase 3: structural, measure first

| ID | File | Status | Depends on | Findings | Summary |
| --- | --- | --- | --- | --- | --- |
| 3001 | [3001-launch-path.md](3001-launch-path.md) | done | — | D-2, D-3, D-4, D-9, D-10 | Measure desktop launch end to end, then take the login shell, permission splash, double toolchain pass and double remote dial off the path to the first window. |
| 3002 | [3002-react-compiler-decision.md](3002-react-compiler-decision.md) | done (Decision 1 by the maintainer, 2026-12-07: keep the rules lint-only, revisit after the native agent controller is split) | 2004 | U-3 | Decide whether the React Compiler is applied in the build or its rules stay lint-only, with a measurement. |
| 3003 | [3003-idle-tabs-container-prs-and-scope-scans.md](3003-idle-tabs-container-prs-and-scope-scans.md) | done | 1001 | L-2, L-5, L-7, S-5, S-7, S-8 | Relax the idle tmux tab poll, batch container PR reads, memoise operation volume, share Git scope reads, stamp-skip container captures. |
| 3004 | [3004-test-concurrency.md](3004-test-concurrency.md) | done (Decision 1 by the user, 2026-12-09: a second complete run may overlap under the opt-in pressure gate on hosts of 16 or more cores) | 1005 | V-1 (pressure gate), V-7 | Run the two-concurrent-runs experiment the pressure gate waits on, and split the root test group into DOM and node invocations. |
| 3005 | [3005-window-during-backend-start.md](3005-window-during-backend-start.md) | in-progress | 3001 | D-4 (large part) | Create the first window while the Local backend starts and show its connecting state, split from 3001 after its measurement. |

## Finding to item

| Area | Findings | Items |
| --- | --- | --- |
| S, storage, change tracking, git | S-1, S-11, S-12, S-13 | 1001 |
| | S-6, S-9, S-14, S-15 | 1002 |
| | S-2, S-3, S-4, S-10 | 2001 |
| | S-5, S-7, S-8 | 3003 |
| T, transcript pipeline | T-1, T-3, T-4 | 2002 |
| | T-2, T-5, T-6, T-7, T-8, T-9 | 2005 |
| B, bridges | B-3, B-4, B-5, B-8, B-9, B-10, B-12, B-13, B-14 | 1003 |
| | B-1, B-2, B-6, B-7, B-11 | 2006 |
| L, background loops | L-3, L-10 | 1001 |
| | L-6, L-9 | 1002 |
| | L-4, L-8 | 2001 |
| | L-1 | 2005 |
| | L-1 (remainder: reviewer polls) | 2011 |
| | L-2, L-5, L-7 | 3003 |
| R, renderer state | R-1, R-2, R-5, R-6, R-8, R-9, R-10, R-11, R-12 | 1004 |
| | R-3 | 2004 |
| | R-4 (except the three shell consumers), R-7 | 2009 |
| | R-4 (the three shell consumers in 1004's files) | 2010 |
| U, rendering and bundle | U-4, U-6, U-9, U-10 | 1004 |
| | U-2 | 2003 |
| | U-2 (remainder: log vocabulary, Agent Info popover) | 2011 |
| | U-1, U-5, U-7, U-8 | 2004 |
| | U-11 | 2008 |
| | U-3 | 3002 |
| G, gateway and transport | G-5 | 1002 |
| | G-2, G-4, G-7, G-8, G-9, G-10 | 2008 |
| | G-2 (remainder: Electron main's leaf terminal router) | 2011 |
| | G-1, G-3, G-6, G-11 | 2009 |
| D, desktop, containers, CLI | D-5 | 1001 |
| | D-1, D-6, D-7, D-8, D-11 | 2002 |
| | D-12, D-13 | 2003 |
| | D-2, D-3, D-4, D-9, D-10 | 3001 |
| | D-4 (large part) | 3005 |
| V, validation | V-1 (root allowance), V-2, V-8, V-9, V-10, V-11 | 1005 |
| | V-3, V-4, V-5, V-6 | 2007 |
| | V-1 (pressure gate), V-7 | 3004 |
| M, measurement tooling | M-1 | 1005 |

## Not ticketed

- **Unverified leads.** The report's
  [Unverified leads](../../docs/reports/2026-12-05-efficiency.md#unverified-leads)
  are suspicions, not findings. None has an item. A worker who traces one
  while in the same files adds a box to its item, or a new item, with the
  evidence.
- **Parts no reviewer reached.** Listed in the report under
  [Not covered](../../docs/reports/2026-12-05-efficiency.md#not-covered).
- **Large files.** The report notes about 40 source files at or above the
  2,000-line guideline. Splitting them is not an efficiency item and has none
  here.

## Decisions this plan follows

- **Grouping.** Related fixes share one item because every pipeline pays the
  full validation (`AGENTS.md`, "Orkestrator"). The alternative, one item per
  finding, would mean 107 validation runs.
- **Phase by size, order by payoff.** Phases group items by how much change
  and measurement they need; the suggested order above ranks them by expected
  payoff. A Phase 2 item with no dependency may start before Phase 1 is done.
- **Evidence level is stated per finding.** An item never presents a
  reviewer-traced finding as verified.
- **Durability stays the maintainer's call.** Where a fix would weaken a
  durable write (an fsync, an awaited journal write, a ledger row), the item
  lists it under Decisions as needing sign-off and does not make the change by
  default.

## Needs live evidence or user approval

These parts of the items cannot be finished by an agent alone on one headless
node. Each item repeats its own.

| Item | What | Why it is not agent work |
| --- | --- | --- |
| [2002](2002-container-read-and-start-path.md) | The "Container live qualification" workflow result for the Docker changes | Runs in CI on the pull request; a red run needs a green rerun or a recorded reason. |
| [2006](2006-bridge-write-paths.md) | An upstream report to Cursor about the SDK's run-event store | Only the user files upstream reports; the item drafts it under `docs/upstream-issues/`. |
| [2006](2006-bridge-write-paths.md), [1003](1003-bridges-small-fixes.md) | Real-provider confirmation of bridge behaviour (Cursor run recovery, Codex `excludeTurns`) | Paid provider turns need the user's approval each time; the items use fake or loopback models. |
| [2009](2009-multi-machine-relay-and-projections.md) | Relay compression observed between two real machines | Needs two machines; two `dev:test` profiles on one host are the agent-side proof. |
| [2007](2007-ci-caches-and-job-gating.md) | Per-job CI durations after the change, and a documentation-only pull request skipping the six narrow jobs | Observable only on CI runs after the pull request merges; the item adds no throwaway pull request. |
| [3001](3001-launch-path.md) | Launch timings on the user's real install, and the macOS permission prompt path | The production install and macOS privacy prompts are the user's. |
| [3003](3003-idle-tabs-container-prs-and-scope-scans.md) | Container PR batch reads with a host token entitled to the repository | Uses the user's GitHub account. |
| [3004](3004-test-concurrency.md) | Raising or keeping the 8-worker ceiling | To-do 0030 records "keep the 8-worker aggregate ceiling" as a constraint; changing it is the maintainer's decision. |
| [3005](3005-window-during-backend-start.md) | Launch timings on the user's real install | The production install is the user's. |
