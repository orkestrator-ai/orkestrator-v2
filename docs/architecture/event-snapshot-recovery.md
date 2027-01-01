# Event and snapshot recovery for event-led views

Status: Living — sequence semantics, conditional snapshot contract, and bounded
client hydration. Recurring work that feeds these views is described in
[recurring-work.md](recurring-work.md).

An event-led view is a live event stream folded over an authoritative snapshot:
the PR monitor mirror, environment diff statistics, the worktree snapshot
revisions behind the Files panel, and the coordinator
view. This note defines which ordering each consumer may rely on, the
additive wire contract for revisioned snapshots, and
the client helper every such view uses to stay bounded while it converges.
The invariants in `AGENTS.md` ("Background Work and Transport Invariants") apply
unchanged; nothing here relaxes them.

## Sequences — which consumer observes which ordering

These are different orderings. Never compare values from two rows, and never
compare revisions from two generations of the same row.

| Sequence | Owner and scope | Carried on | Who may use it |
| --- | --- | --- | --- |
| Gateway replay generation + revision | One backend process's replay ring (`apps/backend/src/gateway-event-replay.ts`); global across every non-droppable event | SSE `id` / cursor frames, `gateway.connected`, `gateway.reconcile-required` | The transport only: `packages/protocol/src/gateway-event-stream.ts`, shared by the browser gateway and the desktop client. A scoped subscription skips events it filters out, so its gaps are intentional. Domain code never sees this number. |
| Connection epoch | One client; increments on every `native-event-stream-connected` | Client memory | Fences in-flight snapshot reads started before a fresh connection or replay miss. |
| Resource revision | One backend process; `ResourceChange.revision`, contiguous across all persistent resource kinds on the main stream | `resource-changed` | `resource-sync.ts`: a gap or reset means the transport lost resource events, so it runs the manifest check (and the view safety checks below). |
| Resource manifest generation / snapshot revisions | Persistent storage snapshots; opaque 128-bit hex digests | Scoped manifests (`get_scoped_resource_revision_manifest`), conditional resource snapshots | Equality only. Covers persistent resources, not ephemeral views. |
| View owner generation | One lifetime of the service that owns a view (for PR/diff: one `PrMonitorService` / `DiffStatsService` instance, a random UUID) | `generation` on view events and snapshots | Equality only. A different value means the owner was replaced (backend restart, transport switch, retarget to a different lineage): reset the view. |
| View domain revision | Per owner generation; integer that increases by exactly one per announced event (`packages/protocol/src/view-sync.ts`) | `revision` on view events and snapshots | Order events against a snapshot, drop duplicates, detect a missed event as a gap. Revision `0` = nothing announced yet (snapshots only). |
| Native observation generation + revision | One `NativeAgentObservationBroker` lifetime (`native-agent/observation.ts`); revision advances by exactly one per announced session activity transition | `generation`/`revision` on `native-agent-session-activity`, plus `agent`/`logical_session_key`. No command reports the current position (`get_native_agent_sync_capabilities`, which did, was retired with the one-time support floor, [version-compatibility.md](version-compatibility.md#retired)); a client anchors at the first announcement it receives | `apps/web/src/lib/native-observation-events.ts` only: invalidation, never state. A gap or new generation re-reads every mounted native view. |
| Push connection `seq` | One push connection (one authoritative event stream's `streamId`); contiguous across subscription changes | `seq` on `push.changed` / `push.resync`; `seqBase` in the `push_set_subscriptions` answer | `packages/protocol/src/push-client.ts` only. A gap re-sends the subscription set; see [push-events.md](push-events.md). |
| Push key stamp | One topic observer lifetime per key (`generation`) and its announced changes (`revision`) | `push.changed` changes and the subscription answer | Equality of `generation`, order of `revision` within it, for one key only: an invalidation, never state. |
| Target generation (worktree snapshots) | One tracked environment's lineage inside a `DiffStatsService` generation (worktree path or container, comparison ref); a service-unique integer, new on retarget, resume from pause, or re-track | `targetGeneration` on worktree snapshot states and on file-list/tree read stamps | Equality only. A different value means the file list and tree describe a different target: re-read, never compare its revisions with the old lineage's. An untracked environment is announced as a removal. |
| File-list / tree revision | Per target lineage; advances on every semantic change of the changed-file list (paths, original paths, statuses, line counts, truncation) or of the bounded tree | `fileListRevision` / `treeRevision` in worktree snapshot states; `view.revision` on read responses | Decide whether the list or tree the client shows is older than the announced one. Never a content revision. |

## Transport recovery — one contract for every client

The browser gateway (`apps/web/src/lib/native/web-gateway.ts`) and the desktop
client (`BackendHttpClient` in `apps/desktop/electron/backend-process.ts`)
consume the authoritative stream through the same core,
`GatewayEventStreamState` and `readSseStream` in
`packages/protocol/src/gateway-event-stream.ts`:

- Every reconnect resumes from the last cursor (`since=` or `Last-Event-ID`),
  so the gateway replays what the ring still holds.
- `native-event-stream-connected` is synthesized for the first fresh
  connection and for every `gateway.reconcile-required`, never for a replayed
  reconnect. Consumers that see it must refetch.
- Replay control frames and a server frame named like the synthesized event
  never reach ordinary listeners. One frame is bounded at
  `MAX_GATEWAY_EVENT_FRAME_BYTES`.

Both clients run the transport-neutral scenarios in
`packages/protocol/src/gateway-event-stream-contract-fixtures.ts`. A consumer
that folds live events over a snapshot should subscribe with
`listenAuthoritative` (`apps/web/src/lib/native/authoritative-events.ts`),
which registers the refetch alongside the event so it cannot be forgotten.

Terminal input has the matching shared core, `TerminalInputSequencer`
(`packages/protocol/src/terminal-input-sequencer.ts`), with its contract in
`terminal-input-contract-fixtures.ts`. Both browser and desktop fence input
after an ambiguous send or lifecycle failure. A successful start re-arms it;
resize and incidental transport recovery do not. The explicit client-side
`terminal_input_resume` / `local_terminal_input_resume` commands clear a failure
fence without restarting the shell, after the user checks whether partial input
landed. Resume never reopens a closed terminal or replays discarded input.

Terminal output (generation/revision snapshot protocol with explicit desync)
and native-agent transcript windows keep their own existing contracts and are
out of scope here. The transcript window contract is in
[native-transcripts.md](native-transcripts.md).

A domain revision gap is evidence of a missed event only because the owner
emits every revision to every subscriber of that event name on the main
stream. If a future view is delivered on a filtered stream, its owner must emit
a per-subscriber contiguous sequence or the view must not use gap detection.

## Snapshot contract

- The snapshot command returns the stamped legacy shape when called without
  arguments, e.g. `get_pr_monitor_state` → `{ entries, generation, revision }`.
  Legacy clients ignore the extra fields.
- `revision` identifies exactly the captured state: the owner reads entries
  and revision synchronously, in the same turn, and never reads a revision
  after building the body. Every announced change at or below `revision` is
  reflected; none above it is.
- The snapshot contains announced state only. An entry that can disappear
  without an event (the PR monitor's provisional probe, or its search for a
  pull request a stopped build never opened) must not appear in a
  snapshot, because no later event or `unchanged` answer would correct it.
- Any change to snapshot content that is not announced as an event (for
  example `shutdown()` dropping entries) still advances the revision, so a
  conditional read cannot answer `unchanged` wrongly. Live clients observe
  that as a gap and reconcile.
- A failed event sink still consumes its revision, so a client that missed it
  sees a gap rather than an apparently contiguous stream.

## Conditional reads and outcomes

A client that has a revisioned position calls the same command with
`{ knownGeneration, knownRevision }`, where `knownRevision` is the revision it
is **contiguously** caught up to (not the highest seen — after a gap the
highest seen would let the owner answer `unchanged` while a change is
missing). The owner answers a `ViewSnapshotOutcome<T>`
(`packages/protocol/src/view-sync.ts`, decided by `resolveViewSnapshotOutcome`):

| Outcome | When | Client action |
| --- | --- | --- |
| `unchanged` | Same generation and revision | Keep state; no body is sent. Reject it if it names a position the client did not ask about. |
| `snapshot` | Same generation, newer revision | Replace the view, then apply buffered updates above `revision`. |
| `reset` + `reason` | Different generation (`generation`), client ahead of the owner (`ahead`), malformed request (`invalid-request`) | Replace the view and discard every per-key revision and tombstone. |
| `deleted` | Per-target views: the target no longer exists | Drop the view; buffered updates at or below `revision` must not resurrect it. |

Clients validate every response with `classifyViewSnapshotResponse` (or
`toHydrationFetchResult` on the web) before applying anything. A malformed
body is a failed read, never an empty view.

### Capability fallback

| Peer response | Capability | Client behaviour |
| --- | --- | --- |
| Stamped snapshot or outcome | `revisioned` | Revision-aware hydration, gap detection, compact safety checks. |
| Snapshot without stamp (older backend ignores the arguments) | `legacy` | Conservative reconnect hydration; buffered updates replay over the snapshot as before; no periodic safety reads (they would be full reads). |
| `Unknown backend command: <command>` | `unsupported` | No timed retries; the next reconnect tries again. |
| Any other error (network, auth, timeout) | unchanged | Ordinary failure: bounded retry, never a capability downgrade. |

A partial or malformed stamp on an event or snapshot fails validation; it is
never treated as legacy.

## Client hydration (`apps/web/src/lib/bounded-hydration.ts`)

`createBoundedHydration(options)` implements subscribe-before-snapshot for a
keyed view. The caller validates payloads, subscribes to the event, subscribes
to `native-event-stream-connected` (→ `onReconnect()`), registers with
`onViewSafetyCheck` (→ `safetyCheck()`), and then calls `request("initial")`.

1. While a read is in flight, updates go into a buffer window keyed by view
   key. Updates coalesce per key, keeping the highest revision, deletions
   included. The window records received revisions as bounded intervals so
   coalescing does not look like a gap.
2. The window is bounded by `maxBufferedKeys` (512) and `maxBufferedBytes`
   (1 MiB, estimated with a work-bounded walk). On overflow the controller
   discards all buffered bodies, stops buffering bodies, and keeps only the
   high-water stamp of what it dropped.
3. A result is applied only if its attempt is still the live one (late answers
   are ignored), its connection epoch is current, and no other owner
   generation was observed while it was outstanding. Otherwise the single
   queued rerun runs.
4. After applying a snapshot at revision R, buffered updates above R are
   applied in revision order; anything at or below R is covered. For a legacy
   peer, buffered updates replay in latest-arrival order.
5. If the window overflowed and R does not cover the high-water mark, the
   snapshot is still applied (it is newer than the store) and a bounded retry
   fetches a sufficient one.
6. One read in flight, at most one queued rerun. Each attempt has an owned
   timeout (15 s). Failures apply the buffered updates (the view stays live),
   then retry with capped jittered backoff (1 s, 2 s, 4 s … ≤ 30 s). After
   `maxAttempts` (4) the status is `degraded` and no timer remains; the next
   reconnect or safety check starts a fresh recovery.
7. Outside hydration, a stamped update at or below the contiguous position,
   or at or below the key's last applied revision, is ignored. A revision
   above `contiguous + 1` is applied and opens a gap, which requests one
   conditional read from the contiguous position. A different generation
   requests a reset read. Per-key bookkeeping exists only above the contiguous
   position and is bounded (`maxTrackedKeyRevisions`, `maxRevisionRanges`);
   exceeding it requests reconciliation.

Status (`HydrationStatus`) is mirrored into the owning store (`syncStatus` in
`prMonitorStore`, `environmentDiffStore` and `worktreeSnapshotStore`): `idle`,
`hydrating`, `current`, `stale`, `degraded`, `unsupported`. `getDiagnostics()`
reports read counts per trigger, overflows, dropped notifications and peak
buffer sizes. How the UI shows it is in "Freshness in the UI" below.

## Safety cadence

Ephemeral views do not add their own polling. `resource-sync.ts` exposes
`onViewSafetyCheck`; each registered view runs one compact conditional read on
the existing five-minute manifest interval and whenever the resource stream
shows a revision gap. For a current, revisioned view that read is normally an
`unchanged` answer with no body. Reconnects are handled by each view's own
connection listener. Legacy and unsupported peers skip safety reads.

The resource manifest itself is not extended: PR/diff revisions are owned by
in-memory services with process-lifetime generations, which do not match the
manifest's persistent-resource digests.

The five-minute manifest check replays the journal since the client's cursor,
so for a healthy client it re-announces changes the live stream already
delivered. Three things keep that replay cheap (network-bytes 2012):

- The backend folds repeated entries: of several entries naming exactly the
  same thing (resource, id, agent, logical session, record) a page sends only
  the newest (`foldRepeatedChanges`, `storage/changes.ts`); native session
  changes are kept whole because their cause decides the read. The cursor and
  `resetResources` still account for every entry.
- The client remembers, per change key and record, the newest live change a
  handler confirmed it read (the handler resolved `true`: a Kanban ticket
  read, a build pipeline or Multi Review read), and skips a replayed change at
  or below it. A handler that deferred (a hidden window) or did not read
  confirms nothing, so the manifest still delivers that change. The memory is
  bounded (1,024 keys) and cleared on every reset or reconnect.
- Snapshots are not prefetched for kinds whose handlers always read with
  their own conditional arguments (`RESOURCES_READ_CONDITIONALLY` in
  `resource-sync.ts`: build pipelines and the Kanban board), because a batch
  snapshot could never answer those reads and was discarded; a build
  pipeline's was the whole record. Their handlers' own reads answer a held
  record with `unchanged` or its live fields.

A pane layout change carries the row's own revision (`recordRevision` on the
change, network-bytes 2013), so the window that saved it does not read its own
write back. The pane-layout handler skips a change whose revision the
persistence mirror already holds while no write is queued or in flight, and
confirms it (so the manifest skips its replay too). An echo that arrives while
this window's write is still in flight is compared when that write settles,
against the newest revision announced meanwhile; another window's later save
then reads as before. A revision is comparable only when every change it
stands for carried one: a deletion (no revision) can restart a row's
revisions, so client coalescing and the backend's fold drop the revision of a
change merged with one that named none, and the handler reads every later
change for that environment until a read has installed a layout. A tab click
itself is `apply_pane_layout_selection`: the selection against the held
revision, answered with the revision alone, or refused when the row moved on,
in which case the window takes the three-way `apply_pane_layout_intent` as
before. A node without the command answers `unknown-command` once, and that
window uses the intent from then on.

A tab can be opened before the first read of its environment's layout has
answered. The store then keeps what that read held (`hydrationBase`), and
persistence saves the tab over it as an ordinary intent. Only tabs the backend
really held may be recorded as stored: a tab recorded there but never saved is
lost on the next reload, and the next intent reads it as removed elsewhere.

## Notifications versus state

State convergence and notifications are separate contracts.

- **State** is guaranteed: every missed event is recovered by the reconnect,
  gap, overflow or safety read above.
- **Transition notifications** (the "Branch merged" toast and sound) are
  **best-effort**. They are raised for transitions this client observes, after
  the transition's state has been applied, deduplicated per
  `(environmentId, url, state)` in a bounded set (`BoundedKeySet`, 256 keys).
  A re-delivered event, a backend retry after a failed persist, and a
  rehydrate never notify twice; a replacement PR (new URL) notifies again.
  Transitions announced while the client was disconnected are not replayed,
  and deferred notifications beyond `maxDeferredNotifications` (32) are dropped
  oldest-first and counted.
- Terminal side effects (task status, comments, metadata, merge cleanup)
  remain backend-owned in `git/pr-monitor.ts`; client notification delivery never
  gates them. A durable acknowledged transition journal was not needed for
  this policy and is not implemented.
- PR monitor freshness fields `lastCheckAt` (attempted) and the additive
  `lastSuccessfulCheckAt` (GitHub answered) ride on the next announced state
  event; neither is announced on its own, so a snapshot may carry a value
  older than the latest attempt. Lifecycle scheduling (terminal repair,
  five-minute terminal discovery, admission) is internal and never appears on
  the wire; see `git/pr-monitor-policy.ts`.

## Supported peers

| Client | Backend | Result |
| --- | --- | --- |
| Current | Current | Revisioned hydration, gap detection, compact safety checks. |
| Current | Without view revision stamps | `legacy`: reconnect hydration with bounded buffering; no periodic reads. |
| Current | Without the snapshot command | `unsupported`: live events only until a reconnect. |
| Without view revision stamps | Current | Extra optional fields are ignored; the unconditional snapshot shape is unchanged. |

## Native observation invalidations

The live native view also follows the push layer's `native-session`
changes while its subscription is healthy, and then polls only every 30 s. It
applies a transcript delta carried in the frame when it holds the delta's base
token, and otherwise reads;
the announcements below keep reaching it either way.
See [push-events.md](push-events.md).

The native session view is not an event-folded view: its state comes from its
own progressive reads (transcript/state/discovery tokens). The stamped
activity announcement is therefore an **invalidation only** — a matching view
schedules one read through the read coordinator; nothing is applied from the
event itself. The stamp exists so a client can tell that it missed one: a
revision gap or a new generation invalidates every mounted native view, a
duplicate is ignored, and a malformed or partial stamp drops the announcement.
Reconnects are still covered by the coordinator's reconnect reconcile and
`onResourceResync`.

Two things are announced in the same stamp sequence: an activity transition,
and a **content change** (`reason: "content"`, `state` equal to
`previous_state`). The second exists for Claude and Codex, whose idle view
changes without a transition (a background task reporting, an async question
landing). Their bridges report an opaque `contentRevision` on the no-touch
activity read; the backend announces when it moves while the session is idle
or its composer is released, never while a turn runs. It is a view
invalidation only: no turn-edge consumer (workflows, PR probes, mail, the
coordinator) reads it.

Quiet idle-view backoff relies on this, so it is enabled only for providers
whose idle view cannot change without an announcement
(`NATIVE_QUIET_BACKOFF_QUALIFIED_PLATFORMS`) and only against a backend that
advertises `observationEventVersions`. Claude and Codex
(`NATIVE_QUIET_BACKOFF_CONTENT_REVISION_PLATFORMS`) also need the session's
`turn.quietObservation`, which the backend sets only while its last
observation carried a content revision; a view of an older bridge keeps the
baseline. A view's own reads must not invalidate it: a discovery-section
renewal (every 30 s) and an expired model-catalogue refresh announce a
`native-agent-session` change only when what a view shows changed (not for a
successful renewal with the same retained value, and not for the runtime drift
counter), since any such hint re-reads the view and restarts its backoff. A failed or
timed-out renewal becoming stale does announce, so readers learn the failure
promptly and use their 2 s settling follow-up.

Every session invalidation names why it was sent: `cause` on the activity
announcement and on a `native-agent-session` resource change, one entry of
`NATIVE_SESSION_INVALIDATION_CAUSES`
(`packages/protocol/src/native-agent-observation.ts`): the code path, such as
`discovery-renewal`, `content-revision`, `projection-read` or
`record-dispatch`, never a value. The backend's announce APIs take that type,
so a new announcement site cannot exist without a cause. Clients ignore it.
The backend counts each emitted invalidation by cause and by the platform it
named (`environment` when it named none) in
`native-session-invalidation-metrics.ts`, reported as `sessionInvalidations`
in `get_recurring_work_diagnostics` and the `recurringWork` block of the gateway's `/__orkestrator/metrics`. That is how an idle
view's reads are attributed (todo 0049 task 4, retired); the live idle-observation spec
records the per-cause deltas over its idle window.

Several mounted views of one session share one coordinated read
(`native-session-shared-reads.ts`): one timer and dirty flag per session, and
within each read identical requests are sent once. Each view still applies the
answer into its own fenced state.

Coverage:
`apps/web/src/lib/native-observation-events.test.ts` (gap, reset, duplicate,
legacy, malformed), `apps/web/src/hooks/useNativeAgentSession.observation.test.tsx`
(quiet schedule, immediate read on an announcement, gap re-read, older backend
keeps the baseline, Claude only with `quietObservation`, a content
announcement reads at once, two views share one read per round),
`apps/web/src/lib/native-session-shared-reads.test.ts`,
`packages/protocol/src/native-agent-observation.test.ts`,
`apps/backend/src/core/native-agent/service-reconciliation.test.ts` (content
announcements in the stamp sequence),
`apps/backend/src/core/native-agent/service-progressive.test.ts` (unchanged
discovery and catalogue renewals, stale-only flips and drift stay silent),
`apps/backend/src/core/native-agent/service-quiet-discovery.test.ts` (a quiet
view's backstop reads answer `unchanged`, todo 8151). The
live per-provider run is `e2e/agent-testing/idle-observation-live.spec.ts`.

## Worktree snapshot revisions

`DiffStatsService` owns, per tracked environment, the diff counts, the
changed-file list and (through `WorktreeTreeSnapshots`) the bounded file tree.
It announces a keyed view of their revisions:
`worktree-snapshot-changed` events (one environment's
`{ targetGeneration, comparisonRef, fileListRevision, treeRevision,
freshness, watched }`, stamped with the service generation and a contiguous
revision separate from the diff-stats stream) over the
`get_worktree_snapshot_revisions` snapshot, which answers conditional reads
like every view here (`packages/protocol/src/worktree-snapshots.ts`). Events
are invalidations only; the file list and tree are re-read with
`get_local_git_status` / `get_git_status` / `get_local_file_tree` /
`get_file_tree`, whose conditional answers now carry an optional `view` stamp
(generation, target lineage, the body's revision, freshness, watched).

- The snapshot contains announced state only: a live value (for example a
  watcher becoming qualified) is announced before a snapshot can show it.
- `DiffStatsService.fileListCurrency(id)` is a content-free reading (epochs
  and flags) of whether a read arriving now would reuse the cached file list:
  scanned at the current dirty epoch, under qualified watcher coverage the
  entry still has, with no scan running or held back by the minimum gap.
  It is not part of the event contract; tests wait on it rather than on the
  watcher's timing (flakes 2404 and 9854).
- Revisions advance on semantic changes. A same-count, different-path list is
  a new file-list revision; a new empty folder is a new tree revision; an edit
  that leaves path, status and line counts unchanged is neither. Open editors
  keep their own load-on-open behaviour — no content invalidation is implied.
- `freshness` is `current`, `stale` (last scan failed; the retained list is
  the last good one) or `failed` (no good result). `watched` says whether a
  qualified watcher covers the worktree *and* its Git metadata; clients keep
  polling when it is false (containers, watcher failure) or the peer is
  legacy/unsupported.
- The Files panel (`useFilesPanel` + `useWorktreeSnapshotRevisions`) hydrates
  this view with `createBoundedHydration` while open and re-reads a view when
  the announced revision is newer than the stamp of what it shows, or the
  owner generation or target lineage differs. A hidden document defers to the
  read coordinator's return reconcile. The 5 s coordinated poll remains; for a
  quiet watched worktree the backend answers it from valid watched state.
- Container states carry an optional `remote`:
  `{ state: not-required | current | stale | unknown, lastSuccessAt?,
  failure? }` from the container fetch policy (`containers/git-fetch.ts`).
  Container status scans read local refs only; a background fetch that moves
  `origin/<ref>` calls `invalidateBaseline`, so the rescan's file-list
  revision (if the list changed) is what tells clients to re-read. A fetch
  that changes only remote freshness republishes the state without advancing
  either revision. `stale` means the list is exact against the clone's refs,
  which may be behind the remote — never that the list is unusable.
- `comparisonRef` comes from `resolveComparisonRef(environmentBaselineCommit(env))`
  (`packages/protocol/src/diff-stats.ts`), shared by the backend and the
  renderer. The baseline is the creation commit until the branch takes in
  newer history from its target branch (a merge of, rebase onto or reset to
  a newer `origin/main`). A local scan then records the merge base as
  `diffBaseline` (`apps/backend/src/core/diff-baseline.ts`) and retargets.
  Otherwise those incoming commits would count as the environment's own
  work. A `diffBaseline` whose `createdFromCommit` no longer matches the
  environment is ignored, so recreated checkouts need no clean-up.
  It stops moving once the environment's PR is merged, because the
  target then holds the environment's own commits. Containers still measure
  from the creation commit.

### Native composer file index

An assigned or unassigned native composer starts a tree read only when the
user opens inline file mentions or chooses a workspace file from the
attachment menu. Those entry points share one in-flight read and one flattened
index for the same node scope and worktree path or container ID. Closing a tab
does not cancel a shared read. Each consumer clears its visible results when
the target changes, so a late result cannot supply paths to a different node
or workspace. Open File retains its own load-on-open behavior.

On opening the menu, an index checked less than three seconds ago can be
reused. After that, the next opening requests a fresh backend observation
with the last digest. An unchanged reply reuses the flattened index. A changed
reply replaces it, and a failed read shows Retry. The menu does not poll while
open. The renderer retains up to eight completed workspace indexes and allows
up to eight concurrent workspace reads per node scope. Each backend read uses
the existing 5,000-node tree cap.

To-do 8310 task 1 was completed and retired on 2026-11-18. In Chromium
against an isolated local gateway, the fixture worktree hit the 5,000-node cap.
The run activated both tabs without opening mentions, revisited the assigned
tab, and opened mentions in both tabs within the reuse window. The table counts
composer tree RPCs and decoded JSON response bytes, including the gateway
envelope. It excludes Files panel and Open File reads.

| Phase | Before (requests / bytes) | After (requests / bytes) |
| --- | ---: | ---: |
| Tab activation before any mention | 4 / 2,478,204 | 0 / 0 |
| First mention | 1 / 619,551 | 1 / 619,842 |
| Second mention | 1 / 619,551 | 0 / 0 |
| Total | 6 / 3,717,306 | 1 / 619,842 |

The first read includes the conditional response metadata. Reopening after
three seconds with no path changes sent one 292-byte response. A rename
between openings produced a new index with the current path. The focused
web tests assert that in-flight and warm tab reads share the same flattened
array and that an unchanged recheck reuses it.

## Coordinator view

The coordinator panel is invalidation-led, not event-folded: it subscribes to
scoped `coordinator` (and `config`) `resource-changed` events before
hydrating and re-reads through `get_project_coordinator_view`
(`apps/backend/src/core/coordinator/view-revisions.ts`), which answers the
`ViewSnapshotOutcome` contract above. `generation` is one backend lifetime;
`revision` changes whenever the digest of the captured snapshot changes and
comes from one process-wide counter, so it is never reused for another body.
It is an equality/ordering token, not an event sequence — clients do not
gap-detect it. Recovery rides `onViewSafetyCheck`, reconnect reconciliation
and a guarded focus probe; an older backend keeps a 60 s full poll. The panel
remembers that a backend lacks the view command per read-coordinator
connection generation, so a server switch within one mount probes the command
again. The project's Git status is a separate probe and is not part of this
view's freshness.

## Adopting the contract

For a new event-led view (the worktree snapshots above are a worked example):

1. Give the owner a `generation` and a contiguous `revision`, stamp every
   event, and return snapshots via a synchronous `{ entries, generation,
   revision }` capture. Advance the revision for any unannounced snapshot
   change. Keep announced state and snapshot content identical.
2. Parse conditional arguments with `parseViewSnapshotRequest` and answer with
   `resolveViewSnapshotOutcome`; per-target views answer `deleted` for a
   removed target and `reset` for a retarget.
3. Validate events and snapshots with `hasValidOptionalViewStamp` in the
   domain validators.
4. On the client, adapt reads with `readViewSnapshot(command, read, isSnapshot,
   toEntries)` and drive them with `createBoundedHydration`. Pass any user
   notification as the `notify` argument of `receive` and deduplicate it with
   its own bounded key.
5. Keep the existing polling for `legacy`/`unsupported` peers. A polling
   reduction may rely on this contract only after it cites the fault coverage
   below and adds rows for its own view.

Recovery fault coverage today:

- `apps/web/src/lib/bounded-hydration.test.ts`: event before subscription,
  event during a snapshot, repeated reconnects during a snapshot, a late older
  snapshot, duplicates, out-of-order gaps, generation reset, a lost final
  event, replay expiry, filtered stream cursors, deletion and recreation,
  buffer overflow, invalid payloads, snapshot timeouts, unsupported
  capability and transport switch;
- `apps/web/src/hooks/usePrMonitorService.test.tsx` and
  `useEnvironmentDiffStats.test.tsx`: the same at hook level, a revision gap
  turning into one conditional read, and PR transitions toasting once;
- `apps/web/src/lib/resource-sync.test.ts`: the safety-check cadence;
- `apps/backend/tests/view-revisions.test.ts` and
  `apps/backend/src/core/commands/state-sync.test.ts`: backend stamping and
  compact conditional reads.

## Freshness in the UI

Views keep showing the last data they received; freshness indicators say so
without implying a new measurement (stale data keeps its original
observation time). Texts live in `apps/web/src/lib/view-freshness.ts`.

- **Connection.** `apps/web/src/lib/transport-connectivity.ts` tracks each
  node separately. The command node follows its gateway stream (including
  Local desktop windows using the direct gateway) and, in Electron, the
  active connection in the connection list (a remote `reconnecting` or
  `unreachable`, or Local no longer available). Other nodes report through
  their own client: a lapsed or failed client, or (for browser and iOS
  leaves) a main stream whose raw state is `disconnected`, which keeps a
  dropped stream apart from a first connect. Any owner down pauses that
  node's automatic reads until recovery, when the coordinator reconciles
  once. After 4 s the banner warns about live updates on the machine on
  screen. `App` mounts it beside the shell, outside the command workspace's
  content host, which is hidden while another node's workspace is shown.
  The Local backend's own alert replaces it for this machine only. A
  background machine's outage stays with that machine. Browser `offline` is
  not an owner.
  A link that drops with no answer counts as down once its stream has been
  silent for 60 s, and a stream refused with `401` does not count at all (see
  [remote-gateway.md](remote-gateway.md#event-stream-reconnects)).
- **Host meters.** A disconnected event stream can coexist with working
  requests. An uncached read issued through `invokeInScope` during the outage
  that succeeds lets the same node's host meters and machine tiles poll at
  their usual cadence for 40 s after the answer. Further successful reads
  renew that window. A machine tile for a node shown in the window reads on
  that node's own scope, so it keeps its figure while that scope's reads
  succeed even when the command node reports its own route to the machine
  unavailable. Hidden scopes still pause and stale samples still show
  "—". A successful request never signals stream recovery.
- **Per view**, only failures specific to that view: `stale`, `degraded` and
  `unsupported` mark the View PR action (its tooltip adds the last successful
  check time) and the legacy diff badge (the change projection carries its
  own quality). The Files panel polls every 5 s, so its revision feed only
  speeds updates up: it shows `stale`/`degraded` as delayed announcements and
  says nothing for `unsupported`. `hydrating` is never shown, and a safety
  check that answers `unchanged` never leaves `current`, so neither flickers.
  The Coordinator toolbar shows `stale`, then `degraded`, while its background
  coordinator or repository read keeps failing (`readFailuresFreshnessNotice`).
  One failure is left to the read's own retry, and the line goes when a read
  succeeds.
- **Container remote freshness.** On the Changes tab, `remote.state` `stale`
  reads "Base may be behind remote": the changes are exact against the
  clone's refs, which may be behind; it never means the list is unusable.
  `unknown` reads "Base not fetched yet". `current` and `not-required` show
  nothing.

Coverage: `transport-connectivity.test.ts`, `view-freshness.test.ts`,
`ConnectionStatusBanner.test.tsx`, `worktreeSnapshotStore.test.ts`, the
freshness cases in `ActionBar.test.tsx`, `EnvironmentItem.test.tsx` and
`FilesPanel.test.tsx`, and the connection-state cases in
`web-gateway-reconnect.test.ts`.
