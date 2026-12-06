---
id: 2009
title: "Multi-machine: relay compression, node summaries and renderer projections"
phase: 2
plan: "G-1, G-3, G-6, G-11, R-4, R-7"
status: done
depends_on: []
blocked_by: ""
owner: "Claude (build pipeline worker)"
branch: "efficiency-relay-projections-18942fbe8318-r1"
pr: "#2643"
updated: 2026-12-06
---

# 2009 · Multi-machine: relay compression, node summaries and renderer projections

- **Report:** [G. Gateway and transport](../../docs/reports/2026-12-05-efficiency.md#g-gateway-and-transport) (G-1, G-3, G-6, G-11), [R. Renderer state and shell re-renders](../../docs/reports/2026-12-05-efficiency.md#r-renderer-state-and-shell-re-renders) (R-4, R-7)
- **Depends on:** none
- **Blocks:** [2010](2010-shell-federation-selectors.md) (it uses this item's selector hooks)
- **Parallel with:** everything
- **Size:** M
- **Area:** backend `core/nodes`, `apps/web` federation and portal. Read [`docs/architecture/federation.md`](../../docs/architecture/federation.md) and [`docs/architecture/command-nodes.md`](../../docs/architecture/command-nodes.md) first.

## Goal

A client that reaches a leaf through a command node gets compressed
responses, and one change on one node does not make the command node or the
renderer re-read or recompute every node. These costs exist only with more
than one machine.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| G-1 | Relayed traffic reaches the client uncompressed after the leaf paid to compress it: the client's `accept-encoding` is forwarded, `fetch` decodes the leaf's body, `content-encoding` is dropped, and the decoded stream is piped to the client. Relay paths are routed before any handler that compresses. Covers relayed invoke responses, loopback-proxy responses, SSE frames and the multiplexed leaf stream. | `apps/backend/src/core/nodes/node-relay.ts:45-73`, `:172-199`; `nodes/node-event-multiplexer.ts:165-179`, `:243`, `:353-366`; `apps/backend/src/gateway-auth.ts:365-381` | re-checked | High for relayed remote clients |
| G-3 | One mail change on a leaf makes the command node re-read every project (one invoke each) and stringify the whole node summary twice; the mail store announces `"agent-mail-summary", "all"`. | `nodes/node-read-model.ts:164-172`, `:566-618`, `:668-686`, `:697-740`, `:815-818` | traced | Medium |
| G-6 | A relayed invoke body (up to 48 MiB) is fully parsed and copied to read `command`. | `nodes/node-relay.ts:75`, `:117-127`, `:153-175` | traced | Low–Medium |
| G-11 | Relayed federation events are parsed on arrival and re-stringified for the ring. | `nodes/node-event-relay.ts:327-328`; `apps/backend/src/gateway-event-replay.ts:73-75` | traced | Low |
| R-4 | The portal store refetches every node and re-renders all 43 `useFederation()` consumers on each node change, though the event names the node and the command accepts `nodeIds`. | `apps/web/src/lib/portal/portal-store.ts:65`, `:116-128`, `:151-157`, `:175-202`, `:217`, `:225`; `components/federation/FederationProvider.tsx:59`, `:88-109` | traced | Medium |
| R-7 | `useMachineViews` recomputes the same O(environments) projection in at least five always-mounted callers. | `components/federation/useMachineViews.ts:100-143`, `:162-209`, `:222-235`, `:270-282` | traced | Medium |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** With two `dev:test` profiles on one host (a command node and a leaf), record the response bytes on the client side of a relayed transcript read and a relayed event stream, before changing anything. Done as the two boxes below; see Notes, "Checklist wording changes".
  - [x] **Transcript baseline.** Run a real relayed transcript read against the pinned before and after commits using the same deterministic transcript. Record identity and compressed wire bytes and check that the decoded responses match.
  - [x] **Initial measurements.** Record the client-hop bytes for a relayed event stream and a transcript-sized file read on two `dev:test` profiles. The file read is a surrogate for the transcript workload.
- [x] **G-1, buffered responses.** Compress on the command-node-to-client hop with `prepareCompressedBody`, honouring the client's `accept-encoding`.
- [x] **G-1, streams.** Wrap relayed SSE in the gzip writer with a sync flush per frame, inside the existing 8-slot streaming gzip limit; a stream that cannot get a slot goes out as identity.
- [x] **G-1, leaf hop.** Send `accept-encoding: identity` to the leaf when that hop is a LAN or tailnet address, so the leaf does not compress bytes the command node immediately decodes. See Decisions.
- [ ] ~~**G-6.** Read `command` with the bounded prefix extraction the multiplexer already has, and forward the body bytes without a parse and copy.~~ Struck 2026-12-06; see Notes, "Checklist wording changes".
- [x] **G-6, as revised.** Validate the full invoke before applying the command allowlist, then forward its bytes without a copy.
- [x] **G-11.** Splice the raw payload text into the wrapper for the ring where the event is forwarded unchanged.
- [x] **G-3.** Carry the project (or environment) in the mail announcement, or do one batched read; keep a per-project fingerprint so an unchanged project is not re-serialised.
- [ ] ~~**R-4.** Read only the node the event names (`nodeIds`), keep the previous object for a node whose content is equal, and split the federation context so a consumer of one slice does not re-render for another.~~ Struck 2026-12-06; split into the box below and item [2010](2010-shell-federation-selectors.md). See Notes, "Checklist wording changes".
- [x] **R-4, as revised.** Read only the node the event names (`nodeIds`), keep the previous object for a node whose content is equal, and split the federation context into a scope and selector hooks, moving every consumer outside item 1004's files onto them so a consumer of one slice does not re-render for another. The three consumers in item 1004's files move in [2010](2010-shell-federation-selectors.md).
- [x] **R-7.** Compute machine views once, in the provider or a derived store, and let the five callers select from it.

## Tests

- [x] A relayed JSON response over the compression threshold carries `content-encoding: gzip` (or `br`) when the client asked for it, and the bytes decode to the leaf's body; a client that sent `identity` gets identity.
- [x] A relayed SSE stream delivers each frame without waiting for a later one (flush per frame), compressed.
- [x] The response never carries a `content-encoding` that does not match its bytes, including on error and on a truncated leaf response.
- [x] A relayed invoke with a large body reaches the leaf byte-identical, and a malformed or oversized body is refused as before.
- [x] One mail change for one project issues one project read on the command node, and an unchanged project's summary is not re-serialised.
- [x] A node event for node A issues a read for A only, and components that read node B do not re-render.
- [x] `useMachineViews` computes once per input change with five consumers mounted.

## Invariants to keep

- Never forward a `content-encoding` header that does not describe the bytes sent.
- Never compress a response the client did not ask for.
- Every relay buffer keeps its byte bound (the 48 MiB invoke limit, the streaming gzip slots).
- Relay authentication and grant checks run before body handling. The command node rejects malformed invoke JSON before contacting the leaf.
- Live events are incremental over snapshots: a per-node read must still reconcile after a missed event or a reconnect.
- One presentation for both paths: projects and environments are listed the same way local and remote ([federation.md](../../docs/architecture/federation.md#one-presentation-for-both-paths)).
- Per-node state lives in node scopes; do not add a window store for it.

## Decisions

1. **G-1, what the leaf hop sends.**
   - `identity` on the leaf hop when it is a LAN or tailnet address, compressed on the client hop (recommended): the leaf stops paying for compression that is thrown away.
   - Pass the leaf's compressed bytes through untouched: least CPU. Con: `fetch` decodes by default, so this needs a raw-body path, and the leaf's encoding must match what the client accepts.
   - Compress on the client hop only and leave the leaf hop as is: smallest change. Con: the leaf still compresses for nothing.
2. **R-4, splitting the context.**
   - Selector hooks over a store, with the provider only supplying the scope (recommended): consumers re-render on their slice.
   - Several contexts: no store change. Con: 43 consumers to sort into the right context.

## Done when

- [x] Relayed responses and streams are compressed on the client hop, with before and after byte counts from the two-profile setup in Notes.
- [x] One node's change causes one node's read.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. Use two
`dev:test` profiles on one host for the relay path. Review preparation runs
`mise run test`.

## Needs live evidence or user approval

- Relay compression observed between two real machines over a WAN link needs two machines and is the user's to run. The two-profile proof on one host is the agent-side evidence; say so in the pull request.

## Notes

### Drift (re-opened on `cd59fada5`, 2026-12-06)

Every cited site was where the report put it, except
`FederationProvider.tsx`: the whole-state `useStore` was at `:58` (cited
`:59`) and the context value at `:87-108` (cited `:88-109`). The relayed
invoke parse (G-6) was at `node-relay.ts:156`, inside the cited `:153-175`.
No finding was wrong or already fixed, so no box is struck for drift
(the G-6 and R-4 strikes are under "Checklist wording changes").

### Measurements (two `dev:test` profiles on one host)

`scripts/efficiency/relay-bytes.ts --command <command-profile> --leaf <leaf-profile> --events 40`.
Each profile ran headless with `--fixture --no-agent-credentials
--no-host-seed --agent-platforms pi` and
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The leaf was attached over a
loopback `https` route, so the leaf hop asked for `identity` after the
change. The client sent `accept-encoding: gzip, br`; bytes are what arrived
on the client socket.

Both builds used the same harness on 2026-12-06 at 02:25 UTC. The before
profiles (`eff2009-old-cmd-4e4cb803`, `eff2009-old-leaf-4e4cb803`) ran
the pinned commit `cd59fada5`. The after profiles
(`eff2009-fix-cmd-4e4cb803`, `eff2009-fix-leaf-4e4cb803`) ran the
review fixes over `deecdf529`.

| Path | Before | After |
| --- | --- | --- |
| Relayed `read_local_file` of a 102,172-byte Markdown file (surrogate) | 102,172 identity | 37,914 `br` (−63%) |
| Relayed `/__orkestrator/events`, 40 distinct delivered project updates | 7,043 identity | 932 gzip (−87%) |
| Multiplexed `/__orkestrator/nodes/events`, 40 distinct delivered project updates | 8,785 identity | 1,053 gzip (−88%) |

The totals include stream setup frames. The gzip streams decoded to 7,020
and 8,785 bytes respectively. The harness counts distinct delivered project
updates and rejects incomplete samples.

### Transcript baseline (two `dev:test` profiles, 2026-12-06)

`scripts/efficiency/relay-transcript-bytes.ts`. Profiles `r2009t-cmd` and
`r2009t-leaf`, started headless with `--fixture --no-agent-credentials
--no-host-seed --agent-platforms pi` and
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off`; the leaf attached over a loopback
`https` route.

- *Transcript.* `seed` ran once, on the after build. It pointed the leaf
  profile's own Pi `models.json` at a loopback chat-completions model (no
  login, nothing billed) and sent eight prompts to one native Pi session in a
  local environment. Each answer is 24,000 characters of a fixed slice of
  `docs/reports/2026-12-05-efficiency.md`, chosen by the prompt's marker, so
  the same seed writes the same conversation.
- *Read.* `measure` reads that session as a tab does on open
  (`get_native_agent_transcript_update`, default live window, snapshot): from
  the leaf directly with `identity`, and through the command node's relay with
  `gzip, br` and with `identity`. Bytes are what arrived on the client socket.
- *Before and after.* The after read ran on `fce09b5c4`. Both profiles were
  then stopped with their data kept, `apps/` and `packages/` were checked out
  at the pinned before commit `cd59fada5` (no dependency, storage or bridge
  file differs between the two), and both profiles were restarted and read
  the same session. The tree was then restored to `fce09b5c4` and both
  profiles were reset.

| Relayed transcript read (16 rows) | Before (`cd59fada5`) | After (`fce09b5c4`) |
| --- | --- | --- |
| Client asked for `gzip, br` | 396,097 identity | 39,955 `br` (−90%) |
| Client asked for `identity` | 396,097 identity | 396,097 identity |
| Leaf read directly, `identity` | 396,097 identity | 396,097 identity |

Every read decoded to 396,097 bytes with the same SHA-256 of its `messages`
(`4b398c05…`), before and after, relayed and direct. The review-fix harness
also checks the full stable snapshot, excluding only the response envelope's
sync token and reset reason. A fresh after-build 16-row sample sent 39,950
Brotli bytes for 396,097 decoded bytes. The three snapshot digests matched
(`2f702465…`).

The first "after" run showed the relayed `/events` stream still identity:
the leaf gateway marks its event streams `Cache-Control: no-store,
no-transform`, and the relay honoured that. See decision 3 below; the
test leaf now sends the real gateway's head.

Relay compression between two real machines over a WAN link was not run (it
needs two machines). It stays under "Needs live evidence or user approval".

### Checklist wording changes (2026-12-06)

- **G-6, original box struck.** The box asked to read `command` with the
  multiplexer's bounded prefix extraction and to forward the body without a
  parse. Review of this item (P2, "Validate complete invoke JSON before
  forwarding") showed that a prefix read lets the command node forward
  malformed or duplicate-key JSON that the leaf then rejects, after the relay
  has already admitted it. That conflicts with this item's invariant "The
  command node rejects malformed invoke JSON before contacting the leaf". The
  parse is kept: `relayedInvokeCommand` runs `JSON.parse` on the
  size-bounded body, which is how the leaf reads it. The copy is gone: a valid
  body is forwarded as a view over the original buffer. The struck box stays
  in the checklist; the revised box records what was built.
- **Baseline, split into two boxes.** The original Baseline box asked for
  client-side bytes of a relayed transcript read and a relayed event stream
  "before changing anything". The first run measured the event stream and a
  transcript-sized `read_local_file` surrogate; the real transcript read was
  measured in a later round. The two runs are listed as sub-boxes of the
  restored original. In both, the before figures come from builds of the
  pinned commit `cd59fada5`, which predates every change in this item, not
  from a run taken before the code was edited.
- **R-4, original box struck and split.** The box asked to split the
  federation context so that no consumer of one slice re-renders for
  another. This item moved every consumer it was allowed to edit, but three
  always-mounted consumers in item 1004's files (`HierarchicalSidebar.tsx`,
  `AgentInfoButton.tsx`, `AppDialogHost.tsx`) still call the whole-state
  `useFederation()`: the ticket for this item forbade editing 1004's files
  while 1004 ran. Ticking the original box would claim partial work, so it
  is struck. The revised box records what this item built; the three
  consumers are a new item, [2010](2010-shell-federation-selectors.md),
  under the board rule that work outside an item's scope gets the next free
  ID in its phase.

### What changed, by finding

- **G-1, buffered.** `relayHttp` takes a per-response `RelayClientEncoder`
  (`apps/backend/src/gateway-relay-encoding.ts`). A compressible body the
  client asked to have coded is held, within the dynamic proxy budget and
  the 48 MiB bound, then sent through `prepareCompressedBody` and
  `writePreparedBody`. A body the leaf coded is reserved at four times its
  declared coded length, grown in place, and compressed afresh. Declared
  identity bodies fill a reserved buffer directly. Joining decoded chunks
  requires enough budget for both copies, with identity streaming as fallback.
  A body without a declared length or with a declared length above 48 MiB
  streams immediately, including coded leaf responses. The reservation stays
  with the bytes until the response settles or a buffered fallback drains.
  Eligible representations add `Accept-Encoding` to the gateway and leaf
  variation. Compressed loopback previews retain conditional revalidation
  through a validator specific to the relay hop.
- **G-1, streams.** A relayed event stream and the multiplexed stream write
  through a `RelayEventSink`: gzip with `Z_SYNC_FLUSH` per write inside the
  eight streaming slots, or identity when no slot is free or the client did
  not ask. Back-pressure, the multiplexer's byte bound and a graceful close
  (one second's grace) work the same on both.
- **G-1, leaf hop.** `isLocalNetworkHost` (loopback, RFC 1918, link-local,
  CGNAT/tailnet `100.64/10`, ULA, `.local`, `.lan`, `.home.arpa`,
  `.ts.net`) marks an `https` route `localNetwork`. The relay, the
  multiplexer and `NodeEventStream` then ask that leaf for `identity`. An
  SSH route, which is a loopback forward of a remote host, is not marked.
- **G-6.** `relayedInvokeCommand` fully parses the size-bounded body so the
  command node can reject malformed JSON before forwarding. Valid requests
  forward a view over the original buffer. On overflow the relay discards up
  to 2 MiB of the remaining upload for up to 250 ms before sending 413 and
  closing the connection.
- **G-11.** `NodeEventStream` with `payloadJson` hands back the payload's
  own text when the frame is exactly `{"event":…,"payload":…}` with single-line payload JSON
  (`gatewayPayloadJson`). The relay remembers it on the frame
  (`withSerializedJson`), and the replay ring splices it rather than
  serialising the parsed copy. Multiline payloads and frames with repeated
  envelope keys go through normal serialization.
- **G-3.** `StorageChanges.announceAgentMailSummary` names the project when
  every changed mailbox is in one project. Every mail store call site passes
  its mailboxes' projects. The read model re-reads that project alone, and
  every project when none is named, or for a project it does not know or
  from an older node. Rows are fingerprinted per project, keyed by the list
  object, so an unchanged project is never serialised again.
- **R-4.** `PortalStore` reads only the node a `node-summary-changed` names
  (`get_node_summaries({ nodeIds })`). Writes on warm and live leaf scopes
  request that same scoped read. A reconnect, a registry or status change, a
  rejected or malformed scoped read, a node it does not hold, or a node the
  answer omits reads everything. A change naming the command node itself reads nothing, since
  the portal holds no self summary. Equal nodes keep their objects, and an
  unchanged read publishes nothing. The provider now supplies a stable
  scope (`useFederationScope`); consumers select slices (`usePortalSelfId`,
  `usePortalNode`, `usePortalNodes`, `usePortalState`). Every consumer
  outside item 1004's files was moved off the whole-state
  `useFederation()`. Settings' scope banner and section frame read
  `useFederationScope()`, and `ProviderMcpSettings` and
  `useSettingsModelCatalog` read only the edited machine with
  `usePortalNode`. The Settings machine picker selects stable machine
  metadata, so a project or environment row change on another node leaves the
  open Settings section alone. 1004's
  `AgentInfoButton`, `AppDialogHost` and `HierarchicalSidebar` still call
  the compatible `useFederation()`: the ticket for this item forbids
  editing item 1004's files while 1004 runs. Moving them is item
  [2010](2010-shell-federation-selectors.md), to run after 1004 merges; the
  Kanban ticket "Efficiency follow-up: move item 1004's three federation
  consumers to the portal selector hooks" (2026-12-06) tracks it. The source guard permits only those three existing production
  imports. The test fixture `test/RepositoryEnvironmentListFixture.tsx` reads
  `usePortalSelfId()`.
- **R-7.** The machine views are shared projections keyed by their inputs'
  identity (`sharedProjection` in `useMachineViews.ts`): one per node
  summary, one per scope overlay, the bound machine, the remote list and the
  ordered list. Every caller with the same inputs gets one build and the
  same array. `machineViewBuilds` counts the builds for the test.

### Decisions

1. **G-1 leaf hop:** `identity` for a LAN or tailnet leaf, compressed on
   the client hop (the recommended option).
2. **R-4 context split:** selector hooks over the existing portal store,
   with the provider supplying only the scope (the recommended option).
   Every consumer outside item 1004's files uses them; 1004's three move
   in [2010](2010-shell-federation-selectors.md). The
   R-7 projections are module-level shared memos rather than computed in
   the provider. The provider is mounted from `App.tsx`, an item 1004 file,
   and tests render it without a node scope, so a projection there would
   have needed both changed.
3. **The relay negotiates coding for the leaf gateway's native event stream.**
   - *Options:* honour `no-transform` on relayed event streams (they stay
     identity); or let the relay choose the stream's coding and keep the
     directive on its own head (chosen).
   - *Why:* the leaf gateway puts `no-transform` on every event stream it
     serves, and gzips that same stream itself for a client that asks. The
     relay serves it as the same application. Loopback applications keep
     their `no-transform` directive, including on event streams.
   - *Review:* flagged in the pull request's "Needs a look".

### Tests

- `apps/backend/tests/gateway-relay-compression.test.ts`:
  - buffered gzip, br and identity;
  - a coded leaf answer compressed again;
  - small, image and `no-transform` bodies untouched;
  - errors and a truncated leaf answer without a mismatched encoding;
  - the LAN and WAN leaf hop;
  - relayed SSE gzip per frame, identity, and the multiplexed stream gzip;
  - a large invoke byte-identical, and malformed, duplicate-key and
    oversized bodies refused.
- `tests/unit/relay-transcript-bytes.test.ts`: the scripted reply is a
  fixed slice per turn, the turn comes from the user messages only, and the
  loopback model streams that reply.
- `apps/backend/src/core/nodes/node-relay.test.ts`: `relayedInvokeCommand`
  agrees with `JSON.parse`; `isLocalNetworkHost`.
- `node-read-model.test.ts`:
  - a mail change naming one project reads that project alone;
  - an unknown project reads all;
  - one project's re-read never serialises another project's rows.

  Both fail on the old read model.
- `agent-mail.test.ts`: a send names its recipient's project; a change
  across projects, or one without a project, names none.
- `packages/protocol/src/gateway-event-stream.test.ts`: payload slicing and
  its refusals.
- `gateway-event-replay.test.ts`: a spliced frame is byte-identical to a
  serialised one.
- `node-event-relay.test.ts`: a relayed frame's remembered text equals
  `JSON.stringify(frame)`.
- `apps/web/src/components/federation/FederationProvider.test.tsx`:
  - node A's change reads `{ nodeIds: [A] }` only;
  - node B's and the scope's readers do not re-render;
  - an unchanged node publishes nothing;
  - a reconnect or an unknown node reads everything;
  - five `useMachineViews` consumers share one build of each projection.
- Settings (`SettingsPage.test.tsx`, `SettingsPage.search.test.tsx`,
  `useSettingsModelCatalog.test.tsx`, `ProviderMcpSettings.test.tsx`) mock
  `useFederationScope` and `usePortalNode`, the hooks those consumers now
  read.

## Work log

- 2026-12-06: re-opened every site on `cd59fada5`, then took the baseline on
  two profiles.
- 2026-12-06: implemented G-1, G-3, G-6, G-11, R-4 and R-7 with their tests,
  and took the after figures on the same two profiles.
- 2026-12-06: the profiles were stopped and reset.
- 2026-12-06: fixed relay cancellation, reservation lifetime, representation
  negotiation, replay and invoke validation. Preserved unchanged warm-scope
  projections and added full-read recovery after scoped read failures.
  Reran the benchmark with decoded event counts.
- 2026-12-06: took the real relayed transcript baseline on `cd59fada5` and
  `fce09b5c4` with `relay-transcript-bytes.ts` over two fresh profiles, then
  stopped and reset them.
- 2026-12-06: reran the before and after SSE measurements with 40 confirmed
  deliveries per route and build. Added regression coverage for cache
  variation, preview 304s, buffer accounting and idle release, HTTP 413,
  scoped portal reconciliation, and benchmark input and snapshot validation.
- 2026-12-06: moved the three remaining Settings consumers (`SettingsPage`,
  `ProviderMcpSettings`, `useSettingsModelCatalog`) and the sidebar test
  fixture to the selector hooks, and opened a Kanban follow-up for item
  1004's three call sites.
  Restored the original G-6 box as struck with its reason, and the original
  Baseline box over its two measurement runs.
- 2026-12-06: struck the original R-4 box, which was ticked while 1004's
  three consumers still read the whole state, and split it into "R-4, as
  revised" and the new item [2010](2010-shell-federation-selectors.md).
