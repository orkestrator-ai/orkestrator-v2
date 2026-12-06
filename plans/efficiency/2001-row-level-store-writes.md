---
id: 2001
title: "Row-level store writes and whole-store reads on a timer"
phase: 2
plan: "S-2, S-3, S-4, S-10, L-4, L-8"
status: done
depends_on: [1001, 1002]
blocked_by: ""
owner: claude-worker
branch: efficiency-2001-store-io-27f2cee37a71-r1
pr: ""
updated: 2026-12-06
---

# 2001 · Row-level store writes and whole-store reads on a timer

- **Report:** [S. Storage, change tracking and git](../../docs/reports/2026-12-05-efficiency.md#s-storage-change-tracking-and-git) (S-2, S-3, S-4, S-10), [L. Background loops](../../docs/reports/2026-12-05-efficiency.md#l-background-loops-and-external-processes) (L-4, L-8)
- **Depends on:** [1001](1001-backend-event-loop-stalls.md) and [1002](1002-backend-process-spawns-and-idle-sweeps.md), for shared files only (`core/index.ts`, `commands/pr-monitor.ts`). The storage work itself does not need them.
- **Blocks:** nothing
- **Parallel with:** 1003, 1004, 1005, 2002–2009
- **Size:** M
- **Area:** backend storage (`apps/backend/src/core/storage`). Read [`docs/architecture/storage.md`](../../docs/architecture/storage.md) first.

## Goal

A Kanban ticket write, a pane-layout write and a PR-monitor check each touch
the rows they need, not every row of the store. Readers that run every 2 s
stop decoding a whole store to learn that nothing changed.

`bun:sqlite` is synchronous, so each whole-store parse, clone and stringify
here holds the backend's event loop. `docs/architecture/storage.md:282-285`
records the Kanban store at 871 rows and 6.5 MB on the maintainer's machine,
where a 5.5 MB select alone held the loop for 250–450 ms.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| S-2 | Every Kanban ticket write parses, clones and re-serialises every project's board. `getKanbanTask` loads everything to find one ticket (about 15 callers). | `apps/backend/src/core/storage/kanban-board.ts:74-76`, `:103-140`; `storage/context.ts:935-938`; `storage/database.ts:702-706`, `:935-949`; `storage/kanban.ts:162-166` (and `:168-172`, which already reads one row) | re-checked | High at the documented size |
| S-3 | Each open-PR check parses the whole project board to find one task; with no match it clones every pipeline of the project. Every 20 s per open-PR environment, 2 min once quiet. | `commands/pr-monitor.ts:57-76`; `git/pr-monitor.ts:1556-1566`, `:1835-1849`; `storage/build-pipelines.ts:540-548`; `packages/protocol/src/pr-monitor.ts:99` | re-checked | Medium–High |
| S-4 | Every pane-layout write, focus changes included, loads and re-serialises every environment's layout. Eleven load-and-save sites. | `storage/sessions.ts:400-428` and the pairs at `:310/347`, `:473/493`, `:525/568`, `:591/676`, `:701/795`, `:814/885`, `:914/989`, `:1015/1130`, `:1146/1177`, `:1249/1434` | re-checked | Medium |
| S-10 | The coordinator store is decoded whole on every read: every 2 s by the activity sweep and twice per mailbox sync. Workflows live in one document. | `storage/coordinators.ts:84-157`, `:420-456`, `:876-880`; `storage/stores.ts:100`; `native-agent/launch-activity-reconciler.ts:724-738`; `storage/agent-mail-directory.ts:396-397` | traced | Low–Medium |
| L-4 | The tmux queue drain decodes the whole prompt-queue store every 2 s with no pending-work gate, though a queue change already wakes it. | `core/index.ts:3067-3075`, `:2268`; `prompt-queue-drainer.ts:100-114`, `:240-259`; `storage/prompt-queue-store.ts:183-199` | traced | Medium–Low |
| L-8 | Mail presence rebuilds full mailbox descriptors (five filter passes and a sort per mailbox) every 2 s. | `agent-mail-service.ts:421-519`; `storage/agent-mail-directory.ts:768-910` | traced | Low–Medium |

The earlier review's ST-10 was recorded as done, but the pane-layout site it
cited is unchanged; S-4 is that residue.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** Add a harness workload (`scripts/efficiency/`) that counts rows parsed and rows serialised for one Kanban ticket write and one pane-layout selection write against a store of the documented size. Record the counters before changing anything. This is the structural part of the item, so the baseline is required.
- [x] **S-2, reads.** Make `getKanbanTask` read one row with `loadStoreRow`, and project-scoped readers use `loadStoreRowsByOwner` where column order matters. Keep the legacy duplicate-id fallback.
- [x] **S-2, writes.** Commit a ticket change in one synchronous transaction: `updateStoreRow` on the ticket plus the `kanban-sync` document write. Convert all eleven writers in `storage/kanban.ts` together.
- [x] **S-3.** Remember the task id per monitor entry together with the Kanban and pipeline store revisions it was read at; re-read with `loadStoreRow` only when a revision or the detection's `(url, state)` moves. Use `listBuildPipelinesForEnvironment` for the fallback.
- [x] **S-4.** One shared helper using `updateStoreRow(paneLayoutsFile, environmentId, …)`, with the revision compare-and-swap, the container-generation guard and `preserveBackendTabMetadata` inside the row's mutate. Convert all eleven sites in one change.
- [x] **S-10.** Serve coordinator readers from a snapshot keyed on the store revision. Making workflows a row collection is a separate, later step; do not start it here.
- [x] **L-4.** Return a long safety interval from the drain job when the last pass found nothing pending, as the `pending-renames` job does (`core/index.ts:3183-3185`). The queue-change wake stays.
- [x] **L-8.** Memoise the mailbox descriptors on the mail store's revision.

## Tests

- [x] The harness counters: one ticket write parses and serialises one row; one pane-layout write touches one row.
- [x] `storage/writer-guards.test.ts` still passes: Kanban and pane layouts each have one kind of writer after the change.
- [x] Two concurrent writers to different tickets both land; a write to a ticket and the sync document commit together or not at all.
- [x] A pane-layout write with a stale revision is refused as before; the container-generation guard still refuses a write from an old generation.
- [x] The PR monitor makes no board read across N checks with unchanged revisions, and re-reads after a ticket move.
- [x] The drain job runs promptly after a queue change that arrives during its long interval.
- [x] Presence returns the same descriptors before and after memoisation on the existing agent-mail tests.

## Invariants to keep

- Never hold a SQLite transaction across an `await`. Use `updateStore`/`updateStoreRow` for a synchronous read-modify-write and `serialize` for one that awaits.
- One kind of writer per store. Converting some pane-layout or Kanban sites and leaving others on `saveJson` breaks `writer-guards.test.ts` and the rule behind it.
- Under a per-key lease, write only that key's row.
- The Kanban board and its sync store commit together.
- Add store code to the owning repository, exposed through its area type; no base class.
- Tests seed stores through `storage/test-support.ts`, never by writing JSON into a data directory.

## Decisions

1. **S-2, read shape for project-scoped callers.**
   - `loadStoreRowsByOwner` for a project, `loadStoreRow` for one ticket (recommended): matches what the earlier fixes did for environments and sessions.
   - A cached whole-store snapshot keyed on revision: fewer call-site changes. Con: the first read after any write still parses everything, and writes are frequent.
2. **S-4, one change or several.**
   - All eleven sites in one change (recommended): the store keeps one kind of writer at every commit.
   - Site by site: smaller reviews. Con: every intermediate commit mixes writer kinds, which the guard test refuses.
3. **S-10, how far to go.**
   - Revision-keyed read snapshot only (recommended): removes the 2 s decode without a storage migration.
   - Workflows as a row collection: also fixes writes. Con: needs a record upgrade (`storage/record-upgrades.ts`) and is a larger review; track it as its own item if the counters justify it.

## Done when

- [x] The harness shows one row parsed and one serialised per ticket write and per pane-layout write.
- [ ] ~~No reader on a 2 s timer decodes a whole store when the store's revision has not moved.~~ Struck 2026-12-06: the coordinator and mailbox readers meet it, but the `tmux-queues` job still runs every 2 s while a tmux queue holds work, and each of those passes decodes the whole prompt-queue store through `listAllPromptQueues` without a revision check. Removing that decode is to-do 6020 task 1, which waits on real store sizes (see Notes, "Struck boxes").

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
storage and Kanban tests through `mise run test:files`. Review preparation
runs `mise run test`. Pane layouts and Kanban are visible in the UI, so follow
the frontend-to-browser cycle on a `dev:test` profile: move a ticket, switch
tabs, reload, and check the inactive-environment path.

## To-dos to update

- [6020](../../docs/todo/cross-cutting/6020-prompt-queue-scans-decode-every-queue.md): the drain cadence part (L-4).
- [6660](../../docs/todo/coordinator-and-multi-review/6660-c3-sweep-and-reads-follow-ups.md) task 1: coordinator reads (S-10).
- [6760](../../docs/todo/cross-cutting/6760-agent-mail-store-split-thresholds.md) task 3: mailbox descriptors (L-8).

## Notes

- **Branch.** The branch carries 2001. The PR title must also carry 2001.
- **Drift (2026-12-06, against `6619f70ab`, the harness commit on `main` at
  `4047c9bea`).** Every cited site was re-opened and every finding held.
  Line numbers matched to within a few lines in `storage/`, `commands/` and
  `git/`; `agent-mail-directory.ts:396-397` is now `:397-398`. `core/index.ts`
  moved after 1001 and 1002 merged: the `tmux-queues` job is at `:3095-3102`
  (cited `:3067-3075`), the prompt-queue wake at `:2279` (cited `:2268`) and the
  `pending-renames` safety return at `:3209-3212` (cited `:3183-3185`).
  `getKanbanTask` had 18 production call sites (the report said about 15); `:168-172`
  (`getKanbanTaskCreatedAt`) already read one row. The eleven pane-layout
  sites in `sessions.ts` were as listed; a twelfth writer of the same store,
  `deletePaneLayout` in `storage/drafts.ts`, was converted with them so the
  store keeps one kind of writer. No finding was wrong or already fixed, so no
  box is struck.
- **Harness (`mise run efficiency:baseline -- --workloads p`, workload
  `p-row-store-writes`).** Counters are ticket or pane-layout rows parsed and
  serialized during one call; base is `6619f70ab` (harness only), head is this
  branch. Times are one host's cold first repetition and warm p50, for
  orientation only.

  | Case | Rows parsed | Rows serialized | Cold ms | Warm p50 ms |
  | --- | --- | --- | --- | --- |
  | kanban-get | 871 → 1 | 0 → 0 | 20.0 → 0.6 | 18.3 → 0.3 |
  | kanban-edit | 872 → 1 | 871 → 1 | 30.2 → 1.7 | 29.1 → 0.9 |
  | kanban-move | 872 → 1 | 871 → 1 | 30.9 → 11.0 | 29.6 → 10.4 |
  | kanban-create | 872 → 0 | 872 → 1 | 30.0 → 10.4 | 29.5 → 10.0 |
  | pane-layout-select | 200 → 1 | 200 → 1 | 2.3 → 1.0 | 1.2 → 0.4 |

  A move or create still costs about 10 ms at this size: the column order is
  decided from the board's `id`, `status`, `order` and `labels`, which SQLite
  extracts from the 761 rows' JSON text (`loadStoreRowFieldsByOwner`, new)
  without any JavaScript parse. That replaced an owner-row read that still
  parsed 761 rows (21 ms). The create parses no ticket row: it reads none.
- **S-2.** All eleven ticket writers read
  its ticket with `loadStoreRow` and commits through `KanbanBoardStore.commit`,
  which writes the changed rows with `updateStoreRows` (now accepting a keyed
  array store) and the `kanban-sync` document with the new synchronous
  `saveJsonNow`, in one `StorageDatabase.transaction`. The box named
  `updateStoreRow`; `updateStoreRows` was used instead because a commit can
  hold several tickets (a merged-PR closure) and because it keeps the store's
  writer kind "whole, under the Kanban lease", the same as
  `kanban-sync-repository.ts`'s writers, so the guard still sees one kind. The
  legacy document board (a repeated id) and an atomic scope fall back to the
  previous whole save of both stores. Column order and label spellings are
  decided from one project's fields. Project removal still saves the whole
  board, and `closeKanbanTasksForMergedPullRequests` without named closures
  still walks every board (it must find the tickets).
- **S-3.** `findKanbanTaskForEnvironment` keeps, per environment, the answer
  and the Kanban and build-pipeline store revisions read before it. Unchanged
  revisions reuse the lookup. When a revision changes, the monitor uses the
  project's link fields to pick the first matching ticket in stored order and
  reads its body with `loadStoreRow` in the same SQLite snapshot. The fallback uses
  `listBuildPipelinesForEnvironment`, sorted by `updatedAt` as
  `listBuildPipelines` was. The box also named the detection's `(url, state)`
  as a re-read trigger; it is not needed, because the lookup's answer depends
  only on stored tickets and pipelines, and every store of a new URL or state
  is a ticket write that moves the Kanban revision. `git/pr-monitor.ts` is
  unchanged.
- **S-4.** `SessionsRepository.updatePaneLayoutRow` wraps `updateStoreRow`
  (`unreadableRow: "replace"`); the revision compare-and-swap, the generation
  guard and `preserveBackendTabMetadata` run inside the mutate. The lease is
  kept (most writers await the environment record first) and the store joined
  `LEASED_ROW_STORES`. Restart-wide terminal ID cleanup commits its row
  writes together and announces them after commit.
- **S-10.** `readCoordinatorSnapshot` (`storage/coordinators.ts`) keeps one
  deeply frozen `{ revision, workspaces, workflows }` per connection and
  committed revision. The activity sweep and the mail directory sync share
  the load when they read the same revision concurrently.
  The coordinator store is an envelope whose workflows live in its document,
  so a changed store is still decoded whole; workflows as a row collection
  were not started, as decided.
- **L-4.** `PromptQueueDrainer.drainAll` resolves to the number of tmux queues
  holding work (a queue in retry backoff counts); the job returns
  `TMUX_QUEUE_SAFETY_MS` (30 s) when it is zero. An idle drain now reads the
  prompt-queue store every 30 s, not every 2 s; a pass while work is pending
  still decodes every queue (to-do 6020).
- **Struck boxes (2026-12-06).** Done-when "No reader on a 2 s timer decodes
  a whole store when the store's revision has not moved" is struck, not
  ticked. The activity sweep (S-10) and mail presence (L-8) now skip the
  whole-store decode on an unchanged revision, and an idle tmux drain reads
  the prompt-queue store every 30 s (L-4). While any tmux queue holds work,
  though, the job still runs every 2 s and `PromptQueueDrainer.runSweep`
  calls `listAllPromptQueues` (`storage/prompts.ts`), which decodes every
  queue whatever the store's revision. A revision-keyed read model for the
  queue scans is the decision recorded in to-do 6020 task 1, which is
  blocked on measuring real store sizes (7568: 5101 task 1); this item's L-4
  scope was the drain cadence only, so the gap is left to 6020 rather than
  closed here.
- **L-8.** Message counts are memoised per frozen mailbox object
  (`WeakMap`), so an unchanged mailbox is counted once across snapshot
  rebuilds, and the whole-directory listing is selected and sorted once per
  frozen snapshot and filter set. Runtime presence is still read every pass.
  The plan's wording was "memoise on the mail store's revision"; the snapshot
  object changes exactly when the revision does, and the per-mailbox memo also
  survives a revision that changed another mailbox.
- **Browser cycle (2026-12-06).** Isolated profile `e2001-rows`
  (`dev:test --fixture --headless --no-agent-credentials --agent-platforms
  claude --no-host-seed`, under `xvfb-run`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`),
  driven with Playwright against its `browserUrl`; three tickets and two local
  environments seeded with the worktree's `orkestrator` CLI. Dragging a ticket
  from Backlog to In progress moved it (CLI: `in-progress`, order 0; the others
  kept orders 0 and 2) and the board showed the same after a reload, at 1440
  and 390 px. In `rows-alpha`, adding a terminal tab and selecting the first
  tab again, then switching to `rows-beta` and adding a tab there, then
  returning to and reloading `rows-alpha`, showed `Terminal 1` still selected
  each time. The profile was stopped and reset afterwards.
- **New tests.** `storage/kanban-row-writes.test.ts`,
  `storage/pane-layout-row-writes.test.ts`,
  `storage/coordinator-read-snapshot.test.ts`,
  `storage/agent-mail-descriptor-memo.test.ts`,
  `commands/pr-monitor-task-lookup.test.ts`, new cases in
  `storage/database-update-rows.test.ts`, `storage/database-owner-reads.test.ts`,
  `prompt-queue-drainer.test.ts` and `index.test.ts`.

## Work log

- 2026-12-06: baseline workload `p` added and recorded first; all six findings
  fixed with their tests (see Notes for each change and the counters).
