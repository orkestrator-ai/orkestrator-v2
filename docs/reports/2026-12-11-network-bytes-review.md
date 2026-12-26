# Network bytes review: where the app could send less

Date: 2026-12-11. Reviewed `main` at `69d101351`. A read-only review: no
product code was changed and nothing here is built yet.

Each finding has a ticket in
[`plans/network-bytes/`](../../plans/network-bytes/0000-index.md). The board's
"Finding to ticket" table maps every ID below to its file.

The question was where Orkestrator could put fewer bytes on a network without
losing function. "Network" is read widely: a remote browser or the iOS app
talking to a gateway, one node talking to another, the downloads a client or
host makes, requests to GitHub, npm and registries, and the bytes Orkestrator
adds to every request an agent sends to its model provider. The backend's
loopback traffic to bridges is included only briefly, because it crosses no
network.

## Contents

- [Summary](#summary)
- [Method and evidence labels](#method-and-evidence-labels)
- [Already settled, not proposed again](#already-settled-not-proposed-again)
- [T. Transcripts and the composer](#t-transcripts-and-the-composer)
- [W. Gateway transport](#w-gateway-transport)
- [P. Recurring reads and records](#p-recurring-reads-and-records)
- [F. Between nodes](#f-between-nodes)
- [V. Service previews](#v-service-previews)
- [A. What a client downloads](#a-what-a-client-downloads)
- [R. Releases, toolchains and the container image](#r-releases-toolchains-and-the-container-image)
- [X. GitHub, git and npm](#x-github-git-and-npm)
- [M. Bytes added to model requests](#m-bytes-added-to-model-requests)
- [B. Backend to bridge](#b-backend-to-bridge)
- [Suggested order](#suggested-order)
- [Recorded decisions these would reopen](#recorded-decisions-these-would-reopen)
- [Not done, needs live evidence](#not-done-needs-live-evidence)

## Summary

The transport is in good shape. Responses and event streams are compressed,
static files are precompressed and immutable, most reads are conditional, and
push replaced the fast polls. What is left is mostly of four kinds: a payload
that carries something nobody uses, a whole record resent when a small part
changed, a path added after a compression decision was made, and downloads
that repeat across launches or releases.

The twelve largest, by bytes on a real link and by how little they cost to fix:

| # | Finding | Rough size | Effort |
| --- | --- | --- | --- |
| 1 | [T-1](#t-1-a-pasted-images-preview-is-uploaded-and-echoed-on-every-draft-save) A pasted image's base64 preview is uploaded, stored and echoed back on every draft save (400 ms after each typing pause) | About 2 MB each way per pause for a 1.5 MB image (estimate) | Small |
| 2 | [W-1](#w-1-leaf-terminals-use-an-uncompressed-websocket) Leaf workspace terminals always use the WebSocket, which has no compression | 239 KiB against 19 KiB per build burst (measured in the repo) | Medium |
| 3 | [F-1](#f-1-the-leaf-hop-is-uncompressed-on-a-tailnet) Traffic from a leaf to its command node is fetched uncompressed whenever the leaf has a tailnet address | 396 KB against 40 KB for one transcript read (measured in the repo) | Small to medium |
| 4 | [P-1](#p-1-every-client-re-reads-a-running-pipelines-control-record-every-5-s) Every client re-reads a running pipeline's control record on each 5 s transcript checkpoint, on screen or not | 18 to 53 KB per read before compression, 12 or more a minute (computed) | Medium |
| 5 | [F-2](#f-2-node-summaries-are-re-read-whole) Node summaries: an unconditional read per leaf project every 60 s, carrying opening prompts and icons nobody uses; every change resends the whole node to every window | 165 KiB raw per 200-environment node, plus up to 256 KiB of icons (computed) | Small to medium |
| 6 | [A-1](#a-1-the-ios-app-downloads-the-whole-renderer-on-every-cold-launch) The iOS app keeps no cache, so every cold launch downloads the renderer again | About 3.8 MB per launch (computed from a build) | Medium, needs a security review |
| 7 | [A-2](#a-2-the-terminal-font-is-214-mb-of-which-91-is-icons) The terminal font is 2.14 MB, fetched at idle on every cold cache; 91 % of it is icon glyphs | About 1.9 MB per cold cache (estimate) | Medium |
| 8 | [R-1](#r-1-the-desktop-package-ships-source-maps-and-type-declarations) The desktop package ships 110 MB of source maps and type declarations | About 26 MB of a 268 MB update zip (measured) | Small |
| 9 | [M-1](#m-1-the-coordinator-rules-are-resent-in-every-turns-user-message) A main coordinator's fixed rules are resent inside every turn's user message and pile up in history | 8,952 B a turn, about 268 KB of history after 30 turns (measured) | Medium |
| 10 | [M-2](#m-2-tool-lists-for-providers-that-load-every-tool-up-front) Tool lists of 48 KB (worker) and 132 KB (coordinator) go out on every request for providers that do not defer tools; schema bounds alone are 7 to 19 KB of that | 7,034 and 18,983 B saved by lean schemas (measured) | Small for schemas |
| 11 | [P-2](#p-2-the-kanban-board-load-is-unconditional-and-carries-every-ticket-body) The Kanban board load is unconditional and carries every ticket body | 5.7 MB for the repository's own synthetic 761-ticket board (computed) | Medium |
| 12 | [R-2](#r-2-a-release-renames-chunks-whose-bytes-did-not-change) Each release renames renderer chunks whose bytes did not change | 185 KB to about 1 MB brotli per returning browser per release; 66 releases in 60 days (measured) | Medium |

## Method and evidence labels

Five parallel sub-reviews each read one area and reported with file and line
evidence: recurring reads, transcript delivery, federation and previews,
bridges and outbound requests and model-request payloads, and client
downloads. The gateway transport was read directly. One sub-review built the
renderer once to measure chunk sizes, and one ran harness workloads `j` and
`e`; both outputs were removed afterwards. No app, backend, bridge or profile
was started, no provider call was made, and no production data was read.

Each finding says how its size was obtained:

- **measured**: a figure the repository already records (a doc, a test pin,
  a harness) or one taken from a build or an in-process run during this review.
- **computed**: arithmetic or a size-only script over constants or synthetic
  data.
- **estimate**: reasoning from the code with no number behind it.

Each finding also carries **[checked]** when its code path was re-read for
this report after the sub-review reported it, or **[reported]** when it rests
on the sub-review alone. Sizes are uncompressed unless a coding is named.
Nothing was measured on a real link between two machines.

## Already settled, not proposed again

These came up and are done or decided. They are listed so nobody re-derives
them.

- Gzip on event streams and brotli or gzip on ordinary responses, both by
  default; the control listener never compresses
  ([remote-bandwidth.md](../development/remote-bandwidth.md)).
- Precompressed renderer files (brotli 11, gzip 9), `immutable` on hashed
  assets, `no-cache` plus `ETag` on `index.html`, tags compared before any
  fallback compression (`apps/backend/src/gateway-proxy.ts`).
- Push in place of the fast polls: a quiet native view costs 2,876 B a minute
  against 172,560 B before
  ([push-events.md](../architecture/push-events.md#measured-result)).
- Conditional reads for transcripts, session state, the Files panel, project
  and environment lists, pull request and reviewer views.
- Append and part-level transcript patches
  (`packages/protocol/src/native-agent-transcript-patch.ts`): patched bytes
  are 6 to 16 % of whole-message bytes in harness workload `j`.
- Tool output, diffs, settled reasoning and inline images deferred behind
  detail references.
- The bridge-to-backend transcript hop: gzipped, 1,574,907 B decoded against
  51,246 B on the wire for 40 reads, and a delta form was judged not worth a
  new wire format across five bridges
  ([native-transcripts.md](../architecture/native-transcripts.md)).
- The command node's client hop for relayed traffic, compressed once
  (`apps/backend/src/gateway-relay-encoding.ts`).
- The eight-slot streaming compressor ceiling, and SSE as the terminal
  transport for a browser on its own gateway.
- Whole-file base64 reads for images: tracked in
  [to-do 5800](../todo/cross-cutting/5800-file-read-streaming-leftovers.md)
  task 3, which waits on usage figures.
- Toolchain downloads (per tool, verified, resumed), differential desktop
  updates, the batched pull request monitor, the session title runner.

## T. Transcripts and the composer

### T-1 A pasted image's preview is uploaded and echoed on every draft save

**Status, 2026-12-12:** done in [1001](../../plans/network-bytes/1001-draft-saves-without-image-previews.md). Draft saves leave inline previews out and the save answers without the value.

**[checked]** Size: estimate.

- A pasted image is written to the environment once, then attached with
  `previewUrl: dataUrl`, the whole image as a base64 data URL
  (`apps/web/src/hooks/useNativeComposeBarPaste.ts:330-336`).
- The persisted draft is the attachment list as it stands
  (`apps/web/src/hooks/useNativeComposeDraftPersistence.ts:91-106`), and
  `previewUrl` is part of the persisted shape
  (`apps/web/src/lib/native-draft-attachments.ts:35-42`). Nothing strips it.
- Any change to text, mentions or attachments saves 400 ms later
  (`useNativeComposeDraftPersistence.ts:325-358`). The request body is not
  compressed.
- The backend stores the value and returns the whole record, value included
  (`apps/backend/src/core/storage/drafts.ts:299-325`).

So with a 1.5 MB screenshot attached, each typing pause uploads about 2 MB,
writes it to SQLite and downloads it again. Twenty pauses is about 80 MB on a
phone link.

**Change.** Keep data-URL previews out of the persisted value and rebuild the
preview from `path`, which is on disk and is what dispatch sends. Answer a
save with the revision and time only. The draft and its compare-and-set
revision do not change.

**Not verified.** Whether another window re-reads the draft on the
`compose-draft` announcement (a third copy), and what a restored draft should
show when the file has gone.

### T-2 Every turn end forces a whole transcript snapshot

**[checked]** Size: the live window, bounded at 100 rows and 512 KiB.

When the environment lists the session as unread, the next read sends
`forceSnapshot` and `freshSource` in place of the token it holds
(`apps/web/src/hooks/useNativeAgentSession.ts:2063-2070`, `:2151-2157`), and
only a `snapshot` answer acknowledges the badge (`:2196-2208`). Turn ends,
failures, goal stops and questions all mark a session unread, so each one
costs every viewing client a whole window it mostly holds already.

**Change.** Send `freshSource` with the known token and accept a fresh
`unchanged` or delta as the acknowledgement. **Not verified:** a tokened read
is answered from the backend's cache first
(`apps/backend/src/core/native-agent/progressive-transcript.ts:1640-1667`),
so the fresh-source form would have to wait for the provider read.

### T-3 to T-9

| ID | Finding | Where | Size | Change | Evidence |
| --- | --- | --- | --- | --- | --- |
| T-3 | A moved `historyReconciliationToken` re-reads every history page the tab holds, at most once per 30 s. A long sub-agent row moves it on every change | `useNativeAgentSession.ts:3867-3927`; [native-transcripts.md](../architecture/native-transcripts.md) | 1 to 8 MiB per 30 s per viewer during such a turn (estimate) | Name the omitted revised row ids (bounded) so the client re-reads those rows; overflow keeps today's walk | [reported] |
| T-4 | Each streaming read repeats identity, history epoch and cursor, title and window in the delta, and identity again in the unchanged state part. Under push a viewer makes 383 reads a minute | `progressive-transcript.ts:262-302`, `:1690-1695`; `packages/protocol/src/native-agent.ts:3008-3013`; [push-events.md](../architecture/push-events.md#deterministic-fixture) | 915,857 B a minute, about 2.4 KB a read (measured); about 1.0 to 1.2 KB of each read is repeat (computed) | A negotiated delta version that omits fields equal to the base, safe because a delta applies only on a matching base token | [checked] for the shape and the figures |
| T-5 | The automatic opening history page appears to repeat on each remount, one page deeper each time | `apps/web/src/components/native-agent/useAutoLoadEarlier.ts:82`, `:119-151` | Up to 200 rows and 1 MiB per remount, to the 8 MiB budget (estimate) | Record "opening page done" per session beside the retained history | [reported], inferred from code, not run |
| T-6 | Assistant prose travels as text parts and again as message `content`; patches append at both levels | `native-agent-transcript-patch.ts:227-238`, `:300-302`; `apps/web/src/components/chat/NativeMessage.tsx:517` | 737 B per 256 B append (measured, workload `j`); gzip removes most of the copy | Send a marker where `content` equals the joined text parts | [reported] |
| T-7 | `liveMessageIds` resends every id when one row joins | `progressive-transcript.ts:264-267` | About 3.1 KB (1.3 KB gzip) per model response in a full window (computed) | Send a splice checked against the base length | [reported] |
| T-8 | Session state has no delta, and a remount re-reads it whole | `native-agent.ts:3062`; `useNativeAgentSession.ts:2833-2839` | State size not measured | Field-level set and unset against the token's base | [reported]; the remount snapshot is a deliberate authority rule |
| T-9 | A pasted image is uploaded as base64 in an uncompressed body | `useNativeComposeBarPaste.ts:304-319` | A third more than the image, once per paste, up to 8 MiB | A binary upload route (see W-4) | [checked] |

## W. Gateway transport

### W-1 Leaf terminals use an uncompressed WebSocket

**[checked]** Size: measured in the repository, on one host.

- Every node client for a leaf workspace defaults to the terminal WebSocket
  (`apps/web/src/lib/node-scope/node-clients.ts:490`), and Electron main does
  the same for a desktop window
  ([remote-gateway.md](../architecture/remote-gateway.md#leaf-terminals-from-the-desktop)).
- The server sets no message compression
  (`apps/backend/src/terminal-websocket-server.ts:229-234`), and main's client
  negotiates no extension (`packages/protocol/src/node/preview-websocket.ts:12`).
- The same 4,000-line build burst is 239 KiB over the WebSocket and 19 KiB
  over gzip SSE, and on a 512 kbit/s link takes 3.9 s against 0.4 s
  ([remote-bandwidth.md](../development/remote-bandwidth.md#rerun-after-the-harness-corrections-2026-11-11)).

The decision not to compress the socket says "while it is opt-in". For leaves
it is no longer opt-in, and a leaf is the case most likely to be on a real
link.

**Change.** The six steps
[remote-bandwidth.md](../development/remote-bandwidth.md#if-the-websocket-becomes-the-terminal-transport)
already lists: `perMessageDeflate` above about 1 KiB, no context takeover,
compressor memory bounded with an uncompressed fallback, and an equivalent in
main's hand-written client. Output stays a hint over the terminal snapshot.
**Not verified:** Bun's per-socket zlib memory, which that doc also flags.

### W-2 to W-5

| ID | Finding | Where | Size | Change | Evidence |
| --- | --- | --- | --- | --- | --- |
| W-2 | The streaming compressor ceiling is 8 for the process. A browser holds two streams, and relayed and multiplexed node streams share the pool, so it fills sooner than the documented four browsers. A stream past it runs uncompressed for its whole life, and a quiet main stream can hold a slot while a busy terminal stream goes without | `apps/backend/src/gateway-support-core.ts:318`; `apps/backend/src/gateway-relay-encoding.ts:119-123` | 8 to 13 times more bytes on the stream that lost (measured ratios) | Give terminal and relayed streams priority, or lower per-context memory and raise the ceiling. The ceiling itself is a settled bound, so this needs a heap figure first | [checked] |
| W-3 | The gateway speaks HTTP/1.1 only and every command is its own POST, so each carries its headers in full. Opening a project fetches 124 chunks, a resync loads several snapshots, the Files panel sends N+2 requests a tick | `apps/backend/src/gateway-lifecycle.ts:235`; `apps/web/src/lib/native/node-transport.ts:1562-1571` | About 0.7 KiB per small invoke (measured, [remote-bandwidth.md](../development/remote-bandwidth.md)); behind Tailscale Serve the client hop is HTTP/2 and most of it goes | A batch invoke for bursts the client already issues together; merge micro-chunks (A-6) | [checked] for the transport; sizes from the doc |
| W-4 | Request bodies are never compressed, and binary payloads ride as base64 in JSON: node file transfer in 4 MiB chunks, annotation captures up to 8 MiB, pasted images | `apps/backend/src/core/nodes/node-file-transfer.ts:185-197`; `apps/web/src/lib/web-annotations/capture-commit.ts:252-271` | 104,287 B sent against 21,597 B gzipped for a 78 KiB source file (computed); 1.33 times for binary | Accept a gzip request body behind a hello capability, with the caps applied to decoded size, or a binary append command | [reported] |
| W-5 | An `unchanged` live-update answer is 889 B, under the 1,024 B compression floor, so it goes out as it is | `gateway-support-core.ts:309`; `packages/protocol/src/native-agent.ts:3008-3013` | 889 B against about 95 B minimal (computed) | Drop the echoed identity and tokens from `unchanged` (T-4) | [checked] for the floor and shape |

## P. Recurring reads and records

### P-1 Every client re-reads a running pipeline's control record every 5 s

**Status 2026-12-12:** done by [2001](../../plans/network-bytes/2001-workflow-record-reads-follow-what-changed.md). A control read names a control fingerprint; while only live fields moved (a checkpoint, a progress observation) the answer is those fields alone. Measured on a fixture, an idle client reads 8.8 KB a minute for a running stage instead of 315 KB, and 8.2 KB instead of 398 KB for a running review.

**[checked]** Size: computed from the repository's recorded record sizes.

- Every pipeline save announces `build-pipeline`
  (`apps/backend/src/core/storage/build-pipelines.ts:798`), and a running
  stage checkpoints its transcript every 5 s
  (`apps/backend/src/core/build-pipeline/service-helpers.ts:659`).
- Each client answers the announcement with `refreshPipeline`, whether or not
  that pipeline is on screen; only a hidden document defers
  (`apps/web/src/lib/workflow-resource-handlers.ts:137-140`).
- When the revision differs the handler returns the control record
  (`apps/backend/src/core/commands/registry-build.ts:331-343`). Records are
  122 to 212 KB with detail at 75 to 85 %
  ([build-pipeline-view.md](../architecture/build-pipeline-view.md)), so a
  control answer is 18 to 53 KB before compression.

That is 220 to 640 KB a minute per client for each running pipeline, mostly
to learn that a transcript moved.

**Change.** Name the cause on the announcement (a transcript checkpoint), so
a client not showing that transcript skips the read, or add a fingerprint for
the control section so an unchanged one answers `unchanged`. The revision
still arrives with the event and the five-minute manifest still finds a miss.
`get_multi_review_workflow` has the same shape with no detail split at all
(`apps/backend/src/core/commands/registry-reviews.ts:134-147`).

### P-2 The Kanban board load is unconditional and carries every ticket body

**Status 2026-12-12:** done by [2002](../../plans/network-bytes/2002-kanban-board-conditional-and-lighter.md). The board read sends the revision it holds (the backend already answered it) and asks for rows without bodies; a ticket is read whole when opened. Measured through the real store on the synthetic 761-ticket board: 11.7 MB raw before, 1.0 MB for a first load, 116 B unchanged.

**[reported]** Size: computed on the repository's synthetic profile.

`get_kanban_tasks` runs on mount, on resync and when several ticket changes
coalesce (`apps/web/src/stores/kanbanStore.ts:385-442`). It has no
known-revision form, and each row carries its body. The profile in
`apps/backend/scripts/lighter-lists-bytes.ts` is 761 tickets of about 7.5 KB:
5.7 MB a load.

**Change.** A `knownRevision` answer, as the project and environment lists
have, and rows without bodies, with the body read through the existing
one-ticket command. **Not verified:** which list views need bodies (search).

### P-3 to P-8

| ID | Finding | Where | Size | Change | Evidence |
| --- | --- | --- | --- | --- | --- |
| P-3 | Under push a viewer reads once per frame while a message streams, three times the old polling rate, and data saving does not touch this path | `useNativeAgentSession.ts:2927-2936`; `packages/protocol/src/push-events.ts:131` | 995,651 B a minute against 380,417 B (measured, fixture) | With data saving on, floor transcript-only frame reads at the existing 1 s; state and attention still read at once | [checked] for the figures |
| P-4 | Discovery has one token over four sections, so 1.1 KB of change resends 25 KB; a mount produced 13 answers and 127,260 B in 1.1 s, and a read is not joined with one in flight | `apps/backend/src/core/native-agent/progressive-discovery.ts:619-643`; [push-events.md](../architecture/push-events.md) | Measured in that doc | A token per section; join in-flight reads | [reported] |
| P-5 | The five-minute manifest check replays changes already applied and loads whole snapshots that handlers then ignore, because they ask again with a known revision | `apps/web/src/lib/resource-sync.ts:377`, `:406-476`, `:536-561`; `apps/web/src/lib/node-scope/prefetched-command-cache.ts:33-35` | One discarded 122 to 212 KB record per active pipeline per client every 5 min (computed) | Acknowledge every live-delivered revision as Kanban tickets are; make batch snapshots conditional | [reported] |
| P-6 | A tab click sends the base and the desired pane layout, gets the whole saved layout back, then re-reads it on its own echo | `apps/web/src/lib/pane-layout-persistence.ts:900-927`; `apps/web/src/lib/store-resource-sync.ts:378-412` | Four layout bodies a click, 0.3 to 0.6 KB per tab each (estimate) | A selection-only intent against a base revision; skip the echo read when the revision is the one just saved | [reported] |
| P-7 | The Files panel sends a tree read, a status read and one subtree request per expanded directory every 5 s, resending up to 1,000 expanded paths | `apps/web/src/hooks/useFilesPanel.ts:667-686`; `apps/web/src/lib/file-subtrees.ts:93-108` | 38.8 KiB and 43 invokes per 60 s (measured 2026-11-11) | One combined conditional request with a digest of the expanded set | [reported] |
| P-8 | Smaller: the agent info popover reads the full projection with messages; a config change triggers several unconditional `get_config` reads; a prompt queue change refetches every queue of the environment | `apps/web/src/components/layout/AgentInfoPopover.tsx:596-625`; `store-resource-sync.ts:229-248`, `:305-344` | Not measured | Narrower reads | [reported] |

**Status of the rows above:**

- P-8: **Status 2026-12-12:** done by [1012](../../plans/network-bytes/1012-narrower-small-reads.md): the agent information panel's open read asks for no transcript (`omitMessages`), config refreshes are single-flight with one trailing read, and a prompt-queue change names its queue so the renderer reads that queue alone.
- P-5: **Status 2026-12-12:** done by [2012](../../plans/network-bytes/2012-manifest-check-without-wasted-snapshots.md). Every handler that confirms a live read acknowledges it, conditional handlers get no prefetched snapshot, and the backend folds repeated journal entries; a caught-up client with a running pipeline loads no record on the check (145 KB a pipeline before, on the 2001 fixture).
- P-6: **Status 2026-12-12:** done by [2013](../../plans/network-bytes/2013-pane-layout-selection-intent.md). A tab click sends `apply_pane_layout_selection` (the selection against the held revision) and gets the revision alone back; the echo names the row's revision and is not read. 222 B a click against 6,003 B before for eight tabs.
- P-7: **Status 2026-12-12:** done by [2014](../../plans/network-bytes/2014-files-panel-one-request-per-tick.md). A tick on All files is one `get_files_panel_snapshot` request: the expanded set travels as a digest and the answer is `unchanged` against a digest of the parts the panel holds, or only the parts that differ. The bandwidth matrix's Files panel cell shows 12 panel requests per 60 s (3 with data saving), and the cell 20 invokes and 14.0 KiB including the idle view's own reads; a quiet tick is 238 B whatever the tree.

## F. Between nodes

### F-1 The leaf hop is uncompressed on a tailnet

**[checked]** Size: measured in commit `f5f7606ab`.

`isLocalNetworkHost` counts Tailscale's `100.64.0.0/10`, its IPv6 range and
`.ts.net` names as local (`apps/backend/src/core/nodes/node-relay.ts:212-255`),
and a local HTTPS route makes the command node ask the leaf for `identity` on
relayed requests (`node-relay.ts:289-291`), its own event subscriptions
(`node-event-stream.ts:112`) and multiplexed streams
(`node-event-multiplexer.ts:386`). A tailnet address is what two machines use
when they are *not* on one LAN, so that hop is often the internet or a relay.
A relayed transcript read is 396,097 B uncompressed against 39,955 B coded.

**Change.** Count only loopback, private, link-local and `.local` or `.lan`
addresses as local, or decide per link from the round-trip time the heartbeat
already measures. Better still, pass the leaf's coded bytes through without
decoding when the client accepts the same coding, which removes the command
node's decode and encode as well. This reopens the 2026-12-05 review's G-1
fix, which chose identity to save CPU.

### F-2 Node summaries are re-read whole

**[checked]** for the arguments, the unconditional answer and the cadence;
sizes computed on synthetic rows.

- Every 60 s per connected leaf the command node reads the project list and
  one `get_environment_snapshots` per project
  (`apps/backend/src/core/nodes/node-read-model.ts:117`).
- The summary form is never answered `unchanged`
  (`apps/backend/src/core/commands/registry-environments.ts:243-248`).
- It sends `{ includePrMonitorHealth: true }` only
  (`packages/protocol/src/node-summaries.ts:46`), without the
  `omitSettledInitialPrompt` the renderer's own list reads send
  (`apps/web/src/lib/backend/projects-environments.ts:118`). Each row
  therefore carries its opening prompt, which the command node discards.
- Project icons ride along on every read, up to 48 KiB each and 256 KiB a
  node (`apps/backend/src/core/nodes/project-summary-icons.ts:2`); base64
  image data barely compresses.
- On each `node-summary-changed` (at most once a second per node) every
  window re-reads every project and environment of that node
  (`apps/web/src/lib/portal/portal-store.ts:157-164`).

**Change.** Add `omitSettledInitialPrompt` to the summary arguments (one
line). Answer a digest of the enriched rows with `unchanged`. Send an icon
hash and fetch bytes only for an unknown hash. Name the changed project in
the event and accept `projectIds` on the read. The 60 s pass stays, so a
missed event is still found.

### F-3 and F-4

| ID | Finding | Where | Size | Change | Evidence |
| --- | --- | --- | --- | --- | --- |
| F-3 | Per leaf, idle: a full hello and a `list_controllers` every 30 s; ticket sync, Linear sync and a mail collect every 60 s; two event streams that both carry `resource-changed` | `apps/backend/src/core/nodes/node-link.ts:60`, `:693-738`; `node-coordination.ts:297-313`; `node-read-model.ts:98-104`; `node-event-relay.ts:95-99` | About 8 requests and 4 to 6 KiB a minute per leaf (estimate) | Fold the heartbeat into one request; slow the outbox polls while the stream is continuous; share one upstream subscription | [reported] |
| F-4 | Per window, per node: one `watch_node_events` renewal and one `get_system_usage` every 30 s | `apps/web/src/lib/federation/node-events.ts:211-218`; `apps/web/src/components/federation/useMachineCpu.ts:19` | About 3 KiB a minute per node per window (estimate) | Renew all leases in one call; one batched usage read | [reported] |

## V. Service previews

| ID | Finding | Where | Size | Change | Evidence |
| --- | --- | --- | --- | --- | --- |
| V-1 | The desktop preview tunnel is a raw TCP relay in binary mux frames; a dev server such as Vite compresses nothing, so every module crosses at full size | `apps/backend/src/preview-tunnel-mux-server.ts:214` | The repository's own built JavaScript deflates to 28.5 % per 32 KiB frame (computed); real dev modules not measured | A per-frame deflate flag, advertised in READY and used by a remote desktop only, with credit counted on decoded bytes | [reported] |
| V-2 | The private-origin preview proxy forwards identity bodies unchanged to web and iOS clients | `apps/backend/src/preview-http-proxy.ts:197-203` | Depends on the previewed app | Reuse the gateway path proxy's negotiated compression and derived weak validator | [reported]; two sentences in [browser-previews.md](../architecture/browser-previews.md) would change |
| V-3 | A proxied or relayed response with no declared length is never compressed | `apps/backend/src/gateway-proxy.ts:311-316`; `node-relay.ts:654-657` | Low volume | Streaming gzip within the existing slots | [reported]; described as intended |
| V-4 | On macOS the external forward takes a new port each time, so the browser cache (keyed by origin) starts cold on every re-open | `apps/desktop/electron/preview-external-forward.ts:155-173` | One cold page load per re-open | Try the last port first | [reported]; partly against a recorded decision |
| V-5 | A capture just uploaded is downloaded again by the window that staged it | `apps/web/src/lib/web-annotations/assets.ts:54-88` | One to two times the image | Seed the cache at commit | [reported] |

**Status of the rows above:**

- V-5: done 2026-12-12 in [1010](../../plans/network-bytes/1010-seed-annotation-asset-cache.md); the committing window seeds its asset cache with the bytes it staged.

## A. What a client downloads

Measured from one build of this commit: the startup closure is 6 requests
and 634,528 B of JavaScript with brotli (788,169 B gzip), plus 30,582 B of
CSS. Reaching the first project screen from a cold cache is about 1.26 MB
with brotli. The idle preload list adds about 0.42 MB of JavaScript and
2.14 MB of fonts. All JavaScript is 5.15 MB with brotli across 323 chunks.

### A-1 The iOS app downloads the whole renderer on every cold launch

**[checked]** Size: computed from the build above.

`apps/ios/OrkestratorMobile/Views/RemoteWebView.swift:19` sets
`websiteDataStore = .nonPersistent()`, so there is no disk cache and the
`immutable` headers do nothing between launches: about 3.8 MB each time. WebKit
also has no `navigator.connection`, so the idle preloads run on cellular
(`apps/web/src/lib/idle-preload.ts:63-72`).

**Change.** Let static assets persist while cookies and storage stay
ephemeral. The ephemeral session is a recorded decision in the iOS README, so
this needs a security review, and whether WebKit lets the two be separated
was not verified.

**Built 2026-12-26** ([3005](../../plans/network-bytes/3005-ios-persistent-asset-cache.md)),
except that an app ended within a second or two of loading its files requests
them again.
WebKit does not separate them well enough alone; see
[renderer security](../architecture/renderer-security.md#what-the-ios-app-keeps-between-launches).

### A-2 The terminal font is 2.14 MB, of which 91% is icons

**[checked]** for the declarations and file sizes; the subset sizes are
estimates.

`apps/web/src/index.css:95-109` declares two FiraCode Nerd Font faces of
1,068,980 and 1,073,488 B, and
`apps/web/src/components/layout/startup-preloads.ts:16-19` loads both at idle
on every cold cache, whether or not a terminal opens. Of 11,969 codepoints
10,402 are private-use icons, and they hold 91.7 % of the glyph bytes; the
outlines are the same in both weights.

**Change.** Split each face by `unicode-range` into a text file (100 to
150 KB each, estimate) and one icon file shared by both weights, loaded when
an icon glyph is first drawn; put `local("FiraCode Nerd Font")` first. **Not
verified:** xterm's cell measurement when an icon face arrives late.

**Status 2026-12-12: done** in [2020](../../plans/network-bytes/2020-split-terminal-font-text-and-icons.md):
text faces of 91,216 and 95,956 B load at idle, the 980,988 B icon file on
first use; xterm's grid is unchanged when it arrives.

### A-3 to A-8

| ID | Finding | Where | Size | Change | Evidence |
| --- | --- | --- | --- | --- | --- |
| A-3 | The Settings page is one 879 KB chunk, preloaded at idle | `startup-preloads.ts:41` | 188,404 B brotli; 246 KB used by nothing else (measured) | Split by section; preload the shell and the default section | [reported]; the preload is a recorded decision |
| A-4 | Opening any TypeScript or JavaScript file fetches Monaco's TypeScript worker although validation is off | `apps/web/src/components/terminal/MonacoFileEditor.tsx:31-43` | 1,042,009 B brotli, once per cache (measured) | Only if single-file completions are not wanted there: a product decision, not a free saving | [reported] |
| A-5 | Monaco's icon font is served uncompressed: `.ttf` is skipped by the precompressor and `font/ttf` is not a compressible type | `apps/web/scripts/precompress.ts:35-45`; `gateway-support-core.ts:1584-1598` | 153,228 B against 67,162 B brotli (measured) | Precompress `.ttf`; add the type | [checked] for the type list |
| A-6 | Lazy closures are over a hundred requests each; 231 of 323 chunks are under 10 KB, many of them single icons | Build output | 100 to 250 KB of header overhead on HTTP/1.1 after startup (estimate) | Merge micro-chunks into their importers | [reported] |
| A-7 | The highlight worker bundles all 18 grammars because no worker format is set | `apps/web/src/lib/chat/highlighter/highlight.worker.ts:22-39`; `apps/web/vite.config.ts` | 265,017 B brotli against 195,069 B without them (computed) | `worker: { format: "es" }`; check the content security policy | [reported] |
| A-8 | `orkestrator session transcript --follow` resends the whole 100-message window on every changed poll | `packages/cli/src/client/commands/session.ts:1235-1245` | 658 KB in 18 reads for about 75 KiB of new content ([public-cli.md](../architecture/public-cli.md)) | An after-cursor read, as `attention --follow` has. Done in [2024](../../plans/network-bytes/2024-cli-transcript-follow-after-cursor.md): the same minute now moves 107 KB both ways for 84 KB of new messages (measured) | [reported]; polling within budget is a recorded decision |

**Status 2026-12-12.** A-3 is done in
[2021](../../plans/network-bytes/2021-settings-page-split-by-section.md): the
idle Settings preload was 177,662 B brotli after 2021, from 498,633 B. It
measured 216,639 B across 10 requests after 2022 and 217,213 B across 11
requests after 3006.
A-6 is done in [2022](../../plans/network-bytes/2022-merge-micro-chunks.md):
48 of 141 chunks are under 10 KB, from 232 of 318, and the project screen
loads in 44 requests, from 124.
A-7 is done in [2023](../../plans/network-bytes/2023-highlight-worker-es-format.md):
the worker entry is 32,477 B brotli and fetches the engine and each grammar
on demand (190,389 B for entry and engine, from 265,017 B).
A-4 waits on the user in [3012](../../plans/network-bytes/3012-monaco-typescript-worker-on-demand.md):
the worker is 1,042,085 B brotli and gives completions, hover, the outline,
rename and formatting; the recommendation is to keep it.

A-5 is done 2026-12-12 in [1004](../../plans/network-bytes/1004-compress-ttf-static-files.md); `.ttf` and `.otf` are precompressed and compressible, so the codicon font is served as 67,162 B of brotli.

**A-9.** The hosted landing page (`apps/web-public`) shows a 512 px logo at
88 px and imports the renderer's whole stylesheet; it was not built, so no
size is given. **[reported]**

**Status 2026-12-12:** done by [2025](../../plans/network-bytes/2025-hosted-landing-page-assets.md). Measured before: a 325,428 B stylesheet (37,922 B brotli) and the 40,158 B logo. The landing and Releases pages now load a 36,999 B stylesheet (7,313 B brotli) and a 7,376 B 176 px WebP logo; the renderer's stylesheet loads only with the connect page. Not deployed: deploying the hosted site is the user's step.

## R. Releases, toolchains and the container image

### R-1 The desktop package ships source maps and type declarations

**Status, 2026-12-12:** done in [1003](../../plans/network-bytes/1003-desktop-package-without-maps-and-declarations.md). Third-party maps and declarations are filtered out of the package (66.5 MB raw in a Linux packaged-test build); Bun does read `backend/main.js.map` for stack traces, so it stays.

**[checked]** for the backend build option; the sizes were measured by a
sub-review in the installed 2.40.2-beta app.

| Files | Raw | Compressed (gzip 6) |
| --- | --- | --- |
| `backend/main.js.map` (`apps/backend/scripts/build.ts:15`, `sourcemap: "external"`) | 47.5 MB | 11.3 MB |
| 4,896 third-party `.map` files in the Pi and Cursor bridges | 34.5 MB | 8.1 MB |
| 12,400 `.d.ts`, `.d.mts` and `.d.cts` files | 28.7 MB | 7.0 MB |

That is about 26 MB of the 267.6 MB macOS update zip. The backend map changes
with every backend edit, so its 11 MB is fetched on every update even when
the differential download works.

**Change.** Exclude declarations and third-party maps in the `extraResources`
filters or in `bridges/pi-bridge/scripts/vendor.ts`. Publish the backend map
as a release asset. **Not verified:** whether Bun reads that map to remap
stack traces in logs and bug reports; if it does, the map has to stay or be
fetched on demand.

### R-2 A release renames chunks whose bytes did not change

**[reported]** Size: measured between 2.40.2-beta and this commit.

83 chunks (1,067,692 B brotli) were identical except for the hashed names
they import. `startup-app` holds the version string and changes every
release; `startup-shared`, `startup-vendor` and Monaco's `editor.api`
(550,975 B) and `vs` (254,778 B) each import something from it, so their
names change too. There were 66 release bumps in 60 days, and the hosted
client churns on every merge.

**Change.** Put the boot closure's third-party modules and the preload helper
in a chunk with no first-party code, and give the lazy libraries (xterm,
Tiptap, xyflow) groups that import only vendor chunks. It adds one startup
request, which trades against the round-trip goal in
`apps/web/vite-plugin-startup-chunks.ts`.

**Status 2026-12-12: done** in [3006](../../plans/network-bytes/3006-stable-chunk-names-across-releases.md):
the version moved into `index.html`, so a version-only release renames no
chunk (133 chunks, 2,810,210 B brotli before). A first-party startup change
renames no third-party chunk. Startup is seven script chunks.

### R-3 to R-6

| ID | Finding | Where | Size | Change | Evidence |
| --- | --- | --- | --- | --- | --- |
| R-3 | In the container image Claude is the first CLI layer and Chromium sits above the CLIs, so every CLI pin change re-pulls Chromium and everything above it | `docker/Dockerfile:230`, `:367-376` | A few hundred MB per bump per host (estimate); first pull is 1.50 GB | Move Playwright, Starship and mise above the CLI block; order CLIs rarest change first. Measure with `scripts/docker-image-layers.ts` first. Done in [2026](../../plans/network-bytes/2026-container-image-layer-order.md): a Claude bump re-pulled 3.38 GB uncompressed (the shared ARG block rebuilt every CLI and Chromium) and now 1.61 GB (measured) | [reported] |
| R-4 | Grok is the only uncompressed toolchain download | `packages/toolchain/src/manifest.ts:576` | 192 MB on darwin-arm64, about 100 MB saved (estimate) | Fetch a compressed asset if the vendor publishes one (not verified). Done in [2027](../../plans/network-bytes/2027-compressed-grok-download.md): the vendor publishes `.gz` beside each binary, 78 MB on darwin-arm64 | [reported] |
| R-5 | Installers carry the `.br` and `.gz` siblings of the web client | `package.json` `build.extraResources` | About 11.9 MB beside 27.8 MB of originals | Generate them on the host at first start. Dropping them outright would cost remote browsers 133 KB more per cold start (767 KB against 635 KB), so do not. Built in [2028](../../plans/network-bytes/2028-generate-precompressed-siblings-on-host.md) (blocked only on a timing run on the slowest host): the package drops 11.8 MB and the host generates identical siblings on first remote use | [reported] |
| R-6 | 55 Electron locale directories ship because `electronLanguages` is unset | `electron-builder.release.config.ts` | 8.9 MB raw, full downloads only | Set the languages shipped | [reported] |

**Status of the rows above:**

- R-6: done 2026-12-12 in [1011](../../plans/network-bytes/1011-electron-languages.md); `electronLanguages: ["en"]` keeps two of 55 locale files (7.8 MB less on Linux).

## X. GitHub, git and npm

| ID | Finding | Where | Size | Change | Evidence |
| --- | --- | --- | --- | --- | --- |
| X-1 | The pull request batch selects up to 100 check contexts for every pull request on every 20 s query, though the rollup is used at most once per 60 s | `apps/backend/src/core/commands/pr-monitor-batch.ts:129-141` | About 45 KB per query for 10 pull requests with 30 checks (estimate) | Select contexts only for members due a rollup. Done in [1005](../../plans/network-bytes/1005-pr-batch-contexts-only-when-due.md) | [checked] for the query |
| X-2 | The background fetch has no `--no-tags` and runs every 5 min per project home with no client connected | `apps/backend/src/core/git/background-fetch.ts:52-54` | 70 to 110 B per tag per fetch (estimate) | Add `--no-tags`; a longer interval for scans nobody asked for. `--no-tags` done in [1006](../../plans/network-bytes/1006-background-fetch-without-tags.md); the interval kept | [checked] for the arguments; tag following shown with a Git 2.56 fixture in 1006 |
| X-3 | The watched pull request sweep makes four REST reads per watched pull request every 2 min even when notices are off, and its 200-entry ETag cache evicts above about 50 watches | `apps/backend/src/core/coordinator/pr-watches.ts:61-63`, `:339-347` | 304s while the cache holds | Skip the sweep while notices are off; size the cache to the watch. Done in [1014](../../plans/network-bytes/1014-watched-pr-sweep-only-when-notifying.md) | [reported]; confirmed on re-check, eviction at 60 watches shown by a test in 1014 |
| X-4 | One `gh pr list` every 5 min for each merged or closed environment, for as long as it exists | `apps/backend/src/core/git/pr-monitor-policy.ts:106` | About 2.6 MB a day each with the TLS handshake (estimate) | One aliased query per host, or lengthen with age. Both done in [2029](../../plans/network-bytes/2029-terminal-pr-discovery-batched.md) for local environments: 120 `gh pr list` an hour for ten merged environments became 6 queries in the second hour and 1 to 2 from the fourth | [reported]; confirmed on re-check, counts from the monitor harness in 2029 |
| X-5 | Environment naming runs a full `codex exec` without the lean flags the title runner uses | `apps/backend/src/core/commands/agent-support.ts:637-654` | 15 to 40 KB of request against about 2 KB (estimate) | Reuse the title runner's arguments. Done in [1008](../../plans/network-bytes/1008-lean-environment-naming-run.md) | [reported]; confirmed on re-check |
| X-6 | Smaller: the standalone update check fetches the whole abbreviated packument every 6 h; `api.github.com/meta` refreshes hourly with no ETag though the consumer accepts 24 h; a standalone update downloads its dependency closure twice | `apps/backend/src/host-standalone-updater.ts:93-96`; `apps/backend/src/core/git/github-ranges-cache.ts:51`; `packages/protocol/src/node/standalone-service.ts:368-421` | Small | Conditional requests. Done in [1009](../../plans/network-bytes/1009-conditional-small-outbound-reads.md): the dist-tags route, an `If-None-Match` ranges refresh and one shared cache when the lockfiles agree | [reported]; confirmed on re-check |

## M. Bytes added to model requests

These are network bytes and paid tokens. Sizes were measured by building each
MCP server in process and summing the JSON a provider receives; the
coordinator figure agrees with the repository's own pin of 96 tools and
129,257 B (`apps/backend/src/core/control-mcp/coordinator-schema-size.test.ts`).

| Item | Bytes | About tokens |
| --- | --- | --- |
| Worker tab tool list, 42 tools | 48,093 | 12,000 |
| Tab inside a build pipeline, 47 tools | 58,700 | 14,700 |
| Main coordinator tool list, 96 tools | 131,898 | 33,000 |
| Main coordinator context block, every turn | 8,952 | 2,240 |
| General system instructions | 6,083 | 1,520 |
| Cursor per-prompt frame | 6,152 | 1,540 |
| This repository's `AGENTS.md`, per session | 141,610 | 35,400 |

### M-1 The coordinator rules are resent in every turn's user message

**[checked]** `apps/backend/src/core/native-agent/service.ts:1436-1456`
builds the context and prefixes it to every prompt, mail wakes included. All
but 213 of its 8,952 B are fixed rules. Because the block is in the user
message it accumulates: after 30 turns the history holds about 268 KB of
repeated rules, resent on every later request until compaction.

**Change.** Send the fixed rules once through the provider's system channel
and keep only project, branch, commit and "Waiting on" per turn; resend after
a compaction or a new agent. [coordinator.md](../architecture/coordinator.md)
accepts the per-turn cost and relies on the "Waiting on" line surviving
compaction, so this needs the live coordinator suite.

### M-2 Tool lists for providers that load every tool up front

**[reported]**, with the coordinator size **[checked]** against the test pin.
Claude defers the Orkestrator tools and fetches schemas on demand. Whether
Codex, OpenCode, Cursor, Pi or Grok defer anything was not verified; where
they do not, the whole list goes out on every request.

**Change.** Drop `$schema`, `minLength`, `maxLength`, `minItems` and
`maxItems` from published schemas, as `lean-schema.ts` already does for
voice: 18,983 B off the coordinator list and 7,034 B off the worker list
(measured). The backend validates arguments either way. Done in
[1007](../../plans/network-bytes/1007-lean-tool-schemas.md) (2026-12-12): the
coordinator list went from 129,269 to 110,286 B. For providers that
load everything, put rarely used groups (credentials 5,227 B, annotations
3,824 B, schedules 3,794 B) behind the existing find, describe and run
pattern (`apps/backend/src/core/control-mcp/gateway.ts`).

### M-3 to M-6

| ID | Finding | Where | Size | Change | Evidence |
| --- | --- | --- | --- | --- | --- |
| M-3 | Cursor gets the general instructions appended to every prompt | `bridges/cursor-bridge/src/prompt.ts:117-133` | 6,152 B a prompt, accumulating | Once per agent id, and again after a new agent | [reported]; deliberate today because a failed resume creates a new agent silently |
| M-4 | Artifact guidance is sent three times: system instructions, MCP instructions, and the `payload` description of two tools | `packages/protocol/src/agent-system-instructions.ts`; `apps/backend/src/core/agent-tools.ts:1031-1044` | About 3 KB a request | Keep the shapes in one place | [reported]; needs a live check |
| M-5 | Shared sub-schemas are published twice (artifact draft 2,020 B, ticket sections 1,951 B) | `agent-tools.ts:1028-1130` | About 4 KB | `update_*` takes a patch | [reported] |
| M-6 | A goal iteration resends the objective and 947 B of boilerplate, up to 100 times | `packages/protocol/src/native-agent-goal.ts:736-779` | Small | Send the goal id and changed fields after the first | [reported]; the carrier is also what survives compaction |

`AGENTS.md` is injected whole, up to 256 KiB, for sessions that do not load
it themselves. Nothing lossless shortens that except a shorter file.

## B. Backend to bridge

Every bridge and OpenCode connection is `http://127.0.0.1:<port>`, container
bridges included, so none of this crosses a network. It is listed for the
request counts.

| ID | Finding | Where | Change | Evidence |
| --- | --- | --- | --- | --- |
| B-1 | Each activity sweep read is followed by a `GET /change-evidence` that normally returns an empty page | `apps/backend/src/core/native-agent/launch-activity-reconciler.ts:1122`; `apps/backend/src/core/http-bridge/change-evidence.ts:52-60` | Carry the spool's epoch and cursor in the activity answer and pull only when they move. Done in [2033](../../plans/network-bytes/2033-change-evidence-pulled-when-it-moves.md): an idle sweep costs one bridge request instead of two | [reported]; confirmed on re-check, request count shown by a test in 2033 |
| B-2 | Cursor, Pi, Grok and Antigravity never back off when idle although they serve the observe stream | `apps/backend/src/core/native-agent/observation.ts:186-234` | Qualify them while the stream is live. Done in [2034](../../plans/network-bytes/2034-idle-backoff-for-every-observed-bridge.md): an idle group of each is read every 4 s instead of every 2 s while its stream is live | [reported]; confirmed on re-check, rate shown per platform by a test in 2034 |
| B-3 | Discovery sections are re-read from the bridge every 30 s with no revision; the state snapshot already carries `commandRevision` | `apps/backend/src/core/native-agent/progressive-discovery.ts:255-276`; `apps/backend/src/core/http-bridge/catalog.ts:90-95` | Skip the commands read while the revision holds. Done in [2035](../../plans/network-bytes/2035-discovery-reads-follow-command-revision.md) for the catalogues whose bridge says its revision covers every change (`freshness: "push"`: Grok, Antigravity) and for `unsupported` ones (Cursor): 60 reads in 30 idle minutes became 3. Claude, Codex and Pi declare `freshness: "ttl"` (disk edits found only by reading) and keep the 30 s floor | [reported]; partly confirmed: the snapshot carries `commandRevision`, but three bridges declare it incomplete |
| B-4 | Gzip is requested on every bridge fetch, all of it loopback | `apps/backend/src/core/http-bridge/transport.ts:465` | Ask host bridges for identity; measure the Docker Desktop hop first. Host bridges ask for identity in [1013](../../plans/network-bytes/1013-identity-for-host-bridges.md); container bridges keep gzip until the Docker Desktop hop is measured | [reported]; confirmed on re-check, loopback cost measured in 1013 |
| B-5 | Each agent MCP `tools/list` rebuilds the server and returns 53,448 B uncompressed | `apps/backend/src/core/agent-tools.ts:1890-1927` | Cache per scope; tracked for CPU in [to-do 0741](../todo/cross-cutting/0741-backend-responsiveness-under-load.md). Done in [2036](../../plans/network-bytes/2036-tools-list-cached-per-scope.md): a lone `tools/list` on the general server is answered from a bounded per-scope cache without a rebuild (2.6 ms of CPU became 0.9 ms in a test process). The response is the same size | [reported]; confirmed on re-check, rebuild-free repeat shown by a test in 2036 |

## Suggested order

1. **Small and plain** (no new protocol): T-1, the one-line
   `omitSettledInitialPrompt` in F-2, R-1's package filters, A-5, X-1, X-2,
   and lean schemas in M-2.
2. **Reopen a recorded decision with the figures above**: W-1 and F-1. Both
   are compression choices made before, or without weighing, a real link
   between two machines.
3. **Conditional or narrower reads**: P-1, P-2, the rest of F-2, T-2, P-4,
   P-5.
4. **Downloads**: A-2, R-2, A-1, R-3.
5. **Model requests**: M-1, then the provider-specific half of M-2, each with
   a live check of model behaviour.

The repository's own rule applies to the structural ones: a new wire form or
transport gets a baseline first
([efficiency-harness.md](../development/efficiency-harness.md#rules-for-efficiency-changes)).

## Recorded decisions these would reopen

| Finding | Decision on record |
| --- | --- |
| W-1 | "No `permessage-deflate` for the terminal WebSocket while it is opt-in" ([remote-bandwidth.md](../development/remote-bandwidth.md)) |
| F-1 | The relay asks a LAN or tailnet leaf for `identity` ([remote-gateway.md](../architecture/remote-gateway.md#compression-and-terminal-transport)) |
| P-3, T-4 | Push frames are change signals, not data, and a viewer reads up to once per frame ([push-events.md](../architecture/push-events.md), D4 and D6); data saving "is kept as it is" |
| A-1 | The iOS web session is ephemeral (`apps/ios/README.md`); changed by 3005 on 2026-12-26 for the app's own static files |
| A-3 | Settings is preloaded because its shortcuts give no warning (`startup-preloads.ts`) |
| A-8 | CLI follow polling is within budget, so no push follow ([public-cli.md](../architecture/public-cli.md)) |
| V-4 | macOS always uses an OS-assigned port ([browser-previews.md](../architecture/browser-previews.md)) |
| M-1 | The coordinator context is paid on every turn ([coordinator.md](../architecture/coordinator.md)) |
| M-3 | Cursor's frame carries the instructions on every prompt (`bridges/cursor-bridge/src/prompt.ts`) |

## Not done, needs live evidence

- Nothing was measured between two real machines. Every ratio for W-1, F-1
  and V-1 comes from one host or from synthetic data.
- No finding has a real-usage frequency. The gateway already keeps
  per-command request and response bytes in `/__orkestrator/metrics`; reading
  that on a working profile for a few days would rank P-1 to P-8 properly.
- Compressed sizes were not taken for P-1, P-2, P-5, T-4, T-6 and T-7; their
  figures are before compression, and the gateway compresses those answers.
- T-5 is inferred from code and was not run. T-1's magnitude is an estimate;
  its mechanism was read end to end.
- M-2's provider half rests on an unverified point: which providers load the
  whole tool list on every request.
- Linux AppImage contents, the hosted client's bundle and real container
  layer sizes were not measured.
- Not reviewed: initialization logs, the design controller, the connection
  switcher's probe, scheduled-job payloads and voice.
- None of these findings is built. Each has a ticket in
  [`plans/network-bytes/`](../../plans/network-bytes/0000-index.md), written
  2026-12-11; none has a to-do under `docs/todo/`.
