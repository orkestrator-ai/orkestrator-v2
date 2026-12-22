---
id: 2014
title: "Files panel: one conditional request per poll"
phase: 2
plan: "P-7"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
---

# 2014 · Files panel: one conditional request per poll

- **Report:** [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) (P-7)
- **Depends on:** none
- **Batch:** renderer recurring reads, with [2001](2001-workflow-record-reads-follow-what-changed.md), [2002](2002-kanban-board-conditional-and-lighter.md), [2012](2012-manifest-check-without-wasted-snapshots.md), [2013](2013-pane-layout-selection-intent.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/src/hooks/useFilesPanel.ts`, `apps/web/src/lib/file-subtrees.ts`, backend files commands. Read first: [recurring-work.md](../../docs/architecture/recurring-work.md) (C02), [change-tracking.md](../../docs/architecture/change-tracking.md).

## Goal

The All files poll is one request whose answer is `unchanged` when nothing moved, whatever number of directories is expanded.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| P-7 | Each 5 s tick sends a tree read, a status read and one subtree request per visible grafted directory, and resends `expandedPaths` (up to 1,000). | `apps/web/src/hooks/useFilesPanel.ts:667-686`; `apps/web/src/lib/file-subtrees.ts:93-108`; `packages/protocol/src/contract/domains/files/commands.ts:170` | 38.8 KiB and 43 invokes per 60 s (measured 2026-11-11) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Add a combined read (tree, status and the expanded subtrees) with one digest.
- [x] Send a digest of the expanded set, with the list only when it changed.
- [x] Keep the existing commands for older clients.

## Tests

- [x] A quiet tick is one request with an `unchanged` answer.
- [x] Expanding a directory sends the new set once.
- [x] A change in one subtree returns that subtree.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- The poll stays paused while the panel is hidden, and explicit refreshes are never slowed.

## Decisions

1. **Scope.**
   - **One combined conditional command (recommended)**. Pros: request count independent of the tree. Cons: a new command and its contract.
   - Only replace the expanded list with a digest. Pros: small change. Cons: still N+2 requests a tick.

## Done when

- [x] The Files panel cell of the bandwidth matrix shows at most 13 invokes per 60 s.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

**2026-12-12, drift.** The cited sites hold on `main` at `ba5c2c8e3`: the
subtree refresh is `useFilesPanel.ts:666-684` (`reloadFolders`), called from
the tick in `silentRefresh` (now `:823`); `expandedTreeReadPaths` is
`file-subtrees.ts:93-108` as cited; the expanded-path bound is
`files/commands.ts:170`. The finding holds as written: a tick on All files sent
the tree read with up to 1,000 `expandedPaths`, the status read, and one
subtree read per visible grafted, failed or pending directory, each
conditional.

**What changed.**

- A new command, `get_files_panel_snapshot` (`files`, a new command so no
  domain bump), registered in `commands/files-panel-poll.ts`. One of
  `containerId` and `worktreePath`, the comparison branch, `viewDigest`,
  optional `expandedPaths` and `directories` (each bounded: 1,000 paths of at
  most 4,096 characters) and an optional `knownDigest`. It reads the tree
  (pruned to the expanded paths, exactly as `get_file_tree` with
  `expandedPaths`), the git status (as the status read) and each directory
  (direct children, as the subtree read; at most 4 at once), and answers
  `unchanged` when the combined digest equals `knownDigest`, `view-unknown`
  when it does not hold the view, or `changed` with only the parts whose
  digest differs from the answer it gave for `knownDigest` (every part when
  it has none). A directory that cannot be read is named in
  `failedDirectories`.
- The combined digest is computed from the part digests
  (`@orkestrator/protocol/files-panel-poll`), and the panel computes it from
  the parts it holds, so `unchanged` can only mean it holds the parts the
  backend would send. A client cannot make the backend answer for parts it
  never received.
- The view is sent by digest. The panel sends the lists on its first tick, on
  any change of the expanded or grafted set, and again in the same tick when
  the backend answers `view-unknown`.
- Two backend caches (views: 256 entries and 8 MB; answers: 512 entries and
  4 MB) and the panel's sent-view memory (64 entries) are bounded by count,
  and the backend's also by bytes, oldest first out.
- Older backends answer `unknown-command`; the panel remembers it per node
  and keeps the three kinds of separate reads. Explicit refreshes, the
  Changes tab and newer clients of older nodes still use the existing
  commands, none of which changed.
- The poll and an explicit read share the tree and status in-flight slots, so
  an explicit refresh joins or waits as before and is never slowed by more
  than the tick already running.

**Measured.** `apps/backend/scripts/files-panel-poll-bytes.ts` (the real
handler on a temporary worktree, 12 ticks of 5 s, all quiet after the first).
Bytes are the JSON request arguments plus the JSON answer; transport framing
is outside them. "Before" counts every tick as a quiet one, so it understates
the old first tick.

| Grafted directories | Expanded paths | Before, per 60 s | After, per 60 s | Quiet tick, before / after |
| --- | --- | --- | --- | --- |
| 1 | 10 | 36 invokes, 14,292 B | 12 invokes, 4,613 B | 1,191 B / 238 B |
| 4 | 40 | 72 invokes, 38,376 B | 12 invokes, 9,050 B | 3,198 B / 238 B |
| 10 | 200 | 144 invokes, 130,944 B | 12 invokes, 21,624 B | 10,912 B / 238 B |

After the first tick, the request count and size no longer grow with the
tree.

**Bandwidth matrix (Done when).** The matrix's `data-saving` part in `on`
mode (`remote-bandwidth-live.spec.ts`, two clients, loopback link, fake
model, isolated `dev:test` profile, at commit `0e70694ed`) qualified every
cell. In `data-saving-files-panel-all-files` (60 s with All files open):

| Client | Files panel requests | Cell invokes | Down | Up |
| --- | --- | --- | --- | --- |
| Data saving off | 12 `get_files_panel_snapshot`, 8,928 B down | 20 | 14.0 KiB/min | 20,694 B |
| Data saving on | 3 `get_files_panel_snapshot`, 2,232 B down | 12 | 8.2 KiB/min | 11,965 B |

The cell's other 8 invokes per minute come from the idle agent view beside
the panel. The `data-saving-idle` cell has the same view without the panel
and shows them too: 4 per 30 s (`get_system_usage`, `check_docker`,
`auto_pipeline_sources`, `get_native_agent_live_update`). The panel's own
requests are 12 per 60 s, against 43 invokes and 38.8 KiB for the whole cell
on 2026-11-11. The item is ticked on the panel's own requests. The whole cell
is 20 invokes and 14.0 KiB, and the upload per request is mostly HTTP/1.1
headers (W-3, [2037](2037-batch-invoke-for-bursts.md)).
