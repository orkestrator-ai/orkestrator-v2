# Bridge instructions

These rules apply to every bridge under `bridges/` and to the backend code that
calls them (`apps/backend/src/core/http-bridge/provider*.ts`,
`bridge-session-close.ts`, the activity sweep). The root
[`AGENTS.md`](../AGENTS.md) still applies; each bridge directory adds its own
`AGENTS.md` for engine-specific rules.

## Session surface routes

- Never poll a tab-facing route from a background reconciler. `/session/:id` and
  `/session/:id/status` are liveness touches — the codex bridge refreshes
  `lastAccessed` (which is what `detachableThreads` reads) and the claude bridge
  additionally hydrates the transcript. The backend's activity sweep runs every
  two seconds for every persisted session, so polling those would put idle
  detaching and transcript eviction permanently out of reach. Both bridges
  expose `GET /session/:id/activity` for exactly this: no touch, no hydration,
  no re-attach. Anything else the backend wants to poll needs the same
  treatment.
- The activity answer may carry an opaque `contentRevision` (Claude and Codex
  do). It must move whenever what a session view shows changes without an
  activity change (transcript rows, background-task snapshots, async
  questions), stay equal otherwise, and stay O(1) and no-touch. Never let
  computing it fail the read: omit the field instead. The backend announces a
  change on an idle session from it, and only a session that reports one may
  back off on the client.
- A bridge that bounds `asyncQuestionItemIds` may also send an opaque
  `asyncQuestionEpoch` (Codex does). It must change whenever an ID leaves the
  list other than by newer IDs pushing it out (a rewind, a superseding
  coordinator follow-up), and stay equal through overflow. The backend keeps
  an unanswered ID a full list no longer names only while it is unchanged.
- `GET /event/subscribe?observe=1` is the backend observer's stream, served
  by every bridge and the only stream any of them serves (no `observe=1` is a
  400). Claude and Codex serve it from their Hono routes; Cursor, Pi and the
  ACP bridge through `BridgeObservationHub`
  (`@orkestrator/protocol/node/bridge-observation-stream`). Frames carry only
  the event type, the cursor `id:` and
  `{"sessionId","stateRevision","transcriptRevision"}` (see
  [State revisions](#state-revisions)), the `connected` frame confirms
  `"observe": true` and `"revisions": 1`, and nothing is retained for replay.
  It is a wakeup hint, never a source of activity or state, and like
  `/activity` it must not touch, hydrate or re-attach anything. Publishing a
  frame is synchronous and never awaits, so it is safe in an SDK listener; a
  subscriber that cannot drain is closed, not queued.
- `GET /session/:id/transcript/output?locator=&mode=&limit=` slices the exact
  body named by a transcript detail locator before sending it. It uses the same
  transcript source and stale-locator checks as `/transcript/detail`, answers
  an unknown session in band, and leaves completion to the backend projection.
  Only 404/405 indicate a bridge that predates the range route.
- `/session/:id/activity` answers an unknown session **in band** as
  `{"activity":"missing"}` and never 404s. The backend reads a 404 there as "this
  bridge predates the route" and fails the environment; if 404 also meant "session
  gone" it would delete a live session mapping against an older bridge. For the
  same reason the claude bridge answers a failed existence probe `idle`, never
  `missing` — an error is not evidence of deletion. Every HTTP bridge's
  `POST /sessions/activity` batch route answers each id from the exact same
  no-touch read (never omitting one: an unreadable id is `unavailable`), and
  only a 404/405 on that route means "older bridge".
- `GET /session/:id/dispatch?requestId=` answers `dispatched` **only** on an
  explicit positive from that bridge's own dispatch journal. It answers `lost`
  **only** where the prompt route would refuse the id with 410
  `dispatch-outcome-lost`: a record an earlier process left without an outcome
  (Claude's `restoredDispatchedRequestIds`, the ACP, Cursor and Pi journals'
  `ambiguous`), never a local reply, and never over a `dispatched`. No record
  in a journal that is not complete (below), a record that may still run (the
  codex journal's `prepared`), an unreadable journal and a missing route are
  all `unknown`. The backend confirms a parked
  dispatch on `dispatched` and retires it on `lost` (cleared, never recorded as
  run, the draft's id released); `unknown` leaves it parked. Neither `lost` nor
  `unknown` means "never sent": reporting a lost record that way would have it
  run the same turn twice. `absent` does, and is an assertion too: answer it
  only while the session's journal is complete — created by this bridge, every
  claim written to disk before its handover, loaded cleanly, nothing evicted,
  trimmed or skipped since — and the id has no record of any state. The
  backend then re-sends a recovered request under the same id (to-do 0223, retired), so a
  wrong `absent` runs a turn twice: when unsure, answer `unknown`. An adopted
  or resumed session is never complete. Like `/activity`, it must never touch
  liveness, hydrate or re-attach. A bridge that reports restart interruptions
  (Claude, Codex) adds `pending: true` beside `dispatched` while that request's turn is
  still in flight and `pending: false` once it finished; the backend lets a
  restart notice naming another request stand aside only for a `pending`
  request, so never report a finished request as pending.
- A `GET /session/list` error body reaches the user as it stands: the backend
  passes its `error` on as the whole message (`readBridgeResumableSessions`) and
  the resume dialog prints it as plain text under its heading. Keep it a short,
  fixed, content-free reason. A bridge that bounds the read must answer within
  the backend's `BRIDGE_SESSION_LIST_TIMEOUT_MS` (35 s), or the backend gives up
  first and the reason is lost.
- Prompt dispatch and `POST /session/:id/attach` share the same client timeout,
  because they do the same work. A bridge with no attached agent process pays a
  full spawn plus `initialize` plus `session/load` on whichever request arrives
  first; budgeting the prompt at the 30s default aborted cold dispatches
  mid-flight and reported them to the user as unresolvable. Attach exists to
  move that cost *outside* the at-most-once window, where a failure is
  unambiguous — nothing journaled, no prompt written. It must never dispatch a
  turn, and callers must treat it as best-effort: the prompt request performs
  the same work and is the one that answers authoritatively.
- A parked dispatch blocks its whole session, not just the prompt that created
  it: storage refuses every other request id until it is settled. Surface both
  ways out — retry under the same idempotency key, or discard — rather than the
  storage-level refusal, which names an invariant the user cannot act on.

## State revisions

The change signal between a bridge and the backend
([design D7](../docs/architecture/push-events.md#d7-bridge-revisions-are-the-change-signal);
the contract is `@orkestrator/protocol/bridge-state-revision`). The
backend's push observer reads a subscribed session only when its bridge says
it moved, so a quiet session costs no bridge read beyond a 30 s backstop.

- **`stateRevision`** (`<bridge process generation>:<counter>`, kept by
  `BridgeStateRevisions` in `@orkestrator/protocol/node/bridge-state-revision`)
  is per session and moves on every change of anything the backend's state
  read returns. These fields **share** it, per bridge:

  | Bridge | State route | Side routes folded into the same revision |
  | --- | --- | --- |
  | Claude | `GET /session/:id` (not `lastActivity`) | `/questions`, `/plan-approvals`, `/interactions` |
  | Codex | `GET /session/:id/status` (not `messageRevision`, `contentEpoch`) | `/config` (not `durable`), `/approvals`, `/interactions` |
  | Cursor | `GET /session/:id/status` with its composer (not `revision`) | `/approvals`, `/interactions` (not their `revision`) |
  | ACP/Grok | `GET /session/:id/status` with its composer (not `revision`) | `/approvals`, `/interactions` |
  | Pi | `GET /session/:id/status` (the composer as `composerRevision`) | `/queue`, `/approvals`, `/interactions` |

  The excluded fields are liveness (`lastActivity`, which the read itself
  moves), a field the backend's state read never takes (`durable`) or the
  transcript's own revision. Pi keeps `revision` in its state, so a Pi state
  revision also moves with its transcript.
- **Independent revisions.** `transcriptRevision` is the transcript's own,
  opaque and printable: it moves whenever the transcript route's answer would
  (Claude: `readTranscriptVersion`'s epoch and revision; Codex: engine
  generation, `contentEpoch` and `messageRevision`; Cursor, Pi and ACP: their
  transcript token's sources). It can move while the state does not, and the
  reverse. Pi's **`composerRevision`** is the composer and model list's own:
  `?knownComposerRevision=` naming the current one leaves `composer` out of a
  full `/status` body.
- **The conditional read.** The state route answers
  `{ "unchanged": true, "stateRevision" }` to a `?knownStateRevision=` that
  is still current, and the backend then reuses its complete cached read
  (`apps/backend/src/core/http-bridge/state-revision.ts`). Without the query
  every body is today's plus `stateRevision`, so an older backend and the
  backend's full `interactiveSnapshot` read are unaffected; an older bridge
  that ignores the query is read in full, as before.
- **Two inputs move a revision, and both are required.** Every mutation
  (or the event fan-out that announces it) calls `bump` synchronously, before
  its frame is published: that is what the stream carries, so it is how the
  backend learns of a change without reading. And the state route `settle`s
  the revision against a digest of exactly what it returns, so the
  `unchanged` answer is always true even where a bump was forgotten; a
  forgotten bump costs push latency up to the backstop, never a stale view.
  Never put a field that moves on every read (a timestamp, a counter of
  reads) in the digested content, or the revision moves on every read.
- **The harness keeps it honest.** Each bridge has a revision harness test
  (`expectStateRevisionMoves`) that snapshots the state read before and after
  every mutation path its tests drive and fails when the body changed but the
  peeked revision did not: Claude `routes/session-state-revision.test.ts`,
  Codex `state-revision.test.ts`, Cursor `state-revision.test.ts`, Pi
  `state-revision.test.ts`, ACP `acp-state-revision.test.ts`. A new mutation
  path joins it.
- **Known gaps** (caught by the digest at the next read, not pushed): a
  bridge-wide readiness change (sign-in lost or regained) moves no
  per-session revision on Claude, Cursor (a separate `--login` child), Pi
  (a failed global catalogue read) or ACP.

## Recorded provider traffic

The Claude, Cursor, Pi and ACP bridges replay a corpus of provider frames
through their production ingestion paths
([`tests/conformance/provider-replay/`](../tests/conformance/provider-replay/README.md));
Codex replays app-server recordings
(`codex-bridge/src/app-server/notification-replay.test.ts`).

- **A changed expectation is a finding, not a refresh.** Regenerate one
  (`ORKESTRATOR_PROVIDER_REPLAY_UPDATE=1`) only once the change in rows,
  pending interactions, completion or drift is understood and intended.
- **A scenario a bridge cannot produce is declared, not omitted.** Mark it
  `supported: false` with the reason in `capabilities.ts`; the runner refuses
  a fixture for it.
- **The recorder stays off the provider's callback.** Each bridge's hook only
  queues a frame (`@orkestrator/protocol/node/provider-replay-recorder`); it
  needs `ORKESTRATOR_PROVIDER_RECORD_DIR` and
  `ORKESTRATOR_PROVIDER_RECORD_CONFIRM=1`. Captures can hold prompts and
  file contents. Scrub with `scripts/scrub-codex-recording.ts` and review the
  retained fields before committing.
- **ACP replay restricts fixture-supplied client requests.** Permission
  prompts exercise the approval path. File and terminal requests are refused
  before the relay writes them to stdout.

## The bridge token is not proof of the user's intent

The agent a bridge runs shares its uid, so anything the bridge keeps in a file,
its startup environment or an open descriptor the agent can read too (security
H4). So a bridge holds no token: it checks a hash of it, and what changes an
agent's authority also needs the backend's signature. What the agent's uid can
still do is in
[agent-approvals.md](../docs/architecture/agent-approvals.md#what-the-agents-uid-can-still-do).

- **Read the credential with `loadBridgeCredential`** (`@orkestrator/protocol/node/bridge-credential`)
  at startup, as every bridge does. It takes `<TOKEN_ENV>_SHA256` from a current
  backend (or the token itself from an older one), removes it from `process.env`,
  and marks the process non-dumpable, which gives `/proc/<pid>/{environ,mem,fd}` to
  root. Compare with `credential.matches`, and never sign or derive anything from
  a token: a verifier-only bridge has none. A process cannot open its own
  `/proc/self/environ` once non-dumpable. Spawn children through
  `node:child_process` or with an explicit `env`: `Bun.spawn` with no `env` option
  passes the startup environment.
- **`readOnly` and approval answers need the backend's signature.** Both are
  decisions a request makes, so a narrow-only rule cannot cover them. The
  credential carries `credential.authority` (`@orkestrator/protocol/node/bridge-authority`),
  from `<TOKEN_ENV>_AUTHORITY_KEY`: check every request with
  `admitFetchBridgeRequest` (Hono) or `admitNodeBridgeRequest` (`node:http`)
  right after the token, before routing, and parse the body it hands back
  (`takeAdmittedBody` for `node:http`), so the body checked is the body acted on.
  Every mutating method is signed except the routes in `UNSIGNED_ROUTES`, which
  only narrow or read; add a route there only if a caught token gains nothing
  from it. The backend signs in `bridgeFetch`, so a backend call that changes a
  session must go through it. A bridge given no key checks nothing.
- **Start through the launcher on a `bridge-launch=1` image.** Import
  `@orkestrator/protocol/node/bridge-launch-environment` first in the entry
  point: it applies the start script's environment for the agents the bridge
  spawns. A new bridge also needs a `case` in `docker/orkestrator-bridge-launch.sh`.
- **A token holder may only narrow a live session's policy.** Every route that
  takes a policy refuses a wider one with 403 `policy-widening-refused`, leaving
  the session as it was: compare with `executionPolicyWidenings` or
  `assertExecutionPolicyNotWidened`, and answer with `policyWideningRefusal`
  (`@orkestrator/protocol/execution-policy-narrowing`, the one definition of
  "narrower"). Do not add a route that widens a live session's policy. Compare
  the policy the bridge would run under, after its own process authority and
  normalisation, against the one the session holds. Check again after any
  await before committing, because another request may have narrowed it.
- **A session with no live policy takes the one it is given.** That is a new
  session, or one loaded from disk after a restart, which is how a wider policy
  reaches a conversation at all: on `policy-widening-refused` the backend restarts
  an idle bridge and resumes (`replaceBridgeForWiderPolicy`). A bridge that
  restores a policy from disk keeps it in force but marks it `policyPending`, in
  memory only, until a request sets one or a prompt starts under it. A request with no policy, or an unusable
  one, never clears a live policy: no policy means the host default, the widest
  there is.

## Logging settings route

`POST /debug/log-policy` ([`logging.md`](../docs/architecture/logging.md#the-bridge-route))
is served through `applyBridgeLogPolicy` on every bridge, behind the same token
as its other routes. A new bridge must serve it, and the shared bridge contract
checks that it does.

- **Metadata only.** Like `/activity`, it must never touch liveness, hydrate a
  transcript, re-attach a session or wait on a turn. It has to answer while a turn
  is stuck, because that is why someone changed the setting.
- **A 404 or 405 means an older bridge.** Never treat it as an error, and never
  let it affect a session. That bridge keeps working and applies the setting at its
  next start.
- **Diagnostic scopes stay open whether or not detail is on.** Gate the writes, not
  the scope, or turning detail on cannot cover a turn already running. Read
  `bridgeDebugEnabled` per use, never once at module load.

## Transcript rows

Every bridge writes one transcript row per model response (one step of the
agent loop), never one per turn; each bridge's `AGENTS.md` names its boundary.
A turn kept alive by background work runs for hours, and a multi-megabyte row
fits no transcript window: readers get only a trimmed copy and lose its start
once newer rows push it out of the live tail.

- **Late updates find their row.** A tool result, subagent report, command
  change or settle lands on the row holding the call, however many responses
  ago that was, never on the newest row and never as a duplicate card. A
  subagent's output is bounded per call on that row.
- **Changed rows outside the window still reach readers.** Readers re-read only
  the live tail, so note a row in a `RecentlyRevisedRows`
  (`@orkestrator/protocol/node/revised-rows`) whenever it changes after a newer
  row exists, and pass its ids as `revisedMessageIds` in the
  `BridgeTranscriptSource`. The v2 summary then carries the changed rows that
  fall before the window as `revisedMessages`, and readers replace their
  copies. Note where the row changes, in the same step that moves the
  transcript revision, never from a deferred publish: a read between the two
  caches a token that would then never move. Do not note the newest row — it
  is always in the window, and noting it turns every streamed write into
  `revisedMessages` once it ages out. Clear the list when the history is
  replaced. Pass `revisedRowsOverflowVersion` with the notes: count/byte
  omissions produce `historyReconciliationToken`, whose change makes readers
  re-read the history they hold. Tokens stay stable during unrelated live
  deltas; bounded notes must never silently certify stale held rows.
- **Remote shell content never enters a row.** Pass every tool part a bridge
  builds through `redactRemoteShellPart` or `redactRemoteShellArgs`
  (`@orkestrator/protocol/remote-shell-redaction`), on the live path, on reload
  and for nested calls. It keeps the action and target and drops what was typed
  and printed. A tool whose code made the call (a Codex cell and its `wait`
  calls, Pi's code mode or an extension tool) carries the same content: hide it
  with `redactRemoteShellCaller` once a nested call shows it, never by matching
  its source text. The backend applies it again before anything is stored, for
  older bridges. See [remote access](../docs/architecture/remote-access.md).
- **Pages never cut a row.** A page sends a row larger than its target whole,
  up to `BRIDGE_PAGE_OVERSIZED_ROW_MAX_BYTES`, because the next cursor starts
  before that row, never inside it.
- **History before the messages is a set of earlier blocks.** A bridge whose
  messages start after the conversation does (Claude, after a compaction)
  sets `BridgeTranscriptSource.earlier` and serves its detail, output and page
  routes with the `...WithEarlier` helpers
  (`bridge-transcript-routes.ts`). Reading a block never changes the session:
  no liveness touch, no hydration, no change to its messages, epoch or
  revision. A block that cannot be read ends paging with `complete: false`,
  never with `complete: true`. See
  [Earlier blocks](../docs/architecture/native-transcripts.md#history-pages-and-cursors).

- **Transcript v2 reads share one source and answer in band.** Every HTTP
  bridge serves `GET /session/:id/transcript?version=2` (summaries with detail
  locators, `@orkestrator/protocol/node/bridge-transcript-summary`) plus
  `/transcript/detail` and `/transcript/page`, all built from one per-bridge
  read source via `bridge-transcript-routes`. Detail/page answer an unknown
  session 200 `missing`/`expired`, never 404; absent `version` stays v1.
  The summary route's 404 must mean the session does not exist: load a
  persisted session that is not resident before answering, as `/messages`
  does (Claude materializes it). The backend relies on it: its `/messages`
  fallback for older Claude bridges retired on 2026-11-15, so a 404 there is
  read as a missing session
  ([version-compatibility.md](../docs/architecture/version-compatibility.md#retired)).

## Tab close and conversation retention

Closing a tab retains the conversation on every platform. Every managed bridge
(Claude, Codex, Cursor, Grok/ACP, Pi) serves `POST /session/:id/close`; backend
tab teardown and `HttpBridgeProvider.closeSession` both go through
`closeBridgeSessionRetaining` (`apps/backend/src/core/bridge-session-close.ts`).
When touching any of them:

- **Close is non-destructive.** It stops owned work, denies parked approvals,
  questions and plan approvals, settles dispatch claims, and releases the
  bridge's live mapping. It never deletes vendor history: no Claude SDK
  `deleteSession`, no Codex `thread/delete`, no OpenCode session delete
  (`DELETE /api/session/:id`).
- **Only a 2xx that affirms `closed: true` is a confirmed close.** 200
  `{ closed: true, retained: true }` or `{ closed: true, missing: true }`.
  Anything else, including an empty or malformed 2xx, is not a close.
- **An unknown session is answered in band, never 404.** 200
  `{ closed: true, missing: true }`. A 404/405 from the close route is an
  unconfirmed close like any other failure; it is never evidence that the
  session is gone.
- **503 `{ closed: false, pending: true, error }` keeps everything.** The
  bridge keeps the session registered (and refuses new work on it); the
  backend keeps its durable teardown intent and the tab mapping, and the
  periodic reconcile sweep retries. Errors are fixed, content-free strings.
- **A close never falls back to DELETE.** On 404/405, as on any answer that
  does not affirm `closed: true`, the teardown stays pending and the reconcile
  sweep retries it, on every platform. No bridge serves `DELETE /session/:id` any more;
  an older Claude bridge's DELETE deleted the rollout. Do not add one back.
- **The last owner closes.** Two tabs can map to one provider session. Backend
  teardown is serialized per (environment, agent, provider session) and only
  the tab that finds no other mapping performs the provider close. A resume
  that replaces a tab's session closes the replaced one under the same lock
  and rules (`provider-session-ownership.ts`): never while another tab maps it
  or a Multi Review owns it. That close is journaled as a teardown intent
  under a reserved `resume-replaced:` key, so the reconcile sweep retries one
  that stayed pending.

## Interaction deadlines and pauses

Every parked question, approval and elicitation runs on an
`InteractionDeadline` (`packages/protocol/src/agent-interaction-deadline.ts`),
never a bare `setTimeout`. When touching one:

- **A pause only moves the deadline.** `POST /session/:id/{family}/:requestId/hold`
  with `{ held }` re-arms it at the hold ceiling (or the provider's own sooner
  limit) and a resume restarts a fresh window. Expiry still declines, denies
  or cancels; a hold never answers anything.
- **Always publish a deadline and the `hold` beside it.** A paused request
  carries its ceiling as `expiresAt`; older backends drop a request without
  one. Pass any limit the provider enforces itself (`providerLimitAt`) so the
  card says when the pause still ends.
- **Answer a missing request in band.** 409 `stale` for a request that is no
  longer pending, 422 `unavailable` when there is no room to extend. The
  backend only calls the route for a request whose published `hold` says it
  can, so it never probes an older bridge; it reads a 404 there as stale.
- **Never persist a deadline.** It holds a live timer; parked requests do not
  survive a bridge restart, and neither does their pause.

## Permission rule eligibility

Orkestrator's own "always allow" rules
([`permission-rules.md`](../docs/architecture/permission-rules.md)) are applied
by the backend, which answers a matching approval with the bridge's ordinary
allow-once. A bridge's only part is the `ruleEligible` marker on an approval:

- **Mark only exact detail.** Set `ruleEligible: true` only when the command
  string, every path, the host or the MCP server and tool are exactly what will
  run: never on a truncated value, a lossy argv join, a relative path the
  backend cannot place, input to a running terminal, or a request that also
  widens a sandbox (a write root). Without the marker the backend asks.
- **Never answer for a rule.** A bridge never applies or stores a rule, and a
  provider suggestion it forwards (`proposedCommandPrefix`) is a hint for the
  card only, never sent back to the provider.

## Native slash commands

The contract is [`docs/architecture/native-agent-commands.md`](../docs/architecture/native-agent-commands.md).
When touching command discovery or dispatch:

- **Never seed or guess rows.** A catalogue lists only what the provider
  reported and what its executor can run. A successful empty list stays
  empty; a failed read is `stale` or `unavailable`, never `ready: []`.
- **A selected command never becomes a prompt.** Removed, changed, forged or
  unverifiable selections are refused before journaling (bridges answer 422
  `command-unavailable`). Retries and queued items carry the resolved intent.
- **Private bindings stay private.** Skill paths, template bodies and
  provider command defaults never appear in a public descriptor.
- **Catalogue reads are metadata.** They must not touch `lastAccessed`,
  hydrate a transcript or re-attach an idle session; push freshness rides on
  `commandRevision` in the snapshot the backend already reads.

## Orkestrator's agent instructions

What Orkestrator tells every agent about itself (visuals, image previews,
where documents go, shared-Docker hygiene) is `GENERAL_AGENT_INSTRUCTIONS` in
`packages/protocol/src/agent-system-instructions.ts`, and every bridge
delivers it through its own channel
([agent-engines.md](../docs/architecture/agent-engines.md#orkestrators-agent-instructions)).
Never add such a rule to one bridge's prompt alone: add it to the general
block, and keep a bridge's own lines for what only that provider needs. A
new bridge must deliver the block too, and not to a read-only coordinator.
Writable sessions also read the repository's AGENTS.md. Read-only sessions
(including coordinators and reviews) exclude branch-controlled instructions:
where the provider loads it only together with the checkout's executable
configuration, the bridge sends `readRepositoryInstructions` itself rather
than trusting that configuration.

## Packaging

Every bridge that builds has to be listed in the root `package.json`'s
`build.extraResources`. `getBridgePath` falls back to `resourceRoot/<name>`
outside development and fails only at the moment a user selects it, while
containers carry on working from `/opt/<name>`.
`tests/unit/bridge-packaging.test.ts` enumerates them so the next one cannot be
forgotten.

The standalone npm package (`packages/cli`) carries them too, listed in
`packages/cli/scripts/bridges.ts`: bundled complete, or — for a bridge whose SDK
cannot be inlined — as its own bundle plus a pinned runtime that the backend
installs on first start (`apps/backend/src/core/bridge-runtime-install.ts`).
Anything that starts a bridge resolves it through `prepareBridgePath`, not
`getBridgePath`, so that install happens. `packages/cli/tests/cli.test.ts`
enumerates `bridges/` against that list.

## Host bridge startup

After installing lifecycle handlers and binding its HTTP listener, each managed
bridge writes the marker from `local-bridge-readiness.ts` to its child stdout.
The backend waits for that marker, a successful authenticated
`GET /global/auth-check`, and healthy HTTP before publishing the host port.
