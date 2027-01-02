# Agent engine architecture

Status: Living — seven-engine architecture; keep aligned with the tree.

Orkestrator provisions seven coding-agent platforms. They are listed once, in
`packages/protocol/src/agent-platforms.ts`, and everything else keys off that
list:

| Platform | Label | Integration |
| --- | --- | --- |
| `claude` | Claude Code | Bridge process wrapping the Claude Agent SDK |
| `codex` | Codex | Bridge process speaking JSON-RPC to `codex app-server` |
| `opencode` | OpenCode | No bridge — the backend drives OpenCode 2's own server over HTTP |
| `cursor` | Cursor Agent | Bridge process wrapping `@cursor/sdk` |
| `grok` | Grok Build | Bridge process speaking ACP to the CLI over stdio |
| `pi` | Pi | Bridge process wrapping the Pi coding-agent SDK |
| `antigravity` | Antigravity | The same ACP bridge as Grok, as its own process, speaking ACP to `agy acp` over stdio |

They do **not** share one mechanism. Each vendor exposes a different surface —
a TypeScript SDK, a JSON-RPC app-server, an HTTP server, or a raw stdio
protocol — and Orkestrator adapts each one rather than pretending they are
interchangeable. What *is* shared is the shape around them.

## The shape every engine has in common

Read `AGENTS.md` first — the background-reliability and transport invariants it
lists are the reason these engines are built the way they are. In short:

1. **The backend owns the process, not the renderer.** `apps/backend/src/core/commands/`
   spawns every bridge and server, keyed by environment id, and keeps them alive
   across tab switches and component unmounts. A React tree unmounting means
   "not currently visible", never "cancel the work".
2. **One process set per environment.** Environments differ in filesystem,
   container, `PATH`, credentials, and installed toolchains, so they never share
   an agent process.
3. **Every child is authenticated.** The backend generates a 32-byte `okb_` token
   per environment and gives a bridge only its SHA-256, as `CLAUDE_BRIDGE_TOKEN_SHA256`,
   `CODEX_BRIDGE_TOKEN_SHA256`, `CURSOR_BRIDGE_TOKEN_SHA256`, `ACP_BRIDGE_TOKEN_SHA256`
   or `PI_BRIDGE_TOKEN_SHA256`. (OpenCode takes `OPENCODE_PASSWORD`, which it
   compares itself. A plugin running inside the server removes the variable (and in a
   container marks the server non-dumpable) before a tool can run, and the launch gives
   it to that one process: `buildOpenCode2CredentialPluginSource`.)
   The agent shares the bridge's uid, so the bridge holds no token for it to read,
   and marks itself non-dumpable so it cannot read one from a request in flight. On
   an image with `bridge-credential=1` the token is in root-only
   `/run/orkestrator-bridge`; an older image's bridge keeps its token in `/tmp` and in
   its environment until the container is rebuilt. `bridges/AGENTS.md` has the rules.
   Startup, including model discovery, selects credentials from the image capability.
   An unavailable capability read refuses startup so a transient failure cannot
   silently leave an agent-readable token. Retry once the image is readable.
   A missing or blank credential makes a bridge fall back to a random value nobody
   holds, so it fails closed rather than open.
4. **Live events are incremental updates over authoritative snapshots.** Each
   engine exposes both a stream and a way to re-read current state, because a
   tab that was inactive must be able to catch up from the snapshot instead of
   depending on an event it never received.
5. **Approvals fail closed.** Timeout, disconnect, a malformed answer, or the
   death of the process that asked all deny. None of them approve. No
   approval saves a durable rule in a provider: the Codex bridge never offers
   or sends the exec-policy and network-policy amendments app-server
   proposes, because Codex writes them into the user's Codex home and has no
   method to list or remove them. "Always allow" exists only as
   Orkestrator's own rules ([permission-rules.md](permission-rules.md)),
   which the backend answers with the provider's allow-once.
6. **Managed executables are pinned and hash-verified.** `packages/toolchain/src/manifest.ts`
   pins each managed binary; the backend passes the resolved path down
   (`CLAUDE_CLI_PATH`, `CODEX_PATH`, `ACP_AGENT_PATH`) so a packaged app never
   depends on a `PATH` lookup. See [`docs/development/upgrade-agents.md`](../development/upgrade-agents.md)
   for the bump procedure.

The renderer reaches a bridge over HTTP and SSE — directly on loopback when it
runs inside Electron, and through the gateway's authenticated loopback proxy
when it runs in a remote browser.

## Closing a tab retains the conversation

Closing a native agent tab releases what Orkestrator holds for it and keeps
the conversation resumable on every platform. Four operations stay distinct:

| Operation | Execution | Bridge mapping / resources | Vendor history |
| --- | --- | --- | --- |
| Unmount / switch away | Continues | Kept | Kept |
| Idle detach | Already idle | Expensive handle released, identity kept | Kept |
| Tab close | Owned work stopped, parked approvals denied | Mapping retired, resources released | **Kept** |
| Explicit delete | Provider-specific | Removed | Deleted where supported |

Tab close is `POST /session/:id/close` on every bridge. It answers 200
`{closed:true,retained:true}`, or 200 `{closed:true,missing:true}` for an id it
does not hold (never 404), or 503 `{closed:false,pending:true,error}` when it
cannot prove the work stopped — in which case the session stays registered.
The backend (`commands/registry-teardown.ts`, `bridge-session-close.ts`) keeps
its durable teardown intent until a 2xx arrives. A 404/405 from the route is
an unconfirmed close like any other failure: the close stays pending on every
platform and never falls back to `DELETE /session/:id`, which no current bridge
serves and which an older Claude bridge answered by calling the SDK's
`deleteSession`.

Only a 2xx whose body affirms `closed: true` confirms a close; an empty or
malformed 2xx leaves the intent pending. Pending intents are retried at
startup and by the backend's coalesced 60-second sweep, with a per-intent
backoff (30 s, doubling, capped at 15 minutes) so a bridge that keeps refusing
is not polled every minute. The renderer only logs a rejected teardown; the
conversation is not deleted and the close is retried.

Per bridge, "stop proven" means:

- **Claude** — every owned `Query.close()` returned within a 10-second budget
  and any racing prompt-dispatch claim settled. Otherwise 503, and the session
  stays registered with its `deleting` claim so prompts and DELETE are refused
  until a retry completes the close.
- **Codex** — the last-reference turn is interrupted and terminal (an
  in-flight `turn/start` is waited for and then interrupted), approvals are
  denied, and the removal tombstone is written before the thread is
  unsubscribed. A failed tombstone write answers 503 with the session, its
  record and its subscription intact. From the start of close until it is
  confirmed, prompt, steer, compact and review answer 409 `Session is closing`.
- **Pi, Cursor** — see their bridge sections; both answer 503 until owned work
  has stopped and the removal is published.
- **Grok (ACP)** — see [Grok Build](#grok-build).
- **Antigravity (ACP)** — the same close as Grok; see [Antigravity](#antigravity).

OpenCode has no bridge. Tab close goes through the native agent service to the
cached (or freshly peeked, never started) provider's `closeSession`
(`OpenCode2Provider.closeSession`): it interrupts the owned turn through the
same path as a user stop, settles workflow-turn grants, rejects every
permission and form still pending for that session (close fails closed),
treats a 404 on interrupt as a session already gone, and forgets the
provider's registration. OpenCode's session delete removes the conversation
and all its data and is not used, so the conversation stays listed for resume.

When two tabs map the same provider session, closing one retires only its
mapping; the last one performs the close. Teardowns are serialized per
(environment, agent, provider session), so two such tabs closed together (or a
close racing the reconcile sweep) cannot both skip the provider close.
A tab that Multi Review's "Open session" opened on one of its workflow's
current sessions (a step's or a reviewer's, `multiReviewOwnsProviderSession`)
is closed the same way: only the tab's mapping goes, and the session keeps
running in the background for the supervisor. Closing the Multi Review itself
closes those sessions and removes their `multi-review-review:<workflow>:` tabs;
a session a restart superseded is no longer the workflow's and closes with its
tab. `NativeAgentRuntimeProvider.closeSession` has the same non-destructive meaning
for every caller (Multi Review included).
New teardown intents carry a `retain-history-close:` session-id fence
(`fenceRetainingCloseSessionId`, `packages/protocol/src/tab-teardown.ts`). A
backend refuses an intent whose session id differs from the tab's mapping, and
clears one with no mapping without a provider call, so an older backend reading
a new intent after a downgrade never replays it as a DELETE. Intents written
before the close route existed (a bare id) are replayed with the close route,
never with the DELETE their writer would have sent. A downgrade does restore
the old per-provider semantics for *new* closes (an old Claude bridge's DELETE
deletes history), and history that pre-retention builds already deleted cannot
be recovered.

A tab opened from **Resume session** (an unassigned tab, then a platform)
creates no provider session while its picker is open: the backend resumes into
a tab with no mapping, and the tab starts its own session only if the picker is
dismissed or the resume fails. The resume then sends no composer controls, so
the conversation keeps its own settings. Before, every such resume created an
empty conversation (one more row in OpenCode's and Grok's stores, and briefly a
Grok agent process) and closed it again.

Claude's bridge re-adopts a closed rollout as an idle session when
`/session/list` reconciles the SDK listing. That is history discovery, not a
resurrected tab: the backend mapping is gone, so nothing polls or reopens it
until the user resumes it.

### Who calls close

| Caller | Intent | Behaviour |
| --- | --- | --- |
| `teardown_tab` for a `*-native` tab | Close one tab | Bridges: `POST /session/:id/close`. OpenCode: `closeProviderSessionIfRunning` on the native agent service (never starts a server). Mapping retired on confirmation |
| `reconcile_tab_teardowns` (startup and the 60-second sweep) | Finish an earlier tab close | Same close |
| `reconcile_orphaned_tab_resources` (tabs no pane layout references, after a one-hour grace) | Release ownership nobody holds | Native tabs (including a startup agent session) go through `teardown_tab` |
| `teardown_tab` for `terminal` / `claude-tmux` | Stop a terminal process | Kills the process; the tmux Claude CLI keeps its own JSONL |
| `resume_native_agent_session` replacing a tab's session | Release the session the tab no longer shows | `provider.closeSession` after the resume is adopted, under tab teardown's lock and last-owner rules; skipped while another tab maps it or a Multi Review owns it. Journaled first as a teardown intent keyed `resume-replaced:<agent>:<digest>` (`replacedSessionCloseIntent`, `provider-session-ownership.ts`) and cleared on a confirmed close, so a pending or failed close is replayed by `reconcile_tab_teardowns` under the same rules. A tab opened only to resume creates no session of its own, so this replaces a session only when the tab had started one |
| `reconcile_tab_teardowns` on a `resume-replaced:` intent | Finish a replaced session's close | Same close, without the tab-mapping checks (the backend wrote the id) and without revoking a tab credential. `teardown_tab` refuses that key prefix |
| `MultiReviewService` cleanup | Remove a finished workflow and its tabs | `provider.closeSession`, so reviewer and fix conversations are kept |
| `close_coordinator_conversation` | Close a coordinator conversation | Stops the projection and that conversation's bridge, revokes its credentials, invalidates the mapping. No DELETE |
| `delete_environment` | Remove an environment | Stops processes, removes mappings, worktree or container. No provider DELETE; history inside a removed container goes with it |
| Native agent reconcile on an authoritative `missing` | Drop a mapping whose provider session is gone | Mapping only |

No bridge serves `DELETE /session/:id` any more (removed 2026-11-10). Claude's
deleted the rollout through the SDK's `deleteSession`; nothing in the backend
or renderer had called it since the close route.

### Removing a conversation from the resume list

Codex and Cursor offer it (`actions.archive`). The resume dialog shows a
**Remove from list** button on each row, with an **Undo** toast; the backend
command `set_native_agent_resumable_session_archived` goes to the bridge's
`POST /session/list/:id/archive` or `/unarchive`, which call `thread/archive` /
`thread/unarchive` on Codex and `Agent.archive` / `Agent.unarchive` on Cursor.
The conversation is kept: archive is the explicit "remove from list", never a
delete, and nothing calls `thread/delete` or `Agent.delete`. A conversation a
tab in the same environment still holds is refused (409). Cursor also refuses a
`bc-` cloud id, since its bridge lists only local agents.

The live list leaves archived conversations out. On Codex, `thread/list` omits
them, and the rollout fallback skips both what app-server lists as archived
(following every archived-only `thread/list` page) and rollouts under
`archived_sessions`. `GET /session/list?includeArchived=1` adds them after the
live rows, flagged `archived`, so they cannot crowd a live row past the
backend's cap. The dialog shows them behind **Show archived**, including agents
archived in Cursor's own UI. Both vendors refuse to continue an archived
conversation, so choosing one restores it first; a refused restore does not
resume.

OpenCode offers it too. Its platform table reports `actions.archive`, and the
OpenCode provider sends an `opencode2:` id to the environment's server, which
sets `archived` with `PATCH /api/session/:id` and lists archived rows on
request (`opencode2/sessions.ts`). As on Codex and Cursor,
a 2.x conversation the server still holds for a tab or a run is refused
("This conversation is open in a tab"); restoring is always allowed.

### Rewinding a conversation and Pi branches

Codex, Pi and Cursor report `actions.rewindMessages`. The native tab offers
**Rewind to before this prompt** on each persisted prompt, beside fork
(`components/native-agent/MessageRewindAction.tsx`, plan in
`native-agent-rewind.ts`). It sits on prompts only because every bridge
resolves a prompt id to "cut before this prompt": Codex reverts the turn that
holds it and every later turn (`thread/revert`; a row with no `turnId` is not
offered, the bridge would refuse it), Pi moves its leaf to the prompt's parent
(`navigateTree`), and Cursor reverts to the run's `startCheckpointRef`. A
response action would mean something different on each. A dialog names how many
turns go and whether they can come back, then the tab sends the
`rewind-messages` session action. The prompt's text returns to the composer
unless the composer already holds a draft, which is never overwritten. Files
are not reverted on any platform. The action is disabled while a turn runs, and
every bridge refuses a rewind mid-turn as well.

Pi keeps the removed turns as another branch of the same session file
(`actions.branches`). The rendered rows show only the active branch, so no row
holds an entry id of the branch left behind. `GET /session/:id/branches` on the
Pi bridge (`session-branches.ts`) lists the tree's leaves that are not on the
active branch and hold conversation it does not share: the leaf's entry id,
the first prompt it does not share (or its newest prompt when it diverges after
a response), its entry count and time, newest first, at most 50
(`NATIVE_AGENT_BRANCH_LIST_LIMITS`). Leaves that differ only by bookkeeping
entries are left out. The backend command `list_native_agent_branches` reads
it, and the session panel's **Branches** picker (`SessionBranchPicker.tsx`)
reads it when opened, never on a poll, and sends `switch-branch` with the
entry id. The branch being left is listed in its turn, so a switch is always
reversible. Live rows keep their bridge ids; giving them Pi entry ids would
change a row's id mid-turn (`bridges/AGENTS.md`, "Transcript rows").

A switch can keep a summary of the branch it leaves. The picker's **Keep a
summary of the branch I leave** box (off by default) adds `summarize: true`
to `switch-branch`; the bridge then calls Pi's `navigateTree` with
`summarize: true`, and Pi asks the session's model to summarize the entries
being left and appends a `branch_summary` entry, as the new leaf, under the
selected entry. It is in the session file at once, so it survives a reload
and a restart, it is rendered as a "Branch summary" row, and the next turn's
context carries it. An ordinary switch passes `summarize: false` and makes
no model call. While Pi writes the summary the session reports itself
running. The tab's Stop requests cancellation through `abortBranchSummary`,
as does the four-minute deadline. The SDK checks cancellation before changing
the leaf, even when a slow extension delays settlement. A stopped switch, one
an extension cancels and a failed summary are each answered as "the conversation stayed
on its branch" (`bridges/pi-bridge/src/branch-switch.ts`). A branch that ends
on a prompt with no reply is refused a summary before any model call: Pi
would put the summary before that prompt and leave the prompt off the
branch.

The public CLI reaches both: `session rewind SESSION --message ID`,
`session branches SESSION` and `session branch SESSION ENTRY_ID
[--summarize]` ([public-cli.md](public-cli.md)). A Coordinator conversation refuses rewind and
a branch switch, as it refuses fork and resume.

**Claude offers fork at a message, not message rewind** (decided by the user
on 2026-11-14; to-do 0006, retired, task 5). Claude reports only
`rewindFiles`; to go back, fork at the message (`forkSession(upToMessageId)`),
which leaves the original conversation unchanged. A truncating resume with a
staged marker was probed and not built: it would retire the warm CLI on
rewind and every reader would have to honour the marker across restarts
(`bridges/claude-bridge/AGENTS.md`, "One CLI per session"). A resumed Claude
session rehydrates its subagents' steps eagerly, bounded, once per session per
bridge process (`session-manager-subagent-rehydration.ts`). A fork started from
inside a subagent is read from its own prompt onwards: Claude Code (verified on
2.1.319) writes the parent subagent's whole conversation into such a fork's
transcript ahead of its prompt (from the root it writes only a reference), and
the copy carries the parent's launch calls for the fork's siblings without
their results. Read as the fork's output, each became a second launch card that
read Active forever (to-do 8303, retired). Rehydration therefore drops every
record up to the fork prompt (`<fork-boilerplate>`) and never re-adds a call
the transcript already holds.

### Qualification of fork, rewind and titles

Fork and rewind were qualified end to end for Codex and Pi on loopback models
on 2026-11-06 (Codex 0.166.0, Pi SDK 1.4.0), and titles offline on every
platform; the full records (2026-10-27, 2026-10-31 and 2026-11-06) are in the
retired to-do 0006
(`git show 066992035:docs/todo/agent-engines/0006-session-titles-and-history.md`,
the "Qualification" sections). The signed-in halves, Cursor fork and rewind on
a real login and the title run with real cost, are on the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)
(0006 (retired) tasks 6 and 7); record their results here.

## Session titles

The backend owns every native session's title (`native-agent/session-titles.ts`).
On each projection read it shows, in order: a backend title the provider has
not accepted yet, the provider's own title unless it is a placeholder ("Agent
Session", Claude's "Session 1a2b3c"), a backend title the provider already
holds, the first user message cut to 80 characters, and finally the
placeholder.

The backend chooses a title once per provider session, when the provider has
none of its own and the read reaches the start of the conversation:

- Interactive and coordinator sessions get a model-written title from
  `session-title-service.ts`, keyed by the logins this machine has: the
  session's own platform first when it is Codex or Claude, then the other.
  Codex runs `codex exec --ephemeral --ignore-user-config --ignore-rules` with
  a one-model catalog whose shell is disabled, a read-only sandbox in an empty
  temporary directory and every tool-bearing feature off; Claude runs
  `claude --print --safe-mode` with no tools, no MCP, no slash commands, no
  setting sources and no session persistence (`--bare` would also disable
  OAuth/Keychain sign-in). Both read the prompt on stdin, framed as untrusted
  JSON data, without the coordinator preamble, framed guidance or the
  annotation envelope. A failed strategy rests for ten minutes (a non-zero exit
  rejects, and `claude -p` exits 1 on every failure tried, so its error text
  does not become a title); at most two run at once. `ORKESTRATOR_SESSION_TITLE_GENERATION=0`
  turns generation off, and it never runs under `bun test`.
- The **Session titles** setting (`sessionTitleGeneration`) says which logins
  may be used, read per generation: any signed-in one (the default, so a Cursor,
  Grok, Pi or OpenCode session's first message goes to OpenAI or Anthropic), the
  session's own, or none. A policy that cannot be read counts as none.
- `--ignore-user-config` does not make the Codex run hermetic alone: it also
  turns off `view_image`, `request_user_input`, the skill list and the
  permissions, apps and environment text, and the prompt escapes `$` so a
  `$skill` in the first message is not loaded. Codex has no switch for its
  global `AGENTS.md`, which still reaches the title model; the home also holds
  the login, so it cannot be replaced with an empty one.
- Pipeline and review sessions, and any session no generator could title,
  keep the first-message fallback.
- Naming a new environment from its prompt
  (`generateEnvironmentNameWithCodexExec` in `commands/agent-support.ts`) runs
  the same one-shot Codex command (`buildCodexOneShotCommandArgs`), with its
  own tool-free catalog entry and a `{ slug }` output schema, so it sends a
  title-sized request rather than a full agent run's (network-bytes 1008). A
  failed naming run leaves the placeholder name; it never blocks creation.

The chosen title is stored on the session record (`backendTitle`, scoped to the
provider session) and pushed through `setSessionTitle`: Codex
`thread/name/set` (and the bridge's own title index), OpenCode
`session.update`, Pi `setSessionName`, Claude's `/session/:id/rename`. A
successful push marks it accepted; until then it outranks the provider's own
title, so a failed push never loses it, and the push is retried at most every
five minutes. Cursor and Grok have no setter, so their backend title is always
authoritative. No bridge generates a title, and the Codex bridge no longer
reports a title it read back from the first prompt.

The first-message fallback (`firstMessageSessionTitle`,
`session-title-text.ts`) uses only the user's own words: it strips the
coordinator preamble, provider system instructions and every
transcript-annotation envelope (`stripTranscriptAnnotations` from
`@orkestrator/protocol/transcript-annotations`, the parser's strict
`cleanPrompt`, so a malformed or hand-typed tag never hides the user's text)
before cutting to 80 characters. A first message that is only annotations
titles nothing, and the next user message is used. A live-window row whose
head a bridge's transcript bound cut off (the snapshot reports
`omittedParts`) is not a title source until hydration reads it whole
(`firstUserMessageOf`), because the bound keeps the envelope's tail and drops
the request. The Codex bridge's resume-list label (`session-title-index.ts`)
and the Claude tmux resume list (`titleFromTranscriptHead`, `tmux/hooks.ts`)
strip the envelope the same way.

## Sub-agent models

Orkestrator does not choose a sub-agent's model. A parent can name one when it
spawns a sub-agent where the provider's tool offers that (Claude's `Agent`,
Codex's `spawn_agent`, Cursor's task call and Grok's `spawn_subagent`), and
otherwise the provider's own rules decide. OpenCode models are set per agent.

A sub-agent card names the model through `subagentModelId` where something
reports it. Claude reads the sub-agent's own responses, on the live stream and in
rehydration, because the launch call only says what was asked for and usually
asks for nothing. Codex reports the resolved model, and OpenCode reports it on
its `subtask` record or the `task` tool's metadata. Cursor and Grok report nothing
for a child, so their cards show only a model the launch call named. A card with
no reported model shows no row rather than a guess.

## Sub-agent card states

A sub-agent card is **Active**, **Finished**, **Failed** or **Ended**
(`NativeAgentState`). A Claude launch takes its state from the bridge's
background-task record when one matches its call (and then reads Starting,
Running, Paused, Completed, Failed or Stopped), and otherwise from the launch
call's own result. A launch with no result yet is Active only while its own
turn is in progress (after the latest user row and no earlier than the snapshot's
turn start), or while its linked parent agent task is live. Foreground parent
launches are followed to their owning turn or task. An unrelated later turn or
background task, including a shell task, cannot revive an older launch. Once
nothing backs that launch, it reads **Ended**: neutral, not spinning, not pinned
to the Agents panel, and not claimed or announced as finished, because its outcome is unknown
(`applyClaudeBackgroundTaskStates`, to-do 8303, retired). This is a floor for
a stale copy of a row, not the fix for one; the bridge settles the cause.

## Provider-neutral turn shapes

Several things a provider says about a turn arrive in each vendor's own
words. These shapes carry them in one form, so the renderer reads the same
row whichever provider raised it. Every field is optional and off by default:
an older backend or bridge that never sets one leaves the renderer on its
previous behaviour, and an older renderer ignores the field (bridges also
write the shared wording into `content`). The words live in
`packages/protocol/src/native-agent-notices.ts`, re-exported from
`@orkestrator/protocol/native-agent`. The backend projection
(`native-agent/projection-neutral-shapes.ts`, called from `projectionPart`)
re-validates them for every provider on the live, progressive and
history-page paths. The providers column is what feeds each shape since the
2026-12-03 SDK upgrade; a provider not listed never sets the field.

| Shape | Where it rides | Shared wording | Providers that feed it |
| --- | --- | --- | --- |
| `NativeAgentInterruption { source: user \| session \| system \| provider, reason?, via? }` | `interruption` on the interruption `status` part | `interruptionNoticeText`: "Interrupted by user", "Stopped by the session", "Stopped by the system", "Stopped by the provider", plus "(permission denied)" or "(rewind)" | Claude, full detail from its `Interrupt` hook (`stop`, `permission_denied`, `rewind`, via `terminal`/`client`; live only, a reload shows `user`); Codex (`user`, `session`, `system`, `provider`, and on reload the bridge's own record of who stopped the turn, else the rollout's `turn_aborted` reason; a turn lost with its process has no row); Cursor, Pi and the ACP bridge (source; Grok's refused-permission cancel adds `permission_denied`); OpenCode (`user`). OpenCode's server-restart cut has no row of its own |
| `NativeAgentModeration { mode: hide \| block, reason?, replacement? }` | `moderation` on a `text` part | `moderationNoticeText`; a `wellbeingPromptHelpline` replacement adds Orkestrator's own helpline text | Codex `AgentMessageDisplay` hide/block (not `show`), live, on rollout reload and in sub-agent cards. Grok 1.0.100 names `x.ai/withheld` only as a bare identifier (1.0.106 has the same single occurrence), so it is not mapped |
| `NativeAgentNoticeCode` (`reconnecting`, `config-not-applied`, `mcp-starting`, `extension-diagnostic`) | `code` on `NativeAgentRuntimeNotice` and the `advisory` `NativeAgentNotice` | `noticeCodeTitle`, shown above the provider's message | Cursor (`reconnecting`; `config-not-applied` for blocked inline MCP servers); Claude (`config-not-applied` for `settings_not_in_effect`, `managed_hooks_not_loaded` and an Ultracode setting not applied); Pi (`extension-diagnostic`, and `config-not-applied` for `models.json`). The ACP bridge reports no configuration or MCP-startup notice, and no provider raises `mcp-starting` yet |
| `ProviderFailureDescriptor.retryAfterMs` | `failure` on the session error's row (`failedTurn.retryAfterMs` from the bridge) | "<Agent> asked to wait 45 s before retrying." | Cursor (`retryAfterMs` on any SDK error) and Pi (`retry-after-ms`/`retry-after` on a 4xx/5xx). Codex exposes none; Claude applies the header inside its own retries and reports a usage limit's reset as `resetsAt` instead |
| `NativeAgentRateLimitWindow.limit`, `remaining`, `retryAfterMs` | `rateLimits` in usage | Usage panel rows: Quota, Remaining, Retry after; counts without a percentage fill the bar | Cursor (`RateLimitError.rateLimit`), Pi (`x-ratelimit-*` and `anthropic-ratelimit-*` response headers), Codex (its spend control, as a "Spend limit" window) |
| `NativeAgentTurnUsage.subagentCostUsd`, `subagentTokens` | `turns[]` in usage | Usage panel "Sub-agents" metric for the newest turn that reports it | Pi (`appendUsage` usage entries recorded during the turn) |
| `NativeAgentBackgroundTaskSummary.kind: "media"`, `durationMs`, `cancellable` | background task snapshot | Card kind label "Media"; settled duration from `durationMs` | Claude (the CLI's `duration_ms`, else end minus start; cancellable while running); OpenCode (every 2.4 job: shell, sub-agent, image and video as `media`, Code Mode; cancellable while running); ACP sub-agents (cancellable while running when the agent granted cancel); Cursor sub-agents (settled when the parent run ends; never cancellable) |
| `TodoListSnapshot { items, planId?, cleared?, truncated? }` | `todoSnapshot` on a tool part | One todo card | Claude `TodoWrite`, OpenCode `todowrite`/`todoread`, Cursor `updateTodos`, Codex plan items and `update_plan`, ACP/Grok plan entries (with `planId`, and `cleared` for `plan_removed`). Pi ships no todo tool; its example `todo` extension keeps the list in `details`, which the parser does not read |

Rules the renderer and backend keep:

- **Moderated text never reaches a reader.** A bridge puts
  `moderationNoticeText` in `content`, and the projection replaces `content`
  with it again whenever `moderation` is set, so a bridge that left the text
  in still shows only the notice.
- **Unknown notice codes are dropped** at the backend hop
  (`normalizeProviderRuntimeNotices`); the notice reads as its message alone.
- **The stop control.** It appears on a live task only where the platform has
  `backgroundTasks` and the session state is authoritative, as before. A task
  with `cancellable: false` hides it; `true` or absent keeps it, so a Claude
  task (which predates the field) still shows Stop. The control calls the
  existing `stop_native_agent_background_task`; no new command was added.
- **Retry-after bounds.** `boundedRetryAfterMs` accepts 0 to 24 hours. The
  to-do 1010 capacity backoff (`capacityRetryWaitMs` in
  `packages/protocol/src/capacity-retry.ts`) waits the larger of its jittered
  delay and the retry-after; the retry-after is not capped by the policy's
  `maxDelayMs`.
- **Todos are normalised once.** `todoListSnapshotFromToolCall` in
  `packages/protocol/src/task-list.ts` holds the parsing rules for every
  provider. The projection stamps the result from the call's whole input and
  output, before either moves behind a detail reference, and re-bounds a
  snapshot a bridge stamped itself (200 items, 1,000 characters each, ids of
  at most 128). `TodoToolPart` reads `taskSnapshot` (Claude's `Task*` tools),
  then `todoSnapshot`, then falls back to parsing the call
  (`apps/web/src/lib/todo-tool.ts`, which delegates to protocol). A tool row
  with a `todoSnapshot` is shown as the todo card whatever its name.

## What survives a restart

**Restart backend…** in an environment's menu applies the bridge restart
column below to that environment. Orkestrator stays up. The owning backend
stops managed terminals, commands and agent processes, restarts the local
environment or its container, and starts fresh providers for the agents it
had connected. Workflow clients reconnect on demand. The restart keeps
session mappings and does not resubmit interrupted prompts or terminal input.
For a [coordinator conversation](coordinator.md#restarting-one-conversation),
the command targets just its own runtime. **Restart selected** in the sidebar
confirms the captured targets, by machine, before it sends anything.

The restart is one generation boundary for the runtime
(`EnvironmentMutationFence.withBackendRestart`):

- It waits (bounded) for file writes and command-worker starts already
  admitted, then refuses new ones until it ends, so no late spawn escapes the
  drain. A local command worker whose stop cannot be confirmed fails the
  restart after the replacement is still attempted.
- A prompt admitted before the restart is refused unsent if it reaches its
  send after the restart began. A send already on the wire that is
  acknowledged afterwards stays recorded as dispatched but is never shown as
  working.
- Workflow and native provider caches, and the shared workflow transport, are
  retired before teardown and again once the old runtime is down. A lookup the
  restart supersedes fails with a retryable `BackendRestartingError`, so a
  reviewer observing a turn reconnects rather than failing.
- A container restart brings back every bridge kind a start brought up in that
  container, not only those checked in the last two seconds.
- A restart may interrupt a launch whose setup or opening agent stalled; that
  receipt is settled as stopped.

"Bridge restart" means the bridge process dies and a successor starts on the
same state directory; "backend restart" means the backend restarts while
bridges keep running. Backend stores are rows in `orkestrator.sqlite`
([storage.md](storage.md)).

| Record | Owner | Bridge restart | Backend restart |
| --- | --- | --- | --- |
| Logical tab → provider session mapping | Backend `native-agent-sessions` store | Kept | Kept |
| Tab teardown intent | Backend `environments` store, `tabTeardownIntents` | Kept | Kept; replayed by `reconcile_tab_teardowns` |
| Parked prompt or steer with an unknown outcome | `pendingDispatch` on the native session record (`storage/native-deliveries.ts`), with retry and discard controls | Kept; a prompt the restarted bridge reports `lost` is retired without a click | Kept |
| Steer Claude has accepted but not read | `waitingSteers` on the native session record (`storage/native-waiting-steers.ts`); the bridge's steer journal holds its reading | Kept; read if the rollout shows it, otherwise parked for Retry or Discard | Kept; the reads resume |
| Steer a pipeline or review worker has accepted but not read | A user's in the pipeline snapshot's `pendingUserSteers`; agent mail in the mail store, as `verifying` | Kept; read if the rollout shows it, otherwise kept to check (mail fails as ambiguous) | Kept; the reads resume |
| Last retired dispatch (content-free `requestId`, `retiredAt`) | `retiredDispatch` on the native session record, projected as `retiredDispatch` plus a warning notice | Kept | Kept; replaced by the next one, cleared by the next accepted dispatch, hidden after 24 hours |
| Compose draft (text, attachments, metadata) | Backend `compose-drafts` store; the renderer copy is a cache | Kept | Kept |
| Cursor session identity, prompt and steer journals, steer fence, rendered transcript | `CURSOR_BRIDGE_STATE_DIR/state.json` | Kept; unfinished prompts reload as `ambiguous`, transcripts may be shed with an explicit truncation base | Unaffected |
| Cursor closing state | `closing` tombstones in `state.json` until the removal is published | Tombstone kept; close finished on start | Unaffected |
| Cursor attach promise, dispatch claim, cancel handle, parked cancel | Bridge memory | Lost | Unaffected |
| Pi session pointer, journals, rendered transcript | `PI_BRIDGE_STATE_DIR/state.json`; the conversation is Pi's own JSONL file | Kept | Unaffected |
| Pi prompt claim and parked cancel | Bridge memory (`promptClaim`, `cancelRequestedClaim`) | Lost; an unfinished prompt reconciles through its ambiguous journal entry | Unaffected |
| Codex thread registry and dispatch journal | `sessions/persistence.ts`, `sessions/dispatch-journal.ts`; the rollout belongs to `codex app-server` | Kept; `prepared` reads as unknown | Unaffected |
| Claude session identity and dispatch journal | Bridge preferences file (`session-manager-persistence.ts`); the conversation is the SDK's `{sessionId}.jsonl` | Kept | Unaffected |
| Grok session state and journal | `ACP_STATE_DIR`; unfinished entries reload as `ambiguous` | Kept | Unaffected |
| OpenCode session and history | The OpenCode server; the backend holds registration and subscriptions in memory | No bridge | Registration lost; the session persists on the server |
| Transcript cursor | Request state; bridges answer from `droppedMessages` plus the retained window | A restart changes the window; an invalid cursor falls back to the retained window | Unaffected |

## Orkestrator's agent instructions

Every provider receives the same system-level instructions about Orkestrator
itself: how to choose a visual, how images render in the transcript, where
requested documents go, and how to use a Docker daemon shared with other
sessions (no `prune`; label what the session starts and remove it before
finishing, see
[environment-isolation.md](environment-isolation.md#docker-is-shared-by-every-session)).
They live in one place, `GENERAL_AGENT_INSTRUCTIONS`
(`packages/protocol/src/agent-system-instructions.ts`), and each provider gets
them through the most native channel it has. A rule that only one provider
needs (Claude's read-before-edit rule, its background-command limit, its
claude.ai connector note) is passed to `agentSystemInstructions` by that
provider alone, after the general block. Add a new rule to the general block
unless it truly concerns one provider. A read-only coordinator gets none of
it on any provider: its rules ask the agent to write a file or start
containers, which a coordinator delegates. Cursor and Grok run every
read-only session under the coordinator policy, so a read-only review there
gets none either.
A Claude coordinator's system prompt carries the coordinator rules instead,
which the backend sends beside each prompt; the other platforms keep them in
the turn's message ([The context block](coordinator.md#the-context-block)).
Those rules include one line on visuals, which a coordinator makes itself
([Visuals](coordinator.md#visuals)). Claude also gets a line telling it to load
its bundled `dataviz` skill before drawing a chart, on every session including a
coordinator's, because only Claude Code ships it.

One line after the general block names the project's GitHub repository
(`gitHubRepositoryInstruction`), so an agent that knows a pull request only by
number does not guess the owner in its link. The bridges read it from the
workspace's `origin` on each session start, resume or prompt
(`readWorkspaceGitHubRepository`: owner and name only, never the URL). The
backend writes OpenCode's instructions and cannot read a container's checkout,
so it uses the project's saved Git URL, as does the line in a coordinator's
context block. A checkout with no github.com remote gets no line.

| Provider | Channel | Where |
| --- | --- | --- |
| Claude | Appended to the `claude_code` system prompt preset, with Claude's own lines | `bridges/claude-bridge/src/services/system-prompt-append.ts` |
| Codex | `developerInstructions` on every `thread/start`, `thread/resume` and `thread/fork`. That parameter replaces the configured `developer_instructions`, so the engine reads them back (`config/read`, with the project layer only when the thread loads project resources) and keeps them after Orkestrator's | `AppServerEngine.developerInstructions` |
| OpenCode | A durable instruction entry on the session (`PUT /api/experimental/session/:id/instructions/entries/orkestrator`), written at create and resume; OpenCode 2's prompt has no `system` field | `opencode2/instructions.ts` |
| Pi | `appendSystemPromptOverride`, after any `APPEND_SYSTEM.md`, followed by the connected MCP servers' own instructions (Pi's SDK has no MCP client, so the bridge's client collects them) | `piAppendedInstructions` |
| Grok | `_meta.rules` on `session/new`, appended to Grok's system prompt and kept with the session, so a `session/load` in a new process retains the original rules (both verified live on 1.0.70). Start a fresh Grok session after upgrading to pick up changed rules, including the shared Docker policy. The `--rules` flag is ignored under `agent stdio` (also verified live). Another ACP agent gets them as standard `systemPrompt` (`append`) on `session/new` and `session/load` when its `initialize` advertises `sessionCapabilities.systemPrompt` (ACP SDK 2.5.0+); Grok 1.0.88 does not | `sessionInstructions`, `sessionInstructionsCarrier` |
| Cursor | A system-instructions frame after the user's text, once per SDK agent: the SDK's `systemPrompt` replaces Cursor's whole prompt and is enabled per account. The settled session persists which agent holds them and a digest of the text (`instructions-delivery.ts`). Prompt and compact preflight omit the marker from disk so a restart during the run resends the frame; a new agent (a resume that fell back to creating one), changed text, the bridge's own compaction or a top-level `summary` update from Cursor's automatic one sends them again. History reload strips the frame | `cursorPromptText`, `generalInstructionsFor` |

### The repository's AGENTS.md

Writable sessions read the repository's AGENTS.md. Claude, Codex, Pi, Grok
and Cursor exclude it from read-only coordinators and reviews so a branch
cannot supply instructions to its reviewer. Loading it never trusts the checkout's
executable configuration (hooks, MCP servers, settings, extensions), which
stays behind the session's project-resources setting (see
[Execution policy](#execution-policy)). Where a provider loads AGENTS.md only
together with that configuration, the bridge reads `<cwd>/AGENTS.md` itself
(`readRepositoryInstructions`: at most 256 KiB, then a note naming the file;
a link that leaves the working directory is not followed) and sends it as a
`repositoryInstructionsBlock` through the channel above:

| Provider | Loads it natively when | Otherwise |
| --- | --- | --- |
| Claude | The `project` setting source is on (CLAUDE.md, or AGENTS.md where there is none) | Appended to the system prompt; an idle CLI is relaunched when the text changes |
| Codex | The thread loads project resources (an untrusted pin drops AGENTS.md) | Added to the developer instructions on every start, resume and fork |
| OpenCode | Always | — |
| Pi | Writable sessions (`noContextFiles: false`); disabled for read-only sessions | — |
| Grok | The session trusts the checkout (`GROK_FOLDER_TRUST=0`) | Added to `_meta.rules` on `session/new`. A checkout the user trusted in Grok itself may load it twice |
| Cursor | The `project` setting source is on | Added to the prompt frame once per Cursor agent (`repositoryInstructionsFor`), and again after a replacement agent or a compaction. It is too large to repeat on every prompt |

## Host model catalogues

Each machine keeps its own saved model list per platform (the
`agent-model-catalog` store; OpenCode's is per project in
`opencode-model-catalog`). Launch dialogs and the native composer read the
list of the machine that will run the agent, so a list refreshed on one machine
says nothing about another's.

A list is kept current in three ways:

- **Running bridges.** `get_native_agent_model_catalog` re-reads
  `/global/models` from every agent bridge already running in the environment
  and publishes the results to the environment picker. Cursor, Grok, Pi and
  Antigravity also save their lists (`fetchAcpNormalizedModelsResult`). Codex accepts live
  app-server rows (`fetchCodexBridgeModels`) and tries the running bridge before
  a cold first-use host probe. A regular local Codex bridge can update the
  saved host list when its account and login generation match the active login.
  Container rows serve the environment picker only. Host Codex probes use the
  active login, and the saved list is visible only to the login that produced it.
  Claude's per-environment discovery also saves the host list. A container's
  list only fills an empty host list, because its image may carry an older
  agent. A local environment's own Claude list gives way to a host list
  confirmed later.
- **The refresh policy** (`host-model-catalog/policy.ts`), below.
- **Settings Refresh**, for the machine chosen in Settings' machine strip.

The refresh policy downloads an enabled platform's saved list again, through the
host probe Settings uses, when:

| Trigger | Which lists |
| --- | --- |
| The agent's version changed since this host confirmed the list, or was never recorded | That platform's, whatever its age |
| The application starts (`seed: true`), or a backend's first check after its start | Those over 1 hour old (`AGENT_MODEL_CATALOG_RESTART_MAX_AGE_MS`) |
| A picker opens (any other catalogue read) | Those over 6 hours old (`AGENT_MODEL_CATALOG_MAX_AGE_MS`) |
| A sign-in, a saved key or an account switch in Orkestrator | That platform's |

No timer runs: a check is started by a read or a sign-in. The read answers from
the saved lists at once. Checks and startup's first-use seeding run one after
another (`HostCatalogSeeds.exclusive`), and reads that arrive meanwhile share
one further check. A failed download keeps the saved list, which stays due, and
is not retried for 15 minutes. A platform with no saved list is left to first use. The probe only
lists models; it runs no turn.

`hostChecks` in the `agent-model-catalog` store records the version
(`hostAgentVersion`) and time of this host's last confirmation; clients never
see it. Cursor has no pinned CLI, so the app's version stands for it. A CLI
found on PATH is not versioned; its list's age covers it. `updatedAt` is the
time the provider last confirmed a list: saving an unchanged list moves it
forward, at most hourly. OpenCode's lists are per project and keep the time
their models last changed, so its age is `hostChecks`' time, and one download
updates every project's list. That download replaces what earlier ones
contributed: a model OpenCode retired leaves every project's list, while a model
only a repository's own configuration provides stays. The store keeps the
downloaded ids as `hostModelIds` to tell the two apart, and merges under its own
write lock (`cacheHostOpenCodeModels`), so a project list saved meanwhile is kept.

A sign-in, a saved key or an account switch starts a new login revision for its
platform (`HostCatalogSeeds.loginRevision`). A download started before it,
Settings Refresh included, is neither joined by the sign-in's own download nor
saved when it finishes.

A host download that changed a list announces the `model-catalog` resource
(the id is the platform). Each window re-reads that node's lists and open
pickers follow, keeping the shown list until the new one arrives
(`apps/web/src/lib/model-catalog-refreshed.ts`). Overlapping reads are ordered by
when they started, so an older answer never replaces a newer one, and an
announcement during the composer's first read causes one more read after it
(`components/native-agent/model-catalog-reads.ts`). Lists reported by running
bridges are not announced: two open pickers on differing environments could
otherwise refresh each other for ever.

The create dialog reloads its machine's saved lists each time it opens and
after a Settings refresh.

**Claude's "Default" is resolved by the backend.** Claude Code does not start
`--model default`, or no model, on the model its catalogue lists for that row:
signed in, it can start on a model picked elsewhere on the Claude account
(measured on 2.1.354; a switch queued behind `initialize` does not help). So the
backend names the row's `resolvedModel` from the list the launching environment's
picker shows (`readClaudeDefaultModel`): a container's own list when it has
reported one, because its image may carry another Claude version, otherwise the
host's saved list. It does so on every prompt and settings change it sends the
bridge (native tabs and every workflow, the goal verifier included), on a Claude
terminal's launch line and on a tmux launch. The selection stays `default`
everywhere else. With no saved list, `default` is sent as is.

## Activity observation

The backend's activity sweep (every 2 s) is the one observer of whether a
session is busy; everything else reads its shared observation. What each
provider offers it is `NATIVE_AGENT_OBSERVATION_CAPABILITIES`
(`apps/backend/src/core/native-agent/observation.ts`). The columns that drive
policy:

| Provider | Activity read | Idle backend wakeup | Client idle backoff | Idle view changes without a transition |
| --- | --- | --- | --- | --- |
| Claude | Bridge `/activity` (batched) | Bridge observation stream (`/event/subscribe?observe=1`) | Only while `turn.quietObservation` | Background tasks; announced from `contentRevision` |
| Codex | Bridge `/activity` (batched) | Bridge observation stream (`/event/subscribe?observe=1`) | Only while `turn.quietObservation` | Async questions, late command changes; announced from `contentRevision` |
| Cursor | Bridge `/activity` (batched) | Bridge observation stream (`/event/subscribe?observe=1`), since 2034 | Yes | No |
| Pi | Bridge `/activity` (batched) | Bridge observation stream (`/event/subscribe?observe=1`), since 2034 | Yes | No |
| Grok | Bridge `/activity` (batched) | Bridge observation stream (`/event/subscribe?observe=1`), since 2034 | Yes | No |
| Antigravity | Bridge `/activity` (batched; the ACP bridge) | Bridge observation stream (`/event/subscribe?observe=1`), since 2034 | Yes | No |
| OpenCode | Event-fed batch in the backend | None yet: every sweep (`observationStreamLive` is false) | Yes | No |

A wakeup only makes a stably idle group due; the sweep's no-touch read stays
the source of truth, and a group without a live wakeup is read on every sweep.
OpenCode keeps a turn's failure on its answer rather than on the session, so
on the idle edge the backend reads the request's run boundary
(`turnTerminalError`); while the run has none the read is retried. A run that
stays without one for `OPENCODE2_UNSETTLED_RUN_GRACE_MS` (60 s) while the
server reads idle belonged to a server that died (killed, or replaced by the
backend), and is recorded as cut short, so the bell rings "Agent
failed" instead of the tab reading working for good (to-do 5160 (retired), measured
live at 80 s from the kill). The verdict is kept for the request, so a later
turn-outcome read (the CLI, a pipeline) gets the same answer at once rather
than starting a second grace; a boundary row or a busy read replaces it.
Client backoff also needs a backend that advertises stamped announcements. The
announcements and the client side are in
[event-snapshot-recovery.md](event-snapshot-recovery.md#native-observation-invalidations);
cadences and budgets are in [recurring-work.md](recurring-work.md).

## Claude Code

**Bridge:** `bridges/claude-bridge/` · **Transport:** HTTP + SSE (Hono)

The bridge wraps `@anthropic-ai/claude-agent-sdk` and exposes it as a REST
surface: `POST /session/create`, `POST /session/:id/prompt`,
`GET /session/:id/messages`, `GET /session/:id/activity`, and an SSE stream at
`GET /event/subscribe`. `services/session-manager.ts` is only a barrel. The
compatibility surface is spread across the files that normalize the SDK's
message union into Orkestrator's own `NormalizedMessage`/`NormalizedPart`
model: `services/session-manager-prompt-handlers/*` (one handler per SDK frame
type, dispatched in `dispatch.ts`), `services/session-manager-messages.ts`,
the task-frame readers in `services/session-manager-task-records.ts` and
`services/background-task-workflow.ts` (agent-specific `task_progress` uses
`description` and `last_tool_name` for the latest agent, while heartbeat
frames can update the agent list without naming one), the SDK-facing types
and dispositions in `types/index.ts`, and
`sdk-compatibility.test.ts`, which drives the installed SDK. Review those on
every SDK bump.

Workflow cards use the launch description and the task's run ID while the
workflow is active. The bridge counts reported agents and matches their hook IDs
before selecting the rows to display. Running and failed agents take priority
at the 64-row limit. Claude Code 2.1.326 writes the Workflow result and the task
notification to its rollout. Agent rows arrive through the SDK, so the bridge
keeps bounded terminal details keyed by the launch call and restores them when
it reads that rollout.

Turns run through the SDK's `query()` with `includePartialMessages: true` so
partial assistant output streams as it arrives. Continuation uses the SDK's own
`resume` with the stored `sdkSessionId` rather than replaying the transcript.
The SDK is pointed at Orkestrator's managed executable through
`pathToClaudeCodeExecutable`.

Permission handling defaults to `bypassPermissions` for an interactive tab,
which is a deliberate choice: an Orkestrator agent tab is an interactive session
in an isolated environment. `plan` mode is the read-only alternative, and the
SDK's `canUseTool` callback is what routes a tool request back through the
bridge's approval flow when one is raised.

A session's CLI stays warm between turns (`session-manager-runtime.ts`), so a
follow-up, a model or mode change and a parked approval all go to the same
process; a launch-only change (bypass mode, plugins, policy and the rest of
`claudeLaunchProfile`) replaces an idle CLI instead. Each CLI the bridge
launches takes the next number from a bridge-wide counter, which
`/session/:id/runtime-health` serves as `summary.runtimeGeneration` beside
`attached`/`detached` and Agent Info shows as "process N". The number is how a
test or a user tells "the same CLI" from "a new one" without reading a PID; it
restarts at 1 with the bridge. The backend caches that read for 30 seconds
(`INTERACTIVE_RUNTIME_METADATA_TTL_MS`) and refreshes it in the background, so
the projection can show the previous number for up to that long after a
relaunch. `claude-warm-runtime-live.spec.ts` drives one CLI through the app
against a loopback model and asserts the number holds (todo 0005 task 8).

A prompt written into a surviving idle CLI first re-reads what the CLI
still waits on: `Query.reinitialize()`, after which the SDK
redelivers each permission request and dialog the CLI's initialize answer
lists (`recoverClaudeRequestsOnRejoin` in `live-claude-control.ts`). A join
while the runtime owes work skips this request because reinitializing settles
outstanding tool hooks. One ledger per CLI (`claude-control-requests.ts`) turns each request id into one
card however often it is delivered, refuses one already answered, and
withdraws every card the CLI raised once it exits, so nothing a dead CLI asked
can be approved. A tab that remounts only reads the cards the bridge holds; it
is not a rejoin. A missing or failed read leaves the inventory unknown and
withdraws nothing. MCP elicitations the CLI holds are not recoverable at Agent
SDK 0.3.326, which hands that list to nobody (todo 0007 task 4).
`claude-rejoin-requests.live.test.ts` recovers a lost question during the
second bridge prompt on the pinned CLI. It also holds a background hook
across a busy join and reads inventory while a real MCP form is pending.

A background task the user stops (`POST /session/:id/tasks/:taskId/stop`)
leaves nothing owed. The CLI's `stopped` edge can arrive before its answer to
the stop request, and CLI 2.1.319 queues the `killed` notification for the
next prompt rather than starting a turn for it, so the bridge marks the stop
(`tasks.stopRequested`) and does not wait for a continuation; the CLI is idle
at once and a launch-only change replaces it. A task the CLI ends by itself
(its timeout below, or a natural end) still gets the continuation wait,
including one that finished on its own while the stop was in flight: a
`TaskCompleted` or `SubagentStop` hook carries no status, so it defers to the
`task_notification` that follows, which waits for the continuation.
`steer-missed-live.spec.ts` checks it on the real CLI (todo 0005 task 10).

A steer waits for Claude's current step instead of cutting it short, and a
foreground command that has run for about three seconds is moved to the
background so the steer is read without waiting for it. "Interrupt and send"
stops the step and goes ahead of steers still waiting. What the CLI does in each case is recorded; see
[Steering waits for the current step](claude-steering.md#steering-waits-for-the-current-step).

Background shell commands are bounded. Since Claude Code 2.1.285 an Agent SDK
session stops a `run_in_background` command at its `timeout` (30 minutes by
default, 2 hours at most) and reports a `stopped` task notification saying why;
interactive terminal sessions have no such limit. The CLI raises that ceiling to
`BASH_MAX_TIMEOUT_MS` when the variable is larger, so the Claude settings pane's
**Background task time limit** (`claudeBackgroundCommandLimitHours`, 2–168
hours) is delivered to every local and container Claude bridge as that variable
when the bridge starts. At the default it is left unset, because the same
variable also lifts the CLI's 10-minute foreground ceiling; a running bridge is
not replaced to apply a change, since that would stop the very commands the
setting protects. A dev server Claude starts in a native tab therefore does not
run indefinitely, and the bridge's appended system prompt states the effective
limits (`services/background-commands.ts`) and tells Claude to hand longer-lived
servers to an Orkestrator terminal tab instead.

Each session's preferences file (`services/session-preferences.ts`, under
`~/.claude/orkestrator/session-preferences`, which a container keeps on a
provider-state volume) holds the session identity and the durable dispatch
claims (`dispatchedRequestIds`) that stop a prompt running twice, so writers
take its `<prefs>.lock` one at a time. The lock records its owner's identity
(`services/process-identity.ts`): the pid, a per-process instance id and, on
Linux, the `/proc` start time and boot id. A waiting writer takes over at once
a lock whose owner is proven dead: a free pid, this process's own pid under
another instance, or a live pid with another start time or boot id. A bridge
killed while holding the lock therefore no longer stalls its successor, even
when a container restart hands the same pid to the new bridge. Unreadable
metadata (including a lock without an instance id) waits out a 30-second
stale window; past it, where `/proc` cannot answer (macOS), the
recorded start is compared with `ps -o lstart=`. A live owner that matches or
cannot be checked is never displaced. The owner refreshes the lock every 5 s,
and a writer gives up after 5 s (`PreferenceLockTimeoutError`). On a prompt's
claim write that becomes a 503 `unavailable`, which the backend treats as not
processed and retryable instead of parking the prompt as outcome unknown;
nothing was written and the claim is rolled back, so the prompt did not run.
The change-evidence spool claim and the turn-in-flight restart mark use the
same owner rule. Tests: `process-identity.test.ts`, `session-preferences.test.ts`,
`session-manager-lifecycle.test.ts` (the 503 refusal) and `routes/session.test.ts`.
It was qualified live in a container, including a restart that left a lock
naming a reused pid, on 2026-11-06
([container-qualification.md](../development/container-qualification.md#claude-preference-lock-with-a-reused-pid-docker-desktop-2026-11-06)).

Claude also has a second, unrelated execution mode: `apps/backend/src/core/tmux/`
drives the Claude Code CLI inside a tmux session and observes its terminal
output. That path does not use the bridge or the SDK at all.

Tmux mode is experimental and off by default (`global.experimentalTmux`,
Settings → Experimental → Tmux mode). While it is off a stored
`claudeNativeBackend: "tmux"` at any tier is kept but every new launch resolves
to the Agent SDK (`effectiveClaudeNativeBackend` in
`packages/protocol/src/agent-settings.ts`): the startup tab, new tabs, the
create-environment flow and an explicit tmux request alike. The Claude settings
page hides the Native backend choice, the new-agent-tab menu hides "Claude Tmux
Tab", and the coordinator `launch_terminal` tool refuses `claude-tmux` on a node
that has it off (`launchWorkerTerminal`). Tmux tabs that are already open keep
running, and `launch_terminal_job` itself is not gated, so the live scripts that
call it directly still work.

Its chat tab reads the session's JSONL through `TmuxTranscriptReader`
(`tmux/transcript-reader.ts`). The file is found under
`<claudeHome>/projects/<slug>/`, where the slug is Claude Code's own name for the
working directory: every character that is not an ASCII letter or digit becomes
`-`, and a name over 200 characters is cut and given the path's hash
(`claudeProjectSlug` in `claude-project-slug.ts`, which `encodeCwd` and the
environment move both use). Until 2026-11-16 the tmux code replaced only `/`, so
a host tab whose worktree path held a space, a dot or an underscore (every macOS
worktree, under `Application Support`) never found its transcript: a failed turn
rang "Agent failed" while the tab showed only "Waiting for
Claude…" (to-do 5160 (retired) task 7). A reopen reads one bounded page from the tail, and
earlier history pages in on request, in one `docker exec` per page in a container.
The file is read from its start only by the poll loop's tail, once per session in
each backend process; that pass keeps the task list current and records each task
call's snapshot, so a page from anywhere can stamp its lines without a replay.

### Claude progress notes

A mid-turn answer can arrive as a provider summary in a `thinking` block.
Without a dedicated marker, the bridge uses a heuristic. It treats the second
of two adjacent thinking blocks in the same API response as a progress note.
A lone block stays reasoning. The full wording is unavailable, so
`FINAL_MESSAGE_INSTRUCTION` asks the agent, including a coordinator, to repeat
important answers in its final message.

The live stream checks the preceding block index. On reload, `markProgressNotes`
uses the original offsets and block counts across records for each API message
id, including in subagent transcripts. A redacted or otherwise unrendered block
breaks adjacency. `buildMessageParts` emits a nonempty note as `text` with
`summarized: true`. Keep that flag through pipeline conversion and display
the disclosure for both prose and JSON. A summary and a separate reply can
share an opening sentence, so streaming deduplication must keep both.

### Claude MCP tasks

Since Claude Code 2.1.319 a call to an MCP tool that declares `taskSupport`
in `tools/list` can run as an MCP task (gated by the CLI's
`tengu_glowing_lark` flag; `CLAUDE_CODE_DISABLE_MCP_TASKS` turns it off). No
MCP server Orkestrator ships declares it. Such a call is reported in two
parts:

- **The placeholder.** The call's `tool_result` is the CLI's own text,
  "MCP tool "server - tool" started server-side task …, running in the
  background as task k…" (or "… It was moved to the background as task k…"),
  and a `task_started` frame of `task_type` `mcp_task` names the call. The
  tool card shows that text as a successful result, and the background task
  appears as a live task row until it ends.
- **The real result.** When the task ends the CLI emits `task_notification`
  (its `summary` is only the server's status line) and queues a
  `<task-notification>` user turn whose `<result>` holds the tool's real
  output. Unlike an agent's or a shell command's report, that turn carries a
  `<task-id>` but no `<tool-use-id>`.

The bridge folds the report onto the card all the same: `ToolTracker` keeps a
task-id-to-call map, filled from each `task_started`/`task_notification`
frame (live), each persisted task record (reload) and the placeholder itself
(`claude-mcp-task-results.ts`, read only from an MCP tool's successful
result), and a report without a `<tool-use-id>` is matched through it. The
card then shows the real result, or a failure carrying the server's detail,
and no separate status row; a report for a task no tracked call launched
still becomes a status row. Before 2026-11-16 the card kept the placeholder
as its final output and the real result was a row of its own (to-do 8150
(retired)). Tests: `claude-mcp-task-results.test.ts`, synthetic frames written
from the pinned CLI's builders. A live MCP task on a real Claude login is a
checklist item in
[7568](../todo/manual-test/7568-manual-test-checklist.md), under Agent engines and provider SDKs.
Re-check the placeholder wording on every Claude bump
([upgrade-agents.md](../development/upgrade-agents.md#how-to-upgrade-claude)).

## Codex

**Bridge:** `bridges/codex-bridge/` · **Transport:** JSON-RPC over private stdio

The bridge supervises exactly one persistent `codex app-server --stdio` child
per environment and speaks JSON-RPC to it — `thread/start`, `thread/resume`,
`thread/read`, `thread/turns/list`, `thread/items/list`, `thread/fork`,
`thread/list`, `thread/unsubscribe`, `turn/start`,
`turn/steer`, `turn/interrupt`. One child serves every Codex tab and build phase
in that environment, which makes it a shared failure domain, so most of the
bridge exists to make that survivable:

- **Generations.** `app-server/process-supervisor.ts` stamps a monotonic
  generation on each child. Anything arriving from a dead generation is
  discarded, so a late event can never overwrite state owned by a newer process.
- **Ambiguous failures are not retried.** In-flight requests fail *ambiguously*
  rather than being replayed. Only an explicit `-32001` overload proves a turn
  did not run; anything else reconciles against persisted turns via
  `sessions/dispatch-journal.ts`, which is what makes prompt dispatch
  at-most-once. The bridge searches full turns newest first on one generation.
  Only a first-page refusal permits a legacy `thread/read`: a missing
  pagination method, or (0.177.1) `thread/turns/list` refusing a thread whose
  first user message has not materialized, which `thread/read` answers with
  no turns. The legacy read is validated before display defaults apply:
  invalid turn ids or statuses answer unknown, and a missing item list, an
  unreadable client ID or a partial view can confirm a receipt but never
  prove absence. A partial scan cannot prove absence either, nor can a scan
  that repeats a turn or finishes its last page after the deadline. Fork,
  revert, interrupt and review checks ask for turn metadata with
  `itemsView: "notLoaded"`.
- **Coordinator recovery runs in the background.** A parked steer or interrupted
  mail delivery can need a cold bridge. The backend tracks that work without
  holding up gateway startup, and holds those receipt checks until the
  startup activity sweep has finished: both need the session's lease. A cold
  steer receipt lookup pages through items until it finds the exact user
  message client ID. Pinned 0.177.1 refuses `thread/items/list`, so the lookup
  falls back to the turn search above. A miss stays unknown. Agent mail
  recovery runs once per process: the startup pass, the first drain and the
  first pipeline worker claim share it, and nothing is handed out before it
  completes.
  Queue and projection recovery share one automatic Codex lookup per request
  per backend process during the first five minutes. Older requests remain
  available for explicit Retry or Discard without starting Codex on each boot.
  History scans are bounded to 512 page requests and 20 seconds after engine
  startup. When a page exceeds 64 MiB, the bridge retries the read at the same
  cursor with one entry. If that fails, the delivery remains unresolved.
- **A circuit breaker,** rather than restarting forever: five start failures
  within 60 s open it. After a quiet 5-minute cooldown the next demand gets
  one probe start (half-open, no retries behind it); success closes the
  breaker, failure re-opens it with the cooldown doubled up to 30 minutes.
  The backoff sleep between start attempts wakes on `stop()`, so shutdown
  never waits it out. Plus an environment fingerprint that forces a
  controlled restart when the developer's `PATH` changes.
- **A pidfile and process-group termination,** so orphaned children cannot
  outlive the bridge and race over the same `CODEX_HOME`.

The transport is the other load-bearing constraint. app-server's outbound queue
is bounded, so the stdout read loop never awaits rendering, an SSE write, or any
other consumer — notifications go to a per-thread serial queue and fan out from
there. A slow consumer on one thread therefore cannot stall every other thread
in the environment.

`/event/subscribe` serves only the backend observer's stream (`?observe=1`;
anything else is a 400, on the Claude bridge too). Frames carry
`id: <revision>`, the event type and the session id, never a payload, and
nothing is retained for replay: a reconnecting client whose cursor is not the
current one gets `session.reconcile-required` (Claude: `replay.required`), and
the backend re-reads every session on any connect anyway. The `connected`
frame echoes the client's own cursor rather than the latest revision, because
a client adopts every id it sees and must not skip past an unreported gap.

Idle threads are detached (`thread/unsubscribe`, state freed) and transparently
re-attached on the next request. `thread/delete` is never called: closing a
session unsubscribes, whereas deleting would destroy the user's rollout. Tab
close (`POST /session/:id/close`) additionally confirms that a last-reference
turn has actually stopped before releasing the thread.

A thread is detachable after 30 minutes in which none of its sessions was
touched (`DEFAULT_THREAD_IDLE_MS`), and the bridge sweeps for such threads
every 5 minutes, so an idle thread is released 30 to 35 minutes after its
last touch. Unlike Claude and Pi, whose idle clocks ignore reads, Codex's
tab-facing reads (`GET /session/:id`, `/messages`, `/config`, …) are touches,
so a thread stays attached for as long as a tab keeps reading it; the
backend's activity sweep, batch activity and runtime-health reads are not.
`/session/:id/runtime-health` reports `session.state`: `attached` while the
session's thread is loaded in the current app-server generation, `detached`
otherwise (idle-released, never materialized, or restored and not yet
resumed). The backend copies it into the runtime summary's `state` while
the engine is `ready`, the vocabulary Claude, Cursor and Pi use; a starting,
restarting or failed engine shows its own state instead, and so does an
older bridge without the field. The idle-observation live spec's `detach`
case therefore waits up to 35.5 minutes for Codex, with no renderer open.

Calls a sandbox refuses are the one thing the item stream leaves out. The
models Codex serves run in code mode, so the model sends a JavaScript `exec`
cell that calls `apply_patch` or `exec_command`. Under a `read-only` or
`workspace-write` sandbox, app-server emits no item for a rejected patch, nor
for a failing command whose output looks like a sandbox denial. The model is
still told, and usually says the call was denied. `sessions/refused-cell-tail.ts`
reads the active turn's records from the rollout app-server reported
(`thread.path`) and shows such a cell as a failed `exec` row, the same row a
reload builds from that record. A cell whose calls already have rows is
skipped unless its output reports a refusal.

A Codex turn runs the model in its session's config; the prompt carries no
model. Two rules in `apps/backend/src/core/session-held-model.ts` keep the
picker and the run on the same model:

- **New sessions.** A session created on an inherited default that the login's
  live `model/list` does not offer starts on the picker's first model, the same
  row the picker would show. The user gets a toast, Build stages record a
  `modelSubstitution`, and the setting is not changed. A pinned or explicit
  model is kept. Availability is the complete list, including models hidden
  from the picker (`includeHidden`), returned as `supportedModelIds` by
  `/global/models`. The bridge reads `model/list` on every request rather than
  keeping it for the process lifetime, so a login change cannot leave the old
  account's list counted as live. The bridge's cache or fallback catalogue, a
  response without `supportedModelIds`, or a list longer than the page bound is
  never grounds for a swap.
- **Existing sessions.** If a session holds a model the picker does not list,
  the picker shows that model, labelled "session model", instead of the first
  catalogue row. The label describes the model held by the session.
  Picking any listed model replaces it.
  The renderer keeps that row when a later discovery update replaces the
  composer's models with the bare catalogue
  (`withRetainedSelectedModelRow` in `useNativeAgentSession.ts`).
- **A dispatch that names another model.** A `dispatch_native_agent_prompt`
  or Control MCP `model` that differs from the session's stored model is
  applied the way a model pick is, a control update persisted under the session
  lease and sent to the bridge, before anything is journaled
  (`native-agent/dispatch-model.ts`, keyed on the platform policy's
  `runsSessionHeldModel`). A model the live `model/list` positively does not
  offer is refused with the draft kept, naming a model to pick instead. An
  inherited default (`modelSource: "default"`) never changes the session.

The bridge's `POST /session/:id/config` replaces the whole session config: a
field left out resets (mode to Build, fast tier off). The backend therefore
reads the current config and restates every field a control update leaves
alone (`updateCodexSessionConfig` in `http-bridge/codex-config.ts`). A model
change without an effort drops the old model's effort, so Codex applies the
new model's default.

**Persistent** appears under **Reasoning** only for models whose Codex
catalogue advertises `persistent`. The bridge passes that value as
`turn/start.effort`. [Codex handles the translation to the inference request](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/protocol/src/openai_models/reasoning_effort.rs).
This selection leaves permissions, speed and Orkestrator's goal loop independent.
If a cached list predates the option, use **Settings → Codex → Refresh models**.

Settings offers only the efforts the selected model advertises. A saved effort
the model stops advertising after a refresh stays saved but is shown as not
offered, because launches drop it, and is selected again when support returns.
An action or reviewer override keeps its effort when it switches to another
model of the same platform that advertises it, and drops it otherwise. The
native menu takes its efforts from `reasoningEfforts`; `reasoningOptions` only
labels them, so a partly labelled model still lists every advertised effort.

A launch checks Persistent against the model the session actually runs, using
the catalogue of the login that runs it (`codex-launch-effort.ts`). The
environment catalogue answers from the host login's cache until a bridge
reports, so a provider reads its own bridge's `/global/models`
(`loginModelCatalog`); a container whose bridge cannot answer is not offered
Persistent. A native tab whose effort is unset or rejected creates its session
with no effort rather than inheriting the shared bridge connection's, and a
build step that keeps Persistent pins the model it was checked for. Multi
Review stores each requested selection unchanged, so a retried launch still
matches it, and checks Persistent as each session is created.

Codex's reasoning summary (`summary`) and `personality` are not offered.
`model/list` reports no summary support, and upstream deprecated
`personality` (`supportsPersonality` is always false). Codex's own
`config.toml` still applies to both. The backend's Codex catalogue rows carry
no `parameters` (`normalizedCodexModels` in `commands/registry-projects.ts`),
so the composer has no Codex parameter control and Codex has no entry in
`SUPPRESSED_COMPOSER_PARAMETERS`. A `summary` value an older session record
still holds is retired for Codex only (`native-agent/retired-parameters.ts`):
the next control update drops it, and prompt and resume bodies never forward
it. A control update that sets it is refused, as for any parameter no
descriptor offers.

Session titles are no longer generated here; see [Session titles](#session-titles).
The bridge keeps only its title index (`session-title-index.ts`), which survives
a container rebuild that drops Codex's own `session_index.jsonl`.

A rewind made by another client arrives as `thread/reverted`, which names no
turn. The bridge pages through surviving turn IDs with `thread/turns/list`
and trims the transcript to them (`sessions/external-revert.ts`). Its own
`thread/revert` echoes the same notification and finds nothing more to cut.
A rollout replay follows paginated history's `history_base` retained-prefix
references (the format qualified against pinned 0.164) and supports legacy
`thread_rolled_back` markers. A shared turn ID makes steered user rows one turn
for rollback counting. Revert notifications clear cached rollout paths; reads
are fenced by context, engine generation and transcript revision so an older
snapshot cannot remove a newer completed turn.

### Project Coordinator

A Coordinator conversation is project-owned, not an environment disguised as a
local worktree. Its durable owner is `{ kind: "coordinator", projectId,
coordinatorId }`; provider processes, projections, queues, transcripts, and mail
use a distinct `coordinator:` runtime namespace. Each conversation gets its own
bridge so its scoped MCP/mail credential cannot be shared with a sibling tab.
Unmounting the project page does not stop that backend-owned runtime.

Coordinator qualification lives in one table,
`apps/backend/src/core/coordinator/providers.ts`. Every gate (workspace
service, runtime resolver, bridge launcher, trusted session input) consults it.
A conversation has no agent until the first prompt; that send binds the
conversation to one platform.

Default tiers:

| Tier | Meaning | Platforms |
| --- | --- | --- |
| `enforced` | The provider or the OS blocks mutation whatever the agent attempts | Codex; Claude where its command sandbox can start; Pi |
| `provider-configured` | The SDK is told to deny, with no independent verification | OpenCode; Cursor; Claude when the sandbox cannot start |
| `advisory` | The agent is asked to request permission first; a tool that does not ask is not stopped | Grok |

**Settings → Coordinator → Coordinator safety level** chooses the weakest
tier this install will offer. It defaults to `provider-configured`, so Grok
stays opt-in. There is no silent fallback or provider substitution.

Delegation is derived, not declared: the platform must have an MCP client
*and* a mailbox that can inject replies. Native Claude, Codex, OpenCode, Pi,
Cursor, and Grok all have both, so delegation follows. Cursor and Grok
receive a per-tab `agentMcp` on create/prompt like Claude and Pi; the
process-env token is only the fallback.

The conversation always receives a trusted `coordinator-read-only` execution
policy. Codex additionally selects a per-conversation permission profile on
restored sessions and every turn: filesystem denied except the project and
managed Codex runtime, shell network off, hosted web search off or `cached`
per the research setting (read back through `config/read` before every
thread), isolated `CODEX_HOME` holding only the credential, project hooks and
plugin/browser paths disabled. Claude uses the SDK command sandbox, with
writes to the checkout denied, plus a read-only shell allowlist, with WebFetch
denied (and WebSearch unless research is on). Pi's gate runs inside the bridge
on every tool call. The injected MCP servers are the scoped Orkestrator
endpoint and, on every platform but Grok, the remote research servers the user
listed. The renderer stores pasted attachments outside
the checkout and hides mode/permission controls, resume/fork, and
file-rewinding actions; the backend independently rejects write-capable
history actions.

The working directory is the canonical `Project.localPath`. Bridge state and a
fresh coordinator `CODEX_HOME` live under application data, and initialization
does not run project setup scripts, dependency installation, environment-file
copying, or repository hooks. Git fetch/sync/switch is implemented by a separate
backend service, serialized by canonical repository root, and blocked while a
coordinator turn or another repository mutation is active. Sync is fast-forward
only with rebase/autostash disabled; switching never forces an occupied or dirty
worktree. Every successful or externally detected branch/HEAD change increments
the repository-context revision included before the next coordinator turn.

## OpenCode

**Bridge:** none · **Transport:** HTTP + SSE to OpenCode 2's own `/api/*` server
(`apps/backend/src/core/opencode2/client.ts`)

OpenCode is the exception: it ships its own HTTP server, so Orkestrator does not
interpose a bridge process. The backend runs the managed `opencode2` binary
(OpenCode 2.x, pinned in `packages/toolchain/src/manifest.ts`) as
`opencode serve` for the environment and talks to it directly. OpenCode 1.x and
its SDK were retired on 2026-11-11: there is no 1.x server, no
`@opencode-ai/sdk` dependency and no setting choosing between the lines
(to-do 0008, retired 2026-11-13; its history is in
`git show 17d28238c:docs/todo/agent-engines/0008-opencode-v2.md`).

**Where the server runs.**

- *Local environments and coordinators:* the environment's `opencode` local
  server. The generic supervisor (`startLocalServer` in `commands/servers.ts`)
  owns the process under `opencode:<environmentId>`, so it is stopped with the
  environment, on backend shutdown and on a worktree move, reaped after a
  backend crash (`local-server-reaper.ts`, at the next backend's start; on
  Linux an orphan whose live parent is `systemd`, the `systemd --user`
  subreaper, counts as orphaned; any other live parent may own it and is left
  alone) and, for a coordinator, replaced once
  idle when its research setting changes. `opencode2/host-launch.ts` builds the
  launch: its own `OPENCODE_DB` and configuration directory under
  Orkestrator's data directory (never the user's `opencode.db`), a mirror of
  the user's global OpenCode configuration without plugins
  (`opencode2/user-config.ts`), the credential plugin that keeps the password
  out of the agent's tools, the reviewer shell guard
  ([below](#an-opencode-reviewers-shell)), and explicit feature flags
  (`opencode2/server.ts`).
  Every host server shares that one database, so starts take turns
  (`OpenCode2HostServerState.startGate`). `opencode2/host-server.ts` turns the
  running server into a connection for the provider.
- *Containers:* the in-container server on port 4102
  (`opencode2/container-server-lifecycle.ts`), started by the root-owned launcher on an
  `opencode2-launch=1` image. A container from an image without `opencode2`
  must be rebuilt. `start_opencode_server`, `stop_opencode_server` and
  `get_opencode_server_status` all reach it.

**Start-up cost.** OpenCode 2 builds per-directory "location" services on the
first request in a worktree. With its file watchers on, that started a
non-recursive `fs.watch` on every ancestor directory of the worktree up to `/`,
on the config directory and on `.git/HEAD`. On macOS each one took 0.2 to 5 s
to start under Bun, so the first `/api/model` or session request waited 6 to
8 s, and shutdown waited as long again while they closed (measured on 2.2.6).
Every launch therefore sets `OPENCODE_DISABLE_FILEWATCHER=1`
(`OPENCODE2_DISABLE_FILEWATCHER`): location boot drops to about 40 ms and
shutdown to under 100 ms. The watchers only live-reload configuration,
commands, skills and `AGENTS.md`. Orkestrator writes its own before the server
starts. An MCP settings edit reaches a running server through
`reloadMcpConfiguration`, which rewrites the mirror and calls
`POST /api/location/reload` while no session is at work, and the composer's
explicit command refresh reloads an idle server's location the same way, so a
command file added while it runs is listed (`refreshCommands`; a busy server
is only re-read and says so). `opencode2-watchers-off.live.test.ts` qualifies
this launch against the pinned binary: a second prompt, the shared
instructions reaching the model, an added command file, and a reload that
keeps a session's Orkestrator tools. The live fixture runs with the watchers
off too. Before 1.x was
retired, every OpenCode tab also started a 1.x `opencode serve` (with its own
database checks and MCP registration) before the 2.x server, which is the
other half of the 20 to 30 s first-turn delay this removed.

`createNativeAgentProvider()` (`native-agent/provider.ts`) returns an
`OpenCodeEnvironmentProvider` (`opencode2/environment-provider.ts`) for
`opencode` and an `HttpBridgeProvider` for every other platform. Both satisfy
the `NativeAgentRuntimeProvider` contract in `agent-provider-contract.ts`, so
callers (interactive tabs, build pipelines, Multi Review, graphs) do not
branch on platform. The environment provider holds the server connection
(`connection({ start })`) and one `OpenCode2Provider` (`opencode2/provider.ts`)
per server generation; a replaced server (new port or password) gets a new
one. Observers (activity, catalogue and interaction reads) never start the
server, and a session whose server is not running reads idle.
`apps/backend/src/core/build-pipeline/provider.ts` re-exports a deliberately
smaller slice of the contract for pipeline code.

### Why OpenCode has no bridge

The other bridges exist because their vendor surface is an in-process SDK or a
stdio child; the bridge supplies the long-lived process, the authenticated HTTP
surface and the session state. OpenCode's server already is a long-lived,
password-protected HTTP + SSE server with its own persistent session store,
and its at-most-once evidence (a request marker in its own history) is durable.
A bridge in front of it would add a process and a hop per environment, a second
copy of session state, and the full bridge route contract, while the
translation code would only move, not shrink.

The trade-off is fault isolation: client and SSE failures surface in the
backend process rather than in a disposable bridge. Treat
`OpenCodeEnvironmentProvider` as an in-process bridge and keep the boundary as
strict as an HTTP one:

- Shared native-agent code (`native-agent/service-*.ts`) does not branch on
  `agent === "opencode"` or import OpenCode modules
  (`agent-provider-boundaries.test.ts` enforces both). The service hands
  `createNativeAgentProvider` the environment's server through a
  provider-neutral seam (`native-agent/opencode-server.ts`).
- The renderer does not talk to the OpenCode server and does not normalize
  OpenCode messages; it receives the same normalized projections and
  transcripts as every other platform (`opencode2/transcript.ts`).
  Build-pipeline and Multi Review transcripts that older versions persisted in
  OpenCode 1.x's `{ info, parts }` shape are still normalized for display on
  the way out (`opencode2/display-transcript.ts`).

Every OpenCode 2 session can be steered (`opencode2/steer.ts`); tab close stops
owned work and releases the session but never deletes the conversation
(`OpenCode2Provider.closeSession`). Sign-in writes credentials into the host
database through `/api/integration` and `/api/credential`
(`opencode2/provider-login.ts`, `opencode2/credentials.ts`); the host
`auth.json` is kept only as the copy containers are handed.

### Maintaining the OpenCode integration

OpenCode 2.x is the only OpenCode line; OpenCode 1.x and its
`@opencode-ai/sdk` were retired on 2026-11-11. The backend talks to OpenCode
2's own `/api/*` server through `OpenCode2Client`
(`apps/backend/src/core/opencode2/client.ts`); do not add an OpenCode SDK.

Agent version bumps follow
[`docs/development/upgrade-agents.md`](../development/upgrade-agents.md). On an
OpenCode bump, re-check:

- `OPENCODE2_FLAGS` names every feature flag the new pin has, and
  `OPENCODE_DISABLE_FILEWATCHER` still reaches the location watcher layer
  (start a server in a worktree with `--print-logs --log-level info` and look
  for `location services booted` in tens of milliseconds, not seconds).
- The credential plugin's hook names (`opencode2/server.ts`), exercised by
  `apps/backend/tests/bridge-credential-docker.test.ts` and the live tests
  under `apps/backend/src/core/opencode2/`.
- The host CLI still prints `server listening on http://127.0.0.1:<port>` after
  binding. The local supervisor waits for that line and authenticated
  `/api/info` before publishing the port.
- The routes the client and the feature modules call (`GET /openapi.json` on a
  running server lists them).
- That nothing relies on a request handler waiting for plugins: since 2.2.7
  none does (`/api/agent` included), so the container warm and a location
  reload wait for `GET /api/plugin` to list the location's plugins
  (`OpenCode2Client.awaitPlugins`); the container's must list the credential
  plugin `active` before its socket is recorded.
- The sub-agent tool and its report (below), with
  `opencode2-subagents.live.test.ts`.
- The shell tool's timeout handling, its report, the background job list and
  shell removal (below), with `opencode2-shell-timeout.live.test.ts`.
- How a shell command is split and checked, with
  `opencode2-review-shell.live.test.ts`
  ([An OpenCode reviewer's shell](#an-opencode-reviewers-shell)).

**Background sub-agents (2.3.0).** Every `subagent` call returns at once with
its child's session id (`metadata.status: "running"`), the parent's run
settles while the child works, and each time the child goes idle a
`<subagent>` report (`<background-result kind="subagent">` since 2.4.0; a
`synthetic` row, `metadata: { source: "subagent",
childID, state }`, `state` one of `completed`, `error`, `cancelled`) reaches
the parent and wakes it into a run Orkestrator never prompted. That is a
Claude turn released to background agents, and is reported the same way
(`opencode2/background-subagents.ts`):

- Transcript: each report is folded onto the call that launched it, as the
  Claude bridge folds a `<task-notification>` (`transcript.ts`): the card's
  output becomes the report's body and its `agentState` follows the report
  (`completed` Finished; `error` and `cancelled` Failed, as Codex reads an
  interrupted child; a report that lists background work still running keeps
  it Active). A report whose launch is outside the rows read is a status row
  of its own. A launch with no report reads Active while its child is listed
  running (or within 15 s of the call), and Ended otherwise, as after a
  server restart, which does not resume a running child.
- Activity: a session whose own run settled but whose descendant still runs
  reads `working`; its `status` (and so the composer) is its own run's.
- Workflows: `observeSession` adds `backgroundWorkLive` while a descendant
  runs, a report waits in the inbox, a child was just admitted, or one settled
  within 3 s; `settleTurn` keeps the turn's grant and `structured` answers
  nothing meanwhile. Unreadable background state also stays pending until a
  successful read proves completion. A run a report wakes belongs to the same request
  (`openCode2RequestRun`, `openCode2TurnTerminalError`).
- Stop: 2.3.0 no longer stops a parent's children when the parent is
  interrupted, and a stopped child's `cancelled` report wakes the parent. A
  stop (and so a close) gives parent preparation up to 4 s, then starts a
  separate 4 s cleanup deadline. Cleanup allows 3 s to poll for running
  descendants and runs woken by their reports, with the final second reserved
  for fresh reconciliation. It budgets for another poll based on the last
  poll's duration. Prompts and steers from any provider
  instance wait for the session's Stop lock. A change to the parent's external
  input fences further cleanup, and disposal cancels the phase. Revised launch
  cards retain folded results after reports leave the head window, and older
  launches still consult live child state.

A child's own permission or question cards are not shown in the parent's tab
(as on 2.2.6, where the parent waited on the child instead).

**Background shells (2.3.1).** A shell command still running when its timeout
expires (120 s unless the call names another; a foreground `timeout: 0` means
the default too) moves to the background instead of being killed, in every
build: 2.3.1 removed the `shell_timeout_background` flag that 2.3.0 kept off.
The call returns `metadata.status: "running"` with its shell id, the run
settles, and when the command ends a `<shell>` report (`<background-result
kind="shell">` since 2.4.0; a `synthetic` row,
`metadata: { source: "shell", shellID, jobID, state }`, `state` one of
`completed`, `error`, `cancelled`) is admitted to the session and wakes it into
a run Orkestrator never prompted. A command run with `background: true`
behaves the same. The provider reports it as it reports a background
sub-agent (`opencode2/background-subagents.ts`):

- Activity: a session whose own run settled reads `working` while it, or one
  of its descendants, owns a background shell job
  (`GET /api/experimental/job`, which lists a job until its report has been
  admitted; one read per activity batch). A settled job is waited on for 3 s
  more, for its report.
- Workflows: `observeSession` adds `backgroundWorkLive` while such a job is
  listed or a shell report waits in the inbox, so a pipeline, review or
  structured turn waits for the run the report wakes. The request that
  launched the shell owns that run, even if a newer request has settled
  in between (`openCode2RequestRun`, `openCode2TurnTerminalError`).
  Settlement checks jobs, inbox and active runs before confirming the run
  boundary in history. A report with no `jobID` is a command the user ran
  themselves and wakes nothing.
- Stop (and so close): terminates the running background shells of the
  session and its descendants through `DELETE /api/shell/{id}` (an interrupt
  alone leaves them running). Stop rescans jobs and interrupts report-woken
  runs under a shared cleanup deadline. It restores only the stopped request's
  grant, after cleanup confirms quiescence. 2.3.1 reports a removed command as a failed job whose body
  is `Shell.NotFoundError`; the transcript shows it as "Background command
  stopped".
- Transcript: the report is a status row with the command and its output
  (`backgroundShellNotice`). The row is in OpenCode's history, so a tab that
  was not open when the command finished, or a reload, reads it from the
  snapshot; nothing depends on the live event. OpenCode writes the command
  into the report's tag unescaped, so the body is found by the row's
  description first.

The job route is experimental upstream (no compatibility promise) and is held
to the exact pin; an unreadable job list keeps a workflow waiting, as an
unreadable inbox does, and leaves activity to the session's own run.

**Background jobs from events (2.4.x).** Every job kind is background work:
shells, sub-agents, generated images and videos (`generate_image`,
`generate_video`) and backgrounded Code Mode scripts. The provider follows
them from the ephemeral `experimental.job.updated` event
(`opencode2/jobs.ts`) rather than reading the job list for every activity
read. It reconciles with one `GET /api/experimental/job` read when the
stream connects, reconnects or reports a desync, and in the background after
a durable sequence gap. A list read started before invalidation is discarded.
If a previously running job has left the list, the tracker checks a bounded
page of synthetic history for its settlement report. An exact job ID and a
terminal report preserve the task summary after reconnect. 2.4.4 skips durable
sequence numbers at every step, so gap-triggered reads are rate-limited. An end event for a job never seen running
is a foreground command's and is ignored. A stop reads the jobs fresh. It
removes shells with `DELETE /api/shell/{id}`, the 2.3.1-qualified path whose
effect on the command is the same as a job cancel. Every other kind is
cancelled with `POST /api/experimental/job/{id}/cancel`, and its `cancelled`
report wakes the session as before. Image, video and Code Mode reports
(`metadata.source` `generate_image`, `generate_video`, `codemode`) are
background reports that wake a run of the same request, and the transcript
shows them as status rows.

**Background compaction (2.3.1).** `compaction.background` is a configuration
key, on by default; the launcher leaves it there and writes no setting, so the
user's own global OpenCode configuration can turn it off. Near the
compaction threshold OpenCode writes a speculative summary from the prompt
cache and holds it in memory, so the run that reaches the threshold does not
pause for one; it adds no rows and wakes nothing. Each one is a billed model
request whether or not it is used, and it goes unused when the session ends
or goes quiet before the threshold, or the server restarts. The costs are
spelled out beside `OPENCODE2_FLAGS` (`opencode2/server.ts`).

A bump is qualified on scripted models, with no login and nothing billed,
in three layers ([upgrade-agents.md](../development/upgrade-agents.md) has
the commands):

- `mise run verify:opencode2:live`: every test under its own `opencode serve`
  with a temporary `HOME`, `XDG_*` and `OPENCODE_DB`.
- `mise run verify:opencode2:real-stack`: the idle-observation spec's
  OpenCode cases (a missed final event, an approval card, a cut event
  stream, a hidden document, a turn finishing with no renderer, composer
  steer) in a local environment of a disposable profile. Select the
  `shell-timeout-return` case with `ORKESTRATOR_AGENT_TEST_IDLE_CASES` to
  exercise a timed-out command completing while the tab is hidden, then
  verify its report on return and after reload.
- `mise run verify:opencode2:container`: the same cases in a container
  environment, with the scripted model served on the container's own
  loopback and named in the profile's `opencode.json`, which each runtime
  stages, plus a preserving rebuild after which a follow-up turn must settle
  on the same session because `opencode2.db` came with it.

All three passed at 2.2.6 on Linux x86_64 (host 2026-11-11, container
2026-11-13, behind an egress gateway); at 2.3.0 the live set passed on Linux
x86_64 on 2026-11-17, and at 2.3.1 on 2026-11-18 (with
`opencode2-shell-timeout.live.test.ts`), and the real-stack and container
full matrices were not re-run for either. The focused `shell-timeout-return`
browser case passed on 2.3.1 on Linux x86_64. The per-case figures are in
[agent-testing.md](../development/agent-testing.md). Concurrent sessions on
one server, a steer racing a permission or question card and steer through
the public CLI passed on scripted models on 2026-11-14
(`opencode2-concurrency.live.test.ts`, `opencode2-steer-cards.live.test.ts`,
the `opencode-steer` CLI scenario; to-do 7905 (retired)). A runtime without
an egress gateway is not qualified: the current image puts every restricted
runtime behind one (`egress-gateway.test.ts`), so that topology exists only on
runtimes from an older image, whose support is retired. A stop withdraws the
user's own steers still waiting in the session's inbox (behind a card), so the
next prompt runs alone; mail and queued steers stay and are delivered first
(to-do 8100 (retired), `opencode2-steer-cards.live.test.ts`). Since 2.5.0
declining a permission ends the run as a user stop (anomalyco/opencode#68079)
rather than failing the call and carrying on, so a decline applies the same
rule to steers held behind that card (`opencode2/interactions.ts`; live on
2.5.1, 2026-12-11). A run whose
server is stopped under it (a backend restart reaps the server, a crash)
is never resumed by plain `opencode serve`; the provider reports it as a
restart interruption (`opencode2/restart-cut.ts`,
`opencode2-restart.live.test.ts`), naming the open run's newest
Orkestrator request: 2.2.6 writes no `idle` for the cut run, so a
continuation joins it, and a second restart that cuts the continuation
reports the continuation (2.3.0 still writes none). The backend's host
plugin stops a server whose backend is gone. Record any real-provider run
here.

**Mitigations, accepted by the user on 2026-11-14** (0008, retired, task 7;
`git show 17d28238c:docs/todo/agent-engines/0008-opencode-v2.md`, "Task 2:
owner decision (2026-11-08)"). OpenCode 2 runs under all nine, and each stays
in force until the user decides otherwise:

1. An exact pin of the `opencode2` binary.
2. `OPENCODE_DISABLE_AUTOUPDATE`.
3. `OPENCODE_DISABLE_FILEWATCHER`.
4. An isolated `OPENCODE_DB` for storage.
5. `switchModel`, `switchAgent` and session permissions applied under the
   dispatch lock.
6. LSP and the `CLAUDE.md` fallback dropped.
7. The backend-held steer guard.
8. Orkestrator's own bounded steer journal.
9. The experimental MCP, instructions and log routes used only at the exact
   pin.

| Component                        | Purpose                                                           |
| -------------------------------- | ----------------------------------------------------------------- |
| `OpenCodeEnvironmentProvider`    | The environment's provider: server connection, generations        |
| `OpenCode2Provider`              | Dispatch, activity, steer, the event stream                       |
| `OpenCode2SessionReads`          | Transcript windows and pages, session state, interaction cards    |
| `OpenCode2SessionFeatures`       | Models, commands, Plan/Build, compact, undo/redo, fork, resume     |
| `AgentNativeTab`                 | Shared native-agent chat UI                                       |
| `NativeAgentQuestionCard`        | Shared question/answer UI                                         |

## Execution policy

The backend resolves one `NativeAgentExecutionPolicy` when it creates a native
agent session. The decision is based on the environment boundary and session
origin, with an optional per-environment override, and is persisted with the
session. Bridges receive the resolved value on `/session/create`, retain it
across detach and restart, and expose it in their authoritative snapshot. The
agent info panel renders that effective value rather than making trust decisions
in the renderer.

Interactive host sessions default to no sandbox, auto-approval, project
resources off, and full network access: every vendor sandbox holds `.git`
read-only, which stalls ordinary Git work in a worktree (#613). Container
sessions use the container as their sandbox, automatically approve inside that
boundary, enable project resources, and follow the environment network
setting. An override cannot widen the container firewall; an override that
narrows a full-network container enables a provider sandbox inside it. The
resolved policy retains `containerNetworkAccess` alongside that optional inner
sandbox, so adapters without a provider sandbox still report the outer boundary.
Pipeline runs are unattended. The coordinator always
uses the immutable `coordinator-read-only` policy regardless of an environment
override.

On a Codex host an administrator manages through `/etc/codex/requirements.toml`
(or MDM), the Codex bridge reads the effective requirements from app-server
(`configRequirements/read`, once per app-server generation,
`codex-managed-requirements.ts`). When `allowed_sandbox_modes` leaves out the
mode a session asks for, as it does `danger-full-access` for the host default,
thread and turn requests carry the widest allowed narrower mode instead
(normally `workspace-write`), so the session runs rather than having every
turn refused; the reported policy then says `provider` with a note that
`.git` is read-only there. When the administrator's network proxy is on and a
host session still runs without Codex's sandbox, the reported policy's note
says the proxy does not apply to it. Container sessions, permission-profile
sessions and read-only turns without Codex's command sandbox are left to
Codex. Proved against the pinned Codex in a disposable container by
`mise run verify:codex:network-card`.

On Linux the Claude bridge refuses a turn that requires the CLI's command
sandbox (a `provider` sandbox, or a coordinator qualified on it) when
bubblewrap on that host cannot nest the user namespace the CLI's seccomp helper needs, as under
Ubuntu's AppArmor `bwrap-userns-restrict` profile. The prompt fails with the
probe's reason instead of every Bash call failing; see
[Claude's sandbox on Linux](coordinator.md#claudes-sandbox-on-linux). Inside a
container environment the probe answers `missing-programs` (the image ships
neither `bwrap` nor `socat`, and Docker's default seccomp profile and masked
`/proc` would refuse bubblewrap anyway), so a container session overridden to
`provider` is refused the same way; the container is its sandbox.

Where Claude's provider sandbox runs, it holds the same two options on macOS
(Seatbelt) and Linux (bubblewrap): under auto-approval a command cannot write
outside its writable paths or escape with `dangerouslyDisableSandbox`
(`allowUnsandboxedCommands: false`), and a restricted network refuses an
unlisted host at the sandbox proxy without a card (`strictAllowlist`). One
difference follows from the CLI: `network.allowLocalBinding` is macOS-only,
and on Linux each command gets its own network namespace whose only way out
is the proxy, which `NO_PROXY` skips for loopback. So with full network a
sandboxed command on Linux cannot reach a service on the machine's loopback
directly (a dev server, a local database); on macOS it can. On Linux the
Claude bridge's reported policy for such a session keeps `networkAccess:
"full"` (true for every host but loopback) and adds a `note` naming the
exception, which Agent Info shows under the policy
(`CLAUDE_LINUX_SANDBOX_LOOPBACK_NOTE` in
`bridges/claude-bridge/src/services/claude-query-config.ts`). Orkestrator does
not work around it: the SDK exposes no way to take loopback out of `NO_PROXY`,
and a proxy of Orkestrator's own would take over the CLI's network filtering.
`mise run verify:claude:sandbox-live` proves all of this on the pinned CLI on
either system (to-do 0001 task 9).

Agent Info renders the policy's effects (`nativeAgentPolicyEffects` in
`packages/protocol/src/native-agent-policy-effects.ts`): what confines the
agent, what becomes of an action nothing pre-approved, whether repository
configuration loads, and whether its commands reach the network. It renders
them from the policy the bridge reports, and each bridge reports what it
applies. Pi, Grok and OpenCode have no sandbox, so a `provider` sandbox and the
network restriction it would hold are reported as unsandboxed with a note;
Grok reports project resources as on, because its own folder trust decides;
Cursor's `ask` policy routes SDK requests through `approvals.ts`. A sandboxed
run asks about operations the sandbox would refuse. A run without a sandbox
asks about each covered operation. Custom tools never ask. Orkestrator's own
internal MCP tools (mail, goals, suborks, annotations, a workflow result, and
the artifact tools on a turn's `orkestrator-artifacts` grant) are approved
without a person only on a server the running agent was attached with under a
backend-injected credential, recorded at attach and captured per send; a
same-named project server, or a credential that arrives mid-run, is not
trusted. A write whose diff is too large to show is asked about by path with
`diffsOmitted`. A pending request
appears on `/approvals`, reports waiting activity and moves the state revision.
Cancellation, close, timeout and stale or malformed replies cannot grant access;
an approval that arrives after its deadline answers 409. Codex honours project
resources off: every thread it starts, resumes or forks pins its cwd untrusted
(a nested `projects` table in the thread config; Codex ignores a dotted
`projects."<path>"` key there) and disables each repo-scope skill from
`skills/list` in a thread-scoped `skills.config`, because the untrusted pin does
not reach skills (`codexProjectTrustConfig`, `codexProjectSkillsConfig`). That
keeps out the checkout's `.codex` config layer (MCP servers, hooks, model
settings), its AGENTS.md and its skills, wins over a trusted main checkout, and
stops a writable thread marking the project trusted in the user's
`config.toml`. `live-project-trust.test.ts` proves it against the pinned
binary. A coordinator process is the one exception to the skills part: it keeps
the untrusted pin but not the disabling, so it can follow the checkout's own
procedures (`codexLoadsProjectSkills`; see
[the coordinator's skills](coordinator.md#skills)). When the policy turns
project resources on, the ACP bridge launches Grok with `GROK_FOLDER_TRUST=0` and
`agent --no-leader` (`providerEnv`), so a checkout Grok never trusted, such as a
container's `/workspace`, still loads its AGENTS.md, skills, commands, hooks and
project MCP servers. Otherwise Grok skips them silently.

The execution-policy conformance suite (`tests/conformance/execution-policy/`)
keeps the two honest. Each platform's runner sends ten policy shapes through
the adapter's real option builders, captures what the SDK or CLI receives,
decodes it into the same effects, and compares them with the summary. A
deliberate difference must be stricter than the summary and listed with its
reason in `narrowings.ts`. Change an adapter's options and its runner's
decoder together.

| Adapter | Policy mapping | `network` in `capabilityPolicy.deny` (search unless `allow` names `web.search`) |
| --- | --- | --- |
| Claude | `permissionMode` and the approval callback; `allowedTools`/`disallowedTools`; `settingSources`; SDK sandbox options; for a read-only turn, `managedSettings` that drop every plugin and skill hook and skill inline shell (`claudeManagedSettings`) | WebFetch and RemoteTrigger, and WebSearch unless allowed, in `disallowedTools` (`claudeDisallowedTools`) |
| Codex | `approvalPolicy`, thread sandbox and sandbox network; an untrusted project pin and disabled repo skills when project resources are off (a coordinator process keeps its repo skills, see [the coordinator's skills](coordinator.md#skills)); the coordinator's verified permission profile | `web_search = "disabled"`, or `"cached"` when search is allowed, on the thread; a coordinator also sets it as process configuration and has it read back through `config/read` |
| Cursor | local SDK sandbox/auto-review; `settingSources`; `tools`/`disallowedTools`, re-applied on resume | `webFetch`, `webSearch` and `task` in `disallowedTools`; the read-only allowlist never includes `webFetch`, and includes `webSearch` only when allowed |
| Grok | `--always-approve` only for auto-approval, and under auto-approval the bridge also answers the ACP permission requests Grok still sends (allow option), except for a kind the policy denies (`autoApprovedPermissionOption`); ACP permission requests otherwise; `GROK_FOLDER_TRUST=0` and `agent --no-leader` when project resources are on, Grok's own folder trust otherwise | `--disable-web-search` and `agent --no-leader`, which remove search with fetch; an allowed search is not honoured |
| Pi | approval extension; resource-loader exclusions and project trust; active SDK tool selection | No hosted tools; the read-only gate admits only its read tools by name |
| OpenCode | session permission rules; project resources remain enabled because OpenCode owns config discovery, which is stated in the effective policy note | A deny rule for `webfetch` after every allow; `websearch` and `codesearch` denied, or allowed by name when search is allowed |

`NATIVE_AGENT_CAPABILITIES` (`packages/protocol/src/native-agent-capabilities.ts`)
also names `git.commit`, `git.push`, `github.write`, `subagents`,
`mcp:<server>` and `orkestrator:<group>` (held by the backend's
credential scope, never sent to a bridge), for graph capability profiles.
Every released bridge validates a policy against the original six names and
drops a policy it cannot validate, so the HTTP bridge provider sends
`nativeAgentPolicyForBridge`'s wire form: `deny` keeps the six, the newer
names travel in `capabilityPolicy.extendedDeny`, which older validators
ignore, and bridges read both through `nativeAgentDeniedCapabilities`. Claude
translates the newer names into `disallowedTools` (`Task`/`Agent`,
`mcp__<server>__*`, `Bash(git push *)`-style command rules, and all of `gh`
for `github.write`), OpenCode into permission rules (`task`, `<server>_*`,
bash patterns, `gh` whole), and Cursor removes `task` for `subagents`
(`NATIVE_AGENT_BRIDGE_EXTENDED_TRANSLATIONS`). Command rules match the
command as written, so the enforcement matrix still rates them advisory.
Codex, Cursor and Pi hold an `mcp:<server>` denial through the user MCP
selection below; for Grok `nativeAgentPolicyForBridge` turns project
resources off instead. Git and GitHub denials are held by a shell denial
where the policy has one, otherwise by the Claude and OpenCode rules above,
otherwise only by the post-hoc guards (`nativeAgentCapabilityHold`). A Claude
read-only turn keeps the session's extra denials and its MCP grant
(`readOnlyTurnPolicy`). A session whose policy
denies `github.write` (every graph agent node) runs without the GitHub
credential where the bridge can scope an environment to it: the token
variables (`WITHHELD_GITHUB_ENV_VARS`, including the managed credential file's
path) are dropped, `GH_CONFIG_DIR` points at an empty directory and Git's
credential helpers are reset (`withheldGitHubCredentialEnvironment`).
`NATIVE_AGENT_GITHUB_CREDENTIAL_WITHHOLDING` records each platform:

- **Claude** per query (`runtimeEnvironmentForSessionQuery`) and **Grok** per
  ACP child (`providerEnv`): the agent process itself is spawned without it.
- **Codex** per thread: the shared app-server keeps it, but the thread's
  `shell_environment_policy` (`github-credential-config.ts`, on
  `thread/start`, `thread/resume` and `thread/fork`) excludes the variables
  and any inherited `GIT_CONFIG_*` entries and sets the replacements, so no
  command the thread runs sees it. A thread value replaces the process value,
  so the process's own exclude list is repeated: a coordinator's, and the
  bridge-control credentials every session's commands lose
  (`CODEX_SESSION_SHELL_EXCLUDE`, security report M13). Stdio MCP servers
  get only Codex's default variable set plus what their entry names, and a
  graph node loads only granted servers. Verified against 0.164.0, before and
  after a resume, by `live-github-credential.test.ts` (no credits).
- **Pi** per session: the session's `bash` and `powershell` are the SDK's own
  definitions with a `spawnHook` that withholds it (passed as `customTools`,
  which win over the built-ins and any extension tool of the same name, with
  `defaultActive: false` so the loadout is unchanged), and the bridge's MCP
  client starts stdio servers with the withheld environment and resolves
  `mcp.json` references against it, so an entry naming a credential variable
  is skipped. Pi extensions run inside the bridge process and keep it.
- **OpenCode** and **Cursor** cannot: every session shares one `opencode
  serve` process, and Cursor's SDK runs in the bridge process with no
  per-session environment.

Withholding is defence in depth, never a boundary: SSH keys, a container's
runtime credential file and, on an image older than `github-git-credential`,
Git's token-bearing `insteadOf` rewrite stay readable, and a command can read an
ancestor process's environment (`/proc/<pid>/environ` on
Linux). The graph remote-ref guard (item 209) is the backstop, and the remote
axis stays advisory on every platform. How strongly each platform holds a policy is
`agentPolicyEnforcement`
(`packages/protocol/src/graphs/capability-enforcement.ts`).

### User MCP servers per session (graphs item 404)

`capabilityPolicy.userMcpServers` selects the configured (user, or with
project resources project) MCP servers a session may load: exactly those
names, `[]` for none, minus any `mcp:<server>` denial; absent keeps every
configured server. Graph agent nodes always carry it (default `[]`; see
[graphs.md](graphs.md#per-node-user-mcp-servers)). It is a
filter over what each bridge already reads from the user's own files and never
carries a definition; reserved Orkestrator servers are never filtered. Older
bridges ignore the field. `NATIVE_AGENT_USER_MCP_SELECTION` records what each
platform does:

- **Claude** (`userMcpServerFilter`, `claudeUserMcpQueryOptions` in
  `services/mcp-config.ts`): the inline set is filtered and the query sets
  `strictMcpConfig`, because the CLI otherwise loads the servers of every
  settings source itself (see [MCP server management](mcp-management.md)).
  Plugin MCP servers therefore never load for a selecting session. A read-only
  turn keeps the selection (`readOnlyTurnPolicy`) and its hook admits only the
  granted servers' tools.
- **Codex** (`codexUserMcpThreadConfig`): the engine reads the effective
  `mcp_servers` through `config/read` and sets
  `mcp_servers.<name>.enabled = false` for every other configured server on
  `thread/start`, `thread/resume` and `thread/fork`; a granted server gets
  `default_tools_approval_mode = "approve"` unless the policy asks. An
  unreadable table, or a server to disable whose name is not a bare key,
  refuses the thread. A loaded thread ignores resume overrides, so a changed
  selection needs `reloadThread`.
- **Pi** (`piUserMcpServerFilter`): the bridge's own MCP client starts only
  the selected servers; the read-only gate admits a granted server's tools by
  exact registered name (`isGrantedUserMcpTool`).
- **Cursor** (`cursorUserMcpServerFilter`, `cursorSettingSources`): a
  selecting session gets no settings source and the selected servers inline
  from `~/.cursor/mcp.json` (plus `.cursor/mcp.json` with project resources).
  Gap: it also runs without the user's and the project's Cursor rules and
  plugins; read-only attaches keep loading only Orkestrator's server, so a
  grant is not delivered there.
- **OpenCode** (`openCodeUserMcpRules` in `opencode2/policy-rules.ts`): servers
  cannot be attached per session on the location's shared server, so the
  session's permission rules deny `<server>_*` for every server the location
  lists (`GET /api/mcp`) outside the selection,
  re-applied at each turn when the list changes; an unreadable list refuses
  the session. The servers' processes still run.
- **Grok**: not supported. Grok loads every server of its own configuration
  and ACP `session/new` `mcpServers` can only add servers, so a selecting
  session on Grok still loads all of them (rated `advisory`).

A sandbox's network switch (`networkAccess`) only governs commands the agent
runs on this machine. Hosted web search and fetch run on the vendor's servers,
so only removing the tools stops them; that is what the last column does, and
why it keys on the capability denial rather than on `networkAccess:
"restricted"`, which a container uses for its own firewall. Hosted page fetch
has no exception: an opened URL can carry data out. See
[`coordinator.md`](coordinator.md#network-and-web-research).

A `readOnly` turn (a Multi Review reviewer, a consolidation report) denies
`network` on every adapter, whatever the session's own policy allows, so it
loses hosted search and fetch as well as writes. Claude, Cursor and Grok swap
in a fixed read-only policy that denies it; OpenCode masks `webfetch` and
`websearch` for the turn; Pi's read-only gate admits no web tool. Codex keeps
the session's policy and adds the denial (`codexReadOnlyTurnPolicy`), which
turns `web_search` to `"disabled"` on the thread. app-server applies thread
configuration only when a thread starts or resumes, so the runtime reloads an
attached thread whenever a turn's hosted search setting differs from the last
one applied (`promptThreadConfig`), and the next build turn reloads it back. A
coordinator, which already denies `network`, keeps its research mode on a
read-only turn, as Claude's does under process authority.

Claude, Cursor and Grok also report the fixed read-only policy, not the
session's, while it applies, so Agent Info does not understate the turn: Claude
while a turn started with `readOnly` is running (`claudeReportedPolicy`), Cursor
and Grok while the session's `readOnly` flag is set, which the next prompt
clears (`cursorAppliedPolicy` in `execution-policy.ts`,
`acpSessionReportedPolicy`). The reported policy carries
`READ_ONLY_TURN_POLICY_NOTE` so the summary says why it differs. A Claude
read-only turn on a host where its command sandbox cannot run (a container
environment, or Linux without a working bubblewrap) runs with the sandbox off and reports
`sandbox: "none"` with the probe's reason; see "Read-only review turns without
a working sandbox" in [`coordinator.md`](coordinator.md). A Codex read-only
turn in a container likewise runs without Codex's sandbox, under `untrusted`
with a bridge-owned exec-policy rules file allowing a fixed set of reading
programs and every approval declined, and reports why on
`/session/:id/status`; see
"Codex read-only turns in a container" there.

### Reading commands in read-only shells

A reviewer's or coordinator's shell runs a command only when it is known that
it cannot write a file, start another program or reach the network, in any form
its arguments allow. When in doubt it is refused. A refusal names the part it
objects to and a form that works, and a refused `cd` or `git -C` on Claude names
the current folder, so the next attempt is not a guess.

| Form | Claude | OpenCode reviewer | Why it only reads, and what stays refused |
| --- | --- | --- | --- |
| `cmp`, `cut`, `fold`, `nl`, `paste`, `shasum`, `true`, `uname`, `uptime` | runs | runs | No option writes a file or starts a program. |
| `df` | runs | runs | Not `--sync`, which flushes every file system. |
| `rg` | runs | runs | Not `--pre`, `--hostname-bin`, `-z` or `--search-zip`, which start another program. |
| `diff` | runs | refused | Not `-l` or `--paginate`, which start `pr`. |
| `file` | runs | refused | Not `-C`, which writes a compiled magic file, nor `-z`, `-Z` or `--uncompress`, which can start a decompressor. |
| `printf` | text conversions only | refused | Only a format with `%s`, `%b`, `%c` or `%q`. `-v` sets a variable such as `PATH`, and bash runs a command written in its array subscript. zsh does the same for a number (`%d`, a `*` width). |
| `sort` | runs | runs | Not `-o`, `-T` or `--compress-program` (nor `--files0-from` on OpenCode). A large input spills to the system's temporary folder, never to a path the command names. |
| `uniq` | runs | one option and one file at most | A second file is written to, also after a lone `-`, which is the input. |
| `jq` | runs | runs | Not `env`, `$ENV`, `import`, `include`, `-f` or `-L`: they print the environment, which can hold a login, or load a program nobody checked. The field `.env` is fine, and so is a file path with such a part (`packages/env/package.json`). OpenCode refuses an unquoted pattern in or before the program, because a file named `env` would become the program. |
| `command -v <name>` | runs | runs | Prints where a program is. Without `-v` it runs one. |
| `git check-ignore`, `git check-attr`, `git for-each-ref`, `git --version` | runs | runs | Not a `signature` field of `for-each-ref`, which runs gpg, nor on OpenCode an unquoted pattern in its format or sort key, which a file name could complete to one. |
| Any allowed `git <command>` | runs | runs | Not `--help` straight after the command, which starts the manual viewer; `-h` prints the usage. |
| `sed -n '/a/,/b/p'` | runs | refused | Claude's policy reads the script. OpenCode's rules are text patterns and cannot tell a pattern from a `w` or `e` command, so only line numbers run there. |
| `awk`, `yq` | field printing and line selection; field selectors | refused | Both are languages that write files and run programs, so only those forms are recognised. |
| `2>/dev/null`, `>/dev/null`, `2>&1` | runs | runs, one in each command | They name no file. Any other target is refused. |
| Unquoted file patterns (`*.ts`) | runs | runs | On Claude the hook replaces the pattern with the names it matches before the policy judges them, so a file named `-o` is judged as the option it would be, and a pattern looks only into folders inside the checkout, not through a link that leads out. The names come in byte order, as in the C locale, where a shell in another language may order them differently. OpenCode refuses one that could become an option. |
| Brace lists (`{a,b}`), a literal `$`, `echo ===` | runs | the last two | Claude's hook writes the words out, up to 64 KiB of text from brace lists and variables in one command. OpenCode's rules match raw text, so a brace list is refused there. |

Codex is different. In a container its fixed rules run a short list of programs,
and one unquoted pattern or redirection declines the whole command. `diff` is not
on that list, because its rules cannot refuse `-l` alone; see "Codex
read-only turns in a container" in [`coordinator.md`](coordinator.md). Codex
words the refusal its model reads, so Orkestrator can only tell the reviewer
beforehand, and name the refused part in the transcript.

Every reviewer's prompt lists the exact paths of the review package, its
prepared diff and the diff's parts (`reviewPackageFileList`,
`ReviewPackageReference.diffPaths`), so none has to search for them.

### An OpenCode reviewer's shell

A reviewer's read-only turn on OpenCode (a pipeline or Multi Review reviewer,
a goal's verifier) may run reading commands. Other read-only turns have no
shell. Two layers decide, and a command needs both:

- **Permission rules** (`openCodeReviewPermissionRules`,
  `opencode2/policy-rules.ts`) are the gate. OpenCode 2.6.6 splits a command at
  `|`, `;`, `&`, `&&`, `||` and newlines, matches each part's raw text by itself
  (last match wins), and refuses the whole command when one part is denied. So
  every part must be on the list: Git's reading subcommands, the programs of
  `OPENCODE_REVIEW_PROGRAMS` (`cat`, `head`, `tail`, `grep`, `rg`, `ls`, `find`,
  `wc`, `stat`, `pwd`, `echo` and those in the table above), `uniq`,
  `command -v`, and `sed -n` printing lines by number.
- **The reviewer shell guard** (`opencode2/review-shell-plugin.ts`), a plugin of
  every ordinary OpenCode server, reads the whole command first. It refuses
  what rules cannot see: OpenCode drops declarations and assignments before
  matching (`export GIT_EXTERNAL_DIFF=prog; git diff` ran `prog`), and a pattern
  does not see through quotes or brace expansion in an option
  (`--out"put"=file`). Its refusal names the part and a form that works, where a
  denied rule says only "Permission denied: shell". It writes an allowed
  redirection and a `sed` script in the one spelling the rules know. It acts only while a session's rules carry
  `OPENCODE_REVIEW_SHELL_MARKER`, so builders and other sessions are untouched.
  When it cannot read a session's rules, twice in a row, it refuses that command
  in any session.

The guard also hardens the Git of a command it accepts
(`REVIEW_SHELL_POLICY`), because a plain `git status` or `git diff` runs the
fsmonitor, external diff and textconv programs the checkout configures, may
rewrite the index, and in a partial clone fetches missing objects. It puts an
`export` of Git settings in front of the command and inserts `--no-ext-diff
--no-textconv --submodule=short` after the subcommands that render diffs. The
rules then check that text; they never see the `export`, which OpenCode drops.
The transcript keeps the command the reviewer wrote. One kind of configured
program is not reached, as on Claude: a `filter.<driver>.clean` command, which
Git runs to compare a changed working file.

The rules alone are not a boundary, so a turn gets them only when the server
lists the guard as active (`OpenCode2TurnGrants.begin`). Otherwise the turn is
refused before anything is sent, and can be tried again.

Refused on purpose: redirection to anything but `/dev/null` or stdout,
variables, substitutions and loops, because each can turn a reading command
into a writing one. `<`, `>`
and backticks are refused inside quotes as well, because the rules match raw
text; the refusal says to write `.` in a search pattern instead. `sed`
can write files and run programs, and a pattern cannot tell its script from a
file name, so the rules open only `sed -n 10,20p` without a file and
`sed -n '10,20p;40,50p' file` with the script in quotes (the guard adds them).

`withOpenCodeReviewerShell` (`core/reviewer-shell-instructions.ts`) tells these
sessions which commands run, and to try the plain command once before they
take Git as refused. Under a policy that denies the shell it adds nothing.
`withCodexReviewerShell` does the same for a Codex reviewer in a container: read
the prepared diff first, because `git diff` is declined there.

### Approval modes

Within that policy, Claude and Codex sessions also carry a per-session
approval mode chosen from the compose bar. The modes are each SDK's own
(`NATIVE_AGENT_APPROVAL_MODES` in `packages/protocol/src/native-agent.ts`), and
each is placed on a provider-neutral `kind` (`ask`, `auto-edits`,
`auto-review`, `auto-approve`) that the renderer uses for its icon.

| Adapter | Modes | Applied as |
| --- | --- | --- |
| Claude | `default`, `acceptEdits`, `auto`, `bypassPermissions` | the turn's `permissionMode`; plan turns carry it as `approvalMode` for after the plan is accepted |
| Codex | `untrusted`, `on-request`, `auto-review`, `never` | `turn/start` `approvalPolicy` and `approvalsReviewer`; `auto-review` is `on-request` with the `auto_review` reviewer |

The policy stays the ceiling. `deny` offers no modes, `ask` leaves only the
`ask` modes selectable, and both bridges cap a request the same way. A session
that never picks a mode runs in the one its policy implied before modes
existed (`bypassPermissions` / `never` under `auto-approve`). The selection
lives in the session's durable `controls.approvalMode`, the launcher can set it
for the session its first prompt creates, and every prompt resolves it against
the policy at send time.

Two consequences are deliberate. A Claude mode that asks narrows the CLI's
allow list to reading tools, which is part of the launch boundary, so crossing
between asking and non-asking modes needs a new CLI and is refused while
background work holds the current one. Codex `on-request` and `auto-review` only
ask when the agent leaves its sandbox, so on an unsandboxed host they narrow
`danger-full-access` to `workspace-write`; a container keeps its own boundary.
There, under `auto-approve`, `on-request` therefore never asks and
`auto-review` never consults its reviewer, and the composer says so
(`nativeAgentApprovalModes` with the policy's `sandbox`) rather than mapping
the pick to `untrusted`; under `ask` the bridge already runs `on-request` as
`untrusted`.

Claude's `auto` mode asks its own classifier about each action. Where that
check cannot run (for example behind a gateway that drops it), the bridge
sets `askWhenAutoModeCannotCheck`, so the CLI hands the call to `canUseTool`
marked `autoModeUnchecked` instead of refusing it and ending the turn with an
error (Agent SDK 0.3.337 and later). Such a call is always parked for a
person, even with approvals off, as a card that offers no remembered rule and
says auto mode could not check it; a `deny` policy still refuses it.

No bridge reads the old per-bridge policy environment variables
(`CURSOR_BRIDGE_SANDBOX`, `PI_BRIDGE_REQUIRE_APPROVAL` and the rest); the
backend policy is the only source.

### Plan mode and unattended turns

No Build turn may end in a plan nobody is there to approve, so who sent the turn
decides whether its agent may switch itself to plan mode. `turnPreventsPlanMode`
(`packages/protocol/src/environment-interaction.ts`) is the one rule:

| Environment | A turn a person sent | Any other turn |
| --- | --- | --- |
| Task | guarded | guarded |
| Interactive | may plan | may plan |
| No kind: a pipeline's, one made by the CLI without a kind, or an older one | may plan | guarded |

"Any other turn" is one from a coordinator, a schedule, a workflow, another
agent's mail, a goal's next step or the public CLI. `withPlanModeGuard`
(`native-agent/plan-mode-guard.ts`) applies the rule once, where every native
prompt is dispatched, and adds `preventPlanMode` to the turn. It counts a turn
as a person's only when it is marked as one: `userInteraction` for the composer,
and `fromPerson` in the queue, which becomes `queuedByPerson`. Messages the app
queues, page notes, decisions on a card and mail the user wrote count too. A new
path that sends a person's own words must set a mark, or its turn is guarded.

- **Turns asked to plan are not guarded**: `mode: "plan"`, a person's turn in a
  tab they set to Plan, and `/plan` outside a Task environment. A coordinator's
  `/plan` worker command is refused in a Task.
- **A saved Plan is the person's.** A guarded turn nobody sent that names no
  mode, such as mail, runs in Build in a tab a person set to Plan
  (`turnExecutionMode`, asked under the session's lease). The saved choice stays
  for their own next prompt. A goal's steps keep the mode the goal was started in
  ([goals.md](goals.md)).
- **A follow-up nobody typed keeps the guard of the turn it continues.** The
  guard is saved with the parked dispatch, the turn's record and a prompt held
  for a sign-in. Resends after a usage limit or a sign-in, recovery of a turn
  that stopped and Retry read it from there, as they read who sent the turn.
  Retry of a guarded Build turn is a guarded Build turn even when the tab now
  shows Plan. A turn the agent starts when its background work ends runs under
  the guard of the turn before it.
- **A steer follows the turn it joins**, so an automated message may not join one
  that lacks its guard. A queued message that would be guarded on its own turn is
  refused as a steer into an unguarded turn and waits for its own
  (`reservePromptQueueSteer`). A steer the public CLI sends is marked
  `automated`; if it misses its turn, the new or queued turn it becomes is
  guarded. Mail steered into a person's running turn is the exception: it
  follows that turn.
- **A guarded prompt that names no mode is a Build turn.** The bridges put a tab
  whose agent had switched itself to plan mode back in Build first.
- **Build-pipeline, Resolve and review turns** that change files ask for the
  guard themselves, in every kind of environment.
- **Terminal and tmux tabs** take the rule when their CLI starts, so it depends
  on who opened the tab. A tab a coordinator opened, and a startup launch with a
  prompt, are guarded outside Interactive environments. A tmux tab saves that
  (`preventPlanMode` on the tab), so a restart keeps it. When the saved layout
  cannot be read, the tab starts guarded outside an Interactive environment.
- **Mail into a tmux tab a person opened is guarded for its own turn**
  (`tmux/plan-mode.ts`). The backend writes a file before it types the mail, and
  the tab's hook script refuses `EnterPlanMode` from that prompt until the next
  one a person sends. Mail is the only automated work such a tab takes. If the
  person has the tab in Plan, the mail is held with the reason `plan-mode` until
  they leave Plan. A Claude that was already running when Orkestrator was updated
  to a version with this hook gets it at its next start.

Only the agent's own switch is stopped, and each agent stops it in its own way:

| Agent | How its own switch is stopped |
| --- | --- |
| Claude, native tab | the bridge refuses `EnterPlanMode` and tells the agent to carry on |
| Claude, terminal and tmux tabs | the CLI starts with `--disallowedTools=EnterPlanMode`, for the life of the tab. In a tmux tab a person opened, a hook refuses the tool on the turn that automated mail starts |
| Cursor | the conversation is resumed without the SDK's `switchMode` tool, because the SDK approves that request itself and reports nothing. The toolset is fixed when the SDK agent is attached, so a turn whose guard differs from the attached agent's detaches and resumes it first. A person's Plan is the send's `mode`, not this tool |
| Grok | the bridge refuses the permission request for `enter_plan_mode` (or a `switch_mode` call while the session is not planning) before any approval branch, since `auto-approve` would grant it. If the turn ends on that refusal, it continues in Build with `PLAN_MODE_REFUSAL_CONTINUATION`. If Grok enters plan mode without asking, its `exit_plan_mode` request is approved at once, so no plan waits |
| Codex | nothing to stop: only the client sets its collaboration mode |
| Pi | has no plan mode |
| OpenCode, Antigravity | no guard of their own. OpenCode runs a Build turn with its build agent; Antigravity gets the ACP rule in the Grok row only if it asks permission to switch. Neither shows a waiting plan Orkestrator could accept |

How a coordinator reads and answers a plan in an Interactive environment, and
which agents support it, is in
[coordinator.md](coordinator.md#reading-and-answering-a-workers-plan).

### Interaction deadlines and pausing

Every question, approval and elicitation a bridge parks has a deadline after
which it is denied, cancelled or declined, never approved. The countdown on its
card can be paused: clicking the timer holds the deadline where it is enforced
and clicking again restarts a fresh window.

- Bridge timers are `InteractionDeadline`s
  (`packages/protocol/src/agent-interaction-deadline.ts`). A pause re-arms one
  at `AGENT_INTERACTION_HOLD_CEILING_MS` (24 h) or the provider's sooner limit,
  so an unanswered request still ends. Bridges publish `hold`
  (`AgentInteractionHold`) beside `expiresAt` and serve
  `POST /session/:id/{family}/:requestId/hold`; the backend reaches it through
  `holdInteraction` and the `hold_native_agent_interaction` command. A bridge
  that publishes no `hold` is shown as `bridge-outdated`.
- Provider limits: Grok stops its turn clock while a request is held (see
  `bridges/acp-bridge/AGENTS.md`, "Parked request deadlines") but honours an
  `ask_user_question` timeout the user configured; Pi pauses until its turn
  budget; a Codex question with `autoResolutionMs` until then; MCP prompts
  pause but warn that their server may stop waiting first. OpenCode publishes
  no deadline, so there is nothing to pause; its requests wait until they are
  answered, and aborting the turn or closing the tab rejects what is still
  pending (`rejectPendingRequests` in `opencode2/provider.ts`).
  No backend timer stands in for one, by choice: the backend enforces no
  deadline for any provider, an unattended OpenCode session never waits (its
  policy answers at once), and an interactive card waits only while its user
  can see it, so a timer would add pause and hold state for no fail-closed gain.
- The HTTP bridge adapter refuses `approve-for-session` on a card that offers
  no session grant (`approveForSessionLabel`), before anything reaches the
  bridge: Pi and the ACP bridges would answer it as a denial.
- Claude in tmux mode pauses through its hook script: the blocking hooks run
  as `hook.sh <Kind> hold-v1` with a 48 h hook `timeout`, and the script's wait
  loop consumes a hold request file and rewrites its timing file
  (`tmux/hooks.ts`, command `claude_tmux_hold_hook`). A hook without
  `hold-v1` (an older install, or a CLI started before the upgrade) keeps an
  unpausable countdown (`hook-outdated`).
- The public CLI lists `hold` and pauses or resumes a countdown
  (`session interactions hold`, action `session.interaction.hold`; see
  [public-cli.md](public-cli.md)).

Claude AskUserQuestion option previews are requested as Markdown
(`toolConfig.askUserQuestion.previewFormat`) and shown verbatim in a monospace
block on the question card (`AgentInteractionOption.preview`, bounded per
option and per request). Codex questions reach the card because interactive
threads turn on `default_mode_request_user_input`; pipeline threads keep
Codex's Default-mode refusal. Codex 0.164.0 and 0.166.0 send such a question
with `isBlocking: false` and no `autoResolutionMs`, yet the core waits for the
answer with no timeout of its own: the flag only lets a client auto-resolve it
(Codex's TUI sends an empty answer after two minutes). The bridge therefore
publishes every parked question as blocking, so the session shows as waiting,
and keeps the wire flag for the deadline: a Default-mode question gets the
bounded, pausable deadline, whose expiry cancels with the same empty answer.
That deadline is Orkestrator's own `AGENT_INTERACTION_DEFAULT_TIMEOUT_MS`
(5 minutes from `requestedAt`), and a pause moves it to the 24-hour hold
ceiling. On 2026-11-06 a paused question outlived it by 10.5 minutes against
the real 0.166.0 app-server and was still answered, while an unpaused control
expired at five minutes (`live-request-user-input.test.ts`,
`RUN_LIVE_CODEX_QUESTION_DEADLINES=1`). The default suite covers the same
scenario on a manual clock against the bridge's fake app-server
(`fake-question-deadline.test.ts`). The backend also reads a question from an
older bridge that still says `false` as blocking (`mapCodexInteraction`).

## Cursor Agent

**Bridge:** `bridges/cursor-bridge/` · **Transport:** Cursor TypeScript SDK in process

Cursor sessions are SDK-only. The bridge owns one `SDKAgent` per attached
session and translates `InteractionUpdate` events into the shared transcript
shape. Cursor has no managed CLI, terminal mode, or ACP fallback. Local and
container sessions use the same bridge and HTTP routes.

Cursor receives project-resource, sandbox and tool restrictions from the
backend-owned execution policy. Its SDK and native runtime closure are vendored
into the packaged bridge; see `docs/development/upgrade-agents.md` for the build and upgrade
checks.

On the host the backend exports `ORKESTRATOR_AGENT_MCP_URL` and
`ORKESTRATOR_AGENT_MCP_TOKEN` on the bridge process; container Cursor bridges
get no process-level connection and rely on the per-tab `agentMcp` sent on
create/prompt/attach, which wins over the process env either way. `src/mcp.ts`
turns it into `AgentOptions.mcpServers.orkestrator` (HTTP, bearer header); the
token is never persisted. When the container cannot reach that URL, the
Cursor SDK only reports "Tool call ended without a result"; see
[agent tools reachability](container-lifecycle.md#agent-tools-reachability-containershost-reachabilityts)
for the checks that surface the cause. Project `.cursor/mcp.json` is read only when the execution
policy opts into project settings (containers). Native Cursor mail is on:
`agentMailCapabilities("agent-native", "cursor")` is
`{canPull,canSend,canInject}=true`.

Durability and bounds:

- **Mandatory publication.** `persistBarrier()` (`src/persistence.ts`) must
  write the state file before a prompt or steer reaches the SDK. It also runs
  before create, resume and an identity-changing attach are acknowledged. It
  rejects when nothing was written; it never resolves on a swallowed failure.
- **Oversized state.** When the whole state file would exceed its cap, the
  oldest-touched persisted transcript copies are shed. Session identities,
  journals and (bounded) structured results are never shed, and a snapshot
  that still does not fit is refused with a typed error.
- **Unknown dispatch outcome.** A `send` that rejects after it was called is
  kept as ambiguous evidence and answered 502 `dispatch-outcome-unknown`. The
  backend parks it with retry-under-the-same-id and discard controls.
- **Steer history.** It is bounded at 256 records and 512 KiB. A steer that
  does not fit, or whose prepared record could not be written, is refused with
  429 `{ outcome: "rejected", reason }` before anything is sent. A retry whose
  record was evicted against a fenced run answers `unknown`, never
  non-delivery. Saturation appears as `steer` in `/runtime-health` and as a
  card in the runtime panel.

## Grok Build

**Bridge:** `bridges/acp-bridge/` · **Transport:** ACP JSON-RPC over stdio

The bridge spawns the `grok` CLI and speaks the Agent Client Protocol over its
stdio. One bridge process serves the environment and spawns one CLI child per
session, lazily re-attaching through `ensureSessionProcess` when needed. It
launches Grok as `agent [--model M] [--reasoning-effort E] stdio`, adding
`--always-approve` only when the execution policy selects automatic approval.
That argv comes from an `AcpProviderConfig` record
(`acp-provider-config.ts`): the backend launcher builds the Grok record and
passes it as `ACP_PROVIDER_CONFIG`, and the bridge falls back to its built-in
Grok record only when `ACP_PROVIDER` is unset or `grok`. The record also names
the provider's mode map and its vendor extension, model-update and
session-update methods, so a second ACP agent is a record plus a platform id.
Whatever the record says, every Grok child also gets `POLICY_ENV`:
`GROK_WORKTREE_INHERITS_MAIN_APPROVALS=false`, so the main checkout's saved
"always allow" answers do not skip a permission request, and
`GROK_STORAGE_MODE=local`, so its sessions stay on disk rather than syncing to
code.grok.com (what was and was not verified is in
`docs/development/upgrade-agents.md`, Grok).
Grok 1.0.52 still sent `session/request_permission` over ACP before every
edit, command, fetch and MCP call under that flag (not rechecked at the
1.0.67 or 1.0.70 pins), so the bridge answers those
with the allow option while the policy is `auto-approve`. It never does so for
a kind the policy denies (`edit`/`delete`/`move` against a file-write denial,
`execute` against a shell denial, `fetch` against a network denial); those
still wait for a person.

Because these are command-line flags rather than a typed SDK, **the argv is a
versioned contract that nothing in CI can check** — the bridge's own tests run
against a fake agent that accepts anything, so a renamed upstream flag leaves the
suite green and breaks every session at runtime. `docs/development/upgrade-agents.md` has the
manual verification steps to run after a version bump.

Protocol handling lives in `index.ts`. The bridge sends `initialize`,
`session/new`, `session/load`, `session/list`, and `session/prompt`, and
notifies `session/cancel`. `session/new` and `session/load` pass
`configuredAcpMcpServers(state.agentMcp)`, which injects the Orkestrator
HTTP MCP server from a per-tab `agentMcp` body or, as fallback, the same
process env the other bridges receive. The initialize handshake's
`_meta.mcpServers` is ignored because it is empty before the agent loads
that list. Native Grok mail is on:
`agentMailCapabilities("agent-native", "grok")` is
`{canPull,canSend,canInject}=true`. A rotated tab token closes that
session's CLI child and reloads it; it is never written into process env.

`initialize` requires the SDK's `PROTOCOL_VERSION` (1 at
`@agentclientprotocol/sdk` 2.1.0). An agent that negotiates any other version
is terminated and the session fails with a message naming both versions; the
bridge does not try to speak a version it was not built against. The bridge
advertises `fs.readTextFile`, and `fs.writeTextFile` and `terminal` only when
the child's policy permits them (`acpClientMethodGrant` in `acp-policy.ts`): a
`file.write`/`file.patch` denial withholds writes, a `shell`/`shell.mutate`
denial withholds terminals, and `approvals: "deny"` (which includes every
read-only turn and coordinator) withholds both. It reads the agent's `promptCapabilities` to decide what the
prompt route may send; `undeclaredPromptCapabilities()` can credit a provider
known to understate one. That table is empty today: Grok 1.0.52 answered
`image: false` while reading inline image blocks, and 1.0.67 and 1.0.70
declare `image: true` themselves.

Inbound, it handles `session/update` notifications
(`agent_message_chunk`, `tool_call`, `tool_call_update`,
`available_commands_update`, `model_changed`, and friends) and these requests:

- `session/request_permission`, through the approval flow;
- Grok's `x.ai/exit_plan_mode` and `x.ai/ask_user_question` reverse requests
  (with or without the leading `_`), parked as plan-approval and question
  interactions and answered from the HTTP interaction endpoints;
- the ACP client methods `fs/read_text_file`, `fs/write_text_file` and
  `terminal/*` (`acp-client-methods.ts`). File access is confined to the
  session workspace and bounded in size; terminals are bounded in number and
  output, and run without blocking the stdout read loop. A write or terminal
  call the child was not advertised is refused with `-32601` before anything
  runs (security report M13), and a terminal's environment, like the agent's
  own (`providerEnv`), omits the bridge token and the agent MCP credential;
- vendor model updates sent as requests, and the record's
  `acknowledgedExtensionMethods`, answered with `{}`.

Any *other* inbound request is refused with JSON-RPC `-32601` rather than
silently acknowledged — acknowledging a capability the bridge does not have
would be a lie the agent then acts on. Vendor notifications it does not model
are ignored, which costs nothing because notifications expect no reply.

Agent stderr is drained but never logged: it may contain prompts or file
contents. Vendor wire formats stay inside the adapter — `session-config.ts`
converts them to the shared `NativeAgentComposerState` that HTTP clients see.

Tab close (`POST /session/:id/close`, `acp-session-close.ts`) runs one
operation per session id; a second close joins it. It fences the
session first (`closing`: prompt, attach, config, resume, create-by-key and
approval/interaction answers get 409 `Session is closing`; reads, cancel and
close still work), denies every parked permission, question and plan approval
with its cancel outcome, and sends `session/cancel` to a running turn. It then
waits for an in-flight attach (`ACP_CLOSE_ATTACH_WAIT_MS`, 5 s) and for the
cancelled `session/prompt` to answer (`ACP_CLOSE_CANCEL_WAIT_MS`, 2 s; after
that it carries on), terminates every child, writes the state file without
the session, and only then drops the registry entry. The session stays
registered throughout, so a retry never sees an early `missing`: an attach
that outlasts its wait, a child that does not exit, or a failed state write
answers 503 pending and leaves the session fenced until a retry completes.
`closing` is not persisted, so a bridge restart restores the session unfenced
and the backend's retry closes it. Before terminating the child, a session
whose agent advertised `sessionCapabilities.close` is sent ACP `session/close`
(best effort, bounded by `ACP_CLOSE_SESSION_WAIT_MS`). The spec makes that
cancel-and-release, not delete; the bridge never sends `session/delete`, and
Grok CLI 1.0.52 kept the conversation listed and loadable after it (not
rechecked at 1.0.67 or 1.0.70). Close
drops the bridge's own journal and usage for the session and leaves Grok's
store untouched, so `/session/list` + `session/load` reopen the conversation.

## Antigravity

**Bridge:** `bridges/acp-bridge/` (shared with Grok, a separate process) ·
**Transport:** ACP JSON-RPC over stdio · **Runtime:** Google's `agy` CLI,
pinned at 1.6.1

Antigravity is Google's agent CLI. It ships an official ACP server
(`agy acp`), so Orkestrator runs it on the ACP bridge Grok already uses
rather than on a bridge of its own: the bridge build is shared, while every
environment gets a separate Antigravity bridge process with its own port,
PID record, token and state directory
(`acp-bridge-state/<environment>/antigravity`). Grok and Antigravity can run
in one environment at once without sharing anything.

### Launch

All three launch paths build the bridge's launcher record from one place,
`apps/backend/src/core/acp-provider-launch.ts`: the host bridge
(`commands/servers.ts`), the cold model-catalogue probe
(`host-model-catalog/refresh.ts`) and the container launch
(`commands/registry-servers.ts`). Each bridge is started with a
`--provider=<kind>` argument the bridge ignores, so the orphan reaper can tell
a Grok bridge from an Antigravity one (`commandMatchesRecordedServer`); the
process-field routing (`localServerFields`) is exhaustive, so a new kind
cannot fall through to another provider's port.

The record runs `agy acp --process-per-session` with no model or effort flags
(both are session config options). `--process-per-session` serves each session
from its own worker and is what makes agy advertise `mcpCapabilities.http`;
without it 1.5.12's `initialize` has no MCP capability at all, and
Orkestrator's per-tab HTTP MCP connection could not be handed to
`session/new` (1.5.26 added HTTP MCP to the default mode too; the bridge
keeps the flag). Since 1.5.26 agy also loads a client's MCP tools lazily,
behind a `call_mcp_tool` wrapper, so every session request the bridge sends
(`session/new`, `load`, `resume` and `fork`) names its MCP servers in
`_meta.antigravity.eagerMcpServers` (`withAntigravityEagerMcpServers`,
`antigravity-acp.ts`), merged beside `systemPrompt.append`, so the Orkestrator
tools are offered from the first prompt. Every child gets `AGY_CLI_DISABLE_AUTO_UPDATE=1`
(`POLICY_ENV`), so the managed, hash-verified binary is never replaced in
place. The binary is the `antigravity` toolchain entry, Google's official
GitHub release with the documented `agy` command name as an activation alias;
the container image installs the same release, but containers do not run it
yet (below).

### Handshake and sign-in

`clientInfo` carries the real Orkestrator version (`ORKESTRATOR_VERSION`) for
every ACP provider. The bridge withholds `fs/writeTextFile` and `terminal/*`
from Antigravity whatever the policy allows (`ACP_CLIENT_METHOD_CEILINGS` in
`acp-policy.ts`): advertising client writes makes agy replace its own diff
edits with whole-file client writes. File reads stay confined to the
workspace as for Grok. Withholding the two methods is not a sandbox: agy's
own edit and command tools still run, behind its permission requests.

agy's Google login lives in the OS keyring (a file,
`~/.gemini/antigravity-cli/antigravity-oauth-token`, only without one), so a
login cannot be checked from files. The bridge does not call `authenticate`
for it, because with no login agy 1.5.12 starts an interactive browser
sign-in and waits (`-32603 No browser is available` on a machine without a
display). A session request without a login fails at once with
`-32000 Authentication required`; the bridge turns that, an abandoned
sign-in, or the login banner agy may print outside JSON-RPC into a
`CredentialError`, records it for `/status` readiness for a minute
(`acp-credentials.ts`), and gives a create the same deferred session Grok's
file check produces. Settings → Antigravity runs `login --no-browser` on the
selected machine and takes the code from the client’s browser. The
next attach or prompt asks agy again. `authenticate` is sent only when the
backend names a method in `ORKESTRATOR_ANTIGRAVITY_AUTH_METHOD` (an API key or
Agent Platform login), bounded at 20 seconds. Settings asks the CLI for `login --status` first.
When that is unavailable it checks active local bridges for a recent ACP
session or authentication response. A token file alone leaves status unknown.

### Sessions

New sessions use `session/new`. A session the bridge still holds a transcript
for reattaches with `session/resume` (advertised by 1.5.12), so nothing is
replayed or duplicated (`prefersSessionResume`); an empty transcript still
hydrates through `session/load`. Session instructions travel in agy's own
carrier, `_meta.antigravity.systemPrompt.append`, on new, load and resume, and
the standard `systemPrompt` wins if agy ever advertises it, so they never
arrive twice. Close is the shared ACP close: native `session/close` when
advertised, never a delete.

### Questions, approvals and modes

agy asks fixed-choice questions through `session/request_permission` with a
tool-call id beginning `interaction_`. The bridge recognises them before any
approval branch runs (`parkAntigravityQuestion` in `acp-session.ts`), so
neither auto-approval nor a deny policy answers for the person: the request is
a single-choice question card with no free text, answered once with the exact
native option id, and cancelled on Stop, close, expiry, a malformed request or
a child exit. Ordinary permission requests go through the shared approval flow
and Orkestrator's own permission rules; agy's `allow_always` is never sent.
Native modes that are approval policies (`auto`, `accept-edits`) are left out
of the composer's Build/Plan modes (`session-config.ts`).

Since 1.5.23 agy also asks through standard ACP `elicitation/create`, which
the bridge offers (form and url) and shows as the shared MCP form and link
cards; a timeout, disconnect or closing session cancels, and a form the card
cannot collect is declined so agy asks in chat. agy's `ask_question` form is
collected: numbered questions `qN`, each a labelled `oneOf` single choice or an
array of labelled `anyOf` options (multi-select), with an optional plain-text
`qN_other` for an "Other" answer. The card shows the questions together,
ordered by number (`q2` before `q10`), with each plain-text Other field inside its
question, and answers with agy's own field names and option `const`s, the Other
text as its own `qN_other` value and empty optional selections left out.
Required arrays accept an empty selection when their bounds permit it. Secret
Other fields use the password control and are discarded when leaving the tab.
Grok and Claude continue to admit scalar fields and string enums in schema order.
An `edit_file` with several
edits asks permission with one diff per hunk, and each diff is its own entry
on the approval card.

### Fork and sub-agents

agy 1.5.23 advertises `sessionCapabilities.fork`, so the bridge forks through
standard `session/fork` (Grok keeps `_x.ai/session/fork`). Standard fork
copies the whole conversation, so a fork at any message before the latest
turn is refused (422). `/status` reports the child's advertised fork
capability; when it is `false` the backend narrows the tab with
`capabilityLimits.withoutFork`, so an agent that does not advertise it is not
offered Fork. Stable ACP `subagent_update`s become sub-agent cards and
background tasks (kind `agent`), stoppable while they run when agy granted
cancel; the 1.5.23 and 1.5.29 binaries name none of the stable sub-agent,
plan-removal or compaction updates, so these wait on a release that sends
them. 1.5.28 added per-turn forks (`_meta.jetbrains.air.fork.messageId` on
`session/fork`), which the bridge does not use yet.

### Tool calls

Two of agy's tool-call quirks are normalized in the shared ACP bridge, keyed
on the provider id, so every other ACP agent's calls render exactly as before.
The helpers live in `antigravity-acp.ts`; `acp-tools.ts` applies them.

- **Failed commands.** agy reports a `run_command` call as ACP `completed`
  even when the shell exited non-zero; only `rawOutput.exitCode` (or
  `exit_code`) says so. After a frame's fields are merged into the call, a
  finished `execute` call with a non-zero code is rendered as a failed card
  whose error is `Command exited with code N`, with the command's output kept
  beside it. The bridge keeps the wire status, so a later frame re-derives
  the card instead of inheriting it. The derived exit code survives source
  reconstruction from the saved card. A zero or missing code, a call still
  running and any other kind of tool keep their own state. Only the card
  fails: the turn ends however the agent ends it, so an agent that fixes the
  problem still finishes successfully.
- **Checklist.** agy never sends ACP `plan`; its checklist is a native tool
  call titled `Run update_steps` (kind `other` or none) with the list in
  `rawInput.steps` (`title`, `status`). Each frame of such a call that carries
  steps goes through the same plan reducer as ACP `plan`
  (`applyAntigravityUpdateSteps`), so the turn's one plan card updates in
  place, with agy's `done` shown as `completed`. The bridge remembers a
  fixed-size digest of the call ID and its owning turn, up to 128 calls per
  session. Late step updates revise the owning turn's retained plan when its
  turn boundary is still known. ID-only tails add nothing. A new tool call
  can claim the same ID. Ordinary ACP `plan` updates keep their own route.

The fixtures are `bridges/acp-bridge/src/testing/antigravity-replay/`, driven
live, across a restart and through `session/load` replay by
`acp-antigravity-normalization.test.ts`.

### Antigravity skills on the Skills page

Settings → Capabilities → Installed on this machine lists Antigravity's
user-level skills read-only, beside the other providers
(`rootSpecsFor` in `apps/backend/src/core/agent-skills.ts`). Two roots, highest
precedence first:

- `~/.gemini/config/skills`, agy's global configuration (scope `user`, shown
  as Personal);
- `~/.agents/skills`, the cross-tool shared root, read by agy since 1.5.16
  (scope `shared`). On a name both hold, the `~/.gemini` copy loads and the
  shared one is marked shadowed.

The roots come from the 1.5.23 binary's own customization guide (its
strings in the pinned 1.6.1 are unchanged) and
changelog, not from an observed agy listing: agy cannot list its skills
without a login (`agy -p /skills` waits for one and there is no `skills`
subcommand). Each root is read one level deep, as agy reads only the skill
folders directly inside a skills directory. `~/.gemini/skills` and
`~/.agent/skills` are not agy user roots and are not listed: `.agents/`,
`.agent/`, `_agents/` and `_agent/` are workspace directories, which agy
walks from the working directory up to the repository root, and like every
provider's project skills they stay off this page, which has no project.
Also left out, because their enablement and path rules are not qualified:
skills from agy plugins (`~/.gemini/config/plugins/<name>/skills`), extra
directories named in `~/.gemini/config/skills.json`, and the built-in skills
agy mounts itself.

Discovery and preview are read-only and require Linux or macOS. Other hosts
report one provider-level error. Preview checks the normalized request path
against the two roots. Both discovery and preview resolve and pin each root
before validating any skill, so a stable symlinked ancestor (such as
`~/.agents` linked into a dotfiles checkout) works. A skill's resolved target
must be inside one of those roots. Each component is opened relative to a
pinned directory with no-follow checks, and reads require a regular file with
one hard link. Symbolic links can point within or between the documented roots.
The page has no Plugins
view for Antigravity, and `list_agent_plugins` and the environment skill
commands refuse it (`asAgentExtensionProvider`): its plugins are not
discovered, and environments do not run it. `~/.agents/skills` is not staged
into containers for it (`SHARED_SKILL_READERS`) for the same reason.

### What is not offered yet

These are explicit gates, not omissions; each needs live qualification first:

- **Containers.** `start_antigravity_server` refuses with a reason: the login
  is in the host keyring and no container sign-in route has been qualified.
- **Pipelines and Multi Review.** `PIPELINE_UNQUALIFIED_AGENTS` keeps
  Antigravity out of every pipeline step and reviewer, in the launchers and in
  the backend's start paths; its workflow-result tool delivery is not in
  `QUALIFIED_WORKFLOW_RESULT_TOOL_PROVIDERS`.
- **Coordinators, graphs, goals, suborks, mail, public CLI completion.** The
  coordinator table marks it `unavailable`; enforcement tiers are `advisory`;
  goals, suborks and native mail are off; public-CLI completion is
  `unqualified`.
- **Steer.** A follow-up waits in the queue; agy steers with a second
  `session/prompt`, which is not qualified. Fork and standard elicitation are
  offered since 1.5.23 (above) but are proved only against a fake agent; the
  signed-in check is [8320](../todo/agent-engines/8320-antigravity-live-qualification.md).
- **Native configuration.** Rules, plugins and agy's own MCP file are
  neither discovered nor edited, and skills are only listed, read-only
  ([above](#antigravity-skills-on-the-skills-page)); Orkestrator's tools reach
  it over the injected per-tab MCP connection.

## Pi

**Bridge:** `bridges/pi-bridge/` · **Transport:** HTTP (Node `http`)

Pi is the second SDK-in-process bridge, after Claude. It wraps
`@earendil-works/pi-coding-agent` and serves the same REST surface as every
other bridge: `POST /session/create`, `POST /session/:id/prompt`,
`GET /session/:id/messages`, `GET /session/:id/activity`, and the rest.
`src/translate.ts` is the compatibility surface — it turns Pi's
`AgentSessionEvent` stream into Orkestrator's `BridgeMessage`/`BridgeMessagePart`
model, and it is the file to review on every SDK bump.

What makes Pi structurally different from the other five is that it is a
*harness*, not a vendor. It fronts around fifteen model providers using the
user's own credentials, so:

- **A model is a pair.** `provider` plus `modelId`, encoded flat as
  `provider/modelId` and split on the first slash only, because an OpenRouter
  id carries its own slashes. Identical to OpenCode's encoding, deliberately.
- **A fresh session starts on Pi's saved default model** (`defaultProvider`/
  `defaultModel` in `settings.json`, what `/model` writes) when a signed-in
  provider serves it, the way `pi` itself starts, and only then on the
  catalogue's first model. A login can refuse a model its provider lists, so
  the first model is a last resort, and a ChatGPT subscription login (under
  `openai`, or the legacy `openai-codex`) whose catalogue starts the list
  starts instead on the newest model in pi-ai's ChatGPT-backend catalogue
  (`chatGptLoginModelIds` in `bridges/pi-bridge/src/models.ts`). An
  agent-test profile also receives the host's saved default, which it uses
  when its own settings name no default that a signed-in provider serves.
  `/global/models` marks the first available saved or profile default
  `sessionDefault` (`markSessionDefault` in `models.ts`; global settings only,
  as no session asks), and every launch default that has no saved model (Multi
  Review rows, the launch dialogs' `firstModelFor`, all through
  `resolveLaunchSelection` in `packages/protocol/src/launch-selection.ts`) picks
  the marked row. A catalogue that marks no connected row leaves the model
  `default` rather than pinning its first row, so a review row runs where a tab
  would; the launch dialogs offer that choice as a "Pi default" row.
- **"Signed in" is per provider.** `GET /global/auth` reports each provider's
  status. Settings runs a separate `--settings-login` bridge child for a
  single SDK provider, supporting device codes, paste-back, API keys and
  logout. Keys are stored as Pi literals (escaped so Pi never runs or expands
  them), key setups that need more than one value stay in a terminal, and a
  cancel stops the child cooperatively so a store write is never cut off. A Pi terminal can still use `/login`. Containers get the usual
  restricted copy of provider inputs.
- **Reasoning is Pi's thinking level** — the same off/minimal/low/medium/high/
  xhigh/max ladder `/thinking` sets, mapped onto the reasoning axis the Codex
  picker already uses, so an application-level effort default carries across
  without translation. Which levels a given model offers comes from Pi's own
  `getSupportedThinkingLevels`, because the rule has a corner: `xhigh` and `max`
  require an explicit `thinkingLevelMap` entry where every other level is
  included unless mapped to `null`. The default for a fresh session is resolved
  Pi's way too — per-model setting, then global default, then `medium` — off the
  same `settings.json` the CLI writes, so a level chosen in a terminal tab is
  the one the picker opens on. Pi clamps a level the model cannot honour, and
  `thinking_level_changed` carries the effective value back into the composer;
  without that the control would keep showing a selection the run is not using,
  and a clamped turn gives no other signal because it simply succeeds.

  There is no speed axis and no plan/build mode: "primitives, not features" is
  Pi's stated design, and both are things an extension adds rather than things
  the harness has.

The conversation is Pi's, not the bridge's. Pi persists each session to its own
JSONL file and resumes from it, so the bridge holds only the *rendered*
transcript, the composer selection and the prompt journal. An idle detach, a
bridge restart and a crashed process all recover by reopening that file, and
losing the bridge's own state costs a transcript rather than a conversation.
That also gives fork a real implementation: Pi's `AgentSessionRuntime.fork`
(over `createBranchedSession`) writes a new file holding the path to the chosen
entry and runs the extension hooks a fork fires, so a fork is an independent
conversation rather than a copy of what was on screen.

Pi ships no permission system, so its adapter implements the execution policy's
approval mode on the SDK `tool_call` extension hook. Timeout, disconnect,
session close and a malformed answer all deny, and a turn that ends with a call
still parked denies it rather than leaving the turn awaiting a promise nobody
will settle. The same policy controls project-local `.pi/` extensions, skills
and prompt templates through Pi's resource loader and project-trust callback.
A coordinator process also loads skills, the user's and the checkout's, with
the project still untrusted and extensions off (`piResourceLoaderPolicy`).

A prompt owns a claim from the moment its request is admitted. A cancel that
arrives before Pi has produced a cancel handle is parked against that claim and
answered 202 `{ cancelled: false, pending: true }`. It is honoured at the next
preparation boundary without calling Pi, or through `session.abort()` once Pi
is starting the turn. Startup is bounded by `PI_BRIDGE_STARTUP_TIMEOUT_MS`. The
session reports running on every read route while a claim exists.

Pi's SDK sessions load no MCP client; only Pi's CLI loads its built-in `mcp`
extension, which is what a Pi terminal tab uses. The bridge owns one (`bridges/pi-bridge/src/mcp.ts`)
and loads it through `extensionFactories` next to the approval gate: Orkestrator
from env / per-tab `agentMcp` (reserved name, HTTP only), user servers from
`~/.pi/agent/mcp.json`, and project `.pi/mcp.json` only when
`policy.projectResources` is on. Orkestrator tools keep their Agent MCP names;
user/project tools are prefixed `mcp_<server>_<tool>`. `GET /session/:id/mcp`
returns the live inventory. Native Pi mail flags are on; terminal `pi` stays
off. A failed MCP connect is a notice, not a failed attach.

The SDK and the `pi` binary a terminal tab runs are the same program published
two ways, so they are pinned to one version and `tests/unit/version-drift.test.ts`
enforces that the bridge's dependencies, `PINNED_TOOLCHAIN_VERSIONS.pi` and the
Dockerfile's `PI_CLI_VERSION` all agree.

## Workflow results through tool calls

Backend-owned workflows — feature planning, build pipeline stages, review
fan-out and multi-review — need a structured result from the
model. Two transports exist, and each attempt records which one it was admitted
under so old records stay readable.

**Tool mode (`tool-v1`).** The backend prepares a durable result slot, mints an
attempt-scoped MCP capability, and attaches it to that one turn. The agent tool
server publishes three tools for that capability: one typed submission tool for
the attempt's result kind, `validate_workflow_result` and
`get_workflow_result_status`. A live Multi Review reviewer's attempt also gets
`report_finding` (see "Provisional findings" below). No Kanban or mail tool is
reachable through it, so a subagent cannot inherit anything broader. The one
addition is a separate, artifact-only `orkestrator-artifacts` server bound to
the turn's transcript-artifact grant (never to this capability), so workflow
agents can publish artifacts into their own transcript; see
[rich-transcripts.md](rich-transcripts.md#workflow-transcripts). The turn carries no provider final-output schema, and the prompt states
that the tool instruction supersedes any earlier "final JSON only" guidance.

**One submission call, with its schema up front.** Consolidation agents used
to find their tools with ToolSearch, then alternate between validation and
submission two to four times before a result was accepted. These things keep
the first submission the normal path:

- Every result tool lists `_meta["anthropic/alwaysLoad"]: true`
  (`WORKFLOW_RESULT_TOOL_META`), so Claude Code puts the tool and its full input
  schema in the first request instead of deferring it behind ToolSearch. Other
  clients ignore the key. `claude-mcp-always-load.live.test.ts` pins this on
  the real CLI.
- The instruction (`workflowResultSlotInstruction`) says one submission call
  validates and submits, that a refusal names each field at fault, and how many
  corrections the attempt allows. The validation tool is optional, a check that
  spends no correction.
- A result the tool's input schema refuses never reaches the backend, and the
  MCP SDK's own text (`data must NOT have additional properties`) does not say
  which field. `jsonSchemaField` reports the contract walker's issues instead:
  each path, the fields allowed beside an unknown one, and the type received.
  A refusal for a missing or malformed field also says what the field expects
  and, within a bound per refusal, gives a short valid example built from the
  contract (`json-schema-hint.ts`). Where a later check accepts less than the
  schema, as for a validation plan, `hintJsonSchema` keeps its words and example
  beside the schema. A value only the repository knows, such as HEAD, has no
  example, and a refused citation or plan value keeps its check's own words.
- A reviewer's prompt carries one complete valid report
  (`STRUCTURED_REVIEW_REPORT_EXAMPLE`), which its own test checks against the
  contract.
- The consolidation prompt carries a complete shape template of the report
  (`review/consolidation-example.ts`), checked against the contract by its
  test, and names the misses that most often cost a resend. One of them is
  derived from the template's key order: the last array (`testCoverageGaps`)
  is followed by more keys inside the same object, so no `}` belongs after its
  `]`. That stray `}` was the usual fault in a failed first submission.
- A pipeline session's result turn runs its Claude CLI with fine-grained tool
  streaming off (`CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=0`,
  `buffersToolInput` in `bridges/claude-bridge/src/services/runtime-env.ts`).
  With it on, the API streams a tool's input unchecked, and one bad escape in
  a 15–40 KB report reaches the CLI as JSON it cannot parse: it refuses the
  call (`InputValidationError … could not be parsed as JSON`, the input kept as
  `__unparsedToolInput`) without reaching the backend. In one week on one host
  that refused 52 of 185 Haiku consolidations and 32 of 167 Opus reviewer
  reports. Interactive chats keep the streaming. See
  [`bridges/claude-bridge/AGENTS.md`](../../bridges/claude-bridge/AGENTS.md#tool-input-streaming).
- A consolidation over the result tool does not retype the reviewers' scope
  lists. Its slot context carries `scope`, the union of the reviewers'
  `filesReviewed`, `filesSkipped`, `filesLeftUncommitted`, `commandsRun` and
  `commandsNotRun` (`review/consolidation-scope.ts`). The model writes the full
  scope when the union exceeds a report list limit or 32 KiB, or contains text
  the result tool would reject. Otherwise initial and repair prompts and the
  published per-slot tool schema omit the five lists. The backend still accepts
  full reports from saved prompts. The kind's `complete` hook fills the lists
  in before validation and storage, so every consumer reads a complete report.
  Judgement about the scope
  (`limitations`, `outcome`, the commit range) stays with the model. A slot an
  older backend prepared takes the lists when the same attempt is prepared again
  while open. A held validation must be refreshed after that scope change.

**Legacy mode.** Review and pipeline attempts fall back to
`structured-output-v1`, the provider-enforced final-output schema. Feature
planning falls back to `planner-block-v1`, its tagged state block. Records
written before this transport existed carry no transport field and continue
through their original reader.

`WorkflowResultService` owns the slot lifecycle: `open`, `accepted`, `consumed`,
`cancelled`, `superseded`. It persists to a private file with atomic
replacement and a cross-process lock, so two backend processes sharing a data
directory serialize correctly. Submission returns a stable receipt. An identical
resubmission is deduplicated onto the original receipt, a different payload for
an accepted key is a conflict, and an invalid payload returns bounded
diagnostics the model can correct within a fixed budget. Acceptance is not
completion: the controller still owns turn settlement, worktree and package
checks, validation execution, pool application, stage changes, and PR
verification, and consumes an accepted result exactly once.

A controller can also register acceptance checks for a result kind
(`WorkflowResultService.addAcceptanceCheck(kind, check)`, which returns an
unregister function). Checks accumulate per kind and run in registration
order; the first refusal wins, and each check returns null for attempts it does
not own. The service runs them on validation and on submission, and a refusal
(for example `worktree_changed`, `nextAction: "correct"`) spends no correction
budget, so the model can repair the environment and retry inside its turn. The
build pipeline uses this for its read-only guard on review, consolidation and
verification (`workspace-read-only-guard.ts`). A check is advisory: one that
throws lets the result through, and the owner still compares the worktree when
it reads the result.

**Result kind registry.** Every kind maps to one definition in
`workflows/result-registry.ts`: its schema, the schema a provider sees, its
submission and validation tools, and the validators that run at submit time
(structure, domain checks, final-content placeholder checks, the trusted-context
check, and an optional environment check). Built-in kinds register themselves
in `workflows/result-contracts.ts`; `workflowResultJsonSchema` and
`validateWorkflowResult` delegate to the registry. Acceptance checks and the
environment hook live on a `WorkflowResultRegistry` instance that each service
owns. Multi Review consolidation's citation check runs through the generic
provenance validator (`packages/protocol/src/graphs/provenance.ts`) with its own
rules. A refused citation names the cited ID, what that ID is (for example a
coverage gap cited as an issue's source) and the source IDs allowed there; the
list is given once per refusal (`graphCitationRefusal`).

A kind whose definition sets `fixReport` also remembers what blocked each
refused report and adds what the accepted one leaves out to its notes; see
[A refused Fix report](review-preparation.md#a-refused-fix-report). For these
kinds a failed `validate_workflow_result` call writes that memory to the slot.
It still spends no correction and leaves the slot's lifecycle alone. The tool
says so in its description and is not marked read-only for these kinds.

**Graph output slots.** The `graph-output` kind takes its contract from the
slot: `schema` is the port type's schema and `toolName` is `submit_<port>`,
with `validate_<port>` for dry runs (`graphOutputSlotInput` builds the slot from
a compiled port; OpenCode's names are shorter for a long port, see
[OpenCode result connections](#opencode-result-connections)). The tool description names the port, its type and the port
description; `x-orkestrator-sources` annotations are stripped before a provider
sees the schema. Values go through the type library's full validation (budgets,
schema, domain validator), the placeholder check of the result kind a built-in
type maps to, and, for consolidating ports, provenance against the node's input
items (`cite`, `accountForAll`). Values whose type needs the environment are
also checked there through the environment hook the backend installs
(`workflows/result-environment-validator.ts`): a `workspace@1` commit must exist
and be reachable from its branch, `file-list@1` paths must resolve inside the
worktree, a `validation-plan@2` must name the workspace HEAD it validates, and a
`review-package@2` reference must still match its sealed package
(`verifyEnvironmentReviewPackage`, hashed inside the container for container
environments). Without a hook, or when the environment cannot be read, the
result is refused without spending a correction. One activation with several output ports gets one capability
(`AgentToolsServer.workflowResultActivationConnection`) listing each port's pair
of tools and one status tool. A slot without a port declaration uses the generic
`submit_graph_output`.

**Delivery failures that never reach the backend.** A model reaches these tools
through its client's own wrapper (Cursor's `CallDynamicTool`, for one), and that
wrapper rejects a call whose arguments do not parse before the backend sees it.
A rejection like `Failed to parse arguments string as JSON object` is therefore
invisible to the slot and to the bridge's run events, and its wording points the
model at quoting or size when the observed fault is a brace count that is off by
one (an extra trailing `}` from Grok on Cursor). Models that misread it shrink
the report until a call goes through. Four defenses, none of which depends on
seeing the rejection:

- `validate_workflow_result` returns a `validatedDigest` and the service holds
  that payload in memory (bounded by count, bytes and a 30-minute TTL). The
  submission tool accepts `validatedDigest` *instead of* `result`
  (`WorkflowResultService.submitValidated`), so the large object crosses the
  fragile wrapper once. It is an ordinary submission of the held payload, so
  every acceptance rule still applies, and giving both or neither is correctable
  feedback that spends no correction budget.
- `get_workflow_result_status` reports a `delivery` block for an open slot: the
  validation and submission calls that actually arrived, whether a validated
  result is held, and a hint. Zero calls received is the evidence that the
  model's own tool client is rejecting its calls, not the service.
- `ReviewFanoutRunner` steers a still-running reviewer once, after
  `REVIEW_RESULT_COMMIT_NUDGE_MS`, when a validated report is held but not
  committed, telling it to commit by digest. It uses the live-steer surface and
  is a no-op where that is unavailable.
- The placeholder check rejects filler such as `"x"`, which is what a payload
  shrunk to get past a failing call looks like.

The shared instruction and reminder text (`WORKFLOW_RESULT_MALFORMED_CALL_GUIDANCE`)
names both directions of the brace fault and forbids shortening the report.

**`result` sent as JSON text.** Some models pass `result` as a string holding
the JSON instead of the object (issue #2470: Haiku 5.5 on a 24 KB consolidated
report, with one stray `}` closing the root early). The published schema still
asks for an object, but every result tool (`submit_*`, `validate_*`)
lets a string through its input check
(`jsonSchemaField(..., { jsonText: true })`) and decodes it in the handler
(`workflows/result-json-text.ts`):

- Text that parses to an object is used as if the object had been sent, after
  the same acceptance check the input schema gives an object. Text encoded twice
  is unwrapped once.
- Text that does not parse is refused as correctable `invalid_result` feedback
  that spends no correction budget. The refusal gives the character offset,
  line and column, the field path there, what was expected, and a short
  excerpt. When fields appear after the root object has closed, it names the
  closing bracket and the last field before it. A trailing bracket is reported
  at its own position. `JSON.parse` gives no position under Bun, so a
  small scanner of its own finds the fault, and runs only on text
  `JSON.parse` already refused.
- Eligible built-in result kinds can recover from one extra closing bracket,
  including a premature root close, a trailing bracket, or a closer that
  does not match the open container. The common consolidation failure closed
  the root after `testCoverageGaps`, before `verdict`. The tool removes the
  bracket named by the scanner and checks the result against an acceptance
  schema that refuses undeclared fields at every level
  (`acceptsOnlyDeclaredFields`). If the candidate fails that check, the tool
  returns the positioned JSON refusal with the candidate's field errors.
  Graph outputs always retain the positioned refusal because closed custom
  schemas can admit multiple repairs with different values.

**Refused calls are counted.** A call refused before validation (by the input
check, or as unparseable text) never reaches `validate`/`submit`, so the slot
used to look as if its tool had never been called.
`WorkflowResultService.recordRefusedCall` keeps an in-memory count and the
newest reason (bounded, without the excerpt) for an open slot of the caller's
scope; the attempt-scoped tools record input-check refusals through
`toolInput(..., { onRefused })`.
`get_workflow_result_status` reports `delivery.refusedCalls` with a hint that
quotes the newest reason for the current slot. When an automatic follow-up replaces a
slot in the same session, its refusal summary carries over in memory. The
reminder and terminal error can therefore report the total and newest reason
across those keys. Graph steps carry this evidence separately for each output
port and report it for the required port named in the diagnostic.

**Follow-up turns.** A Multi Review reviewer, and the preparation,
consolidation and Fix steps, each get two bounded follow-up turns in the same
session, under a fresh request id and result slot
(`workflows/result-missing.ts`):

- **Result reminder.** A tool-mode turn that went idle with no accepted result
  gets one `workflowResultReminderPrompt` after the idle-poll bound, then fails
  (`resultReminderSent`). It says the work is done and only the submission is
  missing.
- **Restart continuation.** A turn the provider itself cut short is not failed.
  The bridge reports `interruption: "restart"` beside a failed status on its
  session snapshot, and `readProviderStatus` carries it. A result accepted
  before the restart still counts. Otherwise the turn gets one
  `workflowRestartContinuationPrompt` (`restartContinuationSent`), which asks
  the model to continue rather than resubmit, and a second interruption fails
  it. These report one:
  - **Codex**, on `/session/:id/status` beside `phase: "failed"`, when an
    app-server restart stopped the turn.
  - **Claude**, on `GET /session/:id`, in two cases
    (`session-manager-turn-interruption.ts`). The bridge keeps a
    content-free `turnInFlight` mark in the session's preferences file while
    a turn runs (or owes a background continuation), and clears it when the
    turn settles, is stopped or its tab closes. A later bridge process that
    restores the session with the mark still there, written by a process
    that is gone, reports the turn failed. The mark carries a per-process
    instance id and pid, so a turn another live bridge sharing the Claude home
    is running is left alone. The second case is a Claude Code process killed
    by a signal under the turn while the bridge stayed up: the SDK classifies
    that error (`errorClass: "process_killed_by_signal"`, pinned in
    `sdk-compatibility.test.ts`). A non-zero exit is not a restart, because it
    is as likely a launch or sign-in fault.
  - **Pi**, on `/session/:id/status`, when its bridge process died under the
    turn. The bridge writes the turn into its state file while it runs
    (`lostTurn` in `persistence.ts`), and the next process reports it failed.
    A turn someone had asked to stop is not written as lost, so a restart is
    never blamed for a stop. A cancel therefore persists when it is requested,
    before Pi has accepted the prompt or finished aborting. The state file
    records who stopped the turn (`stoppedTurn`), and the next process writes
    the interruption row the turn did not reach.
  - **OpenCode**, from the provider, when the server died under the run
    (`opencode2/restart-cut.ts`).

  A tab shows the same failure as any other: the shared "Turn failed" card,
  with the reason in its details. For Pi and OpenCode that reason is
  `agentConnectionLostMessage` (`@orkestrator/protocol/provider-failures`),
  fixed text with no prompt, path or raw error. OpenCode's session record keeps
  the outcome of the run *before* a cut one, so its state read must take the
  cut first, or the tab says "Query stopped by user." about the wrong turn.

  Claude also keeps the failure of a turn that *ended* on one (`turnFailure`
  in the session preferences, swapped with `turnInFlight` in one write). A
  container's bridge outlives a backend restart and reports the failure, but
  opening the tab can replace that bridge, and the rollout holds only the
  provider's words. The next process restores the failure as it was, so the tab
  shows the same card.
  The next turn or a tab close clears it (also a close that reaches a bridge
  which never loaded the session), and so does a later prompt found in the
  rollout (the conversation went on in a Claude terminal). Only the rollout's
  own timestamps count for that, not a made-up one or an idle `/steer` row, and
  the CLI's own string records (command tags, a compaction summary) are no
  prompts. A prompt refused before the SDK took it changes nothing on disk.
  Every route that reports a session's status first waits, for at most 2 s,
  until the end of the turn is on disk (`turnOutcomeRecorded`), so a bridge
  replaced on that answer loses nothing.

  All four also name the request the restart cut short
  (`interruptedRequestId`): Codex from its dispatch journal record for the
  interrupted turn, Claude from the request id the `turnInFlight` mark (or the
  killed turn) carries, Pi from its own prompt journal, OpenCode from the cut
  run's newest input. Status is per session, so until the continuation's
  turn starts the notice still describes the earlier request; given the
  watched request id, `readProviderStatus` reads a notice that names another
  request, while the provider's dispatch journal reports the watched one
  accepted and unfinished (`pending`), as "this request's turn has not
  settled" (`idle`, `turnSettled: false`) instead of a failure. The Claude
  and Codex `/dispatch` routes add `pending: true` beside `dispatched` for a
  request still in flight (Claude `processing`, a Codex `accepted` journal
  record); a finished request stays plain `dispatched`, and older backends
  read either as `dispatched`. The confirmation matters both ways: a name can
  be stale (Claude rewrites the mark after the turn starts, so a bridge killed
  in between restores the previous request's name, and a restarted bridge no
  longer holds the request it lost), and a finished watched request must not
  mask a later turn's restart. A bridge or mark that predates either field
  names nothing, and without both the notice is taken at face value.

  The other bridges report none yet, so their cut-short turns fail as before.
  A step or reviewer whose bridge is unreachable keeps its state and
  reconnects on the next pass, so a bridge that died and came back is read
  for its own outcome rather than failing the step first.

Both flags are persisted, so a backend restart cannot reset either budget.

### Provisional findings (`report_finding`)

A Multi Review reviewer's report arrives whole, when its result is accepted.
To let the "Issues so far" list fill in while reviewers work, a live reviewer's own
attempt capability also carries `report_finding`: one finding per call, in the
shape of one entry of the report's `issues`. The reviewer instruction
(`workflowResultInstruction(..., { provisionalFindings: true })`) encourages,
but does not require, reporting each finding as soon as the reviewer is
confident in it, and says the submitted report must still list every one.

- **Who may call it.** The tool is listed only on a `review-report` attempt the
  backend is following as a running tool-mode reviewer of a review in
  progress (`ProvisionalFindingInbox`, `review/provisional-findings.ts`, fed
  from every Multi Review save and load). Each call must name the capability's
  own result key, and the slot must still be `open`: a finished, superseded or
  cancelled attempt is refused (`attempt_closed`), and so is any attempt the
  inbox does not follow (`not_accepting`), such as a build-pipeline reviewer.
  An OpenCode reviewer names no key: its connection is the attempt's.
- **Validation and bounds.** A finding must pass the structured-review issue
  contract and its budgets (`STRUCTURED_REVIEW_MAX_*`), and stay within 16 KiB
  encoded (`REVIEW_PROVISIONAL_FINDING_MAX_BYTES`). A reviewer keeps at most
  50 (`REVIEW_PROVISIONAL_FINDINGS_MAX`); later calls are refused with
  `limit_reached`, so the first ones are kept. Provider-authored provenance is
  dropped. The id is a digest of the normalised finding, so a retry returns
  the same receipt with `duplicate: true`.
- **Storage.** A call is staged in memory and the workflow is woken; the next
  review pass moves staged findings onto `reviewer.provisionalFindings` as an
  observation, so they cost no write of their own and never wait for the
  workflow's lock. A finding staged when the backend stops is lost, which is
  acceptable for progress: the report still carries it.
- **Lifetime.** The accepted report replaces them (`reviewer.report`). A
  reviewer that fails or is stopped keeps them; the flow graph labels them
  "unconfirmed (reviewer failed)" or "(reviewer stopped)". A restart or retry
  drops them, and they are removed once the workflow reaches `interactive` or
  `completed`. Consolidation reads accepted reports only
  (`consolidationReports`), never provisional findings.

How each provider lets a reviewer call it under its reviewer policy, including
the read-only turns of a packaged review:

| Provider | How |
| --- | --- |
| Claude | In `claudeWorkflowResultTools`: added to `allowedTools` and allowed by `canUseTool` before any policy decision; read-only turns already allow `mcp__orkestrator__*` |
| Codex | The attempt-scoped `orkestrator` server runs with `default_tools_approval_mode = "approve"` whenever a workflow result tool is set |
| Cursor | Read-only sessions host every tool the Orkestrator server lists in-process; the SDK handler allows the current attempt’s own result tools on the injected server |
| OpenCode | `openCodeWorkflowResultPermissionRules` allows it on the session's own result server, for a `submit_review_report` turn only |
| Grok (ACP) | Exempt as one of the turn's own attempt tools; see "Attempt tools in read-only turns" below |
| Pi | Exempt as one of the turn's own attempt tools; see "Attempt tools in read-only turns" below |

None of these has been run against a real reviewer on its provider yet; the
live runs (from to-do 0029, retired 2026-11-10) are on the manual-test
checklist (to-do 7568).

**Codex handshake budget.** Before a Codex workflow-result turn starts, the
bridge asks app-server whether the thread's `orkestrator` server offers the
submit tool (`bridges/codex-bridge/src/engine/mcp-tool-availability.ts`). Codex
marks a thread-scoped MCP server that has not finished `initialize` and
`tools/list` within its `startup_timeout_sec` as failed for the life of the
thread, so every Orkestrator server the bridge adds (`orkestrator`,
`orkestrator-artifacts`, `orkestrator-design`) gets
`ORKESTRATOR_MCP_STARTUP_TIMEOUT_SEC` (15 s), and the availability check waits
5 s longer than that (`MCP_TOOL_AVAILABILITY_TIMEOUT_MS`, 20 s) so a slow
handshake settles as connected or failed inside the wait. A definite failure
refuses the prompt with HTTP 424 ("could not list its tools"); an answer that
does not come in time is `unverified` and the turn is sent. The old 3 s budget
refused most Codex preparation and consolidation turns when about ten Multi
Reviews ran at once on a host with a load average above 100.
`bridges/codex-bridge/src/app-server/mcp-startup.live.test.ts`
(`RUN_LIVE_CODEX_APP_SERVER=1`, no model turn or login) checks the real Codex
against delayed handshakes, and
`apps/backend/scripts/agent-mcp-handshake-bench.ts` measures the backend side.

### Attempt tools in read-only turns (Grok, Pi)

The ACP (Grok) and Pi bridges gate tools themselves, and a packaged review's
reviewer turns are read-only: the ACP bridge denies every permission request
and Grok asks before every MCP call, and Pi's read-only gate blocks all but its
reading built-ins. So the backend tells those two bridges which attempt a
workflow-result turn runs for: the prompt body carries `workflowResultTool` and
`workflowResultKey` next to the attempt's `agentMcp`
(`bridgePromptBody`). The review fan-out's reviewers, every Multi Review step
(preparation, consolidation and Fix, and their reminder and restart turns) and
Build Pipeline consolidation declare the pair, with the key set to the turn's
request id, which is also the result key. Build Pipeline stage sends
(`build-pipeline/service-supervisor.ts`) and their durable re-sends
(`build-pipeline/prompt-dispatch.ts`) declare it too; before they did, a
single Pi reviewer's read-only Review in a pipeline could never submit its
report (found by the Auto-pipeline fake-model run, to-do 7547 task 4). Feature
Planning (`features/planning.ts`) still omits `workflowResultKey`; declaring its
attempts remains outstanding, and it does not receive this exemption under
deny/ask or read-only gating.
The warm-up attach does not declare the pair; the bridges read it from the
prompt only. The bridge keeps them for that turn only (`state.workflowResultTurn`,
memory only, replaced by every prompt; a malformed pair is refused with 400
before the turn is claimed).

For that turn, and only for a call whose arguments name that result key
(`callsOwnWorkflowResult`), the attempt's own tools are let through under every
approval policy, including read-only: its submission tool,
`validate_workflow_result`, `get_workflow_result_status`, and
`report_finding` for a reviewer (`workflowResultTurnToolNames`).

- **Grok:** `workflowResultPermissionOption` (`acp-session.ts`), called from
  `onPermission` before the mail matcher, which is unchanged. Identity follows
  the mail matcher (a server-qualified name, Grok's namespaced metadata, or
  the tool `use_tool` wraps, whose arguments are read from `tool_input`); never
  a bare name, a display title, or an `execute`/`edit` kind.
- **Pi:** `isOwnWorkflowResultCall` (`mcp.ts`) in `requestToolApproval`: the
  tool must come from the Orkestrator server's own registrations.

An explicit `toolPolicy` deny still wins on both. A turn that declared no
attempt (an ordinary, coordinator or older backend's turn) gets no exemption,
so a call naming another key has no read-only approval exemption. If a
mismatched key reaches an attempt-scoped backend tool, it answers
`invalid_result` (or `invalid_finding` for `report_finding`) with
`nextAction: correct` and names only the connection's own key. An OpenCode
agent is told to leave the key out instead
([OpenCode result connections](#opencode-result-connections)). Wrong keys are
corrected `WORKFLOW_RESULT_MAX_REJECTIONS` times in a row, then answered with
`correction_budget_exhausted` and `nextAction: stop` (`report_finding` says
`continue`, since the report itself may still be submitted). The reason is
recorded with the slot's other refused calls, so the workflow's error shows
it. The right key is accepted even after that. Invalid credentials, foreign
scopes, provider mismatches and wrong result kinds still get
`capability_denied` with `nextAction: stop`. Build Pipeline
consolidation runs in plan mode without `readOnly`, so neither bridge gates it
as read-only; under the default `auto-approve` environment policy its result
tool passes either way. Its declared key is what lets the result tools through
when the environment policy is `deny` (refused) or `ask` (parked, then denied
by the unattended interaction policy), and would keep them working if the turn
were made read-only.

### Graph activation turns (item 204)

A graph agent activation has one result slot per output port, each with its
own key, and may offer three extra tools on the same credential:
`report_progress` (an output type with `items`), `read_artifact` (an input
rendered `on-demand`) and `ask_human` (a node that opts in). The prompt body
therefore declares the whole attempt: `workflowResultTool` and
`workflowResultKey` name the first slot, as before, and
`workflowResultSlots` (`[{ tool, resultKey }]`, up to 16) and
`workflowResultExtraTools` (a subset of the three names) name the rest
(`ProviderSendOptions`, `bridgePromptBody`; `parseWorkflowResultTurn` takes all
four). A slot's tool is the per-port `submit_<port>` (its validation tool
`validate_<port>`; `graphOutputToolNames` in
`packages/protocol/src/graphs/output-slots.ts`). One predicate,
`workflowResultTurnAllows(turn, tool, args)`, decides what the turn's own tools
are: a submission or validation tool with its own slot's key, the status tool
and `report_progress` with any of the turn's keys, and `read_artifact` and
`ask_human` when listed.

- **Grok, Pi:** gate with the predicate as they gate kind tools.
- **Claude:** lets the turn's own per-port tools through `canUseTool` under
  deny/ask policies; for a graph turn only, a PreToolUse hook refuses a result
  tool named with another slot's key. A kind tool's turn keeps today's
  behaviour: a mistyped key reaches the backend, whose refusal names the right
  key.
- **Cursor:** the in-process Orkestrator tools refuse, for a graph turn only, a
  result-family call that is not the turn's own.
- **Codex:** approves the attempt server as a whole through thread
  configuration and never shows the bridge a call's arguments, so it cannot
  gate by key; it checks that every slot's submission tool is offered (424
  otherwise). The per-activation credential holds the keys on the backend.
- **OpenCode:** the session's own result server carries the activation's
  credential, and the turn's permission rules allow its slots' tools
  and listed extras. The port is in the tool's name, so no call names a key;
  `get_workflow_result_status` and `report_progress` take the port's name when
  there are several.

**Turn mode.** A node whose compiled policy is read-only (file writes denied
and the shell denied or non-mutating, `nativeAgentDenialsAreReadOnly`: the
Observer, Reviewer and Researcher profiles) runs every turn as a read-only
turn (`graphAgentPolicy` in `graph/agent-policy.ts`): the branch runner
(`agent-branch-runner.ts`) creates the session and sends each turn with
`mode: "plan"` and `readOnly: true`, and its interactions resolve as an
automated review, so each bridge applies the read-only handling above,
network denial included. One exception: a Researcher on Claude keeps hosted
search, which a Claude read-only turn turns off, so it runs an ordinary turn
whose policy still denies writes, the shell and fetching, rated at most
`provider-configured` (`graphAgentReadOnlyTurn`). A node whose shell may
mutate (Verifier, Builder, a custom profile that keeps it) runs build turns,
even with `workspaceAccess` `read` or `none`. The workspace guard checks
every node whose `workspaceAccess` is not `write` afterwards, whatever its
turn mode ([graphs.md](graphs.md#guards-and-enforcement)). On OpenCode a
read-only node that keeps its shell (Reviewer) is marked a reviewer session,
which admits a constrained read-only shell.

### OpenCode result connections

An OpenCode agent copies no key. Each session's result turn gets an MCP server
of its own, authenticated as its attempt, and the server refuses any other
session on it. Until January 2027 one environment-wide server served every
session, and the agent had to copy a signed key of about 178 characters from
its prompt into each call; one wrong character was answered with `stop`.

**What OpenCode offers** (its documentation on
[MCP servers](https://opencode.ai/docs/mcp-servers/),
[the server API](https://opencode.ai/docs/server/) and
[permissions](https://opencode.ai/docs/permissions/), read on 2027-01-01, and
probes with a scripted local model):

- An MCP server belongs to a location (a directory), not to a session. It can
  be added and removed while OpenCode runs
  (`PUT /api/experimental/mcp/:server`), with its own headers.
- A session has its own permission rules. A tool they deny for every resource
  is not offered to the model and cannot be called.
- A sub-agent's child session inherits its parent's rules, the allowed ones
  included, so rules alone do not keep a sub-agent out.
- Every `tools/call` names the calling session in
  `params._meta["ai.opencode/sessionID"]`. OpenCode documents that it may be
  absent and must not authenticate a call alone. Versions 2.2.6, 2.3.1, 2.4.4,
  2.5.1 and 2.6.6 send it; 2.3.0 was not probed.

**How a call is tied to its session.** All of these must hold:

1. **Credential.** The server is registered with the attempt's (or graph
   activation's) own bearer credential. It reaches one attempt, and ends with
   it. When OpenCode's provider dispatches the turn it has the credential
   signed for the turn's session (`AgentToolConnection.sessionToken`), so the
   owner is part of the signature and nothing a request sends can change it.
2. **Permission rules.** The server is named after its session
   (`orkestrator_wr_<id>`, `OPENCODE2_RESULT_MCP_PREFIX`). Every session denies
   all such servers; a result turn allows its own tools on its own server, and
   the rules are restored when the turn settles. A turn without a result
   removes the server. The mail, key information and long check tools are
   allowed there too (`openCodeWorkflowResultPermissionRules`): the server has
   them only for a build pipeline stage that can use them, never for a reviewer
   or a turn outside the pipeline (`callerMayUseStageTools`), and without the
   rule OpenCode hid tools the stage's prompt asks for.
3. **Session check.** The server refuses a call whose `_meta` names another
   session than the signed one, or none (`workflows/result-session.ts`), and
   refuses an OpenCode attempt whose credential was signed for no session. A
   sub-agent's call is therefore answered `capability_denied` and nothing is
   stored. The Linear file server of a writable turn
   (`orkestrator_linear_files_<id>`) uses the same credential and the same
   check, so a sub-agent cannot write files through it either.

The session id in `_meta` is never the credential. It only narrows a connection
that is already authenticated, which is the use OpenCode documents for it.

**Tool names.** OpenCode puts the server's name in front of a tool's, and some
model providers take at most 64 characters. `orkestrator_wr_<id>_validate_`
leaves 27 for a graph output port, so a longer port's tools carry its first 18
characters and a hash (`graphOutputShortPort`). The slot, the permission rules,
the prompt and the steers all take the names from `graphOutputToolNames`. Other
providers keep `submit_<port>` in full. The graph designer's hint under an
output's name gives both when they differ.

**The prompt** (`keyless` in `workflowResultInstruction` and
`graphSystemContract`, set from the connection's `sessionBound`) names the
tools and says there is no key to copy. `resultKey` stays an optional argument:
a model that sends one anyway, right, is accepted; wrong, it is told to leave
it out, within the limit above. On a tool that several outputs share, a wrong
name counts against each of them. No answer, log or stored reason repeats a key
the agent sent. The steer for a validated result that was never submitted
(`commitValidatedResultText`) and the status tool's hint give OpenCode the
`validatedDigest` alone.

**If a later OpenCode stops sending the session id**, every result call is
refused and no result can be stored. `opencode2-mcp.live.test.ts` covers this
with the real result server, and runs on every version bump
(`mise run verify:opencode2:live`).

### Provider qualification

| Provider | Tool mode | Notes |
| --- | --- | --- |
| Claude | Qualified | Per-turn `agentMcp`; the restricted review policy admits `mcp__orkestrator-workflow-result__*` and nothing else new |
| Codex | Qualified | Per-turn `agentMcp` on the pinned bridge |
| Cursor | Qualified | Per-turn `agentMcp`; a changed attempt capability re-attaches the SDK session before dispatch |
| Grok (ACP) | Qualified | Per-turn `agentMcp`; a changed attempt capability re-attaches the ACP session before dispatch |
| Pi | Qualified | Per-turn `agentMcp`; the bridge-owned MCP client rebuilds its session runtime when the capability changes |
| OpenCode | Qualified | One result server per session, registered for the turn with the attempt's credential; the session's rules allow only the turn's tools, and the server checks the calling session ([above](#opencode-result-connections)) |

An unqualified provider is not a degraded path. It runs the legacy transport it
has always run, with the same validation and the same domain results.

### Rollout and rollback

Admission is a backend-owned setting, `global.workflowResultTools` in
`config.json`, not a user-facing transport choice. It carries a master switch
plus per-provider and per-result-kind lists, and is read through
`get_workflow_result_tools_rollout`; no command writes it (the unused
`set_workflow_result_tools_rollout` was removed on 2026-11-15), so an operator
edits the file. The backend re-reads it before each admission. The gate is
evaluated once, when an attempt is admitted, and the outcome is persisted on
the attempt.

The setting can only narrow the qualified set, never widen it. Qualification is
a property of the code: naming an unqualified provider here has no effect,
because admitting one would dispatch a turn the model has no channel to submit
against.

To roll back, disable the combination. New attempts take the legacy transport
immediately. Attempts already admitted keep their tools and their receipts and
finish normally, so nothing in flight is stranded. Deploying a release that
cannot read `tool-v1` records is only safe once no such records are active:
drain them through the current version first.

### Operational metrics

`get_workflow_result_metrics` returns bounded, content-free counters: attempts,
submission outcomes by a fixed error-code set, distinct corrections, missing
submissions, acceptance and consumption latency, validation and storage
duration, and queue and retention gauges. Series names use only provider,
result kind, transport, schema version, outcome, and error code. Payloads,
prompts, diagnostics, evidence paths, digests, receipt ids, and result keys are
never recorded, and the series table is bounded with an explicit dropped-series
count.

## Where to look next

| Topic | Document |
| --- | --- |
| Agent-to-agent mail, inject, and provider flags | [`docs/architecture/agent-messaging.md`](./agent-messaging.md) |
| Editing the MCP servers each platform loads, and how saved edits reach a live session | [`docs/architecture/mcp-management.md`](./mcp-management.md) |
| Bumping any agent SDK, CLI, or pinned binary | [`docs/development/upgrade-agents.md`](../development/upgrade-agents.md) |
| Background-reliability and transport invariants | [`AGENTS.md`](../../AGENTS.md) |
| Agent-driven real-stack QA | [`docs/development/agent-testing.md`](../development/agent-testing.md) |
| Known flakes and their root causes | [`docs/tests/flaky-tests/0000-index.md`](../tests/flaky-tests/0000-index.md) |
