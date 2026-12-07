---
id: 2005
title: "Lighter lists and polls"
phase: 2
plan: "PL-1, PL-2, PL-3, PL-6a, PL-6b, PL-6c, PL-6d, PL-6e, PL-6g"
status: not-started
depends_on: [1005, 2003]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** With `mise run efficiency:baseline` and the method in [`remote-bandwidth.md`](../../docs/development/remote-bandwidth.md), record request count and bytes for: a reload of a profile with several projects and pipelines; one Kanban ticket edit; five idle minutes.
- [ ] **PL-1.** Store each boot list's generation and revision in the node snapshot beside the data, and send them on the boot reads so an unchanged list answers without a body. Handle the `unchanged` answer by keeping the snapshot's rows and marking them authoritative.
- [ ] **PL-1.** Decide (Decision 1) whether the boot reads go out as one `get_scoped_resource_snapshots` request.
- [ ] **PL-2.** Add an optional `omitDetail` argument to the pipeline list. The renderer sends it at mount; a build tab keeps fetching detail by fingerprint through `get_build_pipeline`. Confirm every list consumer works on a record without detail.
- [ ] **PL-6g.** Give the Multi Review list the same summary option.
- [ ] **PL-3.** Put the ticket id on the Kanban change event, add a per-ticket read, and update one card on an event that names a ticket. Keep the whole-board read for an event without one and for reconciliation.
- [ ] **PL-3.** Decide (Decision 2) whether the board read also gets a summary shape, with the ticket body fetched on open.
- [ ] **PL-6a.** Add an optional `knownFingerprint` to the pull-request list and detail reads that answers `unchanged`.
- [ ] **PL-6b.** Slow the usage poll while its popover is closed, or move it to a push topic (Decision 3).
- [ ] **PL-6c.** Send the root and the expanded directories, and fetch a directory when it is expanded through the existing `get_file_subtree`. Keep a full read available for callers that need the whole tree (file search, mentions).
- [ ] **PL-6d.** Skip the Changes first-page re-read when the event's revision equals the one held; a row delta is the larger alternative and is not in this item.
- [ ] **PL-6e.** Send `initialPrompt` in list rows only while a launch is pending; otherwise send `hasInitialPrompt` and read the prompt on "copy". Gate the omission on a capability so an older renderer still gets the field.
- [ ] Measure again and record the three figures.

## Tests

- [ ] A boot read with a current generation and revision returns no body, and the renderer keeps and marks the snapshot's rows.
- [ ] A boot read with a stale revision returns the list.
- [ ] A snapshot written by an older build (no revisions) still boots with full reads.
- [ ] The pipeline list with `omitDetail` returns records without detail; without the argument the answer is unchanged.
- [ ] A build tab opened after a summary-only list shows full detail.
- [ ] A Kanban event naming a ticket issues one per-ticket read and updates one card; an event without a ticket id re-reads the board.
- [ ] A pull-request poll with a current fingerprint returns `unchanged` and the store keeps its state identity.
- [ ] Expanding a directory fetches that directory; file search still sees the whole tree.
- [ ] An older renderer (no capability) still receives `initialPrompt` in list rows.
- [ ] `mise run contract:check` passes.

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

- [ ] The three baseline figures are recorded before and after in Notes.
- [ ] A reload on an unchanged profile downloads no list bodies for the lists this item covers.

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

None yet.
