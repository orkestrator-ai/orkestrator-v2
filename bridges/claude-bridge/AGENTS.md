# Claude bridge

`bridges/claude-bridge` drives the Claude Agent SDK and serves the shared HTTP
session surface. The rules in [`bridges/AGENTS.md`](../AGENTS.md) and the root
[`AGENTS.md`](../../AGENTS.md) also apply.

## One CLI per session

A session is one conversation, and only one Claude CLI may run its root agent
loop. `session-manager-runtime.ts` owns that process (`session.claudeRuntime`):
its input stream, the single consumer of its frames, and which turn each frame
belongs to. Two CLIs resumed from the same rollout each answer their own task
notifications as the coordinator — duplicated agents, interleaved edits, two
writers on one `.jsonl`. When touching the prompt path:

- **Never start a query for a session whose runtime is open.** A turn that ends
  releases the foreground but leaves the process running, whether or not it
  still owns background work; the next prompt is written into it
  (`submitClaudeTurn`). A new process starts only when there is none, or after
  a draining one has exited (`retireDrainingClaudeRuntime`). Probes that never
  run the model (the rewind query, catalogue reads) are not turns.
- **The runtime ends itself; turns never close its input.** Its idle window
  (`session-manager-runtime-idle.ts`, `CLAUDE_BRIDGE_RUNTIME_IDLE_MS`, default
  10 minutes; 0 closes input at turn end) closes input after that much silence
  with no foreground turn, no live task and no parked card. An owed
  continuation stretches the window to `CONTINUATION_SILENCE_MS`. No route
  read extends it: the backend polls `GET /session/:id` and `/activity`, so a
  window that counted reads would never release an open tab's CLI. At most
  `CLAUDE_BRIDGE_MAX_IDLE_RUNTIMES` (default 3) idle CLIs stay warm per bridge;
  the one idle longest goes first. A hard abort with nothing running leaves a
  warm CLI alone.
- **Background work belongs to the runtime.** `runtime.tasks` holds the live
  tasks that process started, its unresolved Bash candidates and the
  snapshots a level signal parked before their edge; the task hooks and the
  `task_*` frames feed it, and `releaseClaudeRuntimeTasks` settles it when the
  process ends. A stop reaches only the CLI that owns the task
  (`backgroundTaskOwner`): a CLI asked to stop an id it never started answers
  `ok` without reaching anything. Never keep task ownership on the session.
  The ending of a task the bridge stopped owes no continuation
  (`tasks.stopRequested`): the CLI queues that `killed` notification for the
  next prompt and starts no turn for it, and its `stopped` edge can arrive
  before the stop's own answer, so waiting for one refused every launch-only
  change until the idle window ended (todo 0005 task 10). A task that ended on
  its own while the stop was in flight still owes one: the
  `TaskCompleted`/`SubagentStop` hook carries no status and releases the task,
  so the `task_notification` takes its owner from the CLI that held the mark.
- **A metadata read goes through `controlOnlyQuery`.** The Agent SDK drops
  `maxTurns: 0`, so a `prompt: ""` query sends an empty user message and starts
  a real turn (model calls, tools, an empty session file under
  `~/.claude/projects`) unless it is closed first. `controlOnlyQuery` sends no
  message at all. A bridge-wide read (models, account, plan usage) asks an
  open runtime first (`live-claude-control.ts`) and probes only when none
  answers: models and account come from its held initialize answer, which
  sends nothing, and only a signed-in account counts, because that answer
  predates any login since. The model catalogue (`claude-model-catalog.ts`) then
  reuses its last signed-in answer until the CLI file or the account changes
  and shares one bounded probe; the static catalogue answers only a failed probe
  and is never kept.
- **A first turn starts cold on purpose.** `prewarm()` cannot resume, and it fixes
  at spawn the MCP servers, tools, hooks and environment a prompt decides. Do not
  park a CLI ahead of a prompt without re-reading the decision and its numbers
  in [0005](../../docs/todo/agent-engines/0005-mid-turn-steer-and-interrupt.md).
- **Nothing on the launch path waits for the CLI to boot.** A control request
  (`supportedAgents()`, `initializationResult()`, …) is answered only once the
  CLI process is up, which is seconds on a cold start, and `send-resolved` is
  what the backend's dispatch (and the person's spinner) waits on. The prompt is
  already in the held input, so `runTurnOnRuntime` starts consuming the stream
  and reads such answers in the background (`publishSupportedAgents`), patching
  and re-emitting the init snapshot when one lands late. A new read that must
  be in `init` goes the same way; never `await` it before `consumeClaudeRuntime`.
- **The newest turn owns the root conversation.** Root frames, results, hooks
  and continuations go to `runtime.latestTurn`; only a subagent's frames go to
  the turn whose row holds its call (`routeClaudeFrame`). A superseded turn
  never releases the foreground or waits for a continuation — the newer turn
  inherits both. The latest turn may have settled its prompt already: a root
  loop the CLI resumes on its own reclaims the foreground through it and
  publishes its own idle edge (`finishTurnInputIfSettled`), and a process that
  ends under such a turn hands the foreground back (`endClaudeRuntime`).
- **Every prompt with a request id takes the durable claim**, structured ones
  included (`claimPromptDispatch`): the id is written to the session
  preferences' `dispatchedRequestIds` before the turn can start, so a
  restarted bridge refuses a resend (410 `dispatch-outcome-lost`) instead of
  running it again. `dispatchJournalComplete` (memory and preferences) says the
  journal holds every id the session ever claimed: set for a fresh random-id
  session, for a client-key session with no preferences file, or restored from
  a file that says so; cleared for good once the 64-id bound drops an id, and
  dropped by any older bridge's write. Only then does `/dispatch` answer
  `absent` (`dispatchJournalProvesAbsent`, `persistedDispatchStatus`). A
  client-key session recreated with no rollout restores its journal's ids
  as lost rather than starting empty.
- **A live pid is not a live owner.** The preference lock and its recovery
  marker, the turn-in-flight mark and the change-evidence spool claim record
  `currentProcessIdentity()` (`process-identity.ts`: pid, a per-process
  instance id, and on Linux the `/proc` start time and boot id). Decide
  ownership with `recordedOwnerState`, never `process.kill(pid, 0)` alone:
  pids repeat after a container restart (the preference directory is a
  persistent volume), a reboot or a wrap. A lock whose owner is proven dead is
  taken over at once; one whose live owner matches or cannot be checked is
  never taken, because two writers would race the dispatch journal. A lock
  without an instance id is unreadable and keeps the 30 s rule. `ps` (hosts without `/proc`) runs only on the slow path. A claim
  write that waits out a live owner answers 503 (`unavailable`: nothing was
  journaled or sent), never 500. A lock or recovery marker is published with
  its owner already in it (`createOwnedFile`: written to a staging file, then
  hard-linked into place). Never create one empty and write the owner after:
  a bridge killed in between leaves an ownerless lock that blocks every
  claim for the 30 s stale window (flakes 1305, 1308).
- **Launch-only settings are refused, not ignored.** Output schema, execution
  policy, agent, settings sources, effective context beta, prompt suggestions,
  effective Chrome access, plugins, the GitHub sign-in (whether a token is
  present), the model connection and tool input streaming cannot change on a
  live CLI. A rotated GitHub token (still present, different value, as after
  `gh auth login` or a refreshed credential file) is not refused: a prompt
  joins a CLI that owes work, which keeps the token it launched with
  (`claudeLaunchRotated`, logged as `runtime.github-token-rotation-deferred`),
  and a warm CLI is retired so the next launch takes the new one. Refusing it
  locked a coordinator watching a pipeline out for hours. Adaptive thinking
  can only reset a runtime launched in adaptive mode; bypass mode requires the
  launch capability. A prompt that changes them while the runtime still owes
  work (a live task, an owed continuation, a parked card) is a 409 before
  anything is journaled (`assertClaudeRuntimeAccepts`, checked by the route and
  again by `sendPrompt`); an idle warm runtime is retired instead and the turn
  launches a new one (`runTurnOnRuntime`). One that leaves agent or settings sources unsaid inherits the
  running values. Model, mode, effort, thinking, fast mode and Ultracode are
  restated on the live process every time it is joined, within those launch
  constraints. An abort or close request fences the runtime immediately but
  does not prove termination: replacement and transient rewind wait for
  `runtime.ended`, with a bounded retryable conflict when it cannot be confirmed.
  A failed live MCP update remains pending and is retried, never recorded as
  applied. During join setup, the session generation fences the old turn's
  release and continuation paths until submission transfers runtime ownership.
- **A running CLI unloads only what `setMcpServers` gave it.** Servers passed
  to `query()` at launch survive an update that omits them, so the first
  update that drops one restates the launch set first
  (`syncClaudeRuntimeMcp` in `session-manager-prompt-mcp-sync.ts`). A server
  the configuration dropped that the CLI still runs is never reported as
  unloaded: a PreToolUse hook refuses its tools and the revision names it in
  `staleServers`. Re-prove the CLI behaviour with
  `mise run verify:claude:mcp-live` on every Claude bump.
- **A join refuses a required server that is not connected.** The injected
  Orkestrator servers must be `connected` before a prompt is written into a
  running CLI; a new CLI's first turn is not held for them. A server the CLI
  reports `failed` or `needs-auth` is not reconnected, so that 409 names the
  address it could not reach and the agent tools reachability notice, never a
  bare "retry" (`requiredServerRefusal`); it never repeats the CLI's own error
  text or anything in the URL beyond scheme, host and path. The backend
  preflights container Multi Review turns so a review fails up front instead
  ([container-lifecycle.md](../../docs/architecture/container-lifecycle.md#agent-tools-reachability-containershost-reachabilityts)).

## The policy caps the permission mode

The backend sends `bypassPermissions` with every build prompt, so the prompt's
mode is never taken as given. Under an `ask` or `deny` policy
`claudePermissionMode` (`claude-query-config.ts`) lowers anything wider than
`default`; a prompt may still narrow it to `plan` or `dontAsk`.

- **`ask`** pre-approves only reading tools; `canUseTool` parks the rest as
  approval cards (`session-manager-parked-interactions.ts`).
- **`deny`** runs in `default` too, and `canUseTool` refuses what reaches it.
  Do not move it to `dontAsk`: the pinned CLI refuses AskUserQuestion there
  without consulting `canUseTool`, so a coordinator could no longer ask the
  user anything.
- **An allow never returns the SDK's `suggestions`.** They are durable rules,
  and nothing lists or revokes them yet.
- **A pause only moves a card's deadline.** Questions, plan approvals and
  parked interactions each run on an `InteractionDeadline`
  (`session-manager-interaction-holds.ts`); `POST …/hold` stops the countdown
  until the hold ceiling, and expiry still denies or cancels. A hold never
  answers anything. While any card waits, the runtime's idle window re-arms
  instead of closing the CLI: a paused card is not silence.
- **Each request is answered once, and only while its CLI lives.** Every
  `canUseTool` and `onElicitation` delivery goes through the runtime's
  `ClaudeControlRequests` (`claude-control-requests.ts`): a redelivered id
  shares the open card or is refused once answered, and when the process ends
  every open card withdraws and later deliveries are refused. A card withdraws
  on the signal it is handed and leaves its store in the same tick, so no
  answer lands on a request the CLI withdrew. A new card kind must do both.
- **A rejoin reads the inventory on an idle warm CLI.**
  `prepareJoin` calls `recoverClaudeRequestsOnRejoin` (`live-claude-control.ts`)
  before writing the prompt when the CLI owes no work. `reinitialize()` makes
  the SDK redeliver the permissions and dialogs the CLI lists. A tab remount
  only reads bridge-held cards. A busy join skips the read because
  reinitializing settles outstanding hook callbacks. A missing or unreadable inventory is unknown and leaves
  held cards and prompt admission intact. `reinitialize()` restates
  the launch's initialize payload, so keep MCP servers, plugins and managed
  settings on `argv` delivery (`claudeExecutableOptions`), or every rejoin
  would restore the launch's MCP set over `setMcpServers`. Elicitations are not
  recoverable at the pinned SDK (0007 task 4); rerun
  `claude-rejoin-requests.live.test.ts` on every Claude bump.

## One row per model response

The live loop (`session-manager-prompt-stream.ts`) writes each root model
response (one API message id) to a row of its own; a subagent's output joins
the row holding the call that started it. Never fold a whole turn back into one
row: a turn the CLI keeps alive for background work runs for hours, and a
single multi-megabyte row fits no transcript window, so readers can only show a
trimmed copy and lose it once a newer row pushes it out of the live tail. A
tool result, denial or command change rebuilds the row holding that call
(`refreshToolRows`), not only the newest one.

`session-manager-prompt-stream.test.ts` drives the stream (`PromptStream`)
directly on a bare session; extend it with any new row rule. When touching it:

- **The delta path allocates nothing new.** `applyPartialAssistantMessage` and
  the flush scheduling run once per token: no new closures, objects or `Date`
  calls there. The block lookup refills one reused target per stream.
- **Rows are compared by identity** (`dirtyRows`, `rowOfMessage`,
  `sharedRows`). Never copy a row or rebuild those maps.
- **A released turn and its successor share rows** through the module-level
  `sessionStreamRows`, keyed by the message array and reset when `session.messages` is
  replaced.
- **Coalescing.** Deltas land in their row at once; the rebuild and emit happen
  at most once per `STREAM_EVENT_COALESCE_MS`, and every non-delta frame
  flushes first. `finalizeTurn` must call `clearFlushTimer`, or a finished
  turn publishes late.
- **Turn flags belong on `TurnState`.** The plan-mode re-prompt flags
  (`planApprovedThisTurn` and the two pending prompts) live on the turn, where
  the code that reads them is, not on the stream.

A reload puts each subagent's steps back from its own transcript
(`session-manager-subagent-rehydration.ts`). **Not every record in a subagent
file is that subagent's.** A fork started from inside a subagent carries a copy
of the parent subagent's whole conversation ahead of its prompt
(`<fork-boilerplate>`), sibling launch calls included and without their
results; read as the fork's own, each became a second launch card that never
settled. Only what follows the fork prompt is the fork's, and a call the
transcript already holds is never added again. A new CLI record shape that
copies history needs the same treatment.

## History before a compaction

The SDK's `getSessionMessages` returns only the chain after the last
compaction, so `session.messages` begins at the newest `compact_boundary` and
an idle eviction or a restart rehydrates the same slice.
`services/earlier-history.ts` serves what came before as
[earlier blocks](../../docs/architecture/native-transcripts.md#history-pages-and-cursors)
for the transcript detail, output and page routes. When touching it:

- **The SDK builds the chain, not the bridge.** A block is the rollout lines
  before a boundary, handed to `getSessionMessages` through its `sessionStore`
  option with the row the compaction reached selected as the tip (its logical
  parent, or `lastRecorded` of what it kept). Widen the window when the
  selected chain needs older rows to relink a preserved segment. `sessionStore` is an alpha option. Rerun the synthetic-rollout tests
  against the real SDK in `earlier-history.test.ts` on every Claude bump.
- **The logical parent is often not in the rollout.** The CLI names the newest
  message it holds in memory, and it never records a hook's outcome. The
  bridge hooks every tool call, so a compaction in the middle of a turn names a
  parent no line has. The tip is then the last message in
  `preservedMessages.allUuids` that is recorded. Never treat a boundary's ids
  as present without checking. That list is read back from the boundary's line
  when a block needs it; the retained index holds only offsets and ids, so its
  size follows the number of boundaries, never the length of their lists.
  `claude-compacted-history.live.test.ts` pages back through compactions
  written by the pinned CLI (loopback model, no credentials); rerun it on
  every Claude bump.
- **Both hydration sites record where the transcript starts.**
  `hydratePersistedSessionMessages` and `installPromptTranscript` call
  `noteHydratedTranscriptStart` with the first record the SDK returned, right
  after `resetTranscriptEpoch`. A new site that replaces `session.messages`
  from the rollout must do the same, or earlier blocks belong to the wrong
  epoch and are not offered.
- **A read never changes the session.** No `lastAccessed` touch, no
  hydration, no write to `session.messages`, the epoch or the revision. State
  lives in a `WeakMap` beside the session and is dropped with it.
- **Reads are bounded.** The index scan streams the rollout in 1 MiB chunks
  and parses only boundary lines. A block read parses only the lines between
  the boundary it ends at and the one two before it (wider for a rewound
  branch or a preserved segment), up to `EARLIER_WINDOW_MAX_BYTES` (128 MiB),
  and yields while parsing. Parsed blocks are cached for all sessions together, up to
  `EARLIER_BLOCK_CACHE_MAX_BLOCKS` (8) and `EARLIER_BLOCK_CACHE_MAX_BYTES`
  (64 MiB of encoded normalized rows, including restored subagent output).
  The archive indexes subagent sidecars for the epoch and opens transcripts
  only for launches in the requested block.
- **A block ordinal is served only after the block before it was read.** The
  cut for block N+1 is the boundary block N began at, so an ordinal no read
  has reached answers as unreadable, never as a guess.
- **A failed read leaves history incomplete.** The page answers
  `complete: false` with no cursor, and the same request can retry. Every
  unreadable block logs `transcript.earlier-read-failed` with a content-free
  reason: a fixed `UnreadableReason`, or an exception's code or name. A new
  way to give up goes through `unreadable()`.

## Steering waits for the current step

What the CLI does with a message written into a running turn is recorded from
the real CLI in
[`test-fixtures/claude-steer-priority.json`](test-fixtures/claude-steer-priority.json)
by `src/services/claude-steer-priority.live-probe.ts` (credential-free,
loopback model). `claude-steer-priority.live.test.ts` compares the two in the
slow tier; record again and read the diff on a CLI bump. It shows:

- **`priority: "now"` does not stop a running command.** The command runs to
  its end, a later call of the same response is refused, the turn ends as
  `aborted_tools`, and only then does the message start a turn of its own. It
  costs the rest of the step and saves no time, so nothing here sends it.
- **`priority: "next"` is read at the next step**, inside the command's tool
  result and in the same turn. Every steer is sent this way.
- **A command moved to the background keeps running**, and the message is read
  at once. A later call of the same response then starts immediately, without
  the first one's result.
- **An interrupt kills the command at once**, and a message already queued
  runs next. `cancelQueued` withdraws that message instead: it is never read.
- **An interrupt also works with nothing queued.** A message written after it
  is read next, in the main turn and in a continuation that background work
  started. The interrupted result names no input.
- **`cancelAsyncMessage(uuid)` withdraws one queued message** and leaves the
  rest, task notifications included. The SDK has it at runtime but not in its
  types.

When touching steering (`claude-steer-delivery.ts`,
`claude-steer-background.ts`, `steerClaudeSession`):

- **`applied` means the CLI holds the steer, not that Claude read it.** The
  transcript row (`steer:<requestId>`) is added when the CLI's
  `command_lifecycle` frame says the message started. Until then the reading is
  `waiting`; `GET /session/:id/steer/dispatch` reports it, and the backend acts
  on it ([native-agent-service.md](../../docs/architecture/native-agent-service.md#steers-the-agent-has-not-read-yet)).
- **`unread` needs proof.** Either the CLI said it withdrew the message, or its
  process ended and the rollout does not hold it. Anything else is `unknown`,
  because the backend sends an `unread` steer again. After a bridge restart the
  rollout can only prove that a steer was read. A rollout with a line that does
  not parse proves nothing unless the steer is in it: the record cut short may
  be the steer.
- **A steer settled before the request that sent it is answered is reported as
  settled.** Unread answers `idle`, unaccounted for `unknown`, never `applied`.
- **Move only a root Bash call that nothing waits on.** A call with a later
  unstarted call in the same response stays in the foreground: the bridge
  cannot tell whether that call needs the result, so it assumes so.
- **Never await `backgroundTasks()` on the frame or hook path.** A refusal, or
  background tasks being disabled, means the steer waits. It fails neither the
  steer nor the turn.
- **"Interrupt and send" is an interrupt, then a `next` message.** The steer is
  reserved on the turn first (`reserveSteerInput`), so the interrupted result
  does not end the turn. Steers that were already waiting are withdrawn one by
  one before the interrupt, so the urgent message is read first; the backend
  queues them again. Not `cancelQueued`: it would also drop a finished
  background command's report.
- **Check the run again after every await in a steer.** Another turn can have
  replaced the one it was for. A steer that reserved, interrupted and pushed
  nothing answers `idle`, and the new turn is never interrupted.
- **Report an interrupt only when the CLI confirmed it** (`interrupted` on the
  answer). The renderer says "Interrupted" on that alone.
- **Never offer the CLI a uuid it has cancelled.** It drops the message without
  a word. A withdrawn steer that is sent again gets a new uuid
  (`steerInputUuid`); the request id stays the journal's key.
- **No result names relayed text** (`isSynthetic`), so the turn stops waiting
  for a relayed steer when it starts, not when a result names it. The backend
  does not mark agent mail this way today.

## Session catalogue and transport

When touching the session catalogue (`session-manager-catalog.ts`):

- **A control that is still set is not necessarily usable.** Once the CLI's
  input is closed (an idle release, a retirement, a close) the process is
  exiting, and every control request races that exit and is rejected with
  `Query closed before response received`. Reads go through `readableControl`,
  which skips a control marked `queryControlDraining`. Input closes and the
  marker is set in two places only: `drainClaudeRuntime()` in
  `session-manager-runtime.ts`, and teardown (`takeQueryControls`). Route a new
  close site through the first so it cannot forget the marker. A turn hands
  `session.queryControl` back when it releases the foreground. `readableControl`
  then uses the open runtime's control directly for catalogues and MCP actions;
  configuration writes use it too. None of these reads extends the idle window.
- **Reads fall back, writes conflict.** `isClosedTransportError` maps a dead
  transport onto the cached answer for `/commands` and `/mcp`, and onto 409 for
  `/config` — a settings change that never reached the CLI must not look like it
  succeeded. Every other error still propagates; do not widen that match.
- **The no-control fallback costs a process.** `createProbe()` spawns a whole
  Claude CLI, so `commandInventory` caches the catalogue the way `mcpInventory`
  already did, and the model catalogue keeps its own answer. The backend re-reads both on every session projection
  (`native-agent/full-projection.ts`), so an uncached fallback is one spawn
  per turn boundary rather than a one-off.
- **A probe's list is not the session's.** It has none of the inline servers, so
  an MCP action through a probe updates only the row it acted on
  (`performSessionMcpAction`). Only a control of the session's own CLI replaces
  `mcpInventory`, and the layers come from the launch record, because the CLI
  reports an inline server as `dynamic` (`session.mcpServerLayers`).
- **Every SDK frame has a declared fate.** `HANDLED_SDK_MESSAGE_TYPES` and
  `SYSTEM_SUBTYPE_DISPOSITIONS` (`src/types/index.ts`) are `Record`s over the
  SDK's own unions, so an SDK bump that adds a message type or `system`
  subtype fails the typecheck until someone decides whether it is handled,
  kept as a health notice, or ignored as inventory. `system` subtypes the CLI
  emits but the SDK's union does not name (`session_title_changed`,
  `vcs_state_changed`, …) get their fate in
  `INTERNAL_SYSTEM_SUBTYPE_DISPOSITIONS`; any other unnamed subtype is
  counted as `system:<subtype>` drift. Content blocks the parser has no
  branch for are counted as `block:<type>` drift.
- **The native tab never sees SSE.** The backend polls `GET /session/:id` and
  the transcript routes; the bridge's only SSE stream is the backend
  observer's content-free `?observe=1` wakeup. Turn-scoped state the tab must
  show (activity, thinking estimate, background tasks) has to be in that
  snapshot. A row derived from a record the rollout keeps (a task report, an
  interruption marker) must be produced by both the live loop and
  `normalizePersistedSessionMessages`, or a reload will disagree with the live
  tab.
- **That snapshot is bounded, not the record behind it.** Serve
  `backgroundTasks` through `backgroundTasksForSnapshot`
  (`background-task-snapshot.ts`): fields cut to what the backend keeps, and
  the map to `SNAPSHOT_BACKGROUND_TASKS_MAX_BYTES`, live tasks always listed.
  The task history is bounded only by count, and 128 shell tasks at their own
  per-field bounds once outgrew the backend's read and failed the tab on every
  poll. Any new field that grows with the session needs its own bound here too;
  the backend reads the resource with `sessionSnapshotBudget`, never its own cap.
- **The SSE stream keeps no replay.** `routes/events.ts` serves only
  `?observe=1` (anything else is a 400): one content-free frame per emitter
  revision, under a `generation:revision` cursor. A reconnect whose cursor is
  not the current one gets `replay.required`; nothing is serialized or
  retained for replay.
- **Every state change moves the state revision**
  ([State revisions](../AGENTS.md#state-revisions)). `eventEmitter.emit` bumps
  it for every session event except `message.updated`/`message.patched`
  (transcript only), before the fan-out, so the frame carries it. A change to
  what `GET /session/:id` or its three side routes return that emits no event
  (a status flip at admission, settle or close, a hold) calls
  `eventEmitter.announceState(sessionId)`, which reaches only the observe
  stream, never the bridge's own listeners or tests that capture events.
  `routes/session-state-revision.test.ts` drives each path and fails on a
  change without a move; add a new path there.
- **No route deletes a rollout.** The bridge serves no `DELETE /session/:id`
  and no code in it calls the SDK's `deleteSession`; an older bridge's DELETE
  did, which removed the `{sessionId}.jsonl` rollout. Tab close uses
  `POST /session/:id/close` (`closeSessionRetainingHistory`), which stops the
  query and keeps the rollout; nothing may fall back from close to DELETE.
  Close answers 503 pending, keeping the session registered and fenced, when
  it cannot prove the query stopped (`Query.close()` threw or did not settle,
  or a racing dispatch claim did not settle).
- **`app.onError` is registered on purpose.** Hono's default handler passes the
  raw error to `console.error`, which under Bun prints a source-context dump of
  whichever minified vendor file threw, with no indication of which request
  produced it.

## Agent Capabilities session plugins

A prompt's `capabilityPlugins` are inline plugins the backend staged for that
session alone (`capability-session-plugins.ts`; "Session-private delivery" in
`docs/architecture/agent-capabilities-management.md`). Accept a path only as a
direct, non-link, content-addressed child of the root the backend names in
`ORKESTRATOR_CAPABILITY_SESSION_PLUGINS_DIR` that holds a plugin manifest, and
never on a read-only turn: unlike a coordinator mirror, these skills keep their
frontmatter. They are part of the launch's plugin set, so they go through
`resolveClaudeTurnPlugins` like every other plugin.

Runtime proof comes from what the CLI reported, never from what was sent:
`capability-evidence.ts` records each `system/init`'s loaded plugins (with
their directories) and skills, and the skills a `Skill` call invoked (names
only, never its arguments). `GET /session/:id/capability-evidence` serves them
and is no-touch like `/activity`: `peekSession` only, and an unknown session is
`{ state: "missing" }`, never 404.

## Coordinator skills

A coordinator gets the user's and the project's skills only as the mirrored
plugins `coordinator-skills.ts` builds, never by turning on a settings source
(see "Skills" in `docs/architecture/coordinator.md`). Keep three things true:

- **A mirror carries text, not behaviour.** `KEPT_FRONTMATTER_KEYS` is an
  allowlist and values are re-serialised; never copy a `SKILL.md` through or
  add a key that runs, grants or forks (`hooks`, `allowed-tools`, `context`,
  `agent`).
- **Managed settings stay on for every read-only turn**
  (`claudeManagedSettings`). They are what stops plugin and skill hooks and
  skill inline shell, none of which the PreToolUse hook sees.
- **A tool `allowed-tools` could grant is denied by capability.** A grant
  skips `canUseTool`, so a built-in that writes, runs an unvetted shell or
  reaches the network belongs in `CAPABILITY_TOOLS` (`read-only-policy.ts`).

## Coordinator shell allowlist

`src/services/read-only-policy.ts` holds the read-only boundary for shell,
because no tool-name rule can separate `git log` from `git commit` — which is
why `capabilityPolicy`'s `shell.mutate` maps to no tool names at all. Three
invariants keep it honest:

- **The command checked must be the command that runs.**
  `read-only-shell-syntax.ts` admits only shell whose words are known before
  it runs: quoted words, `\` escapes, `;`, newlines, `&&`, `||`, plain pipes,
  and a command that is only `NAME=value` (a plain value, run whatever came
  before it), whose `$NAME`/`${NAME}` it substitutes. It refuses redirection,
  substitution, globs, grouping, background `&`, comments and any other `$`.
  `isReadOnlyShellCommand` judges each command of the list on its own (`git
  diff a..b --stat; git show b:x | grep -n "y z"`), and what runs is
  `serializeShellList` of the words judged (the hook's `updatedInput`
  whenever it differs from the text the model wrote), so a reading the shell
  would not share cannot reach it. `read-only-shell-syntax.integration.test.ts` checks the parser against
  real bash. `cd` (alone in a list) and `git -C` may name only an existing
  directory physically inside the checkout (`directoriesWithin`). The session's
  `cwd` is the root, wherever an earlier call left the shell. `cd` bypasses
  `CDPATH`, and multiple `git -C` options are checked in order. The list
  operators determine where each command may run, and `shellCommandRefused`
  checks arguments from all of those directories. `sed` is admitted
  only for line-number ranges to print (`sed -n 120,180p`). A pipe
  also makes a stage's stdin the model's to write, so a path need never
  appear as a token: a program that takes file names from its input
  (`du`/`sort`/`wc --files0-from`, `find -files0-from`, `file -f`) is refused
  by `shellCommandRefused` wherever the sandbox is not behind the hook.
- **The program name is not the whole command.** A program that launches another
  program does not belong in `READ_ONLY_COMMANDS` whatever it is called — `env`
  is absent for that reason, and a path (`bin/cat`) names whatever the checkout
  put there, so programs run by bare name only. Where a reading tool has a
  writing flag, name it in `MUTATING_ARGUMENTS` (`find -delete`, `sort -o`).
  A one-letter flag there also matches
  inside a cluster or with its value attached (`-no out`, `-oout`). A tool that
  writes a positional (`uniq in out`) belongs in `POSITIONAL_LIMITS`. AWK is
  limited to field printing and numeric line selection with an optional
  literal field separator. yq is limited to field selectors and file operands.
  Git subcommands whose effect depends on their arguments belong in
  `CONDITIONAL_GIT_SUBCOMMANDS`, not the flat read-only set: `branch`, `tag`,
  `remote` and `config` all read in one form and write in another.
- **Assume no sandbox behind it.** The SDK sandbox lets a command write its
  working directory, which for a coordinator is the user's checkout, so
  `claudeReadOnlySandbox` denies writes there (`filesystem.denyWrite`). Where
  the sandbox cannot run commands at all (Windows; Linux without bubblewrap
  and socat, or whose bubblewrap cannot nest the CLI's user namespace; the
  launcher says so in `ORKESTRATOR_COORDINATOR_COMMAND_SANDBOX`; for a
  read-only review turn in an ordinary bridge, the bridge's own probe,
  `claudeReadOnlyCommandSandbox`) it is left off and this allowlist is the
  whole boundary. A command it admits must neither write
  nor reach the network on its own, which is why `gh`, `curl` and
  `git ls-remote` are refused rather than left to the sandbox. Git inspection
  needs an explicit `required` sandbox decision for a coordinator: repository
  and ambient configuration can launch helpers even for `git diff` or
  `git status`, so a hook-only coordinator uses reading tools or delegates Git
  to a worker. A reviewer's `readOnly` turn outside a coordinator process
  (`gitWithoutSandbox: "harden"`) runs admitted Git reads without the sandbox
  instead, because checking the reviewed commit is its job: the hook inserts
  `--no-ext-diff --no-textconv --submodule=short` (`HARDENED_GIT_ARGUMENTS`,
  through the hook's `updatedInput` with no permission decision), refuses
  `git status -v`, any user `--submodule` (an inline submodule diff runs a
  child Git the flags never reach) and remerge diffs (`--remerge-diff`,
  `--diff-merges=remerge`/`r`, which re-run the merge and its configured
  driver), and the turn's environment outranks fsmonitor, hooks, GPG programs,
  lazy fetches, `diff.submodule` and `log.diffMerges`
  (`withReadOnlyGitConfig`). A new Git option that runs a helper no flag
  reaches belongs in `HARDENED_GIT_REFUSED_ARGUMENTS`.
  `read-only-policy-review-git.integration.test.ts` runs every admitted form
  against real Git and a hostile checkout, and
  `read-only-hardened-git.live.test.ts` proves the pinned CLI runs the
  rewritten command; rerun it on every CLI bump. A filter driver the checkout's
  own config names can still run when a command reads worktree files; only the
  environment's own writers can have configured one.
- **A coordinator reads its own runtime and not the rest of the data
  directory.** `read-only-path-boundary.ts` holds the rule for both layers: the
  sandbox's `denyRead`/`allowRead` for commands, and the hook for `Read`, `Grep`
  and `Glob`, which the CLI runs outside the sandbox. Something a coordinator must
  newly read from the data directory goes in `coordinatorReadBoundary`'s
  allowance, and a secret must never be placed where that allowance reaches.
  `conformance-coordinator-read-boundary-live.test.ts` proves it on the pinned CLI
  with a scripted model and a fixture directory.
- **Git runs against the checkout and nothing else.** Options before the
  subcommand are an allowlist (`GIT_GLOBAL_OPTIONS`, exact match), because
  `--git-dir`, `--work-tree` and `-c` can change which configuration Git obeys.
  The `-C` check also refuses a nested repository, submodule or bare layout
  between the effective Git directory and the checkout root. A read-only turn's
  CLI also runs with `withReadOnlyGitConfig` (`runtime-env.ts`), which turns fsmonitor, hooks
  and the signature programs off through `GIT_CONFIG_COUNT`, outranking the
  checkout's own config, and sets `GIT_OPTIONAL_LOCKS=0` and
  `GIT_NO_LAZY_FETCH=1`.

## Goals stay with the backend

Orkestrator's goal loop runs in the backend ([goals.md](../../docs/architecture/goals.md);
decisions D1 and D2 of the retired goal plan, `git show 2b876486b:plans/goals.md`), so
the CLI's goal tool is in `disallowedTools` on every turn (`SetGoal`, and its
name before 2.1.326, `ProposeGoal`; `NATIVE_GOAL_TOOL_NAMES`), and the catalogue's `/goal`
row is replaced by the backend's session action. Two loops must never stack on
one session.

## Overload retries

Claude Code retries a 529 itself; the bridge adds no loop of its own. A session
whose own policy is `pipeline` (Multi Review, build stages, graph nodes) runs
with a longer backoff through `CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS` and
`..._MAX_DELAY_MS` (`withUnattendedOverloadRetry`, `runtime-env.ts`). Read the
session's policy, not the turn's: a read-only turn replaces the policy it runs
under. Never set `CLAUDE_CODE_RETRY_WATCHDOG` or raise `CLAUDE_CODE_MAX_RETRIES`
for this: both also wait out usage and rate limits. See
[1010](../../docs/todo/agent-engines/1010-model-capacity-backoff-retry.md).

## Tool input streaming

A `pipeline` session's turn that submits a workflow result (its prompt names
`workflowResultTool`) launches its CLI with
`CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=0` (`buffersToolInput` and
`withBufferedToolInput`, `runtime-env.ts`). The pinned CLI turns fine-grained
tool streaming on for first-party models through a server-side flag; with it
on, the API streams a tool's input without checking it, and a large report
with one bad escape reaches the CLI as JSON it cannot parse. The CLI then
refuses the call without reaching the backend and keeps the input as
`{"__unparsedToolInput": {raw, len}}`, which the model reads as a wrapper it
added. `0` is the only override the CLI reads, and it wins over the flag.

- **Pipeline result turns only.** Interactive chats and pipeline turns without
  a result keep the streaming, which shows a long Write or Edit as it is
  generated. Read the session's policy, as for overload retries: a reviewer's
  read-only turn replaces the policy it runs under.
- **It is launch-only, one way.** The launch profile records
  `bufferedToolInput`. A result turn cannot join a CLI launched with streaming
  on (an idle one is replaced; one that owes work refuses with 409), but any
  turn may join a CLI launched with it off.
- **Recheck on every Claude bump** that the variable is still read as a
  tri-state boolean and still gates `eager_input_streaming`.
