---
id: 2005
title: "Lighter lists and polls"
phase: 2
plan: "PL-1, PL-2, PL-3, PL-6a, PL-6b, PL-6c, PL-6d, PL-6e, PL-6g"
status: in-progress
depends_on: [1005, 2003]
blocked_by: ""
owner: "build pipeline"
branch: "ui-performance-lighter-3a974bfd3f0d-r1"
pr: ""
updated: 2026-12-08
---

# 2005 · Lighter lists and polls

- **Report:** [PL. Data sent from the backend](../../docs/reports/2026-12-07-ui-responsiveness.md#pl-data-sent-from-the-backend)
- **Depends on:** [1005](1005-loading-primitives-and-empty-states.md), [2003](2003-remembered-views.md) (shared files)
- **Blocks:** [2006](2006-other-action-feedback.md)
- **Parallel with:** 2001, 2002, 2004, 2007
- **Size:** M–L (nine changes, most of them additive contract arguments)
- **Area:** `packages/protocol/src/contract/**`, `apps/backend/src/core/commands`, `apps/web/src/lib/backend`, the stores that read these lists. Read [`docs/architecture/version-compatibility.md`](../../docs/architecture/version-compatibility.md#domain-contracts) before changing a command.

## Goal

A reload confirms what the snapshot holds and downloads only what changed, and
list reads carry what a list shows. Felt most by a browser client on a remote
machine, where every request and every kilobyte is a visible wait.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| PL-1 | List commands given `knownManifestGeneration` and `knownResourceRevision` can answer without the body, but nothing in `apps/web/src` sends them, and the snapshot stores no revisions. Boot reads projects, each project's environments and each project's pipelines in full. | `apps/backend/src/core/commands/registry.ts:174-198`; `registry-projects.ts:352-479`, `:488`, `:590`; `registry-environments.ts:227`; `apps/web/src/lib/hydration-request-limiter.ts:12`; `apps/web/src/lib/node-snapshots.ts:333-372` | re-checked (backend support, no sender); traced (boot reads) | Medium–High for reloads and remote clients |
| PL-2 | The build-pipeline list is read for every project at mount and strips only transcript bodies. The protocol's own comment records 122–212 KB records, 75–85% of each being detail, with lists "receiving the full record". The handler does honour `knownRevisions`. | `apps/web/src/components/layout/WorkspaceContent.tsx:139-146`; `apps/backend/src/core/commands/registry-build.ts:406-423`; `packages/protocol/src/build-pipeline-detail.ts:6-18`; `apps/web/src/lib/backend/build-pipelines.ts:386` | re-checked | Medium |
| PL-3 | A Kanban change event carries the project id and triggers `loadTasks`, which re-reads every task with its sections, both text forms and every comment. There is no per-ticket read. Feature plans follow the same pattern. | `apps/web/src/lib/workflow-resource-handlers.ts:227-232`, `:248-251`; `packages/protocol/src/contract/domains/kanban/schemas.ts:74-91`, `:167`, `:198`; `packages/protocol/src/contract/domains/kanban/commands.ts:63-285` | re-checked (handler, no per-ticket command); traced (schema) | Medium |
| PL-6a | The pull-request list (every 120 s) and detail (every 60 s) polls return full bodies; there is no push topic for pull requests. | `apps/web/src/stores/pullRequestsStore.ts:44-45`, `:706`, `:719`; `packages/protocol/src/push-events.ts:58-605` | traced | Low–Medium |
| PL-6b | The title bar reads `get_system_usage` every 5 s; `remote-bandwidth.md` puts it at most of the roughly 17 KiB a minute idle cost. | `apps/web/src/components/layout/SystemUsageIndicator.tsx:28`; `docs/development/remote-bandwidth.md:91-95` | re-checked (the interval) | Low |
| PL-6c | The files tree is sent whole (up to 5,000 nodes) and re-sent in full when any file is added or removed. `get_file_subtree` is used only for truncated directories. | `apps/backend/src/core/commands/files.ts:101`; `apps/web/src/hooks/useFilesPanel.ts:589-604`, `:649-664` | traced | Low–Medium |
| PL-6d | The Changes tab re-reads its first page (up to 200 rows) on each change event. | `apps/web/src/components/files-panel/useEnvironmentChangeRows.ts:41-55`, `:91-98` | traced | Low |
| PL-6e | Environment list rows carry `initialPrompt` for the life of the environment; the list needs it only for "copy initial prompt" and a pending launch. | `packages/protocol/src/contract/domains/environments/models.ts:532`; `apps/backend/src/core/commands/terminal.ts:28-77`; `apps/web/src/components/environments/EnvironmentItem.tsx:131`, `:191-198` | traced | Low |
| PL-6g | Multi Review lists return whole records for every environment at boot. | `apps/backend/src/core/commands/registry-reviews.ts:138-144`; `apps/web/src/lib/boot-hydration.ts:19-34` | traced | Low–Medium |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** With `mise run efficiency:baseline` and the method in [`remote-bandwidth.md`](../../docs/development/remote-bandwidth.md), record request count and bytes for: a reload of a profile with several projects and pipelines; one Kanban ticket edit; five idle minutes. Taken as a modelled measurement (`apps/backend/scripts/lighter-lists-bytes.ts`), not a live browser run; see Notes.
- [ ] **PL-1.** Store each boot list's generation and revision in the node snapshot beside the data, and send them on the boot reads so an unchanged list answers without a body. Handle the `unchanged` answer by keeping the snapshot's rows and marking them authoritative. Done for the projects list, the only boot list the snapshot holds whole; see Notes and Decisions.
- [x] **PL-1.** Decide (Decision 1) whether the boot reads go out as one `get_scoped_resource_snapshots` request. Kept one request per list (maintainer decision).
- [x] **PL-2.** Add an optional `omitDetail` argument to the pipeline list. The renderer sends it at mount; a build tab keeps fetching detail by fingerprint through `get_build_pipeline`. Confirm every list consumer works on a record without detail.
- [x] **PL-6g.** Give the Multi Review list the same summary option.
- [x] **PL-3.** Put the ticket id on the Kanban change event, add a per-ticket read, and update one card on an event that names a ticket. Keep the whole-board read for events without a ticket id and for reconciliation of missed events and resets.
- [x] **PL-3.** Decide (Decision 2) whether the board read also gets a summary shape, with the ticket body fetched on open. Per-ticket read only (maintainer decision).
- [x] **PL-6a.** Add an optional `knownFingerprint` to the pull-request list and detail reads that answers `unchanged`.
- [x] **PL-6b.** Slow the usage poll while its popover is closed, or move it to a push topic (Decision 3). A slower poll (maintainer decision).
- [x] **PL-6c.** Send the root and the expanded directories, and fetch a directory when it is expanded through the existing `get_file_subtree`. Keep a full read available for callers that need the whole tree (file search, mentions).
- [x] **PL-6d.** Skip the Changes first-page re-read when the event's revision equals the one held; a row delta is the larger alternative and is not in this item. Already done on this tree (drift); a test now pins it.
- [x] **PL-6e.** Send `initialPrompt` in list rows only while a launch is pending; otherwise send `hasInitialPrompt` and read the prompt on "copy". Gate the omission on a capability so an older renderer still gets the field. Gated on a request argument rather than a capability; see Decisions.
- [x] Measure again and record the three figures.

## Tests

- [x] A boot read with a current generation and revision returns no body, and the renderer keeps and marks the snapshot's rows.
- [x] A boot read with a stale revision returns the list.
- [x] A snapshot written by an older build (no revisions) still boots with full reads.
- [x] The pipeline list with `omitDetail` returns records without detail; without the argument the answer is unchanged.
- [x] A build tab opened after a summary-only list shows full detail. The read-model test checks that a summary cannot confirm a point read. Rendered tests cover failed reads and same-revision retries in Chat, Review, Key information and ticket Notes.
- [x] A Kanban event naming a ticket issues one per-ticket read and updates one card; an event without a ticket id re-reads the board.
- [x] A pull-request poll with a current fingerprint returns `unchanged` and the store keeps its state identity.
- [x] Expanding a directory fetches that directory; file search still sees the whole tree.
- [x] An older renderer (no capability) still receives `initialPrompt` in list rows.
- [x] `mise run contract:check` passes.

## Invariants to keep

- Live events are updates over authoritative snapshots (invariant 3) and every missed event is detectable (invariant 4). An `unchanged` answer is authoritative; a snapshot is not, until confirmed.
- Contract changes are additive. An old client against a new backend, and a new client against an old backend, both still work; anything omitted is capability-gated.
- A changed environment still reads one record, as today.
- The renderer's stores still hold the complete record once its detail has been fetched.
- No prompt text, file content or token appears in a new log line or metric (invariant 12).

## Decisions

1. **PL-1, the shape of the boot reads.**
   - Keep one request per list and add the conditional arguments (recommended): the smallest change, and each list already has its handler.
   - One `get_scoped_resource_snapshots` request for everything: fewest round trips on a slow link. Con: one large response blocks the first row behind the slowest list.
2. **PL-3, how far to slim the board.**
   - Per-ticket read only (recommended first): removes the repeated whole-board read, which is the frequent cost.
   - Also a summary board with bodies on open: smaller first read. Con: every consumer of a task's body (search, the agent tools' view of the board) has to be checked.
3. **PL-6b, the usage meters.**
   - A slower poll while the popover is closed (recommended): a few lines.
   - A push topic: no idle polling at all. Con: a new topic for a small saving.

## Done when

- [x] The three baseline figures are recorded before and after in Notes.
- [ ] A reload on an unchanged profile downloads no list bodies for the lists this item covers. Met for the projects list. Environment, pipeline and Multi Review rows are not in the snapshot (by its privacy allow-list, or not at all), so a reload still reads them, now without settled prompts and as summaries; see Notes, "What a reload still downloads".

## Validation

`packages/protocol` changes are wide-reaching: `mise run format:check`,
`mise run lint`, `mise run typecheck`, `mise run contract:check`
(`mise run contract:manifest` if it reports drift), the owning tests through
`mise run test:files`, and `mise run test:browser`. Review preparation runs
`mise run test`.

## Needs live evidence or user approval

- The gain on a real remote connection needs two machines. A browser with its
  network throttled against one `dev:test` profile (item 2007's slow-link
  mode) is the agent-side proof.

## Notes

### Drift (re-checked 2026-12-08 against `main` at `e8b97dc85`)

- **PL-1.** `conditionalManifestSnapshot` is at `registry.ts:175`, the
  projects handler at `registry-projects.ts:483-488`, the limiter constant at
  `hydration-request-limiter.ts:12`, and `captureNodeSnapshot` at
  `node-snapshots.ts:355`. Still no sender. The snapshot's environment rows
  are a lossy allow-list (no prompt, agent settings, ports or worktree paths,
  by item 4003's privacy rule), and pipelines are not in the snapshot at all,
  so only the projects list can be confirmed from a snapshot.
- **PL-2.** The mount read is at `WorkspaceContent.tsx:146`; the web wrapper at
  `build-pipelines.ts:388-406`. The pipeline guard (`isBuildPipeline`)
  requires `taskSnapshot`, and `interactionPolicy` on build-pipeline
  sessions, so a summary row keeps those two detail fields
  (`BUILD_PIPELINE_LIST_KEPT_FIELDS`).
- **PL-3.** The handler is at `workflow-resource-handlers.ts:214-227`. The
  Kanban change is announced by the storage layer (`kanban.ts`,
  `kanban-sync-repository.ts` through `StorageChanges.announceRecord`), not
  by the command handlers, so the ticket id is put on there. A storage read
  of one ticket (`getKanbanTask`) already existed; only the command was new.
  Feature plans keep their whole re-read (not in this item's decision).
- **PL-6a.** Poll constants at `pullRequestsStore.ts:44-45`, polling at
  `:706` and `:719`, as cited.
- **PL-6b.** The interval is at `SystemUsageIndicator.tsx:28`, as cited.
- **PL-6c.** `files.ts:101` holds only a constant; the tree handlers are in
  `registry-terminal.ts`. The renderer's tree reads are at
  `useFilesPanel.ts:575-581`.
- **PL-6d.** Already done: `useEnvironmentChangeRows.ts:89` keys the first
  page on the projection's owner generation and revision, so an event at the
  held revision reads nothing. A test now pins it
  (`ChangesView.projection.test.tsx`).
- **PL-6e.** `models.ts:532`, `terminal.ts:28` and `EnvironmentItem.tsx:131`,
  as cited.
- **PL-6g.** The list handler is at `registry-reviews.ts:148`. Boot reads
  Multi Review through `list_environment_hydration` (`boot-hydration.ts:180`),
  so that command gets the same option (`omitWorkflowDetail`). The workflow
  guard requires `consolidatedReport` once a review is ready and a `report`
  on every completed reviewer, so summaries keep both; they leave out the
  overlap, Address Findings result, validation run, worktree snapshot, step
  runtimes, package paths and reviewers' repair and continuation prompts.

### What was built

- **PL-1.** `apps/web/src/lib/list-revisions.ts` holds, per node scope, the
  generation and revision each list was last read at, tied by identity to the
  store's rows. Project and environment reads (boot, resync, resource events)
  name it; an `unchanged` answer keeps the rows and marks the store loaded; a
  local write or an unknown revision reads in full. The node snapshot stores
  `listRevisions` (`generation`, `project`) only when every project row was
  captured exactly, and hydration seeds it. The environment revision is held
  in session and covers only the projects it was read for.
- **PL-2.** `list_build_pipelines` takes `omitDetail`: rows leave out the
  detail, carry `detailOmitted` and the fingerprint `get_build_pipeline`
  would answer. The renderer merges detail it already holds under that
  fingerprint, keeps a whole record at the same or a newer revision, and
  otherwise stores the row marked. Views that show detail (build chat, review,
  Key information, the Kanban ticket's Notes, pane-layout restore) read the
  pipeline when it is marked; that point read names no revision, so it
  answers the whole record.
- **PL-6g.** `list_multi_review_workflows` takes `omitDetail` and
  `list_environment_hydration` takes `omitWorkflowDetail`. The review tab
  reads the whole workflow when the stored one is a summary.
- **PL-3.** `resource-changed` events for Kanban carry `recordId` when one
  ticket changed. `get_kanban_task {projectId, taskId}` reads one ticket. The
  store updates, adds or removes that card; it reads the board when the event
  names no ticket, when coalesced events name different tickets, on manifest
  replay of entries the live read did not acknowledge, when the board is not loaded, when the ticket read fails, or (for
  ten minutes) after a node answers that it lacks the command.
- **PL-6a.** `list_github_pull_requests` and `get_github_pull_request` take
  `knownFingerprint` and answer `{ unchanged, fingerprint }` when it matches.
  An unchanged poll keeps the store's state object while it still holds the entry. If the entry was evicted during the poll, the confirmed body is restored.
- **PL-6b.** The usage poll runs every 30 s while the popover is closed, reads
  once on opening, and every 5 s while open.
- **PL-6c.** `get_file_tree` and `get_local_file_tree` take `expandedPaths`
  (at most 1,000 paths of 4,096 characters): the answer is the root level
  plus those directories' contents. Opening a collapsed directory uses the
  optional `directChildren` argument on its subtree read. Without
  `expandedPaths` the tree answer is the whole
  bounded tree, which file search, @-mentions, the design export dialog and
  the "Move to" list still read.
- **PL-6e.** `get_environments`, `get_environment_snapshots` and
  `get_environment_snapshot` take `omitSettledInitialPrompt`: a prompt no
  launch can still read (no pending launch, no starting startup session,
  setup complete) is left out and `hasInitialPrompt` is set. "Copy initial
  prompt" reads it with `get_environment` inside the clipboard write
  (`writePendingText`).

### Measurements

Taken with `mise exec -- bun apps/backend/scripts/lighter-lists-bytes.ts`
(2026-12-08, on this branch). It shapes one synthetic profile with this tree's
own row functions, called as a renderer without this item calls them (before)
and as this tree's renderer calls them (after); every argument is additive, so
the same backend answers both. The profile is 4 projects, each with 6
environments (4 KB launch prompts) and 5 pipelines (about 150 KB each, about
80 % detail, the proportion recorded in `build-pipeline-detail.ts`), a finished
review on half the environments, and a board of 761 tickets of about 7.5 KB
(the efficiency harness's workload `r`). Bytes are JSON bodies before
compression and HTTP framing. Request counts follow the renderer's schedule.

| Scenario | Before (requests / body bytes) | After (requests / body bytes) |
| --- | --- | --- |
| Reload | 10 / 3,637.9 KiB | 10 / 925.0 KiB |
| One Kanban ticket edit | 1 / 5,480.6 KiB | 1 / 7.2 KiB |
| Five idle minutes (usage popover closed) | 60 / 6.6 KiB | 10 / 1.1 KiB |

The idle bytes are bodies only (one usage answer is 112 bytes on this host);
each request also carries its HTTP headers, so the request count is the larger
idle saving. With a pull-request list and one pull request open, five minutes
still send 7 polls, each answered in 99 bytes once the renderer holds a
current copy, instead of the full list and detail bodies.

These are modelled figures. A throttled Chromium run against the isolated
`ui2005-address-572a09` profile measured the real gateway pipeline list at
120 ms simulated latency. The legacy request returned 1,322 response-body
bytes and the summary request returned 712, one request each against the same
fixture. On reload, the conditional project read answered `unchanged` in 127
bytes. Environment snapshots and pipeline summaries still transferred bodies.
The renderer marked the project and fixture environment collections authoritative
after the reload. Ticket Notes showed loading, failure and recovery. Injected point-read failures
and successful retries also ran in Build Chat, Review and Key information.

On the same isolated profile, an edit read one Kanban ticket (499 bytes) and
the next manifest returned the journal entry (340 bytes). The renderer made
zero board or scoped snapshot reads during that interval. For comparison, an
explicit full-board read on the same fixture returned 671 bytes. A local
subtree read was 305 bytes with recursion and 226 bytes for direct children.
The nested file arrived on its own expansion request (140 bytes).

During 32-second windows with the compact sidebar, the host meter made
one request (122 bytes) with the popover closed and six (730 bytes) with it
open. With the full sidebar, the machine CPU tiles held the shared read at
five seconds, and both windows recorded six requests. The 30-second
reduction applies when no faster view shares the read.

These samples compare request shapes against one backend. The complete
before-and-after workload on a second machine remains open.

### Review fixes

A successful live Kanban point read acknowledges that journal entry within the
current manifest generation. Routine replay skips acknowledged ticket edits.
Missed entries, bulk changes and resets still reconcile the board. In-flight
ticket reads are fenced by the active board. Folder expansion requests one
directory level through the optional `directChildren` argument and nested
folders load separately on expansion.

### What a reload still downloads

Environment rows, pipelines and Multi Review workflows are not confirmed from
the snapshot: the snapshot's environment rows are deliberately lossy and it
holds no pipelines or reviews. A reload therefore reads them, lighter than
before (no settled prompts, summaries without detail). Adding them to the
snapshot would mean widening its privacy allow-list (item 4003), which is a
maintainer decision.

### Decisions

- **Boot reads.** One request per list with conditional arguments
  (maintainer decision 1). One combined `get_scoped_resource_snapshots`
  request was not built.
- **Kanban.** A per-ticket read only (maintainer decision 2); the board keeps
  its full shape.
- **Usage poll.** A slower poll while closed (maintainer decision 3), 30 s.
- **How the omissions are gated.** Each omission is asked for with a request
  argument (`omitDetail`, `omitWorkflowDetail`, `omitSettledInitialPrompt`,
  `expandedPaths`, `directChildren`, `knownFingerprint`), not a node capability.
  - Request argument (chosen): a renderer that does not send it (an older
    one) gets exactly today's answer; a new renderer against an older backend
    has its unknown argument ignored and receives the whole record, which it
    handles. No hello change.
  - Capability: the backend would have to know which renderer is asking,
    which it does not per request; con: more moving parts for the same
    result.
- **What the environment revision may confirm.** In session only, and only
  for projects it was read for.
  - Chosen: no change to the snapshot's privacy allow-list.
  - Storing environment rows whole in the snapshot: confirms them on reload;
    con: puts prompts, agent settings and paths on disk (item 4003 forbids).
- **Reviewer reports in Multi Review summaries.** Kept, because the
  workflow guard requires a report on every completed reviewer.
  - Relaxing the guard for summaries: smaller rows; con: every list
    consumer would have to treat reports as optional.
- **A snapshot with `listRevisions` and an older build.** An older build's
  strict decoder refuses the unknown key, so a downgrade loses one early paint
  until the next snapshot is written; its reads are unaffected.
