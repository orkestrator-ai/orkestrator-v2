# Pi bridge

`bridges/pi-bridge` drives Pi's own TypeScript SDK
(`@earendil-works/pi-coding-agent`) in process and serves the same HTTP routes
and the same transcript shape as every other bridge, so the backend, the store
and the renderer cannot tell which engine is behind a session. The rules in
[`bridges/AGENTS.md`](../AGENTS.md) and the root [`AGENTS.md`](../../AGENTS.md)
also apply.

Pi differs from the other platforms in one way that matters, and it is confined
to two files. Pi is a *harness*, not a vendor: it fronts fifteen-odd model
providers using the user's own credentials. So a model is identified by a pair
rather than a name, and "signed in" is one answer per provider.

- `models.ts` encodes the pair as `provider/modelId`, split on the **first**
  slash only — an OpenRouter id contains its own. This is the same encoding
  OpenCode already uses, so one convention covers both pickers.
- The reasoning axis is Pi's **thinking level**, and the supported set per model
  comes from Pi's own `getSupportedThinkingLevels` rather than being derived
  from `thinkingLevelMap` here. The rule is not the obvious one: a `null`
  mapping excludes a level, but `xhigh` and `max` additionally require an
  *explicit* mapping, so an absent key excludes those two and includes every
  other. Getting that wrong offers controls the model then clamps away, and a
  clamped turn succeeds — it simply thinks less than the user asked. `off` is a
  real level, not an absence; the shared `default` id has no Pi equivalent.
- A fresh session's level is resolved the way Pi resolves it — per-model
  setting, then global default, then `medium` — reading the same
  `settings.json` that `/thinking` writes, so one preference serves both the
  model picker and a Pi terminal tab. `thinking_level_changed` is echoed back
  into the composer so the picker shows the level actually in force after Pi
  clamps it.
- A session with no explicit model starts on Pi's saved default
  (`defaultProvider`/`defaultModel`, what `/model` writes) when a signed-in
  provider serves it, then on `PI_BRIDGE_DEFAULT_MODEL`, then on the
  last resort from `lastResortModelId` in `models.ts` (`defaultModelIds` in
  `agent-session.ts` supplies the preferences). The last resort is the
  catalogue's first model, except when its provider uses a ChatGPT subscription
  login (`openai` with OAuth since Pi 1.2.0, or legacy `openai-codex`). Then
  it is the newest model in pi-ai's ChatGPT-backend catalogue (the
  `openai-codex` provider's built-in list) that the login offers: the login
  can refuse other models its provider lists. `models.test.ts` pins this
  premise against the real SDK; recheck it on every Pi bump. Project settings
  count only when the session trusts the project.
- Tests run with `src/testing/test-isolation.ts` preloaded (`test:bridge`). It points
  `PI_CODING_AGENT_DIR` at a temporary directory, so no test reads the
  developer's saved default or writes `auth.json`/`models-store.json` into
  their `~/.pi/agent`. A focused `bun test` outside `test:bridge` should add
  `--preload ./src/testing/test-isolation.ts` or isolate its own directory.
- `credentials.ts` reports per-provider status. Settings uses a separate
  `--settings-login` child (`settings-login.ts`) for one account-wide SDK
  login or logout. Keep keys and pasted codes on stdin and out of progress
  replies; its exit code (`SETTINGS_LOGIN_EXIT`) is the whole answer. A key is
  stored through `literalConfigValue`, because Pi runs a stored value that
  starts with `!` as a shell command and expands `$NAME` from the environment.
  It accepts exactly one secret: a key setup that asks for anything else
  (Bedrock, Cloudflare, Vertex) exits `NEEDS_MORE` before Pi stores anything.
  OpenAI's ChatGPT login gets Pi's own device ID (`getOrCreateDeviceId`). A
  cancel is SIGTERM, which aborts the SDK's signal: Pi either stops before its
  store write or finishes it, so never SIGKILL a child that may be writing. A
  `CredentialSynchronizationError` means the store changed, so it exits
  `SAVED`. Pi terminals also support `/login`. Containers receive a restricted
  copy of the provider inputs.

## One row per model response

`translate.ts` writes each model response to a row of its own: Pi's
`message_start` for an assistant message closes the current row, and the next
content opens one lazily. Pi runs a response's tools after its `message_end`
and before the next `message_start`, so their cards stay on the row of the
response that requested them. Never fold a whole turn back into one row: a
turn can run for hours, and a multi-megabyte row fits no transcript window, so
readers can only show a front-trimmed copy and lose it once newer rows push it
out of the live tail. A tool update, result or image goes to the row holding
that call (`toolCallRows`), a nested call to the row holding its parent, and a
`tool_execution_start` always to the current row, because some providers
reuse call ids across responses. Every row change goes through `rowChanged` /
`noteRowRevised` (`src/transcript.ts`): it bumps `state.revision`, which is what
the backend's transcript token keys on, and notes the row for
`revisedMessageIds`, so a late update to a row newer ones pushed out of the
live window reaches readers through `revisedMessages`. `resetRenderedHistory`
clears the notes; a new change site must use the helper, not bump `revision`
alone. "Did this turn answer" is
`turnOpenedAssistantRow`, not `currentAssistantMessageId`, which a response
boundary clears mid-turn. A resume replays one row per Pi entry, dated by the
entry, so live and resumed transcripts have the same shape.

A turn Pi ended on a failed response (`stopReason: "error"` on its last
response, which `finishTurn` fails) gets an error `status` line saying why
(`appendTurnFailure`), on its last row or a new one when the turn produced
none. A retried response that a later answer replaces adds nothing.

## Model attribution

A row names the model that produced it, not the composer selection. Pi's
`AssistantMessage` carries the model it asked for (`provider`, `model`) and,
when the provider reports it, the one that answered (`responseModel`: an
alias resolved to a dated model, or a fallback model). `responseModelId` in
`models.ts` tries `provider/responseModel` and then `provider/model`, checking
each against the byte limit also used by backend usage normalization. Each
assistant frame updates the open row, and `hydrateHistory` uses the same model
resolver. Rows with no usable ID use the selection, preferring Pi's recorded
model changes when replaying history. Never write a response's model into
`composer.selectedModelId`: an alias resolving is not the user choosing
another model, and the picker would then offer an id the catalogue lacks.

`turn-usage.ts` totals the current prompt's assistant usage, including paid
errors and aborts. A turn names a model only when its token and cost
contributors all identify that model. The cost delta also includes cache
warming, summaries and tool results, so a mixed or unidentified charge keeps
the full cost with no model ID. The session-wide `usage.modelId` follows the
latest answer. Pi's own context calculation still supplies occupancy, and the
context-window lookup falls back to the selection when the answering model is
absent from the catalogue.

## Fork, rewind and branch targets

A fork or rewind names a transcript row, and `history-target.ts` turns it into
a cut in Pi's tree. Three rules hold it to what the reader picked:

- **A live row id is not a Pi entry id.** Pi appends an entry only after its
  listeners have seen `message_end`, so a live row gets a bridge id. The
  row remembers its emitted Pi message until the next frame can resolve its
  stable entry id (`historyEntries`, persisted in `state.json`). Capture these
  ids before detach and persistence too. Tool-only responses bind once their
  tool row is created. HTTP prompts bind only to a user frame Pi emitted;
  local exchanges and cancelled-before-send rows have no mapping. Never infer
  a target from row counts or from the next prompt: refuse unknown mappings.
  Replayed rows already use Pi entry ids.
- **A prompt is cut before itself; a response is kept with its tool results.**
  A row that resolves to nothing is refused with 409; a fork never falls back
  to the newest prompt (that forked the wrong turns, 2026-11-06).
- **Pi moves its leaf in memory only.** Reopening the file puts it back on the
  newest entry, so a rewind or branch switch records the leaf it chose
  (`historyLeaf`, persisted in `state.json`) and every reopen re-applies it
  until something is appended under it. Render a rewound branch from that
  leaf, never from the file's own.
- **Other branches are listed by leaf entry id.** `GET /session/:id/branches`
  (`session-branches.ts`) is the only way a client learns an entry id of a
  branch it is not on: a rewind replaces the rendered rows. It reads the live
  `SessionManager`, lists leaves off the active path that hold conversation
  the active branch does not share, and is bounded by
  `NATIVE_AGENT_BRANCH_LIST_LIMITS`. It is a user-initiated read (it may
  attach the session), so nothing polls it.
- **A branch summary is opt-in and costs a model call.** `POST
  /session/:id/branches/:entryId` with `{ "summarize": true }` has Pi
  summarize the branch being left (`branch-switch.ts`); no body, or
  `summarize: false`, must stay a navigation with no model call. Pi appends
  the `branch_summary` entry as the new leaf, a child of the selected entry,
  so the "keep the selected leaf" step must not move past it. The switch
  claims `dispatching` before its first await; while Pi summarizes,
  `branchSummary` reports the session running and the cancel routes abort it.
  The timeout starts with the claim, so a stopped or timed-out cold attach
  cannot enter navigation when it finishes. The pinned SDK patch checks the
  cancellation signal before mutating the tree, including after extension
  hooks, and keeps the original leaf when summary persistence fails.
  Every way it ends without moving the leaf answers as that (409
  `cancelled: true` with a `reason`, or 422 `branch-summary-failed`), never
  200 and never the opaque 500.

## State revisions and the observe stream

The backend learns that a session moved without reading it ([design D7](../../docs/architecture/push-events.md#d7-bridge-revisions-are-the-change-signal);
`src/observation.ts`, `src/state-read.ts`):

- **One state revision** (`stateRevision`, `<generation>:<counter>`) covers
  everything the backend's state read gets for a Pi session: the `/status`
  body, `GET /session/:id/queue`, `/approvals` and `/interactions`, and the
  composer's own revision. `/status` with a still-current
  `?knownStateRevision=` answers `{ unchanged: true, stateRevision }`; every
  read settles the revision against a digest of that content, so `unchanged`
  is never wrong, even after a change no site announced.
- **The composer has its own revision** (`composerRevision`, also in the
  body). With a current `?knownComposerRevision=` the body omits `composer`.
  Without either query the body is the full one plus both revisions: the
  backend's interactive snapshot needs `composer`.
- **The transcript revision** in each frame is `piTranscriptRevision`: the
  process generation, `transcriptEpoch`, `droppedMessages` and `revision`,
  which is what the transcript route's token keys on.
- **`GET /event/subscribe?observe=1`** serves the shared
  `BridgeObservationHub`: content-free `session.changed` frames with
  `sessionId`, `stateRevision` and `transcriptRevision`, coalesced to one per
  session per synchronous burst. A removed session gets one frame with no
  revision. It never touches liveness, hydrates or re-attaches, and shutdown
  closes it.
- **Every mutation must announce itself.** Use `revisionChanged(state)`
  instead of `state.revision += 1` (it moves `revision`, which `/status`
  carries, so it always moves the state revision too), and `stateChanged`
  for a change to the state read that does not move `revision` (prompt
  claims, policy, detach, MCP inventory, readiness, runtime health through
  `ObservedRuntimeHealth`). `rowChanged` announces itself, and every write
  route announces once answered as a backstop. Both helpers are synchronous
  and safe on the SDK listener. `src/state-revision.test.ts` drives each
  mutation path and fails when the state read changed but the revision did
  not; add a new path there.

## When touching the Pi bridge

- The engine boundary is `src/translate.ts` and `src/tool-rendering.ts`. Every
  Pi-specific shape stops there; nothing downstream should learn a new field to
  render a Pi turn.
- Pi does not fail a run by rejecting it. A provider error, or a run that
  threw (an OAuth refresh that failed), arrives as an assistant message with
  `stopReason: "error"` and the run still resolves; `translate.ts` keeps the
  last response's failure (`turnError`) and `finishTurn` fails the turn with
  it. Pi retries within the same run, so only the last response counts.
- Pi refuses a prompt in preflight with a plain error. Nothing has run, so the
  route answers a definite refusal, never the outcome-unknown 500: 401
  `authentication-required` when the bridge's own check finds the model's
  provider signed out (`assertModelSignedIn`, after Pi refuses preflight), otherwise
  422 `prompt-refused` with Pi's reason (`PromptRefusedError`). Local extension
  commands and input handlers run before Pi needs model credentials; never put
  a selected-model auth check ahead of their dispatch. Selected command bindings
  are still validated before any command can execute.
- `applySessionEvent` never awaits. It runs on the SDK's own listener, so an
  await there would let a large transcript back-pressure a live run.
- A tool variant Pi adds — or a custom tool from a project extension, whose
  shape this bridge cannot know at all — must degrade to a plain card, never
  throw. These branches run mid-turn.
- `GET /session/list` reads a head and tail window of the newest session
  files (`session-headers.ts`) rather than calling `SessionManager.list`,
  which reads every file in full. It is a second reader of Pi's private
  format: anything it does not recognise (a header version, an entry shape)
  hands the whole list to `SessionManager.list`, and
  `session-headers.test.ts` compares it with Pi's own listing on files the
  pinned SDK wrote, so recheck it on every Pi bump. Where it differs from Pi
  by design is listed at the top of the module. The answer is kept while no
  session file changes (`session-list-cache.ts`). A timeout aborts the read
  and answers 504 with a fixed message; it is never an empty list.
- The conversation lives in Pi's own JSONL session file, not in this bridge.
  Losing the bridge's state costs a rendered transcript; it never costs the
  conversation. That is why `detachSession` keeps `sessionFile` and why a
  restart re-attaches to the same session rather than starting a new one.
- A write to that file can fail (disk full, quota). Pi 1.5 rolls the entry
  back and rethrows, which fails the run with the file system's error and
  says nothing about the conversation. `watchSessionFileWrites` wraps the
  session manager's `_persist` and adds the shared lost-write advisory
  (`@orkestrator/protocol/native-agent-lost-writes`) once per session.
  `sdk-session.test.ts` proves it against the real SDK; recheck that `_persist`
  is still the one write path on every Pi bump.
- Approvals follow the session's execution policy: `ask` parks a call, `deny`
  refuses it, and a session with no policy runs as the host default,
  `auto-approve`. When the gate asks, every timeout,
  disconnect, closing session and unparseable answer **denies**. A turn that
  ends with a call still parked denies it too — leaving it unanswered wedges the
  turn and, with it, the environment's activity state.
- An extension dialog follows its Pi 1.6.1 `blockedKind`
  (`src/extension-dialogs.ts`): `confirm` marked `permission` parks in
  `approvals` as a `permission` card, anything else is a `question` on
  `/interactions` (answered at `POST …/interactions/:id`, paused at
  `…/hold`). Like an approval, every timeout, decline, turn end and `deny`
  policy gives the extension no answer, never a guessed one.
- Pi 1.6+ facts ride the shared shapes ("Provider-neutral turn shapes" in
  [agent-engines.md](../../docs/architecture/agent-engines.md)):
  `after_provider_response` headers become `rateLimits` windows on `/status`
  and `failedTurn.retryAfterMs` (`src/provider-limits.ts`, parsed numbers
  only, never a raw header value); `takeUnreportedDiagnostics()` and
  models.json warnings become provider notices with a `code` and a stable id
  (`src/pi-diagnostics.ts`); `pi.appendUsage` records are the turn row's
  `subagentCostUsd` / `subagentTokens` (already inside `costUsd`). A cancelled
  turn gets one interruption row (`interruption.source`: `user` for the
  cancel routes, `system` for the bridge's own timeout, `session` for an
  extension's `ctx.abort()`, `provider` otherwise), keyed on its last Pi entry
  (`interruptedEntries`) so a re-render from Pi's file writes it again.
- A pause (`POST …/approvals/:approvalId/hold`) only moves the approval's
  deadline — to the 24 h ceiling, capped by the turn budget
  (`turnDeadlineAt`) — and expiry there still denies. It never answers the
  call; keep it routed ahead of the decision route, which denies by default.
- A prompt claims a process-local token (`promptClaim`) synchronously at route
  entry, before its body is read, when nothing else owns the session; an
  unused reservation (validation error, duplicate, local answer, busy refusal)
  is released with its own cancel record only. A cancel that arrives before Pi
  has produced a cancel handle is parked against that claim and answered 202
  `{ cancelled: false, pending: true }`, never `cancelled`; so is a provider
  abort that hangs or rejects (the next request retries it). The prompt route
  checks for it after every preparation await and settles without calling Pi.
  In Pi's preflight the cancel calls `session.abort()` at once (pinned SDK
  1.4 aborts an auto-compaction and pre-empts a run `_startRun` is preparing;
  that abort waits for the run to settle, so it is never awaited) and again
  when Pi accepts, because `_startRun` resets the abort flag when it begins.
  A run Pi reports settled with `aborted: true` — whoever aborted it,
  including an extension — ends the turn cancelled (idle, structured result
  `interrupted`), never completed. Acceptance is bounded by
  `PI_BRIDGE_STARTUP_TIMEOUT_MS` (default 5 min, floor 30 s): past it the route
  answers 424 with an explicit error, but the claim and `dispatching` are kept
  until Pi settles the prompt — a late acceptance is aborted and observed — so
  every status route reports running while something can still reach Pi.
  Config and compaction take no claim, so a cancel during them cannot stop a
  later prompt. Close marks the session closed before its first
  await: new prompts get 409, one still preparing settles as cancelled, and
  `/close` keeps the session registered until its removal is published (503
  pending otherwise).
- A compaction is stoppable work (`src/compaction-controls.ts`). While one
  runs, `/status` and `/session/:id` report `running` with
  `activity: "compacting"`, so the tab shows Stop for a manual compaction
  too, which owns no prompt claim. A turn's own compaction stops with the
  turn (`abort()` aborts it). With no claim, the cancel routes stop the manual
  compaction with `abortCompaction()`, re-applied on `compaction_start`
  because Pi creates its abort controller only after `compact()`'s own
  `abort()`; they answer `cancelled: true` once the compact route settles, and
  that route answers 409 `cancelled: true`. Only an abort the route was asked
  for counts as stopped; any other rejection is still a failure. Pi's two
  fixed refusals when there is nothing to compact ("Nothing to compact
  (session too small)", "Already compacted") answer 409 with that reason, so
  a `/compact` on a short session tells the user why instead of a 500.
- Auto-compaction is a per-session toggle published as the `autoCompaction`
  model parameter on every model, defaulting to Pi's own `compaction.enabled`.
  Never call `setAutoCompactionEnabled`: it writes the account-wide
  `settings.json`. The choice overrides the session's `SettingsManager`
  instance (`getCompactionEnabled`, read live, so it survives the manager's own
  `save()`) and is persisted in `state.json`.
- The prompt journal is written to `state.json` and awaited before any prompt
  with a request id reaches Pi, on the idle and the follow-up path alike, and
  in the same synchronous step as the duplicate check, so one id can never be
  handed over twice. `/dispatch` answers `absent` only while the session's
  `promptJournalComplete` holds: set for a session `createSession` built
  fresh, kept across a restart only when the record carried it and every
  journal entry loaded, and cleared for good by the 256-record eviction. A
  resumed or forked session never has it. The one removal that keeps it is
  `withdrawPromptJournal`, for an attempt that provably never reached Pi (a
  rollback before the hand-over, or a preflight refusal). The write is not
  fsync'd: the guarantee covers a bridge restart, not an OS crash.
- Only a person's action keeps a session attached (`liveness.ts`): a write
  route (prompt, the pre-dispatch `/attach`, config, cancel, compaction, an
  approval answer, …) or a resume refreshes `lastAccessed`; no `GET` ever
  does, nor the backend's title write or an approval hold. Releasing the
  owning prompt claim and ending compaction also refresh the clock, so a long
  operation gets a full idle interval after settlement. An open tab keeps
  reading (live updates, transcript pages, and every discovery section's
  30 s renewal, `/mcp` included), and while those reads counted an idle tab
  held its Pi session and MCP processes for as long as it was open (todo
  7540). The bridge cannot tell a read for a tab just opened from a
  background renewal, so none counts; the next prompt's `/attach`
  re-attaches. Every session request is counted by route label and whether
  it touched, on the runtime-health body (`liveness.routes`; labels only,
  ids as `:id`). A new route that a person's action calls with `GET`, or a
  background `POST`, needs an explicit case in `touchesLiveness`.
- Before a session attaches, `command-preview.ts` lists its templates and
  skills from a resource-only `DefaultResourceLoader`: never an extension
  (`noExtensions`, no inline factories, no `resolveProjectTrust` pass), never
  a package install (the loader's private `packageManager.resolve` gets a
  `skip` handler; `command-preview.test.ts` pins it against the real SDK),
  and never an attach or a `lastAccessed` touch. The list is `stale` +
  `attachPending` when the policy loads extensions, else `ready`, and it never
  replaces rows an attach read.
- A session whose policy denies `github.write` (every graph agent node) runs
  its shell commands and the MCP servers the bridge starts without the GitHub
  credential (`github-credential.ts`): `bash` and `powershell` are passed as
  SDK `customTools` with a `spawnHook`, keeping the settings Pi's built-in
  reads (command prefix, shell path) and `defaultActive: false` so the loadout
  is the built-ins'. Withholding is fixed when a session is built, so it is
  part of the MCP connection key and a policy that flips it rebuilds the
  session at the next turn boundary. Extensions run in this process and keep
  the credential; say so rather than claiming otherwise.
- Project-local `.pi/` resources load only when the session's execution
  policy turns `projectResources` on, on both host and container runs. Host
  project resources are off by default. Enabling them permits repository MCP processes to run on the host.
  Every policy excludes discovered extensions and configured packages (`src/project-extensions.ts`): they
  run inside the bridge process, where persistent hooks could answer another session’s approvals.
  Its skills and prompt templates still load, and the reported policy's
  note says why the extensions did not. With project resources off, the
  user's own skills and templates (`~/.pi/agent/skills`, `~/.agents/skills`,
  `~/.pi/agent/prompts`) still load and the project's stay out through
  project trust (`projectTrusted`); a read-only turn loads none. Agent
  Capabilities delivers into exactly those user directories, and
  `src/capability-delivery-conformance.test.ts` pins this against the SDK.
- Agent Capabilities session-private skills (`src/capability-skills.ts`)
  arrive on every prompt of such a session as `capabilityPlugins`: directories
  the backend staged under `ORKESTRATOR_CAPABILITY_SESSION_PLUGINS_DIR`.
  Accept them only as that root's own content-addressed children (no link,
  nothing outside it), and pass only their `skills/` to that session's
  resource loader as `additionalSkillPaths`; never copy them into
  `~/.pi/agent` or `~/.agents/skills`, which every session reads. A prompt
  that names none holds none, and the set moves only by rebuilding the session
  at a turn's start (`reconcileCapabilitySkills`), never mid-turn. A read-only
  turn and a coordinator load none. When a shared skill has the same name,
  the private skill takes precedence in that session's loader. Every attach
  and resource reload records the skills the loader resolved, with their
  `SKILL.md` paths, for the no-touch
  `GET /session/:id/capability-evidence` route, which answers an unknown
  session in band as `missing` and must never touch, hydrate or attach.
  Private prompt templates come from a verified snapshot of `commands/`. The
  first catalogue and attached loader use the same bytes, refresh keeps them,
  and proof includes the approved tree digest. A busy follow-up cannot change
  the private resource set or read-only boundary.
  `src/capability-session-skills-conformance.test.ts` proves loading and
  isolation against the SDK with pi-ai's faux model.
- Pi's SDK sessions load no MCP client (only its CLI loads the built-in `mcp`
  extension) and have no plan/build mode. The bridge owns an MCP client (`src/mcp.ts`) and registers tools through the inline
  `orkestrator-mcp` extension: Orkestrator from env / per-tab `agentMcp`,
  user servers from `~/.pi/agent/mcp.json`, and project `.pi/mcp.json` only
  when the execution policy opts into project resources. A session records
  a fingerprint of the MCP files it was built from and rebuilds at the next
  turn start when they change (never mid-turn), which is how saved edits from
  the MCP servers settings reach a live session. `mcp-config.ts` reads that
  file as Pi's own format (one leading UTF-8 BOM stripped, `enabled: false`,
  `$NAME`/`${NAME}` values, `~/`, `cwd`) and never runs a `!command` value — an entry needing one is skipped,
  and the bridge's own secret variables cannot be named by a `${…}` reference.
  It merges the files with Pi 1.x's rules (project overrides, `-`/`_` name
  clashes, `auth` refused in a project file); an entry Pi's validator rejects
  hides nothing. `src/mcp-config-upstream.test.ts` runs it against the pinned
  Pi's own loader, and the backend's MCP catalogue mirrors it under
  `pi-mcp-parity.test.ts`, both over `src/testing/mcp-config-fixtures.ts` (a `RawMcpConfigText` fixture
  is written verbatim, for bytes `JSON.stringify` cannot produce).
  Settings-pane
  discovery still reports an empty MCP list (pre-session fallback). The
  composer reports `mode: false` because plan/build is still something an
  extension adds. `agentMailCapabilities("agent-native", "pi")` is on;
  terminal `pi` stays off.
- The SDK and the pinned `pi` binary are the same program, so they are pinned to
  the same version and `tests/unit/version-drift.test.ts` enforces it — a bump
  that moves one and not the other gives a user two different agents behind one
  platform name.
