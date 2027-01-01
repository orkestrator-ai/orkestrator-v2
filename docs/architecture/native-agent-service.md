# Native agent service

`NativeAgentService` (`apps/backend/src/core/native-agent/service.ts`) is the
backend's entry point for native agent tabs: it ensures, adopts and inspects
provider sessions, dispatches prompts and steers, runs session actions, and
serves every transcript and state read the renderer makes. It is one plain
class. The state it used to keep in six `extends` layers now lives in
collaborators that own it privately, and the service wires them together.

## Collaborators

| Collaborator | File | State it owns |
| --- | --- | --- |
| `ProviderRegistry` | `native-agent/provider-registry.ts` | Cached providers, dispatch counts, bridge connections and generations, retiring and disposed providers, absent-bridge back-off. |
| `NativeAgentTurnRecovery` | `native-agent/turn-recovery.ts` | Incomplete-turn recovery tasks and candidates, manual-prompt claims, recovery dispatches. |
| `NativeAgentObservationBroker` | `native-agent/observation.ts` | Shared observation records, dispatch and generation fences, next-due provider groups. |
| `NativeAgentCatalogCache` | `native-agent/catalog-cache.ts` | Per-environment model catalogues and their coalesced refreshes; per-session command catalogues (through `NativeAgentCommandCatalogueCache`). |
| `NativeAgentTranscriptProjection` | `native-agent/transcript-projection.ts` | The session epochs, pushed titles, usage recorder and the session lifecycle that crosses every read model (invalidate, prune, forget an environment, shutdown). Its read models are collaborators of their own, listed in [Transcript projection read models](#transcript-projection-read-models). |
| `NativeAgentInteractionTracker` | `native-agent/interaction-tracker.ts` | The pending-interaction read cache: one session's pending approvals and questions, read on demand, and withdrawn when its environment stops. |
| `NativeAgentLaunchActivityReconciler` | `native-agent/launch-activity-reconciler.ts` | `observedSessionActivity` (the exact turn-edge state machine), activity sweep scheduling and per-group back-off, pending PR-monitor notifications, startup-launch tasks and retry. |
| `NativeAgentPromptQueueDispatcher` | `native-agent/prompt-queue-dispatcher.ts` | The per-session work fence, mutation-intent counts, unpersisted Stop fences, queue drain tasks with their retry and attempt counts, the keyed queue scheduler, in-flight parked-dispatch settles. |
| `NativeAgentGoalService` | `native-agent/goal-service.ts` | An index of sessions with a running goal, per-session advance tasks, running checks. All durable goal state is on the session record; see [goals.md](goals.md). |
| `NativeAgentHandoffs` | `native-agent/handoffs.ts` | No state. "Continue in…": the full source-transcript read `create_agent_handoff` builds from, and the pending handoff a dispatch carries. |
| `NativeAgentSignInResends` | `native-agent/sign-in-resend.ts` | A bounded in-memory copy of each session's last accepted plain Claude prompt. The durable hold is on the session record; see [agent-accounts.md](agent-accounts.md). |
| `NativeAgentUsageLimitResumes` | `native-agent/usage-limit-resume.ts` | When to look again at each tab a usage limit stopped, and the one timer for it. What the user set is on the session record; see [agent-accounts.md](agent-accounts.md#resuming-at-the-reset). |
| `NativeAgentSessionOperations` | `native-agent/session-operations.ts` | No state. The session controls that are not a dispatch: Stop and its abort ladder (taking the dispatcher's mutation intent and turn-interrupt fences), background-task stop, suggested prompts, the resume list, resume and closing the session it replaced, fork, session and MCP actions, sign-in, composer controls and interaction answers. |
| `NativeAgentPromptDispatch` | `native-agent/prompt-dispatch.ts` | No lasting state; GitHub reads under way for [merge instructions sent during a turn](coordinator.md#during-a-turn-and-from-the-queue) end at shutdown. Prompt dispatch: the intent path and its one bounded recovery retry, the at-most-once prompt path (`dispatchAdmittedPrompt`, which holds the storage lease across provider I/O), command planning, the parked-dispatch and parked-steer settles, retry and discard, prompt readiness, and steer (the persisted-steer dispatch it shares with the prompt queue). It is the one place the dispatch fence and lease order is written down; see [Dispatch fence order](#dispatch-fence-order). |
| `NativeAgentWaitingSteers` | `native-agent/waiting-steers.ts` | One watch per session with an accepted, unread steer: its timer, read count and consecutive `unknown` answers. The steers themselves are on the session record; see [Steers the agent has not read yet](#steers-the-agent-has-not-read-yet). |
| `NativeAgentMailInjection` | `native-agent/mail-injection.ts` | No state. Agent mail delivered into a session: the presence gate, idle-turn injection, Deliver now's steer into a running turn, and the two reconciliations. It reaches dispatch only through `NativeAgentPromptDispatch`'s entry points, so it takes no fence or lease itself. |

`native-agent/queue-message.ts` holds the pure `queue*` readers for one
persisted prompt-queue message, and `native-agent/projection-helpers.ts` the
projection's pure helpers (image paths, notices, usage merging, progress
folding, discovery keys).

What stays on the service is the work that is not a cluster of state: trusted
session input (coordinator authority), `ensureSession` / `adoptSession` /
`inspectSession`, bridge start and peek, turn outcomes, provider teardown and
moves. A direct steer that misses its turn is handed by the prompt dispatch to
`native-agent/missed-steer.ts`, which sends it as a new turn or queues it. Its own state is the stop flag, the
initialization promise, the scan-task set every collaborator's background work
is tracked in (kept on the service, not the launch reconciler, because the
projection, queue drains and launch scan all feed it and
shutdown drains it), and the turn-outcome retry bookkeeping.

## Transcript projection read models

`NativeAgentTranscriptProjection` builds one `NativeAgentProjectionContext`
(`native-agent/projection-context.ts`) and hands it to each read model, which
reaches its siblings and the owner's lifecycle only through it. The service
still talks to the owner alone: its public methods are one-line delegates.

| Collaborator | File | State it owns |
| --- | --- | --- |
| `NativeAgentProjectionParts` | `native-agent/projection-parts.ts` | The one owner of the caches every read model builds from: tool details (bytes, pins, encodings), projected rows, direct history pages and cursor handles, artifact overlays. Also the row and composer projection steps that fill them. Other read models change the tool-detail cache only through its methods. |
| `NativeAgentProgressiveReads` | `native-agent/progressive-reads.ts` | Joined progressive reads, their start epochs and waiters, trailing re-reads and follow-up markers, shared provider snapshots, live request descriptors, read metrics; held coordinator reads. |
| `NativeAgentProgressiveTranscript` | `native-agent/progressive-transcript.ts` | The transcript view cache, delta bases, source tokens, incomplete-preview recovery (hydrations, timers, read starts, preview fills) and the display-tail scheduler. |
| `NativeAgentProgressiveSessionState` | `native-agent/progressive-session-state.ts` | The session-state view cache. |
| `NativeAgentProgressiveDiscovery` | `native-agent/progressive-discovery.ts` | Discovery sections and their bytes, per-provider job counts, deferred renewals, the MCP action fence. |
| `NativeAgentHistoryPages` | `native-agent/history-pages.ts` | No state. Direct history pages over the parts' page cache. |
| `NativeAgentToolDetailReads` | `native-agent/tool-detail-reads.ts` | In-flight remote detail reads; tool details on demand and the recovery of an evicted reference. |
| `NativeAgentFullProjection` | `native-agent/full-projection.ts` | The whole-session projection cache, its revisions, missing-session grace, serialized refreshes, stop notices. It is what `get_native_agent_projection`, every session mutation and `cachedProjectionSnapshot` return, plus the `detail-recovery` read. |

The owner keeps the session epochs and what crosses every read model:
`invalidateProjection` asks each read model to forget the session after
bumping both epochs, `pruneProjectionEpoch` drops an epoch only when no read
model still holds the key, `forgetEnvironment` gathers sessions from each, and
shutdown settles reads before each clears. `forTesting()` and `cacheGauges()`
are gathered from each read model's own accessor.

### Decisions behind the split

From to-do 0057 (retired 2026-11-17; read it with
`git show 0265e7882:docs/todo/backend-structure/0057-native-agent-service-size.md`),
which split `native-agent-service.ts` (4,940 lines) and
`native-agent-transcript-projection.ts` (6,347 lines) by responsibility. Each
move kept the method bodies verbatim apart from `this.` becoming the owner's
reference, and left the public methods as one-line delegates so callers and
public-API fakes did not change.

- **Session controls, dispatch and mail injection are three collaborators,
  not one.** The fence state and its order already live in
  `NativeAgentPromptQueueDispatcher`, so Stop (in
  `NativeAgentSessionOperations`) and dispatch share it without sharing a
  class. Mail injection takes no fence: it calls the dispatch's entry points.
  One class for dispatch and mail injection would have been about 2,200
  lines; one "turn lifecycle" class for dispatch and Stop about 2,600.
- **The projection's shared caches have one owner,
  `NativeAgentProjectionParts`, rather than living in the progressive read
  model.** Every read model is then a plain consumer and the byte bounds stay
  with one class (the 0010 rule that a bound moves with its state). The
  alternative, a progressive read model owning them and the full projection
  reaching them through a callback, would have made the full projection
  depend on the larger, faster-changing class. Other read models change the
  tool-detail cache only through its methods (`replaceToolDetail`,
  `dropToolDetail`, `pinToolDetail` and the rest), never by assigning its
  fields.
- **The progressive views share a scheduler.** Together they
  were about 2,700 lines, over the 2,000-line guideline, so the transcript,
  session-state and discovery views each have a module and share the read
  scheduling (`NativeAgentProgressiveReads`). Its [admission queue](push-events.md#when-session-reads-are-busy)
  tracks occupied slots and prioritises visible conversations. Direct history pages and tool
  details are read models of their own.
- **The state cache keeps the last few views per key.** Beside its current
  view, each key of `NativeAgentProgressiveSessionState` keeps up to three
  earlier ones (`recent`), so a lean live read (network-bytes 2010) whose
  token names one of them is answered with the top-level fields that changed
  rather than the whole view (`recordStateSnapshotBase`,
  `lean-live-update.ts`). A push observer's read usually moves the cache before
  the viewer's own read arrives, which is why one earlier view was not enough.
  The answer stays a snapshot when the identity moved, the change is not
  smaller, or the request was not lean; a remount holds no view and reads
  state whole. The protocol is in
  [native-transcripts.md](native-transcripts.md#one-request-per-round).
- **The session lifecycle stays on the owner, and each read model forgets its
  own state.** `invalidateProjection`, `pruneProjectionEpoch`,
  `forgetEnvironment` and shutdown cross every read model, so the owner
  sequences them and calls each read model's `forgetSession`, `holdsSession`
  or `collectEnvironmentSessions`. These steps are synchronous map changes, so
  the order across read models does not matter; the one ordering kept is that
  the epochs are bumped before the progressive reads mark their follow-ups.
- **The read models share a context object, not a host per class.** The
  owner builds one `NativeAgentProjectionContext` and passes it to each; its
  lifecycle members are arrow functions over the owner, so a test that patches
  `invalidateProjection` on the owner still sees every call.
- **The full projection is split, not retired.** After the sync-v1 read went
  (to-do 8173, #2348) it still has live callers: `get_native_agent_projection`,
  every session mutation's returned projection, `cachedProjectionSnapshot`
  (public API, interaction tracker, web annotations) and the `detail-recovery`
  read that rebuilds an evicted tool detail. Retiring it needs its own
  compatibility analysis. No compatibility shim was added for the split.

## "Continue in…" handoffs

The frame, the budget and the record selection are one implementation in
`@orkestrator/protocol/agent-handoff-frame`, used by the interactive transfer
and the build pipeline's review handoff, and read back by the pipeline
transcript. The snapshot and its renderer are `@orkestrator/protocol/agent-handoff`.

- **Created by the backend.** `create_agent_handoff` (`agent-handoffs.ts`) reads
  the provider's whole transcript, refuses a session that is mid-turn or moves
  during the read, composes a prior transfer, measures the changes, and stores
  the immutable record. The renderer names the source and shows the result; it
  used to build this from whatever window it had loaded.
- **Delivered at dispatch, for every sender.** While the tab references a handoff
  that nothing has consumed, `dispatchAdmittedPrompt` prepends its carrier inside
  the at-most-once window. The delivery is recorded in the same session write that
  journals the request (`deliveredAgentHandoffIds`). A parked ambiguous request
  keeps the handoff id on its pending record: a retry sends the same carrier, a
  confirmation records the delivery, and a discard leaves it pending for the next
  message. The destination's transcript is checked too, because a request an older
  renderer delivered is in no journal. If that read fails the dispatch is refused
  before anything is journaled, since neither guess is safe.
- **What cannot carry history is refused.** A resolved command (its text must reach
  the executor as typed) and a goal being set or resumed are rejected while a
  handoff is pending, whichever client sent them; the renderer's own check is an
  early copy of the same rule. `/compact` and reading goal status are not affected.
- **Pruned by the backend.** A layout write that drops a reference prunes, and the
  orphaned-tab reconcile sweeps, both past `AGENT_HANDOFF_PRUNE_GRACE_MS`: a handoff
  is stored before the layout that references it. A renderer only evicts its cache.

## Wiring

Every collaborator takes a host object through its constructor. A host lists
exactly what the collaborator needs from outside: shared values (`storage`,
`options`, `invoke`, and where needed the registry, broker or recovery) and
callbacks. The service builds each host from arrow functions, so a callback
always reaches the current method, and a circular need (the reconciler
dispatching the startup prompt, the dispatcher settling a parked dispatch, the
projection scheduling that settle) is a callback rather than an abstract
method. The service constructs, in order: catalogues, the observation broker,
the provider registry, turn recovery, the usage-limit resend and
resumes, the projection, the prompt-queue
dispatcher, the launch reconciler, the goal service, the interaction tracker,
the session operations, the handoffs, the sign-in resends, then the prompt
dispatch and mail injection. A callback that names a later collaborator only
runs after construction. The prompt dispatch is built on first use through a
getter rather than assigned in the constructor, so a service assembled from
the prototype alone (`native-agent/bridge-replacement.test.ts`) still reaches
the real dispatch admission; the constructor builds it when it wires mail
injection.

## Dispatch fence order

Every fence and lease a prompt or steer takes is taken in
`NativeAgentPromptDispatch`, in this order:

1. the bridge reservation (`beginBridgeWork`, refused while a wider-policy
   bridge replacement runs);
2. the environment agent-work fence (`environmentFence.beginAgentWork`);
3. the session mutation intent (`dispatchIntent`) or mutation fence
   (`dispatchPrompt` and the internal path) on
   `NativeAgentPromptQueueDispatcher`;
4. the storage lease, `dispatchNativeAgentPromptOnce`, held across provider
   I/O;
5. inside it, the observation dispatch fence (`observations.beginDispatch`).

A steer takes the mutation fence around `dispatchNativeAgentSteerOnce`. Stop
(`NativeAgentSessionOperations`) takes the same dispatcher fences
(`withSessionMutationIntent`, `fenceTurnInterrupt`) in the same order. The
fence *state* lives on the dispatcher, so dispatch and Stop share it without
sharing a class: putting both in one "turn lifecycle" class would have made
one class of about 2,600 lines. Mail injection runs its admission check as the
dispatch's `prepare`, under the same lease as a typed prompt.
`native-agent/prompt-dispatch.test.ts` pins this order.

Public service methods whose work moved (`getTranscriptUpdate`,
`reconcileAgentActivity`, `notifyPromptQueueChanged`, `withSessionWorkFence`,
`stopProjectionSession`, `dispatchIntent`, `dispatchMailInject` and the rest)
are one-line delegates, so callers and the command registry see the
same surface as before.

## Lifecycle

`init()` repairs persisted startup tabs, runs one launch scan and one queue
scan, then starts the keyed queue scheduler on the dispatcher
(`startKeyedScheduling`). It is the only driver: the reconciler's rollback
interval was removed (todo 0048 task 13), and
`ORKESTRATOR_KEYED_SCHEDULING_ROLLBACK` no longer names this domain.
Background work never depends on a renderer being subscribed.

A composer send can race a turn that starts after the tab read idle. When
the prompt route explicitly refuses the send because another turn is running,
the backend clears the unsent attempt and saves the original message under
the same request ID. The tab replaces its provisional transcript row with the
queue entry and can Auto-steer it just like a message queued while running.
A missed steer's new turn can hit the same race and stays literal in the queue.
When a provider confirms it withdrew a user's unconfirmed steer, a background
refresh keeps the text available for Retry or Discard. OpenCode reports a
user's steer that still waits in its inbox as unknown, not delivered: Stop can
still withdraw it, so only a run taking it confirms it, and a Retry never
posts it a second time. Only Retry sends a withdrawn steer's text as a new
turn, subject to the same queue order and busy checks. Retry first records
the replacement turn's request ID on the parked steer
(`replacementRequestId`) and releases the steer only once that turn is
journaled or queued; a refused or interrupted replacement keeps the steer,
and the next Retry, even after a restart, sends the same ID. A steer
restricted to its original turn cannot start a new one. While delivery
remains uncertain, Retry still uses the original steer identity and run. A
Retry that loses a race with another client's Retry or Discard answers
`rejected` and sends nothing. A queued steer returns to its original slot on
a miss; when that item was the queue's failed head, the same Retry also
retries that failure, so the head can run. Delivery or discard clears only
that item's queue error. While any steer is parked or waiting, the queue drain holds
instead of sending (dispatch would refuse every prompt), and Retry, Discard
or the steer settling wakes it.

A parked record is not yet a problem. The projection's `recoverableDispatch`
says `reconciling` while it may still settle by itself and `action-required`
once only Retry or Discard can resolve it (`native-agent/recoverable-dispatch.ts`,
also used by the public session summary). A prompt gets 15 seconds from its
send. A steer's record is saved before the provider is asked, so it stays
`reconciling` for as long as this backend is sending it, however many requests
that takes; one nothing is sending any more (the backend stopped mid-send)
needs the user 35 seconds after it was saved. An unanswered one gets 15 seconds
from when its send ended (`unconfirmedAt`). The tab locks Send meanwhile, shows nothing for the first
2 seconds and then "Confirming delivery…". Time alone ends the wait, which no
provider hint announces, so a session with a `reconciling` record keeps its
timed reads instead of a back-off or the bridge backstop.

The busy refusals are each bridge's exact prompt-route wording
(`SESSION_BUSY_PROMPT_REFUSALS` in `http-bridge/transport.ts`), plus the
Codex config route's running-session refusal, which blocks the model or mode
update a send needs before its prompt. `transport-busy-refusals.test.ts` pins
every bridge's wording. Only interactive sends without inline images, a
schema or a failed-turn retry opt in. Same-ID dispatches run one after
another, so a replay can never overlap the attempt it replays: it finds the
queued copy, the provider's receipt or a parked record. An inherited model
(`modelSource: "default"`) is queued without its model, so delivery inherits
the session's model as the refused send did. The busy enqueue records the
user's interaction once, and a replay or the delivery does not. A tab that
retries a send whose reply was lost reuses the draft's request ID through
this path even when it now shows the running turn.

As with [agent mail](agent-messaging.md), a draft pauses the queue only
while the nonempty input has focus in a visible tab of the active environment.
The drain checks focus again just before sending, and for a queued answer
steered into a running Codex turn, under the session lease just before the
steer. A send or steer focus withdraws there reached no provider, so the item
goes back to the queue head under its own identity: it waits visibly, and
can still be cancelled, until the draft lets go. A composer showing,
unchanged, a copy it already submitted reports that request ID with its
focus; that editor does not hold the queue once the request is queued or
delivered. Any edit drops the ID, and any other focused editor still holds.
The saved draft is not consulted, since its saves lag the editor and can name
an earlier submission. It is not deleted.

A queue drain normally sends its head when the last turn reads idle.
If the same busy refusal reaches the drain, it restores the head in place
for the next turn-end notification without counting a failed attempt.
A terminal error holds the queue with back-off and then parks the head with
the provider's explanation, so an at-capacity model cannot burn a whole
queue. Retry names the failure the user saw (its request ID and message
fingerprint), and a queue that now holds a different failure is left as it
is. Retry records the failed item's ID and fingerprint on the queue.
That exact message can start a turn while the previous error is still visible,
as a direct message or a missed user steer can. An edit, removal, delivery or
new failure clears the retry. Older backends ignore the optional marker and
may park the message again. A turn a provider restart cut short (`status: "error"` with
`interruption: "restart"`, which the Claude, Codex and Pi bridges and the OpenCode
provider report) is not
a model failure: the drain sends the head at once, as after an idle turn, so
a prompt queued before the restart still goes out before one typed after it.
Added 2026-11-13 (7120 (retired), task 1); the live check
(`multi-client-restarts-live.spec.ts`, backend crash case) saw the queued
prompt go out once, before the later one.

`shutdown()` sets the stop flag (every collaborator reads it through
`isStopped`), stops the timers and scheduler, settles projection refreshes and
catalogue reads, drains progressive reads and display tails, waits for every
tracked scan, then loops until launch tasks, queue drains and recovery tasks are
all gone before shutting the provider registry down and clearing caches.

## Steers the agent has not read yet

Claude reads a steer at its next step, so its bridge can accept one long
before the model sees it. The provider reports that as `reading: "waiting"` on
the action outcome. Every other provider's accepted steer counts as read, as
before.

The accept is journaled at once, and the steer also joins `waitingSteers` on
the session record (`storage/native-waiting-steers.ts`), with the queue item it
came from. Both projections publish it, so a tab that was switched away from or
reloaded shows the same list; the renderer holds no copy of its own. A session
keeps at most 20 waiting steers and 4 MiB of their text; past that a steer is
refused before anything is sent, and one steered from the queue keeps its place
there. A parked steer that turns out to be waiting stays parked until the list
has room.

`NativeAgentWaitingSteers` asks the provider what became of each one:

| Answer | What happens |
| --- | --- |
| `waiting` | Asked again, after 0.5 s growing to 3 s; every 15 s while the environment is stopped or the provider cannot be reached. |
| read | Removed. The bridge adds the transcript row. |
| `absent` (proven unread) | Returned to the front of the queue, in the order sent. It is marked `unread` and waits until every steer beside it is decided, so two decided in different reads cannot swap. The queue is written before the record is removed, and the item keeps its id, so a crash between the two leaves one copy. |
| `unknown`, three times in a row | Parked as `pendingSteer`, for Retry or Discard, with where it came from (a queue item, agent mail, a turn-bound steer). It is never sent again without that click. Retry asks the provider first; when nothing answers for it and its run is over, the text goes out as a new turn, or back to the queue it came from. |

An unread steer's delivery is undone as well: the request that was the turn's
own before it becomes the last dispatched one again, and takes over a usage-limit
stop recorded under the steer, without its pending resume. A steer typed as `/steer`
returns as a literal prompt, one that was bound to its turn included.

The queue drain holds while a steer waits. Draining then could put a later
message ahead of one that is about to come back.

**Interrupt and send** is the same steer with `interrupt: true`. It is offered
as `capabilities.actions.interruptAndSend`, which is set for Claude and
withdrawn when the running bridge does not support it
(`native-agent/steer-support.ts`). The send button's menu offers it under the
same capability. A session that cannot do it refuses the
request; it is never downgraded to a plain steer. Agent mail never asks for it.
The urgent message goes ahead of steers already waiting, which return to the
queue. The outcome carries `interrupted: true` only when the CLI confirmed that
it stopped the step.

A steer that already waits has the same button on its own row. That is a
separate command, `interrupt_native_agent_waiting_steer`, because the message
must not be sent as a new one: it names the waiting steer, and the bridge takes
that steer back, interrupts and sends it again. It is offered as
`capabilities.actions.interruptWaitingSteer`, which the bridge has to confirm
(`interruptWaiting` on its steer-dispatch answer), so an older bridge or backend
shows no button. The answer never removes the record. The steer stays in
`waitingSteers` until the reads above say what became of it, so a lost reply can
neither lose the message nor send it twice; the row then says that Claude did
not confirm it stopped. A steer withdrawn for another one stays listed, marked
`unread`, until every steer beside it is decided; its row says that it goes back
to the queue and has no button.

Build pipeline and review workers have no session record. Each owner of their
messages follows an unread steer itself, with the same three answers:

- **A user's steer into a pipeline** stays in `pendingUserSteers`, marked
  `waiting`, and the supervisor asks about it on each pass
  (`build-pipeline/user-steers.ts`; see
  [build-pipeline-view.md](build-pipeline-view.md)).
- **Agent mail to a pipeline or Multi Review worker** stays `verifying` in the
  mail store, and the drain asks about it (see
  [agent-messaging.md](agent-messaging.md)).

"Interrupt and send" is not offered in the pipeline message box yet, on a queued
message or a waiting one (to-do
[8395](../todo/coordinator-and-multi-review/8395-worker-steer-unread-at-stop.md)).

## Resume and the tab that holds a conversation

One provider conversation is bound to at most one tab. Two tabs on one
provider session each render the other's turns, and the second one, still
holding the id it was opened with, failed every Retry and reload with "Native
agent session provider collision". `orkestrator session resume` produced
exactly that state on 2026-11-28
([upgrade-agents.md](../development/upgrade-agents.md#signed-in-checks-at-the-2026-11-28-pins)).

The documented behaviour, changed 2026-11-30:

- **A resume of a conversation another open tab holds is refused** with
  `NativeAgentConversationOpenElsewhereError` ("This conversation is already
  open in another tab"), and nothing about either tab changes.
  `resumeProjectionSession` reserves the conversation through the ownership
  check, provider resume and mapping publication. The check uses Codex thread
  IDs and normalises OpenCode's resume-list IDs. Adoption also checks the
  returned handle under its lifecycle fence, which covers provider aliases
  that can only be resolved by the resume call. The Codex mapping records the
  thread identity as part of adoption. A native tab with a saved pane takes
  precedence over a mapping still in its creation grace period. Pending closes,
  expired mappings without panes and retained workflow records do not count
  as holders.
- **Callers send the user to the holding tab.** The resume picker uses the
  holder on the refusal and preserves any held prompt on the source tab.
  The palette checks the history result's holder against the current layout
  before switching to it. The public `session.resume` action answers with the
  holder's `sessionId`, `alreadyOpen: true` and a warning naming both sessions.
  A conversation the target session already holds answers `alreadyOpen` with
  its own ID.
- **A free conversation is rebound and saved.** The resume writes the live
  handle into the pane under the logical tab's mutation fence, before waiting
  for the old session's close. The public action reports that handle as
  `resumed`. A tab that was offscreen adopts the same session its mapping holds.
- **A tab follows the backend's mapping.** When adopting the tab's saved id
  fails with the provider-collision error, the tab ensures its logical session
  instead (the backend's mapping wins) and the projection rewrites the saved
  id. A tab opened to resume one exact conversation
  (`requireExistingResumeSession`, Address Findings) still reports the error.

Other adoption paths (the renderer's own adopt on connect, Multi Review's
"Open session") are unchanged, and a pair of tabs left sharing one session
before this change keeps working: tab teardown's last-owner rule still covers
it.

## Editing a queued prompt in place

A person can edit a queued prompt where it stands, from any client, without
touching a composer draft (`@orkestrator/protocol/prompt-queue-edit`,
`storage/prompt-queue-edits.ts`). The item keeps its id, its position, its
request id and its settings; only its text and attachments change, and they
change together.

- `begin_prompt_queue_message_edit` grants a backend-issued lease, stored on
  the queue row as `editLeases`, with the item's fingerprint. A live lease
  held by another client refuses with `held-elsewhere` unless the caller asks
  to take it over; an expired one is taken over without asking. Annotation
  requests, goal turns, slash commands and prompts bound to job receipts are
  frozen for in-place edits. The [composer transfer](backend-operations.md#prompt-transfers) handles slash
  commands. Annotation requests stay frozen and removal cancels the request.
- While a lease names an item, `reservePromptQueueHeadForDispatch` and the
  steer reservation (`reservePromptQueueSteer`) leave it alone, in the same
  row transaction under the queue lease. A held head blocks the items behind
  it: it is never skipped, so the order cannot change because someone is
  typing. The dispatcher, the tmux drainer and the keyed scheduler
  (`nativeQueueObligation`) stop at a held head without touching the provider.
- The editing client renews every 20 seconds; a lease lasts 60. A lease that
  runs out is never released silently: it keeps holding the item, and the
  row reads "edit unfinished" until someone edits it again (taking it over)
  or releases it unchanged. The renderer updates the badge at the lease deadline
  and the host checks that the observed lease still owns the item and has expired
  before releasing it.
- `finish_prompt_queue_message_edit` commits, cancels or releases an expired
  lease. The queued editor uses the workspace file picker with its own draft.
  The host validates attachments against the dispatch limits and supplies
  workspace references for attachment-only prompts. A commit whose lease
  was taken over (`lease-lost`), whose item left the queue (`missing`) or was
  rewritten under the lease (`changed`) changes nothing and answers the
  conflict with the item as it now stands; the editor keeps the person's text
  and offers to write it over or discard it. Discarding releases any lease the
  editor still owns. Finishing announces the queue, which wakes its drain.
- A lease follows its item through moves and leaves with it on removal
  (`nextPromptQueue`). Committing a rejected head clears its dispatch error
  exactly as any other change to it does; cancelling keeps it.
- The editor shows only the person's words. What Orkestrator added to the text
  for the agent (the quote envelope, the attachment path block and guidance
  frames around the words) is taken out when the edit begins and written back
  in the same order when it is saved (`queuedPromptEditSource`,
  `queuedPromptEditCommit` in `apps/web/src/lib/prompt-queue-edit.ts`). The
  quotes are listed as fixed references that can be removed; saving an
  unchanged edit rewrites nothing. An `@` mention keeps its full reference
  ([coordinator.md](coordinator.md)).
- Canvas instructions that a design workspace reference brought are tied to that
  quote (`findDesignOpening`): removing the reference removes them. Other
  guidance stays with the prompt.
- A composer transfer saves the item's whole text, quotes included, because a
  client that predates this reads only the text and would lose them. The native
  composer takes the draft apart when it adopts it, directly or through
  recovery (`transferredComposerDraft` in
  `apps/web/src/lib/chat/transferred-draft.ts`): the input gets the person's
  words, each quote becomes a draft annotation, a design reference gets the id
  under which sending writes its canvas instructions, and other guidance is kept
  in the draft's `guidance`. Sending puts all of it back once. Guidance leaves
  the draft when the composer is emptied.
- A browser page's quote returns to a draft with its note in `pageNote` and no
  `source`. A `source: "browser"` note would be handed to a web annotation
  thread and no longer sent; this one is sent again as the page's content, and
  its note is never shown as the person's comment. A prompt restored by a fork or
  a rewind brings its page quotes back the same way (`getForkPromptDraft`,
  `reconcileForkPromptDraft`).
- When in-place editing is unavailable the renderer checks for a safe
  composer transfer. Older nodes without it refuse the edit before removal.

### What a queued or waiting row shows

`queuedPromptDisplay` (`apps/web/src/lib/chat/queued-prompt-text.ts`) makes the
text of the queued rows, the waiting rows and the queue window with the parsers
the transcript uses, so one message reads the same in both places. The row shows
the typed text; with none, the comments on the quotes; with no comment either,
the quoted text in quotation marks. A sign counts the quotes. A quote with
`source: "browser"` is content of that page, so its comment is never shown as
the user's; the sent message's card and its copied text call it "Note from the
page" too (`transcriptReferenceNoteLabel`). A web annotation request, known by its `origin`, is named instead of
printing the brief written for the agent, and an interactive card's decision
reads as its title and summary.

## Invariants the split keeps

- Every queue and cache keeps its byte and count bound, and the bound lives
  with its state.
- The storage lease is held across provider I/O during dispatch, and queue
  admission still orders against `storage.enqueueNativeAgentSessionMutation`.
- A Stop that storage has not acknowledged fences publication; past 256 such
  Stops every outcome reads `unknown` rather than evicting one.
- Approval timeouts, disconnects and generation death still deny; interaction
  observations are advisory and never answer a request.
- No close path deletes a provider session.

## Tests

Each collaborator has direct tests through its public interface
(`native-agent/*.test.ts` beside it). The `native-agent/service-*.test.ts`
suites drive the whole service and are the regression oracle.

A service test that needs a collaborator's state reaches the collaborator with
`collaborators(service)` from `native-agent/service-test-collaborators.ts`, and
reads its state through the collaborator's `forTesting()` accessor
(`projectionInternals`, `interactionInternals`, `launchInternals` and
`queueInternals` are shorthands). Tests never read collaborator state through
fields on the service; the service-level `internals()` casts left in the suites
reach only the service's own seams (`provider`, `bridgeConnection`,
`createProviderSession`, `tabMailFor`, and `dispatchPromptInternal`, a private
delegate the recovery, resend and launch collaborators also call). `forTesting()` is visible to production code, but
only tests may call it. New collaborator state gets an entry in that
collaborator's `forTesting()`, not a field on the service.

`tests/unit/inheritance-chains.test.ts` keeps the class from being split into
`extends` layers again.
