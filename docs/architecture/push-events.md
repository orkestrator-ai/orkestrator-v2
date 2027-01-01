# Push events

The push event layer tells a client that something it shows has moved, so a
mounted view reads when there is something to read instead of polling on a
timer. It carries five topics: the live agent view (`native-session`),
environment lifecycle and attention (`environment`), workflow run status and
the Auto-pipeline offer and drafts (`workflow`), the opt-in output tail of an
expanded running tool row (`tool-output`) and a Multi Review reviewer's or
step's transcript (`review-transcript`). A later surface adds a topic rather
than a poller. A change is normally a signal to read; a session's small
transcript and state changes travel in the frame itself
([D4](#d4-a-frame-may-carry-a-bounded-delta)). Windows
reach other machines' topics through their command node (see
[Relayed nodes](#relayed-nodes)). This file describes what is built; why it
is built this way, with the alternatives and the open questions, is under
[Design record](#design-record), and the polling baseline it was measured
against is under [Measured result](#measured-result).

## In one paragraph

Every authoritative event stream (`GET /__orkestrator/events`) gets a push
connection, advertised in its `gateway.connected` frame as
`push: { versions: [1, 2, 3], streamId }`. A client sends its whole subscription
set for that stream with `push_set_subscriptions`. For each subscribed
`native-session` key one backend observer reads the session's live update
with tokens of its own, woken by the bridge's state and transcript revisions
(or, for a bridge without them, at the cadence a single viewer used to poll
at), and when a token moves the gateway writes `push.changed` to the
connections subscribed to that key. A frame that moved the transcript or the
session state usually carries the change, which an up-to-date view applies
without a request; for anything else the view reads through the conditional read it
already had. While its subscription is healthy the view's
own poll falls to a 30 s recovery poll; while it is not, the view keeps its
old cadence.

## Where the code is

| Part | File |
| --- | --- |
| Wire contract: events, envelopes, bounds, key format, parsers | `packages/protocol/src/push-events.ts` |
| Key formats of the `review-transcript` and `tool-output` topics, apart so the renderer does not load them at startup | `packages/protocol/src/push-review-transcript-topic.ts`, `push-tool-output-topic.ts` |
| Client controller (set, `seq`, health states), shared by every client | `packages/protocol/src/push-client.ts` |
| Inline changes: lining a frame's deltas up with the held views | `packages/protocol/src/push-inline-transcript.ts`, `apps/web/src/hooks/native-inline-transcript.ts` |
| Command definitions (`push_set_subscriptions`, `get_push_metrics`) | `packages/protocol/src/contract/domains/system/push-subscriptions.ts` |
| Hub: per-connection sets, coalescing map, throttle, bounds, metrics | `apps/backend/src/core/push/push-hub.ts` |
| `native-session` topic: one observer per subscribed session | `apps/backend/src/core/push/native-session-push-topic.ts` |
| `workflow` topic: run summaries woken by their record's `resource-changed`; Auto-pipeline offers and drafts woken by the service | `apps/backend/src/core/push/workflow-push-topic.ts`, `workflow-push-summary.ts`, `onAutoPipelineChange` in `apps/backend/src/core/auto-pipeline.ts` |
| `review-transcript` topic: reviewer and step transcripts, woken by record saves and the reviewer bridge's hints | `apps/backend/src/core/push/review-transcript-push-topic.ts`, `apps/backend/src/core/review/transcript-push.ts` |
| `environment` topic: lifecycle and attention digests per subscribed environment | `apps/backend/src/core/push/environment-push-topic.ts` |
| `tool-output` topic: one tool call's output, riding its session's observer | `apps/backend/src/core/push/tool-output-push-topic.ts` |
| Bounded tool output read (`get_native_agent_tool_output`): slicing, anchors, bounds | `packages/protocol/src/native-agent-tool-output.ts`, `apps/backend/src/core/native-agent/tool-output-reads.ts` |
| Expanded running tool row: tail, subscription, load earlier | `apps/web/src/lib/chat/tool-output-tail.ts`, `NativeMessage.renderer.tsx` |
| Composition, gateway port | `apps/backend/src/core/push/index.ts` |
| Relayed nodes: the command node's subscription controller (D10) | `apps/backend/src/core/nodes/node-push-subscriptions.ts` |
| Relayed nodes: the shared leaf stream, its push hold and frame routing | `apps/backend/src/core/nodes/node-event-relay.ts`, `node-event-stream.ts` |
| Gateway: connection per stream, offer, frames, subscribe command, `/metrics` | `apps/backend/src/gateway-handlers.ts`, `gateway-events.ts` |
| Gateway: each client's drain rate and the backlog a push frame may wait behind | `apps/backend/src/gateway-drain-rate.ts` |
| Settled-read share between the observer and the viewers | `NativeAgentProgressiveReads.observeSession` (`native-agent/progressive-reads.ts`) |
| Transport: `push-stream-state` from each `gateway.connected` | `apps/web/src/lib/native/node-transport.ts` |
| Per-node client slot, routing (`pushRouteFor`) and `usePushSubscription` | `apps/web/src/lib/push/push-subscriptions.ts` |
| Live view integration and recovery cadence | `useNativeAgentSession.ts`, `native-session-read-policy.ts` |

## Wire contract

### The offer

`gateway.connected` carries `push: { versions, streamId }` on an
authoritative main stream of a backend that has the layer, with
`nodes: true` when it also takes sets for the nodes it relays
([Relayed nodes](#relayed-nodes)). Version 1 is the layer itself; version 2
beside it says a subscription may ask for transcript deltas in its frames
([Inline transcripts](#inline-transcripts)), and version 3 that it may ask
for session-state deltas and view tokens too
([Inline state and view tokens](#inline-state-and-view-tokens)). A terminal-only
stream and a per-node relayed stream get none, and neither does any stream of
an older backend. The client transport turns every `gateway.connected` into a
synthesized `push-stream-state` event, `{ state: "connected", offer }` with
`offer: null` when there is no usable offer, and every loss of the main
stream into `{ state: "disconnected" }`. A listener that attaches while the
stream is up is told the current state at once. Like
`native-event-stream-connected`, a server frame with that name never reaches
a listener (`isGatewayTransportEvent`).

The `streamId` is random per connection (144 bits) and bound to a digest of
the credential that opened the stream. The backend forgets it, and every
subscription on it, when the stream closes.

### `push_set_subscriptions`

`{ streamId, setRevision, subscriptions: [{ topic, key, inline?, inlineState? }] }` replaces
the stream's whole set. It is answered by the gateway that holds the stream (the
registry handler answers `refused` / `unavailable` to an in-process caller,
which has no stream), and only for a call made with the credential that
opened the stream; anything else is `refused` / `stream-unknown`.

1. A `setRevision` at or below the newest applied one answers `superseded`.
2. Each subscription is validated: an unknown topic, an invalid key (over
   1 KiB, or refused by the topic) or one past the limits (512 subscriptions,
   16 topics) is answered `denied` with a reason. One bad key never fails the
   set.
3. The new set is registered (subscribe before snapshot, invariant 7), and
   `seqBase`, the last `seq` the connection had been sent, is fixed.
4. Each key's stamp is read. A key the topic answers `missing` (no such
   session) or `denied` is unregistered again: its view keeps polling, and
   observing it as well would only double the work.

The answer is
`{ status: "applied", setRevision, seqBase, subscriptions: [{ topic, key, status, generation?, revision?, tokens? }] }`.

With `nodeId` the set is for that node's keys, held by the command node's
subscription controller ([Relayed nodes](#relayed-nodes)). Each node id is
its own namespace on the connection with its own `setRevision` order, and so
is the absent one (this backend's keys), so a window's local set and its
per-node sets never replace or supersede each other. A connection holds active sets for at most 64 nodes. Cleared sets free
capacity. A bounded set of retired revisions and a revision floor fence delayed
requests after release. A `nodeId` set is answered `refused` / `unavailable`
by a backend without the controller, to a workspace-grant caller, and while
the node cannot take it (not connected, no push on its stream, its call
failed); a client retries that with backoff.

Electron windows on the IPC transport each hold a filtered push stream in the
main process. Main delivers its offer, disconnects and push frames to the
owning window. Commands still use the window's bound backend credentials,
and the ordinary shared relay carries the rest of its events.

### Frames

```json
{ "event": "push.changed", "payload": { "seq": 41, "changes": [
  { "topic": "native-session", "key": "<env>/<agent>/<logical session key>",
    "generation": "<observer lifetime>", "revision": 17, "parts": ["transcript"] } ] } }
```

- Frames are per connection: written with no `id`, never in the replay ring,
  so they take no ring space from the events every client needs.
- `seq` is contiguous for the life of the connection, across set changes.
- A change names ids, a stamp and part names (`transcript`, `state`,
  `discovery`; empty means "read everything"). It carries content only as an
  inline transcript or state delta, and only what the subscriber's own read
  would answer. Logs and metrics carry none of it (invariant 12).
- `push.resync` (`{ seq, reason, topics }`) replaces changes the backend could
  not hold, and consumes a `seq` like any frame.
- A relayed node's change carries `nodeId`; its resync is
  `{ seq, reason: "node-reset", topics: "all", nodeId }` and concerns only
  that node's namespace. A resync without `nodeId` concerns every namespace
  of the connection. `seq` is the connection's, shared by every namespace, so
  each client on the stream checks every frame's `seq`.
- A change frame holds at most 64 changes and 16 KiB, including the serialized SSE envelope.

### Inline transcripts

A `native-session` change that names `transcript` may carry it:

```json
{ "topic": "native-session", "key": "…", "generation": "…", "revision": 18,
  "parts": ["transcript"],
  "transcript": { "base": "<token>", "links": [ { "token": "<token>", "delta": { } } ] } }
```

- **Asked for.** Only a subscription with `inline: true` gets it, and a client
  sends that only to a stream offering version 2.
- **The delta** is the lean transcript delta the conditional read answers
  (`native-agent-lean-update.ts`), with `freshness` always said. `base` and
  `token` are the read's own transcript tokens, which are digests of the view,
  so a view from a read and a view built from frames compare equal.
- **`links` apply in order**, the first to `base`, each later one to the view
  before it. Changes merged while a frame waited are one chain.
- **A client that holds another view applies nothing.** It reads.
- **Bounds** (`PUSH_LIMITS`): 8 KiB and 16 links per change, 64 KiB per
  connection. Past any of them, or when the transcript moved in a way the
  chain cannot say (a new history, a move with no delta), the change goes out
  as a plain signal. Inline data never causes a resync: when a connection's
  pending changes pass their 256 KiB, the deltas are shed first.
- A malformed `transcript`, or one over 8 KiB, is dropped by the parser and the
  change stays a signal.
- **A subscription that stops asking** gets signals from then on, for a change
  already waiting in the hub too. Within one client, only the listeners that
  asked are handed the delta.

### Inline state and view tokens

A subscription with `inlineState: true` beside `inline: true`, sent only to a
stream offering version 3, gets two more things:

- **`state`**, in the same `{ base, links }` form, on a change that names
  `state`. Each `delta` is the conditional read's own state delta
  (`{ set, unset }`: whole top-level fields that moved, then fields that went
  away), and the tokens are the read's state tokens. Bounds, chaining,
  shedding and the "holds another view, so reads" rule are the transcript's.
- **`tokens`**, `{ transcript?, state? }`: on a change, the token of each named
  view that moved without its data, so a client that already read that view
  reads nothing. On a set answer, the tokens of the views the subscription
  starts from. The object's presence, even empty, is a promise that a view it
  leaves out will be announced once it is known; without it the client reads.

The set answer's tokens are what ends the second read of a newly opened view.
Before version 3 the first answer for a key and the observer's first frame
each caused a read of everything the mount had just read.

Discovery (models, commands, MCP servers) stays a read. Its answer already
holds only the sections whose tokens moved (network-bytes 2011), and a new
subscription that names its views no longer marks it due.

`ORKESTRATOR_PUSH_INLINE_CHANGES=off` (also `0` or `false`) in the backend's
environment turns it off: the backend offers version 1 only, ignores `inline`,
and every client uses the signal and the read. It takes effect when the
backend restarts. On a command node it applies to the windows of that node; on
a leaf, to everything that subscribes to that leaf.

### Stamps

A key's `generation` is the lifetime of the observer behind it (a new one each
time a session starts being observed, and after a backend restart);
`revision` counts the changes it announced. Stamps are compared only within
one generation of one key.

Subscription sets are limited to 512 entries and a 1 MiB invoke body. Entries
with over-budget strings are refused before replacement. A refusal leaves
the existing set in place.

## Backend

### The hub

Per connection the hub keeps the set, a contiguous `seq`, and a coalescing
map of pending changes keyed by subscription that holds the latest stamp and
the union of parts. Its size follows the subscription count, not the change
rate. Bounds: 512 entries and 256 KiB; past either, the map is replaced by
one `push.resync` naming its topics. The marker stays queued and coalesces
coverage while the connection is backpressured.

Throttle per key, leading edge: the first change after a quiet period goes
out within 50 ms (the coalescing window shared by every key of the
connection), and later transcript changes of the same key wait until 150 ms
(`PUSH_KEY_THROTTLE_MS`) after its previous transcript frame, and go out at
that deadline with no coalescing window added. State changes carrying decisions or completion
can go out within the coalescing window even during a transcript burst.
Another topic opts in with its provider's `urgentParts` (the `environment`
topic's `attention`): a change naming one goes out within the coalescing
window whatever the key's throttle, and a change naming only those parts
does not start the throttle. Every other change of such a topic is
throttled per key as above. Throttles are per key, so one session's flood
never delays another key's first change.

While a connection has more than about a second of data queued ahead (or its
replay handshake is still draining) changes wait in the map and the hub
retries every 250 ms. The gateway measures that second from what the client
drains: at least 16 KiB, at most 1 MiB, and never more than 64 KiB until the
current backlog has been measured
([Slow clients](remote-gateway.md#slow-clients)). Changes that wait merge:
stamps and parts as above, and transcript deltas into one chain. A write the gateway refuses (the hard limit dropped the
client) closes the push connection; the client's reconnect re-subscribes.

A publish for a key nobody subscribes to costs one map lookup.

### The `native-session` topic

The first subscription to a session starts one observer; the last release
stops it. The observer:

- reads the session's live update (`get_native_agent_live_update`'s read,
  the same window the view uses) with its own transcript and state tokens;
- publishes each part's first authoritative answer independently, covering
  changes that race the viewer's mount read;
- announces `transcript` or `state` when its token moves, or when the part
  becomes `missing` or `unavailable` (once, not on every read), and
  `discovery` as well when the turn phase changes;
- wakes at once on the session's `native-agent-session-activity`
  announcement or `resource-changed` invalidation (the backend's one emit
  passes every event to the push layer): the backend's own changes (queue,
  dispatch, title, discovery renewals) arrive this way on every provider;
- otherwise reads by the bridge wake rules below, or on the cadence.

While a subscriber takes [inline transcripts](#inline-transcripts), the
observer's read also asks for message patches, and a delta answer from the
view it last announced is published with the change. A snapshot, or a delta
over 8 KiB, is published as a signal (`inlineOversize` counts the latter). For
a subscriber that takes [inline state](#inline-state-and-view-tokens) the same
read's state snapshot is published as its delta from the one last announced.
Making the delta costs no provider read: the observer's read already had both
views.

**Bridge wake rules** ([design D7](#d7-bridge-revisions-are-the-change-signal)). Every HTTP bridge
(Claude, Codex, Cursor, Pi, ACP/Grok) serves the content-free observe stream
(`GET /event/subscribe?observe=1`); the provider holds one per bridge
connection (`http-bridge/observation-stream.ts`), and each frame names a
session and its `stateRevision` and `transcriptRevision`
([bridges/AGENTS.md](../../bridges/AGENTS.md#state-revisions)). The
provider's mode decides the observer's timer
(`NativeAgentService.canWakePushObserverFromBridge`):

| Mode | When | Observer |
| --- | --- | --- |
| `revisions` | the stream is live and its `connected` frame advertised `"revisions": 1` | reads a running or idle session on the stream's hints for it, with a 30 s backstop (`NATIVE_SESSION_BRIDGE_BACKSTOP_MS`); no timer reads in between, except while an unconfirmed dispatch is `reconciling`, which ends by time alone |
| `hints` | live, no revisions (an older Claude or Codex bridge) | only an idle session marked `quietObservation` uses the hints and the backstop; a running one keeps 500 ms |
| `none` | stream down, silent past 75 s, a bridge that answers 404 for the route, OpenCode | the cadence below |

- A hint reads no sooner than 150 ms after the previous read
  (`NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS`, the hub's per-key throttle), so a
  streaming turn (a frame per delta) costs one observer read per frame the
  hub may send; hints inside the floor share one read. The 250 ms p95
  latency target set the spacing ([Measured result](#measured-result)). The
  stream drops a frame whose revisions both equal the session's last frame,
  and names the parts that moved.
- A hint does not drop the observer's settled answer (only a backend wake
  does): the viewers' reads after its frame take that answer. It only stops
  the observer's next read from joining provider work that started before
  the hint (`NativeAgentProgressiveReads.noteObservationHint`).
- The read itself stays the source of truth and stays conditional on both
  parts: the transcript part sends its token, and the state part becomes one
  small `{ unchanged: true }` bridge request while the state revision stands
  (`http-bridge/state-revision.ts`); the side routes (questions, plan
  approvals, interactions, approvals, Codex `/config`, Pi `/queue`) are read
  after it moves. If Pi's queue read fails, the next state read retries it even
  at the same revision. Pi's composer still uses its own revision.
- A build-pipeline pass can start a conditional, body-only status read
  beside its interaction snapshot once the bridge reports revisions
  (efficiency item 2005, L-1). An unchanged session with a warm cache costs
  one request. The interaction gate only joins observations already in
  flight, with a single 100 ms budget per pending observation. Standalone
  interaction polls go directly to the side routes. Unattended reviewer polls
  (Multi Review and pipeline reviewers, the consolidation pass, graph,
  goal-verifier and subork branches) read the same way through
  `observeUnattendedSession` (`build-pipeline/pass-observation.ts`, efficiency
  item 2011); a poll that answered a request reads the status again, fresh,
  after its answers.
- A connect, a gap (`replay.required`, Codex's sessionless
  `session.reconcile-required`) or a lost stream wakes every observer of that
  provider at once; each re-reads and, if the stream is no longer live with
  revisions, returns to the cadence.
- OpenCode has no bridge stream here: its sessions keep the cadence (its own
  `/api/event` stream is not yet wired as a signal). Each round is cheap
  instead (efficiency item 2005, T-2). The combined read shares the ordered
  session read from state with the transcript, which reconciles the revert
  marker before accepting a matching token. While the event stream is live,
  state views are keyed on the session event revision, history epoch and job
  version (256 views, 64 KiB each, 30 s).

The cadence: every 500 ms while the turn is running, blocked, cancelling or
recovering, every 1.5 s idle, and through 3, 5, 10 and 15 s while idle for a
provider qualified for quiet backoff (the same rule as the view's C01
backoff); a part answered `pending` is read again after 250 ms and a failed
read after 2 s (which also leaves bridge mode until the next good read).
The topic's metrics count `bridgeWakes` and `bridgeObservers`.

So a session costs one read per round however many windows view it, and
nothing on the wire unless it moved. Only mounted, active, visible views
subscribe: a hidden document sends an empty set, so no observer keeps a
session that nobody is looking at attached (the liveness-touch rule in
[bridges/AGENTS.md](../../bridges/AGENTS.md)).

### Sharing the observer's read

While a session is observed, a transcript or state read that settled less
than 750 ms ago answers the next equivalent read of the same projection epoch
(`OBSERVED_SETTLED_SHARE_MS`), so the reads the viewers send after a frame
take the observer's answer instead of starting their own provider read. A
running read is joined in preference to it; forced and fresh-source reads
never take it. Observers also bypass settled sharing and join only source
work covering their latest wake or bridge hint. An epoch change, a wake (an
activity announcement or invalidation) and the end of observation drop the
relevant shares; a bridge hint does not. The shares have a 16 MiB budget and
expire without another viewer request. Observer work queues when six
source slots are busy, leaving two slots for foreground reads.

### When session reads are busy

Each backend runs up to eight distinct source reads, including MCP action
fences. Discovery has its own scheduling. When all eight slots are occupied,
`ProgressiveAdmission` holds up to 64 distinct direct reads (256 KiB of keys)
for at most one second. It serves a session with a visible push subscription
first, promoting other requests after half a second. It drains these requests
before starting more observations. Duplicates share the queued or running
read, with up to 32 waiters per key and 512 overall. Fresh transcript
confirmations drain conditional reads before requesting the provider.
An MCP action that cannot start immediately fails without entering the queue.
Shutdown and environment removal cancel queued reads, and a confirmation
draining one is cancelled with it rather than starting a new read; once
shutdown begins, or a removed environment's request is forgotten, no new
source read starts. Source work that starts drops the session's settled
answer for that key, and a queued read records its answer with the
observation generation current when it actually started, so an older answer
never outlives a newer read.

The active view retries a busy transcript or state read through the shared
read coordinator after 500 ms, doubling the delay up to eight seconds.
Intervening background invalidations share that retry. A manual refresh or
mutation can still request a read immediately. The view keeps the transcript
visible and requires fresh state before enabling actions that depend on it.
After three seconds the view reports the delay and offers **Refresh now**.
Changing sessions or leaving the view cancels its retry timer. A push frame
that arrives while the retry waits keeps its arrival time, and its latency
sample is recorded only when a read applies it.

In the diagnostic export, `progressive-reads.json` includes `pressure`.
Its `limits.source` counts encounters with a full pool, including reads
that later succeeded. Separate counters cover queue overflow, expiry,
per-key and overall waiter limits and observer queue overflow. The export
lists each occupied slot's domain and age in milliseconds, both at export
and at the last 32 limit events. It contains no session keys.

### The `workflow` topic

One workflow run's status summary
(`apps/backend/src/core/push/workflow-push-topic.ts`, summaries in
`workflow-push-summary.ts`).

- **Key:** `<kind>/<id>` with kind `build-pipeline`, `multi-review` or
  `graph-run` (each also its `resource-changed` kind) and the run's record
  id: no `/`, whitespace or control characters, at most 256 bytes
  (`formatWorkflowPushKey`, `parseWorkflowPushKey`). A workflow snapshot's
  `workflowId` is the kind and its `runId` the id. Kind `auto-pipeline`
  names an environment's Auto-pipeline offer (id: the environment id) or one
  source tab's draft (id: `<environmentId>:<percent-encoded tabId>`,
  `formatAutoPipelinePushId`).
- **Parts:** `progress` (the run's record moved; every change names it),
  `status` (its phase or status changed) and `result` (it entered or left a
  terminal phase: `complete` or `failed` for a pipeline,
  `isMultiReviewTerminalPhase`, `isGraphRunTerminal`). A run that appears or
  goes away names all three.
- **No poller.** Every save of a run's record announces `resource-changed`
  through the backend's one emit; for a subscribed run that wakes the topic,
  which reads the summary (record revision, phase, terminal: one storage
  read, joined while one is in flight, once more after a burst) and publishes
  when it moved. A quiet run costs nothing; an unsubscribed run costs one
  map lookup per event. The first read sets the baseline and announces
  nothing (the subscriber reads once on its first answer). A failed read
  retries after 2 s, doubling to 30 s, while the key stays subscribed; a
  failed first read answers `missing`.
- **Resolve:** an unknown run, an id that is not a run id, or a deleted run
  is `missing`; a run with a baseline answers its stamp without reading.
- **Completion is never inferred** from a frame or a closed stream: `result`
  means "read again", and the view's read says whether the run finished.
- **`auto-pipeline` keys** have no record revision: their offer and drafts
  are partly process-local (drafting, failures, confirmations in progress).
  The summary is a SHA-256 digest of what the view reads
  (`AutoPipelineService.sources` for an offer, `.state` for a draft; storage
  and in-memory activity only, never a bridge), held in memory and compared;
  a digest-only change names `progress`, a phase change `status` too, and
  `promoted` is terminal. They are woken by the service itself
  (`onAutoPipelineChange`: drafting started, failed or ended, a draft
  submitted or edited, a confirmation started or ended) and by the
  environment's `environment`, `native-agent-session` and `pane-layout`
  `resource-changed` and its turn activity announcements, which move which
  tabs may be drafted from. Each wake reads every subscribed key of that
  environment; other events cost a counter check.

Subscribers today: the live workflow inspector of a workflow snapshot card
(`useWorkflowLiveSnapshot` in `WorkflowLiveInspector.tsx`, read
`transcript_artifact_workflow_live_snapshot`). While its subscription is
healthy it reads on frames and every 30 s; otherwise it keeps its 4 s poll,
and a terminal read stops it either way. The toolbar's "To pipeline"
(`ToPipelineButton.tsx`, C23) subscribes its environment's offer and the
Auto-pipeline tab (`AutoPipelineTab.tsx`, C24) its source tab's draft; both
read on frames and every 30 s while healthy and keep their 2 s and 1.5 s
polls otherwise, through the read coordinator, so neither reads while the
window is hidden. The Multi Review PR step (`useMultiReviewPrPhase.ts`, C22)
subscribes the PR tab's `native-session` key the same way. The build
pipeline, Multi Review and graph run views were already event-led (their
stores re-read on `resource-changed`, C03) and have no poll to retire.

### The `review-transcript` topic

A Multi Review reviewer's transcript, or a preparation, consolidation or Fix
step's (`apps/backend/src/core/push/review-transcript-push-topic.ts`, targets
in `apps/backend/src/core/review/transcript-push.ts`).

| Key | Parts | Reads it announces |
| --- | --- | --- |
| `<workflowId>/reviewer/<reviewerId>` or `<workflowId>/step/<prepare\|consolidate\|address-findings>` (`formatReviewTranscriptPushKey`) | `status` (urgent), `transcript` | `get_multi_review_reviewer_transcript`, `get_multi_review_step_transcript` |

- **Target.** From the workflow record only (no bridge): the provider session
  the view shows (a step only while it owns its session), whether it is live
  (running or pending), and a SHA-256 digest of what the view shows besides
  the transcript (status, dispatch state, report, error, progress, stall,
  start and end times, workflow phase). Compared in memory, never sent.
- **Record saves.** Every save of the workflow announces `resource-changed`
  for `multi-review`; it reads the target of that workflow's subscribed keys
  and publishes `status` when the digest moved, and `transcript` too when the
  reviewer was given another session.
- **Bridge hints.** The Multi Review service's providers report their
  bridge's observe-stream hints to the topic (`onTranscriptHint`). The stream
  opens only when the topic first asks whether it announces revisions, so an
  unwatched review holds none. A hint for the key's provider session that
  names its transcript, or names nothing (lost continuity), publishes
  `transcript` and invalidates the shared backend snapshot for that session.
  The first reader refreshes it and other viewers of the same view shape
  reuse that bounded answer. A state-only revision is ignored because the
  record's save carries status.
- **Spacing.** `transcript` goes out at most once a second per key
  (`REVIEW_TRANSCRIPT_MIN_PUBLISH_MS`), trailing edge included, so a
  streaming reviewer needs about one provider transcript read per second
  per view shape. `status` is urgent and never waits for the transcript.
- **Fallback.** While the bridge does not announce revisions (its stream is
  down or still connecting, or the platform has none, as OpenCode), a live
  key is probed with that same conditional read immediately, then every 4 s.
  Its first successful probe publishes a reconciliation hint, and later probes
  publish `transcript` when the source token moves. Viewers reuse the probe's
  bounded snapshot. Each tick first asks the bridge
  again, so a stream that comes back stops the probing and one that drops
  resumes it. A settled reviewer is not probed.
- **Resolve:** a workflow or reviewer that does not exist is `missing`; a
  failed first read fails the resolve and retries after 2 s, doubling to
  30 s, while the key stays subscribed.

Subscribers: the reviewer tab (`MultiReviewReviewerTab.tsx`, C05) and the
flow-graph inspector's reviewer and step tails (`useTranscriptTail` in
`MultiReviewInspector.tsx`, C21). While healthy they read on frames and every
30 s; otherwise they keep their 4 s poll. A workflow checkpoint still reads
at once, as before.

### The `environment` topic

One environment's lifecycle and attention summary
(`apps/backend/src/core/push/environment-push-topic.ts`).

| Key | Parts | Reads it announces |
| --- | --- | --- |
| The environment id (`isEnvironmentPushKey`: at most 128 characters, no `/`) | `lifecycle`, `attention` (urgent), `sessions` | `get_container_lifecycle_snapshot`, `get_agent_registry` with `includePending` |

- **Parts.** `lifecycle`: the record's status, container, setup phase and
  approval, deletion request, lifecycle remedy, pending launch, and the
  container lifecycle record's revision. `attention`: the registry's
  waiting tabs with their pending request (id, kind, label, detail, since,
  count) and the record's activity, waiting-tab, unread and last-activity
  fields. `sessions`: the registry's tab counts. Each part is a SHA-256
  digest held in memory, never logged or sent; a frame names only the parts
  whose digest moved. A deleted environment moves all three once.
- **What wakes it.** The backend's one emit passes every event to the topic;
  only events naming a subscribed environment mark parts:
  `native-agent-session-activity` and `resource-changed` for
  `native-agent-session` or `pane-layout` mark `attention` and `sessions`;
  `resource-changed` for `environment` marks all three;
  `environment-attention` and `native-agent-async-question` mark
  `attention`; `container-lifecycle-updated` and the setup start and
  completion events mark `lifecycle`. Marked parts are read together 100 ms
  after the first mark (a later mark never postpones it; one read in flight,
  once more if marked meanwhile): the record (`storage.getEnvironment`), and
  the registry only when `attention` or `sessions` is due.
- **The one reconcile.** Some providers announce no change to a waiting
  tab's request, so while the registry shows a waiting native tab the topic
  re-reads it every 15 s, and through 1, 3 and 10 s while the registry's 2 s
  deadline left a waiting tab without its request. This is the cadence every
  sidebar row used to poll at, now once per subscribed environment; nothing
  else is read without an event, and the reconcile stops with the last
  subscriber (invariant 15). A failed read retries after 2 s with the parts
  it owed.
- **Resolve:** `missing` when `storage.getEnvironment` has no record (the
  lookup `get_environment` and `get_container_lifecycle_snapshot` use; the
  command is `workspace`, like those reads). The first read publishes every
  part, as `native-session` does, so a change between the view's mount read
  and the baseline is never absorbed.
- **Fairness.** `attention` is the topic's `urgentParts`: an approval or
  question is announced within the coalescing window even right after the
  same key's lifecycle frame, and a session streaming in another environment
  never delays it (its throttle is its own key's).
- **Metrics** (`topics.environment`): observers, reads, failed reads,
  changes, wakes, and reconciles (reads no event asked for).

Subscribers today, each through `usePushSubscription` while mounted:

- **Attention line and hover card** (`useAgentRegistryRead`, behind
  `EnvironmentAttentionLine`, `ProjectHomeActivity` and
  `EnvironmentAgentSummary`; local sources only, through
  `AgentSummarySource.pushScope`). While healthy a frame naming `attention`
  or `sessions` reads at once; the `native-agent-session-activity` and
  `resource-changed` events the source also hears no longer read; a waiting
  request is re-read on the 30 s recovery poll instead of every 15 s, and a
  recovery read that finds a change is counted as `recoveryFoundChange`.
  Unhealthy (no offer, stream dropped, recovering), the view reads once and
  keeps its events and 15 s cadence. Another machine's environments, read
  through the command node, keep their events (no relayed offer).
- **Recovery copies** (`EnvironmentRecoveryCopies`): the lifecycle record is
  checked on a `lifecycle` frame and every 30 s while healthy, every 3 s
  otherwise; a new revision re-reads the list.
- **Rebuild progress** (`EnvironmentRebuildSection`): a `lifecycle` frame
  reads the snapshot; while a rebuild runs the backstop poll is 30 s while
  healthy, otherwise 15 s with lifecycle events or 2 s without.

The sidebar rows themselves (status, activity, unread) come from the
environment store, which is already event-led (`resource-changed`, C03) and
has no poll to retire.

### The `tool-output` topic

A running command can print megabytes. Its row's output used to arrive only
through the row's detail reference, which is content-addressed: every time
the output grew, an expanded row read the whole body again. The
`tool-output` topic and the bounded read `get_native_agent_tool_output` give
an expanded running row a tail that follows the call instead, and leave
collapsed rows costing nothing.

**Key.** `<environmentId>/<agent>/<logicalSessionKey>/<toolUseId>:<messageId>`.
The call and message IDs are percent-encoded separately. The last `/` separates
them from the session key, which can contain slashes. The transcript row ID
disambiguates calls whose provider reuses an ID in a later response.
The call ID is at most 256 bytes, the row ID 512 bytes, and the whole key
1 KiB. The only part is `output`. The client leaves out keys that exceed
the subscription wire budget so the rest of the set can stay healthy.

**Backend.** The topic reads nothing of its own:

- `retain` holds the call's session through the `native-session` topic
  (`NativeSessionPushTopic.hold`). The session's one observer runs while a
  connection subscribes to the session or a hold is kept, so a row and its
  live view share it, and a row of a session nobody else views starts it.
- On each change the observer announces, the topic looks the call up in the
  session's cached live view (`NativeAgentToolOutputReads.toolOutputSource`,
  memory only, bounded search through nested tool groups) and compares a
  content-free fingerprint: the call's detail reference, its state, a digest
  of any inline output and error, and whether it completed. When the fingerprint
  moved it announces `output`.
- Once completion is announced it lets go of the session: the output will not
  grow. A call that leaves the live view stays under observation so a later
  revised row can settle it.
- `release` drops the watch and its hold; nothing is kept for the key.

**Read.** `get_native_agent_tool_output` (`native-sessions` domain, since 5):

```text
{ environmentId, agent, logicalSessionKey, toolUseId, messageId, detailRef?,
  mode: "tail" | "range" | "before", cursor?, anchor?, limit? }
→ { status: "ok", text, start, end, totalBytes, truncatedBefore, complete,
    startAnchor, endAnchor, reset?, toolError? }
  | { status: "pending" } | { status: "missing" } | { status: "expired" }
```

- Offsets are UTF-8 byte offsets into the whole output. `tail` answers the
  newest `limit` bytes, `range` the bytes forward from `cursor` (appending
  after a held end), `before` the bytes ending at `cursor` (history before a
  held start). A range never splits a character.
- `limit` defaults to 32 KiB and is clamped to 64 KiB, so an answer carries
  at most 64 KiB of text; `toolError` is cut to 8 KiB. The call id, detail
  reference and anchor are bounded on input (invariant 11).
- The anchor covers the output prefix through the end of the held range.
  If any held bytes change, or the cursor is past the end or inside a UTF-8
  character, the read answers with the tail and `reset: true`. Appends leave
  the anchor valid.
- The call is found by row and call ID in the cached window and revised rows.
  With no cached view the backend reads the live view once. Bridges that serve
  `/transcript/output` slice the exact detail named by the locator before
  serializing the response. Older bridges use the detail read. Outside the
  live view the row can display an older detail while continuing to follow the
  occurrence. A range answers `pending` when the live occurrence is absent,
  and only a settled projection can mark the result complete.
- Nothing logs output, ids or offsets; the topic's metrics are counts
  (`watches`, `holding`, `checks`, `changes`, `completions`).

**Client** (`useToolOutputTail`, `ToolOutputTailContext` provided by a live
native tab):

- Expanding a call that is running (`toolState: "pending"`) reads its tail
  and subscribes to its key while the tab is active. Switching away releases
  the watch and pauses reads while keeping the row expanded. An arriving file
  diff switches the expanded row
  to its detail read. A settled call expanded later and rows outside live
  tabs (reviews, exports) also use the detail read.
- Each frame reads `range` from the held end and appends. Behind by more than
  128 KiB it reads the tail again rather than every byte between.
- The row holds at most 512 KiB of output, dropping older text from the front.
  Above the output it shows "N of earlier output not shown" and "Load earlier",
  which reads 64 KiB `before` the held start and prepends it, until the row
  holds its bound.
- Without a healthy subscription it polls every 2 s while the call runs (30 s
  recovery poll while healthy). The row keeps reading until it has the final
  byte of a completed call, then drops its subscription. Transient read errors
  preserve the held output for the next push or poll.
- Collapsing releases the subscription, stops its timers and drops the text.
  An answer the node cannot serve (`missing`, `expired`, or `unknown-command`
  from an older node) falls back to the row's detail read.

## Relayed nodes

A window shows other nodes' sessions too (node scopes,
[federation.md](federation.md#push-subscriptions-to-other-nodes)). The
command node's relay keeps one stream per node for every window
(`NodeEventRelay`), so a window cannot subscribe on it: two windows' sets
would replace each other and their revisions collide. Instead a window sends
its set for a node to its command node with `nodeId`, and the command node's
`NodePushSubscriptionController` (design D10) holds the node's keys for every
window:

- **Union.** It reference-counts each (topic, key) across the downstream
  connections and sends the node the union, on the push connection of the
  relay's stream to that node, with its own `setRevision` counter per
  upstream `streamId` (its only writer). While any key is held the relay
  keeps that stream open (`holdForPush`), asking only for the `push.` prefix
  when no client watches the node. The call is made with the command node's
  own node credential, the one that opened the stream.
- **Answers.** The node's answer stamps are copied into each downstream
  answer. A set that adds no key to the union, while the node's last answer
  is current, is answered from the held stamps without a node call, so a
  second viewer adds no node traffic. A frame can overtake the answer it
  follows (`seq > seqBase`): its stamp and tokens then replace the answer's,
  or the tokens are dropped where the two cannot be lined up, so the second
  viewer reads. A key the node answers `missing` or
  `denied` is not held for that connection.
- **Changes.** A node `push.changed` is checked against the node's `seq` and
  each change is published to every downstream connection holding its key,
  through the hub's per-connection path: coalesced, throttled and numbered in
  that connection's own `seq`, with `nodeId` on the change.
- **Inline transcripts.** The controller asks the node for `inline` on a key
  while any downstream connection takes it and the node offers version 2, and
  for `inlineState` likewise with version 3. The
  delta crosses the link once and is handed to each connection that asked;
  the others get the signal. When the last one that asked closes, leaves the
  key or stops asking, the union goes out again without `inline`.
- **Resync.** A node `seq` gap, a node `push.resync`, a new upstream
  `streamId` (the relay replaced or reopened its stream) or the relay's
  resync hint once the node has answered the current stream makes it send the
  union again and give every connection holding the node a `node-reset`
  resync. A stream that ends does the same, so the windows go back to their
  polling cadence; a set they send meanwhile waits up to 8 s for a stream and
  is then answered `unavailable`.
- **Release.** A key leaves the union when its last downstream subscriber
  drops it or closes. Closing a leaf scope sends an empty set on the owning
  command stream. The controller sends the smaller union and retries a failed
  final empty union with backoff until it is acknowledged or the upstream
  stream closes.
- **Bounds.** The union stays within the node's own limits (512 keys,
  16 topics); a key past them is answered `denied` / `limit`. `stop()` (with
  `NodePortal.stop`) releases every hold and answers every waiting set
  (invariant 15).

Two running backends exercise it in `mise run test:agent:federation:two-profile`
([agent-testing.md](../development/agent-testing.md#federation-between-two-profiles-remote-activity-relayed-events)):
two command-node windows viewing different sessions on the leaf, the relay
replacing its leaf stream while both are subscribed, then one window changing
its set and closing. The measured delivery and recovery are under
[Two profiles, one leaf](#two-profiles-one-leaf-2026-12-03).

## Client

`PushSubscriptionClient` holds one node's set and turns frames into change
notifications. One per node scope (`pushClientFor(scope)`); views use
`usePushSubscription(scope, topic, key, enabled, onChange)`, which returns
whether the subscription is healthy.

| State | Meaning | Views |
| --- | --- | --- |
| `connecting` | No `gateway.connected` seen yet. | Old cadence |
| `unavailable` | No offer (older backend) or the stream was refused. | Old cadence |
| `snapshotting` | A set was sent and not answered yet. | Old cadence |
| `live` | The newest set is answered and no frame was lost. | Recovery poll for `ok` keys |
| `recovering` | The stream dropped, a `seq` gap or `push.resync` arrived, or the set call failed (retried 1 s, doubling to 30 s). | Old cadence |
| `closed` | Disposed. | — |

Ordering rules (design D5): a frame is applied whatever the state of the set
call; a change for a key not in the set, or at or below the stamp the client
holds, is ignored; a duplicate `seq` is ignored. A gap invalidates all parts
of subscribed keys, then applies the frame and re-sends the set. The next frame
and the set answer can carry equal stamps even if the missing frame named
another part of that key. An answer for an older
`setRevision` is ignored. The first answer for a new key reads once, which
covers a change between the view's mount read and the registration; an answer
that names its views' tokens reads only a view that differs. A view that reads
once either way can wait for that answer instead of also reading on mount
(`usePushFirstRead`: only over a connected stream, 1.5 s at most, and again
for each new subscription: another scope, key or enable).
Nothing in the client infers that work completed from a stream closing: a
closed stream makes its keys unhealthy and cancels its set request. Each set
request has a 10 s deadline. Missing keys are retried while subscribed, with
backoff from 1 s to 30 s, so establishment can complete after the first set.

**Inline transcripts** (`NativeInlineTranscript`). The live view subscribes
with `inline`. Reads and frames travel on different connections, so either can
overtake the other, and one rule keeps them apart: nothing is applied to a
view while its read is in flight. Deltas queue (64 links, 128 Ki characters) and are lined up
with the view the read leaves:

| The held view is | The view |
| --- | --- |
| in the queued chain | applies what follows it |
| the newest one announced | has nothing to do |
| from a read, and no frame has named it yet | waits up to 1 s for that frame (`PUSH_INLINE_ALIGN_MS`), then reads |
| anything else | discards the deltas and reads |

The wait exists because a read during streaming usually answers with a view
newer than the last frame; reading again at once would only get ahead again,
for as long as text streams. A change that also names another part applies its
text at once and still reads that part, unless the part travelled too.

State deltas follow the same rule in a queue of their own and apply before the
text beside them, so a question or an approval never waits for text. That holds
during a read too: once its state part has answered, state deltas apply while
its transcript is still loading (`stateReadSettled`). A state
delta is applied through the same code as a read's answer.

Another node's scope (`role: "leaf"`) is routed through the window's command
scope (`pushRouteFor`): its client is built with `nodeId`, listens to the
command scope's stream, sends its set there with `nodeId`, and acts only on
changes and resyncs naming its node (or resyncs naming none). It is
`unavailable` on a stream whose offer lacks `nodes`, and treats a
`refused` / `unavailable` answer as recovering, retried with backoff; a
`node-reset` resync for its node retries at once. So its keys are healthy only
while the command node answers them. Its reads use the leaf's own transport,
which hears none of these frames, so each change first ends
[joined reads](remote-gateway.md#batched-invokes) there
(`NodeClient.endReadJoining`).

The live view (`useNativeAgentSession`) subscribes while it is enabled and
active. A change that its inline transcript does not cover invalidates its
coordinated read (and marks discovery due
when it names `discovery` or everything). While healthy, its demand is the
30 s recovery poll with no quiet backoff, and an activity announcement for
its own session does not read: the same announcement wakes the session's
observer, whose frame is the read. A stamp gap or reset still re-reads.
Unsettled discovery keeps its 2 s
or 5 s retry deadline. The session shows a recovery notice while the stream
or subscription is recovering. A recovery poll that finds a new projection
is counted as `recoveryFoundChange`.

## Metrics

Content-free (no keys, ids or revisions), in the gateway's
`/__orkestrator/metrics` under `push` and from `get_push_metrics`:
connections, connections with subscriptions, subscriptions and observed keys
by topic, frames, changes and frame bytes sent, changes published and
coalesced, changes sent with inline data (`inlineSent`), its bytes, and
the ones that fell back to a signal (`inlineDropped`), back-pressure holds, resyncs by reason, denials by reason, set
calls, refusals and superseded calls, pending entries and bytes, relayed-node
sets held (`nodeSets`), and per
topic the observers, reads, failed reads, changes and wakes. On a command
node the subscription controller adds `relayedNodes`
([Relayed nodes](#relayed-nodes)): nodes with held keys, keys held across
them, downstream sets, node set calls and failures, sets answered from held
stamps without a node call, changes fanned out, resyncs, node `seq` gaps and
`limit` denials. Counts only, never a node id, key or stream id. The frames
themselves are counted with every other event in the stream metrics
(`push.changed`, `push.resync`). The client keeps its own counters
(`pushDiagnostics()`): frames, ignored changes, duplicates, `seq` gaps,
resyncs, set calls, failures, refusals, recovery reads that found a change,
and inline changes received, applied and discarded (`inlineDiscarded` is a
view that had to read instead).
It also records time spent processing push frames and elapsed time from a
local invalidation to projection application.

## Measured result

A structural change of this kind needs a baseline before any code
([efficiency-harness.md](../development/efficiency-harness.md#rules-for-efficiency-changes)),
so the polling baseline was taken first (2026-11-15), and the layer was
measured against it on a deterministic fixture and live spec B (2026-11-19),
with real Claude (2026-11-28) and across two live profiles (2026-12-03). Every
figure is a count, a byte size or a time; no prompt, row content, token or
session id was recorded.

The acceptance targets were at least 90% fewer recurring requests per viewer
while quiet, no doubling of bridge reads for a second viewer, and a p95
observation latency under 250 ms on a local fixture. All three were met.

### The polling baseline (2026-11-15)

Taken with the two live specs the efficiency rules name for transport
changes, on isolated `dev:test` profiles on Mac A (Apple M5 Pro, 18 cores;
macOS, Apple silicon, other work running). The baseline used `a8b89f154` as its
base, with the live-tab spec edits for workload A. Those edits, including the
two-viewer case, landed in `0b89e9be4`. Before push, a visible running
Claude tab sent about 2.1 requests a second (to-do 1202, retired, task 4),
one combined read (`get_native_agent_live_update`) per 500 ms round.

**A. The named workload: `running-quiet`, real Claude (Haiku), 40 s window**
(`agent-tab-requests-live.spec.ts`), one visible tab while the turn waits on
a foreground `sleep`, so nothing in the session moves. The spec's
`running-quiet-two-viewers` case opens the same tab in a second browser
context during the same kind of wait, because push removes the per-viewer
multiplier. Session invoke wire bytes are the page's request and response
headers and bodies for session-scoped `/__orkestrator/invoke` calls; gateway
answer bytes count response bodies. The two-viewer case ran twice.

| Measure | One viewer | Two viewers, run 1 (first / second) | Two viewers, run 2 (first / second) |
| --- | --- | --- | --- |
| Requests | 88 (84 live updates, 4 discovery) | 87 / 88 (84 / 85 live updates, 3 / 3 discovery) | 84 / 83 (83 / 82 live updates, 1 / 1 discovery) |
| Requests a second | 2.20 | 2.17 / 2.20 (4.37 together) | 2.10 / 2.07 (4.17 together) |
| Session invoke wire bytes in 40 s | 228,813 (5.7 KB/s) | 219,830 / 222,065 (11.0 KB/s together) | 196,614 / 194,370 (9.8 KB/s together) |
| Live update answers (gateway) | 84; 126,739 B (1.51 KB each) | 169; 254,467 B (1.51 KB each) | 165; 193,350 B (1.17 KB each) |
| Discovery answers (gateway) | 4; 129,636 B (32.4 KB each) | 6; 194,808 B (32.5 KB each) | 2; 64,464 B (32.2 KB each) |
| Gateway handler time per live update | 2.2 ms mean | 1.5 ms mean | 1.5 ms mean |

A live update request body is 444 B. The reconnect case (page offline 6 s
and its event stream cut during a second running turn) made its first read
57 ms after the page came back online and showed the turn's answer without a
reload.

**B. A streaming turn, loopback model (credential-free), 20 s windows**
(`conditional-reads-live.spec.ts`): a loopback model streams a scripted turn
into the real Claude CLI and the real Codex app-server, 18 rounds of 5 s each
at 1.2 KB/s, then idle. Requests are bridge requests per window, counted by
route; "repeats" are state bodies byte-identical to the session's previous
one.

| Measure | Claude, one viewer | Claude, two viewers | Codex, one viewer | Codex, two viewers |
| --- | --- | --- | --- | --- |
| Renderer live updates per viewer | 40 (transcript `delta` 40, state `unchanged` 36) | 40 each (same split) | 40 (`delta` 39, state `unchanged` 36) | 40 each (`delta` 40, state `unchanged` 36) |
| Renderer bytes per viewer; round trip p50 | 169,721 B; 4 ms | 170,290 / 170,759 B; 4 ms | 138,108 B; 5 ms | 141,330 / 141,770 B; 5–6 ms |
| Bridge state polls; repeated bodies | 40; 36 | 80; 76 | 40; 1 | 80; 17 |
| Bridge requests per state poll | 5: state, `/questions`, `/plan-approvals`, `/interactions`, transcript | 5 | 5: `/status`, `/approvals`, `/interactions`, transcript, `/config` | 5 |
| Bridge transcript reads; snapshots | 40; 40 | 80; 61 | 40; 39 | 80; 63 |
| Transcript decoded / wire bytes | 1,574,907 / 51,246 | 6,598,340 / 147,620 | 1,457,500 / 50,213 | 6,904,394 / 157,835 |
| Mean bridge time: state / transcript | 0.12 / 0.29 ms | 0.09 / 0.29 ms | 0.13 / 0.33 ms (`/config` 0.59 ms) | 0.11 / 0.37 ms |
| Estimated delta / snapshot decoded bytes | 317,587 / 1,574,907 (5.0× smaller) | 465,178 / 6,596,497 (14.2×) | 310,281 / 1,457,404 (4.7×) | 494,292 / 6,902,745 (14.0×) |
| Backend's own: health probes; activity sweeps | 9; 10 | 10; 10 | 9; 10 | 9; 10 |

Idle, 30 s, one viewer: 3 live updates (all `unchanged`) and 2 discovery reads
on both platforms (Claude 64,283 B, Codex 20,481 B), so 3 state polls and 3
transcript reads at the bridge.

What the baseline showed, and what the design took from it:

- **Every viewer was a full poller.** Two viewers cost twice the renderer
  requests and twice the bridge reads: the shared coordinated read
  (`native-session-shared-reads.ts`) joins views inside one page, not
  across clients.
- **A quiet running turn was all waste.** In A, 84 live updates in 40 s
  answered nothing new.
- **Discovery was up to half of the quiet bytes.** Each Claude discovery
  answer in A was about 32 KB, a whole body rather than an `unchanged`
  answer. To-do 8151 (retired 2026-11-16) found the causes and made an
  unchanged renewal answer `unchanged`
  ([native-transcripts.md](native-transcripts.md#one-request-per-round)).
- **Streaming had to stay no more expensive.** Nearly every streaming round
  really had a change (transcript `delta` on 39–40 of 40), so push saves
  little there.
- **The bridge side was cheap per read but multiplied**: 0.1 ms a state read
  and 0.3 ms a transcript read, five bridge requests a poll, doubled per
  viewer. Claude's state body repeated on 36 of 40 streaming polls; Codex's
  changed on almost every one (1 of 40 repeated), so for Codex a revision is
  worth more as a change signal than as a saving.

Raw results were git-ignored under `output/agent-testing/push-quiet/`,
`push-baseline-claude/` and `push-baseline-codex/`. For a before-and-after
comparison, run on the baseline and push revisions on the same host. For
baseline workload A, apply the changes to
`e2e/agent-testing/agent-tab-requests-live.spec.ts` from `0b89e9be4` to
`a8b89f154` so the `running-quiet` filter also selects the two-viewer case.
Stop and reset each profile after the run.

```bash
# A: real Claude (billed), the host's Claude login
mise run dev:test --profile push-quiet --fixture --headless --credential-source claude --agent-platforms claude
ORKESTRATOR_AGENT_TEST_PROFILE=push-quiet ORKESTRATOR_AGENT_TEST_RUN_ID=push-quiet \
  ORKESTRATOR_AGENT_TEST_LIVE_TAB_REQUESTS=1 \
  mise run test:logged -- --name push-quiet -- bunx playwright test \
  --config e2e/agent-testing/playwright.browser.config.ts agent-tab-requests-live.spec.ts \
  --workers=1 --reporter=line --grep running-quiet

# B: credential-free loopback models (E10_PLATFORM=codex for Codex)
ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run dev:test --profile push-baseline \
  --fixture --headless --no-agent-credentials --agent-platforms claude,codex
ORKESTRATOR_AGENT_TEST_PROFILE=push-baseline ORKESTRATOR_AGENT_TEST_RUN_ID=push-baseline-claude \
  ORKESTRATOR_AGENT_TEST_E10_BASELINE=1 \
  mise run test:logged -- --name push-baseline -- bunx playwright test \
  --config e2e/agent-testing/playwright.browser.config.ts conditional-reads-live.spec.ts --workers=1
```

When the shell descends from a running Orkestrator, unset every inherited
`ORKESTRATOR_*`, `CLAUDE*` and `ANTHROPIC*` variable and `NODE_ENV` for
`dev:test`, `dev:login`, the spec and the clean-up: otherwise the profile's
Claude lookup follows `CLAUDE_CONFIG_DIR` into the real data directory.
`ORKESTRATOR_AGENT_TEST_TAB_REQUESTS_SKIP_RECONNECT=1` ends `running-quiet`
after its window, one billed turn fewer.

### Deterministic fixture

`apps/backend/tests/push-acceptance-fixture.ts` runs the real gateway on
loopback, the real push layer, `NativeAgentService` and `HttpBridgeProvider`
against an in-process fake Claude bridge that counts requests by route. Each
viewer is the live view's traffic: the real `PushSubscriptionClient` reading
a real SSE socket, background `get_native_agent_live_update` rounds at the
interval `nativeSessionReadDemand` gives, and an immediate read on a push
change or an activity announcement. Discovery reads are not modelled. One
manual clock drives the hub, the observer, the polls and the bridge.
"Before" is a backend whose streams offer no push, so the view keeps the old
cadence. Push runs against two bridges:

- **Cadence bridge:** a bridge with no observe stream or state revisions
  ([D7](#d7-bridge-revisions-are-the-change-signal)). The observer reads at
  the old cadence.
- **Revisions bridge:** its `?observe=1` frames carry `stateRevision` and
  `transcriptRevision`, one frame per change, and its state route answers
  `unchanged`. The observer is in `revisions` mode: it reads on the bridge's
  hints, at most once per 150 ms after its previous read (the shared
  spacing), plus a 30 s backstop.

All runs use a running Claude turn. Wire bytes are socket bytes,
uncompressed: requests and answers, plus SSE including HTTP framing.
Latency is the time from the bridge change to the read that shows it:
virtual time (cadence, throttle, coalescing window) plus this host's wall
time (Linux, other work running). p95 is nearest-rank.

The 250 ms p95 target for a streamed delta set the shared spacing
(`PUSH_KEY_THROTTLE_MS`, also the bridge wake floor) at 150 ms. With it,
streaming reads per viewer rise to one per frame, while a bridge round fell
from five requests to two.

| Measure | Before, 1 viewer | Before, 2 viewers | Push, cadence bridge, 1 viewer | Push, cadence bridge, 2 viewers | Push, revisions bridge, 1 viewer | Push, revisions bridge, 2 viewers |
| --- | --- | --- | --- | --- | --- | --- |
| Quiet 10 min: reads/min per viewer | 120 | 120 each | 2 | 2 each | 2 | 2 each |
| Quiet: wire bytes/min per viewer | 172,560 | 172,560 each | 2,876 | 2,876 each | 2,876 | 2,876 each |
| Quiet: bridge requests/min, all viewers | 600 | 1,200 | 600 | 600 | 8.2 | 8.2 |
| Streaming 20 s: reads/min per viewer | 120 | 120 | 117 | 114 | 383 | 383 |
| Streaming: wire bytes/min per viewer (HTTP + SSE) | 380,417 + 0 | 380,300 + 0 | 376,191 + 24,320 | 370,369 + 23,726 | 915,857 + 79,794 | 915,857 + 79,789 |
| Streaming: bridge requests/min (rounds in 21 s) | 600 (42) | 1,200 (84) | 600 (42) | 600 (42) | 766 (134) | 766 (134) |
| Streamed delta to view, p50 / p95 ms | 252 / 452 | 502 / 751 | 301 / 501 | 351 / 551 | 151 / 201 | 151 / 201 |
| Single unannounced change to view, p50 / p95 ms | 337 / 469 | 338 / 468 | 386 / 536 | 386 / 536 | 50.5 / 50.7 | 50.5 / 50.6 |
| Announced change to view, p50 / p95 ms | 1.3 / 2.2 | 2.5 / 2.9 | 51.9 / 52.2 | 53.1 / 53.4 | 51.9 / 52.0 | 53.1 / 53.3 |
| Announced: reads per change per viewer | 1 | 1 | 1 | 1 | 1 | 1 |
| Announced: bridge requests/min | 653 | 1,307 | 653 | 653 | 104 | 104 |

The phases:

- **Streamed delta:** the tail grows every 100 ms.
- **Single unannounced change:** one delta about every 3 s, with no backend
  announcement.
- **Announced change:** a state change that the backend also announces.

Bridge requests per round:

- **Cadence bridge:** five requests: the state route, `/questions`,
  `/plan-approvals`, `/interactions` and `/transcript`.
- **Revisions bridge:** usually two, the state route (answered `unchanged`
  when nothing moved) and `/transcript`. The side routes are read only after
  the state revision moved. In the quiet runs: 40 state and 40 transcript
  requests in 10 minutes, from the 30 s backstop and the recovery polls.

- **Quiet: 98.3% fewer reads and bytes per viewer.** All that is left is the
  30 s recovery poll, which found no change in any run. With a revisions
  bridge, the bridge's quiet cost falls too: from 600 requests a minute to 8.
- **A second viewer adds no bridge reads** with either bridge, quiet or
  streaming. Under polling, two viewers doubled them.
- **Revisions bridge: under 250 ms p95 for every unannounced change.**
  - A single change wakes the observer at once. The view has it inside the
    hub's 50 ms coalescing window: p95 51 ms.
  - In a continuous stream, a delta waits at most one 150 ms spacing for the
    observer's next read. Its frame goes out at the throttle deadline, which
    trails that read by the leading edge's 50 ms window: p95 201 ms.
  - At a 200 ms spacing the same run measured p95 251 ms.
- **Revisions bridge, streaming: one provider round per frame however many
  viewers read.** 134 frames, 134 rounds. A bridge hint no longer drops the
  observer's settled answer, so each viewer's read after a frame takes it.
  Dropping it on every hint cost 80 rounds in place of 42 at the old spacing.
  The rounds cost 766 bridge requests a minute: more than one polling viewer
  (600), less than two (1,200), and the same for any number of viewers.
- **Cadence bridge, one viewer: the bridge costs the same as before.** The
  observer reads at the old single-viewer cadence, 500 ms while a turn runs,
  so a streamed or single unannounced change still takes up to about 550 ms.
- **Two polling viewers were slower than one.** A reader that is behind gets
  the cached view while it refreshes, so alternating viewers see each other's
  last read (p50 502 ms against 252 ms).
- **An announced change is one read per viewer.** While the subscription is
  healthy, the view does not read on an activity announcement for its own
  session; the push frame that follows is the read. A stamp gap or reset, or
  an unhealthy subscription, still reads at once. Before this change, both
  invalidations read: two reads per change per viewer, and the first raced
  the woken observer for about one extra bridge round per change (760
  against 653 requests a minute).

Faults through the real gateway (`apps/backend/tests/push-acceptance.test.ts`).
In each case the view ends on the bridge's revision and the authoritative
tokens, with a healthy subscription:

- **Dropped stream:** the view returns to the 500 ms cadence, then
  re-subscribes on reconnect.
- **Duplicate frame:** ignored, and it costs no read.
- **`seq` gap:** an immediate full invalidation and one re-sent set.
- **Backend restart:** a new gateway and push layer start over the same
  storage, and every subscription answers a new generation. Nothing is left
  in the old layer. Run against both bridges. With a revisions bridge, the
  new observer reads on hints again.

### Bytes per streamed update

Measured on 2026-12-26 on Linux with `apps/backend/scripts/push-wire.ts`: the
fixture with a revisions bridge, gateway compression on, 60 s of pseudo-prose
(written English's repetition, so compression is not flattered) and one lean
viewer that is up to date. Bytes are at the client's sockets, HTTP/1.1, all
framing and headers included.

| Per streamed update (165 B of new text) | Signal and read | Inline |
| --- | --- | --- |
| Event stream | 20 B | 196 B |
| Read request | 567 B | 0 |
| Read answer | 772 B | 0 |
| **Total** | **1,360 B** | **196 B** |
| Updates; reads | 401; 401 | 401; 0 |

- **86% fewer bytes and no request.** The text reaches the view in one trip
  instead of three. The acceptance limit is 400 B.
- The fixture's client sends minimal headers. A browser's are larger: the
  [low-bandwidth review](../reports/2026-12-23-low-bandwidth-links.md) measured
  1,991 B per update for the signal and read over HTTP/1.1 with them, and the
  inline form has no request to add them to.
- `apps/backend/tests/push-acceptance-inline.test.ts` keeps the limit, the
  absence of reads, and the repairs below under test.

**A client behind on a 400 kbit/s link.** The same test puts a simulated link
of 50,000 B/s behind the real gateway, on the manual clock, and sends 128 KiB
of other events at once every 5 s while text streams:

| Measure | Result |
| --- | --- |
| Longest a push frame waited, itself included | 922 ms |
| Largest backlog a push frame was written behind | 41 KB |
| Changes published; frames sent; merged while waiting | 135; 87; 48 |
| Changes that fell back to a signal; resyncs; reads | 0; 0; 0 |
| The same bursts, 512 KiB each, at 100 Mbit/s: longest wait; resyncs | 0.1 ms; 0 |

These figures predate two later changes to the estimate, which now falls at
once and starts each backlog at 64 KiB or less
([D6.1](#d61-a-frame-waits-by-time-not-by-size)); they were not taken again.
The test holds the longest wait to 1.1 s, also on a link that slowed from
1 MB/s while it was idle.

Neither burst reaches the earlier fixed 1 MiB limit, so under it no frame
would have been held. A full 1 MiB at 400 kbit/s is 21 s.

### Slow consumer, thirty minutes

`apps/backend/tests/gateway-push-slow-consumer.integration.test.ts` (slow
tier) runs 30 virtual minutes:

- A running session streams throughout, and 192 KiB/s of other
  authoritative events share each stream.
- A slow viewer stops reading its real socket for 40 s of every minute.
- Every 5 minutes the slow view closes and another opens.
- A fast viewer reads throughout.

| Measure | Result |
| --- | --- |
| Peak gateway queue for the slow socket | 4.3 MB (1 MiB soft limit at the time, 8 MiB hard limit) |
| Peak hub pending | 2 entries, 342 bytes |
| Back-pressure holds; resyncs | 502–532; 0 |
| Fast viewer frames while the slow one stalled | 2,394 |
| Heap after each view cycle (MiB) | 47.6 at start, then 57.0, 57.9, 58.5, 59.6, 60.3; 55.6 with every view closed (another run: 56.9 to 59.0, then 55.4) |

Once the views close, the push connections, pending entries, observers and
gateway clients are all zero.

### Live spec B (loopback model, credential-free)

`conditional-reads-live.spec.ts` (Claude, `baseline` scenario) ran on an
isolated profile. The profile had stale Pi bridge sources from concurrent
edits, so it ran with `ORKESTRATOR_AGENT_TEST_ALLOW_STALE_BRIDGES=1`; this
Claude run does not use the Pi bridge.

- **Bridge state polls:** with two viewers, 40 in 20 s (the baseline had 80).
  With one viewer, also 40.
- **Renderer live updates while streaming:** 40 per viewer, the same as the
  baseline.

### Live spec A, real Claude (2026-11-28)

Baseline A rerun with push on Linux host A (x64, 16 cores, other work
running) at `a8e5ea708`, isolated profile `push-quiet-linux-host-a`
(`--headless`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`,
`--credential-source claude`), with the user's approval for three billed turns:
`running-quiet` sends two (the quiet turn and the reconnect turn) and
`running-quiet-two-viewers` one, each running a foreground `sleep`. The spec
selects the catalogue's Haiku entry. Both cases passed at the first attempt. The
spec does not record the `push` block, so a side process polled
`/__orkestrator/metrics` every 2 s and kept only that block; it started late, so
the one-viewer `push` figures cover 22.095 s of the 40 s window and the
two-viewer ones 38.221 s.

| Measure | Baseline A, one viewer | Push, one viewer | Push, two viewers (first / second) |
| --- | --- | --- | --- |
| Requests in 40 s | 88 (84 live updates, 4 discovery) | 5 (3 live updates, 2 discovery) | 5 / 4 (3 / 3 live updates, 2 / 1 discovery) |
| Requests a second | 2.20 | 0.12 | 0.12 / 0.10 |
| Session invoke wire bytes in 40 s | 228,813 | 17,223 | 17,221 / 15,587 |
| Live update answers (gateway) | 84; 126,739 B | 3; 3,326 B (1.1 KB average) | 6; 6,654 B (1.1 KB average) |
| Discovery answers (gateway) | 4; 129,636 B | 2; 33,670 B (16.8 KB average) | 3; 66,859 B (22.3 KB average) |
| `push`: frames; change entries; frame bytes | — | 1; 1; 260 B | 2; 2; 516 B (one change published, one frame to each viewer) |
| `push`: `native-session` observer reads; wakes; bridge wakes | — | 2; 3; 1 | 3; 3; 1 |
| `push`: subscriptions; observed keys; observers; bridge observers | — | 1; 1; 1; 1 | 2; 1; 1; 1 |
| `push`: back-pressure holds, pending entries, resyncs, denials, set refusals | — | all 0 | all 0 |
| Reconnect: first read after the page came back online | 57 ms | 51 ms | — |

- **96% fewer recurring reads per viewer**: 3 live updates per viewer in
  40 s. Each sampled push interval captured one real session change, and the
  read its frame triggered was one of the three.
- **One observer served both viewers**, and the change went out as one frame
  to each.
- **92.5% fewer session invoke wire bytes** for one viewer. Discovery carried
  most of what was left; the next run says why.

### Discovery answers in a quiet running Claude tab (2026-11-28)

The Linux host A averages (16.8 and 22.3 KB) were far above the few hundred
bytes an `unchanged` discovery answer costs, and the gateway's totals could not
say how many were `unchanged`. Measured per answer on Mac A at
`a8e5ea708` (two billed Haiku turns, Claude CLI 2.1.326, a profile with
`--no-host-seed --credential-source claude`, reconnect turn skipped):

| 40 s window | Discovery answers | `unchanged` | Snapshots | Bytes |
| --- | --- | --- | --- | --- |
| One viewer | 2 | 1 (481 B) | 1 (26,693 B) | 27,174 |
| Two viewers, first | 2 | 1 (481 B) | 1 (26,693 B) | 27,174 |
| Two viewers, second | 1 | 0 | 1 (26,693 B) | 26,693 |

Linux host A's totals fit the same split exactly: 33,670 = 481 + 33,189 and
66,859 = 481 + 2 × 33,189 (its command catalogue is larger).

- **What changed.** The first renewal after the view mounted (about 30 s
  later) found the turn's Claude CLI running: `mcp` went from no servers to
  one (48 to 1,004 B) and `runtime` from `detached` to `attached` (91 to
  113 B). The renewal was announced (`discovery-renewal`), so each viewer
  read once.
- **Why it was 26.7 KB.** A discovery snapshot is the whole view: `commands`
  21,304 B (53 commands), `models` 3,699 B, `mcp` 1,004 B, `runtime` 113 B.
  The 1.1 KB that changed resent 25 KB that had not.
- **The token path works.** Every read sent the token it held and the backend
  honoured it; an `unchanged` answer is token plus identity, 477 to 481 B
  whatever the view's size (`getDiscoveryUpdate`,
  `progressive-discovery.ts`).
- **Steady state.** On the loopback model (same day, a turn held in a `Bash`
  wait) the same change cost one 24 KB snapshot at the first backstop and
  every later backstop was `unchanged` (477 B): about 1 KB a quiet minute per
  viewer. A whole view goes again on each runtime change a view shows: a CLI
  launch, an idle detach, a change in the MCP server set or the command
  catalogue.
- **Mount bursts cost more than the quiet window.** With one viewer the mount
  produced 13 discovery answers (127,260 B) in 1.1 s, 10 of them snapshots
  as the catalogue settled (`loading`, `stale`, then two revisions). The
  second of two viewers received 3 identical `initial` snapshots (77,127 B)
  in 105 ms. Every round that is not a background round reads discovery
  (`claimExplicit`), and the read is not joined with one already in flight,
  so overlapping mount rounds send their reads without the token the first
  answer would have taught them.
- **A latent case.** A renewal whose only change is the runtime drift counter
  (`unknownEvents`) is stored and served but not announced (pinned by "does
  not announce a renewal whose only change is the runtime drift counter" in
  `service-progressive.test.ts`); the view's token then moves silently and
  the next 30 s backstop answers a whole snapshot. No drift appeared in
  these runs.
- **Scale and CPU.** An answer is one session's view, so it does not grow
  with sessions, environments or projects, only with visible tabs times
  viewers, installed commands and skills (about 400 B a command) and MCP
  servers. Building one is a cached read, a JSON serialization and a SHA-256
  of the view: 2 to 3 answers took 1 to 2 ms in total.

`agent-tab-requests-live.spec.ts` writes each discovery answer's
content-free shape (`running-quiet-discovery` and
`running-quiet-two-viewers-discovery` in `agent-tab-requests.json`).

**Since network-bytes 2011 (2026-12-12).** Both causes above are addressed.
A view sends a token per section (`sectionTokens`) beside its view token,
and the backend answers with every section's token and only the sections
whose token moved, so a runtime or MCP change no longer resends the command
catalogue (`mergeNativeAgentDiscoveryAnswer` puts the view back together; an
answer that leaves out a section the view does not hold under that token is
dropped and the next read is whole). In a fixture shaped like the run above
(120 commands, a 27,598 B whole view) a runtime-only change answered 729 B.
A discovery read that would start while another is in flight for the view
joins it (`NativeDiscoveryReads`, `native-discovery-reads.ts`), with one
trailing read only when a cause arrived after the joined read started or a
joiner asked for a forced read; overlapping mount rounds no longer each
send their own read. A request without `sectionTokens` (an older client) is
answered with the whole view, and a whole answer (an older backend) replaces
the view as before. The live mount burst has not been re-measured.

**Lean live-update parts (network-bytes 2006, 2026-12-12).** A streaming
viewer reads `get_native_agent_live_update` once per pushed frame, and most of
each answer repeated what it held. A view holding both views now asks for lean
parts (see [native-transcripts.md](native-transcripts.md#one-request-per-round)):
an `unchanged` part drops its token and identity, and a delta drops every field
equal to its base. On the deterministic fixture above (revisions bridge, one
viewer, 10 s of streaming, 68 reads each way) socket bytes per streaming read
fell from 2,384 B to 1,566 B (34 %) with the envelope alone, and to 1,312 B
(45 %) once streamed prose was carried once (network-bytes 2008), with the
same latency samples and no extra snapshot (`apps/backend/tests/push-acceptance-lean.test.ts`). An announced
state change, one field of a 2.8 KB state view (1.24 KB gzip), went from
3,903 B to 974 B per read as a field-level state delta (network-bytes 2010).
An all-unchanged answer body is under 200 B (it was 889 B). The live figures above were not
re-measured.

### Two profiles, one leaf (2026-12-03)

The [Relayed nodes](#relayed-nodes) controller was qualified on macOS
(arm64) using `7bf5f8aee` as the base, plus the qualifying test changes.
The case "relayed push subscriptions survive a replaced leaf stream and
a departing client" landed in `e2738acbe` in
`e2e/agent-testing/federation-two-profile.spec.ts`. The credential-free
harness (`mise run test:agent:federation:two-profile`) sends the leaf's Pi
turns to a loopback fake model. Two command-node windows, A and B, in
separate browser contexts each view their own Pi session on the leaf. The
spec reads their push frames off their main streams, their
`push_set_subscriptions` calls for the leaf off the network, and the relay's
upstream offer over a loopback forwarding link. Delivery runs from dispatch
to the first `push.changed` naming that session in the window. Six runs
passed: three of the case alone, three of the whole spec.

| Step | Result (six runs) |
| --- | --- |
| Both subscribe | Each window's set holds its own session only, answered `ok`. Controller: 1 node, 2 downstream sets, 4 keys (each view holds a `native-session` and a `workflow` key); the leaf observes 2 `native-session` keys. From the start of sidebar navigation, A's set was answered in 0.76–1.06 s (9.3–9.5 s for the leaf scope's first open after startup) and B's in 0.75–0.90 s. |
| 1. Both receive push | A's turn reached A in 145–230 ms, B's turn reached B in 176–209 ms, one change frame each; the other window received 0 changes for it. |
| 2. Relay replaces its leaf stream | A `watch_node_events` lease for a new prefix. Both windows got a `node-reset` resync 2–25 ms after the call and had their sets answered again with their key `ok` 10–53 ms after it. Controller: +1 resync, +1 set call to the leaf (the new stream's union), both windows' re-sent sets answered from held stamps, no set failure, no leaf `seq` gap. The next turns reached A in 140–200 ms and B in 140–150 ms, again only the viewing window. |
| 3. B changes its set to A's session | B's set without its own key was answered 78–182 ms from the start of sidebar navigation. Controller keys fell from 4 to 2. A turn on A's session reached both windows in 138–145 ms; a turn on B's session reached neither. |
| 4. B closes | The controller dropped B's set (`downstreamSets` 2 → 1) 38–50 ms after the context close started. The leaf then observed only A's session. A turn on A's session reached A in 140–145 ms. |
| Whole case, window A | 10–12 push frames (9–10 change, 1–2 resync), 0 `seq` gaps, 3 set calls for the leaf. |

How the case is built:

- **The clients are real app windows**, each viewing a leaf session in its
  remote workspace region, so the real `PushSubscriptionClient` routing
  (`pushRouteFor`), set revisions and `node-reset` handling are exercised.
  Protocol clients opened by the spec would be quicker and deterministic but
  would test a client written for the spec.
- **A watch for an unused prefix forces the stream replacement.**
  `NodeEventRelay.sync()` replaces a node's stream when a watched prefix is
  not covered by those it holds, so the spec leases `watch_node_events` for a
  prefix no event has, then releases it. That is the relay's own path, with
  no test hook in the backend; restarting the leaf or disabling the node
  would also end its session observers or the node link. The wire offer on
  the new stream identifies the replacement, and recovery requires a
  distinct offer, a set request after each window's reset and fresh reads of
  that window's transcript and state.
- **B moves to A's session rather than to nothing**, so A's key becomes
  shared and closing B tests the reference count that must keep it. The
  leaf's observed `native-session` keys must go 0, 2, 1 and stay 1 after B
  closes.

### Not measured

- **The host effect.** The polling baseline ran only on Mac A and the
  real-Claude push rerun only on Linux host A; the baseline's 2.2 requests a
  second agrees with 1202's 2.1, but the old commit was not rerun on
  Linux host A.
- **A real slow link.** The 400 kbit/s figures use a simulated queue in place
  of the socket's. How much a phone's kernel, Tailscale or a proxy holds beyond
  what the gateway sees was not measured
  ([Slow clients](remote-gateway.md#slow-clients)).
- **A link between two machines.** The two-profile case runs both backends
  on one host and loopback, so a slow or lossy link is not exercised, and
  the leaf's `seq` gap path (a frame the command node lost) is covered only
  by unit and relay tests, since nothing on loopback drops a frame.

### Rerun

```bash
# The table (about 10 s): before; push on a cadence and a revisions bridge; one and two viewers
mise exec -- bun apps/backend/scripts/push-acceptance.ts \
  [--quiet-minutes 10] [--streaming-seconds 20] [--announced 20] [--out result.json]
# Bytes per streamed update, signal and read against inline
mise exec -- bun apps/backend/scripts/push-wire.ts [--seconds 60]
# Budgets and faults (default tier)
mise run test:logged -- --name push-acceptance -- bun --cwd=apps/backend test \
  --preload ../../tests/setup-node.ts tests/push-acceptance.test.ts \
  tests/push-acceptance-inline.test.ts
# Slow consumer (slow tier); the file receives the figures above
PUSH_ACCEPTANCE_REPORT=/tmp/slow.json mise run test:logged -- --name push-slow-consumer -- \
  bun --cwd=apps/backend test --preload ../../tests/setup-node.ts \
  tests/gateway-push-slow-consumer.integration.test.ts
```

## Compatibility

The offer in `gateway.connected` is the capability: a client only subscribes
to a stream that offers version 1, and an older backend offers nothing, so a
current client keeps polling it exactly as before. An older client ignores
the extra field. Relayed-node sets follow the same rule one level down: a
client sends `nodeId` only to a stream whose offer says `nodes: true`, so an
older command node is never sent one and its window's leaf scopes keep
polling. An older node behind a current command node offers no push on the
relay's stream, and its keys are answered `unavailable`.

Inline transcripts are version 2 and inline state version 3, always offered
beside version 1. A peer that knows only version 2 is asked for, and gets,
transcripts alone:

| Older side | What happens |
| --- | --- |
| Client | Never sends `inline` (or `inlineState`), so it gets signals for what it did not ask for, and reads. |
| Backend | Offers version 1, or 1 and 2; the client sends the set it always sent. |
| Leaf behind a current command node | The command node never asks it for `inline`; windows get signals. |
| Command node in front of a current leaf | Offers its windows version 1 and never asks the leaf. |

## Design record

The layer was designed in to-do 8102 (retired 2026-12-06), which came from
to-do 1202 (retired) task 4 and to-do 6680 (retired) task 2. On 2026-11-14
the user (maintainer) chose push over long-polling or neither, scoped as a
general event layer that many kinds of data flow over, the live agent view
first, with reconnect, resume and back-pressure, a recovery poll kept only as
a safety net, and the bridge state revision from 6680 as its change signal.
The design (D1 to D13) and the baseline were written on 2026-11-15, and the
layer was built on 2026-11-19 on the user's ticket "Push live updates
efficiently with performance budgets". This section keeps the decisions
that still describe the built layer; the sections above describe the layer
itself.

### Goals and non-goals

Goals:

- One push channel per client connection carrying many topics, a
  subscription per topic and key, so a new live surface adds a topic rather
  than a poller.
- A quiet surface costs nothing but a slow recovery poll; a busy one costs
  no more than polling did, within the latency target (see
  [the throttle](#d62-the-throttle-is-150-ms-not-500-ms)).
- Every missed change is detectable and recovered from the authoritative
  read the surface already has (root `AGENTS.md` invariants 3, 4, 6, 7, 8
  and 11).
- One contract for the Electron window, the browser and iOS gateway clients,
  and node scopes reached through a command node.

Non-goals:

- Carrying every surface's data in frames. Only a session's transcript and
  state deltas travel in them ([D4](#d4-a-frame-may-carry-a-bounded-delta)).
- Replacing terminal output streams, the transcript window contract or the
  bridges' own protocols.
- Shims for older peers (the user's decision). The offer alone decides
  ([Compatibility](#compatibility)): an older peer offers nothing and is
  polled as before.

The layer composes pieces that already held the transport invariants: the
authenticated event stream with its replay ring, cursor echo and per-client
write limits, and its shared client core
(`packages/protocol/src/gateway-event-stream.ts`); the node relay
(`NodeEventRelay`); the stamped `native-agent-session-activity` and
`resource-changed` invalidations; the view-sync contract; the bridges'
content-free observe streams; and the conditional reads that already
answered `unchanged`. See
[event-snapshot-recovery.md](event-snapshot-recovery.md).

### D3. Subscribing is a command naming the stream

Frames ride each client's existing authoritative stream, and a client sets
its whole subscription set with `push_set_subscriptions` naming the stream's
`streamId` ([Wire contract](#wire-contract)).

- **A command naming the connection's `streamId` (chosen).** Pros: no
  reconnect to change topics; checked by the same command auth as the read
  it replaces; reaches other nodes through the command node (D10). Cons: a
  connection-scoped id to validate, and the set is re-sent after each
  reconnect.
- **Topics in the stream URL (`?topics=`).** Pros: simplest. Cons: every
  mount, unmount or tab switch reconnects the stream that carries every
  other event; URL length bounds the set.
- **A separate WebSocket for push.** Pros: bidirectional. Cons: a second
  connection, auth path and reconnect ladder, which the layer exists to
  remove.

The command is a registered `system` command (so grants, the manifest and the
domain client know it), but the gateway answers it, because only the gateway
knows which credential opened the stream; the registry handler refuses an
in-process caller.

### D4. A frame may carry a bounded delta

A change names a topic, a key, a stamp and the parts that moved. A session's
transcript or state change may also carry the delta, for a subscriber that
asked for it ([Inline transcripts](#inline-transcripts),
[inline state](#inline-state-and-view-tokens)). Everything else is read.

The first version of this decision (2026-11-15) was that a frame is a change
signal and never data: payloads keep one source of truth and one size bound, a
dropped frame costs one read, and no type needs its own wire format. On a slow
link that cost three trips and about 2 KB for 170 B of text, and by then the
lean delta existed, so the format was already written. The user reopened it on
2026-12-24 on the
[low-bandwidth review](../reports/2026-12-23-low-bandwidth-links.md).

- **Bounded deltas with a base token, negotiated by push version (chosen).**
  Pros: one trip and 196 B per update instead of three and 1,360 B
  ([measured](#bytes-per-streamed-update)); between nodes it crosses the link
  once for every window; a delta whose base is not held is refused, so a
  missed, repeated or reordered frame costs a read and never text. Cons: a
  second delivery path that has to be lined up with reads, hence the queue and
  the off switch.
- **Signals only, with fewer headers and requests.** Pros: one path. Cons:
  three trips per update remain, and the trip is what limits a phone.
- **Snapshots in frames.** Pros: no base to match. Cons: a transcript window
  is far past any frame bound.

What the chosen option left open, and how it was settled:

- **Asked for per subscription, not per stream.** A window may hold one session
  in a view that applies deltas and another in one that only watches state;
  the second would receive text it cannot use.
- **The read's own delta and tokens, not a compact form.** The review measured
  390 B for the lean delta and 202 B for a compact form with a new token
  scheme. As built, the lean delta with message patches and the read's own
  tokens measures 196 B, so a second token space was not needed.
- **Merged as a chain, not recomputed.** While a frame waits the hub appends
  deltas; it holds no transcript and cannot merge their contents. Pros: the
  hub stays free of transcript logic. Cons: a chain grows until its bound,
  after which the client reads once.
- **8 KiB per change.** Half a frame, so a delta never crowds out other
  sessions' signals, and about 50 times the measured update. Something larger
  is a new row or a tool result, where one read costs little next to the data.
- **On by default, with an operator switch.** The signal path stays in use for
  every other change, so turning deltas off runs well-used code.

**Session state (added 2026-12-27, ork-1175).** State carries approvals,
questions and completions, so it was left out at first.

- **The read's own state delta in the same form (chosen).** Pros: one
  mechanism, one set of bounds and one apply path with the read; a delta whose
  base is not held is refused, so a stale state can never be shown as new; an
  approval arrives one trip sooner. Cons: a fourth fact to line up (state and
  text can be from different reads), hence the separate queues.
- **State stays a read.** Pros: nothing to line up. Cons: every turn end,
  question and approval costs a slow link another round trip.

**Discovery stays a read.** A change in one section is already answered with
that section alone, it is rarely urgent, and the backend refreshes it only
because a read asks, so carrying it would save little and need a second reason
to refresh.

### D5. One `seq` per connection, never reset

Set answers come back on the invoke response and frames on the event stream,
so either can arrive first. `seq` is contiguous for the life of the
connection and the answer's `seqBase` marks where a new set took effect.

- **Monotonic per connection, with `seqBase` (chosen).** Pros: gap detection
  does not depend on which channel arrives first; a `seq` of 1 can only mean
  a new connection; a set change needs no epoch in every frame. Cons: a
  frame sent under the old set can reach a client after it changed its set,
  costing at most one redundant conditional read.
- **Reset `seq` on every answer and put `setRevision` in every frame.** Pros:
  frames from a superseded set can be dropped exactly. Cons: larger frames;
  the client must hold frames until their answer arrives before it can check
  contiguity, and a reset looks like a gap whenever a frame overtakes its
  answer.

A review of the draft found the first version reset `seq` at every answer
while `seqBase` assumed it did not; the monotonic rule replaced it.

**Hidden documents unsubscribe.** The draft kept a hidden document's
subscriptions and deferred its reads. Because the observer's reads touch
provider liveness (the tab-facing routes in
[bridges/AGENTS.md](../../bridges/AGENTS.md)), a hidden document sends an
empty set instead, so nothing keeps an unwatched session attached; returning
re-subscribes and the answer's stamps say what moved.

### D6. Back-pressure is a coalescing map

Pending changes per connection are a map keyed by subscription holding the
latest stamp and the union of parts, so their size follows the subscription
count, not the change rate; every drop becomes a `seq` gap or a
`push.resync`, never silence ([The hub](#the-hub)).

#### D6.1. A frame waits by time, not by size

Changes first waited only past the gateway's 1 MiB soft limit, which is 21 s
on a 400 kbit/s link, approvals included.

- **About a second of the client's own drain rate, from 16 KiB to 1 MiB
  (chosen).** Pros: the same delay for every client; measured without the
  client's help. Cons: the rate is an estimate, and it sees only the gateway's
  own queue. Holding a frame is a 250 ms retry and a merge, never a desync, so
  a wrong estimate costs a fast client a short wait and nothing else. Too
  high an estimate is the costly mistake, so it falls at once and rises by
  halves, and each new backlog starts at 64 KiB or less.
- **A smaller fixed limit.** Pros: simple. Cons: any size that is a second on a
  phone is a few milliseconds on a LAN, so bursts would hold fast clients.
- **A client acknowledgement.** Not added, for now. Pros: it would also count
  bytes in the kernel, a proxy or a tunnel. Cons: each one is a request, about
  1 KB of upload on the link's weaker direction, which is what inline
  transcripts removed. Streamed text needs about 1.3 KB/s (6.7 updates of
  196 B), far under a 50 KB/s link, so it does not build that backlog itself; a burst of other events can.
  Reconsider it if a real phone shows stale text while the gateway's queue is
  empty.

Terminal output keeps the 1 MiB limit, for the reason in
[Slow clients](remote-gateway.md#slow-clients).

#### D6.2. The throttle is 150 ms, not 500 ms

The draft recommended 500 ms per key, the polling rate while streaming. The
build ticket's p95 target, under 250 ms on a local fixture, also applies to a
continuously streamed delta: at 500 ms the fixture measured p95 551 ms, at
200 ms 251 ms and at 150 ms 201 ms. The per-key throttle and the bridge wake
floor now share `PUSH_KEY_THROTTLE_MS` = 150 ms, and a throttled frame goes
out at its deadline without a second coalescing wait.

- **150 ms (chosen).** Pros: meets the target with margin; a bridge round is
  two requests, so the bridge still costs less than two polling viewers.
  Cons: while streaming each viewer reads up to once per frame (383 a minute
  against 120 polling), and one viewer's bridge cost rises from 600 to 766
  requests a minute.
- **500 ms.** Pros: fewer reads while streaming. Cons: misses the latency
  target by more than double.
- **250 ms.** Pros: smoother than 500 ms. Cons: still misses the target.

A bridge hint also stopped dropping the observer's settled answer (doing so
cost one extra provider round per frame); backend-originated invalidations
still drop it.

### D7. Bridge revisions are the change signal

Every HTTP bridge keeps a per-session `stateRevision` and a separate
`transcriptRevision`, carries both on its `?observe=1` frames and answers a
matching `knownStateRevision` with `unchanged`
([bridges/AGENTS.md](../../bridges/AGENTS.md#state-revisions), the
[wake rules](#the-native-session-topic)). Each bridge has a revision harness
test that fails when a mutation changes the state read without moving the
revision (`session-state-revision.test.ts` for Claude, `state-revision.test.ts`
for Codex, Cursor and Pi, `acp-state-revision.test.ts` for ACP).

- **How it is exposed: on the existing observe stream, plus a known
  revision the state route answers `unchanged` to (chosen).** Pros: reuses
  the content-free observer the backend already keeps connected; the
  conditional read keeps working when a wakeup is missed. Cons: every state
  mutation site in five bridges moves it, with a test per bridge. A new
  bridge push route would be purpose-built but a second stream per bridge.
- **The side routes fold into the revision (chosen).** Questions, plan
  approvals, interactions, approvals and Codex's `/config` move the same
  revision, so one `unchanged` answer replaces the state and side-route
  requests and a poll with nothing new costs two bridge requests (state and
  transcript) instead of five. Revisioning the main body only would touch
  fewer sites but keep three side-route requests per poll.
- **Pi's composer and model list have their own `composerRevision`** and are
  sent only when it moved (the user's decision), which removes the largest
  repeated body (130 KB with 300 models on the fake bridge) at the cost of a
  cached composer per session in the backend.
- **A read-time digest backs every bump (chosen over bumps only).** Each
  state read also digests what it returns and moves the revision when the
  digest differs, so an `unchanged` answer is always correct even where a
  mutation site was missed; a missed bump costs latency up to the 30 s
  backstop, never a stale view. The cost is one digest per state read; with
  bumps only, a forgotten site would keep a stale body indefinitely. The
  harness tests still catch missed sites.
- **The transcript keeps its own revision**, because it can change while the
  state does not.

**The observer behind each subscribed session.** The draft made bridge
revisions the first migration step. The build put a backend observer per
subscribed session in front of them: it reads the live update with its own
tokens, wakes on the session's activity announcements and invalidations, and
announces a change when a token moves; viewers' follow-up reads take its
settled answer ([Sharing the observer's read](#sharing-the-observers-read)).

- **Backend observer (chosen).** Pros: works for every provider with no
  bridge change; one provider read per session per round however many
  viewers; quiet sessions cost nothing on the wire. Cons: on a bridge
  without revisions a quiet session is still read at a single viewer's old
  cadence.
- **Bridge revisions alone.** Pros: a quiet session costs no bridge read.
  Cons: five bridges' mutation sites and harnesses before any client
  benefits.

Bridge revisions landed the same day, so on a bridge that announces them the
observer reads only on its hints plus the 30 s backstop, and the cadence is
the fallback. OpenCode uses its own API and stays on the cadence. See
[Open questions](#open-questions) for its event stream.

### D8. The recovery poll

- **30 s while the subscription is healthy, the old cadence while it is not
  (chosen).** Pros: a broken channel degrades to polling, never worse. Cons:
  two modes to test.
- **No poll while healthy.** Pros: fewest requests. Cons: a silent bug in
  the layer would freeze a view; the user's decision keeps a recovery poll.

So the 500 ms and 1.5 s rounds and the quiet ladder were kept, not removed:
they are what a view uses with no offer, a dropped stream or a gap being
recovered. A recovery read that finds a change no frame announced is counted
(`recoveryFoundChange`, by topic), so a silent bug shows as a counter.

### D9. Which surfaces moved

The order was by exposure, highest first, from the code's cadences in
[recurring-work.md](recurring-work.md): C23 (2 s whenever the environment
toolbar has an active tab), C24 (1.5 s, also while hidden), C22 (2 s), C05
and C21 (4 s), then the surfaces the ticket named (environment lifecycle,
attention, workflow status, command output).

- **Move only surfaces with a poll to retire (chosen).** Pros: every move
  saves requests. Cons: event-led views keep relying on the replayed
  `resource-changed` events, which already have gap recovery. Subscribing
  every workflow view would be one mechanism everywhere but would add
  observer reads with no poll removed, so the pipeline, Multi Review, graph
  run and scheduled-job views gained no subscription.
- **Polls left in place**, none on a surface the ticket named: C06 (review
  validation output, 2 s in a modal), C02 (Files panel, already
  revision-led) and C07 (initialization logs, already shared across clients
  in the backend).
- **`attention` is an urgent part**, so an approval or question goes out
  within the coalescing window even while the same or another key is
  throttled, and a verbose session cannot delay another session's decision.
- **The tool-output tail rides the session's observer** instead of reading
  the provider again; a settled call expanded after it finished still uses
  the full detail read, because question, wakeup and artifact parsing need
  the whole output.
- **Auto-pipeline is a `workflow` kind with a digest** rather than a topic
  of its own: it reuses the topic's baseline, join, retry and release logic
  at the cost of more wake sources. The service announces its own changes
  (`onAutoPipelineChange`) rather than through a new `resource-changed`
  kind, which would have widened the broadcast every client receives.
- **Reviewer transcripts are announced by their bridge's hints**, with no
  backend read, so the viewers' conditional read is the only bridge read
  and two viewers cost one hint; the cost is one more observe stream per
  Multi Review environment and agent while a reviewer view is subscribed. A
  backend observer polling the conditional read would add its own read to
  each viewer's on every change, so it is only the fallback for a bridge
  without revisions. `transcript` is spaced 1 s per key because the views
  are glance views over a bounded tail.

### D10. The command node owns a leaf's subscriptions

`NodeEventRelay` keeps one upstream stream per node for every lease that
watches it and may replace it when a new prefix is added. If each window
sent its set to the leaf on that shared stream, two windows viewing
different sessions would replace each other's set and their independent
`setRevision` values would make the leaf ignore one of them
([Relayed nodes](#relayed-nodes)).

- **A subscription controller on the command node that unions and
  reference-counts downstream sets over the shared leaf stream (chosen).**
  Pros: works with the relay as built; one subscriber per key at the leaf
  however many windows view it, so a second viewer adds no leaf traffic; one
  `setRevision` writer per upstream stream. Cons: a fan-out component with
  its own bounds and tests; a leaf gap resyncs every window viewing that
  node.
- **A leaf stream per downstream client.** Pros: no shared state. Cons: it
  abandons the relay's one stream per node or runs a second relay path, and
  leaf connections and frames multiply per viewer.

Every leaf scope subscribes through the command node, including one a
browser reaches directly, which before held its own leaf connection; against
a command node that does not offer `nodes: true` its keys poll. A
subscription is checked like the read it replaces: each key is resolved by
the same lookup, and a key the caller could not read answers `denied` or
`missing`. A workspace grant is refused a `nodeId` set.

### How it is tested

- **Protocol:** `push-events.test.ts`, `push-client.test.ts`,
  `push-client-nodes.test.ts` and `push-inline-transcript.test.ts` in
  `packages/protocol/src` (set order, `seq` gaps, resyncs, frames that
  overtake their answer, node routing, lining deltas up with a view).
- **Backend:** `push-hub.test.ts` and a test per topic in
  `apps/backend/src/core/push/` (throttle, coalescing bounds, limits,
  per-connection cleanup, unsubscribed keys costing nothing), the per-bridge
  revision harnesses (D7), and the acceptance fixture and slow-consumer run
  under [Measured result](#measured-result).
- **Inline transcripts and backlog, end to end:**
  `apps/backend/tests/push-acceptance-inline.test.ts`, with the renderer's own
  controller, two windows behind a relay, older peers, the off switch and a
  simulated slow link.
- **Web:** `useNativeAgentSession.push.test.tsx`,
  `native-inline-transcript.test.ts`,
  `push-subscriptions.test.ts`, `web-gateway-push.test.ts` and a
  `*.push.test.tsx` per subscribing view (frame-driven reads, the 30 s
  recovery poll, the fallback cadence while unhealthy).
- **Live:** baselines A and B, and the two-profile federation case.

### Open questions

1. **Recovery poll length.** 30 s while healthy (D8), or longer once the
   `recoveryFoundChange` counter has stayed at zero for a release.
2. **Discovery in the topic.** Built as a part of `native-session`; a topic
   of its own would let a discovery-heavy surface subscribe without the
   transcript.
3. **OpenCode's change signal.** Whether OpenCode 2's own `/api/event`
   stream is enough as a change signal for every part, or OpenCode sessions
   keep a faster recovery poll. The request count per observer round is
   known (efficiency item 2005, finding T-2, 2026-12-06; harness workload
   `q-opencode-observer-round`, `scripts/efficiency/workloads-opencode.ts`,
   against the in-process fake server). Before 2005 one idle round
   (transcript window with its previous token, state snapshot, pending
   interactions) made 8 requests with the event stream live, 4 of them
   `GET /api/session/:id` (2 one-row message reads, the permission and form
   lists), and 11 with the stream down (4 session reads, 3 message reads,
   `/api/session/active`, `/api/experimental/job`, permission, form). After
   2005 a combined round shares one session read with the stream live or
   down: the live round makes three requests (session, permission, form) and
   reconciles the revert marker before a matching transcript token is
   accepted, and the stream-down round makes eight. Running rounds are
   500 ms apart. The base idle interval is 1.5 s, and successive unchanged
   idle rounds back off through 3, 5, 10 and 15 s. Use the interval in effect
   when estimating traffic from the per-round counts.

The draft's other open questions are settled: the throttle (D6.2), and
window-level subscriptions in Electron, where each window keeps its own push
stream (held for it in the main process on the IPC transport,
[`push_set_subscriptions`](#push_set_subscriptions)).

## Related

- [event-snapshot-recovery.md](event-snapshot-recovery.md): the transport
  recovery contract this extends, and the push stamp in its sequence table.
- [recurring-work.md](recurring-work.md): C01, the live view's cadence.
- [agent-testing.md](../development/agent-testing.md#live-requests-of-a-running-agent-tab):
  the specs that took the baseline.
- To-do 8102 (retired 2026-12-06): the original design draft, task records
  and decision log,
  `git show 5124c9a58:docs/todo/transcripts-and-observation/8102-push-event-layer.md`.
- To-do 8151 (retired 2026-11-16), discovery reads during a quiet turn,
  found by the baseline:
  `git show eb32124cc:docs/todo/transcripts-and-observation/8151-discovery-reads-during-a-quiet-turn.md`.
- To-do 1202 (retired 2026-11-10) task 4:
  `git show 76a0bb93a^:docs/todo/cross-cutting/1202-efficiency-review-follow-ups.md`.
- To-do 6680 (retired) task 2:
  `git show 1ac78be57^:docs/todo/transcripts-and-observation/6680-conditional-reads-and-deltas-measured.md`.
