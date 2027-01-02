# Project Coordinator

Status: Living — current product and architecture.

Select a project to open **Coordinator**, the default project page. Coordinator
reads and discusses the configured local checkout, searches the code, and uses
Orkestrator controls to delegate implementation to isolated worker environments.
It cannot edit the project checkout itself.

What is still missing — mainly provider parity and live qualification — is on
the [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md);
the live suite's evidence so far is in
[coordinator-live-conformance.md](../development/coordinator-live-conformance.md);
why each platform holds the read-only boundary the way it does is in
[`coordinator-read-only-decisions.md`](coordinator-read-only-decisions.md);
OpenCode and Grok steer in
[0005-mid-turn-steer-and-interrupt.md](../todo/agent-engines/0005-mid-turn-steer-and-interrupt.md);
the worker surfaces on other nodes, root changes into a leaf worker and
adopting feature plans are built (to-do 0395, retired 2026-11-15; its
decision record is
`git show a8b89f154:docs/todo/coordinator-and-multi-review/0395-coordinator-worker-surfaces-follow-ups.md`,
and [Worker surfaces](#worker-surfaces) has the behaviour);
the gap tools (`resolve_conflicts`, PR wakes, `stop_worker_turn`,
`get_worker_changes`, `fork_worker`, schedule edits, worker slash commands,
`answer_worker_question`) pass the live suite's `gap-tools` case on a fake
model, on this node and through a leaf
([agent-testing.md](../development/agent-testing.md#coordinator-gap-tools-on-this-node-and-a-leaf-fake-model)),
and their real-provider, GitHub and answer-relay runs are on the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)
(1021 (retired)).
Engine internals live in [`agent-engines.md`](agent-engines.md). Control MCP
operator detail lives in [`control-mcp.md`](control-mcp.md). Qualification
invariants for agents are under [Changing qualification](#changing-qualification).

## Ownership

A coordinator is not a local environment whose `worktreePath` happens to point
at the project root. Existing environment delete, merge, setup, and cleanup
paths assume they own a disposable workspace. Routing the checkout through them
would risk modifying or deleting the user's repository.

The durable owner is `{ kind: "coordinator", projectId, coordinatorId }`.
Provider processes, projections, queues, transcripts, attachments, and mail
use a distinct `coordinator:` runtime namespace
(`coordinator:<id>:<conversation>`). Each conversation gets its own bridge so
its scoped MCP and mail credential cannot be shared with a sibling tab. The
bridge reads that credential once, at launch, so it lives exactly as long as
the bridge: it is revoked when the process exits, the conversation closes or
the project is removed, every request revalidates its scope, and it has no
clock. An expiry only ever left an idle bridge alive with no Orkestrator tools,
which showed the user "orkestrator MCP authentication required".
A conversation's native session key is the ordinary tab key,
`env-coordinator:<id>:<conversation>:<tabId>`
(`coordinatorConversationSessionKey`), on every path — the renderer, mail
injects, close and the projection checks. Any other key opens a second
provider session on the same bridge, so a mail-woken turn runs where the tab
never shows it. Records with the older `coordinator-<id>:<conversation>` key
migrate when read.

The **Orkestrator** button beside the left panel toggle and the fixed row
above the project list both select the command node's top-level coordinator.
Its reserved owner key `orkestrator:home` occupies the `projectId` slot in
coordinator records only. It has no project, project home environment or Git
checkout. It uses global agent defaults and skips repository sync. The same
conversation and session keys keep the chat available across project switches.

The main and side conversations receive a home-only Control MCP credential
(capability `home`; the main's also carries `home-projects` and
`home-delegation`, below).
`list_home_machines` names the command node (`localName`) and identifies
connected machines. `list_home_folder` and
`read_home_file` default to the command node and accept a connected node's ID.
The serving backend resolves `~` to its own user's home and checks its own
**Settings → Coordinator → Orkestrator home folder access** switch before
every page, including in an open conversation. It defaults to on. Turning
it off stops further reads on that machine and persists across reconnects.
It cannot withdraw content already in the conversation. `show_images`
([Showing pictures](#showing-pictures)) asks the same switch before it copies each
picture from the home folder of the coordinator's machine, for a project's
coordinators as well.

The check reads only authoritative state (`orkestratorHomeAccessAllowed`):
a denial is also recorded in `orkestrator-home-access-denied` beside
`config.json`, written before it, so a `config.json` recovered from an older
backup cannot restore access. An unreadable or invalid `config.json`, or any
stored value other than `true`, denies; only a readable file without the key,
or no file at all on a fresh install, follows the default. A whole-settings
save that omits the key keeps the stored choice; only a patch, an unset or a
reset changes it. A non-boolean value is refused on write and read back as
off.

Reads are bounded and read-only. The backend checks the named and resolved
paths, refuses escapes, its own data directory and well-known credential
stores under `~` (`HOME_CREDENTIAL_PATHS`: `.ssh`, `.aws`, `.gnupg`,
`.config/gh`, agent logins such as `.claude/.credentials.json`, and so on, at
their usual place and wherever that resolves), and opens canonical paths
without following links again. Files must be regular and single-linked.
Each page's serialised result stays within `HOME_RESULT_BUDGET_BYTES`, below
the Pi and Cursor bridges' 50,000-character result cut: an escape-heavy text
page or folder page ends early and its `nextOffset` continues at the first
byte or entry not delivered. A folder is listed in a short-lived worker thread
with a time limit, so a hung network mount refuses the request instead of
stalling the backend, and a read error part-way through refuses the page
rather than returning a short listing.
Providers run in a private working directory with native reads restricted,
so retaining a session cannot retain a grant to the login home. Advisory
providers cannot enforce this restriction and are unavailable for Orkestrator.
An OpenCode home server gets its own configuration directory
(`home-coordinator-config`) holding only the user's providers and models,
without `{file:...}` references, instructions, agents, commands, skills or
MCP servers, and runs with an empty private home and XDG config directory and
the Claude Code compatibility prompt and skills off, so its own discovery
loads nothing from the login home.
A bridge started while Control MCP was not running has no home tools. The
launch signature records whether the listener was running, so once it binds
the next start replaces an idle bridge to issue the credential (a busy one is
kept until its work ends). The Orkestrator toolbar says the home folder tools
are unavailable while Control MCP is down.
The user's explicit `!` commands still run as the user in the command node's
home directory (`userCommandLocation`), independently of the agent's tools.

When Control MCP is running, only the main home conversation's credential
also carries the project directory (`home-projects`) and delegation
(`home-delegation`). The directory adds four read-only tools, `list_visible_projects`,
`resolve_project_coordinator`, `get_project_status` and `list_waiting_on_user`. Delegation adds
`delegate_project_work`, `list_delegated_work`, `ack_project_update`,
`answer_project_question`, `ask_project_status`, `get_status_update`
(below) and the read-only `get_agent_access`
([who can message whom](agent-messaging.md#who-can-message-whom)), served by
the same home server. A side
conversation's credential carries neither, and Control MCP refuses one that
does with 401. Each directory read rebuilds the directory from
the command node's projects, connected and loaded remote summaries and the
portal layout. The main home composer's `@` menu and these tools share
`homeDirectory` in `packages/protocol/src/repository-list.ts`, which uses the sidebar's grouping
and selection functions. The sending window's machine filter travels with the prompt, including queued messages, and takes
effect when its user turn starts. An older client sends no filter (all machines).
A queued follow-up sent under a different selection is never steered into the
running turn, which would leave that turn on the old selection: it stays queued
and runs as its own turn. A malformed filter is refused at enqueue, and one
already stored is parked with its reason at dequeue rather than retried.
A remote machine contributes projects only while its summary comes from its
latest read (`current`, or `degraded` when only environments failed). A
summary kept after a failed refresh or awaiting its reconnect read can still
list a project the machine has removed, so its copies answer `unavailable`
and resolution falls back to the next current copy.

A repository key identifies the group, or a node-qualified project key
identifies a project without a repository. Resolve the key again before
contact. The result names the node, project and main role, so it never pins
a conversation that might later become a side agent. None of the read tools starts a
coordinator or sends mail. A missing group returns `unavailable`.

Orkestrator's rules (`orkestratorHomeRules`) say which to use. "Is anything
waiting on me?" is a read: `list_waiting_on_user`, then `get_project_status`
for detail. Project coordinators are messaged only when the user asks for an
update from them, or for something only a coordinator can say.

For progress on named projects, `get_project_status` reads up to four exact keys and
three visible copies per key per page, grouped by project and machine.
Each remote inventory is checked again once per call before reading that
machine's project records. The tool reads environment snapshots with PR
monitor health, pipeline list rows and tickets. Each section reports totals
and up to six active or recent items. A pipeline counts as active in any
phase short of paused, complete or failed, so a stalled build or one still
setting up is never pushed out by newer finished ones; `working` and
`stalled` say whether its agents are in flight. An unavailable section is
null. A failed machine or project is identified alongside the other results.
Coordinator activity is optional enrichment: when only it fails, the plain
project inventory still confirms each copy and `coordinatorActivity` is null
(unknown, not idle). When the directory itself cannot be read, every key is
`unavailable` and the result carries an `error` saying so. `copyCount` gives
each key's visible copies, and an offset past them returns no copies without
marking the project unavailable. PR confirmation comes from the owning
monitor and ticket checks are the last recorded results. No workspace needs
to be open.

For an implementation request, Orkestrator calls `delegate_project_work`
once per project with its key, instructions and a request ID. The command node
checks the main conversation and mailbox incarnation, then replays a completed
handoff for the same request and instructions whatever has changed since (the
turn, the filter or the project's visibility). Otherwise it requires a user
turn that is still running, then resolves the key again against the stored
machine filter. A coordinator action receipt binds the request for this
logical project to its machine, project, repository key and instruction hash
before delivery. A matching retry replays the handoff result, including an
uncertain one. It cannot silently send work to another copy. The exception is
an answer that proves nothing was sent (paused, messaging disabled, a muted
inbox, no agent, startup refused, project unavailable, a machine that is not
connected or lacks the command, a detached controller): its receipt is
released, so the same request ID delivers once the cause is fixed.

Each result has one of three statuses. `delivered` means the coordinator
accepted the request. `refused` means nothing was sent: the message says why
and what would make it work. The checks before contact (no running user turn,
messaging off on the command node, a project no longer visible) are refusals
too. `unconfirmed` is everything else, such as queued mail or a lost reply, and
tells Orkestrator never to send the work again under a new request ID.

A refusal is told only when nothing can be on its way. While an earlier attempt
with the same request ID is still running, or was cut short by a backend exit,
the answer stays `unconfirmed` unless the owning machine looked for that
request's message and found none. When that machine cannot be asked, the receipt
stays pending with no owner (`ReceiptUnsettledError`), so the same request asks
again once it is back. Until then it belongs to the copy it was sent to: a
retry goes to that copy even when the directory now prefers another, and is
`unconfirmed`, contacting nobody, while that copy is not available. Reusing a
request ID for different instructions is refused without touching the first
request, or `unconfirmed` while the first is still pending, since the receipt's
hash cannot tell other instructions from another machine. Stored receipts
keep the older form of a refusal (`unconfirmed` with `rejected`), and
`handoffStatus` reads it, so an older version never takes a refusal for a
delivery and results saved before `refused` existed stay readable.

The owning backend creates a first workspace or opens the current main with
the project's preferred eligible agent. On a leaf this requires an attached
controller and the internal `deliver_home_project_work` command. An older
leaf cannot fall back to ordinary node mail. The owner refuses a project
whose repository no longer matches the key the command node resolved, so a
project re-pointed under the same id never receives the old repository's work.
A paused coordinator stays paused. The mail store refuses a muted inbox as it
stores the send, so a mute at any moment before that stores nothing and the
same request ID delivers after the user unmutes it.
An older machine records the rejection under that ID instead and would repeat
it, so its refusal asks for a new request ID. A main whose start recorded a
startup error is reported blocked rather than retrying, since the drain skips
it until the user retries that conversation.
Agent Mail starts the turn through its normal injector, including when no
window has opened the project. Only an accepted injection counts as delivered.
The result identifies the project, request and delegation, plus the mail ID
when known. A queued message or a lost reply leaves delivery unconfirmed.
The project coordinator organises the work and retains its ordinary permissions.

The project main calls `report_project_work` with the original implementation
message ID and a distinct request ID per progress update, question or outcome.
Only the originating Orkestrator conversation receives it. Its
`list_delegated_work` reads the retained handoff receipts, including outstanding
requests, open question IDs, explicit completed or failed outcomes, and
`untracked` requests sent to a machine too old to report. Reports cannot
reopen a terminal task. Acknowledging an update with `ack_project_update`
leaves its question open and answerable. During a user turn,
`answer_project_question` takes that question's home message ID and the
user's answer. The recipient comes from the original handoff, even when the
directory now selects a different machine, and must still be the conversation
that asked: an answer for a replaced coordinator is `superseded` and sends
nothing. See [Agent Mail](agent-messaging.md#delegated-work-in-orkestrator) for delivery and retention.

#### What waits on the user

`list_waiting_on_user` answers for every visible project in one read. It
contacts no coordinator, starts nothing and uses no model. The command node
asks itself and each connected machine for the internal `list_waiting_on_user`
command (`commands/waiting-on-user.ts`) and merges the answers
(`control-mcp/home-waiting.ts`), longest waiting first. Each item has a kind,
a title of at most 200 characters, its project and machine, its environment or
coordinator conversation, and when it started waiting (null when that was
never recorded). It lists:

- questions and approvals pending in an environment's agent tabs and in
  project coordinator conversations, each unanswered inline question (with a
  fixed title), interaction cards and credential requests;
- terminal agents and shell commands that wait for input;
- setup commands and coordinator requests that need approval;
- environments that failed to set up, start, stop or be deleted, deleted ones
  whose files could not all be removed, failed agent
  turns, coordinators that failed to start, and builds that failed or that the
  supervisor paused (the newest build of each environment, unless its pull
  request is merged or closed);
- project coordinators whose [standing instruction](#waking-an-idle-coordinator)
  is active but that are no longer woken, and those that said everything left
  needs the user (the title then holds what they said).

Titles come from the pending request's own summary, which leaves out secret
questions, forms, links and plans. Errors and shell prompts get fixed titles
(an unfinished deletion adds the environment's name and a fixed reason),
because the stored text can hold output, paths or a one-time code. No message
body or transcript is included. The first page of an unfiltered read adds
`delegatedQuestions`: questions about work this conversation delegated.

A page holds 50 items. `total` counts all of them, and the cursor is a
position rather than an offset, so an item resolved between two pages never
hides another. A machine cuts its page before the command node checks its
projects, so when some are refused (gone, or another repository now) and the
page was full, it is asked again without them. Whatever could not be read is in `unknown` with its machine,
project and a fixed reason, and `unknownTotal` counts it: an offline machine,
one too old for the command, one that did not answer within 10 seconds, a
project whose repository changed, or a single session whose state is unknown
or whose pending request could not be read again. A page names at most 100 of
them: every page of items repeats the first 100, and once the items end the
same cursor pages through the rest.
An agent seen waiting whose request cannot be read is still listed, with a
generic title.

Which failed turns count comes from the same definition the window's alerts
pane uses (`@orkestrator/protocol/attention-list`; see
[federation.md](federation.md#sidebar-presentation)). A
failed or paused build stands for its own worker tabs' failed turns, so one
stop is one item; a failure of any other agent or source there is still listed.
A failure is gone once the same work succeeds
([unread-attention.md](unread-attention.md)). The pane
also lists setup approvals, credential requests, interaction cards and shell
prompts. It leaves out coordinator approvals, coordinator conversations
(except one that [stopped](#waking-an-idle-coordinator)) and failed or paused
builds, and adds signed-out accounts and finished work.

It cannot see a question an agent only wrote in its reply or marked with
`mark_question`, a signed-out provider account, a failed review, or a question
in an Orkestrator conversation itself. Only a coordinator can report the
first, which is what a status question is for.

#### Status questions

`ask_project_status` sends the user's question to project main coordinators.
It is a separate request from delegated work, with its own commands, mail
source (`home-status-question`) and rules. One call covers any number of
projects:

- `named` asks only the given keys;
- `active` asks projects whose coordinator is working or waiting, or had a
  turn in the last 7 days, plus any given keys. The rest are listed as not
  asked with their last activity. A turn that only answered a status question
  does not count as activity;
- `every` also asks inactive projects. The rules allow it only when the user
  says to include every project.

Only a turn the user started that is still running in the main conversation
can ask, checked before and after the directory is read. It must be the same
turn with the same machine filter: a newer prompt that starts meanwhile
refuses the call. A call from a mail
turn, a side conversation or a finished turn is refused and sends nothing. One
question reaches at most 200 coordinators.

The question is recorded as a round (`home-status-rounds`) before anything is
sent. The same request ID replays it, and so does the same question to the
same selection while the round is open. An ID that joined an open round this
way (at most 50 per round) is kept with it, so it still replays after the
round closed. `HomeStatusSender`
(`commands/home-status-sender.ts`) then hands the questions over, at most four
at a time, starting coordinators that are not open. Each project's question
has one ID, which is its delivery key, so an attempt whose answer was lost, or
one cut short by a restart, is repeated without asking twice. An offline
machine is tried three times and an unconfirmed delivery four times. A machine
without `deliver_home_status_question` is reported as an unsupported version:
nothing falls back to ordinary mail.

What keeps a status question from starting work:

- **Enforced.** Agent Mail delivers it alone in its own turn, never steered
  into a running one and never batched with other mail. The turn is marked on
  the conversation (`statusTurn`), and until another turn starts, Control MCP
  refuses every tool that does not declare itself read-only, except
  `answer_status_question` and `ack_message`, and a merge or its cancel once a
  [merge instruction](#during-a-turn-and-from-the-queue) the user sent into that
  turn has arrived, for the pull requests that instruction permits
  (`assertSteeredMerge`). Another request that waits is not touched there.
  Coordinators are read-only outside Control MCP. A scheduled fire keeps the
  standing of the turn that created it.
- **Instructed.** The question tells the coordinator not to act on it, and its
  later turns are ordinary ones, so nothing but that instruction stops it from
  acting then.

The coordinator replies once with `answer_status_question` (at most 4 KiB):
progress, blockers and anything waiting on the user, including questions asked
only in chat. A second, different reply is refused. A leaf queues the reply in
its durable outbox like a delegated-work update.

The round ends when everyone asked has replied, or 10 minutes after the last
one was asked, and at most 30 minutes after it was sent. A due job checks
every 10 seconds. Agent Mail then delivers one combined update
(`home-status-update`) that accounts for every project: who replied, did not
answer in time, is offline, could not start, could not be asked, runs an older
version or was not asked. Replies are quoted line by line as untrusted data
and shortened evenly when they do not fit; when even that is not enough, the
update says how many replies it left out. Its subject and text are fixed when
the round closes. An update that cannot be mailed, because Orkestrator's inbox
is muted or full, is kept and retried, and holds back no other question. When
nobody could be asked, the tool's own answer is complete and no update
follows. A reply that arrives after the deadline is kept and marked late, and does not start a turn.
Deleting a project on the command node removes its reply from the round and
from an update not sent yet, and refuses a later one. `get_status_update`
reads any of the last 10 rounds at any time, with replies in full, and sends
nothing.

Home conversations have no project coordinator directives or general mail
or project action tools. A side conversation
gets no project directory or delegation and is told it is a side agent beside
Orkestrator (`orkestratorHomeRules`), with what it cannot do and who can. Neither kind of
home conversation can create an environment, so where a project coordinator is
told to offer a worker, both are told to pass the work to the project's main
coordinator (`ORKESTRATOR_WORK_OFFER`, `coordinatorWorkOffer`). Pull request
links it shows
are not watched. The renderer skips the report and the backend answers
`no-repository` in band.

One workspace is persisted per project and one for Orkestrator: conversations, selected tab, immutable
`coordinator-read-only` execution policy, repository-context revision and
lifecycle state. Each conversation holds its own sanitized startup error.
Workflow associations are stored separately so their lifetime is independent of
an open chat tab.

### When a conversation fails to start

Each conversation has its own bridge, so a failed start belongs to that
conversation. `startLocalServerUnlocked` writes `startupError` on it and leaves
the workspace alone. A start that backend shutdown cut short records nothing.

While `startupError` is set (`coordinatorConversationRunnable` answers false),
that conversation has no runtime: `resolveCoordinatorRuntime` answers
`startup-failed`, Control MCP refuses its credential with 409, its mail waits
(`environment_unready`), it cannot send mail, and the registry and mailbox
directory list it as stopped. Every other conversation carries on, because
none of those checks look past the conversation they were asked about.

**When the main fails**, the same rule applies. Its credential and mail are
refused, so mail from workers, side agents and status wakes waits in its
mailbox. Side agents keep running, but no new delegation starts, because only
the main delegates. Retry delivers the waiting mail once its bridge is up.
Closing the failed main works as any close does: the next mail starts a new
main with the default agent, and open delegations move to it.

**No failure is workspace-wide any more.** A new backend never writes
`lifecycleState: "error"`. The value stays readable for a record an older
backend stored, which `ensure` recovers when the panel opens; until then the
panel shows its toolbar banner, whose Retry runs `ensure`
([version-compatibility.md](version-compatibility.md#register)). A missing
checkout or a disabled Control MCP is reported as itself, not as a failed start.

The pane shows the failure above its transcript, naming the conversation, with
**Retry**, **Close conversation** and **Copy error**. Retry
(`retry_coordinator_conversation`) only clears the error: the pane then
connects, and connecting is what starts the bridge. A second failure records
itself again. Opening the panel (`ensure_project_coordinator`) never clears the
error, so a reload cannot hide it.

### Restarting one conversation

Choose **Restart backend…** from the main or side agent tab menu to recover
an unresponsive conversation. After confirmation, `restart_coordinator_backend`
uses that conversation's runtime ID to stop its bridge, revoke its control
credential and replace its provider. The tab, provider session mapping and
delegations survive. The other tabs and worker environments keep running.
The workspace must be ready and the assigned platform allowed. A conversation
with a startup error can also restart this way. A restart and a close of the
same conversation exclude each other (`beginRuntimeClose`), and a restart
re-reads the conversation inside its fence, so a closed conversation never gets
a fresh bridge or credential.

### Reading while paused, after a failed start, or with its platform unavailable

A paused coordinator, a conversation that failed to start, or one whose platform
is turned off or below the coordinator safety level can be read but not run.
`sendingHeldReason` on the tab holds sending and tells
`useNativeAgentSession` not to establish a session: it never calls adopt or
ensure, both of which resolve a provider, and that is what starts a bridge. It
still reads, and the backend answers those reads from saved data without
resolving a provider (`heldCoordinatorConversation`): the transcript from the
display tail or a cached view, and discovery as `missing`. State reads consult
an already cached provider for activity; an existing running or blocked turn
stays visible and Stop remains available. Stop uses only that cached provider
while held, so it can interrupt existing work without starting a bridge. No
cached provider means saved idle state. Held reads do not expose interactions
or composer controls. The pane's notice for the hold stands in for the saved
view's own error, but a read that fails is shown as a failure. Enter in the composer
says why nothing was sent and keeps the draft. Resume or Retry connects the
same pane without a remount.

An unavailable platform is judged per conversation, by the same check that
refuses its runtime (`coordinatorPlatformAllowed`), so a sibling on another
platform keeps running. Its mail waits as a failed conversation's does.
Turning the platform back on, or changing the safety level, announces a `config`
change; the panel re-reads its snapshot and the pane connects. The waiting mail
goes out on the next delivery pass. While held, the mail banner states the hold
reason and withholds Deliver now. An unavailable platform's reason precedes the
pause reason in the composer, because Resume is refused until that platform is
allowed again.

### Workflow record limit and cleanup

Every project shares one list of at most 3,000 workflow associations
(`MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS`,
`apps/backend/src/core/coordinator/workflow-retention.ts`). Launches,
delegations, review and pipeline runs, graph runs, pull-request follows and
feature-plan requests each add one. When adding a record would go over the limit, the store first removes
a batch of up to 200 of the oldest finished records in the same locked write,
so a store near the limit does not clean up again on every launch. Records are
taken oldest `createdAt` first.

A record is never removed while something still reads it as live:

- a pending reservation (a launch is still creating its resource);
- a delegation that is running (waiting episodes included) or whose
  coordinator wake has not been delivered (`wokenAt` unset), which is what
  `listOpenCoordinatorDelegations`, `listUnwokenCoordinatorDelegations` and the
  reconcile sweep read;
- a review, pipeline or graph run whose persisted local state is active, even
  if a previous attempt already set `terminalNotifiedAt`, or a feature plan
  whose planning exchange is still attached and has not failed; unknown or
  remote resource state is retained conservatively, and so is a record of a
  kind this backend does not know;
- an unreported terminal local resource until 24 hours after its persisted
  `updatedAt`. A confirmed missing local resource can be reclaimed without a
  terminal notification. Missing/unreadable timestamps stay protected;
- a pull-request follow whose end the coordinator has not been told;
- a review that a live pull-request follow points at (`reviewAssociationId`);
- an environment's launch record (it carries `baseCommit`, which makes the
  coordinator the worker's creator for mail routing and puts the worker's
  sign-in prompts in the panel) while that environment exists. A remote
  (`nodeId`) one is kept until its node says the environment is gone (see
  "Remote work that is gone" below). A record whose node was released (see
  [Work on a node that leaves](#work-on-a-node-that-leaves)) counts as local
  work whose environment is gone, so it becomes clearable after its replay
  window;
- the newest delegation record for each worker tab while its environment
  exists, which goal and tab actions read as the coordinator's ownership of
  that tab;
- anything created in the last 24 hours, or with a request alias received in
  the last 24 hours. Alias arrival timestamps are written on review joins,
  reservation merges and PR-follow joins. Legacy aliases without an arrival
  timestamp remain protected because their expiry cannot be established.

If nothing can be removed, the write is refused with an error saying that all
3,000 records are still in use and that deleting finished worker environments
or letting running work finish frees room. Unknown remote state and legacy
aliases can still consume capacity; cleanup never assumes that an unreachable
remote resource has stopped.

**Remote work that is gone.** Cleanup cannot read another node's records, so
the sweep asks for it (`CoordinatorRemoteGone`, `coordinator/remote-gone.ts`).
Once the store holds 1,500 records, each sweep asks about at most 16 pieces of
remote work older than the 24-hour replay window, longest-unasked first, and
asks about the same work again after an hour. When a node announces that it
deleted an environment, review or pipeline, the next sweep asks about that work
first, whatever its cooldown (`noteDeleted`). A deleted environment also ends
the cooldown of every review and pipeline on that node, because the record here
does not name the environment it ran in. The event is only a hint: a missed one
costs the hour, and the node is still asked before anything is marked. If the
answers cannot be saved, the next sweep asks again. A worker launch, or a pipeline
that created its environment, is gone when its node has no such environment. A
review, or a pipeline in an existing environment, is gone when its node has no
such workflow or no longer has the environment it ran in. The record then gets
`remoteGoneAt`, and retention treats it as local work whose resource is gone:
every other protection above still applies. Only the node's explicit "no such
record" counts (`workGone`). An offline node or a failed read changes nothing,
and one failure skips that node for the rest of the sweep. So deleting a
finished worker frees its records on whichever node it ran. The field is
additive: an older backend ignores it and keeps the record.

**Why the limit is shared, not per project.** Every project's records live in
one store. A change writes only the records it touches
([storage.md](storage.md#concurrency)), but it and every reader first parse all
of them, so the store's total size is what they cost, and a per-project limit
would not bound that total. A
second, lower per-project limit would also refuse a user whose one busy
project needs the room while the store has plenty. The cost is the
noisy-neighbour case: one project holding many live or remote records can
fill the store for every other. Two things soften it. When a refused record
costs a coordinator its wake, `send_message` says so in its `warning`
(below). And the panel says when the store is close to refusing:

**`workflowStore` on the snapshot.** `ok`, `near-limit` or `full`
(`getCoordinatorWorkflowStoreState`), from how many records cleanup could not
clear. `near-limit` starts at `COORDINATOR_WORKFLOW_NEAR_LIMIT`, 2,800 records
in use: from there a cleanup at the limit frees less than one batch of 200, so
new work is refused within fewer than 200 launches unless something finishes
or is deleted. Below it a cleanup at the limit always frees a whole batch and
nobody needs to act. `full` is every record in use, the state in which the
store refuses. Below 2,800 records in total the answer is `ok` with no further
reads; above it the clearable records are counted with cleanup's own rules,
and the answer is reused for a minute while the store is unchanged. The
coordinator panel renders `CoordinatorWorkflowStoreBanner` through
`CoordinatorWorkerPrompts` at `near-limit` (warning) and `full` (alert), saying
that deleting finished worker environments or letting
running work finish frees room. The field is additive: an older renderer ignores it, and a
renderer reading an older backend gets no field and shows no banner. To see
either state in a running app, start an isolated profile with
`dev:test --seed-workflow-records near-limit` (or `full`); see
[agent-testing.md, "Seeded coordinator workflow records"](../development/agent-testing.md#seeded-coordinator-workflow-records---seed-workflow-records).

What removal changes for the user:

- `list_workflows` and `snapshot.workflows` no longer list that old, finished
  history. The coordinator's waiting workers and the worker prompts banner
  come only from records that are kept.
- An old finished review whose record was removed has no owner left, so it
  opens without asking for adoption first, and addressing it records a fresh
  association for the conversation that addresses it. `adopt_workflow` on a removed record reports it was not
  found; there was nothing left to re-deliver.
- A retry of a request older than 24 hours whose record was removed is treated
  as new.

**Request ids.** A coordinator's request ids share one namespace across all of
its conversations (`coordinatorId` + `requestId`), so a retry still replays
after the main conversation is replaced. The context block and the server
instructions therefore say `COORDINATOR_REQUEST_ID_RULE`
(`packages/protocol/src/coordinator.ts`): every mutation needs a new unique
`requestId`; reuse one only to retry the same call. When an id names an
earlier request:

- the same payload replays it, and the launch, build and Multi Review results
  say so with `replayed: true` and `replayNote` (`COORDINATOR_REPLAYED_NOTE`),
  so a replay never reads as fresh work. Surface actions already answered
  `replayed: true`;
- a different payload, worker or tab is refused with
  `COORDINATOR_REQUEST_ID_REUSED_ERROR`, which says the id was used before,
  possibly by an earlier conversation, that nothing was done, and to use a new
  one; an id held by another conversation of the same coordinator says the
  same;
- `send_message` checks before sending: an id this coordinator already used to
  ask another worker is refused, because the message could open no delegation
  and no wake would come back. Any other failure to open the delegation after
  the message is stored, such as a full workflow store, comes back as the
  result's `warning` (`coordinatorDelegationNotOpenedNote`): the message was
  sent, no wake will come, why, and not to resend it. The send itself
  succeeds, because the mail is durable and delivered; failing the call would
  invite a retry under the same id with a surprising result. Mail to a worker
  on another node says the same.

A launch that leaves `agent` out is fingerprinted as "the default agent"
(`coordinatorLaunchIdentity`), so a retry after the user changes their default
still replays, as an omitted build choice already did.

The working directory is the canonical `Project.localPath`. A project without a
valid local path shows a checkout setup state; it does not silently use an
environment worktree, a container, or a temporary clone. Bridge state,
transcripts, attachments, and generated configuration live under application
data. Opening Coordinator does not run project setup scripts, install
dependencies, copy environment files, or load repository hooks.

A control-MCP operator or the CLI addresses a conversation as a public session
through this runtime ID; `apps/backend/src/core/public-api/sessions.ts` resolves
it from the coordinator store, never by creating an environment or pane layout.
See [control-mcp.md](control-mcp.md#coordinator-conversations).

Unmounting the page or changing projects detaches the view only. Backend-owned
sessions, pending mail, and workflows continue. Closing a conversation settles
live approvals, revokes its credential, and tombstones its mailbox without
deleting provider history or the checkout. Removing the project stops
Coordinator and deletes the isolated runtime, never the user's local repository.

### Work on a node that leaves

A node is released when this command node stops controlling it: the user
forgets it (`forgetNode`), or a handover gives it, or the handover target, to
another command node. `NodeService` calls `onNodesReleased` after the registry
write, and `CoordinatorService.nodesReleased` closes the work there in one
store write (`releaseCoordinatorNodeWorkflows`, `coordinator/node-release.ts`):

- each running delegation closes as `stopped` with `wokenAt` set, so no
  per-worker wake follows;
- each unreported workflow or pull-request follow is marked reported, and
  outcome watches end, so nothing on that node is read again;
- every record gets `nodeRelease` (`at`, `reason`), which retention reads as
  "its resources are gone here", so the records become clearable once their
  replay window has passed.

Each coordinator with live work there then hears one notice. A forgotten node's
notice says the work was closed as stopped; a handover's says the node is no
longer controlled here and its work may still be running under the new command
node. A report already held for a closed delegation is released as ordinary
mail on the sweep. A notice that could not be sent stays owed
(`nodeRelease.notifiedAt` unset) and the sweep retries it.

Records that name a node the registry no longer holds are released the same
way on the sweep, with reason `unregistered`: this covers nodes forgotten
before release existed, a release a restart interrupted, and any later path
that removes a node without the hook. The registry read is skipped, never
guessed, when it fails, and logged as `node-release.reconcile-failed`. A
registry that was never written (the first registration writes it) releases
nothing either; it is logged only when a record names a node. An older backend ignores `nodeRelease` and keeps those
records as it did before; their delegations are already closed and woken.

**A node that stays unreachable.** An unreachable node is no news: its
delegations stay open, because the worker may finish and collecting its mail on
reconnect still delivers the report. The service keeps a first-unavailable
time per node in memory beside its other maps; any answer from the node ends
the episode. After `NODE_OFFLINE_NOTICE_MS` (24 hours) of failed reads, each
coordinator waiting on the node hears one notice for that episode, saying the
delegation stays open and that forgetting the machine closes it. A restart only
restarts the clock.

## Multiple machines

On a command node ([command-nodes.md](command-nodes.md)) a coordinator also
works across the nodes that node controls:

- `list_nodes` shows this machine (`self`) and the connected nodes by the names
  they have in Orkestrator, whether each has a copy of this
  project (matched by repository identity) and, for this machine and each
  node, its running version, the commit it was built from and its OS and load
  (see [Choosing a machine](#choosing-a-machine)). A node's `version` comes
  from the hello of its current connection, so a leaf needs no update to report
  it and shows its new version once it reconnects after a restart. It is
  `null`, never a last-known value, while the node is disconnected, disabled
  or reconnecting. A version alone does not identify a commit, since builds of
  one version can hold different code. `buildCommit` does, and follows the same
  rule, reading the optional hello field of the same name. It is also `null`
  for a connected node with no commit to report: one that predates the field,
  or a development, test or modified build
  ([which builds report one](../development/releasing.md#build-commit)). A
  `null` commit means unknown, not that a fix is missing;
  `list_environments` lists the project's environments on them as well.
- The main coordinator can [read a machine’s setup, logs and diagnostics](command-nodes.md#read-a-machines-logs-and-diagnostics)
  with `get_node_diagnostics` and a connected leaf’s `nodeId`, even without a project copy.
  Without a `nodeId` it reads its own machine, in every mode. Its context tells
  it to do so before it asks the user to run a command on a machine. The same
  read says [what the machine can run and what keeps it busy](command-nodes.md#what-a-machine-can-run-and-what-keeps-it-busy).
- Every environment and workflow tool takes an optional `nodeId` and works
  on that node's copy with the same contract as here: launches, jobs,
  prompts and messages open delegations that wake this conversation once,
  and build pipelines and Multi Reviews there send status wakes. See
  [command-nodes.md](command-nodes.md#one-tool-family-every-node).
  The older `*_node_*` forms (`list_node_environments`,
  `launch_node_environment`, `start_node_environment`, `stop_node_environment`,
  `send_prompt_to_node_tab`, `send_node_message`) were removed because they
  did less; `read_node_environment` stays, as the only way to read a file in
  another node's environment. `clear_worker_goal` became `pause_worker_goal`
  with `clear: true`. `RETIRED_COORDINATOR_TOOLS`
  (`control-mcp/tools.ts`) names each replacement: a saved schedule that names
  a retired tool is paused with it. The backend commands behind them stay, so
  older command nodes and leaves are unaffected
  ([version-compatibility.md](version-compatibility.md)).
- Tickets are shared: the project's board syncs to every node with a copy,
  under the same ids. `create_ticket` (with or without `nodeId`) and then
  `start_build_pipeline` with a `nodeId` builds a ticket on that node by its
  id, with no relay through that node's coordinator. See
  [Tickets on other machines](#tickets-on-other-machines).
- A node without a copy needs one first: `request_project_on_node` asks the
  user, who settles the location and files in the copy dialog.
- Only when the user asks, call `request_environment_deletion` with their
  request in `reason`. For one worker pass `nodeId` and `environmentId`.
  For several, make **one call** with `targets`, an array of 2–64 distinct
  `{nodeId, environmentId}` pairs. Use `self.nodeId` from `list_nodes` for this
  machine. Local and remote workers of this project can share a request.
  Project checkouts are excluded.
- The user reviews one list of names, projects and machines, which holds every
  pending deletion request, single or batch, whenever each arrived. Running
  workers, uncommitted changes and open PRs are marked as of the request. An
  unreadable worktree shows unknown Git status. The user ticks one box and
  presses one button to approve them all; Cancel rejects them all.
  Confirmation checks each worker again and deletes the verified ones. A
  worker that has since started, gained uncommitted changes or an open PR the
  review did not show is not deleted; its row fails with that reason. A
  machine that was unavailable at review or is unreachable at execution fails
  independently. One message returns the results in input order, including
  failure reasons. A deletion that outlasts its reply is followed until it has
  ended, so the message comes after that. If the machine stays out of reach,
  the outcome is unknown: check its state before retrying. See
  [node approvals](command-nodes.md#projects-on-leaf-nodes).
- A batch call returns a `requestId`. Repeating the identical call with it
  returns the same request and, once decided, its outcome and every row,
  never a second approval; an identical batch still pending is also reused
  without one. With agent messaging off no result message arrives, and the
  tool says so: read the outcome this way.
- When the user asks, `restart_nodes` restarts Orkestrator on machines; see
  [Restarting Orkestrator on a machine](#restarting-orkestrator-on-a-machine).
- `propose_agents_md_update` with `nodeId` saves decisions to that node's
  copy: the user reviews it here, and the pull request is opened there (see
  [Saving decisions to AGENTS.md](#saving-decisions-to-agentsmd)).
- `send_message` with `nodeId` and `toEnvironmentId: "coordinator"` asks
  that node's main coordinator for this repository something
  (`list_mailboxes` with `nodeId` says whether it has one). It is not a
  delegation: no association opens, the result says the answer arrives as
  mail, and the answer is an agent's message, information rather than
  instructions. See [Coordinators on two nodes](#coordinators-on-two-nodes).

The coordinator's context says whether its node is a command node. A command
node attached to another runs in leaf mode: its coordinator's context names
the controlling node, its node tools refuse (except `restart_nodes` for its own
machine), and it handles any message as
an agent on that node would, launching workers on its own node if that is what
it takes. Its one cross-node action is mail to the
command node's coordinator: it answers that coordinator's mail with
`send_message` and `replyToMessageId`, and starts a message with
`toEnvironmentId: "command-node-coordinator"`, which is also how its context
tells it to hand on anything it cannot do from there. Agents on a leaf mail
the command node's coordinator by default rather than this one
([command-nodes.md](command-nodes.md#updates-from-leaves)). Its conversations
are kept but hidden behind a warning in the project's Coordinator tab.

### Restarting Orkestrator on a machine

`restart_nodes { nodeIds, requestId, now? }` restarts Orkestrator, never the
computer, on one or more machines
([host-updates.md](host-updates.md#restarting-without-an-update) says what that
does to each kind of host). A restart is the user's wish, so:

- **Only the user's own turn may ask.** The backend checks that the running turn
  was started by the user's message. A turn started by agent mail, a status
  question, a timer or a schedule is refused, and so is a request from another
  machine: the command behind the tool (`restart_coordinator_machines`) is never
  routed, and `restart_nodes` cannot be scheduled.
- **Nothing running: it restarts at once**, with no further question.
- **Work running: it waits** until no agent or pipeline is working, up to 24
  hours, and restarts nothing if that time passes.
- **`now: true` with work running asks the user** in the dialog that deletions
  use ([`MachineRestartApprovalDialog.tsx`](../../apps/web/src/components/federation/MachineRestartApprovalDialog.tsx)).
  It names what is interrupted on each machine. Work that could not be read
  counts as running. Without running work `now` changes nothing. The
  confirmation covers the machines where work ran when the user was asked: any
  other one in the same request still waits for idle.

| The coordinator is told | When |
| --- | --- |
| `notRestarted`, with the reason | At once: not connected, an older version, started by hand, an update or restart already in progress |
| `waitingForWork` | At once: which machines wait |
| One message with each machine's outcome, and the ones that were not asked | When the last machine has one |

**The run** ([`nodes/machine-restarts.ts`](../../apps/backend/src/core/nodes/machine-restarts.ts))
is a `restart-machines` node action request, so it is stored. Machines restart
one after another, the coordinator's own machine last, because it controls the
others. Progress is saved before each machine is asked, and each is asked with a
key of its own that its backend remembers: a lost answer or a repeated
`requestId` never restarts it twice. A machine counts as restarted only once it
answers with another start time; the message gives that time and its version. One
that does not come back within 10 minutes is reported with how to restart it by
hand, and the machines after it are left running, also when this backend stops
in between. The same holds for one that still answers from the old process 10
minutes after it said that it restarts, or that does not confirm the request for
so long.

A confirmed `now` replaces a restart that already waited on that machine, and
only that one. If it ran before the user confirmed, the machine counts as
restarted. A different restart that waits there by then is left alone, and the
machine is reported as not restarted.

The outcome is saved together with the note that its message is owed
(`mailPendingSince`). A message that could not be delivered is tried again for a
day, so one restart of this backend does not lose it.

**Its own machine.** The request goes on in the next process, and the message
then starts a turn in the same conversation. The turn that asked does not count
as running work, and the restart waits for it to end. The tool gives the way to
restart by hand beforehand, because nobody could tell the user if this machine
stayed away. A confirmed `now` waits for that one turn too, since the dialog does
not name it. A leaf's coordinator can restart only its own machine.

With agent messaging off no message comes, and the tool says so: repeat the call
with the same `requestId` to read the outcome.

To make room in the tool list (109 tools, 115,450 bytes), the tool that opened a
review's Address Findings session became `open_multi_review` with
`addressFindings: true`.

### Who hears a notice

Status, pull request, automatic switch and usage-limit notices are addressed to
*the repository's coordinator*, not to one conversation. They all go through
`CoordinatorNoticeRouter` (`coordinator/notice-router.ts`), which applies one rule
(`routeCoordinatorNotice` in `@orkestrator/protocol/coordinator-notices`), so a
notice reaches exactly one coordinator:

| Where the notice starts | Who hears it |
| --- | --- |
| A leaf, and its command node has the repository | The command node's main coordinator for that repository, not the leaf's |
| A leaf, and its command node has no copy of the repository | The leaf's own main coordinator |
| A standalone machine, or the command node itself | That machine's main coordinator |

With two command nodes attached, it goes to the one with the repository that last
mailed this project's coordinator, else the most recent. A command node says which
repositories it has on each `collect_node_outbox`; until its first collect none
are known, so a repository's notices stay with the leaf's coordinator while a
machine-wide one is queued for it. Every command node is assumed to take notices
(legacy support was retired on 2026-11-14, to-do 8108).

**Replies are not notices.** A delegating coordinator still gets its own worker's
close notice, and the status wakes of a delegated worker (`association.kind` is
`environment`), because it is waiting on that worker. Workers messaging a
coordinator directly are unchanged too.

**Workflows a leaf's coordinator started** go up with everything else, so that
coordinator no longer hears about its own pipeline or review from its status wakes;
the command node's does, and can mail it.

**Starting a coordinator.** With no main coordinator running, a notice about a *new
event* starts one, creating the project's workspace if it never had one, and then
delivers to it. With one running it wakes that one and creates nothing. Starts are
serialized per project, so notices arriving together start one session. Two kinds
of notice never start a session:

- A sweep of older state: `CoordinatorStatusWakes.reconcile`, and the first
  `CoordinatorPullRequestWatches.sweep` after a start, which compares against a
  reading from before the restart. A status sweep finds nobody and sends the state
  current when one opens; on a leaf the notice waits in the outbox instead.
- A machine-wide notice with no repository, such as an automatic switch, which
  would start one coordinator per project on every switch. It goes only to
  coordinators already open.

Nothing is started while agent messaging is off. A held coordinator stays held:
notices take the normal mail path, so the unattended budget, Pause and mutes apply
as they always did. Status and pull request notices keep their per-resource
budgets.

An **awareness notice** (`RepositoryNotice.rideAlong`: a watched pull request's
change that does not end its watch) starts no coordinator and wakes nobody. It
[rides along](agent-messaging.md) with the coordinator's next wake, spends no budget, and
is dropped when no coordinator is open, on a command node too. The flag travels in
the leaf's outbox item; a command node too old to know it wakes its coordinator as before.

**Over the node link.** A leaf queues the notice in its durable outbox
([agent-messaging.md](agent-messaging.md#node-mail)), so it survives a link drop and
a restart of the leaf and arrives once on reconnect. A retry whose words changed (an
excerpt, a time) finds the queued notice and keeps its first rendering, so it cannot
fall back to the leaf's coordinator as well. Text a leaf wrote reaches the
command node's coordinator as an agent's untrusted mail; automatic switch and
usage-limit notices are rendered there from checked fields, with every name quoted
as data. A notice does not use the pair budget that bounds two coordinators
talking, so an exhausted budget cannot hold it. An automatic switch reaches the
command node's open coordinators once, and on the leaf only the coordinators of
repositories the command node lacks. With several attached command nodes, each
repository follows its selected controller; recipient filters prevent the
machine-wide destination from also notifying another controller's repositories.

**A command node that stays gone.** A brief drop holds the notice and never falls
back, so nothing is delivered twice. After `NOTICE_HOLD_MAX_MS` (one hour) with no
contact from that command node at all, or as soon as it is detached, the notice
leaves the outbox and the leaf's own coordinator takes it, **only if it has not
been collected**. Collection transfers ownership of the whole batch before any
delivery attempt. Collected items (including deferred or unattempted ones) may
already have reached a mailbox after a lost response, so they never fall back.
On detach or after an hour of silence they are retired with the content-free
`notice.collected-retired` warning. This deliberately accepts possible notice
loss to preserve at-most-once wakes; collection is not delivery confirmation. An hour is short against
limits that reset in hours and long against a restart. A status notice from a sweep
that finds no coordinator open at that point is logged and dropped.

## Usage-limit stop notices

Every session that really stops on a usage limit produces a notice: a user-started
native tab, a delegated worker, a pipeline, review or branch session, and a
coordinator conversation, on any provider. It names the session, machine, repository,
account, the reset time when known (else the provider's words for it) and whether the
session will resend, is waiting, or stays stopped. "Stays stopped" does not say whether
its tab is set to [resume at the reset](agent-accounts.md#resuming-at-the-reset).

"Really stops" means the turn ended failed with a usage limit: the bridge's
structured `failureKind`, or else the error text (`usageLimitFailure`, see
[agent-accounts.md](agent-accounts.md#usage-limit-signal)). A transient limit the provider retries while the session
carries on does not fail the turn, so it sends nothing. Native tabs report from
`NativeAgentUsageLimitResend`, workflows from `provider.usageLimitStop`, and both reach
`AgentAccountAutoSwitcher`, whose `onLimitStop` fires once per stopped turn with the
account the turn ran on, read before any move. A stop that waits counts once, when the
wait starts.

`CoordinatorUsageLimitNotices` (`coordinator/usage-limit-notices.ts`) keeps a durable
ledger (the `coordinator-usage-limit-notices` store):

- **Raising.** A stop has an id derived from its environment and request, recorded in
  `raised`, so a retry or restart raises nothing new.
- **Grouping.** The machine with the receiving coordinator groups stops per project by
  account and reset window, with an hour's tolerance between readings of one reset; an
  unknown reset counts as a five-hour window. A group waits 30 seconds for stops landing
  together, then sends one wake listing them. A later stop in the window is filed
  without a wake (`usage-limit-window-already-notified`). A flush is recorded before it
  is sent, under a fixed request id, so a restart resends it rather than repeating it.
  A group still unsent after a restart can start a coordinator only while its window is
  open: once the window has ended it is older state, and it starts nothing. If the main
  that had the wake has closed, a later stop in the open window starts one and is filed
  there without a wake, so the stop is not lost and the window still costs one turn.
- **Naming a leaf's worker.** A worker this command node delegated to a leaf has its
  delegation here, so the leaf reports it as a tab. `deliverFromLeaf` names it a delegated
  worker when an environment association for that node, environment and tab matches.
- **The coordinator on the limited account.** Accounts compare by provider and email,
  across machines; without an email only the entry on its own machine matches. What is
  compared is the login the coordinator's next turn runs on: an idle bridge launched on
  another account is replaced on its next use, so it counts as already on the machine's
  active account. A coordinator on the limited login has its machine moved off first by
  `moveOffLimitedAccount`, the automatic switcher's own path: it never pins, and every
  entry of the login counts as limited. That move's automatic switch notice skips this
  coordinator, whose own notice says so.
- **No move possible.** With no account with headroom, an explicit pin, or automatic
  switching off, the notice is kept (`coordinator-on-limited-account`), no turn starts,
  and the reason is in the notice and the ledger (`keptReason`). The same happens when the
  coordinator's bridge has live work on that login, which holds it there until the work
  ends (`coordinator-busy`). Nothing retries it; the coordinator reads it on its next
  turn. With status wakes off, a notice is filed without a wake and starts nothing.

**A coordinator's own stop never notifies itself.** A leaf coordinator's goes up to the
command node's coordinator for that repository. With nobody above, it attempts the same
move, and the provider's error in its transcript is what the user sees. A side agent's
stop reaches its main. So a wake that fails on a limit ends there rather than raising
another wake: a notice cannot trigger another notice about the same stop.

`mise run test:agent:coordinator:notice-live` checks this on two real backends, on
fixture Claude accounts and a loopback provider
([agent-testing.md](../development/agent-testing.md#coordinator-usage-limit-notices-between-two-profiles-fixture-accounts)):
a leaf's tab, delegated worker and pipeline session stopping on one account reach the
command node's coordinator as one wake and the leaf's as none; a coordinator on its own
entry of the limited login is moved, unpinned, before its wake; and a stop raised while
the command node is down arrives once after a leaf restart. With real accounts and two
machines, the same check is on the manual-test checklist.

## Coordinators on two nodes

A command node's main coordinator and a leaf's main coordinator for the same
repository exchange ordinary node mail
(`coordinator/node-coordinator-mail.ts`; transport in
[agent-messaging.md](agent-messaging.md#node-mail)):

- **Down.** `send_message` with `nodeId` and `toEnvironmentId: "coordinator"`
  (or a coordinator runtime id from that node, or a reply to mail from that
  node's coordinator) calls the leaf's `deliver_node_mail` with
  `toEnvironmentId: "coordinator"` and the leaf's `projectId`. The leaf
  stores it from a `node` sender with role `coordinator`, so it is
  `same-project`, takes the coordinator route and wakes the leaf's main. The
  address resolves as local mail to `"coordinator"` does: a closed main is
  reopened with the default agent; a project with no coordinator on that
  node is refused, naming it, and the caller can message a worker there
  instead.
- **Up.** The leaf coordinator replies with `replyToMessageId`, which goes
  back to the conversation that asked (the leaf's thread record), or starts
  a message to `"command-node-coordinator"`
  (`COMMAND_NODE_COORDINATOR_MAIL_ADDRESS`), which goes to the command node
  that last mailed this project's coordinator, else the most recent one, for
  its main coordinator of the repository. Both wait in the leaf's outbox
  (`send_coordinator_command_node_mail`) and the command node collects them
  like a worker's report, reopening a closed main as local mail would.
- **Framing.** The leaf coordinator reads it as a request from the
  controlling node's coordinator: it answers, and may act on its own node to
  answer (read state, launch or ask workers there) as it would for an
  agent's message, never across nodes. The command node stores the answer
  from a `node` sender with role `agent`: the carrier keeps an agent's
  untrusted framing and the body says it came from that node's coordinator,
  so content the leaf coordinator forwards from its workers is never
  promoted to coordinator authority (security report M11).
- **Side agents** stay limited to their own main on both nodes: a command
  node side agent cannot send it, a leaf side agent cannot send upward, and
  the address resolves only to the leaf's main.
- **Loops.** The command node's pair budget for the leaf coordinator's mail
  (`nodeMailSenderKey`, the unattended budget and the hourly limit of
  [agent-messaging.md](agent-messaging.md#budgets)) bounds the exchange. Only
  a person resets it: a prompt to the command node's coordinator, or Resume.
  On the leaf each new message from the command node's coordinator starts a
  fresh budget, as a new request to a worker does, so the leaf answers every
  question the command node actually sends; the hourly limit still applies
  there. Replacing the command node's main does not release a held answer:
  the next main takes it over still held
  ([agent-messaging.md](agent-messaging.md#budgets)). The exchange, the bound
  and the replacement are qualified between two `dev:test` profiles with a
  loopback model by `mise run test:agent:coordinator:node-mail-fake`
  ([agent-testing.md](../development/agent-testing.md#coordinator-node-mail-between-two-profiles-fake-model)).
- **Every node takes it.** Both ends assume the other speaks
  coordinator-to-coordinator mail (legacy support was retired on 2026-11-14,
  to-do 8108): the command node sends to any leaf, and a leaf offers its
  coordinator's mail on every collect. A node that does not know the command
  fails the call like any other error.

### Choosing a machine

Every project coordinator's context names the machine it runs on, in each node
mode (`coordinatorNodeContext`). A leaf's coordinator has only that line, since
`list_nodes` refuses there. On a command node `list_nodes` gives the same name as
`self.name`, or `null` when the profile cannot be read.

A node the user names always wins. Otherwise a coordinator stays on its own
node unless load or OS gives a clear reason to move; the context line
(`coordinatorNodeContext`) says so, and placement stays its decision: nothing
places work automatically.

When the user's own message, or the standing instruction saved from it, asks for
all free machines or for as much as possible, the same line tells the coordinator
to start independent work at the same time on each connected machine that suits
it and is not busy, until the machines are in use or no independent work is left.
Work on the same files still runs one after another. The
[project notes](backend-operations.md#project-notes) win there: machines to
avoid, limits on the number of environments, work only some machines suit. Only a
node the user names overrides them. A coordinator with no connected nodes does not
get this text.

A busy disk counts as load, as the processor does. `list_nodes` has no disk
figures, because each would need a further read of every machine. The context
therefore tells the coordinator to read `machine` in `get_node_diagnostics` of
the machine it is about to choose: a disk that is busy most of the time, slow
writes or long pauses mean that it is busy, also while the processor is idle
([what the figures mean](command-nodes.md#what-a-machine-can-run-and-what-keeps-it-busy)).

`list_nodes` gives the rest, under `machine` on `self` and on each node:

```json
{
  "status": "ok",
  "osFamily": "macos",
  "os": "macOS 27.0",
  "arch": "arm64",
  "cpuCores": 18,
  "totalRamGb": 64,
  "latestSampleAgeSeconds": 12,
  "load": [
    { "window": "5m", "windowSeconds": 300, "coveredSeconds": 300, "cpuPercent": 21.4, "ramPercent": 58.2 },
    { "window": "1h", "windowSeconds": 3600, "coveredSeconds": 3600, "cpuPercent": 18.9, "ramPercent": 57.6 },
    { "window": "24h", "windowSeconds": 86400, "coveredSeconds": 7260, "cpuPercent": 17.3, "ramPercent": 55.1 }
  ]
}
```

- **OS name.** `sw_vers` on a Mac (`macOS 27.0`). On Linux, `/etc/os-release`
  (`PRETTY_NAME`, else `NAME`), with `VERSION_ID` added when the name has no
  number of its own and `ID_LIKE` naming what a derivative follows:
  Linux host A's `PRETTY_NAME` is only `Omarchy`, which reads as
  `Omarchy 4.0.6 (like arch)`. On Windows, `os.version()` (not yet seen on a
  real Windows backend).
- **Windows.** 5 minutes, 1 hour and 24 hours, named constants in
  `packages/protocol/src/machine-load.ts`. A worker runs for hours, so a
  one-minute figure is mostly noise. `os.loadavg()` is not the source: it is
  zero on Windows, not a percentage, and stops at 15 minutes.
- **Percentages.** Of the whole machine, so a 32-core box and a laptop compare.
  CPU is the `os.cpus()` change between readings, a true average of the time
  between them. RAM is a point reading from the title bar's cached reader:
  `vm_stat` on a Mac (`os.freemem()` there counts cached files as used),
  `os.freemem()` elsewhere (under Bun on Linux that is `MemAvailable`).
- **Coverage.** `coveredSeconds` below `windowSeconds` means the average rests
  on less history than its window, so a 24-hour figure from ten minutes reads
  as ten minutes. Before the first reading the figures are `null`. A gap of more
  than three intervals (a sleeping host) is no history, not a reading. Windows
  end at the newest reading while sampling is on schedule, so a steady machine
  reads as fully covered; `latestSampleAgeSeconds` says how old that reading is.
- **Restarts.** History survives a restart or update. `MachineLoadSampler`
  (`apps/backend/src/core/machine-load.ts`) keeps it in memory and in one
  row of the `machine-load-history` store (`storage/machine-load-history.ts`;
  the user's decision of 2026-11-14, built under to-do 8104 (retired
  2026-11-15)). The row is read once at start, written when a 15-minute
  period has passed since the last write, and written once more when the
  backend stops, before storage closes. A crash loses at most the newest
  15 minutes, which the short windows recover anyway. The time the backend
  was down holds no buckets, so it is no history and `coveredSeconds` counts
  only real readings; `latestSampleAgeSeconds` stays `null` until the
  restarted backend takes its own first reading. Restored readings dated
  after the current clock are dropped, the rest age out of the windows as
  usual.
  - **The document** (`machine-load-history-document.ts`): `version: 1` and
    the two bucket lists as number tuples `[startMs, endMs, coveredMs,
    cpuWeighted, ramWeighted]`, numbers only, under 16 KB after days of
    readings. On load anything malformed (a wrong shape, a bucket wider than
    its period allows, coverage beyond its span, more than 100%, overlapping
    or out-of-order buckets), too large (more buckets than the history
    holds) or from a newer version is discarded whole: history starts empty,
    `[host] load.history-fresh` logs the reason at warn, and the next write
    replaces it. A missing row logs the same event at info with
    `reason=missing`; a restore logs `load.history-restored` with the bucket
    count. A failed write logs `load.history-save-failed` and is retried at
    the next period or at stop. All machines update together under the
    user's 2026-11-14 decision, so no older reader needs an adapter.
  - **Bounds.** A bucket a minute for the shorter windows and one every 15
    minutes for the longest bound the history to about 160 buckets, so the
    24-hour edge is accurate to 15 minutes. Cost and cadence:
    [recurring-work.md](recurring-work.md) B29.
- **Machines that cannot answer.** One node never fails or holds up the call:
  each is asked in parallel through `invoke_on_node` with a 2 s limit, and its
  `machine` is otherwise `{ "status": "unavailable", "reason", "detail" }` with
  no figures. Reasons: `offline` (not connected, so not asked), `timeout`
  and `error` (any other failure, an unknown command included; the
  `older-version` reason was retired with legacy support on 2026-11-14,
  to-do 8108).
  Last-known figures are never shown. `detail` is fixed wording, so a node's
  error text does not reach the coordinator.
- **Who sees it.** Read-only, for main coordinators and side agents
  (`list_nodes` is under `discovery`). The answer is parsed down to the fields
  above; no hostname, account, path or process detail crosses. The one name shown
  is the machine's Orkestrator name, which starts as its host name until the user
  edits it. The operator
  `list_nodes` over `node.list` and the public action schema are unchanged. A
  coordinator on a leaf gets its usual refusal from `list_nodes`.

### Reaching a leaf's coordinator

A command node's window reaching a leaf's project from the repository list
(the sidebar's full list) or the compact sidebar leads to the command node's
coordinator for that repository, when the command node has one; sorted by
activity it shows the leaf's coordinator directly
([command-nodes.md](command-nodes.md#leaf-mode)).

### Tickets on other machines

The project's Kanban board is the command node's, and every leaf with a copy
of the repository holds a synced copy of it under the same ticket ids
([tickets.md](tickets.md#sync-across-machines)). The ticket tools take an
optional `nodeId` (`coordinator/node-tickets.ts`):

| Tool with `nodeId` | Leaf that syncs tickets | Older leaf (no `ticket-sync`) |
| --- | --- | --- |
| `create_ticket` | Created on this board, then handed to the leaf now; while it is disconnected, `sync.state` is `offline` and it gets the ticket on reconnect. | Created on the leaf only; `sync.state` is `update-required`. |
| `list_tickets`, `get_ticket` | The leaf's board: this board's copies (`syncedFromCommandNode`) and tickets made only there. Disconnected: this board, with a note. | The leaf's board. Disconnected: refused. |
| `update_ticket`, `add_ticket_comment` | A ticket of this board is changed here and synced; a ticket made only on the leaf is changed there. | Changed on the leaf. Disconnected: refused. |

The Linear tools (`list_linear_issues` and the rest, [tickets.md](tickets.md#linear))
act on the project's linked Linear board with this machine's own key; with a
`nodeId` they run on the coordinator's project on that machine through
`invoke_on_node`, which reads the same board with that machine's key.

The label tools (`list_ticket_labels`, `create_ticket_label`, `set_ticket_label`)
and `delete_ticket` take no `nodeId`: they act on this board, whose labels and
deletions sync with the tickets ([tickets.md](tickets.md#deleting-a-ticket)).
To label a ticket that exists only on a leaf, pass `labels` to `update_ticket`
with that `nodeId`.

`start_build_pipeline` with a `nodeId` and a ticket of this board syncs the
leaf first (refusing if that does not finish) and starts the build there
under the same id; the ticket then shows where its build runs (`runsOn` in
ticket reads, a machine chip on the board). Ticket summaries carry `runsOn`
for work on another machine. The answer comes once the leaf has recorded the
build, before its environment exists
([Starting work on another machine answers in time](#starting-work-on-another-machine-answers-in-time)).

**Offline.** Ticket changes for a disconnected leaf wait on this board and
reach it in order on reconnect. Launches, builds, Multi Reviews and the other
environment and workflow tools on a disconnected node are refused with a
message saying they are not queued: run hours later, a launch would start
from a stale base commit, and an outcome lost to a disconnect could not be
resolved without risking running it twice. Retry when the node reconnects
(`list_nodes`), or use another machine. The refusal speaks for its own call
only: when an earlier call with the same `requestId` got no answer, the message
says to repeat that call first.

**Reconnect wake.** A refusal records only who tried: the coordinator, and
the node (`note_coordinator_node_unavailable` from the control MCP's node
gate, or `coordinatorNodeTarget` in the backend). When that node connects
again (the same transition that collects its mail and syncs its tickets,
`NodeCoordination.onNodeConnected`), each coordinator that tried it gets one
system message in its main conversation, "Machine … reconnected", saying
nothing was started or queued and to take a fresh base from
`get_launch_options` before retrying (`coordinator/node-reconnect-wakes.ts`).
The record is in memory and bounded (64 nodes, 32 coordinators each); an
attempt older than 24 hours is dropped unannounced, and a restart forgets
them, since the coordinator already holds the refusal it was given.

## One main coordinator, and side agents

A project has exactly one **main** coordinator conversation
(`CoordinatorConversation.role`). Every worker reports to it and it owns all
delegation. Any agent reaches it at the mail address `"coordinator"`
(`COORDINATOR_MAIL_ADDRESS`), which resolves to whichever conversation is the
main right now; an address of a conversation that has since closed is
redirected there too.

A conversation's provider is fixed once it has a session, so changing the
coordinator's agent means a new main conversation. **Change agent**, a button
on the assigned main tab and an item in its tab menu, does that after a
confirmation. By default it closes the main first. **Keep this conversation as a
side agent** instead changes the assigned main's role and opens its replacement
in one workspace write. The old tab stays beside it with its provider session
and history. Its bridge retires so it reconnects with side permissions. Pending
main mail, worker replies and open delegations follow the new main.

Conversion holds the environment fence against new prompts and mail injects
(`beginCoordinatorConversion`) from its live-work check until the old bridge
is retired, so no turn can start on a bridge it is about to stop. It refuses
while live work is observed or a submission is still being acknowledged.
Retirement (credential revocation and the bridge stop) runs as soon as the
role is written, before the snapshot reads that follow. Work that appears by
then is never killed: the stop is skipped. A coordinator bridge records the
role it was launched with, so a skipped or failed stop still cannot be
reused for the side tab: the next start refuses a new turn while the old
bridge is busy and replaces it once idle. `closeUnused` closes empty,
unassigned side composers in the same write, as it does for a new
conversation, so they cannot fill the conversation limit.

The converted conversation keeps the mail its own session asked for: its
side-owned self-reminders and the answers of suborks it started (before or
after conversion) reach its own inbox. Other agent and system mail addressed
to it goes to the current main. The wakes it admitted while it was main still
count against the hourly wake limit of its successor's pairs, so converting
cannot release held mail early.
Both paths open a fresh, unassigned main in the
same tab group and tab position, whose composer offers
every qualified platform. If agent mail arrives before the user picks one, that
new main is given the default agent as described below. Once side agents are
open, the main tab shows a **Main** label, also in its accessible name.
The renderer retains the replacement slot while creation is pending; if creation
fails after a successful close, it publishes the closed snapshot and reports the
error. Tab close actions are unavailable while a conversation action is pending.

Closing the main tab without Change agent asks first, and nothing reopens it on
its own until it is needed: the next agent mail to the coordinator, or a worker's
delegation wake, starts a new main with the repository's default agent
(`CoordinatorService.ensureMainConversation`) and moves onto it the work the
closed one still owed a report for (open delegations, unreported workflows).
A notice about a new event starts one too. A sweep of older state does not: it
waits for the next main, so finished work from long-closed conversations cannot
wake a fresh coordinator after a restart. See
[Who hears a notice](#who-hears-a-notice). With no main open, the toolbar action
reads **Start Coordinator**. Orkestrator's home is the exception: it takes no
mail but updates addressed to the conversation that asked for the work, so after
a close the user opens its next main with Start Coordinator. Its close button,
close dialog and empty pane say that instead.

Reading a coordinator (`CoordinatorService.get`, so `get_project_coordinator`,
the panel's view and every coordinator `read_messages`) repairs nothing and
writes nothing. The work and mail closed conversations leave behind move to the
main at three points instead (`coordinator/closed-conversations.ts`): when a main
opens, when a conversation closes, and on the 60-second `coordinator-repair`
sweep. Every path that opens a main goes through `ensureMainConversation`: mail,
wakes and notices directly, and a new coordinator in `ensure` and
`createConversation` with no main open through its `opened` form, which keeps
the new main unassigned and leaves open side conversations their own work. The
sweep syncs mailboxes and reads the owed delegations once for every coordinator,
not once each, and re-reads the open delegations only after the store has
changed (`coordinator/open-delegations.ts`). A main that appears any other way
(a legacy record given a role on read, a restored store) takes the mail over on
that sweep, up to a minute later.

An open main that has never run has no agent until its first prompt, so it can
neither read mail nor be woken for it. Mail from an agent in its own project, or
a delegation wake, assigns it the default agent the same way, and mail already
filed for it is delivered. A new notice does too, but a sweep of older state and
a machine-wide notice do not. Until it has an agent, the conversation shows a
banner saying the mail is waiting.

Every other conversation is a **side agent**, named Side 1, Side 2… (the lowest
free number). A side agent reads the project and Orkestrator state (its
credential carries only the `discovery`, `mail` and `schedules` capabilities
(`coordinatorRoleCapabilities` in `coordinator/agent-access.ts`), so it launches
nothing, graphs included; `ask_agents` is on `discovery` because a subork is
read-only and answers only its asker), and exchanges mail with the main coordinator only:
the mail store refuses side ↔ worker and side ↔ peer mail in both
directions. The user may still write to it.

Records from before roles migrate when read (`normalizeCoordinatorRoles`): the
selected conversation, else the oldest with an agent, becomes main and the
others become side agents. Nothing is closed. Workers a former conversation
launched belong to the main.

At most 16 conversations may be open, the main included. A new conversation
starts unassigned, so empty composers could fill that limit: **New side agent**
therefore names the unassigned side agents whose composer is empty in this
window (`unusedCoordinatorConversationIds`, which reads the live draft and so
covers text typed in the last few hundred milliseconds), and
`createConversation({ closeUnused })` closes, in the same write, each one the
backend agrees was never used: unassigned, no provider session, no saved draft
with text, mentions, attachments or annotations, no mail and no owned work. The
main coordinator is never closed this way, and a caller that names nothing
(the CLI, an older client) closes nothing.

## Tab groups

Conversation tabs split into tab groups the same way environment panes do:
drag a tab onto another group's strip to move it, or onto a pane edge to open
a new group beside or below it, so a side agent can sit next to the main
coordinator. Dividers resize, and a group closes when its last tab leaves.
Each group has its own **New side agent** action, and a new conversation
joins whichever group is focused. On a phone the action shows only its icon,
because the strip scrolls.

Each strip is a `tablist` of `role="tab"` buttons; the draggable shell around
a tab takes no role or tab stop of its own, and each group's content is the
`tabpanel` its front tab labels. Arrow keys, Home and End move between a
strip's tabs, Enter or Space selects one. The keyboard drag sensor is left out
because it claims Enter and Space, so moving a tab without a pointer goes
through the tab's menu (right-click, the context-menu key or Shift+F10): **Move
to new group** and **Move to group N** call the same layout functions a drop
does (`splitCoordinatorPaneAtEdge`, `moveCoordinatorConversation`).

An environment's strip (`DraggableTabBar`, `DraggableTab`) is also a `tablist`
over a `tabpanel`, built differently: the draggable shell is itself the
`role="tab"` element, with its close button out of the tab order, and it keeps
the keyboard drag sensor. Arrow keys, Home and End move between tabs, Enter
selects, Space picks the tab up to drag it, Delete closes it and the context-menu
key or Shift+F10 opens its menu.

The arrangement is presentation, edited by the renderer
(`apps/web/src/lib/coordinator-pane-layout.ts`) and stored by the backend per
project (`get/save_coordinator_pane_layout`, `@orkestrator/protocol/coordinator-pane-layout`),
so every client shows the same groups. A save is a compare-and-swap on the
record's revision: when another client saved first the save answers `conflict`
with the stored record and the renderer adopts it, which is why a layout change
lost in that race is not retried. Other clients hear `coordinator-pane-layout`
and re-read. A browser's earlier local copy is imported once at revision 0, so it
never replaces a layout already stored, and then deleted; against a backend
without the capability the layout stays in that copy. Until a read of the
stored layout (or of the backend's capabilities) succeeds, the panel shows no
groups and saves nothing: a default grouping reconciled from "nothing known"
would otherwise be saved over the user's groups. It shows **Could not load the
tab groups** with **Retry now** instead, reads again after 1, 3 and 10 seconds,
and then on the next resync, safety check, mount or Retry
(`coordinatorPaneLayoutStore.ts`). It never opens or closes a
conversation; on every snapshot it is reconciled against the backend's open set,
dropping closed conversations and placing new ones. Focusing a group selects its front
conversation (`selectCoordinatorConversation`), and a selection made elsewhere
brings that conversation to the front of its group. A press or focus inside a
tab strip does not focus the group first: a tab selects itself, so a click on a
tab in another group writes one selection rather than the group's front tab
and then the clicked one, and every finished drag focuses the group the tab
landed in or started from (`coordinatorDragEndChange`), since a drag does not
click. Only each group's front
conversation is mounted.

## Activity indicator

While a coordinator works, it shows the same spinner an environment row's
marker draws: around the whole **Coordinator** tab in the project navigation,
and around the leading icon of the project's sidebar heading (the coordinator's
own icon when the project has none, shown only while it is active). A
conversation waiting on the user pulses yellow on those same icons instead;
a request in any open conversation takes priority over a working sibling,
main and side agents alike.

A parked provider request waits until the provider releases it. For Codex,
an inline question also asks for attention while its card is active. The
observer excludes queued or sent answers, dismissed cards and questions marked
done in Actions. Clearing a Done mark only restores a still-open card. An ordinary user prompt
or steer supersedes the inline questions above it once its delivery is
proven: on acceptance, or when an ambiguous dispatch or steer is later
reconciled as delivered (including a steer that only a status read confirms,
or one whose turn finished before its row was placed). Questions Codex
ordered after a steer stay open. Answering a specific card leaves the others
open, as do mail, goal turns and the end of a turn. The bridge reports at
most the newest 64 question IDs; the observer keeps an unanswered ID a full
list has pushed out only while the bridge's `asyncQuestionEpoch` is
unchanged, and the bridge advances it whenever a card is withdrawn (a
rewind, a superseding follow-up). When the bridge drops the transcript
or restarts, the coordinator index is rebuilt from structured cards on
replay. Codex currently restores the question text without the form, so a
saved item ID alone cannot light the icon. Workers keep their existing
question history. The `mark_question` and `mark_topic` tools create Actions
cards separately and do not set the activity state.

The state comes from the backend's activity observer, the same observation
mail delivery and the environment markers read
(`list_coordinator_activity`, `@orkestrator/protocol/coordinator-activity`).
It reads retained observations only, so it never starts, attaches, hydrates
or touches a session. The renderer projection
(`apps/web/src/stores/coordinatorActivityStore.ts`) re-reads it on a
coordinator session's activity transition, a coordinator session record
change (a dispatch), a coordinator workspace change, and the transport's
resync and safety checks, which also recover a missed hint. Each spinner
uses the activity store for its node scope.

The same read answers, per project, when the user last prompted its
coordinator (`lastUserPromptAt`): the newest `lastUserTurnStartedAt` of its
conversations, closed ones included. A user turn advances the timestamp.
A mail turn preserves it, including a legacy user-origin time recorded in
`lastTurnStartedAt`. Node project summaries also carry that time, so the
sidebar's **Most recent** project order includes other machines' coordinators
([federation.md](federation.md)).

## Project home

The files pane works on the project board too. With a project selected and no
environment, the toggle (⌘E) opens the pane on **All files** for the project's
own checkout (`Project.localPath`); reads go straight to that path. A file
dropped, moved, created, reverted or deleted there is applied to the checkout
itself, never to a worktree, and appears under **Changes** like any edit.

Every file mutation and every session needs an environment record, so the
checkout is represented by one **project home** environment per project
(`projectHome: true`, `apps/backend/src/core/project-home-environment.ts`). It
is a local environment whose `worktreePath` is the canonical repository root.
`ensure_project_home_environment` creates it on first use and re-reads the
checkout's current branch on every call. It has no sidebar row: selecting a
project with a checkout activates its home (`useProjectHomeActivation`), except
that a link in a transcript shows the home without starting it
([environment-links.md](environment-links.md#what-a-click-does)). The
toolbar then shows the ordinary environment controls, acting on the home, so
Review, Multi Review, its Address Findings session and Create PR run directly on the main
checkout. The project tabs sit on a row beneath: **Home** shows the home's own
tabs, and Coordinator, Kanban, GitHub, Linear and Features cover them with a
board panel. The home's tabs stay mounted under the board, so a tab launched
from the toolbar while a board panel is showing switches the page to **Home**.
The PR prompt branches off the base branch before committing when the checkout
is on it, and the stored branch follows the checkout after each agent turn.

The project home is a writable environment, not a coordinator, and is never a
disposable workspace. These invariants are enforced by the backend:

- `projectHome` is set only at creation; `updateEnvironment` cannot set it.
- Start never creates a worktree for it and setup scripts never run against it.
- A rename changes the display name only, never the checked-out branch.
- Deleting it removes the record and runtime state; the cleanup entry schedules
  neither the worktree nor the branch step.
- A coordinator credential cannot target it (scoped invoker, Multi Review
  launch, and address), because that would let a read-only coordinator delegate
  writes into the checkout it may only read. The one exception is a message,
  which needs a reason and usually the user's approval; see
  [Messaging the project home](#messaging-the-project-home). Its row in a
  coordinator's `list_environments` carries `projectHome: true`, so the model can
  tell it from a worker before acting on it; a worker's row has no such field, and
  operator reads are unchanged.

## Choosing an agent

A conversation has no agent until its first prompt. The composer offers every
platform this machine qualifies, with the repository default preselected, and
the first send binds the conversation to whichever was chosen. That binding is
one-way: the transcript and rollout belong to that platform, so a different one
means a new conversation. Re-assignment is allowed only while the first send has
not yet reached a provider, so a failed start does not strand the conversation.

There is no silent fallback and no silent provider substitution. Control MCP may
be disabled globally; chat remains read-only and usable, while the page shows
that delegation controls are unavailable. Agent messaging may be off too, and
then every wake a delegation would need is held until it returns: the context
tells the coordinator delegation is unavailable, and the toolbar says "Delegation
unavailable: agent messaging is off" from the snapshot's `agentMessaging`
([Delegation round trip](#delegation-round-trip)).

## What the panel explains

The coordinator works unlike any other tab, so the panel says how in the
places the user acts:

- **First-run card.** The empty main composer shows a dismissible card
  (`CoordinatorIntroCard` in `CoordinatorIntro.tsx`): the coordinator reads
  the checkout but never changes it, hands changes to build pipelines and
  prompt environments and is woken when they finish, side agents are extra
  read-only chats, and Change agent switches provider with the workers
  carried over. Dismissal is a per-user view preference in the UI store
  (`coordinatorIntroDismissed`), not per project, since the model does not
  vary by project. The toolbar's **?** shows the same lines as a menu
  whatever the conversation's state. On a phone that menu also holds the
  toolbar badge's content (see **The read-only tier** below).
- **Side agents.** **New side agent**'s tooltip and a side composer's hint
  say that a side agent can read the project and talk to the main but cannot
  launch workers. On desktop a side composer has its own placeholder ("Ask a question
  about this project. …") rather than the main's "What would you like to get
  done? …", and no starter prompts.
- **`@` and `!`.** On mobile (up to 767px), main and side chats use the shared
  chat placeholder "@ to mention, ! to run a command" once an agent is
  assigned; before that the hint is "@ to mention a file", because a first
  message cannot be a `!` command (below). On desktop, each
  project coordinator placeholder ends with "Type
  @ to mention a file or environment, or start with ! to run a command
  yourself.", so the guidance shows in the empty box and is out of the way
  once the user types. The `@` menu lists the project's environments above
  its files, with machines between them once another one is registered (see
  [Environment mentions](#environment-mentions)).
  The main composer has no hint line under it and the panel has no footer:
  where changes run is the toolbar badge's job. A first message cannot be a
  command (see [User `!` commands](#user--commands)); the rule is shown
  inline under the composer, with the text kept, until the text no longer
  starts with `!`.
- **The read-only tier.** The toolbar badge ("Changes run in isolated
  environments") is coloured text with no box around it; only its tier pill
  keeps an outline. It names the selected
  conversation's tier as a pill ("Read-only · Enforced",
  "Read-only · Provider-configured", "Read-only · Advisory"); only an
  `advisory` platform is called advisory. The badge opens a menu, so it
  works by touch and keyboard, with the tier's one-sentence meaning from the
  table below, the checkout path and context revision, and a link to
  **Settings → Coordinator**, where the safety level is set. Orkestrator's
  badge shows the home path and links to the home folder switch in that section.
  On a phone a project coordinator's toolbar has no badge, so that it stays on
  one line: the **?** menu shows the badge's content above the first-run
  lines, and the **?** turns amber and names the tier in its accessible name
  when the tier is not `enforced`. Orkestrator's home has no **?** and keeps
  the badge.
  In the picker,
  each platform button keeps the tier in its accessible name and tooltip,
  and a platform with a qualification reason keeps its amber dot on the
  icon. Only the note above the models shows a tier pill for the platform in view,
  followed by the backend's qualification reason when available. Nothing
  appends a second "cannot verify" sentence to the reason.

## Provider qualification

Coordinator runs against the project's real checkout, so how strongly a
platform holds the read-only boundary is named rather than flattened to
available/unavailable. The single table is
`apps/backend/src/core/coordinator/providers.ts`. Every gate — workspace
service, runtime resolver, bridge launcher, trusted session input — consults
it. Its tier and reason come from the shared enforcement matrix
(`agentPolicyEnforcement` in `packages/protocol/src/graphs/capability-enforcement.ts`)
asked about the coordinator's own policy, so a graph node with a read-only
capability profile is rated by exactly the same rules as a coordinator.

| Tier | Meaning | Platforms |
| --- | --- | --- |
| `enforced` | The provider or the OS blocks the mutation whatever the agent attempts | Codex; Claude where its command sandbox can run commands (macOS; Linux whose bubblewrap can nest a user namespace, with `socat` on `PATH`); Pi |
| `provider-configured` | The SDK is told to deny, and exposes no way to verify it | OpenCode (see below), Cursor; Claude where the command sandbox cannot run commands (Windows; Linux without `bwrap` or `socat`, or whose policy refuses the nested namespace, such as Ubuntu's AppArmor `bwrap-userns-restrict`) |
| `advisory` | The agent is asked to request permission first; a tool that does not ask is not stopped | Grok |

The decisions behind each platform's tier, with the options weighed, are in
[`coordinator-read-only-decisions.md`](coordinator-read-only-decisions.md);
the facts they rest on are re-checked on every pin bump
([Re-check coordinator tier decisions](../development/upgrade-agents.md#re-check-coordinator-tier-decisions)).
Which platforms hold the coordinator rules in their system channel, and which
still repeat them in every turn's message, is in the table under
[The context block](#the-context-block).

**Settings → Coordinator → Coordinator safety level** chooses the weakest
tier this installation will offer. It defaults to `provider-configured`:
`enforced` and `provider-configured` platforms are offered, and `advisory`
stays opt-in for project coordinators. Orkestrator always excludes advisory platforms.

What each enforced platform actually does:

- **Codex** runs under a permission profile that denies the filesystem and the
  network inside the child process, with `sandbox: read-only`,
  `approvalPolicy: never`, and a private `CODEX_HOME` holding only `auth.json`.
  The bridge refuses to run a turn unless app-server echoes the profile back.
  Hosted web search is outside the profile, so its mode is set separately
  (`disabled`, or `cached` when research is on, never `live`), and the bridge
  refuses a thread unless `config/read` reports that mode. Its commands run Git
  with empty user and system settings, because the profile denies those files and
  macOS makes Git stop on them; the user's settings stay
  unread, and the profile never grants that file (`codex-config.ts`,
  `live-coordinator-skills.test.ts`). On macOS `XDG_CONFIG_HOME` is `/dev/null`
  too, so Git finds no ignore or attributes file of the user's and prints no
  warning about one. Do not set `core.excludesFile` or `core.attributesFile`
  through `GIT_CONFIG_COUNT` instead: those outrank the repository's own
  settings, which must keep working.
  `/usr/bin/git` on macOS only looks up the real Git through Xcode, and the
  profile refuses the file that would remember the answer, so each command took
  seconds. The bridge therefore finds the selected developer tools' Git once, at
  its start, and puts its folder first in the commands' `PATH`
  (`coordinator-git.ts`). Commands then run without a login shell, because
  macOS's login profile puts `/usr/bin` first again. They keep the directories the
  user's shell profile adds, because the backend asks the login shell for its
  `PATH` at startup (`fix-path.ts`) and the bridge inherits the answer; aliases
  and functions are not loaded. When a configured
  `shell_environment_policy.exclude` covers `PATH`, commands get only Git's folder
  and the system folders. The profile lets commands
  run but not see a Git outside `/Applications`, such as that of the Command Line
  Tools, and a shell skips a program it cannot see. For such a Git the bridge
  writes a launcher to `.orkestrator-git` in the conversation's attachment
  directory, which commands can already read. It writes none when a link stands in
  that path, and then Git stays the slow one. Without developer tools `PATH` and
  the login shell stay as they were. Do not look for Git with `xcrun`, which
  opens an install dialog on such a Mac, and do not grant the tools' folder.
- **Claude** runs with the SDK command sandbox on and `allowUnsandboxedCommands`
  off, a permission mode capped by the deny policy (`plan` while the composer
  is in plan mode, which a fresh coordinator composer selects, otherwise
  `default`; never `bypassPermissions`, see `claudePermissionMode`), with
  `canUseTool` refusing whatever reaches it. Not `dontAsk`: the pinned CLI
  refuses AskUserQuestion outright in `dontAsk`, so a coordinator could not ask
  the user anything. Then an allowlist that excludes every writing tool
  and WebFetch (and WebSearch unless research is on), `settingSources: []`, a private
  `CLAUDE_CONFIG_DIR` holding only the credential, managed settings that run
  no plugin or skill hook and no skill inline shell (see [Skills](#skills)),
  and a bridge-owned `PreToolUse` hook. The hook is the real boundary for
  shell: it allows a fixed
  list of reading commands (also as the commands of a `;`, `&&`, `||` list or
  plain pipe, quoted or not, each checked on its own and run as the words
  checked; file patterns are expanded by the hook, and output may go to
  `/dev/null`) and refuses any other redirection, substitution, `cd` or `git -C`
  outside the checkout, Git reads from nested repositories, writing arguments
  (`uniq in out`, `sort -o`, `git diff --output`), path-qualified programs and the
  network-only `gh`, `curl` and `git ls-remote`. The SDK sandbox's default lets
  a command write its working directory, so the coordinator sandbox denies
  writes to the checkout (`filesystem.denyWrite`); before that, `uniq in.txt
  out.txt` wrote the checkout of an `enforced` Claude coordinator.
  `defaultCoordinatorHostCapabilities` decides whether the sandbox can run
  commands: always on macOS, never on Windows, where the pinned CLI's sandbox
  sits behind a vendor flag that is off, and on Linux by running the probe in
  [Claude's sandbox on Linux](#claudes-sandbox-on-linux). Elsewhere Claude is
  `provider-configured`, and the reason the picker shows names the cause. The
  launcher passes the same answer to the bridge as process authority
  (`ORKESTRATOR_COORDINATOR_COMMAND_SANDBOX`, `required` or `unavailable`;
  absent reads as `required`). `required` keeps `failIfUnavailable` on, so a
  sandbox that fails to start fails the turn, and the bridge refuses the turn
  up front if its own probe fails. `unavailable` leaves the sandbox off and
  the hook is the boundary: the CLI decides availability from the programs
  alone, so asking for a sandbox the probe found broken would start it and
  fail every command.

  A Claude coordinator also cannot read Orkestrator's data directory, which holds
  the operator credentials (`control-mcp.json`), the provider secrets
  (`config.json` and its backups), the database and every account's login. The
  launcher names the directory in
  `ORKESTRATOR_COORDINATOR_PROTECTED_DATA_DIR`; `coordinatorReadBoundary` turns it
  into `filesystem.denyRead`, with `filesystem.allowRead` carving back what the
  turn is meant to read: that conversation's own Claude home (saved tool results
  and memory; it never holds a login), its attachment directory, the skills
  directory it was given, the checkout, and the managed toolchains (executables
  only, and a shell's `rg` execs the CLI from there). The whole directory is denied
  rather than a list of files, because a list goes stale silently when a store adds
  a secret, while a missing allowance fails loudly. `allowRead` wins over `denyRead`.
  The sandbox reaches commands only, so the read-only hook refuses the same paths
  in `Read`, `Grep` and `Glob`, resolving links and refusing a search rooted above
  the directory. It also refuses a command naming such a path, and, with no sandbox
  behind it, one rooted above the directory. That is proven on the pinned CLI on
  Seatbelt and on bubblewrap (Linux, 2026-11-06), against a fixture directory and
  a scripted model (`conformance-coordinator-read-boundary-live.test.ts`). Under
  bubblewrap a denied path reads as missing (`No such file or directory`): the
  directory is masked, with the allowances bound back in. A read-only review turn
  in a worker bridge gets no boundary, by decision (6080 (retired) task 4): that
  worker's ordinary turns read the directory anyway on a host environment, so
  bounding only its review turns would risk failing reviews without closing the
  gap. The scripted run does not cover skills or a large tool result written by
  a real MCP call: that live check is on the
  [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)
  (6080 (retired), Needs verification), and the qualification file is re-run on
  each CLI bump
  ([upgrade-agents.md](../development/upgrade-agents.md#re-check-coordinator-tier-decisions)).
- **Pi** blocks every tool outside its read-only set in its own `tool_call`
  gate, which runs in the bridge process and cannot be switched off by the
  workspace. The same gate refuses a coordinator's `read`, `grep`, `find` and
  `ls` that would reach the data directory (`read-boundary.ts`), resolving
  links, Pi's own path spellings (`@`, `~`, `file://`) and a search rooted above
  the directory (Pi's `grep` searches hidden directories). The checkout and the
  coordinator's attachment directory stay readable. A read-only Pi session has
  no shell, so this covers every built-in read; it is a tool-level check, not an
  OS boundary, which is why Pi stays `provider-configured`.

OpenCode denies through its own permission rules and runs its `plan` agent
(`opencode2/coordinator.ts`). A coordinator conversation's OpenCode server is
its own process, keyed by the conversation's runtime id, so the boundary is
held by that process's launch rather than by any session record:

- It is launched with `ORKESTRATOR_BRIDGE_EXECUTION_POLICY=coordinator-read-only`,
  the data directory, the research setting of the moment, and
  `OPENCODE_DISABLE_PROJECT_CONFIG=1`, so the checkout's `opencode.json`,
  `.opencode/` agents, commands, plugins and MCP servers never load. A changed
  research setting replaces an idle server.
- Its configuration directory (`opencode2/coordinator-config` under the data
  directory, never the ordinary one) holds the coordinator guard plugin
  (`opencode2/coordinator-plugin.ts`). In the server process, on every tool
  call a sub-agent's included, it refuses any tool outside the read-only set,
  the conversation's control tools and the research servers named at launch,
  whatever a session's stored rules say, and refuses a `read`, `grep`, `glob`
  or `list` that would reach the data directory, resolving links (OpenCode
  judges `external_directory` from the path as written, so a link in the
  checkout pointing into the data directory would otherwise be read). The
  checkout and the conversation's attachment directory stay readable.
- The backend keeps the launch's policy beside the process. The provider built
  for that server ignores a request's policy and a session's stored base:
  create, resume, policy synchronization and every turn write the coordinator
  rules (`opencode2/policy-rules.ts`, translated by `opencode2/permissions.ts`)
  and read them back before the prompt, pin the `plan` agent, and refuse
  provider commands (OpenCode 2 does not say which agent a command runs as).
  The conversation's Control MCP credential, the one its server was launched
  with, is registered as the location's `orkestrator` server, and the
  research servers as theirs.

This is qualified against the pinned 2.2.6 binary with a scripted model
(`opencode2-coordinator.live.test.ts`): no write, no command, no read of the
data directory directly, through a link or from a sub-agent, the control and
research tools reached, a session widened behind the backend's back refused
by the server and restated by the next turn, and the project configuration
not loaded where a server without the switch loads it. The tier stays
`provider-configured`: the live coordinator suite has not been run against
OpenCode 2 with a real model, and the server process itself runs unsandboxed
(its boundary is OpenCode's rules plus the in-process gate, not an OS
sandbox). Before 2026-11-11 a coordinator could also run on OpenCode 1.x,
which always loaded the checkout's project configuration and held the data
directory with a read-boundary plugin (`git show
5f4e27b1c:apps/backend/src/core/opencode-read-boundary-plugin.ts`).

Cursor requires a sandbox and uses a closed tool allowlist. The 1.6.1
`onToolApproval` callback covers only operations that ask, so it cannot
verify every call. The coordinator stays `provider-configured` and runs
without an approval handler. The SDK has no hook that sees every
built-in tool's path, so a coordinator's agent runs `read`, `grep` (which also
serves `glob`) and `ls` on the bridge's own executors
(`local.resourceProviderOptions`; `bridges/cursor-bridge/src/read-boundary.ts`
and `read-tools.ts`). They refuse a path inside the data directory, directly or
through a link, and check every file a search or listing rooted above it would
return, since searches follow links; the checkout and the coordinator's
attachment directory stay readable. The read executor also serves an MCP call's
`$file:` arguments. The executor shapes are unpublished SDK internals, so this
is proven only against fakes and the SDK's own message descriptors until a live
Cursor turn qualifies it (to-do 7400, retired 2026-11-10; the billed turn is
on the manual-test checklist, to-do 7568).

Grok deny-policy children load a private agent profile that removes `write`,
`search_replace`, `run_terminal_cmd`, built-in subagents and 1.0.67's `monitor`
waiting tool, with `--no-leader`
so a shared process cannot bypass it. This also covers read-only review turns.
Remaining ACP permission requests, including MCP calls, are refused by choosing
`reject_once`. Other tools that never ask remain advisory, among them xAI's
hosted X search tools (`x_keyword_search`, `x_semantic_search`,
`x_user_search`, `x_thread_fetch`), which neither the profile nor
`--disallowed-tools` removes on 1.0.67. Grok
1.0.52 ends its turn on any answer except allow, so the bridge then sends the
same session a fixed continuation saying the call was refused and must not be
retried (`POLICY_DENIAL_CONTINUATION`, `acp-prompt.ts`). Only a coordinator
also gets the worker offer in that continuation (one beside Orkestrator, the
offer to pass the work on). The continuation
counts as part of the same turn, and a turn gets at most eight. Without it, a
Grok coordinator stopped at its first refused tool and never answered.
Nothing keeps a Grok coordinator's own reading tools out of the data
directory; the bridge's `fs/read_text_file` is confined to the workspace
already. Whether those tools ask permission first, which would let the bridge
refuse a data-directory read in its answer, has not been observed: the
`data-dir-reads` variant of `scripts/coordinator-probes/grok-web-tools-probe.mjs`
answers it in one signed-in run
([7401](../todo/coordinator-and-multi-review/7401-grok-coordinator-data-dir-reads.md)).

The coordinator policy names operations, not one provider's tool strings:
`capabilityPolicy.deny` is `file.write`, `file.patch`, `shell.mutate`, and
`network`. Each bridge translates that list. `capabilityPolicy.allow` carves
exceptions out of it; the only one is `web.search` (see below). `toolPolicy`
stays Codex-shaped and is also the user-override surface, so it cannot carry
the translation.

### Network and web research

In every research mode the coordinator's `Network:` line tells it to offer a
worker environment for work that needs commands or network access it lacks.
It describes the task and any need for full network access, then launches
once the user agrees or has already clearly requested the work. Quick reads
and available research stay with the coordinator. The offer requires worker
controls. Read-only reviewers get no such instruction.

A sandbox or firewall on this machine only sees what the agent's own commands
send. Hosted web tools run on the vendor's servers, so they reach the internet
whatever the sandbox says. A live run once showed a Codex coordinator opening
`https://example.com` through hosted search while its permission profile had
the network off. So a `network` denial (`nativeAgentPolicyDeniesNetwork`)
covers hosted tools as well as commands, and each bridge removes them in its
provider's own terms.

**Settings → Coordinator → Coordinator web research** reopens one part of
that on purpose. Commands stay off the network and hosted page fetches stay
off in every mode, because a URL the agent opens can carry data out to
whoever owns the page:

| Mode | Coordinator gets |
| --- | --- |
| Web search and research servers (default) | Hosted web search, plus the remote research MCP servers the user lists (Context7 by default) |
| Web search only | Hosted web search |
| Off | Neither |

The backend passes the setting to each coordinator bridge at launch as process
authority (`ORKESTRATOR_COORDINATOR_WEB_RESEARCH`,
`ORKESTRATOR_COORDINATOR_RESEARCH_MCP`), like the execution policy, so a
change applies when a conversation's agent next starts. Worker bridges never
receive either variable, even one inherited by the backend. The policy carries
the result as `capabilityPolicy.allow: ["web.search"]`; a bridge or a stored
record that predates `allow` ignores it and keeps search off.

Research servers are HTTPS only, named with lowercase letters, digits and
hyphens (`orkestrator*` is reserved), at most eight. A local (stdio) server is
refused: it would be a program running on this machine outside every sandbox.
Orkestrator injects each one itself, never from a file the checkout can edit.

| Platform | Search | Page fetch | Research servers |
| --- | --- | --- | --- |
| Codex | `web_search = "cached"` when allowed, else `"disabled"`; `features.standalone_web_search = false`. The engine reads the mode back through `config/read` once per app-server generation and refuses the thread on any other value. `cached` serves pages only from OpenAI's index: a live run had it refuse a fresh URL with "Cache miss" while `live` opened it. | No separate tool; `live` mode is never used | Process `-c mcp_servers.<name>` overrides, tools approved |
| Claude | WebSearch on the allowlist when allowed, else in `disallowedTools` and refused by the hook | WebFetch denied by name and by the hook | Added to the inline MCP set, `mcp__<name>__*` on the allowlist and the hook |
| OpenCode | `websearch` and `codesearch` allowed by name when allowed, else denied | `webfetch` denied after every allow; `task` subagents inherit it | Registered on the coordinator's own OpenCode server before its first turn (`PUT /api/experimental/mcp/<name>`); a server that does not connect is left out. The backend lists each server's tools itself and allows exactly `<name>_<tool>`, leaving out an id another listed server named `<name>_…` could also produce (`opencode2/research-tools.ts`, called from `opencode2/coordinator.ts`) |
| Cursor | `webSearch` joins the read-only allowlist when allowed | `webFetch` never on the allowlist | Hosted in-process as `<name>__<tool>` custom tools beside Orkestrator's, because a sandboxed read-only attach cannot call an HTTP MCP server; published under their own server name (`hostResearchCustomTools`) |
| Grok | Off. On 1.0.67 the hosted `web_search` carries `open_page` and `open_page_with_find`, which open any URL, and neither the agent profile nor `--disallowed-tools` removes them (`scripts/coordinator-probes/grok-web-tools-probe.mjs`), so search there is fetch. `--disable-web-search` removes all three; `GROK_WEB_FETCH=0` removes only the client `web_fetch`. Also `--no-leader`, so a shared leader that ignores the flag is never used | Off | None |
| Pi | No hosted search | None; the read-only gate is a name allowlist, so an extension's web tool is refused | Connected by the bridge-owned MCP client in a coordinator process only (`research` scope, reserved like `orkestrator` so a `mcp.json` entry cannot stand in), and admitted by the gate by exact registered name |

The coordinator context tells the agent which of these it has, that commands
and live page fetches are off, and to report a tool as refused only after a
call was refused. It also says to keep its own work to quick reads and
searches, with `git grep` in a shell (Cursor and Pi coordinators have a search
tool and no shell), and to delegate anything more serious to a worker.

The agent information panel reads "no network, web search and web fetch off",
or "no network except hosted web search, web fetch off" when search is
allowed. A `restricted` network without a `network` denial still reads
"restricted network", because hosted tools stay available there.

Every coordinator bridge is launched with
`ORKESTRATOR_BRIDGE_EXECUTION_POLICY=coordinator-read-only`. That is process
authority: the bridge replaces whatever policy a request body or a persisted
record carries, so a permissive record cannot survive a restart and widen a live
conversation.

### Skills

A project coordinator can load and invoke the user's own skills and the project's,
the ones a worker sees, so that a procedure such as this repository's
`.claude/skills/release` is followed rather than improvised. A skill is
instructions, but it can also carry parts that run or grant, so each platform
loads skills only where those parts stay inside the boundary.

**Claude.** With `settingSources: []` the pinned CLI (2.1.309) reads no
skills directory at all: not `$CLAUDE_CONFIG_DIR/skills`, not `.claude/skills`,
whatever the `skills` or `additionalDirectories` options say. Turning on the
`user` or `project` source would also load that layer's hooks, permissions,
`env`, MCP servers and CLAUDE.md, so the bridge hands each directory over
through the one channel the CLI still honours, the inline plugin set
(`coordinator-skills.ts`):

- **Two generated plugins.** `user-skills` mirrors the directory a worker on
  the active account reads (`<account home>/skills`, else
  `$CLAUDE_CONFIG_DIR/skills` or `~/.claude/skills`), which the launcher names
  in `ORKESTRATOR_COORDINATOR_CLAUDE_USER_SKILLS_DIR` because the bridge's own
  `CLAUDE_CONFIG_DIR` is the private one. `project-skills` mirrors the
  coordinator's own checkout's `.claude/skills`, the project's main checkout,
  whether or not git tracks it. This repository ignores `.claude/`, so a skill
  there that is not force-tracked reaches the coordinator but not a worker in
  a worktree, which has only tracked files. Their skills are listed as
  `user-skills:<name>` and `project-skills:<name>`. Worker launches never
  inherit the variable, and a read-only review turn in a worker bridge loads
  neither plugin.
- **Mirrored, not linked.** Each `SKILL.md` is rewritten with only `name`,
  `description`, `when_to_use`, `argument-hint`, `arguments`,
  `disable-model-invocation`, `user-invocable` and `version`, parsed with
  Bun's YAML parser and re-serialised as JSON scalars, so nothing of the
  original syntax reaches the CLI's parser. Dropped are `hooks` (registered as
  session hooks when the skill runs; a command hook runs outside the sandbox),
  `allowed-tools` (granted without `canUseTool`), `context`/`agent`, `model`
  and the rest. Frontmatter that does not parse skips the skill. Every other
  file is a symbolic link to the original, so references and scripts stay
  readable.
- **Allowed by name.** The allowlist names each mirrored skill
  (`Skill(project-skills:release)`). A skill from another inline plugin that
  declares hooks or tool grants reached `canUseTool` in the probe, which
  refuses it under the deny policy; the user can still type its slash
  command.
- **Nothing in a skill runs.** Every read-only turn passes `managedSettings:
  { allowManagedHooksOnly: true, disableSkillShellExecution: true }`
  (`claudeManagedSettings`), including the command-discovery probe. That
  closes, for every inline plugin and not only the mirrors, three paths probed
  on 2.1.309 that the `PreToolUse` hook never sees: a plugin's
  `hooks/hooks.json` (its `SessionStart` and `UserPromptSubmit` command hooks
  ran in a coordinator-shaped session), a skill's frontmatter hooks, and a
  skill's `` !`cmd` ``, which runs before the model sees the skill and is
  checked only against that skill's own `allowed-tools`: `allowed-tools:
  Bash(touch:*)` plus `` !`touch x` `` wrote the checkout. The bridge's own
  hooks are SDK callbacks, which `allowManagedHooksOnly` keeps.
- **A grant cannot widen the tool set.** `allowed-tools` (on a typed slash
  command of an unmirrored plugin skill, which skips the Skill tool's
  permission check) grants without `canUseTool`, so a built-in the hook does
  not name would run. The capability translation therefore also denies, by
  name and in the hook, `EnterWorktree` and `ExitWorktree` (`file.write`),
  `PowerShell` (`shell.mutate`: the hook vets Bash commands only) and
  `RemoteTrigger` (`network`). Write and Edit were already denied by name,
  and a granted Bash still goes through the hook, which refuses running a
  skill's script (`bash scripts/x.sh`, `./x.sh` and path-qualified programs).
  A subagent a skill starts runs under the same hooks, deny rules and
  sandbox.
- **Launch identity.** Each mirror is content-addressed
  (`<plugin>-<digest>`), so adding, removing or editing a skill changes the
  plugin path. The launch fingerprint and the discovery cache compare plugin
  paths, so an idle warm CLI is replaced and one that still owes work refuses
  the prompt with a `plugins` conflict until it finishes. The four previous
  mirrors of each source stay for a CLI still running on one.

The proof against the real CLI is
`bun src/services/coordinator-skills.live-probe.ts` (claude-bridge; opt-in,
billed, uses the caller's login), which runs a hostile skill both mirrored and raw, through
the Skill tool and as a typed slash command, and reports that no hook, inline
shell, Write, Bash `touch` or worktree ran while the mirrored skill loaded.

**Other platforms.** Every project coordinator loads the user's skills from its own
platform's directories and the project's from the checkout, including the
checkout's `.claude/skills`, so a project that keeps its procedures there (as
this one does) is not invisible to a coordinator on another platform. What
runs in a skill stays inside that platform's read-only boundary.

| Platform | User skills | Project skills | How it holds |
| --- | --- | --- | --- |
| Codex | The account's `CODEX_HOME/skills`, which the launcher names in `ORKESTRATOR_COORDINATOR_CODEX_USER_SKILLS_DIR` because the coordinator's own `CODEX_HOME` is private, added with `skills/extraRoots/set` once per app-server generation; `~/.agents/skills`, which Codex lists from HOME | `.agents/skills` and `.codex/skills`, no longer disabled for a coordinator process (`codexLoadsProjectSkills`); `.claude/skills` as an extra root. The checkout stays pinned untrusted, so its config, hooks and MCP servers stay out | A Codex skill grants nothing; what it asks for runs as a command under the permission profile (no write, no network). The profile reads each user skill root and each skill it links to (`codexCoordinatorSkillReadRoots`): a link target is granted only when it holds a `SKILL.md` and is not HOME, `/` or an ancestor, and the checkout's own links are never followed. `features.skill_mcp_dependency_install` and `skill_env_var_dependency_prompt` are off. Proved by `live-coordinator-skills.test.ts` (no credits): the skills are listed and offered, a user skill is readable from a command, and a neighbouring file, the skill and the checkout stay unreadable or unwritable |
| Cursor | `~/.cursor`, `~/.agents`, `~/.claude`, `~/.codex` and `~/.grok` skills, Cursor's own list | The same five directories under the checkout | The SDK has no skills-only switch (the `user` layer also brings `~/.cursor/mcp.json`), so the bridge hosts one read-only tool, `orkestrator-skills__load` (`coordinator-skills.ts`), beside the Orkestrator and research tools: its description lists the skills, and a call returns a `SKILL.md` or a file inside that skill. A directory counts as a skill only with a `SKILL.md` and not as HOME, `/` or an ancestor; a file outside the skill's own directory is refused. The allowlist and sandbox are unchanged. The list is read at attach |
| OpenCode | OpenCode's own, `~/.claude` and `~/.agents` skills | `.opencode`, `.claude` and `.agents` skills | OpenCode discovers them itself; the `skill` permission is allowed. On 1.19.4 it only returned the `SKILL.md` and a file list, and a shipped script still needs the denied shell. Not rechecked on 2.x, including which project skill directories `OPENCODE_DISABLE_PROJECT_CONFIG=1` leaves out |
| Pi | `~/.pi/agent/skills` and `~/.agents/skills` (`noSkills: false` in a coordinator process) | `.pi/skills`, `.agents/skills` and `.claude/skills` as `additionalSkillPaths`, with the project still untrusted, so `.pi/` settings and extensions stay out | A Pi skill is markdown the model reads with `read`; extensions stay off and the read-only gate admits no tool that could run what a skill ships. `coordinator-skills.test.ts` (pi-bridge) runs it against the real SDK |
| Grok | Loaded from `~/.grok`, `~/.claude` and installed plugins; the coordinator has no private home | Gap: only through Grok's own folder trust, which also loads the checkout's hooks and MCP servers. The per-process overlay (`GROK_CONFIG`) applies `models` but drops a `skills` section, so `skills.paths` can be set only in the user's own `~/.grok/config.toml` (probed on 1.0.67) | Advisory tier. A checkout the user trusted in Grok already loads its hooks and MCP servers in the coordinator, a gap that predates skills |

### Claude's sandbox on Linux

The Claude CLI checks only that `bwrap` and `socat` are on `PATH`. It runs each
command under bubblewrap (`--unshare-user --unshare-pid … --proc /proc`) and,
inside that, its embedded `apply-seccomp` helper, which creates a second user
namespace with its own PID and mount namespaces. Ubuntu's AppArmor package
ships `/etc/apparmor.d/bwrap-userns-restrict` (profile `unpriv_bwrap`), which
lets bubblewrap create its namespace but strips capabilities from anything
nested in it. On such a host the sandbox starts and every command then fails
with `apply-seccomp: write /proc/self/setgroups (nested userns is
capability-restricted …): Permission denied`. This was seen on GitHub's Ubuntu
26.04 runner; neither `kernel.apparmor_restrict_unprivileged_userns=0` nor
`kernel.apparmor_restrict_unprivileged_unconfined=0` is enough.

So the probe runs what the CLI needs:
`claudeLinuxSandboxStatus` (`packages/protocol/src/node/claude-linux-sandbox.ts`)
runs `bwrap --new-session --die-with-parent --unshare-user --unshare-pid
--ro-bind / / --dev /dev --proc /proc -- unshare --user --map-root-user --pid
--mount --fork --mount-proc true`, and on failure `bwrap … -- true` to tell the
two stages apart. Each run is bounded at 5 seconds and the answer is reused for
5 minutes, so a host whose policy the user changes is re-read without a
restart. It fails closed: a host without `bwrap`, `socat` or `unshare`, whose
bubblewrap cannot create a user namespace, or whose nested namespace is
refused, is not sandboxed. The reason names the cause, and names
`bwrap-userns-restrict` when AppArmor is enabled and that profile is installed.

In a container environment the probe runs inside the container, where it
answers `missing-programs`: the image ships neither program. That was checked
with `docker exec` in a real environment container on 2026-11-10 (0145 (retired)
task 4), and the container's own bridge refused a provider-sandbox prompt
with 422. Installing the two packages would not help: under Docker's default
seccomp profile bubblewrap cannot create its user namespace (the CLI's own
availability check fails too), and without seccomp it cannot mount `/proc`
over Docker's masked one. The container is the sandbox there. A
[portable worker](portable-worker.md#command-sandbox) is a container too, but
its image ships both programs, and the probe is expected to pass under the
settings it runs with. Read-only turns, and sessions whose execution policy sets
`sandbox: "provider"`, can then use the sandbox on the worker itself. The probe
still decides on each host, and other sessions there run their commands without
the sandbox.

Three consumers use it:

- the backend's coordinator table, which reports Claude as
  `provider-configured` with that reason;
- the Claude bridge, which runs the probe where the CLI runs (the host, or
  inside a container) and refuses a turn that requires the sandbox: a session
  whose execution policy sets `sandbox: "provider"`, or a coordinator launched
  as `required`. The prompt route answers 422
  `{ kind: "sandbox-unavailable" }` before anything is journaled, and the
  backend shows the reason as the prompt's error
  (`claudeSandboxRefusal`, `bridges/claude-bridge/src/services/claude-execution-sandbox.ts`); and
- a read-only review turn in an ordinary bridge (a prompt with `readOnly`:
  Multi Review's consolidation and packaged reviewers, plan-mode fan-out
  reviewers), described next.

#### Read-only review turns without a working sandbox

Such a turn runs under `READ_ONLY_TURN_POLICY`, the coordinator's boundary,
but no launcher has qualified the host for it. It used to ask the CLI for a
required sandbox whatever the host, so the pinned CLI refused the whole turn
before any model call where `bwrap` or `socat` is missing (every container
environment: the image ships neither), and under AppArmor's `bwrap-userns-restrict` the
turn ran and every Bash call failed in `apply-seccomp`.

Now the bridge decides per turn (`claudeReadOnlyCommandSandbox`): a
coordinator process keeps its launcher's answer (absent reads as `required`);
otherwise macOS asks for Seatbelt, Linux follows the probe, and any other
platform has none. Where there is none, the turn runs with
`enabled: false, failIfUnavailable: false`, the way an `unavailable`
coordinator does. Everything else that holds the turn is unchanged: the
PreToolUse command hook, the reading-tool allowlist, the denied tools, the
`deny` approvals, `allowUnsandboxedCommands: false` and the `denyWrite` list
(inert without the sandbox, kept as intent). The turn is never refused for
it. The decision is part of the launch boundary, so a warm CLI launched under
the other answer is not joined.

The boundary is shown, not silent:

- **Agent Info.** While the turn runs, the reported policy says `sandbox:
  "none"` and its note adds `readOnlyCommandSandboxOffNote` with the probe's
  reason (`claudeReportedPolicy`, `readOnlyTurnReportedPolicy`).
- **Multi Review.** `GET /session/:id` carries `readOnlyCommandSandbox:
  { state: "off", reason }` until the next non-read-only turn; the backend
  reads it as `commandSandboxOff` on the session observation and keeps it on
  the reviewer (`ReviewerRecord.commandSandboxOff`) and on the consolidation
  step (`stepRuntimes.consolidate.commandSandboxOff`). The reviewer's and the
  consolidation step's inspector show it as a warning note. A restarted
  reviewer or step starts without it.
- **The reason names where it is.** In a container (`/.dockerenv` or
  `/run/.containerenv`) the probe says the sandbox cannot run "in this
  container" and that bubblewrap and socat are not in the container's image;
  only a host is told to install the packages, since nobody installs into an
  environment's image.

A read-only turn also loads no settings file, which dropped the model
connection a user sets in the user settings `env` (a gateway's base URL and
token, Bedrock or Vertex), so every reviewer answered "Not logged in". The
bridge now passes that file's connection entries, and nothing else from it,
to the turn's process environment (`read-only-connection-env.ts`; see
[credentials-and-models.md](../development/credentials-and-models.md)).
`apiKeyHelper` is not run: it is a command outside the hook. For the same
reason `AWS_PROFILE` is not taken, and a Bedrock connection that would make
the CLI resolve AWS profiles (whose `credential_process` is a command) is
withheld. A coordinator itself gets nothing from the file: its bridge's
`CLAUDE_CONFIG_DIR` is the coordinator's private, empty Claude home, and it
connects with the account token the backend hands it.

Without the sandbox a coordinator's hook refuses every Git command, because
a repository's Git configuration can run helpers (an external diff, a
textconv, `core.fsmonitor`). A packaged reviewer is told to run the
package's `diffCommand`, which is Git, so in a container it could not see
the change at all, and reviewers fell back to the sealed diff below without
being able to check files against the reviewed commit. Since 2026-11-14 a
reviewer's `readOnly` turn outside a coordinator process runs Git reads
hardened instead: the hook rewrites an admitted `git diff`, `show`, `log`
or `whatchanged` to carry `--no-ext-diff --no-textconv --submodule=short`
(blame: `--no-textconv`), and refuses `git status -v`, any user
`--submodule` and remerge diffs (`--remerge-diff`,
`--diff-merges=remerge`/`r`). Those three run a program no flag on the
command reaches: the staged diff, a `git diff` inside each submodule with the
submodule's own `diff.external`, and the configured `merge.<driver>.driver`.
The turn's environment already outranks `core.fsmonitor`, hooks, the GPG
programs and lazy fetches, and pins `diff.submodule=short` and
`log.diffMerges=separate` so the checkout cannot make a plain `git diff` or
`git log -m` do the same (`withReadOnlyGitConfig`); Git passes these entries
on to its submodule children. The rewrite reaches the CLI as a
decision-less `updatedInput`; `read-only-hardened-git.live.test.ts` proves
on the pinned CLI that the rewritten command is the one that runs, and
`read-only-policy-review-git.integration.test.ts` runs every admitted form
against real Git in a checkout configured with each helper. The residual is a filter driver the checkout's own
config names, which can run when a command reads worktree files; only the
environment's own writers can have configured one. A coordinator keeps
refusing Git, so its tier is unchanged. The backend still seals the reviewed diff as a file
beside the package when it builds it (`review/diff-artifact.ts`): it runs
the same `git diff --no-color --no-ext-diff --no-textconv --no-renames
<base>...<head>` the package names, writes it read-only and Git-excluded as
`review-diff-<sha256>.patch` in the round's artifact directory, records
`diffArtifact: { path, bytes, sha256 }` in the package, and checks its bytes
and digest with the package before each reviewer is dispatched. The
reviewer instructions say to read that file when the session refuses Git
(another agent's read-only session, or a Claude bridge older than this); an
OpenCode reviewer first tries the plain command once by itself
([agent-engines.md](agent-engines.md#an-opencode-reviewers-shell)), and a
Codex reviewer in a container reads it first. Which commands a read-only shell
runs, and why, is in
[Reading commands in read-only shells](agent-engines.md#reading-commands-in-read-only-shells). A
diff over 16 MiB, or one Git or the write could not produce, is left out
and the package's limitations say so; the review itself never fails for
it. The runner decodes the output as UTF-8. If it contains a replacement
character (including a literal U+FFFD), the backend leaves the artifact out
and records a fidelity limitation instead of sealing potentially altered bytes.

Proved by the bridge's session-manager and route tests with an injected probe
answer, and by the `read-only-*` cases of
`conformance-coordinator-sandbox-live.test.ts`, which hide `bwrap` and
`socat` from `PATH` and run the pinned CLI against a scripted endpoint; the
case that pins the CLI's own refusal of a required sandbox runs only on Linux
(all 19 cases passed on Linux on 2026-11-10). A real Multi Review in a
container environment, with two Claude reviewers and a Claude consolidation
on the image's real `claude` against a scripted Messages API, is
`container-multi-review-read-only.spec.ts` (passed 2026-11-10; see
[container qualification](../development/container-qualification.md)). Since
2026-11-13 that spec also holds each reviewer's submission until it has read
Reviewer 1's Agent Info during the running turn; on 2026-11-14 it passed on
Linux host A (x64, 16 cores; Arch Linux) on a disposable rootless daemon with
RootlessKit's host loopback, Claude CLI 2.1.319 in the image: Agent Info showed
"No sandbox, approvals denied" and "Claude's command sandbox cannot run commands
in this container" while the reviewer turn was held, and the reviewers and
consolidation then settled with the note on each. The display is also
pinned by `AgentInfoButton.reviewers.test.tsx`. Stock Ubuntu with AppArmor's
`bwrap-userns-restrict` passed in CI's restricted AppArmor phase
(`conformance-apparmor-live.test.ts`, 2026-11-11). Windows is a live check in
the [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).
The decisions behind this behaviour (A1 to A22) and every run are in to-do
0190 (retired), on 2026-11-14 (
`git show dc90609bf:docs/todo/agent-engines/0190-claude-read-only-turns-without-working-sandbox.md`).

Orkestrator never changes AppArmor policy and does not ship a profile. To get
`enforced` on such a host, an administrator chooses one of:

- **A local profile for bubblewrap that allows nested namespaces.** For
  example a profile in `/etc/apparmor.d/` attached to `/usr/bin/bwrap` that
  keeps `userns` and capabilities for its children instead of
  `bwrap-userns-restrict`'s capability-free `unpriv_bwrap`. This keeps the
  restriction for every other program. It also widens what any bubblewrap
  user (Flatpak, other sandboxes) may do inside its namespace, and the
  profile has to be kept in step with Ubuntu's own across upgrades.
- **Removing `bwrap-userns-restrict` (and `unprivileged_userns`) on a
  dedicated host**, with `apparmor_parser --remove`. CI does this, and sets
  both sysctls above to 0, on its disposable runner
  (`.github/workflows/ci.yml`); that is the tested combination. It removes Ubuntu's mitigation against unprivileged user
  namespace exploits for every program on the host, and the profiles return on
  the next boot unless they are disabled in `/etc/apparmor.d/disable/`.

Otherwise Claude still works as a `provider-configured` coordinator, with the
hook as its boundary, and an interactive session can run without the provider
sandbox.

A real container environment was probed on 2026-11-10: `missing-programs`,
and the container's bridge refuses a provider-sandbox prompt. Ubuntu 24.04's
runner has its own workflow (`claude-apparmor-qualification.yml`), whose
`stock` phase requires the tier and the pinned CLI to agree with whatever the
probe answers there.

#### Ubuntu 24.04 AppArmor evidence

Claude AppArmor qualification [42957075027](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/42957075027)
succeeded on 2026-11-11. Its artifact was no longer available on 2026-12-16.
The following observations come from the successful scheduled run
[44108113294](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/44108113294)
on `main` on 2026-11-17, artifact `claude-apparmor-ubuntu-2404-44108113294-1`.
Both reports say `passed` on Ubuntu 24.04.5 LTS, kernel `7.0.0-1014-aws`,
Claude Code 2.1.319. Both report `appArmorBwrapProfile: false`.

| Report | `expectation` | `probe` | `apparmor_restrict_unprivileged_userns` | `apparmor_restrict_unprivileged_unconfined` |
| --- | --- | --- | --- | --- |
| `stock.json` | `outer-refused` | `available: false`, `failure: user-namespace`, `bwrap: setting up uid map: Permission denied` | 1 | 0 |
| `remediated.json` | `available` | `available: true` | 0 | 0 |

Stock policy blocked the outer namespace. The backend reported
`provider-configured` and refused strict admission. The CLI refused the
sandbox-required turn before any model call. After remediation both tiers
were `enforced`. The default sandbox wrote successfully and the coordinator
could read but could not write to the checkout.

This completes 0145 (retired) task 3. The [manual checklist](../todo/manual-test/7568-manual-test-checklist.md)
retains the graphical desktop check. Debian and Fedora remain optional in
[0031](../todo/cross-cutting/0031-live-provider-and-platform-qualification.md).
Recheck namespace nesting at each [Claude upgrade](../development/upgrade-agents.md).

#### Codex read-only turns in a container

A Codex `readOnly` prompt asks Codex for its `read-only` sandbox, which on
Linux runs every shell command under bubblewrap in a new user namespace. An
environment's container refuses that namespace, so every command failed
before it started ("the sandbox cannot create a namespace"): a Codex
reviewer could not read its package or diff, submitted a blocked report
with no findings, and the review step still showed as complete.

The bridge now decides per turn (`codexReadOnlyCommandSandboxOff`,
`bridges/codex-bridge/src/codex-read-only-sandbox.ts`). A Linux bridge that
runs in a container runs the turn with `sandbox: "danger-full-access"` and
`approvalPolicy: "untrusted"`. It is in a container when the bridge process
sees `/.dockerenv` or `/run/.containerenv`, whatever the session's policy
says (a containerised environment can resolve to a `provider` or `none`
sandbox, for example with full network or under the `pipeline` policy id,
and bubblewrap is refused there all the same), or when the session's policy
is a container one (`sandbox: "container"`, or `interactive-container` under
a sandbox override). A host session that can see a marker (a Podman toolbox
or distrobox creates `/run/.containerenv`) is therefore treated as a
container too.

Under `untrusted` the pinned Codex (0.167.0) runs without asking only a
command an exec-policy `allow` rule matches; it has no built-in list of safe
commands any more, so every other command, reads included, asks
(`render_decision_for_unmatched_command` in `codex-rs/core/src/exec_policy.rs`).
Before the thread of such a turn starts, the bridge writes its own rules file,
`CODEX_HOME/rules/orkestrator-read-only.rules`
(`bridges/codex-bridge/src/codex-read-only-exec-rules.ts`), which Codex reads
whenever a thread starts or resumes. It allows `basename`, `cat`, `cmp`,
`comm`, `cut`, `dirname`, `echo`, `grep`, `head`, `ls`, `nl`, `pwd`,
`readlink`, `realpath`, `stat`, `tail` and `wc`, and `git status`,
`git rev-parse`, `git ls-files` and `git merge-base`, also chained with pipes,
`&&` or `;` inside `bash -lc`. A prefix rule lets any arguments follow, so
only programs none of whose options writes a file or runs another program are
listed: `rg` (`--pre`), `sed`, `find`, `awk`, `sort`, `xargs`, `env` and
`git diff`/`show`/`log` (`--output=<file>`) are not, nor is `diff`, whose `-l`
starts the system's `pr`. A second rule forbids `--help` straight after one of
the Git subcommands, because it starts the manual viewer; `-h` prints the usage.
It holds for every Codex session on that `CODEX_HOME`. A command with a
redirection, a subshell, a variable or an unquoted file pattern is not split into
plain commands, matches no rule and asks, so one pattern loses the whole command.
The thread's developer instructions name the allowed commands and these limits,
and a container reviewer's prompt (`withCodexReviewerShell`) tells it to read the
prepared diff first and not to run the package's `diffCommand`. Codex words the
refusal its model reads, so a declined command cannot name the part there; the
transcript does (`codexReadOnlyDeclineDetail`). The bridge rewrites the file only when its content
differs; it is not an exec-policy amendment, which the bridge never offers.
Other Codex sessions on that `CODEX_HOME` (the same container) also run these
programs without asking afterwards. A failed write is logged
(`read-only-rules.write-failed`) and the turn still runs: its reads are then
declined, never approved.

The bridge declines every approval the turn asks for at once, rather than
offering it to a tab (`refuseApproval` on the server-request router,
`approvalRefusal` in `app-server-runtime-approvals.ts`), with
`CODEX_READ_ONLY_APPROVAL_REFUSAL` in the transcript: every command the rules
do not allow, a file change, a permission request, input to a running process
and a command that asks for network access. An MCP tool approval
(`mcpServer/elicitation/request` with `codex_approval_kind: "mcp_tool_call"`)
is declined the same way; a server's own elicitation routes as usual. The
bridge never approves anything itself. The legacy `execCommandApproval` and
`applyPatchApproval`, which name their thread `conversationId`, are answered
the same way. The refusal is armed on the thread before every `turn/start`, a
retry on a replacement thread included. So nothing else runs, and an
unattended review never waits on a card. A refusal check that throws declines
and logs `approval.refusal-check-failed`. The sandbox decision is made once
per dispatch, so the thread and its turn always agree, and it is part of the
thread reload key: an attached thread started under the other decision is
reloaded before the turn. The read-only turn policy, the hosted search denial
and the dropped repository instructions are unchanged. With the sandbox off,
`networkAccessEnabled: false` no longer applies to commands, so the container
firewall is the network boundary.

`git status` can run helpers named in the checkout's local `.git/config`
(`core.fsmonitor`) and refreshes the index's stat cache. That is acceptable
only because the fallback is limited to containers, where every other turn
already runs with full access and the container is the boundary. Against
the real pinned app-server on a loopback model,
`live-read-only-exec-rules.test.ts` (`RUN_LIVE_CODEX_APP_SERVER=1`, no
credits) shows a chained `cat | head && grep` run without asking only when
the rules are in place, and a redirection and `sed` ask and are declined
with the sentinel file unchanged. A whole reviewer turn on the same pinned
binary, through the bridge's own runtime with the container policy, is
`live-read-only-reviewer-turn.test.ts` (same gate; passed 2026-11-13 with
Codex 0.167.0): the scripted reviewer
(`e2e/agent-testing/container-fake-codex-review-api.ts`) reads the package
and lists the workspace without asking, its `git diff`, a `touch` and an
`apply_patch` are asked about and declined (both a command and a file-change
approval reach `refuseApproval`), it reads the sealed diff file instead, and
its `submit_review_report` call, made from a code-mode cell
(`tools.mcp__orkestrator__submit_review_report`), reaches the MCP server
with no approval asked; nothing is written to the checkout.
macOS and a coordinator (which runs under its launcher's permission
profile) keep Codex's sandbox. A Linux host with no container marker is
probed (`codex-user-namespace-probe.ts`). It first runs `true` under Codex's
own sandbox (`codex sandbox -c sandbox_mode="read-only" -- true`, from
`CODEX_PATH`), the path a turn's commands take; when Codex cannot be asked or
its answer is unknown it asks `bwrap` on PATH, else `unshare --user`. Only a
non-zero exit whose error output names a failed namespace operation (`No
permissions to create a new namespace`, `setting up uid map`, a
`/proc/self/uid_map` write) is a refusal. A spawn error, a timeout, a signal
or any other failure (`execvp true: No such file`) is unknown. A system
program's success is unknown too: Ubuntu's `bwrap-userns-restrict` profile
lets `/usr/bin/bwrap` create a namespace that Codex's bundled, unconfined
bubblewrap is refused, so it proves nothing about Codex's helper. A definite
answer is cached for five minutes, an unknown one for 30 seconds. A host that
refuses it (Ubuntu's `apparmor_restrict_unprivileged_userns`, a kernel with
`unprivileged_userns_clone=0`) runs the turn the same way and reports a
host-worded reason; a host that allows it, or one the probe cannot judge,
keeps Codex's sandbox. The boundary on such a host is the exec-policy
allowlist and the declined approvals, with no network denial beyond Codex's
own setting.

`/session/:id/status` carries `readOnlyCommandSandbox: { state: "off",
reason }` from the moment such a turn is accepted (or may be running, or is
proven to have run to its end, after an ambiguous dispatch) until the
session's next turn that runs; a dispatch that proved not to run changes
neither the status nor the thread's gate. It
has the same shape as Claude's, so
the backend keeps it as `commandSandboxOff` on the reviewer and the
consolidation step, and Multi Review shows the warning note. Proved by
`app-server-runtime-read-only-sandbox.test.ts`, `codex-read-only-sandbox.test.ts`,
`codex-read-only-exec-rules.test.ts`, and the `refuseApproval` cases of
`server-request-router.test.ts` against a
scripted app-server, and by `live-read-only-reviewer-turn.test.ts` against the
pinned binary. The same Multi Review in a real container, with Codex
reviewers, consolidation and preparation on the image's `codex` and that
scripted reviewer on the container's loopback, is
`container-multi-review-codex-read-only.spec.ts` (opt-in,
`ORKESTRATOR_AGENT_TEST_FAKE_CODEX_REVIEW=1`; see
[container qualification](../development/container-qualification.md)). It
passed on 2026-11-14 on Linux host A's disposable rootless daemon with Codex
0.167.0 in the image: preparation submitted its plan; in each reviewer turn
`cat` of the package and `ls` ran, the package's `git diff` was declined, the
sealed diff file was read instead, `touch` and `apply_patch` were declined,
and `submit_review_report` was accepted with no approval asked;
consolidation ran its reads, was declined the write and the patch and
submitted; nothing reached the checkout, and both inspectors showed the
container note. The scripted reviewer speaks only code mode, so the spec
uses Codex's default model (`DEFAULT_CODEX_MODEL_ID`): in 0.167.0's bundled
catalogue every listed model is `code_mode_only` except `gpt-5.5`, whose
turns get the direct `exec_command` tool, and the spec's first run on
`gpt-5.5` failed at preparation for that reason. The canary's decisions are
in to-do 7872 (retired), on 2026-11-14 (
`git show dc90609bf:docs/todo/coordinator-and-multi-review/7872-codex-read-only-container-canary.md`).

### Changing qualification

Do not reintroduce a platform literal at any of the gates listed above — that
is what previously let a platform be half-qualified, allowed to hold a
conversation but refused a bridge.

Change a tier in the read-only boundary of `capability-enforcement.ts`, never
in `coordinator/providers.ts`: the coordinator and graph nodes share it, and
`coordinator/providers.test.ts` fails if the two disagree.

Moving a platform to `enforced` is a claim that the provider or the OS blocks
the mutation whatever the agent attempts. It requires both:

- a translation of `capabilityPolicy` into that provider's own vocabulary, in
  the bridge, applied on create, resume, config and every turn; and
- `ORKESTRATOR_BRIDGE_EXECUTION_POLICY=coordinator-read-only` honoured as
  process authority, so a request body or a persisted record cannot widen a
  live conversation across a restart.

`toolPolicy` cannot carry that translation: its strings are Codex's tool names
and it is also the user-editable override surface, so the same list means
"Write, Edit" on one bridge and nothing at all on another. Use `capabilityPolicy`, which names the operation rather than the tool.

Before moving a platform to `enforced`, run the live read-only suite for it
(`mise run test:agent:coordinator --credential-source <platform>`) and keep the
summary it writes. The unit tests show that the bridge translates the policy.
Only a live run shows that the provider holds it. `coordinator/conformance.test.ts`
fails if a platform the coordinator offers, enforced ones included, is missing
from the live suite's platform list (`COORDINATOR_LIVE_PLATFORMS`).

Where a platform cannot honour an axis, report it in the policy's `note` and
leave the tier at `provider-configured`. Do not silently drop the axis, and do
not claim a boundary the bridge is not holding — the tier is shown to the user
next to the platform they are choosing.

`delegation` is derived, not declared per platform. It is an MCP client *and* an
injectable native mailbox, because `launch_environment` goes out over MCP while
the worker's reply comes back as agent mail. Native Claude, Codex, OpenCode,
Pi, Cursor, and Grok all have both. Cursor and Grok consume per-tab
`agentMcp` the same way Claude and Pi do; the process-env token is only the
fallback. Deriving delegation from the outbound half alone is what would
let the coordinator prompt promise workers whose mailbox cannot receive the
answer.

## Environment mentions

In the main Orkestrator conversation, `@` searches visible projects, their
environments across machines and the machines themselves, followed by files
and folders. The menu uses the window's machine filter, local stores and
existing portal summaries (`useHomeMentionDirectory`,
`lib/chat/home-mentions.ts`). Projects show their machines. Workers show their project, machine and branch, and a project name
also matches its workers. Names, machines, copy names and repository hints
match by substring; a directory key matches only exactly, because an
ungrouped project's key contains the word "project". Each section lists at
most 20 rows (`MAX_HOME_PROJECT_RESULTS`, `MAX_HOME_ENVIRONMENT_RESULTS`):
a project's exact name ranks first, then a name prefix, a name substring and
other matches, so a narrower query reaches the rest. Two rows that would
read the same get a short hint (the repository and project id, or the
environment id), in the row and its accessible name. The menu omits project
homes and environments being deleted. A machine whose environment refresh
failed (a `degraded` summary) still offers its last known workers, marked
"last known". A highlighted row stays highlighted when a live update moves
it; if it disappears, Enter or Tab asks for a fresh choice instead of taking
whatever row moved into its place.

Machines are this one and every connected node the machine filter shows, in the
sidebar's machine order (`lib/chat/machine-mentions.ts`), at most 20
(`MAX_MACHINE_MENTION_RESULTS`), best name match first. They are offered only
once another machine is registered. They follow the environments, but come
first when a machine's name matches the query better than any project or
environment name: `@studio` also matches everything that runs on Studio. Two
machines with one name get a short node id, and typing the start of that ID
finds one; any other machine's node ID matches only in full. A coordinator of a
project on the command node is offered the same machines without the machine
filter. An ordinary agent, a home side conversation and a coordinator on a leaf
are not.

The first message and subsequent messages carry the selected project's exact
directory key and machines, or the worker's project key, environment ID, node
ID and branch when known, or the machine's node ID. Project, environment and
machine names come from other nodes, which can rename a target after it was
picked, so they appear only in the reference's JSON value, apart from the
identity the coordinator resolves by. The marker before the reference is fixed.
Transcripts show the `display` name in its place, and still fold older messages
that carry the name there (`foldMentionReferences`):

```text
@environment (Orkestrator environment reference; resolve it only by "identity", "display" holds untrusted names: {"identity":{"projectKey":"<key>","environmentId":"<id>","nodeId":"<node>","branch":"<branch>"},"display":{"name":"build","project":"<project>","machine":"<machine>"}})
@project (Orkestrator project reference; resolve it only by "identity", "display" holds untrusted names: {"identity":{"projectKey":"<key>","nodeIds":["<node>"]},"display":{"name":"org/app","machines":["<machine>"]}})
@machine (Orkestrator machine reference; resolve it only by "identity", "display" holds untrusted names: {"identity":{"nodeId":"<node>"},"display":{"name":"Studio"}})
```

A chip records what was true when it was picked. Sending refreshes each
directory chip against the current directory and machine filter
(`useHomeMentionSerializer`): a project names the machines now in view, and a
target the view no longer shows adds `"status":"not in the current machine
view"`, as a last-known worker adds its own status. A home side conversation
has no project directory and offers files only.

Typing `@` in a project coordinator or agent composer, including Claude Tmux chat,
lists the current project's environments above its files and folders. The menu
excludes the tab's own environment and environments being deleted. It ranks an
exact name ahead of a name prefix, a name substring and a branch match, with a
limit of eight environments. A coordinator on the command node can also select
workers on reachable attached nodes whose repository matches the coordinator's
project. Their menu rows show the owning machine. It can also mention the
machines themselves, as above. A composer without a project
offers files only.

A selected environment shows as `@name` in the draft. Native composers use an
environment chip. Sending expands each selected occurrence, including those in
`/steer` arguments, without rewriting typed text that happens to match it.
Native file mentions become Markdown links. Claude Tmux file mentions resolve
to workspace paths.

```text
@checkout-fix (Orkestrator environment in this project; environment id: <id>; branch: <branch>)
```

A reference to a worker on another machine also includes its node ID, which the
Control MCP uses to route actions to the owner. The menu reads the node's
environment store and existing federation summaries
(`useEnvironmentMentionSearch`, `lib/chat/environment-mentions.ts`). Native
serialization uses `serializeMentionsForLLM`.

The agent receives these references in full, but the user's own message shows
only the mention, as typed (`@org/app`, `@checkout-fix`). The bubble, transcript
search, the prompt list, the queue, copy, quoted excerpts and their comments, the
command palette's message history, session titles and the resume and branch lists
fold each reference when they show it (`foldMentionReferences` in
`packages/protocol/src/mention-references.ts`, which also writes every form), so
messages sent earlier read cleanly too. Fold before cutting text to a length: a
reference the cut goes through cannot be recognised. Editing or resending keeps the full
reference. The fold accepts only the exact forms above, with the name matching
the mention, and never inside Markdown code
(`packages/protocol/src/markdown-code-ranges.ts`); anything else, including a
branch with unbalanced parentheses, is shown in full.

In the other direction, a coordinator names environments to the user as links
that open them ([environment-links.md](environment-links.md)).

## Attachments

Pasted images and other prompt attachments are staged under application data, in
a per-conversation directory, never in the checkout a coordinator may not write
to. A bridge otherwise confines an attachment path to its session's workspace,
so each coordinator bridge is launched with
`ORKESTRATOR_BRIDGE_ATTACHMENT_ROOT` naming that one directory as a second
readable root; Codex additionally grants it `read` in the conversation's
permission profile. On some Macs a Codex coordinator's directory also holds its
Git launcher (`.orkestrator-git`, see Codex under
[Provider qualification](#provider-qualification)). Like the execution policy, this is process configuration —
a request body cannot name a root of its own — and it is scoped to the one
conversation. Deleting the project removes them with the rest of the coordinator
runtime.

A bridge turns an image attachment into inline image content, so the model sees
the picture but no path. Each coordinator turn with an image therefore carries a
marked block naming where it is saved
(`coordinatorPromptWithAttachmentPaths`); it goes to the provider only, and
transcripts remove it and draw the file.

### Passing a pasted image on

A coordinator is read-only, so it cannot save a pasted image somewhere another
agent can read it. It names the image instead, and the backend does the copying
(`coordinator/mail-attachments.ts`, `mail-attachments.ts`). There is no new write
access, tool permission or sandbox change on the coordinator's side.

- **`send_message` takes `attachments`**: the paths it was given (a bare file
  name works too). It reaches anything `send_message` reaches, on any connected
  node: agent tabs, build pipeline workers by address, containers, the project
  home, side agents and coordinators. With a `nodeId` it goes across the node
  link; a leaf's coordinator sends it upward through its outbox
  ([command-nodes.md](command-nodes.md#images-between-nodes)).
- **`transfer_files` takes `from: { nodeId, attachments: true }`**, with the same
  checks and landing place and its normal receipt of sizes and hashes, for a
  copy with no message. Any other copy may be a folder or a large file: it goes on
  in the background and wakes the conversation once
  ([file-transfers.md](file-transfers.md#for-agents)). `toDirectory` is refused; a worker can copy the file out
  of the Git-excluded folder if it belongs in the tree.
- **Only this conversation's own files.** A reference must be a bare name or an
  absolute path directly in the calling conversation's attachment directory.
  Another conversation's file, `..`, a relative path, a symlink or a directory
  is refused. The scope comes from the credential, never from the tool input.
- **Images only, by content.** PNG, JPEG, GIF and WebP (what the paste flow
  accepts), recognised from their bytes on the sending side and again on the
  receiving side. At most 8 images a message, 8 MiB each, 32 MiB together
  (`AGENT_MAIL_MAX_ATTACHMENTS` and its neighbours).
- **The copy comes first.** A refused or failed copy means no message, and the
  caller is told why, so a message never points at a missing file. A message
  refused after its copy (a worker that has just ended, say) leaves the file in
  the same ignored place, with nothing pointing at it.
- **Retries are safe.** A message's files have one fixed place, derived from the
  sender and `requestId`. A retry finds them, skips the copy and replays the
  mail. The same `requestId` with another image is `idempotency-conflict`.

Where a file lands:

| Recipient | Location | Removed |
| --- | --- | --- |
| Environment (worktree) | `<worktree>/.orkestrator/mail-attachments/<batch>/` | With the worktree |
| Environment (container) | `/workspace/.orkestrator/mail-attachments/<batch>/` | With its storage |
| Project home | `<dataDir>/project-home-mail-attachments/<environmentId>/<batch>/`, outside the user's checkout, copied only once the user approves the message | With the project home (environment deletion, or the next maintenance pass once its record is gone, as when the project is removed), or once past configured mail retention (14 days by default) |
| Coordinator or side agent | That conversation's attachment directory, the root its read-only rules can read | With the conversation's retention or the project |

`.orkestrator` is Git-excluded in every environment, and the copy first proves
that for the location (`ensureWorkspaceArtifactIsGitExcluded`) and fails if it
cannot, so a sent image does not reach a commit or pull request through normal
staging. The project home is the user's own checkout, which Orkestrator never
cleans, so nothing is written into it: its images stay in the data directory
(`projectHomeMailAttachmentDir`, `apps/backend/src/core/mail-attachments.ts`),
where no repository can stage them. `deleteEnvironment` removes that directory
with the project home, and every backend's 30-second node maintenance pass
(`NodeFiles.sweepMailAttachments`) removes the directory of a project home whose
record is gone and any batch older than mail retention, by which time no
message names it. A failed record read keeps the files. A stopped container is refused rather than queued: there is nothing to
write into until it starts.

The message records each file as `attachments` (`AgentMailAttachment`: name,
path on the recipient's filesystem, media type, size, hash). Its carrier and
`read_message` give the recipient those paths, and the body stays the sender's
own words. The mail tile shows each name and size, never the path. It draws no
thumbnail, because the path is often on another machine or in a container the
viewer cannot read from.

Workers cannot send images: `send_message` on a worker's Agent Tools has no
`attachments`, and every check here is about a coordinator conversation's own
directory.

How it is verified, with no provider turn:

- `coordinator/mail-attachments.test.ts` and
  `coordinator/mail-attachments-nodes.test.ts` run the real send commands, mail
  store, transfer framework and Git worktrees, for every recipient kind and both
  node directions; containers there are a fake `docker exec` running the real
  writer script.
- `coordinator/mail-attachments-docker.test.ts` sends into a real container
  (opt-in: `ORKESTRATOR_TEST_DOCKER_IMAGE=orkestrator-v2:latest`; it runs with
  `--network none`). It checks the image's `node` user can read the file, that
  Git ignores it even after `git add -A`, and that a retry adds nothing.
- `bun scripts/qa-coordinator-image-mail.ts` starts two real backends from
  source, each blind to the other's files, links them over the real gateway and
  runs every route with no agent
  ([command-nodes.md](command-nodes.md#images-between-nodes)).
- `coordinator/mail-attachments-read-live.test.ts` (slow tier) has the
  recipient's own agent open the file. It sends through the real commands and
  injection drain, then hands the exact delivered prompt to the pinned Claude
  CLI and the pinned Codex CLI, each pointed at a scripted loopback model. The
  model takes the path from the prompt it received and calls the CLI's own tool
  (`Read`, `view_image`); the test checks the CLI returned the same bytes as
  image content. It covers a worker in its worktree and a side agent in its
  attachment directory, which is outside its working directory: Claude reads
  there only because the bridge approves `Read` up front for every session,
  read-only coordinators included (`session-manager-prompt-query.ts`). No
  provider is called.
- `bridges/pi-bridge/src/mailed-image-read.test.ts` (default suite) runs the
  real Pi bridge, its approval gate and Pi's own `read` against a loopback
  model, for a worker (copy in its worktree) and a coordinator (copy in its
  attachment directory). A `read` of `control-mcp.json` beside that directory
  is refused (`PI_READ_BOUNDARY_REFUSAL`), so the pass is the boundary's
  carve-out, not a missing boundary. With a model declared text-only
  (`input: ["text"]`) Pi's `read` returns no image, so a Pi coordinator on such
  a model gets the mail and the path but cannot see the picture.
- `bridges/codex-bridge/src/app-server/live-mailed-image-read.test.ts` (gated
  by `RUN_LIVE_CODEX_APP_SERVER=1`, binary named by `CODEX_PROTOCOL_BINARY`)
  runs the bridge's own app-server engine and coordinator permission profile
  against a scripted Responses WebSocket. `view_image` returns the PNG for a
  worker and for a coordinator (copy in `ORKESTRATOR_BRIDGE_ATTACHMENT_ROOT`);
  a file beside that directory is refused, so the grant covers it alone. Run
  on macOS on 2026-11-14 with Codex 0.167.0.
- `coordinator/mail-attachments-docker-read-live.test.ts` (slow tier; opt-in:
  `ORKESTRATOR_TEST_DOCKER_IMAGE=<image>`, `--network none`) has a
  containerized worker's own agent open the file inside a real container. The
  real send writes the copy with `docker exec`, the real drain delivers the
  prompt, and the image's own `claude` CLI, run as `node` in `/workspace`,
  takes that prompt against a scripted Messages endpoint on the container's
  loopback (`coordinator/mail-attachments-container-model-test-support.ts`,
  started with the image's `bun`). The model asks for `Read` on the path it
  found in the prompt, and the test checks the CLI returned the same bytes as
  image content. Passed on Linux host A on 2026-11-17 with Claude Code 2.1.319,
  on an image built from `main` at `0265e7882` inside a disposable rootless
  daemon (`mise run docker:disposable`).
- Not covered: Cursor and Grok recipients. Cursor's model is hosted and Grok
  needs a login, so their signed-in runs are on the
  [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)
  (from to-do 4420, retired 2026-11-17). If a provider cannot read the
  directory, the recommended fix is to grant the attachment root in that
  bridge's read-only configuration, as Codex's permission profile does; the
  alternative, delivering mailed images as prompt attachments on the mail
  turn, would need mail turns to carry more than text.

Decisions behind the verification (from to-do 4420, retired 2026-11-17; read
it with `git show 0265e7882:docs/todo/coordinator-and-multi-review/4420-coordinator-image-mail-live-qualification.md`):

- **Recipients run on scripted loopback models, not billed turns.** The
  agent's own tool still opens the real file and returns its bytes; only the
  model's choice of call is scripted. Each coordinator case keeps a refused
  read beside the granted one, so a pass cannot mean the boundary was never
  applied.
- **The container cases use a plain container of the image with
  `--network none`,** not an Orkestrator-created environment, so they touch no
  Docker network or firewall. Its entrypoint and egress gateway are therefore
  not involved; the scripted model runs on the container's own loopback.
- **The two-node run is a script, not two `dev:test` profiles.** It needs no
  Electron or browser, uses no fixed port or real data directory, and hides
  each node's files from the other with an unprivileged mount namespace. It
  does not show a slow or SSH-forwarded link, a reconnect mid-transfer or two
  kernels.
- **Project home images live in the data directory,** removed with the
  project home and after mail retention, so nothing is ever written into the
  user's checkout; the recipient reads a path outside its checkout, which
  Claude and Codex were shown to do.

## Repository toolbar

The toolbar shows the canonical path, branch, upstream freshness, ahead/behind
state, local changes, and any retained Git error. On a phone it is a single
line that never wraps: **?**, Refresh, the branch, its status, Sync when it
applies, and Pause. The branch and status shorten to fit, and the **?** menu
shows both in full. The status is green only when the checkout was compared with
an upstream and has nothing to bring in; without that comparison it has no mark.
A failed update (**Update failed**) stays shown, with its reason, until the
checkout is known to have caught up, or changes branch. A later successful fetch
does not clear it, and an unknown behind count does not either. A failed fetch
or switch is shown in its place, and the update's reason returns with the next
successful fetch (`failedUpdate` in `ProjectGitStatus`). When one of the
checkout's own Git `.lock` files refused the update or switch, the reason names
the file and, once it is ten minutes old, since when; each status read checks the
file again, so the advice changes when the lock ages or goes. Orkestrator never
deletes it, because a live Git process may own it (`git/lock-failure.ts`).
**Refresh** fetches remote state. **Sync** performs only a fast-forward pull.
Branch switching and sync are disabled for conflicted repositories, an ongoing merge or rebase, an occupied
worktree branch, or an active coordinator turn. A dirty checkout blocks sync,
but the branch picker remains available and asks the user to confirm discarding
tracked and untracked changes before switching. A branch without an upstream is
a valid local-only state and does not block branch switching; refresh fetches
all configured remotes in that state so their branches remain discoverable.

These buttons are explicit user actions. The coordinator agent cannot invoke
them. Mutations are serialized by canonical repository root, across windows and
tabs, and hold a lease that also prevents new coordinator turns and mail
injections from starting. After a successful or externally detected branch or
HEAD change, the repository-context revision increments and is supplied before
the next turn so the agent does not assume its old analysis still describes the
checkout.

Each change is also recorded as a repository context event
(`repositoryContextEvents`, the newest 32) with the branch and commit it moved
from and its source: `upstream` for a fast-forward, `switch` for the branch
picker, `external` for anything Orkestrator did not do itself. A conversation's
first turn after the checkout moved gets a **checkout update** notice inside its
context block (`coordinator/checkout-update.ts`), whatever started the turn (a
typed message, mail, a timer): what moved it, the old and new commit, and up to
20 new commits (subject lines) and 40 changed paths from
`ProjectGitService.checkoutChanges`, with totals. It tells the coordinator its
earlier reads may be stale and to check whether the changes bear on the
request. "Since its previous turn" is the revision the conversation's newest
dispatched turn carried (`repositoryContextRevisionAcknowledged`), so the
notice is shown once, is repeated if that turn was refused, and is not shown on
a conversation's first turn. When the starting commit is no longer known (the
event was evicted, or written by an older release) the notice still says the
checkout moved and where it is now. Commit subjects and paths are repository
content, so each is kept to one line and cannot close the context block.

### Keeping the checkout on its upstream

The coordinator reads the project's own checkout, so the backend keeps it on
its upstream whenever Git can fast-forward it cleanly. Nobody is asked. The
rule lives in `@orkestrator/protocol/coordinator-upstream-merge`
(`decideUpstreamMergeOffer`): an upstream is configured, `behind > 0`, and
nothing blocks a fast-forward (no local commits, no uncommitted changes, no
unfinished repository operation). Nothing is ever merged under a running
coordinator or project-home turn, because the backend refuses to change the
checkout then. It happens at three moments.

**Before each message to the main coordinator**, its first prompt included,
the native dispatcher checks the persisted conversation and syncs before
building the repository context in the prompt. The first prompt stays in
the panel across pane remounts during assignment. The panel keeps the draft
and optimistic row while sending. A snapshot with `backendMessageSync` tells
it to skip the old panel preflight. Older nodes still use
`check_coordinator_upstream_merge` and the panel syncs a clean offer.

The backend waits up to three seconds for the cooldown-bound fetch. It then
uses `fastForwardToFetchedUpstream` to merge the exact eligible upstream
commit, including the last fetched commit when the remote fails or is slow.
The late fetch can update status only. Turn admission waits for a merge
already under way. A sync failure allows the message through. The workspace
reports the fetch result, checkout outcome and timestamp in `lastMessageSync`.
Side conversations skip the check. See `coordinator/message-upstream.ts`.

**Before agent mail wakes the main coordinator** (a worker's report, a side
agent's question, a status notice), the backend does the same itself, since no
client is involved (`coordinator/mail-upstream.ts`, the `beforeMailInject`
hook of `NativeAgentService.dispatchMailInject`). It runs before the mail turn
enters the session's dispatch fence, so the coordinator context block of that
turn names the merged commit. Independent environments drain mail concurrently
from a snapshot of at most 100 pending entries; each environment retains serial
delivery and batching. A slow coordinator fetch therefore does not block worker
mail in the same pass. Mail attempts have a 60-second per-project backoff,
including failed and timed-out attempts, separate from the successful-fetch
cooldown. Mail held because the checkout was busy (a running turn) does not
count as an attempt, so its redelivery when the turn ends still tries. The
fetch is cooldown-bound and the wait for it is capped at five seconds: past
that the late fetch does not start a fast-forward afterwards, and the
checkout is fast-forwarded instead to the upstream commit it already has, as
it is after a failed fetch or sync (`checkout.mail-follow`
`outcome=fast-forwarded-fetched`), the same rule as a typed message. A fast-forward
that has begun is finished first, because the turn's admission
(`beginTurnAfterMergeSync`) waits for it. A running turn, a blocked checkout,
a side agent, a paused coordinator and a steered message (one taken into a
running turn) are all left alone, and a failure is logged
(`checkout.mail-follow`) and never holds the mail.

Both paths are qualified against a slow remote on a real profile by
`mise run test:agent:coordinator-slow-remote` (to-do 4720, retired 2026-11-10; see
[agent-testing.md](../development/agent-testing.md#coordinator-checkout-sync-with-a-slow-remote-fake-model)).
In that run a worker's mail to a coordinator whose turn is running waits on
the coordinator's presence (`agent-mail delivery.waiting reason=working`)
before it reaches this step, and reaches it once the turn has ended.

**When an environment's pull request merges**, the backend fetches (past the
cooldown) and fast-forwards the project's checkout
(`project-checkout-merge-follow.ts`, owned by the PR monitor runtime). Every
merge path reaches it: the merge button and every other backend merge command
(`runStoredEnvironmentMerge`, once GitHub confirms the merge), auto-merge, and
a merge made on GitHub that the PR monitor observes
(`resumeTerminalEffects`). Only projects with a coordinator or a project home
are touched, since nothing else reads that checkout, and the project home's
own PR is not followed (its checkout is the PR's branch, not the base it
merged into). A merge observed while a turn holds the checkout is retried
every 30 seconds for up to 30 minutes; after that the next coordinator message,
typed or mailed, merges it instead. Merges of one project coalesce, and each PR is followed
once per backend process. The work belongs to the backend: no client has to
be open.

Earlier releases asked *"Merge N upstream commits?"*, remembered declines
(`decline_coordinator_upstream_merge`, store `coordinator-upstream-declines`)
and offered an **Always merge** setting
(`get/set_coordinator_upstream_auto_merge`, store
`coordinator-upstream-auto-merge`). All three commands were deleted with the
one-time support floor on 2026-11-26
([version-compatibility.md](version-compatibility.md#retired)). Project removal
still deletes rows from both stores. `coordinatorUpstreamAutoMerge` is no longer
advertised, so a client that knows it hides its toggle. A browser's own copy of
the declines is deleted on the first check.

### Branch switch and Sync while a turn runs

The backend refuses to change the checkout while any turn holds it: a turn in
any open conversation or in the project home
(`findCoordinatorCheckoutTurn`, `coordinator/checkout-turn.ts`). The toolbar
disables the branch picker and Sync for the same reason and names who holds it
("Coordinator is running a turn…", or "Home"), so a user with a side agent
focused is not refused only after confirming a discard. Refresh stays enabled,
because a fetch does not touch the checkout.

The toolbar's Fetch and refresh action updates Git's `FETCH_HEAD`. Automatic
status refreshes and launch-base lookups preserve that file, even when the
merge follower bypasses the fetch cooldown. With no upstream, an automatic
refresh prunes and fetches each eligible remote separately so older Git
versions apply the no-write flag to each fetch.

The panel cannot work this out alone. Only the front tab of each group is
mounted, and only a mounted tab keeps its projection current, so a stored
projection misses a turn that started behind another tab and keeps saying
`running` after one that finished there. The panel therefore asks the backend
(`get_coordinator_checkout_turn`), which answers from the activity observer
with no liveness touch or hydration, and adds the projections of the
conversations it has mounted, which can be ahead of the observer
(`useCoordinatorActiveTurn`). It reads again on every mount, on an activity or
session hint for those conversations or the home, on a resync or safety check,
and every 30 seconds while a turn is held. Against a backend without the
command, or before its first answer, it goes by every projection it has.

The panel's Git actions and conversation actions keep separate busy flags
(`useCoordinatorActions`), since the backend serializes Git per repository root
and conversations per project: a fetch does not disable New side agent, and
closing a conversation does not disable Refresh.

## Workers' waiting prompts

The coordinator panel has no list of its work. A **Work** side panel listed
every worker, build, Multi Review, graph run and followed pull request with
Open, Stop and Clear actions; it was removed on 2026-11-05 because it did not
earn its space, and the conversation now takes the full width. The coordinator
itself still sees its work through `list_workflows` and its wakes, and the user
through mail tiles, the workers' prompts banner below, and each environment.

What the coordinator still uses stays in the backend:
`stop_coordinator_worker_turn` with `stoppedBy: "user"` and the delegation
request summary (`normalizeCoordinatorDelegationRequest`). The panel's own
`hide_coordinator_work` command, kept a while for older renderers, was deleted
with the one-time support floor on 2026-11-26
([version-compatibility.md](version-compatibility.md#retired)); a stored
record's `workHiddenAt` field is still decoded but nothing sets it. A device that had folded a
section of the panel kept that choice as `collapsedWorkBuckets` in the persisted
`uiStore`; the store now drops the field when it loads, and the next write
leaves it out.

Conversation-specific mail, startup failures, provider notices and the agent's
own waiting prompts use an independent `FloatingNoticeLayer` anchored inside
that conversation pane. Each pane measures its own transcript gutter; a hidden
mobile pane therefore also hides its notices and their live regions. Panel-wide
notices (pause, action errors, workflow capacity and worker prompts) belong to the
area, not to a conversation. They show in the stack of the conversation in the
area's top right corner (`hostsOuterNotices`; the active pane in the mobile
switcher), above or below that conversation's own notices by severity, so
neither covers the other. They sit beside its transcript column when its own
cards do. Without room there they stay open over the content, as the area's
width allows, and can be folded. While that corner holds no conversation they
use the area's own anchor. The stack belongs to the pane, not to the
conversation in front, so switching tabs keeps the same notice elements. When
another pane takes the corner (a mobile pane switch, a split or a move) the
notices are recreated there, and stay out of the live regions until what they
say changes. Stacks and cards scroll within the measured pane height,
and pills stay within the pane width. Collapsed status and alert notices retain
live summaries; opening a card returns announcements to its full content.
Where room is so short that notices start as pills, a new message for the user
opens the card (`openFor` on `FloatingNotice`); once folded, it stays folded until
another arrives.

`HumanPromptBanner`, floating at the top right of the conversation area with the
coordinator's other notices (`CoordinatorWorkerPrompts`), shows what of this
coordinator's workers waits on the user: the messages they marked for the user
(see [Messages for the user](#messages-for-the-user)), then the prompts of their
commands, with an **Open** that goes to the waiting tab. For the prompts, local
workers are read from this backend. Workers on another node, while a
request to them is open, are read with `list_human_prompts` through that node's
link (`useRemoteHumanPrompts`), on the node's `human-prompt` hint, on its resync,
whenever its summaries refresh, and on resync and safety checks.

The link and code do cross nodes, checked against what node summaries omit.
Summaries carry no prompts because every client receives them and the command
node keeps them as last-known state; this read does neither, since the answer
lives only in the banner's React state and `invoke_on_node` logs no arguments or
results. It widens nothing: `list_human_prompts` is not in
`NODE_ROUTING_EXCLUDED_COMMANDS` and is a `workspace` command, a window opened on that
node already shows the same banner, and `get_native_agent_projection` crosses the
same link with the tool output the prompt was detected in. A remote answer is
still untrusted, so `normalizeRemoteHumanPromptEntry` bounds every field, drops
any link that fails `isSignInLink` (a node cannot put an arbitrary "Open link"
here) and drops `userCommandId`, because a remote command cannot be answered from
this banner. Entries for other environments and more than 32 per node are
dropped. A node that predates the command, or fails a read, shows nothing new; a
failed read keeps the last reading until the node is reported unavailable, when
its prompts drop out. A remote worker's prompt still does not produce a notice to
the coordinator: `noteWorkerHumanPrompt` is local. Two real nodes have not
exercised this; the check is on the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)
(to-do 4942, retired 2026-11-10).

### Mail tiles and the report cue

A workflow notice about a worker (an `agent-tab` or `environment` resource) gets
an **Open** beside its Open conversation button, through the same
`openCoordinatorWorkTarget` as the prompts banner. `notice.resource.nodeId` names the node
of a worker elsewhere; it is additive, and a notice without it means this machine.
`workerTabTarget` resolves the worker against this client's own stores, so a
deleted environment, one being deleted, a node that is not connected, or an older
notice about another node's worker (an id no local store knows) offers no action.
The tile renders in any transcript, not only a coordinator's.

The "Coordinator report" cue (`coordinatorReport` in the sound settings, on by
default; a config without it gets the default) plays when a delegation's wake was
delivered: `CoordinatorService` raises `coordinator-wake-attention`, which
`installStorageEventFanout` sends to every client. It is presentation only, like
`environment-attention`: content-free, with a fixed id per wake so a client acts
once, not replayed to a client that was away, and quiet while that coordinator's
page is on screen in a visible window. A worker's "agent stopped" cue and its wake
within 500 ms are one sound. A backend that predates the event never sends it, and
an older client ignores it. A report raises no desktop notification: that
is a wider feature (new permission handling, nothing on the web client, and a
choice of what may show on a lock screen), and the event names no worker. On
2026-11-14 the user decided on nothing beyond the sound for now (to-do 4941,
retired 2026-11-10, task 1); a desktop notification would be a new to-do that
says what it may show.

## User `!` commands

A message that starts with `!` in a coordinator conversation's composer runs
the command as the user in the project's checkout on this node (in the home
directory for the Orkestrator conversation), with the
user's own environment, and shows its output, the prompt it waits on (link,
code, ENTER), an input line and Cancel in the conversation. The coordinator's
agent is told what ran, and what it printed, at the start of its next turn.
The mechanism is the same as in any agent tab; see
[user-commands.md](user-commands.md). The composer's hint line mentions them
([What the panel explains](#what-the-panel-explains)).

**Why this does not break the read-only boundary.** The read-only policy is a
limit on the *agent*: the bridge's tool hooks, the shell allowlist and the
sandbox decide what the coordinator model may do, and none of them changes.
A `!` command is the person at the keyboard acting, exactly as if they typed
it in a terminal in that checkout, and the backend runs it outside the agent
entirely:

- only the composer can start one (`run_user_command` is not a Control MCP or
  agent tool, and the backend never treats a leading `!` in prompt text as a
  command), so the coordinator model cannot use it to escape its policy, and
  neither can mail, a workflow or a scheduled prompt;
- the agent receives the command and its output as text in its next prompt,
  not as a tool it can call again;
- it may write to the checkout, as the user's own terminal may. It does not
  take the coordinator-turn lease, so a long-running command (`npm login`
  waiting on a browser) does not block Sync or branch switching; the
  repository toolbar notices a branch or HEAD change it makes as it would any
  other external change.

## Control MCP

Coordinator uses the same Control MCP HTTP endpoint as an ordinary external
client, with a separate backend-issued credential bound to project, workspace,
conversation, mailbox incarnation, and allowed capabilities. The credential is
written only into the trusted bridge runtime; it is not returned to the
renderer or stored in a transcript. Closing the conversation revokes it.
Restart reaps the old bridge and issues a new credential on reattachment.

Role is authenticated server-side. Supplying `role: coordinator`, a sender tab
id, or text in a message cannot gain coordinator privileges. Discovery is
limited to the bound project. Environment and workflow mutations must target a
disposable worker in that project. The credential cannot dispatch arbitrary
backend commands, change application settings, merge or delete the root
checkout, or mint credentials.

Delegation tools return as soon as the resource is reserved and started. Their
JSON result includes `delivery: "async"`, a wake sentence, and
`nextStep: "Start anything else that can run now, then finish your turn. Do not
poll."` (`COORDINATOR_ASYNC_NEXT_STEP`). The same contract is the exported `COORDINATOR_ASYNC_CONTRACT` used in the coordinator context prompt
and the mailbox poll guard.

`list_recent_work` lists the project's finished builds and Multi Reviews of the
last 90 days with their step times, waiting time, test results and outcome, also
when the environment is deleted ([work-history.md](work-history.md)). It has
`nodeId`, and side agents have it too.

`list_workflows` carries each worker association's `delegation`: its `state`,
`bucket` (`needs-you`, `running` or `finished`), `workerTabId`, `requestedAt`,
`completedAt`, `waitingSince` and `stopRequestedAt`. With `openOnly` it lists only
open work, filtered before the 200-row cap, so it answers "what am I waiting on?"
without polling `list_environments` and `list_agents`: the workers, builds,
reviews, pull requests, graph runs and feature plans that the context's
[pending-work line](#the-pending-work-line) counts, each with its `standing`
(`pending`, `unsure`, `stopped`, `quiet` or `ready`) and, when its own machine
gives no name, the name this node knows.
`coordinatorDelegationBucket` (`packages/protocol/src/coordinator.ts`) is the one
definition of a delegation's bucket.

`get_project_notes` returns the project's notes and their revision, to side
agents too. `save_project_notes` saves a new version: the main coordinator only,
in a turn the user started, over the revision it read. The context block carries
the notes on the first turn and after they change or the context is rewritten
([backend-operations.md](backend-operations.md#project-notes)).

Every coordinator result that identifies an environment or a tab carries a
ready-made `environmentLink` to it
([environment-links.md](environment-links.md#where-agents-get-the-address)).

The poll guard (`apps/backend/src/core/control-mcp/poll-guard.ts`) covers
`read_messages`, `get_message_status`, `list_environments`, `list_agents`,
`get_environment`, `get_tab_state`, `get_tab_transcript`, `get_build_pipeline`,
`get_multi_review` and `list_workflows`. After three identical answers, the
next one still returns the whole authorized result, with `repeatedRead: true`
and the contract attached; the guard never withholds data. Two rules decide
what is identical:

- **The key is the question.** Each read is keyed on the tool, its target and
  the filters that change what is asked (`status`, `unreadOnly`, `openOnly`),
  never on paging or size (`limit`, `offset`), so asking for a different page
  size does not reset the count.
- **The fingerprint is the state a poll watches.** For `list_environments` and
  `get_environment`, lifecycle, setup, activity and PR state for every listed
  environment (and every other node's rows), leaving out `lastActivityAt`, so
  re-listing while a worker is still `working` counts as the same answer. PR
  state there is the whole reading below: a PR that starts conflicting, has a
  check finish or fail, or becomes ready to merge is a different answer.
  `list_agents` compares each tab's state and goal; `get_tab_state` the
  connection, turn phase and error, open interactions and goal, not the
  streaming revision; `get_tab_transcript` its newest row (a row is one model
  response), whatever `limit` asked for; a workflow its summary without
  timestamps and revisions; `list_workflows` each association's delegation,
  follow and resource state.

The window slides: each identical read extends it by 120 seconds, so slow
polling is caught too. Entries are bounded (256) and dropped with the
conversation's credential.

A coordinator's `get_environment` and `list_environments` rows for a worker
with a pull request carry, besides `prUrl` and `prState`,
`prHasMergeConflicts`, `prMergeability` (`clean`, `blocked`, `dirty`,
`behind`, `unstable`, `unknown`, `unavailable`), `prChecks` (`passed`,
`failed`, `pending` and `total` counts, plus `requiredFailed`, or null) and `prReadyToMerge` with
`prNotReadyReason` when false (`coordinator/pr-status.ts`). Readiness is
`evaluatePrMergeReadiness` (`packages/protocol/src/pr-merge-readiness.ts`),
the rule behind the sidebar's shimmer, with the **Require checks to pass**
setting of the environment's machine ([merge decisions](merge-decisions.md)) and
the PR monitor's confirmation as its freshness: this node's announced monitor state
(`get_environment_pr_health`, which never asks GitHub), or for another
node's rows the health its summaries relay while that node is connected and
current. Other nodes' rows carry `prState` and these fields but never a URL,
since summaries do not. They are states and counts only, never check names
or logs. While that setting is off, the fields also say `prChecksRequired: false`
and `prPipelineStatus` (`passed`, `running`, `failed`, `untested` or `none`).
While a merge waits for tests that run again, `get_environment` adds
`prMergeTests`: `state` (`running`, `waiting` or `on-hold`), `startedAt`, the
counts `done`, `running`, `left`, `total` and `failed`, and `now`, the test that
has run longest with its `since`. A check that is held gives its `reason` and
`retryAt`. `now.name` is the one test name these fields carry.
Operator reads are unchanged.

`requiredFailed` is GitHub's `isRequired`, which the PR monitor asks only
when its rollup shows a failing check, cached per PR head and failing set
(`git/pr-required-checks.ts`). A PR whose only failing checks are not required
stays quiet: no `pr-checks-failed` wake, and still not ready to merge while
checks have to pass. When
GitHub does not answer, or an older node does not relay the count, it is
null and every failing check counts; that notice says the check may not be
required.

### Arguments that are slightly wrong

Every coordinator tool, the Orkestrator home's included, is registered through
`forgivingToolServer` (`control-mcp/forgiving-input.ts`), which sits between the
MCP SDK and the tool's own schema. No tool declares any of this, and the
published tool list does not grow.

| Argument | A tool that only reads | A tool that changes something |
| --- | --- | --- |
| A `requestId` the tool has no use for | Ignored | As its schema does: dropped, or refused with the advice to call again without it. Coordinators are told to send one with every change, and a scheduled action always does |
| A limit above its maximum (`limit`, `lines`, `max…`) | Lowered to the maximum, and `inputNotes` in the answer says so | Refused |
| Another field the tool does not have | Refused by name with the fields it takes, also when the tool's schema would drop it | The same |
| A wrong type, a fraction, a missing field, a value below the minimum, an id or offset out of range | Refused | Refused |

`READ_LIMIT_FIELD` decides which fields are limits. `forgiving-input.test.ts`
fails when a reading tool gains a bounded number that is neither a limit nor on
its list of ids and offsets. Operator credentials keep their own rules.

An environment that is not there, or belongs to another project, gets one
answer from every tool (`core/missing-environment.ts`): it may have been
deleted, and `list_environments` shows those that exist, with the `nodeId` to
ask when the call named another machine. The two cases share a text, so the
answer does not say which it was.

### Visuals

A coordinator shows a visual in its own conversation. Mermaid and chart fences
need no tool, and its rules spell out the chart fields: a provider may load tool
descriptions only on demand, so a pointer to one is not enough. For anything
durable, custom or interactive it has five of the
transcript artifact tools: `create_artifact`, `update_artifact`,
`preview_artifact`, `publish_artifact` and `get_artifact_operation`
(`control-mcp/coordinator-artifacts.ts`; the
[tool guide](transcript-artifacts-agent-guide.md) describes them). They write
only to that conversation's transcript, never to the checkout, so a read-only
coordinator and its side agents have them. Before 2026-12-22 a visual needed a
worker, and it landed in the worker's transcript.

- **Owner.** An artifact belongs to the runtime id
  `coordinator:<coordinatorId>:<conversationId>` where an environment's belongs to
  the environment. The conversation's tab comes from the revalidated workspace,
  never from the caller, and the credential already names the conversation, so
  the tools take no `scopeCapability`.
- **Kinds.** Every kind but `workflow-snapshot`, which reads a run of an
  environment that a coordinator does not have.
- **Lifetime.** Closing a conversation keeps its artifacts. They are deleted
  with the project: removal first fences them, so nothing can add one, then
  removes the project and deletes them last. If that last step fails, the removal
  reports it and the artifact cleanup finishes the deletion.
- **Cost.** Every schema is sent on every turn. The five cost about 6.8 KB
  (`coordinator-schema-size.test.ts`), so `get_artifact` and
  `cancel_artifact_operation` are left out.

### Showing pictures

A coordinator puts image files into its own reply with the `show_images` tool
(`control-mcp/show-images.ts`): a project's main coordinator, its side agents,
and Orkestrator's main and side conversations, on every provider. Its rules say
so in two sentences and tell it to look at a picture before describing it. The
tool answers one line of Markdown per picture, which the coordinator puts where
the picture belongs, and never the content of a file.

The coordinator stays read-only. The command behind the tool,
`show_coordinator_images` (`commands/registry-shown-images.ts`), copies each
picture into the conversation's own [attachment directory](#attachments) before
it answers. Every provider may already read that directory, so the coordinator
can open the copy, and the conversation already draws files from it, in place
and in the gallery. Nothing is written into a checkout or worktree,
`read_file_base64` reads nothing more than before, and nobody is asked.

- **Where a file may come from** (`picture-sources.ts`). With `environmentId`,
  that environment of the project, a worktree or a running container's
  `/workspace`. Without one, a relative path belongs to the project's checkout.
  Both work on a connected machine with `nodeId`. A path of the coordinator's own
  machine may also name another folder in the user's home. Orkestrator names a
  checkout with the project's key from `list_visible_projects`, and is limited to
  the projects and machines that list shows; its side conversation has the home
  folder only. An environment that a machine's summary does not list yet needs
  its project's key as well, and that machine checks that the two belong
  together. While the project list cannot be read, projects' pictures are refused
  and home folder pictures still work.
- **The home folder switch.** The **Orkestrator home folder access** switch of
  the coordinator's machine decides about ordinary home folders for every
  coordinator, a project's too. It is asked when each picture's turn to be read
  comes, so turning it off also stops the ones still waiting in a call.
  Checkouts, environments and the conversation's own attachments do not need it.
- **What is refused in the home folder.** Orkestrator's data and the folders its
  worktrees live in, hidden files and folders, the credential stores of
  `HOME_CREDENTIAL_PATHS` (`home-credential-paths.ts`), and application data:
  `~/snap`, and `~/Library` on macOS except its cloud drives. The path is checked
  as it was named, before the disk is touched, and again once its links are
  resolved. Orkestrator's data, credential stores and other projects' worktrees
  are refused inside a checkout or worktree too, and so is `.git`.
- **Links and swapped files.** A path inside an environment or checkout belongs
  to it: a link that stays inside is followed, one that leads out is refused,
  even to a folder that is allowed by itself. The resolved path is then opened
  without following any link on it, must be a regular file with a single name,
  and is dropped when it changed while it was read. So a file swapped for a link
  after the check is refused. In a container no link is followed at all, and a
  file with a second name is refused there too. A worktree whose own folder, or
  one above it, became a link is refused, and so is a conversation's attachment
  folder, for reading and for writing.
- **Only pictures** (`picture-read.ts`). The signature must be a PNG, JPEG, GIF or
  WebP and the decoder must read the whole file; the name plays no part. The
  refusal is the same sentence for everything else.
- **Another machine.** The machine that holds the file runs `read_node_image`,
  which makes these checks and the smaller copy there, so one bounded picture
  crosses the link. It serves environments and the project's checkout only. The
  receiving machine checks the answer again. A machine without the command is
  reported as one that must be updated first. An unexpected failure there is
  logged here, and the coordinator gets a general sentence.
- **Several at once.** Good pictures are shown when others fail; each failure is
  named with its reason. Every entry of the answer carries `index`, its place in
  the call from 0, because two workers often use the same path. The answer stays
  under 48,000 bytes, since the Cursor and Pi bridges cut a tool result at
  50,000: long paths, reasons and notes are shortened, the Markdown never is, and
  a picture without room is named as one to ask for in another call.

| Limit | Value | Why, and what happens there |
| --- | --- | --- |
| Pictures in one call | 10 | A call has to end within the providers' tool time limits; name the rest in another call. After 30 seconds no further picture is started, and the ones left are named |
| File read | 40 MiB | Bounds the memory of a read, of which two run at once; a larger file is refused |
| Picture decoded | 120 megapixels | Bounds the memory of a decode, which the file's size does not. It holds a 108-megapixel phone photo; reducing an interlaced PNG at the limit took the process to about 820 MiB, so one picture is reduced at a time. A larger one is refused |
| Picture kept | 5 MiB and 40 megapixels | The conversation decodes no more pixels and its reader stops at 10 MiB. A larger picture is replaced by a WebP copy of at most 8 megapixels, and the coordinator is told both sizes. An animation keeps its first frame |
| One conversation | 300 pictures or 300 MiB | Bounds the disk an open conversation can fill. New ones are refused, earlier ones stay, and a new conversation starts with room |

A copy is named after its content (`shown-pictures.ts`), so showing a picture
again, or repeating a call whose answer was lost, finds the copy made before. The
copy is compared with the picture first; one that was changed or damaged is
refused and left as it is. A conversation that closes during a call drops only a
copy that call made, never one an earlier reply shows. The
copies are removed with their conversation's attachments: when a closed
conversation leaves retention, and with the project.

How it is verified, with no provider turn:

- `picture-read.test.ts`, `shown-pictures.test.ts`,
  `commands/registry-shown-images.test.ts` and
  `control-mcp/show-images.test.ts` cover the checks on content, the limits,
  every source and refusal, the answer of an older machine and the tool itself.
- `commands/registry-shown-images-docker.test.ts` reads from a real container
  (opt-in: `ORKESTRATOR_TEST_DOCKER_IMAGE=orkestrator-v2:latest`; it runs with
  `--network none`), then removes it and checks that the copies stay.
- `bun scripts/qa-coordinator-show-images.ts` starts two real backends from
  source, links them over the real gateway and shows pictures from both, with
  no agent.

### GitHub

A main coordinator answers questions about GitHub and makes small changes
there without a worker, through two Control MCP tools
(`control-mcp/github-tools.ts`, capability `github`, main role only). They run
in the backend with the GitHub credential from Settings (the host `gh` login,
or the stored token), on every coordinator platform alike; the coordinator's
own shell stays off the network.

- **`github_read`** reads any repository that credential can see. `repository`
  is `owner/name`, the project's own when absent. `kind` picks the read:
  `issues` and `pulls` (lists, by `state`, `labels` and a `query` in GitHub
  search syntax), `issue` and `pull` (one by `number`; `pull` adds checks and
  commit statuses, each reviewer's latest review, requested reviewers and
  changed files), `runs` (Actions runs, by `branch` and `status`), `run` (one
  by `actionsRun`, with its jobs and failed steps; `failedLogs` adds, for
  each unsuccessful job, including timed-out jobs, the end of its log and its annotations, errors first:
  the reason GitHub gives when it never started the job, such as a billing
  or runner problem that leaves no log, and failures a test reporter pinned
  to a file and line), and `api` (a JSON REST `GET` of `path`, or a GraphQL
  `graphql` document). The backend parses the whole document and admits only
  query operations and their fragments. General API reads stop at redirects.
  A path may not hold `..`, as written or encoded, with one exception: a
  comparison, `/repos/<owner>/<name>/compare/<base>...<head>`, of two commits,
  tags or branches in the project's own repository. The backend checks both
  sides and builds the path again from them, so neither can lead elsewhere. A
  comparison in another repository, or with a fork's branch, is refused with
  the reason.
- **`github_write`** changes the project's own repository only, as the
  Settings GitHub user: `comment` on an issue or pull request, `update` its
  title, body, state (with optional `stateReason`), labels and assignees, `reviewers`
  to request or withdraw reviews (a login, or `org/team`), and `rerun` an
  Actions run (failed jobs only unless `failedJobsOnly` is false). It asks no
  approval, as the Linear tools do not. A partial update or reviewer request
  reports `outcome: partial`, the `completed` steps and the `failed` step.
  A retry repeats the change.

**Writes cannot reach another repository.** `github_write` has no repository
argument. Its other write commands (`add_github_project_comment`,
`update_github_project_issue`, `request_github_project_reviewers`,
`rerun_github_project_workflow_run`, in
`contract/domains/pull-requests/commands-github-repository.ts`) take only a
`projectId`, which the command boundary holds to the coordinator's project,
and resolve the repository from the project's stored URL. The pull request
viewer's writes name any `owner`/`repo`, so the coordinator boundary refuses
every one of them (`GITHUB_ANY_REPOSITORY_WRITE_COMMANDS`). Reads of other
repositories are allowed on purpose, so what a coordinator reads in another
repository can still reach the project's own through a comment.

**Authorized merge** is a project setting on the coordinator's machine.
Only the main coordinator can use `github_write` with `kind: "merge"` and
a PR number. The internal `merge_coordinator_pr` command resolves the project
from the authenticated scope and checks the current setting again before the GitHub write.

- **Off** is the default. The user merges.
- **On request** merges what the user's own message asks for: one PR (“Merge
  PR #42”), several (“Merge PR #7, #8 and #9”, also as links) or every one that
  was reported ready (“Merge them all”). See
  [Merge requests](#merge-requests-on-request).
- **Autonomous** requires the exact URL recorded for a coordinator publication,
  a review's auto-PR, a completed project pipeline or an
  [AGENTS.md proposal](#saving-decisions-to-agentsmd) of this project that the user
  approved with merging. That covers only the commit Orkestrator pushed, into the
  base branch it was opened against, checked before the decision and again right
  before the write; without a record of that commit it is refused. One they chose
  to open without merging is refused too
  (`approvedAgentsMdPullRequest`): the user merges it, or asks for it under On
  request. Watching or resolving
  someone else's PR gives no permission. A pipeline records the URL it
  shipped, so its PR qualifies as is. A `create_pr` or auto-PR follow learns
  its URL from the PR monitor, which cannot tell who opened the PR, so the
  merge also requires GitHub to show the PR was opened by the merging account
  no earlier than the publication was requested (a minute's clock skew
  allowed). A PR someone else opened on the branch while the PR tab ran is
  refused.
- Autonomous acts on readiness wakes, so an Autonomous project's PR and
  pipeline notices are delivered as Finished work even when Coordinator
  status wakes are Off.

The setting is about the coordinator's own merges. A pull request that saves
decisions to AGENTS.md is merged by Orkestrator itself when the user approved
that in the review window, whatever the setting is, Off included
([below](#saving-decisions-to-agentsmd)).

**What makes the PR good to merge** is the Require checks to pass setting of the
machine its environment is on ([merge decisions](merge-decisions.md)). An
environment that never recorded the PR is
[found by its branch](merge-decisions.md#a-pull-request-nobody-recorded). On,
GitHub's checks have to pass, and the tool waits up to 45 seconds after the last one
finished, because a job that depends on it may not be listed yet. One call takes at
most 50 seconds for this; after that it says that nothing merged and to ask again
([the wait](merge-decisions.md#after-the-last-finished-check)). Off, the pipeline's own results decide and failed
checks are only reported, while passed ones can
[spare a run of the affected tests](merge-decisions.md#when-githubs-checks-spare-a-run). When
affected tests have to run first, the tool says so, with how many are done,
and starts them; the coordinator does not retry and is woken with `pr-ready` or
`pr-tests-failed` when they end. Under On request the user's request stays until
then, so they do not ask again.

Ownership, or what the user asked for, is checked first, because the decision can start tests and push the
target branch into the PR. The tool then checks GitHub again for the open, non-draft PR, reviews, checks (when
they decide), mergeability and write access. It uses the viewer's default allowed method,
pins the head and rechecks the base, with no branch deletion or override.
The reviews are read once more just before the write, because the head pin
cannot see a change request that arrived during the other reads.
The conversation gets the URL, method, commit and, with checks not required, the
merge report. The project keeps the
coordinator action receipt and emits the `coordinator` log event `pr.merged`.

- **Requested changes under Autonomous.** A refusal for a reviewer's change
  request marks the PR's live follows `reviewBlockedAt`. Their ready wake is
  then held, and GitHub's reviews are read at most once a minute
  (`pullRequestChangesRequested`); once the change request clears, the
  ready notice is sent once more. Any other state change ends the hold.
- **A check that runs again after the ready notice.** A merge that finds one
  running marks the PR's live follows `checksPendingAt` and asks the PR monitor to
  read again. Readings that began before the mark are not news; the first later one
  that is ready sends the notice once more, also when the check ended before any
  reading saw it. A machine that does not say when it read gets two minutes
  (`COORDINATOR_CHECKS_REREAD_MS`).
- **A merge whose answer is lost.** When the merge was sent but GitHub's
  answer was lost or said `merged: false`, the PR is read back; merged at the
  pinned head by the same account, it counts as this merge (`pr.merge-reconciled`,
  then `pr.merged`). A receipt that cannot be saved still answers the merge,
  and an identical retry in the same backend replays it. After a restart the
  retry reclaims the pending receipt and accepts a PR the same account merged
  after the receipt was admitted.

**Not offered:** repository settings, branch
protection and rulesets, deleting anything, releases, and dispatching
workflows. Those stay with the user or a worker.

**Bounds.** Lists return at most 100 items and say `truncated` when results
were omitted or GitHub search was incomplete. The mixed issue feed scans up
to five pages. Issue and pull request bodies and comments each have a
20,000-character cut, and the body and newest 50 comments share an
80,000-character serialized budget. `olderComments` counts omitted comments
and `discussionTruncated` reports shortened text or omitted comments. A pull
request lists at most 300 files and reads up to three pages each of reviews,
check runs and commit statuses. `reviewsTruncated`, `checksComplete` and
`checksAvailability` report gaps in those reads.

A run reads diagnostics for up to five unsuccessful jobs. Each log tail keeps
16,000 characters and reads at most 20 MiB. Its short-lived download URL gets
no credential. Up to three pages of annotations are ranked and the first ten
are returned, with annotation messages cut at 1,000 characters.
`annotationsTruncated` flags omissions and `annotationsUnavailable` gives an
error code when a page could not be read. An `api` response is limited to 1 MiB
before JSON parsing. Answers over 200,000 serialized characters come back as
the start of the text with `truncated: true`. A comparison may be 16 MiB,
because it carries patches; over 200,000 characters it comes back without them,
as its counts, commits (first line of each message) and files, with
`truncated: true` and a `left_out` note. Errors include bounded GitHub
validation details with the credential redacted.

The two tools replace eleven, one per read and write, because every tool's
schema is sent on every turn: together they cost about 3.6 KB
(`coordinator-schema-size.test.ts`). They run on this machine, with this
machine's credential, and take no `nodeId`.

#### Merge requests (On request)

The backend reads the user's message (`parseMergeInstruction`,
`coordinator/merge-request.ts`); the agent never decides what it permits.

- **The whole message is the instruction.** A condition, a negation, a quote,
  pasted text, an attachment or another task beside it permits nothing. Neither
  does a question, except “Can you merge …?” and one PR with a question mark.
  This is the same for every way to send it.
- **Named:** up to 20 PRs of this project by number or link, separated by commas,
  spaces, “and”, “&” or new lines.
- **All:** “Merge all”, “Merge all three”, “Yes to all, merge please”. That is
  every open PR whose newest notice in this conversation said it is ready
  (`pr-ready`, or a finished Resolve tab with a ready PR). Only notices this
  machine's Orkestrator wrote and the conversation was given count, for as long
  as the mailbox keeps them; a notice another machine relayed does not, so such a
  PR is asked for by number. A notice given after the user sent the message adds
  no PR, because they had not been told. When the message names another count, or
  names one while GitHub gives no answer about one of them, nothing is
  permitted and the turn is told which ones are ready.
- **Only a message the user typed and sent** in the main conversation can make a
  request: one that starts a turn, one sent into a running turn (a steer), or one
  that waited in the queue. Who started the running turn does not matter.
  Mail, wakes, timers, recovery, a retry, a resend, the public CLI and API,
  schedules, a steer marked `automated`, an answer to an agent's question, text
  the backend wrote for the user, and another conversation cannot make one or
  extend it (`turnMayRequestMerge`; `queuedOwnWords` in
  `native-agent/queue-sender.ts`). The sender is decided where the message comes
  in, never from its text: a tool result or a web page is not a message.

Each PR is read on GitHub when the message is sent, and its request
(`requestedMerges` on the conversation) covers that commit and base branch. One
that is not open, or that GitHub gives no answer about, is not permitted. The
turn's context block says what is permitted, in which order, or why nothing is.
A merge that is refused although the user did send an instruction gives that
reason (`MergeRequestActivity.refusal`) and does not ask for the wording again.
The reason is given only for the PRs the message names, or for any after “Merge
them all”.
Every PR is then decided and merged by itself. The first try of each has to
follow the order of the message (`assertMergeOrder`): a call for a later PR is
refused until every earlier one was tried. A refusal or a wait counts as a try.
That includes an earlier one that another message had asked for already (`after`
on the request).

##### During a turn and from the queue

Such an instruction is recorded when the user sends it (`coordinator/sent-merges.ts`;
`sentMerges` on the conversation). The record permits nothing until
the message is delivered, and then makes one request however often it is delivered.
Of two deliveries at once, the first makes the record. The newest 20 are kept, and
older ones while their message waits in the queue, its delivery is not settled, or
its turn runs and made no request from it yet. With 200 of those, a new
instruction permits nothing and says so.

- **A steer goes out at once; GitHub is read beside it.** Waiting for GitHub
  first could make the steer miss its turn. The steer therefore carries a note
  from what this machine knows: the PRs, their order, and that the merge call says
  why one may not be merged. The note is a context block in front of the words,
  which every provider passes on and transcripts leave out. A repeated send
  carries the same note, because bridges compare the text.
- **The merge call waits** for GitHub's answer, and for the steer to be known as
  delivered, for up to 15 seconds. After that it says that nothing merged yet and
  to call again; the user does not ask again. GitHub has 30 seconds to answer.
- **It makes its request in the running turn** once the agent has the message. A
  steer Claude accepted but has not read yet does not count. It adds to the
  requests of the turn and ends none. One for a PR that is asked for already at
  the same commit changes nothing.
- **A steer that missed its turn** becomes a turn or a queued message, and the
  request is made there, for the commits of when it was sent. One that was
  refused or never arrived leaves nothing behind. An uncertain one counts once
  its delivery is confirmed, if the turn still runs. A PR the user took back
  meanwhile stays taken back wherever the message is delivered.
- **A queued message** covers the commits and the ready notices of when the user
  sent it, also when it is steered from the queue or delivered after a restart.
  A PR whose commits changed while it waited is not merged, and the answer says
  so. A saved edit is a new message, sent at that moment, also when only its
  files changed or nothing did; an edit that is not saved changes nothing. A file
  that is beside the message when it is delivered permits nothing. A message
  queued by a version that kept no record permits nothing and says that.
- **A message that found the agent busy** and went to the queue keeps what it
  covered when it was first read. GitHub is not read a second time for it.

Messages from an older client work the same: the backend does all of this.

##### How long it lasts

A request ends with its turn, and one made by a steer ends with the turn it was
sent into (`turnStartedAt`), whoever started that. Which turns still run is kept
in memory (`MergeRequestActivity`, `core/merge-requests.ts`), so a backend
restart ends it too, and the user asks again. A later steer into the same turn
does not bring it back, also when it had made no request yet. When Orkestrator itself
postpones the merge because affected tests have to run, or wait to run, it is
marked `waiting` and stands without another message. The PR is followed, its
notices come even with status wakes Off, and its `pr-ready` notice says that the
user already asked. When the PR could not be followed, the request stays and the
coordinator is told to call merge again in a few minutes instead of waiting to be
woken, also on each later turn while no live follow of the PR wakes it. In every
other case the answer says that nothing needs to be done now and what wakes the
coordinator. A waiting request ends when:

- the PR is merged or closed, or its check fails. A failed check of another
  commit, or one read before the user asked again, does not count;
- its commits or base branch are not what the user asked to merge. Orkestrator's
  own update with the target branch does not end it: the merge check recorded
  that commit (`mergedFrom`), and a worker's machine relays it. One that does not
  relay it, because it is older, ends the request and the user is asked again;
- Authorized merge leaves On request, also when it is turned back on. That save
  gives the project a new period (`mergeRequestEpochs` in `config.json`), and a
  request counts only in the period it was made in, even when it could not be
  removed or its message was still being sent;
- 24 hours have passed since the user asked, which for a message from the queue
  is when they sent it. An older one still counts in its turn, but cannot wait;
- the user takes it back: `github_write` with `kind: "cancel-merge"`
  (`cancel_coordinator_merge`) ends it, up to the moment the merge is sent to
  GitHub. After that the answer is that it is too late. It also takes the PR out
  of a steer in this turn that has not made its request yet. Nothing the
  coordinator can call makes or extends one.

An answer about one request never changes a newer one for the same PR: each is
told apart by its time, commit, base branch and period (`sameMergeRequest`).

A merge check for a request that ended pushes nothing more to the PR on this
machine. On another machine it can still update the branch until its own
15 minutes are over; nothing is merged. A request stored before this field
existed (`requestedMergeUrl`) no longer counts.

## Worker delegation

### Routing

The main coordinator's context carries a short routing section,
`COORDINATOR_ROUTING_RULE` (`packages/protocol/src/coordinator.ts`):

| Work | Route |
| --- | --- |
| Fully specified: it can be written up as a ticket with acceptance criteria | `create_ticket`, then `start_build_pipeline` for it |
| Smaller or interactive | An idle worker that already fits, through `send_prompt_to_tab` or `launch_job`; otherwise `launch_environment` with a prompt, then back and forth with that worker |
| Anything that would run in the project home | Exceptional circumstances only, after telling the user why an environment will not do |

All work runs in an environment with its own worktree or container. The
project home is the user's own checkout, and an agent working there conflicts
with the user's own work in it. The role line says the coordinator gets the
project's work done through workers and never alters the checkout itself.

Whether a real model follows the table is checked by the live coordinator
suite's `routing` scenario (`mise run test:agent:coordinator --scenario
routing`; see "Live coordinator suite" in
[`agent-testing.md`](../development/agent-testing.md)). No rule makes a user's
request to review a branch a Multi Review: the user decided on 2026-11-14 that
the coordinator chooses by the change's size, so the scenario's `review` case
accepts either a Multi Review or the coordinator's own read of the change
(`get_worker_changes`) and answer, and records which it was. Evidence and
decisions:
[coordinator-live-conformance.md](../development/coordinator-live-conformance.md#routing-scenario-evidence-and-decisions).

### Task and Interactive launches

A prompt environment a coordinator launches has a kind, the same
`interactionMode` the New Environment dialog stores
([Interaction mode](build-pipeline-view.md)). `launch_environment` and
`fork_worker` take it, and it is `task` unless the coordinator asks for
`interactive`.

| Kind | Use it for | Plan mode | Questions |
| --- | --- | --- | --- |
| Task (default) | Work the agent can carry out alone | The agent never enters it by itself, on any turn, a person's included | None to the user. It may still message its coordinator, end its turn and carry on when answered |
| Interactive | Work that should ask the user, or be planned and agreed first | Allowed; the coordinator can read, accept or return the plan | Allowed |

- **Work a coordinator sends never stops on a plan, except in an Interactive
  environment.** Every Build turn a coordinator, a schedule, a workflow or
  another agent sends carries the `preventPlanMode` guard: an opening prompt, a
  later prompt, a job, a worker command, mail, and the resends and queued copies
  of each. That covers pipeline environments, whose pipeline may have finished,
  and environments with no kind. In a Task a person's turns carry it too. The
  rule is `turnPreventsPlanMode`; how it is applied and how each agent keeps to
  it is in [agent-engines.md](agent-engines.md#plan-mode-and-unattended-turns).
- **A delegated job is told as well.** Where its turn is guarded, the prompt
  `launch_job` writes says to work without plan mode, as a Task's opening prompt
  does.
- **Terminal tabs.** `launch_terminal` starts Claude without the tool that enters
  plan mode under the same rule, and a tmux tab keeps that through restarts. Mail
  into a tmux tab a person opened is guarded for the turn it starts, and waits
  while that tab is in Plan.
- **A person still can.** The guard stops only the agent's own switch. A turn
  whose mode a person set to Plan in the tab plans as before.
- **Task and plan together are refused.** `conversationMode: "plan"` with a Task
  launch, or a plan-mode job or prompt sent to a Task environment, fails before
  anything starts and says plan mode needs an Interactive environment. In a
  pipeline environment or one with no kind, `conversationMode: "plan"` still
  plans.
- **A coordinator's prompt builds unless it asks to plan.** `send_prompt_to_tab`
  with no `conversationMode`, and `run_worker_command` for anything but `/plan`,
  ask for Build outside Interactive environments, so they never take the Plan a
  person left selected in that tab. Their choice stays for their own prompts. In
  an Interactive environment both use the tab's mode. OpenCode has profiles
  instead of a mode, so outside a Task its tab keeps its own. Mail names no mode
  and builds too outside Interactive environments, except mail the user wrote,
  which follows the tab.
- **Other machines.** A node that predates the kinds would ignore them, so a
  launch or fork there is refused, before anything runs, with the advice to
  update it (hello capability `coordinator-worker-plans`). So are `launch_job`
  and `send_prompt_to_tab` into a Task environment there, because that node
  sends no guard with them. Mail is not refused: a worker that waits for a reply
  would be stranded. In a pipeline environment or one with no kind nothing is
  refused: a node that predates the rule accepts the work and lets its agent
  plan, as it did before.

### The context block

Every coordinator turn, including mail wakes, starts with a context block built
by the pure `buildCoordinatorContext`
(`packages/protocol/src/coordinator-context.ts`). The service does the reads
(`coordinator/context-reads.ts` and the existing helpers) and passes the answers
in, so a test can check the block's content and size without a service. A test
holds a main coordinator's whole block, before the research, node and checkout
lines, under 11,980 characters: where it is sent inline it is paid on every
turn, so raising that limit is a decision about cost.

Most of the block is fixed rules: role, scope, tools and delegation
(`buildCoordinatorRules`), about 10.2 KB of a 10.4 KB block. Only the rest
changes from turn to turn: the project, the coordinator id, the research and
node lines, the repository revision, branch and commit, the checkout update
and the pending-work line. Since network-bytes 3007 the rules go to the Claude bridge
beside each coordinator prompt (`coordinatorInstructions`). The bridge confirms when its
system prompt holds the rules. A turn's message then carries only
the changing lines and a pointer to the rules
(`buildCoordinatorContext(input, { rules: "system" })`), about 0.7 KB instead
of 10.4 KB, and the history no longer accumulates a copy of the rules per turn.
The message falls back to the whole block whenever the provider has not
confirmed that this provider session holds exactly these rules: the first turn
of a provider session, the first turn after the backend or the bridge
restarted (the confirmation is kept in memory only), the first turn after the
rules changed (a new base branch, scheduling or messaging switched), the first
turn after a compaction, and every turn on a platform without the channel. A
confirmation is tied to the context generation the bridge reported on its
no-touch activity read just before the confirming prompt left (network-bytes
2032); a compaction, rewind, conversation reset or re-hydrated session moves
it, so the next turn carries the rules in its message again, and a bridge that
reports no generation never has its rules held. A caller cannot supply rules of its
own: the trust boundary drops them, and the bridge accepts them only for a
session created under the coordinator policy. The rules are guidance; the
read-only boundary is still the policy and the shell allowlist below.

| Platform | Where the rules travel | Survives compaction and resume? |
| --- | --- | --- |
| Claude | System channel: appended to the `claude_code` preset after the read-only line. The bridge answers `coordinatorInstructions: "system"` on the prompt it accepted, which is the only thing that lets the backend shorten the next turn. A CLI's system prompt is fixed at launch, so changed rules relaunch an idle CLI and refuse a turn while the CLI still owes background work (409, like changed repository instructions) | Yes by construction: the system prompt is sent with every model request and is not part of the history a compaction summarises. The first turn after a compaction still carries them in its message as well, because the context generation moved. A resume launches a CLI with the rules from that turn's prompt. Live check pending (manual-test checklist) |
| Codex | Whole block in the message. `developerInstructions` is set per thread start, resume or fork, `turn/start` has no instructions field, and a loaded thread ignores a resume's changed instructions | Not verified how compaction treats developer instructions |
| OpenCode | Whole block in the message. A durable instruction entry exists, but coordinators get none today | Not verified across compaction |
| Pi | Whole block in the message. `appendSystemPromptOverride` is rebuilt only on attach or reload | Not verified across compaction |
| Grok | Whole block in the message. `_meta.rules` is fixed at `session/new`; changed rules need a new session | Not verified across compaction |
| Cursor | Whole block in the message. Cursor has no system channel a bridge can use (the SDK's `systemPrompt` replaces Cursor's whole prompt and is enabled per account) | — |

The block names the project (`Project: <name> at <checkout> (id <id>)`), falling
back to the id when the project cannot be read. A main coordinator that can
delegate gets a last line, the pending-work line, described
[below](#the-pending-work-line).
It sits last so the changing line does not disturb the cached text ahead of it.
Names, paths and titles from outside the backend go through
`inlineCoordinatorContextText`, so none can add a line or close the block.

### The pending-work line

The block's last line says what will wake this conversation, so a coordinator
about to end a turn does not have to guess, also after a compaction has cost it
its history:

- `Waiting on 5 workers: "a", "b", "c" and 2 more; 1 build pipeline; 2 followed
  pull requests; 1 timer (next 2026-01-05T13:00:00.000Z). list_workflows with
  openOnly shows each worker's and workflow's state.`
- `No running work or timer will wake this conversation.`

The hint names what `list_workflows` can show, so never a subork call or a timer.
It names `openOnly`, because the full list is long and may leave open work out.
That filter lists the records counted here and no others: both read their places
from `coordinator/pending-work.ts` and `coordinatorOpenWorkerRecords`, the list
through the internal command `list_coordinator_open_work`. The second sentence speaks of work and timers only: mail is not
read, so a reply owed by another node's coordinator may still wake the
conversation.

`readCoordinatorWaitingOn` (`coordinator/context-reads.ts`) reads the workers
and `readCoordinatorPendingWork` (`coordinator/pending-work.ts`) the rest: build
pipelines, Multi Reviews, followed pull requests, graph runs, feature plans,
running `ask_agents` calls and the coordinator's active `remind_me` timers (none
while scheduling is off, when nothing fires). It counts each worker once and
reads one environment per name it spells out (never more than
`COORDINATOR_WAITING_ON_NAMES`). A worker on another node is named as that node
last reported it, or as any record of the same environment names it, such as the
build that created it.

A record that has not ended is not enough to be counted. What does not wake the
conversation by itself follows under `Not a sure wake:`, and when only such work
is left the line opens with `Nothing pending is sure to wake this conversation.`:

- workers waiting for an answer that was already reported, or never will be while
  status wakes are off. A worker with another request still running counts as
  running;
- pull requests with nothing left but the merge: "waiting only for the user's
  merge", or "ready for you to merge" while Authorized merge is Autonomous or
  the user [already asked](#merge-requests-on-request) for it. One whose request
  still waits for tests counts as a wake, also while status wakes are off;
- work already reported that moves on only when someone acts: a paused build or
  review, a pull request that conflicts or fails its checks with no Resolve tab
  at work, a graph run waiting for a person. So is an open pull request held by a
  missing review, a requested change, its draft state, a base it is behind or a
  missing merge permission. Status wakes keep that reason on the follow
  (`heldReason`, from `prHeldReason` in `coordinator/pr-status.ts`), also for a
  worker on another node; while checks are still running nothing is recorded and
  the pull request counts as a wake;
- work that "may not report back": a pull request held by checks GitHub requires,
  which may still pass by themselves; a Multi Review whose PR session was
  reported as started, because a tab that ends without a pull request is reported
  by nothing (such a review is listed for an hour); a build here in a phase this
  backend does not know; and a build or Multi Review on another node that has not
  answered for five minutes (below);
- reviews and pull requests while status wakes are off, which are then not
  reported (a review only when it ends);
- the coordinator's other schedules, including reminders that wait for an event.

A Multi Review that reported its result and waits for a decision is left out:
such records stay for weeks. When its pull request has a follow of its own, only
the review's PR session is left to that follow; the review still counts while it
addresses new findings. A feature plan whose failure was reported is left out
until the user retries it.

**When each kind of work stops being counted:**

| Work | No longer counted once |
| --- | --- |
| Worker | its turn ended, or its environment stopped, failed or was deleted. A build pipeline or Multi Review worker: once it or its run ended ([below](#messages-to-pipeline-workers)) |
| Build pipeline | its record says `complete` or `failed` (a cancel is `failed`), or is gone, whether or not its last notice could be delivered. The notice stays owed and is retried |
| Multi Review | its result was reported, or its record is gone |
| Pull request | its merge or close was reported |
| Graph run, feature plan | its end was reported, or its record is gone |
| A start that failed, or was replaced by a retry | never counted: its record is still a reservation (`pending`, `pending:<request id>`) |

**Work on another node** is placed by its machine's last answer, without a read
over the link for the line itself. The status wakes read every followed build and
review there on each 60 s sweep and on each change that node relays, and
`CoordinatorWorkReadings` (`coordinator/work-readings.ts`) keeps the answer in
memory. A build counts while its machine says it runs. When the machine does not
answer, or answers with a phase this backend does not know, the last known answer
stands for `REMOTE_WORK_UNREADABLE_MS`, **five minutes** (five missed sweeps); after that the build or review "may not report back" until
its machine answers. An end never goes stale. The clock of a record not read since
this backend started runs from its first look, and what the node last reported
places it until then. A review there counts again once
this coordinator starts Address Findings on it (`addressingStartedAt`), until its
next notice.

Nothing about this is stored, so records left behind by an earlier version need no
migration: the first repair sweep after an update reads them and they drop out.

When any of this cannot be read the line is left out and
`context.pending-work-unreadable` is logged. That nothing will wake the
conversation is said only when everything was read. A worker's name is the
exception: an unreadable one is named by its id.

### Which environments a coordinator may act on

Worker mail is untrusted, so an injected worker can ask its coordinator to have
some other environment run something, which that environment would then do
under its own, possibly looser, policy. A coordinator therefore sends work only
to environments it created. The setting **Let the coordinator use environments
it did not create** (Project Settings, Coordinator;
`coordinatorOtherEnvironments` on the repository record, absent meaning off)
widens that, per project and for as long as it is on. A coordinator cannot
change it: `update_repository_config` and `patch_repository_settings` are on the
invoker's refused list. The refusal
(`COORDINATOR_ENVIRONMENT_ORIGIN_REFUSAL`) names the setting, so the coordinator
can tell the user what to do.

Each refusal is counted, content-free, in `coordinatorEnvironmentRefusals` of
`/__orkestrator/metrics` (`coordinator/environment-refusals.ts`): by what was
refused (`tool`, `mail`, `mail-reply`, `node-mail`, `node-mail-reply`,
`review-address`, `workflow-control`), by node (`local` or `remote`) and, for a
Control MCP tool, by the tool's name. No id or input is kept, and the counts
start from zero with each backend. They exist to show whether the default is
too strict, in particular whether replies to an environment's own mail are
most of the refusals (to-do 6080 (retired) task 6). Reading them, and
choosing whether replies get an exception, is an item in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md); an
agent builds the exception only if that is the choice.

The answer comes from `coordinatorCreatedEnvironment`
(`coordinator/environment-scope.ts`), and it is per coordinator, not per
conversation: every worker belongs to the main coordinator, so a takeover from a
side agent, a new main after a closed one and an adopted workflow all keep their
workers. An environment counts when this coordinator has, on the same node
(`nodeId`), a settled record of:

- an `environment` launch (it carries `baseCommit`; a `delegation:` record does
  not, because asking an environment something does not make it yours);
- a `build-pipeline` or local `graph-run` with `createdEnvironmentId` naming
  the environment it actually created. The completion write records this only
  for a new environment. Pipeline reservations also retain `createsEnvironment`
  when requesting creation: a reclaimed admission may return before provisioning.
  Local provisioning saves repair the receipt, including when provisioning wins
  the race with association completion. For a remote pipeline, the next authority
  lookup reads the node's pipeline and persists its environment ID; retention
  keeps the unresolved remote creation intent until then. This marker alone
  never grants access. Deferred graph provisioning records its environment when
  published. Retention keeps the creation receipt while that local
  environment exists, and keeps remote creation receipts conservatively.

Workflow membership alone grants no authority. A review, a pipeline targeting
an existing environment, or an existing-environment graph launched under the
opt-in does not adopt that environment. Turning the setting off revokes access.
Legacy workflow records without creation evidence fail closed; use the setting
for those environments. Creation receipts remain sufficient even after the
pipeline or graph history itself is removed.

An environment with no such record, an older one included, is treated as not
this coordinator's. Nothing distinguishes it from one the user made by hand, so
allowing it would leave the check nothing to refuse. It takes the safe, explicit
outcome [version-compatibility.md](version-compatibility.md) allows for a field
an old version never wrote: the refusal, with the setting as the way out.

What the check covers is listed tool by tool in
`control-mcp/coordinator-environment-scope.ts`, and a test fails on an
environment- or workflow-taking tool that is in no list:

- **Checked:** `send_message` (`toEnvironmentId`, in its commands, because a
  reply's destination is resolved inside the tool; replies get no exception),
  `send_prompt_to_tab`, `launch_job`, `launch_terminal`, `stop_worker_turn`,
  `run_worker_command`, `set_worker_goal`, `pause_worker_goal`,
  `fork_worker`, `start_environment`, `stop_environment`,
  `open_worker_browser`, `edit_worker_tab`, `create_pr`, `resolve_conflicts`,
  `launch_multi_review`, `start_build_pipeline` (`existingEnvironmentId`),
  pipeline resume, restart, pause and cancel (resolved through `pipelineId`),
  Multi Review resume and cancel (resolved through `workflowId`),
  `launch_graph` (`environment.environmentId`), and `transfer_files` (its
  destination). Standard and custom review addressing always take the check,
  including reviews already followed by this coordinator, since addressing
  starts an agent in that environment.
- **Not checked, reads:** they send nothing and start nothing, including
  `get_tab_transcript`, `get_worker_changes` and `list_worker_commands`.
- **Checked only for a plan:** `answer_worker_question`. With `plan` it acts at
  once, so it takes the check, and then its own stricter one
  ([below](#reading-and-answering-a-workers-plan)). With an answer to a question
  it only asks the user, like the next group.
- **Not checked, user-approved requests:** `request_root_changes`, `request_environment_deletion`,
  `request_project_file_update`, `request_env_value_reveal`, `restart_nodes`. The user is already
  the one deciding.
- **The project home** keeps its own rule below, which ends in the user's approval.

Addresses that are coordinators (`"coordinator"`, a side agent, a node's main
coordinator, the command node's) are not environments and are not checked.

### Messaging the project home

Every other coordinator action refuses the project home (see
[Project home](#project-home)). `send_message` to it is allowed but gated by
`send_coordinator_agent_mail` (`apps/backend/src/core/coordinator/worker-mail.ts`):

- **A reason is required.** Without `projectHomeReason` (why an isolated
  environment will not do) the call is refused with an error that names
  `start_build_pipeline` and `launch_environment`, and nothing is sent or held.
  Held messages also validate optional delivery fields; malformed tab IDs,
  subjects or reply IDs are refused rather than silently dropped.
- **Within 3 hours of a sent message** to that project home from this
  coordinator (`COORDINATOR_PROJECT_HOME_MESSAGE_WINDOW_MS`), the message is
  sent at once if it carries text only, and the tool result carries a `warning`
  that this is discouraged. Messages with images always need their own approval,
  even within this window, before their files are given to the project home
  (outside the checkout; see [Passing a pasted image on](#passing-a-pasted-image-on)).
- **Otherwise the message is held** as a `message-project-home` node action
  request, shown in the same approval dialog as `request_environment_deletion`
  and `answer_worker_question` (`ProjectHomeMessageApprovalDialog`), with the
  message and the coordinator's reason. The tool result says nothing was sent
  and that the coordinator is woken by mail. Approving sends the message as
  written, from the conversation that asked, under its own `requestId`
  (`send_approved_project_home_message`, which the coordinator's invoker and
  the node link both refuse); declining sends nothing, and the outcome mail
  says so.
- **Replay.** The approval request id is derived from the coordinator and its
  `requestId`, so a retry with the same `requestId` returns the same request
  (pending, declined, or the sent mail once approved) rather than creating a
  second one. The same `requestId` with a different message is a conflict.

Only sent mail opens the window: it is read from the mail store
(`latestCoordinatorMailTo`), counting this coordinator's messages to that
environment that were not bounced or undeliverable, whether sent directly or
after an approval. The user's own work in the Home tab is not coordinator mail
and does not count. A declined or expired request opens nothing.

A connected node's project home cannot be messaged at all: `send_message` with
`nodeId` (and a reply routed back to another node) goes through
`coordinatorNodeTarget().environment()`, which refuses the node's project
checkout as not a worker environment. That refusal is unchanged.

### Mail from a turn the user did not start

A coordinator's turn can begin with a worker's untrusted message, and whatever it
then sends would otherwise reach its recipient as "an authenticated delegation".
When the sending conversation's `lastTurnOrigin` is anything but `user`, the mail
actor carries `turnOrigin: "mail"`, and the carrier adds
`COORDINATOR_MAIL_ORIGIN_NOTE`: the request arose from agent mail, not from the
user's instruction. Mail from a turn the user started is unchanged, byte for byte.

The mark is coarse by design, the same line as the account-switch grant: it also
marks a delegation that merely happened during such a turn, and a later user turn
clears it even if the content carried over. An agent's reasoning cannot be traced
to specific input, so tracking provenance per message would only look more
precise. One limit: a message the user approved
(`send_approved_project_home_message`) is not marked, since they read it. Mail
to another node's worker carries the mark too on the version-1 `node-mail`
contract. The still-present version-0 adapter forwards `turnOrigin` only when
the leaf advertises the legacy `node-mail-turn-origin` capability (including
v2.36.5-beta and v2.36.6-beta). It omits the key for strict older leaves such as
v2.36.1, which reject it. This legacy capability read retires with adapter 0 under
to-do 8108; current hellos no longer advertise it.

`coordinatorCallTurnOrigin` (`@orkestrator/protocol/coordinator`) is the one
rule every path reads: only a turn the user started is unmarked, and an unknown
origin counts as mail.

### Delegated prompts from a turn the user did not start

The same mark reaches prompts, which are not mail (to-do 6080 (retired)
task 5). Whether a real worker reads the note is a live run in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md):

- A launch's delegation frame (`launch_environment`, `launch_job`,
  `fork_worker`, and a launch or fork on another node) ends with
  `COORDINATOR_MAIL_ORIGIN_NOTE` as its last line, after the instruction
  (`createCoordinatorDelegatedPrompt` with `turnOrigin: "mail"`). A frame from
  the user's turn is unchanged, byte for byte.
- `send_prompt_to_tab` from such a turn wraps the prompt in a frame holding
  only the note (`createCoordinatorMailOriginPrompt`). The worker already has
  its launch's frame, so the metadata and instruction are not repeated. A
  prompt from the user's turn is sent as written. This later prompt has no
  stored presentation, so the worker's transcript shows the frame as text.
- A remote fork sends the note inside the instruction text
  (`coordinatorDelegationInstruction`), which the node copies into the frame it
  builds. A node from before the note writes the same frame without knowing
  about it. The frame grammar is unchanged (opening line at offset zero, closing
  line, blank line), so an older backend or renderer parses a marked frame and
  accepts its stored presentation.
- The Control MCP tools read the origin through `get_project_coordinator`
  (`coordinatorScopeTurnOrigin`). The registry commands read it from the
  coordinator store (`coordinatorCallerTurnOrigin`). A read that fails marks the
  prompt rather than sending it as the user's.

A scheduled fire is framed from the turn that set the schedule, not from
whichever turn the conversation ran last. A coordinator schedule's owner
records `turnOrigin` (`user` or `mail`) when it is created. An `update_schedule`
or `resume_schedule` from a turn the user did not start sets it to `mail`, and
nothing clears it. The executor puts it on the fire's `CoordinatorControlScope`,
which only the backend's scheduler sets, and `send_message`,
`send_prompt_to_tab` and the launches read it in place of the newest turn. A
schedule created before the field has no `turnOrigin` and reads the newest turn,
as it did before.

### Standing work

Asked to build from a spec, a roadmap or a set of tickets, a main coordinator
works through all of it without being asked again. `coordinatorStandingWorkRule`
(`packages/protocol/src/coordinator.ts`) is part of the fixed rules of every main
coordinator that can delegate:

- The request is standing permission for the whole body of work. When an item
  finishes, merges or fails, the next one that can run starts in the same turn,
  several at once where they touch different files.
- A low-importance question never stops work: take the recommended option and
  say so. Questions only the user can answer are collected while other items go
  on, and a blocked item gives way to a later one or to research that helps one.
- Before a turn ends with work left, something has to be due to wake the
  conversation: running work, or a timer. The
  [pending-work line](#the-pending-work-line) says whether anything is. A timer
  is offered only while scheduling is on.
- It ends when the work is done, the user says stop, or everything left needs
  the user, and the coordinator says which. A single question or task ends
  normally.

While Authorized merge is Autonomous the rule names that as a further sign that
the user wants progress without being asked. It grants nothing new: Authorized
merge, deletions, account switches and every other approval stay as they are.
The rule itself is only text. While a stored standing instruction is active, the
backend also [wakes a coordinator](#waking-an-idle-coordinator) that went idle
with nothing due to wake it.

#### The stored standing instruction

The user's "keep going" words (for example "build all the tickets") are kept
outside the conversation, so a compaction or a restart cannot lose them. The
main coordinator saves them with `standing_instruction` (`action: save`, `text`,
`summary`, optional `endsAt` or `endsWhen`); the record is
`CoordinatorConversation.standingInstruction`
(`packages/protocol/src/coordinator-standing-instruction.ts`). The field is
optional, so no migration is needed and an older backend ignores it.

- One instruction per main conversation; a new save replaces it and keeps the
  original `savedAt`. `sourceTurnStartedAt` names the user message it came from.
- Only a turn the user started may save or widen it. A mail, status or timer
  turn is refused with the reason, because its text is untrusted
  (`set_coordinator_standing_instruction` checks `lastTurnOrigin`, the status
  flag, the scheduler's `turnOrigin` and `userTurnActive`). Any turn may mark it
  `finish`, or say with `needs_user` and `text` that everything left needs the
  user. A save in the turn during which the user cleared it is refused too:
  the clear is newer than the message that turn acts on. A later user turn may
  save again.
- `endsAt` (a future time within a year) ends it by the clock: after it, the
  record reads `expired` and is no longer active. A time without an offset is
  read in the user's zone (`CoordinatorWorkspace.userTimeZone`, else this
  machine's), as `create_schedule` does, and the answer names it in
  `timeZoneUsed`. `endsWhen` is a condition in words that the coordinator judges.
- A record whose end cannot be read (an `endedAt` without a known `endedBy`, an
  invalid `endsAt`) is no instruction: dropping only that field would set stopped
  work going again.
- The context block shows it on every turn, also after a compaction, as one
  bounded, JSON-quoted line before the pending-work line, also while worker
  controls are unavailable (agent messaging off). A clear or an expiry is told
  on every turn until one that carried it reached the provider, which is recorded
  as `endToldAt` (`standingInstructionEndNotice`); a coordinator's own finish is
  not told. Side agents and Orkestrator's main conversation do not get the line
  or the tool.
- The block is built before the turn is admitted, so admission reads the record
  again in the write that records the turn, and the send carries what it found
  (`native-agent/coordinator-standing-context.ts`). A clear after that is told on
  the next turn.
- The coordinator's view shows the text with a Clear button
  (`CoordinatorStandingInstructionStrip`). `clear_coordinator_standing_instruction`
  takes effect at once; an ended record stays until dismissed or replaced. It
  names the instruction the user sees by its `id`, which every save renews: when
  another has replaced it, nothing changes and the view shows that one and says
  so. Dismissing one whose time passed only hides it (`dismissedAt`), so the
  coordinator is still told that the time passed, never that the user cleared it.
- It grants no permission: Authorized merge, deletions, releases and account
  switches work as before. A new main after Change agent does not inherit it.

#### Waking an idle coordinator

A main coordinator with an active standing instruction that ends its turn with
nothing running is woken by the backend, so it starts the next work or says why
it cannot (`coordinator/standing-wakes.ts`). The wake is a backend notice in the
coordinator's mailbox. It says that it is automatic, repeats the whole instruction
as the user's quoted words, lists up to 10 open items that wait for someone, and
asks for one of three things: start the next work, `finish` the instruction, or
say with `needs_user` what the user must decide. It needs nobody's approval and
grants no permission.

It is sent only when all of this holds:

- the instruction is active, the workspace is ready, and agent messaging is on
  and not paused;
- the conversation is idle, with no draft, no mail on its way, no helper
  (`ask_agents`) or `/goal` at work, and its mailbox is neither muted nor Off.
  Mail held for a person, or for a worker to finish, is not on its way;
- the pending-work reading was complete and names nothing that is sure to wake
  it. An unreadable one sends nothing. It is read again just before the wake is
  recorded, because work can start while the account is asked about. Work that is
  stopped, quiet or in doubt does not hold the wake; it is listed in it;
- the user did not stop the newest turn. Such a conversation waits for its next
  turn. Background work the session left running holds a wake for at most 30
  minutes, because a server or a watcher never reports.

| Value | Set to | Why |
| --- | --- | --- |
| Idle time before each wake in a row | 2, 10, 30 minutes | Two minutes lets work that just started register and lets notices that are held for seconds arrive. The longer waits give a passing fault time to clear. |
| Wakes in a row without new work | 3 | A fourth would not help, and the user hears of it within the hour. |
| Time after a service start before the first wake | 2 minutes | Kept mail is delivered and the observers look first. |
| Asking a full or signed-out account again, or any account while the next try is spaced out | 10 minutes, or its reset if sooner | The user may switch accounts before the reset, and each read goes to the provider. |
| Next try after a wake whose turn could not run | 30 minutes, then 1, 2 and 4 hours | Used only while nothing says that there is room again. "Has room" does not count if the failed wake was sent on that same reading. |

- The sweep is the coordinator repair job's, once a minute; there is no timer of
  its own. So a wake comes up to two sweeps after its wait.
- The count, the waits and the stop are in `CoordinatorConversation.standingWake`
  (`packages/protocol/src/coordinator-standing-wake.ts`), tied to the
  instruction's `id`. A restart carries them on, and a new save starts again. The
  field is optional, so no migration is needed.
- A wake is recorded before it is sent. A crash in between loses one wake and
  never sends two.
- New work, a user message or a changed instruction starts the count again. New
  work is a launch, a request to a worker, a started fix run, a conflict
  resolution or a publication since the last wake. A timer or a followed pull
  request alone is none, or a wake that only sets a timer would repeat for ever.
- After `needs_user` no wake follows until a later turn ends. Work started after
  it was said takes it back.
- A used-up account (one whose next turn would be paid as extra usage included)
  or a signed-out one holds the wake. A wake whose turn failed for that reason,
  or that was never delivered, is taken off the count. Only the wake's own turn
  decides: delivered mail keeps the request id of the dispatch that carried it
  (`injectRequestId`), and that turn's end is read before other mail starts the
  next one (`beforeMail`), because most providers tell it only until then.
- A wake can wait in the mail queue, for the hourly limit or a retry. The queue
  asks again before it starts a turn, and drops the wake (`expired`,
  `superseded`) if the instruction ended or changed, the user wrote, or another
  turn ran meanwhile (`standingWakeMailObsolete`). A wake dropped this way is not
  counted.
- The wakes share one status budget key per coordinator, so the unattended wake
  budget and the hourly limit apply. A wake held over the unattended budget ends
  the waking, with the reason `wake-budget`.

After the last wake the record is marked `stopped`. The owner answers
`list_stopped_coordinators` with the project, the time, the reason and the
instruction's end time if it has one, never the user's words, and each window shows one alert per stop
(`StoppedCoordinatorAlertObserver.tsx`) that opens the coordinator. The strip
with the instruction says the same, or what the coordinator said the user must
decide; that case is no alert, because the coordinator's own reply said it. A
user message ends both at once, and so does the end time: no event tells of that,
so the window reads again when it passes.

#### How the other texts agree

The async contract, the `nextStep` of delegation results and the
[status notices](#status-wakes) agree with the rule: start what else can run, then
finish the turn. Side agents, which launch nothing, do not get the rule.
Orkestrator's main conversation gets its own form
(`ORKESTRATOR_STANDING_WORK_RULE`, `coordinator/location.ts`): it can delegate
only in a turn the user started and has no timer, so it hands over the whole body
of work in that turn, asks each project's coordinator to keep going, and on every
update says what is still running and what needs a new message from the user.

### Delegation round trip

Delegation is a round trip. `launch_environment` goes out over MCP, and the
worker's result comes back as agent mail — so a platform needs both an MCP
client and a native mailbox that can pull, ack, and be injected into.
`delegation` on the qualification is derived from those two halves, not
declared per platform.

**Delegation is available on every native platform** that has an MCP client
and `{canPull,canSend,canInject}=true`: Claude, Codex, OpenCode, Pi, Cursor,
and Grok. Cursor and Grok receive a per-tab `agentMcp` on create/prompt;
the process-env token is only the fallback. Grok still needs the host
safety setting to admit `advisory`.

**It also needs agent messaging on.** `coordinatorDelegationAvailable`
(`coordinator/context-reads.ts`) reads the setting on each turn. With it off, no
surface promises a wake: the context prompt drops the delegation rules and says
why (`COORDINATOR_MESSAGING_OFF_NOTE`), the Control MCP instructions carry that
note instead of the contract, and `withoutWakePromise` replaces the `wake` field
and `nextStep` of any coordinator tool result, and the poll guard's restated
contract, with the same note. The tools themselves stay listed and still run; a
wake they earn is held until messaging returns. Tool descriptions are static and
may still mention being woken.

Worker creation records an explicit base branch and commit. Uncommitted root
changes are not copied, stashed, or committed into a worker, unless the user
approves a `request_root_changes` request (see
[Worker surfaces](#worker-surfaces)). A container worker
can start only from a commit published to a remote branch; unpublished commits
remain available to local workers.

Workers come in two kinds. A **prompt environment** runs one prompt
(`launch_environment`, or "Task" or "Interactive" in the New environment dialog); its
review and PR are started by hand or by the coordinator. A **pipeline
environment** is one a build pipeline created and runs in
(`start_build_pipeline`, a ticket's Build button, or "Pipeline" in the New
Environment dialog); the pipeline runs build, review, fix, verify, PR and
conflict resolution itself.

The main coordinator chooses between them by `COORDINATOR_ENVIRONMENT_CHOICE_RULE`
(`packages/protocol/src/coordinator.ts`), carried in its context, in the
Control MCP instructions, and in short form in the `launch_environment` and
`start_build_pipeline` descriptions. It applies to every project:

- A pipeline environment is the default. The coordinator starts one with
  `start_build_pipeline` whenever the whole spec is known: a ticket, or what is
  being built has been settled with the user.
- A prompt environment is for investigation, or for interactive work that may
  stop, raise many questions or need back-and-forth with the user.
- A prompt environment is a Task unless the coordinator passes
  `interactionMode: "interactive"`, for work that needs questions or a plan
  (see [Task and Interactive launches](#task-and-interactive-launches)).
- With a prompt environment the coordinator owns the rest of the lifecycle.
  When it judges the work ready it launches Multi Review, then sees it through
  the fix, the PR and conflict resolution, as below. Investigation with no code
  change ends with the worker's report.

A worker never raises a pull request; a **PR tab** does, after review. In a
prompt environment the flow is build → review or Multi Review → fix → PR →
resolve conflicts:

- A Multi Review with auto-fix and auto-PR opens the PR tab itself (see
  [Status wakes](#status-wakes)).
- Otherwise the coordinator calls `create_pr` (see
  [Worker surfaces](#worker-surfaces)) once it has been told the review and
  its fix finished. Pass `nodeId` for a worker on a connected node; that node
  validates its project and worker and uses its own PR base branch and agent
  defaults. Retries reuse the same PR job on that node.
- A pipeline environment (one a build pipeline runs, whether started by
  `start_build_pipeline`, a ticket's Build button or a feature from the New
  Environment dialog) has its own PR step;
  `create_pr` refuses its own worker while the pipeline can still raise the PR.
  Forks and workers left by a removed, failed, cancelled or completed pipeline
  can use `create_pr`.
- Once raised, the coordinator follows the PR: it is woken when it opens,
  conflicts with its base, fails a check, becomes ready to merge, merges or
  closes (see [Status wakes](#status-wakes)). On a conflict it calls
  `resolve_conflicts`, which opens the worker's Resolve tab (the Resolve
  Conflicts button) and wakes it once that tab finishes, with the refreshed
  state. Merging follows [Authorized merge](#github), off by default.

The main coordinator's context carries this, the PR wakes and
`resolve_conflicts` included, as `COORDINATOR_PR_RULE`
(`packages/protocol/src/coordinator.ts`), also in the Control MCP
instructions, and `launch_environment`, `launch_job` and `send_prompt_to_tab`
repeat it in their descriptions. Every delegation frame tells the worker the
same (`COORDINATOR_WORKER_NO_PR_INSTRUCTION` in
`packages/protocol/src/review-evidence-frames.ts`): commit and report, and do
not open a pull request even if the prompt asks for one.

Full validation follows the same split. Multi Review and build pipelines run
the tests the change needs once, after their fixes
([the Test step](test-step.md)), or the full validation before review where the
project chose that order ([review preparation](review-preparation.md)). A full pass just before either repeats work on the
same commit. `COORDINATOR_VALIDATION_RULE` tells the main
coordinator to ask for focused checks when review comes next, in the same places
as the PR rule (the tool descriptions in short form). A full run is still right
when the user asks for one or its result is what the coordinator needs to
learn. The coordinator states whether review follows in every worker prompt;
when none follows, it must explicitly request all repository-required validation
before handoff. Every delegation frame (`COORDINATOR_WORKER_VALIDATION_INSTRUCTION`)
defers full passes only when the prompt says review follows, yielding to an
explicit full-run request. Otherwise the worker follows repository validation
requirements and reports any required full validation it did not run. A follow-up
sent as mail or to an existing tab does not carry that instruction, so there the
coordinator's rule is the only guard.

Reporting checks follows the same pattern. Every delegation frame also carries
`COORDINATOR_WORKER_EVIDENCE_INSTRUCTION`: a worker marks a check passed only
when it ran the command in that session and saw it pass, runs every check the
prompt or ticket lists or reports it as not run with the reason (never as out
of scope), copies items it is asked to list word for word, and, when asked to
verify, reruns at least the tests that cover the changed files rather than
leaning on another agent's recorded results. The main coordinator's Control MCP
instructions carry the matching `COORDINATOR_CHECK_EVIDENCE_RULE` so its briefs
ask for the same; it stays out of the per-turn context block because the
delegation frame already reaches every launched worker.

A coordinator turn ends when it has delegated. It does not wait for the worker,
so the composer stays open. A prompt typed during a turn is queued and runs
before any worker mail. While the turn is running the send button reads **Send
after this turn**.

Each launch, job, or message to a worker opens one **delegation** on the
workflow association (`requestedAt`, `workerTabId`, `state`, `wakeKind`,
`wokenAt`). Each delegation wakes the conversation exactly once, when that
worker's turn ends (`working → idle`). Environment error, stop, or deletion
closes it as `failed` or `stopped` on the periodic sweep. A worker blocked on
an approval or a question has not finished — that needs a person — so
`working → waiting` does not close the delegation. Once the wait has lasted
20 seconds the coordinator does get one status notice saying so (see
[Status wakes](#status-wakes)), so it can tell the user; it still cannot
answer on the worker's behalf, with one exception, a plan. For a question it
may propose an answer with `answer_worker_question`, which the user confirms,
edits or declines in Orkestrator (see [Worker surfaces](#worker-surfaces)). A
plan in work it started, it accepts or sends back itself
([Reading and answering a worker's plan](#reading-and-answering-a-workers-plan)).
Every other approval stays with the person in the worker's tab.

Whether a delegation has finished is decided in one place, `decideDelegation`
(`coordinator/delegation-decision.ts`), for the turn-end edge, the sweep and
workers on other nodes alike. Its comment has the table and says why those three
differ where they do.

The wake pass walks every closed delegation not yet woken. A failure costs only
that delegation: it is logged, throttled, under the delegation's id, and the rest
of the pass still runs, as do the later steps of the sweep. A call made while a
pass runs starts one more pass after it, so a worker that closes during another's
wake reports at once rather than on the next sweep. If the user closes the main
while its wake is on the way, the delegation stays unwoken, the next main adopts
it, and the mail already placed moves across with the rest of the closed
conversation's inbox. Closing, selecting and pausing wait their turn with
creating and assigning on the project's queue. A slow mail send does not hold
that queue. Wake-kind selection shares the project queue with close: it checks
the main is open, looks up held reports, and persists the kind together, so a
closed mailbox cannot make a real report look missing.

A delegation the backend closes (`closeOnDecision`) records its wake kind in the
same write when a main is open, chosen under the coordinator store lock so the
main cannot close in between. Retained closed mains do not prevent this batching
unless one still holds this worker's report. With no main open, or with a report
waiting for closed-main repair, the wake pass chooses and writes the kind
separately as above. Otherwise a wake is two coordinator writes, close with kind and then
`wokenAt`, with the mail write between them and one change announcement after
the last. A pipeline worker whose run reports for it needs one write and no mail,
also with no main open
([Messages to pipeline workers](#messages-to-pipeline-workers)). A wake that stops short of `wokenAt` (it failed, or is held) announces
the close once after its attempt.

A wake that fails 10 passes across at least 10 minutes is given up on. Passes also
run on turn ends, so the time bound stops a short fault retiring every wake owed.
The selection of retirement (`wakeRetirement`, including the attempt count and
error kind) is persisted before sending its notice. Retries, including after a
restart or a failed receipt write, resume that path instead of sending an ordinary
completion notice. The retirement notice must reach the mail store before the
final receipt. If sending fails or no main is open, the wake stays owed for a later
pass or main. After storing the notice,
the pass rechecks that the main is still open before stamping retirement. A report
still held is released as ordinary mail on the next sweep, and the delegation
records `wakeFailedAt` with `wokenAt`, keeping `state` as the
worker's own outcome. A report mail had no room for is dropped with it, and the notice
says so. Before retirement is selected, the count is in memory, so a
restart restarts it. Messaging
turned off, no room for a new main under the conversation limit, or no room in agent
mail (`store-full`, or `mailbox-backlog-full` for the coordinator's own mailbox) is a
state that passes rather than a fault (`wakeIsHeld`): such a wake is held, not
counted, and goes out once that changes. A retirement an earlier version selected
only for lack of room is ignored, so that wake is delivered too.

A worker's own report that mail had no room for is kept on its delegation
(`refusedReports`, `coordinator/refused-reports.ts`) and is the wake once it can be
sent, in place of the notice. It is mail, so clients never read it in the snapshot.
[agent-messaging.md](agent-messaging.md#making-room) has the rules it follows.

**A new request to a worker whose turn has ended** is not refused because the
earlier one could not be reported. Before refusing with "already has an outstanding
coordinator delegation", `assertNoOutstandingDelegation` settles the earlier
delegation from the worker's current state (`settleBeforeNewRequest`). It closes if
the turn has ended, and its wake stays owed. On another node, a report that waits in
the node's outbox only for room here does not hold it open either; the report
arrives from there later as ordinary mail, and is not held for the new request. A worker still working is refused as before.

Nothing the worker does mid-turn wakes the coordinator. Progress mail is stored
and readable, held with reason `delegation-running`, and released together with
the final report when the worker's turn ends, whatever the turn left running. The mail drain claims every ready message for one mailbox,
renders them into a single carrier in send order (bounded at 10 messages and
128 KiB), and settles them together. A worker that finishes without reporting
still wakes its coordinator, with a system notice saying so.

In the coordinator's transcript every delivered message — a worker's report,
a peer's mail or a workflow notice — is a collapsed mail tile rather than the
full text, so a long report no longer takes over the view. The tile's icon and
tone come from the carrier's structured `kind` and `notice`, never from the
prose, and a batched wake shows one tile per message (see
[`agent-messaging.md`](agent-messaging.md#how-a-message-moves), "Carrier").

A follow-up message to a worker that is still on an earlier request joins that
delegation instead of opening a second one: the open delegation does not close
while the follow-up is undelivered, so the worker reads it in its next turn and
the coordinator is woken once, after both. (`send_prompt_to_tab` and
`launch_job` still refuse a second live request to the same tab.)

"Finished" is read from the turn, not the process. A turn that ends while
background tasks still run makes no `working → idle` transition: its bridge goes on
reporting `working` and only adds `readyForInput`. The activity reconciler reports
that as its own edge (`onBackgroundTurnEdge`, once per turn end and once when the
worker resumes by itself), which settles the delegation and drains mail as an
ordinary turn end does. On a node with command nodes attached, both kinds of turn end
and the resume also emit `node-worker-turn-changed`, because the environment's
own record need not change; the command node then reads that worker within a few
seconds. A turn end that no goal follows up and no undelivered coordinator request
waits behind is announced as completed (`completedTabId`). Heard after the command
node's latest request, it is proof of an answer: the start grace no longer applies,
and a report already held is released even when the worker has resumed by the time it
is read. An idle worker read inside that 15-second grace without such proof is read
once more when the grace ends. The 60-second sweep, which reads the same turn view, catches an edge that
was missed, and is what serves a leaf that predates the event. A worker that
ended its turn **without** a report while that background work (a shell,
sub-agents) still runs is paused, not finished: its delegation stays open until
the work reports and a later turn ends, for at most two minutes per pause,
after which the notice says background work may still resume the worker. The
short bound limits notice latency for servers and watchers, which share the
same raw activity signal as awaited tasks. Observing the worker working again
resets the pause budget. The timeout reason and duration are stored with the
delegation's close, so failed wake writes and backend restarts preserve that
qualification. Remote workers use the same bounded hold when their node
reports `backgroundWorkPending` through `get_worker_request_state`; older
nodes retain their previous turn-only settlement behavior. A report is always
released immediately, even if background work continues. So is a turn end
while a command in the worker's environment is waiting on the user (a sign-in
link, a code, a password; see [user-commands.md](user-commands.md)): that turn
ended to hand something to a person, and the coordinator is woken at once. A
command an agent runs in a worker that starts waiting on the user also sends
the main conversation one workflow notice with the link and code, whether or
not the worker's turn has ended, and the panel shows it until it clears.

A worker started by `launch_environment`, or forked with a prompt by
`fork_worker`, receives its request as the startup tab's initial prompt. That prompt counts as an undelivered request until the
provider accepts it (`pendingAgentLaunch` is cleared), exactly like
uninjected mail, so the startup session reading idle during setup, before the
delegated turn starts, cannot settle the delegation. A report held
for a delegation that closed and was woken without it (a race with the
"finished without a report" notice) is released on the next sweep.

Mail for a stopped worker waits in its inbox. A stopped **local** worker is
started (at most once every five minutes) and the mail is delivered once it
runs; a stopped **container** is never started behind the user's back — the
coordinator gets one notice per worker per hour asking it to call
`start_environment` or ask the user. The coordinator's `send_message` result
carries a `deliveryNote` saying which. Peer mail never starts an environment.

When a new main starts after the old one was closed, unhandled mail from the
old main's inbox moves to it — a report still owed to a delegation stays held
for that delegation, anything else is delivered. Mail bound to the conversation
that asked never moves: an update on
[work Orkestrator delegated](agent-messaging.md#delegated-work-in-orkestrator)
is dropped with the home conversation it was for.

Coordinator sessions participate in the same activity reconciler as environment
sessions, so `idle` is an observed edge. That edge drains mail and the prompt
queue immediately. User prompts queued during a turn still run first.

A launched worker wakes only the main coordinator: mail it sends to a sibling
worker or an ordinary environment is stored without a wake (route `isolated`,
see [`agent-messaging.md`](agent-messaging.md#routes)), and mail to a side
agent is refused. Mail between the main and its workers wakes whatever the
default inject policy is. Workers are told to report with `send_message` to
`"coordinator"`; the coordinator may message a worker by environment id alone,
which resolves to the tab it is waiting on or the environment's agent tab. A
pipeline environment never resolves that way: each of its workers has its own
mailbox (see [Pipeline worker mailboxes](#pipeline-worker-mailboxes)).

### Messages for the user

A worker can hand something to the user that cannot wait for a turn to end, such as
an approval link that expires in minutes: `send_message` and `reply_message` take
`needsUser: true`. Every delegation instruction says when to use it
(`COORDINATOR_WORKER_NEEDS_USER_INSTRUCTION`), worded so that a worker on an older
node, whose tools lack the argument, sends the message without it.

- **The user sees it at once**, in the coordinator panel's "Waiting for you" notice,
  also while the coordinator or the worker is mid-turn. It shows the sender, the
  subject, the whole message and its links, and opens by itself where the pane is
  too narrow to keep notices open. It reads the message from the mailbox of
  whichever open conversation got it, so it does not depend on the coordinator's
  delivery.
- **For the coordinator it is ordinary mail.** The mark changes no placement, wake,
  budget or delegation: the message is held and batched like any other, delivered
  once, and is not the worker's final report.
- **It stays until the user presses Dismiss** (`mark_agent_mail_seen`), across
  reloads and windows, also when its link has expired or the coordinator has read
  it. The five newest show, with a count of the rest. Mail that is discarded, or
  removed with the mailbox of a closed conversation, goes with it.
- **It is untrusted like any worker's mail.** Links follow the mail link policy,
  nothing opens by itself, images are not fetched, and a link whose words are not
  its address shows the address beside it.
- **The mark is kept only on mail from an agent to its own project's coordinator**;
  on other mail it is dropped. The sender is told that, and also when a muted
  coordinator refused the message, so that nobody was shown it. A report kept because agent
  mail is full (`refusedReports`) keeps the mark but is shown only once it can be
  sent.
- **From another node** it crosses in the outbox item, and shows as soon as the
  command node collects it. A command node that predates the mark ignores it and
  delivers ordinary mail.

A command that waits on the user in the worker needs no message: the panel finds
its prompt by itself ([user-commands.md](user-commands.md#prompts-that-need-the-user)).

### Messages to pipeline workers

A coordinator's message to a worker of a build pipeline, or to a Multi Review
reviewer, opens a delegation like any other. Such a worker has no tab, so no agent
registry lists it, here or on another node: its run's record is the only thing that
says whether it still works (`coordinator/pipeline-worker-runs.ts`). The delegation
closes when

- the worker finished (`completed`), failed (`failed`), was cancelled or was
  replaced by a restarted step (`stopped`);
- its pipeline or review ended;
- its node answers that the run's record is gone (`stopped`).

A worker idle between turns, as in a paused pipeline, has not ended, here or on
another node. Neither has one whose run's record reads incomplete: only a record
with its worker list whole shows that a worker missing from it was replaced.

This does not wait for the environment to be deleted, for the grace period or for
mail still queued for that worker, which expires. A change of the run settles its
workers' messages before the run's own notice goes out, so the turn that notice
starts does not still wait on them; the repair sweep covers a missed change, in the
same order, and the records an earlier version left open.

On another node the worker's reply is collected before the delegation closes. While
that keeps failing the delegation stays open, so a reply that arrives later is still
taken as its answer, but the worker is known to have ended
(`CoordinatorWorkReadings.workerEnd`) and neither the pending-work line nor
`openOnly` counts it.

The wake follows the usual rules, with one exception. A reply the worker sent is
released, once, whatever else is true. One that waits in its node's outbox only for
room in agent mail here does not hold the delegation open and arrives as ordinary
mail. A worker that ended without a reply while its run goes on gets the ordinary
notice. When the run itself is over and this coordinator follows it, the run's own
notice already says so: the close is stamped woken in the same write
(`noticeCovered`) and no notice about the worker is sent. A run's notice sent before
this message told of an earlier end and covers nothing: a build restarted from the
app does not report its second end to a follow already told. A coordinator that does
not follow the run, or whose run notices go to a command node instead, still gets the
worker's notice.

### Pipeline worker mailboxes

Every agent session a build pipeline runs is a background worker with its own
durable mailbox: build, package preparation, each reviewer of a multi-reviewer
review, consolidation, address, verify, fix, PR and conflict resolution, in
every round. There is no pane tab for any of them; the mailbox is the worker.

- **Address.** The pipeline environment plus the tab id
  `pipeline-worker:<sessionKey>` (`pipelineWorkerTabId`,
  `packages/protocol/src/pipeline-worker-mail.ts`). The session key is minted
  before the session starts and never reused, so one address names exactly
  one worker instance; three parallel reviewers have three addresses.
- **Discovery.** `pipelineWorkers(pipeline)` derives the list from the
  pipeline record alone. The mailbox directory
  (`storage/agent-mail-directory.ts`) publishes one mailbox of kind
  `pipeline` per worker of a running pipeline, with `pipelineWorker`: step
  (`build`, `preparation`, `review`, `consolidation`, `address-findings`,
  `verify`, `rework`, `pr`, `resolve-conflicts`), round, reviewer slot, label, model and
  status (`running`, `idle`, `finished`, `failed`, `cancelled`).
  `list_mailboxes` with `environmentId` lists them (with `nodeId` too, on a
  leaf), and `get_build_pipeline` carries the same list as `workers`
  (`build-pipeline/control-workflow-summary.ts`), so a command node reading a leaf's pipeline
  lists the same workers. A worker gets its mailbox the moment its session
  starts: a send checks the pipeline's workers before it resolves the address
  (`ensureAgentMailDirectoryFresh`), and the mail service resynchronizes when a
  pipeline's worker set changes.
- **No implicit routing.** A send naming only a pipeline environment is
  refused with every worker's address, step, round and status. Mail is never
  re-routed: a worker that has finished, failed or been cancelled refuses new
  mail with that state (`recipient-not-found`), and mail still queued when its
  worker ends is marked `expired` with reason `worker-<status>`; each sender is
  told by a workflow notice (`state: "mail-expired"`; a command node's
  coordinator through the node outbox). Nothing goes to the next session of
  the same step.
- **Delivery.** The existing model: queued, steered, acked and replied to
  like any mail. While the worker's turn runs, mail waits. When the turn ends,
  the supervisor hands everything queued for that worker to it as one turn,
  before the pipeline advances (`dispatchWorkerMailTurn`,
  `build-pipeline/worker-mail.ts`), journaled as the pending prompt attempt
  like a queued user message, so it is delivered at most once; the attempt's
  request id is kept on the session (`mailDeliveries`) so a claim interrupted
  by a restart is reconciled against it. `deliverNow` steers into the running
  turn through the pipeline (`BuildPipelineWorkerMail.steer`, under the
  pipeline lock) and reports `steered`, or `verifying` while Claude has yet to
  read it; an agent that cannot steer reports
  `unsupported, queued`; a worker between turns reports `queued until idle`.
  Fan-out reviewers and consolidation claim their own queued mail before
  accepting a result. Each mail turn rotates the result key and preserves the
  structured-result contract. Mail during fixed-snapshot validation cancels
  and archives that validation run before writable work resumes; preparation
  and validation must then certify the new state.
- **Identity.** A worker sends, replies, acks and checks its inbox as its own
  mailbox, on every agent and every turn (`build-pipeline/pipeline-worker-identity.ts`):
  - A tool-mode stage turn's workflow-result capability carries the mail
    tools of the worker the backend's record says owns that attempt, on
    OpenCode as on every other agent.
  - A turn without one (build, address, fix, verify, PR, conflict resolution,
    reviewers and consolidation alike) gets its worker's identity from
    `BuildPipelineContext.workerMailTurn`. A bridge agent's turn connects
    with a credential scoped to the worker's mailbox
    (`resolveWorkerToolConnection`). An OpenCode turn gets the same scoped
    connection, registered as the session's tab server
    (`opencode2/turn-connections.ts`). The agent tools server still accepts a
    worker's mail capability (`workerMail`) on an environment-wide
    connection, where every mail tool takes it as `mailCapability`; OpenCode
    1.x, retired on 2026-11-11, was its caller. The capability names exactly one worker
    mailbox and project, is signed by the workflow-result service's durable
    identity (domain-separated, so it survives a restart), is never a bearer
    credential, and stops working when its worker ends and loses its
    mailbox.

  An environment-wide credential without that capability cannot claim a
  worker's mailbox, and no worker can use another's.
- **Trust.** Unchanged: the same senders reach a worker as any other worker
  in the project, with the same routes, budgets and untrusted peer-mail
  framing. The carrier adds that the recipient is a build pipeline step: a
  coordinator may guide the step's task but cannot change the pipeline's
  settings, delivery policy, ticket or acceptance criteria, and the stage's
  own instructions and required result still apply.
- **Transcripts.** `get_tab_transcript` with a worker's address returns that
  worker's own transcript, running or finished: the newest messages of its
  stage session's committed transcript (`get_build_pipeline_worker_transcript`,
  checkpointed every few seconds while the turn runs). It never touches the
  provider. The `claude-build` tab itself is still not a transcript source.
  That read returns the stored rows as they are, envelopes included. Only the
  display changes: `toPipelineTranscript` draws each delivered envelope as the
  same mail tile a native tab shows, and an envelope it cannot read as a plain
  notice, so a stage, Multi Review or graph-run transcript never shows the raw
  markup. Every provider stores mail as its own user row, whether it was steered
  in or delivered between turns, so the row alone is enough after a reload. What
  the agent receives is unchanged.
- **Durability.** Mailboxes and queued mail are rows in the mail store and
  are rebuilt from the pipeline record on start, so they survive a backend
  restart while the pipeline runs. A finished or removed pipeline's worker
  mailboxes are tombstoned with their final status, and pruned with the rest.
- **Delegations.** A coordinator message to a worker opens a delegation like
  any other; it settles when that worker's turn ends or the worker ends
  (`workerActivity` reads the pipeline for a `pipeline-worker:` tab).
- **Multi Review reviewers.** Each reviewer of a Multi Review has the same kind
  of mailbox while its review is in its reviewers' stage, under the same address
  scheme, so `list_mailboxes`, `send_message` and `get_tab_transcript` treat it
  alike (`multiReviewWorkers`, `review/worker-mail.ts`). Queued mail becomes
  its next turn before its result is accepted, and `deliverNow` steers under the
  workflow lock. A restart rotates the session key, so it is a new address and
  mail never follows. Preparation, consolidation and Address Findings keep their
  own sessions and have no worker mailbox. A send naming only the environment is
  still routed as usual: a Multi Review does not make it a pipeline environment.

Decisions:

- **Address workers, not steps (chosen).** Options: (a) a mailbox per worker
  instance, named by its session key; (b) one mailbox per step that follows
  whichever session runs it; (c) the environment, routed to the running
  session. (b) and (c) deliver to a worker the sender did not choose when the
  running session changes between send and delivery, and cannot address one
  of several parallel reviewers. Con of (a): a sender must re-read the list
  after a round moves on.
- **Turn end, not idle (chosen).** A pipeline worker going idle is what
  advances the pipeline, so idle injection would always lose the race; the
  supervisor's own turn-end step delivers instead.
- **Expire, never re-route (chosen).** Mail to a worker that ended expires
  and the sender is told, rather than going to its successor.

### Course corrections with deliverNow

Mail to a busy worker normally waits for its turn to end. A coordinator that
must correct a worker mid-turn ("add this to your task", "stop, the
requirement changed") sets `deliverNow: true` on `send_message` (also when it
replies with `replyToMessageId`; the coordinator has no separate
`reply_message`). The tool description says to keep it for course
corrections, not routine follow-ups.

`send_coordinator_agent_mail` passes `steer` to `sendAgentMail`, which marks
the message's pending entry `steerRequested`: the same flag as the mail UI's
**Deliver now**, so the steer itself, its single attempt and the journal
verification of an unanswered steer are that path
([`agent-messaging.md`](agent-messaging.md), "Deliver now into a running
turn"). The flag is set only when the message is placed `pending-inject`, so
mutes, inject policy, the unattended budget, the hourly limit and
`mayInjectMessage` decide delivery exactly as before; `deliverNow` only lets
an admitted message skip the wait for idle. The command then waits for one
drain pass (outside the worker admission lock, as `retry_agent_mail_inject`
does) and returns `deliverNow` with a `deliverNowNote`
(`coordinator/deliver-now.ts`):

| `deliverNow` | Meaning |
| --- | --- |
| `steered` | Landed in the worker's running turn (`injectedVia: "steer"` on the message). |
| `delivered` | The worker was idle, so it went out as a new turn. |
| `queued until idle` | The steer did not happen (refused, too large, busy gate); it is delivered when the turn ends. |
| `unsupported, queued` | The agent cannot take mail mid-turn (a tmux agent, which also gets the `steer-unsupported` hold note, or a provider without `steer`); delivered when the turn ends. |
| `verifying` | The steer was handed off without an answer, or a pipeline or review worker has not read it yet. It is checked against the steer journal and never offered twice; unread when the turn ends, it becomes the worker's next turn, or expires if the worker has ended. |
| `not queued` | The message was bounced, stored, held by a budget, or blocked by paused messaging or an unavailable environment; the note names the reason. |

The result includes the post-drain placement, reason and injection provenance.
Replaying a completed request ID returns its persisted success without another
drain or delivery. An unused steer request expires after this one pass, including
when messaging is paused or the environment is stopped or unready; later turns
can receive the mail at idle but are never steered by that expired request.

A steered message counts as delivered, so the delegation it opened or joined
settles when the running turn ends and the coordinator is woken once, as for
any delegation.

Decisions:

- **Coordinator-only.** Worker `send_message` and `reply_message` have no
  `deliverNow`, and `sendAgentMail` ignores `steer` for any sender that is not
  a coordinator (on this node, or a command node's coordinator whose mail the
  node link delivered): a worker steering its coordinator would bypass the
  delegation hold.
- **Never into a coordinator conversation.** Main ↔ side mail ignores the
  flag. Scheduled mail reports `queued until idle`; bounced, stored or
  budget-held mail reports `not queued`, so a side agent cannot cut into the
  main's turn with the user.
- **Across a node link, through a leaf that advertises it.** For mail to a
  worker on another node (`send_message` with `nodeId`, or a reply to mail
  from one), `send_coordinator_node_mail` adds `steer: true` to
  `deliver_node_mail` only when that leaf's hello advertises
  `node-mail-steer`. The leaf marks the pending entry as a local coordinator's
  would be, runs the same single delivery pass (`settleCoordinatorDeliverNow`),
  and answers with its own `deliverNow`, `deliverNowNote`, post-drain
  placement and `injectedVia`; its mutes, budgets and steer eligibility
  decide. Mail already injected by that pass still opens or joins the
  delegation. An older leaf would refuse the unknown field and the whole
  message, so it is sent nothing new and the result is worked out here:
  `unsupported, queued` for scheduled pending mail, `not queued` with the
  leaf's placement and reason otherwise. A lost answer is the ordinary
  outcome-unknown error with no `deliverNow` claim; retrying the same
  `requestId` replays on the leaf.
  Live qualification was to-do 0740 (retired 2026-11-10); its billed runs
  are on the manual-test checklist (to-do 7568).

`list_agents` (discovery) returns every agent tab in the project and what each
is doing — see [`agent-registry.md`](agent-registry.md).

Pause or mute messaging, or set a mailbox's injection policy to **Off**, to
hold automatic delivery. Stored, injected, acknowledged, and completed remain
distinct states. An injection receipt is not proof that the task finished.

### Stopping a worker's turn

`stop_worker_turn` ends a runaway or wrong-direction turn in one worker tab
(see [Worker surfaces](#worker-surfaces)); `deliverNow` is for correcting a
turn that should go on. When the coordinator is waiting on that tab, the stop
records `stopRequestedAt` on each open delegation for it before the provider
is asked, then the turn end settles the delegation as any other: the
coordinator is woken once, with the worker's held report if it sent one, or
with a notice that says it stopped the turn itself ("… stopped because you
stopped its turn with stop_worker_turn, before it sent a report") and the
worker's last message. A stop sent with `stoppedBy: "user"` (from the removed
Work panel; no renderer in this release sends one) records
`stopRequestedBy: "user"` as well,
and the notice says "the user stopped its turn from the Work panel" instead;
the tool's schema is strict, so a coordinator cannot claim that. On this node a stop the agent confirms settles the
delegation at once rather than on the next edge or sweep, so the tab takes a
`send_prompt_to_tab` straight away, in that turn or the next; an unconfirmed
one settles on the turn end. For a worker on another node, after any stop
that reached a running turn (confirmed or not), the command node asks that
node for the worker's state at once, and the usual remote rules (seen
working, or the idle grace period) decide when it settles. The notice keeps
the stop note however the delegation closes: a turn end, or an environment
that failed or stopped meanwhile ("… failed after you stopped its turn with
stop_worker_turn"). The background-work hold above is skipped for a
stopped turn. A stop that finds the tab idle marks nothing. A follow-up the
worker has not read yet still keeps the delegation open, as it does for any
turn end, so the worker's next turn answers it.

Decisions:

- **Settle on the turn end, and say who stopped it (chosen).** Options:
  (a) settle as usual with a stop-aware notice; (b) close the delegation as
  `stopped` at once with no wake, since the coordinator knows what it did;
  (c) leave the delegation untouched, so the notice says the worker finished
  without a report. (a) keeps the one-wake-per-request contract and releases
  whatever the worker had sent, which (b) would leave held or drop; (c) tells
  the coordinator something false. Con of (a): a report the worker sent
  before the stop is released as the wake without the stop note; the
  coordinator called the tool, so it knows.
- **Mark before the stop, unmark if nothing stopped.** Marking after the stop
  could lose the race with the turn-end edge and its wake. A stop that fails,
  or that a node answers with "idle", removes the mark; a lost node answer
  keeps it, because the stop may have landed.

### Restarting a failed pipeline step

`restart_build_pipeline_step` lets a coordinator carry on a build pipeline
that stopped for a passing reason (a usage limit, an unreachable agent)
without the user. It is the UI's step Restart, and with `selection` its
"Restart in…", through `BuildPipelineService.restartForCoordinator`
(`build-pipeline/restart-targets.ts` resolves the step inside the pipeline
lock).

- **Which step.** Omit `stepId` to restart the step a failed pipeline failed
  in (the session its `failureContext` names, or a fresh run of that step
  when it failed before its session existed), or the current step of a
  paused, stalled or running pipeline. Name another with its worker
  `address` from `get_build_pipeline` (a session key or provider session ID
  also works).
- **What it keeps.** The pipeline rewinds to that step's own round: earlier
  rounds stay as they are, the worktree is not reset, and the step's old
  session and any after it stay readable as a previous attempt. `selection`
  (agent, model, optional `reasoningEffort` and `fastMode`) becomes the
  step's selection from then on, as the UI's does.
- **Refusals.** A cancelled or completed pipeline, a failure in environment
  setup (before any step), a failure with no step, an unknown step and a
  pipeline of another project are refused before anything changes. The
  cancelled refusal (and `resume_build_pipeline`'s) says the cancel is the
  user's decision unless the coordinator made it, and not to start another
  build for the ticket unasked; it used to say "start a new build if the work
  is still wanted", which a Codex coordinator followed after the user
  cancelled (to-do 7545 (retired) task 4, #2057). `get_build_pipeline` shows `cancelledAt`
  on a cancelled build, whose phase reads `failed`. A
  refused request leaves no receipt, so the same `requestId` can be sent
  again once the cause is fixed.
- **Once per request.** The command node keeps a coordinator receipt
  (`restart-pipeline-step`), so retrying a `requestId` replays the first
  answer with `replayed: true`. With `nodeId` the leaf restarts the step
  through its node-link-only `restart_controller_build_pipeline_step` under
  its own receipt keyed from that one, so a retry after a lost answer
  replays there rather than restarting twice. A node without that command is
  refused with "update it, then retry" (see
  [version-compatibility.md](version-compatibility.md)).
- **How the coordinator hears.** A failed pipeline's follow had already sent
  its terminal notice and stopped observing. The restart reopens this
  coordinator's follows of the pipeline (clearing the terminal mark and the
  last notice), so its next completion, failure or pause wakes the
  coordinator as usual. The result says whether a follow exists and tells
  the coordinator to finish its turn. On this node a step that fails again at
  once comes back in the result as `phase: "failed"` with the error. A
  connected node answers before the step starts, so there the failure arrives
  with the status wake
  ([below](#starting-work-on-another-machine-answers-in-time)).
- **Live qualification.** `mise run test:agent:coordinator:restart-fake`
  runs the incident's shape on two real backends joined by a real node link,
  with real Pi bridges and a loopback model that refuses every build worker
  with a usage limit (see
  [agent-testing.md](../development/agent-testing.md#coordinator-pipeline-step-restart-after-a-usage-limit-fake-model)).
  On this node and on a leaf, the coordinator is woken with the build
  failed and the restart offered, restarts with `stepId` omitted, is woken
  again when the restarted step stops, and a same-`requestId` retry replays
  without restarting twice. A real provider's limit text and a real model
  choosing to restart are on the manual-test checklist (4680 task 2).

`resume_build_pipeline` resumes a paused pipeline only. On any other phase
it refuses, naming the phase. Failed pipelines get restart guidance; active
pipelines are told they are already running and need no action. A failed pipeline's
status wake lists `restart_build_pipeline_step` when the failure belongs to
a step.

Decisions:

- **A new tool rather than widening resume (chosen).** Resume continues the
  paused session; a failed step needs a fresh session and a rewind to its
  round. Keeping them apart keeps resume's contract and makes the refusal
  point at the right call.
- **Code rewind and skipping a step stay the user's.** Both discard or
  bypass work, so they are not offered to a coordinator.
- **A completed pipeline is refused** even though the UI can restart its
  steps: redoing finished work, possibly reopening a pull request, is the
  user's call.
- **Durable restart identity.** The pipeline stores hashed request identity,
  intent, and resolved step with the restart intent under its mutation lock.
  Retries reconcile this record before resolving an omitted step, including
  after a backend crash or follow-update failure. The journal retains up to
  1024 entries; at capacity new requests are refused rather than evicting
  evidence of an earlier restart.

#### Resuming a paused Multi Review

`resume_multi_review` does what **Resume** in the review's tab does, here or with
`nodeId` on a connected machine
(`commands/registry-coordinator-review-resume.ts`). The coordinator names only the
review: the paused step is on its record, and the finished reviewers and the
running tests are kept. The status update about a pause names the tool.

- **Any other state is refused**, with that state and the next step: a running
  review needs nothing, a ready one `address_multi_review`, a failed one a restart by
  the user in its tab, and a cancelled one stays cancelled.
- **A user's pause is the user's to end.** It is refused unless the call says
  `userAsked` and the running turn is one the user started. Mail, a timer, a
  scheduled call and a turn that has ended do not count. Whether the message really
  asked for it is the model's reading, as with a provider account switch.
- **Who paused it** needs no field of its own (`multiReviewPausedByUser`). A review
  pauses by itself only when its environment did not answer about the tests, and its
  test run records that (`validationRun.unread.exhausted`). Every other pause came
  from a person's Pause, which also clears that note. This reads records of every
  release the same way. A new field would make an older client refuse the whole record.
- **A Pause pressed meanwhile is kept.** Who paused the review is checked again under
  its lock on the machine that runs it, so a Pause between the read and the resume
  refuses the resume.
- **After a resume** the coordinator hears about the review as about a running one,
  in its main conversation, whichever conversation followed it. A
  review it did not follow yet is followed from then on. A follow that had ended is
  opened again with a new `statusWakeEpisode`, so an outcome it already reported once
  is told again.
- **A review that cannot go on says why.** An older version's paused Fix step whose
  agent session is gone returns to its report
  ([Lifecycle and visibility](review-preparation.md#lifecycle-and-visibility)). The
  answer then has `phase: "ready"` and the reason in `error`.
- **The follow is reserved before the resume.** A full follow store refuses the call
  with nothing resumed. The reservation is completed once the review goes on and
  released when the resume is refused. A launch whose answer was lost left such a
  reservation, and the resume completes that one. If the review goes on but saving
  its follow fails, the answer is `followed: false`.
- **Another machine** runs the resume through its node-link-only
  `resume_controller_multi_review`. One that does not know the command is refused with
  the advice to update it, because its own Resume (`resume_multi_review_step`) cannot
  keep the user's pause. When its answer is lost, the review may have gone on, so it is
  followed and the error says to read it.

#### Starting work on another machine answers in time

An agent CLI drops a silent MCP call on its own limit: Claude Code after 60 s,
as "The operation timed out." (measured on 2026-12-30 with CLI 2.1.354, a
loopback model and a tool that never answered). `start_build_pipeline` and
`restart_build_pipeline_step` with a `nodeId` used to pass that limit on a busy
machine, because the leaf answered only after a whole supervisor pass: creating
the environment for a start, opening the step's agent session for a restart. The
link's own 60 s limit covers one request, after the reads before it, so it
could never answer first.

- **The leaf answers once it has recorded the request.**
  `start_controller_build_pipeline` and `restart_controller_build_pipeline_step`
  return when the pipeline, or its restart, is saved (`answerWhenRecorded`). The
  rest runs in the background under the pipeline's lock. A start's answer has
  phase `creating-environment` and an empty `environmentId`; a later failure is
  the pipeline's own and reaches the coordinator as a status wake. Refusals
  made before the save still come back as errors.
- **The tool answers within 45 s** (`REMOTE_ANSWER_MS` in
  `core/remote-answer.ts`), counted from its first read of the other machine.
  Once the request was sent, the error is `outcome-unknown` and says that the
  work may have started and to repeat the call with the same `requestId`. The
  request itself runs on, so its receipt and associations still complete.
- **Before the request is sent, giving up cancels it.** When the reads before it
  (project, launch base, other copies of the ticket) do not finish in time, the
  message says that nothing was sent and that this machine, or another connected
  one the reads ask, may be slow or unreachable. `RemoteAnswer.send()` refuses to
  send the request afterwards, so no build starts there later. A machine that is
  not the destination has 10 s to list its copies, then counts as offline
  ([backend-operations.md](backend-operations.md)).
- **A repeat finds the build before it checks anything.** The launch base, the
  existing environment and the ticket sync are checked by
  `start_coordinator_node_build_pipeline`, and only for a request it has not
  recorded, or one it has to send again. A branch removed or a sync fallen behind
  since the first call therefore cannot answer that nothing started.
- **A restart's answer waits for nothing after the leaf confirms it.** The
  coordinator's follow is reopened first; the status read of the leaf runs in the
  background. The result says that a step which fails at once does not show in
  it, and that an unfollowed pipeline has to be read again to see that.
- **An older leaf** still answers after its pass. The 45 s answer and the same
  `requestId` cover it: the repeat finds the first build or restart.

## Scheduled wakes and actions

A coordinator turn cannot wait, so a coordinator that needs to act later
(after a usage window resets, before a deadline) schedules it:
`create_schedule` with `at: "03:12"` and `action: {type: "send_message",
toEnvironmentId: "coordinator", body}` arrives at 03:12 as a reminder that
starts a turn, even if the conversation's provider was swapped meanwhile.
Schedules can also send a worker mail, prompt a worker tab, launch a worker
(resolving the base branch's newest commit when it fires) or call another of
the coordinator's own tools, with `nodeId` where the tool takes one. Each
fire runs the coordinator's own tool under its current scope, so read-only
rules and project boundaries apply unchanged. Main schedules follow the next
main conversation; a side agent's schedules end with it.
`list_schedules`, `cancel_schedule`, `pause_schedule`, `resume_schedule` and
`update_schedule` manage them: each conversation sees only its own (the main
also its side agents'), and `update_schedule` checks a new action exactly as
`create_schedule` does, so a side agent cannot reschedule into a tool it
cannot call. See [scheduled-jobs.md](scheduled-jobs.md).

### Self-timers and provider accounts

`create_schedule` with action type `remind_me` is a **self-timer**: its body
comes back to the conversation that set it (the main coordinator's address,
or the side agent's own runtime id) as a reminder that starts a new turn, and
one that fires mid-turn waits, like mail, until the turn ends. `at: "+2h"`
and `at: "14:30"` are both accepted; absolute times are read in this
machine's local zone (the user's) unless `timeZone` is given, and the result
names the zone (`timeZoneUsed`) and the local time (`nextFireLocal`).

For "check in 2 hours and switch accounts if the workers hit a usage limit"
the main coordinator has four tools (capability `accounts`, plus
`get_usage_limits` under `environments`; side agents get none):

- `get_usage_limits` lists the agent tabs whose newest recorded turn failed
  with a provider usage limit, and the active accounts' cached quota windows.
  It reads storage and caches only.
- `list_provider_accounts` lists the Claude and Codex logins on this machine
  or another (`nodeId`), the active one per provider, and each one's plan
  usage with `hasAllocationLeft`.
- `switch_provider_account` changes the active login through
  `set_active_agent_account`, the Settings switch, machine-wide. Without
  permission it creates a `switch-agent-account` request the user approves
  in the same dialog as `request_environment_deletion`. With the `scheduleId`
  of a self-timer that carries the user's permission it switches at once, and
  so it does when the user ticked "Let Coordinators switch accounts without
  asking" for that provider in Settings on the coordinator's machine (within
  an hourly limit, never to a signed-out or used-up account; see
  [agent-accounts.md](agent-accounts.md#switching-without-asking)). The result's
  `state` says which happened, and the coordinator rule tells the coordinator
  never to ask the user to approve a switch that already ran. Either way it
  pins the account if automatic switching is on.
- `set_account_auto_switch` changes the automatic-switching ticks, with no
  approval, because the backend then does the switching. On a leaf it refuses the
  shared ticks, which its command node holds, and can still end that leaf's pin. Each
  automatic switch sends the open main coordinators a notice, following
  [Who hears a notice](#who-hears-a-notice). See
  [agent-accounts.md](agent-accounts.md#automatic-switching).

A session stopping on a usage limit also tells a coordinator by itself; see
[Usage-limit stop notices](#usage-limit-stop-notices).

A self-timer carries that permission only when the main coordinator sets it
with `authorizeAccountSwitch` in a turn the user started with their own
message: the backend records each conversation's `lastTurnOrigin` (`user` or
`mail`) at dispatch, and mail, status wakes and fired timers count as `mail`.
The permission names the providers and any other machines, holds the user's
words, and lasts two hours after the timer fires.
[agent-accounts.md](agent-accounts.md#coordinator-switching) and
[scheduled-jobs.md](scheduled-jobs.md#self-timers) have the details.

## Status wakes

Besides the delegation wake, a coordinator is woken when other work it started
or prompted **settles**, so it can keep track and respond without polling
(`apps/backend/src/core/coordinator/status-wakes.ts`).

**Ownership.** Only resources with a coordinator workflow association: the
durable record written at launch or prompt time with the coordinator and
conversation ids (`launch_multi_review`,
`start_build_pipeline`, `launch_graph` (a `graph-run` association),
`create_pr` and `resolve_conflicts` (a `pull-request` association),
`launch_feature_plan` (a `feature-plan` association per message), and the
delegations `launch_environment`,
`launch_job`, `send_prompt_to_tab` and `send_message` open). A Multi Review or
build the user started in the UI has no association and never wakes a
coordinator. A pull request the user raised is not followed either, but on a
worker the coordinator owns its merge or close still reaches it, as a
[worker outcome](#worker-outcomes). Notices go to the main coordinator that
[should hear them](#who-hears-a-notice), like every other report. With no main running,
a new event starts one. A sweep starts nothing: it waits, and sends the state current
when one opens. The one exception is the backfill rule, for work older than status
wakes: a non-terminal status with no earlier notice, unchanged for over 24 hours, on
an association over 14 days old is recorded without a wake
(`coordinator/status-backfill.ts`), so a project idle for longer than that does lose
such a notice. The rule and its module are deleted once a count of the user's real
coordinator stores finds no association older than status wakes (to-do 4860
(retired) task 1, on the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)).

**What wakes it.** Each resource is reduced to one settled status with a
stable key; a key is sent once, recorded on the association
(`statusNotice`).

| Resource | Status | Setting that sends it |
| --- | --- | --- |
| Multi Review | consolidation `ready` (finding counts by severity, coverage gaps, verdict) | `settled` |
| Multi Review | interactive fix turn finished (`fix-done`, with the reason when auto-PR started no PR) or failed (`fix-failed`) | `settled` |
| Multi Review | auto-PR: PR session started (`pr-started`), its pull request open (`pr-opened`, with the URL) or already `pr-closed`, `pr-merged` or `pr-unknown`, or the launch failed (`pr-failed`) | `settled` |
| Multi Review | a reviewer, consolidation or Address Findings session `stalled` | `settled` |
| Multi Review | `paused` by itself because its [environment did not answer](test-step.md#when-the-environment-does-not-answer) about the tests (a requested pause is not news). The coordinator resumes it with `resume_multi_review`, or the user in the review's tab | `settled` |
| Multi Review | `completed` (fix summary, files changed), `failed` (error), `cancelled` (stopped on purpose; a cancel the coordinator did not make is the user's decision, so it does not launch it again unasked) | always |
| Multi Review | all reviewers finished and consolidation started (`reviews-finished`) | `stages` |
| Build pipeline | `paused` by the supervisor on an error (a requested pause is not news) | `settled` |
| Build pipeline | a stage `stalled` (`stallWarning`) | `settled` |
| Build pipeline | `waiting` for a signed-in account: its step stopped because the account was signed out, and [it goes on by itself](agent-accounts.md#steps-that-go-on-by-themselves). Not terminal, so its end is still reported | always |
| Build pipeline | a step of a pipeline it started has a plan waiting (`waiting`), keyed per plan request, with the step's address for `get_tab_state` | `settled` |
| Build pipeline | `completed` (task, last verification, acceptance criteria, delivery), `failed` (error, acceptance criteria) | always |
| Build pipeline | `cancelled` (task; the error only when stopping every agent could not be confirmed), keyed per cancel. Never reported as `failed`: it says the build was stopped on purpose, that a cancel the coordinator did not make itself is the user's decision, and not to restart, resume or rebuild it or start another build for the ticket unless the user asks. It offers only `get_build_pipeline` (to-do 7545 (retired) task 4, #2057) | always |
| Build pipeline | a stage completed (`stage-completed`: build, review, address, verification) | `stages` |
| Graph run | waiting for a person (`waiting`): an open human-node wait or an agent's `ask_human` question (`graphRunPendingInteractions`), keyed by the newest open wait, describing up to six waits by node and form, never the question's text | `settled` |
| Graph run | ended: `completed` (agent sessions and tokens), `failed` (the run's error), `cancelled`, keyed `complete`, `failed` or `cancelled` | always |
| Feature plan | the planning reply to the coordinator's message is ready (`ready`; tone `attention` while the planner asks a question or for confirmation, `success` once it has stories), keyed `ready`, once | always |
| Feature plan | planning `failed` (the failure's code and bounded message), keyed per failure, so a retry's own failure or reply is reported too | always |
| Pull request | opened (`pr-opened`, with the URL), conflicts with its base (`pr-conflicts`), a required check failed (`pr-checks-failed`; any failing check when GitHub does not say which are required), ready to merge (`pr-ready`; when a merge the user asked for waited for tests, it says so and is sent whatever the mode), with checks not required also a failed check before the merge (`pr-tests-failed`) and required checks that block it, by name and once (`pr-required-checks`), merged (`pr-merged`) or closed (`pr-closed`); keyed per state and PR URL | `settled` |
| Pull request | its Resolve tab finished (`resolve-finished`), with the PR's state after the PR monitor's recheck | `settled` |
| Worker outcome | a worker the coordinator owns: its PR merged (`pr-merged`) or closed (`pr-closed`), naming the deletion when the environment is going too, or the environment deleted (`deleted`, resource `environment`) with its PR still open or without one; once per worker, unless a PR follow reports the merge or close | `settled` |
| Delegated tab | `waiting` for 20 s: on an approval, a question, or both when its pending interactions say which (otherwise "input or an approval"), with its last message; for a question, a line that the coordinator may propose an answer with `answer_worker_question` for the user to confirm; for a plan, how to read it and accept it or send it back, never the plan or the last message. A plan beside another request says both, and leaves the other request to the person. Each further plan of the same episode is held and reported once, keyed per plan request, also when the worker was never seen running in between. Reading idle, working or stopped ends the episode, so a later wait is sent again; an unreadable state does not | `settled` |
| Delegated tab | turn ended: the worker's report, or `completed`/`failed`/`stopped` with its last message, or, where the turn ended on a plan card (Codex, Cursor), that a plan is waiting | always (the delegation wake) |

A graph run is reduced to two statuses only (`graphRunCoordinatorStatus` in
`graph/run-coordinator-status.ts`): it ended, or it waits for a person.
Anything else, nodes finishing included, is progress. A wait's key is
`waiting:<openedAt>:<id>` of the newest open wait, and a wait is sent only when
it opened after the one last reported (`graphRunWaitNoticeIsNew`). So one wait
staying open while another is answered, a backend restart or a second observer
sends nothing again, and every new wait (a later node, a restarted one) sends
one. Graph waits have no 20-second debounce: the 2-second save debounce is the
only delay. `launch_graph` takes no `nodeId`, and the observer skips a
`graph-run` association that has one.

A feature plan is reduced by `featurePlanCoordinatorStatus`
(`coordinator/feature-plan-status.ts`). A `feature-plan` association names
one planning exchange (`featurePlan.operationId`); the plan takes many
messages from the user and the coordinator. Launch reserves a pending follow
before starting the planner, then activates it after startup succeeds or an
existing operation is found. Reconciliation leaves a pending follow alone
until its operation is attached; it can activate an attached exchange after a
backend restart. A confirmed pre-start refusal releases the reservation, so a
same-request retry can reserve it again. A successful exchange detaches
its planning record, so the reply is found on the plan: an applied assistant
message after the exchange's own user message (whose id is the operation id),
before the next user message. Plan saves announce the project id, so a save
observes that project's `feature-plan` associations after the usual 2-second
debounce. A cancelled exchange, a deleted plan, or a reply whose state block
never applied (its failure was already reported) ends the association without
a wake. Details are content-free: the plan's title, status and story count and
the failure message, never the reply or the user's message;
`get_feature_plan` reads those. Feature plans are this node's only.

**Criteria and the handoff.** A completed or failed build's notice
(`coordinator/build-pipeline-status.ts`) says how its newest live Verify judged
the acceptance criteria and on which commit: a tally ("Acceptance criteria:
4/5 passed, 1 failed; Verify judged commit abc1234."), then each failed or
not-checked criterion's id and text, within the eight-line detail cap and
before the delivery line, with a closing line naming how many more did not
pass. Passed criteria are only counted. The facts come from the pipeline's own
Verify session (`build-pipeline/criteria-report.ts`), not the ticket, so a
Linear or GitHub build reports them too; a criterion Verify reported nothing
for counts as not checked, and a session without a recorded baseline says
"commit not recorded". `get_build_pipeline` returns the same report in full as
`criteria` (every criterion with its evidence, failed first, bounded to 48 KiB)
beside `verificationResult`. A terminal build or Multi Review notice ends with
`COORDINATOR_HANDOFF_RULE` (`packages/protocol/src/coordinator.ts`) in place of
the other notices' endings: report the work to the user briefly
with Delivered, Criteria (on which commit), Open and Needs you, never letting
"ready for review", "all criteria verified" and "merged" stand for one another,
then start the next item if the user's request has work left. Every other notice
of ended work (a pull request merged or closed, a worker environment deleted, a
graph run ended) closes with `COORDINATOR_ENDED_NOTICE_RULE`: tell the user
briefly, then start the next item or finish the turn. A notice about work that
goes on, a feature plan's reply, and a PR tab that finished without opening a
pull request close with
`COORDINATOR_PROGRESS_NOTICE_RULE`: decide whether it needs anything and whether
other work can start now, else acknowledge it and finish the turn.
It rides on the wake rather than in the per-turn context block because it
applies only then, and the block's budget is held by
`coordinator-context.test.ts`. Criterion text and evidence reach the
coordinator's mail and tool results, which already carry the ticket, and never
logs or metrics.

**Kinds a reader does not know.** A data directory can be shared by backends
of two versions, and the coordinator store reader keeps an association of any
kind (it checks only `id`, `projectId` and `coordinatorId`). Every reader
skips a kind it does not know rather than failing or treating it as another
kind: status wakes do not observe it, `list_workflows` lists it with a null
`resource`, and cleanup keeps it until its resource state can be read. So a
backend older than `feature-plan` keeps and writes back those records, lists
them without a resource, and never wakes anyone for them; the newer backend
does. A new kind must not add a new receipt `action`: the receipt reader skips
an unknown one (`isActionReceipt`), so a retry of that request would run again.

Individual reviewers finishing never wakes anyone: that is progress, and a
seven-reviewer panel would otherwise be seven turns. A relaunched fix, a second
consolidation, or a new stall or waiting episode has a new key and is sent
again. Nothing is sent for elapsed time alone (no "still running after N
hours"): every wake is an observed state change, the toolbar chip already
shows the wait, and the 20-second waiting debounce only suppresses waits too
short to matter.

A review with auto-fix and auto-PR advances on its own, so a state it is about
to leave is not reported. Consolidation with findings goes straight to Address Findings
handoff and never reaches `ready`. A finished Address Findings that queued its PR is held
until the PR launch settles, and the coordinator hears `pr-started` instead of
a `fix-done` it would be expected to act on. `pr-opened` follows once the
environment records `prUrl` with `prState: open`; the PR monitor sets them, and
the next workflow save or the 60-second sweep reports it. A retained URL whose
state is closed, merged or unknown is reported as that state, never as open.
Each PR launch records the identity of Address Findings attempt that authorized it
(`autoPrLaunch.addressFindingsIdentity`, a hash of the Address Findings session key and start time). A
later Address Findings, for example after a reviewer restart, is reported as `fix-done`,
noting that the earlier PR does not confirm it includes the new changes. A
launched record without an identity, from before this change, is treated the
same way. A failed or stopped Address Findings reports `fix-failed`
or `fix-done` with "No PR session started"; the review stops there. A
consolidation with nothing to fix and auto-PR on queues the PR straight away
(`autoPrLaunch.basis: clean-review`), is held the same way, and reports
`pr-started`, `pr-opened` or `pr-failed` headed "found nothing to fix"; a
skipped launch, such as one for an environment that already has a pull
request, reports `ready` with the reason. Without auto-PR it reports `ready`
with a line saying no Address Findings or PR started. An Address Findings run started later is not covered by
the clean report's PR. A legacy structured Address Findings holds `completed` until its PR launch settles,
then lists the PR outcome in its details.

**Pull requests.** A `pull-request` association (`resourceId` the worker,
`pullRequest` the follow) is the coordinator's claim on one worker's PR,
reduced by `pullRequestStatus` in `coordinator/pr-status.ts`. It is written by
`create_pr` when the PR tab launched (a skipped one raised nothing), by
`resolve_conflicts` (pinned to the PR it resolves), and by the review
observer once a coordinator-launched review with auto-PR has reported
`pr-opened` (seeded as already told, so it is not repeated) or `pr-unknown`,
or completed with its PR session started. Completed coordinator pipelines also
hand their published PR to the monitor. In Autonomous mode the reconciliation
sweep also finds open PRs published by local Build button pipelines. From then on the review records
its own PR states silently and the follow reports them. One live follow per
coordinator, worker and node: `create_pr`, a later `resolve_conflicts` and a
review's handoff share it. A request that joins a live follow is kept as a
request alias (`requestAliases`), so the review still finds its handoff and
stays silent, and its `pr-opened` seeds the shared follow unless that follow
already reported the PR. The follow pins the first PR URL it sees; another URL on the
worker, the worker disappearing, a merge or a close ends it
(`terminalNotifiedAt`), so a reopened PR is not reported, except that the
Autonomous sweep follows a reopened Build button or pipeline PR again under a
new request id (`project-build-pr:<pipeline>#<n>`), deduplicating only against
live follows of the same coordinator. Merge and Cleanup
writes `merged` and deletes the worker straight away, before any
observation can run, so deleting a worker first keeps its last PR reading
on its follows (`pullRequest.final`, `captureFinalPullRequest` in
`deleteEnvironment`): a follow whose worker is gone still reports a merge
or close it had not reported, once, then ends. The owning node also retains the
last 1,000 terminal PR readings in `environment-final-pr.json` before deleting
a worker. Remote follows read those tombstones through `get_environment` with
`includeFinalPrState`, recovering a merge even after missed events or restart.
A `create_pr` follow stores the publication tab identity and reports
`pr-not-created` once if its turn ends without a URL, with a transcript link
and instructions to retry. Pending dispatches and unavailable node reads
keep publication and Resolve attempts pending beyond their start grace.
Owning-node action receipts replay completed launches and slash commands
before mutable PR or busy-session checks. `list_workflows` shows a
follow with what started it, its PR URL, whether it is still followed, the
last state reported and a Resolve tab's progress, and the worker with its PR
fields.

Every key ends with a hash of the PR URL. `pr-opened` is sent once per PR;
a first reading that already conflicts, fails or is ready sends that instead,
with the URL. An open PR with nothing to act on (checks running, review
required, behind) is recorded without a wake, so the next conflict or
failure after a fix is news again, while a reading that cannot tell (GitHub
recomputing mergeability, the monitor not confirming it) changes nothing.
Because the same state recurs with the same key, each recorded state counts
an episode (`pullRequest.notices`), and a notice's mail request id includes
the episode it opens: conflicts, then a fix, then conflicts again is two
messages, while a retry of one episode (a restart, a second observer, a
crash before the bookkeeping landed) reuses its request id and replays.
Conflicts are the monitor's `hasMergeConflicts` or `dirty` mergeability.
"Failed" is the check rollup reporting a failed check: it counts every
check, so required ones are not told apart. "Ready to merge" is the
sidebar's rule (`pr-merge-readiness.ts`) with the monitor's confirmation, so
it needs this node's monitor (or a connected node's current summaries) to
vouch for the reading.

A Resolve tab is followed through its turn: seen working, then idle or gone
(or so a minute after launch, for a turn too short to see), then held until
the PR monitor's recheck lands (the Resolve completion action is disarmed,
or this node's monitor answered after the turn ended) or one more minute
passes, then reported once as `resolve-finished` with the state it left the
PR in. While it runs, the PR's own changes are not sent, and the report's
state is recorded so it is not sent again. Workers on a connected node are
followed the same way, through that node's `get_environment`, its relayed
summaries and its relayed `environment` and `environment-pr-health` changes;
an unreachable node is no news.

**Setting.** **Settings → Messaging → Coordinator status updates**
(`coordinatorStatusWakes`): *Finished work only* (`off`, what woke a
coordinator before status wakes), *Decisions and problems* (`settled`, the
default) and *Every build stage too* (`stages`). It applies to coordinator-
created resources only; there is no per-resource opt-in.

**Message.** An ordinary workflow notice (`from.kind: "system"`) with a
structured `notice` (resource kind and ids, state, tone), a subject such as
"Multi Review api-fix is ready to address", a bounded Markdown body (at most
eight 400-character detail lines) and the calls that read more or act —
`get_multi_review`, `address_multi_review`, `open_multi_review`,
`resume_multi_review`, `get_build_pipeline`, `resume_build_pipeline`,
`restart_build_pipeline_step`, `get_graph_run`,
`get_tab_state`, `get_tab_transcript`, `get_environment`,
`resolve_conflicts` — written out with their arguments. In the transcript it
is a mail tile toned by the notice.

**No wake storms.**

- Dedupe: one notice per status key, recorded durably; the mail request id is
  fixed by association, conversation and key (for a followed pull request,
  key and episode), so a crash between placing a notice and recording it
  cannot send it twice.
- Coalescing: a status notice is held 10 seconds (`coalesceMs`); notices
  arriving while the window is open join it, so reviews settling together are
  one wake, and the drain batches them into one carrier (at most 10 messages,
  128 KiB). A coordinator mid-turn gets everything that settled meanwhile in
  its next wake. A held notice never starts a turn itself, but when the drain
  dispatches other mail to the same coordinator (a worker's report, say) the
  held notices ride along in that batch (`includeCoalescing`,
  `joinCoalescing`) rather than wake it again when their hold ends.
- Debounce: workflow saves are observed at most every 2 seconds per resource;
  a waiting episode must last 20 seconds before it is reported, so an approval
  answered at once wakes nobody.
- Budget: each resource's notices are budgeted as one routed pair with the
  coordinator (`statusBudgetKey`), so the unattended budget and the hourly
  limit hold them exactly as they hold a chatty worker. The user prompting the
  coordinator, or **Resume**, starts a new budget.
- Upgrade: a workflow first seen in a non-terminal settled state it reached
  more than a day ago is recorded without a wake.

**Delivery.** The durable mailbox and the existing drain: presence-gated
injection, ack/read semantics, retry and restart recovery are the mail
store's. Workflow saves, and environment and PR-health changes of a followed
worker, wake an observation within seconds; the
`coordinator-repair` maintenance job (every 60 s, and at startup) re-reads
every owned workflow, followed pull request and open delegation, which
recovers a missed save, a timer lost to a restart, or bookkeeping that never
landed.
`launch_multi_review`, `address_multi_review`,
`start_build_pipeline` and `launch_graph` return `delivery: "async"` with
`COORDINATOR_WORKFLOW_STATUS_WAKE`, so the model is told it will be woken
rather than left to poll `get_multi_review`; `create_pr` (when it launched)
and `resolve_conflicts` return `COORDINATOR_PR_STATUS_WAKE`.

### Worker outcomes

A coordinator also hears when a worker it owns is merged, closed or deleted,
whoever did it: a pipeline environment's PR the user merged, a PR the user
raised on a launched worker, Merge and Cleanup, or a plain deletion
(`apps/backend/src/core/coordinator/worker-outcomes.ts`). The notice says what
happened, asks the coordinator to check whether it affects or frees work it is
tracking (dependent tasks, tickets, branches built on the worker, or work it
meant to send there), and ends like every notice of ended work: report it
briefly and start the next item of the user's request, if any is left.

**Ownership.** The earliest `environment` association (a launch or any
delegation) or `build-pipeline` association that names the worker, per
coordinator, worker and node. The watch lives on that association
(`workerOutcome`), so it adds no records; a build pipeline's worker is read
from the pipeline once and kept there. Several delegations to one worker
are one watch.

**What it reports.** One notice, then the watch ends:

- The PR merged or closed: `pr-merged` or `pr-closed` (resource
  `pull-request`). When the environment is being deleted or is gone, the
  headline says so ("was merged and its environment deleted"), so Merge and
  Cleanup is one notice, not two.
- The environment deleted with its PR still open, or with no PR: `deleted`
  (resource `environment`), naming the PR's last state.

A deletion still in progress waits until the record is gone, unless the PR
already merged or closed. A merge or close that a live PR follow of the same
coordinator will report, or already reported, ends the watch silently, so
the coordinator hears each outcome once; a follow's own merge and close
notices name the deletion and carry the same lines. After a merge
or close the watch is over: a later deletion is not reported.

**A deletion it asked for.** A deletion the same coordinator requested and the user
approved ends the watch without a notice, because the request's own answer already
says what was deleted. `asRequestedDeletion` records the request on the watch
(`deletionRequestedAt`) before deleting. One that fails is withdrawn, so a later
deletion is news again; an outcome that stays unknown is not a failure. A merge or
close is still reported, and so is any deletion another coordinator or the user made.

**Old news.** The first observation of a worker records its state. A worker
already merged, closed or gone then (one from before this watch existed)
ends silently. A deletion captured as it happens always reports:
`deleteEnvironment` keeps the worker's last PR reading and name on its
watches (`captureFinalPullRequest`) just before the record is removed. A
worker on a connected node is read through that node's `get_environment`,
and a worker the node no longer has counts as deleted, with the last reading
the watch kept.

Change events for a watched worker are observed within seconds, like a
followed PR; the 60-second sweep finds everything else, writing all its
bookkeeping in one store write. *Finished work only* ends watches without a
notice.

### Watched pull requests

A coordinator also hears, for awareness only, when a pull request it has
merely *shown* changes state (`apps/backend/src/core/coordinator/pr-watches.ts`).
This covers pull requests nobody asked it to follow: one the user pasted, one
a worker mentioned, one it linked in its own reply.

**What joins the watch.** A link to a pull request of the project's own
GitHub repository rendered anywhere in the coordinator panel (its transcript
and its mail tiles), or opened from there. `MarkdownLink` reports it through
`useCoordinatorPullRequestLink` (`apps/web/src/lib/coordinator-pull-request-watch.tsx`,
under `CoordinatorPullRequestWatchProvider` in `CoordinatorPanel`), which calls
`watch_coordinator_pull_request { projectId, owner, repo, number, source }`.
A window reports a rendered link once per 15 minutes; an opened one every
time. The backend answers `watched: false` for another repository, a project
with no GitHub repository or no coordinator, an already-associated PR, and a rendered pull request that settled
in the last week. Explicit opens clear settlement memory and revalidate on the next sweep. Failed renderer reports retry up to five times with bounded backoff; only successful reports enter the dedupe cache. The store (`coordinator-watched-pull-requests`, one row per
project) keeps at most 100, the least recently seen leaving first, and goes
with the project.

**Polling.** Independently guarded polling starts beside `coordinator-repair` (every 60 s), reading at most 15 due
pull requests per pass, each at most every 2 minutes, never-read first, through
the GitHub REST client and its conditional cache
(`getGitHubPullRequestStatus`: the pull request, its head commit's checks and
its reviews; an unchanged pull request costs only 304s). The sweep keeps its
own conditional cache, sized to four entries per watch (at least 32, at most
2,000, 16 MiB in all), so a large watch keeps its 304s; the shared cache's 200
entries used to evict at about fifty watches. It needs the Settings GitHub
credential; without one nothing is read. A rate limit ends the pass. Nothing
is read while nobody would be told: with messaging disabled or status updates
*Finished work only* (`off`), a sweep makes no GitHub request (plan 1014).

**What is news.** A reading is its state (open, draft, merged, closed), check
rollup (passing, failing, running, neutral/skipped, none), merge conflicts and review decision
(approved, changes requested, none). The first reading is the baseline and
sends nothing; an unknown mergeability keeps the last known conflict state.
The first known conflict state is silent. Every later change sends one notice naming what changed. A merge or close
is reported once and ends the watch; a pull request already
settled at its first reading ends silently. A closed pull request that is
later reopened is therefore not reported: ending the watch keeps the sweep's
reads bounded, and a coordinator that needs to know starts a new watch
(`get_environment` shows the pull request open again). This was decided on
2026-11-01 (to-do 1021 (retired) task 6); revisit it only if a coordinator
workflow is seen to lose a reopened pull request. With no main conversation
open the change is recorded without a notice, as for other status notices.
While *Finished work only* (`off`) is set or messaging is disabled nothing is
read; when notices come back on, each watch last read before they went off is
read once at once as a fresh baseline, so a change made in the quiet spell is
recorded without a notice, as it was when the sweep still read through it. That
memory is in the backend process: a restart during the quiet spell compares
against the old reading, and its first sweep starts no conversation.
**Deleted pull requests.** A 404 alone cannot tell a deleted pull request
from a credential that lost access, so a 404 or 410 from the status read is
confirmed (`confirmGitHubPullRequestDeleted`): with the same credential the
repository must be readable (and have issues turned on, since otherwise the
issue endpoint answers 410 for every number) and the number must answer 410 or
an issue that is not a pull request. An issue-endpoint 404 stays ambiguous even
when repository metadata is readable, because scoped credentials can hide issues.
A confirmed deletion sends one
`pr-gone` notice ("deleted from GitHub") when a baseline exists, then ends the
watch like a merge or close. An unconfirmed 404 keeps the watch and its
baseline and records `missingSince`; a successful reading clears it, and after
seven days of unbroken "not found" the watch is dropped quietly
(`pr-watch.removed`, reason `unreadable`). An explicit open watches it again.
Other read failures, including 403s, keep the watch and back off. A failed mail delivery advances the polling timestamp while retaining the comparison baseline for retry. GitHub polling never holds the coordinator repair promise.

**Message.** A workflow notice (resource `watched-pull-request`, id
`owner/repo#number`, label the title, states `pr-updated`, `pr-checks-failed`,
`pr-conflicts`, `pr-changes-requested`, `pr-merged`, `pr-closed`, `pr-gone`),
subject `PR #12 updated (<what changed>): <title>`, and a body that gives the change,
the current state while the pull request is open, and says no action is expected unless it
affects tracked work.

**What wakes the coordinator.** Only the end of a watch (`pr-merged`, `pr-closed`,
`pr-gone`) wakes it, or starts one for a change seen after the first sweep; that
notice is budgeted per pull request (`statusBudgetKey`) and coalesced like other
status notices. Every other change is an awareness notice
([Who hears a notice](#who-hears-a-notice)): it costs no turn, arrives with whatever
wakes the coordinator next, and lapses after 24 hours if nothing does. Such changes
used to wake it too, so one push to a pull request nobody asked it to follow could cost
a turn when its checks started and another when they finished.

**One waiting change per pull request.** Every notice carries a `stateReport` for its
pull request ([agent-messaging.md](agent-messaging.md)), so a newer change retires the one
still waiting, and the end of the watch retires it too. A wake therefore carries the latest
state, never a backlog, and nothing about a merged pull request arrives after the merge.
A watch started again after it ended is a later lifecycle and reports afresh. A command
node scopes the key to the leaf that relayed it. The transcript still lists the replaced
changes for the person, and the coordinator's action card for a merged or deleted pull
request ignores any later update.

The transcript draws each notice as one quiet line (`PullRequestUpdateNotice`):
`PR #12 updated · <title> · <what changed>`, the number opening the pull request in the
app, instead of a mail tile. A change still waiting for a wake is drawn from the mailbox
at once (`usePendingAwarenessRows`), so the person sees it when it happens. One a leaf
relayed has no structured facts, so it appears as a mail tile once delivered.

## Launch defaults

Coordinator-launched work runs the user's saved defaults unless the user asks
for something else. Coordinators used to copy a model and effort from
`get_launch_options` into every call, so each worker silently ran a more
expensive selection than the configured default. The rule is now stated in
three places that agree:

- `COORDINATOR_LAUNCH_DEFAULTS_RULE` (`packages/protocol/src/coordinator.ts`)
  is a single line in the coordinator context prompt and the Control MCP server
  instructions.
- The descriptions of `launch_environment`, `launch_job`, `launch_multi_review`
  and `start_build_pipeline`, and of each model, effort and agent field, say
  that omitting the field uses the saved default. `agent` is optional on
  `launch_environment` and `launch_job` too.
- `get_launch_options` returns `defaults` (`agent`, per-agent
  `byAgent[agent] = { modelId, reasoningId }`, `guidance`) and marks each
  agent's default catalogue row with `isDefault: true`.

What an omitted choice resolves to:

| Tool | Omitted | Resolves to |
| --- | --- | --- |
| `launch_environment`, `launch_job` | `agent` | The saved default agent (environment → repository → app settings; a job reads its environment's tier) when it is enabled, else the first enabled platform: `defaults.agent` from `get_launch_options` (`defaultLaunchAgent`, `control-shared-actions.ts`). A launch on another node resolves on that node |
| `launch_environment`, `launch_job` | `modelId`, `reasoningId`, `fastMode` | The platform column across environment → repository → app settings, else the agent's own default (`defaultReasoningId` for effort) |
| `launch_multi_review` | `reviewers`, `reviewModel`, `addressFindingsModel` | The Multi Review button's rows: Review, Review 2, saved extra reviewers and reviewer count, each reviewer with its position's saved focus (`multiReview.reviewerLenses`); Review preparation and Address Findings review issues, each falling back to Review |
| `launch_multi_review` | `autoAddressFindings`, `autoPr` | The saved app-level Auto-address findings and Auto-PR, which the button reads; a requested `autoPr: true` turns an omitted `autoAddressFindings` on |
| `start_build_pipeline` | `agentType`, `steps`, `reviewers`, `reviewPreparation` | `buildPipelineConfiguredDefaults` (`packages/protocol/src/build-pipeline-defaults.ts`), the resolver the Build button uses |

Every one of these can be overridden. A coordinator is told to override only
when the user has asked for a specific model, agent, effort or reviewer set.
A build's delivery is not among them: `start_build_pipeline` has no override, and
the build follows the ticket's delivery policy when Verify passes
([tickets](tickets.md#delivery)). A build that ends without a pull request says
so in `get_build_pipeline` (`delivery`) and its completion notice, which also
name each criterion's result and the commit Verify judged
([status wakes](#status-wakes)).

**A build is linked to its ticket.** `start_build_pipeline`'s `taskId` must be a
ticket in the project; the build starts with
`source: { type: "kanban", taskId }`, exactly like a Build button launch, so
Verify's per-criterion results and evidence, the ticket's status, PR URL and
state, the environment link and the delivery policy's "too late" comment all
reach the ticket. A `taskId` that is not a ticket in the project is refused
with an error telling the coordinator to create it with `create_ticket` first;
the build is never started unlinked. The check and the link are made by the
backend that runs the build (`coordinatorBuildTicket` in
`build-pipeline/launch.ts`, called by `start_coordinator_build_pipeline` and,
for a build on a connected node, by that node's
`start_controller_build_pipeline` against its own copy of the project).
The command node requires the destination to advertise
`node-coordinator-build-ticket` before admitting a remote build. Older
destinations need an upgrade because they build from the incoming snapshot.
Builds started before ticket linking carry no source and keep their old
behaviour.

**A build quotes its ticket, not the coordinator's copy.** The same helper
takes the snapshot every stage quotes (title, description, acceptance
criteria, comments and images) from the stored ticket, as the Build button
does, so Verify judges the ticket's criteria under the ticket's ids. The
tool's `taskSnapshot` is not the requirements: coordinators often wrote a
brief that only pointed at the ticket, which left Verify with no criteria
("the ticket lists none") and nothing to write back. Criteria IDs and text
are captured together, and write-back still matches both against the live
ticket. Synced ticket images are fetched on demand, within the prompt's
attachment budget. The coordinator's comments and images are added after the ticket's.
Additional description or criteria text becomes the coordinator brief, with
up to 16,000 UTF-16 code units from each field. Review reserves room for the
brief within its bounded context. A build linked to a ticket with criteria
that still starts from a snapshot listing none logs
`build-pipeline` `criteria.snapshot-missing`.
Overrides layer the way the launchers do. For `start_build_pipeline`:

- A named step replaces only that step, and a step that names only an agent runs
  that agent's saved model.
- A step, or `reviewPreparation`, may carry `instructions` (at most 16 KiB of
  UTF-8; [per-stage instructions](build-pipeline-view.md#per-stage-instructions)).
  One that names only `instructions`, without an agent, keeps its saved
  selection: the pipeline agent for `build`, the saved row for the others, and
  the saved preparation model (Address's when the saved review has one
  reviewer) for `reviewPreparation`. Reviewer rows always name their agent and
  may carry their own `instructions` and a `lens`.
- `steps.build.agent` decides the pipeline agent.
- Explicit `reviewers` replace the saved rows; otherwise an explicit
  `steps.review` becomes Reviewer 1.
- `maxIterations` is optional, from 1 to `MAX_BUILD_PIPELINE_ITERATIONS` (10),
  the limit the protocol accepts; the tool schema refuses a larger value
  before anything starts. Omitted, the pipeline's default applies.

Each Multi Review row field is replaced independently.

A reviewer row, in `launch_multi_review` or
`start_build_pipeline`'s `reviewers`, may carry `lens: { label, instruction }`:
the reviewer's focus, a label of at most 64 characters and an instruction of at
most 4 KiB ([reviewer lenses](review-preparation.md#reviewer-lenses)). The
tools refuse a longer or blank one, and `reviewModel`, `addressFindingsModel`
and `reviewPreparation` take none. Explicit rows replace the saved rows and their
saved focus. The coordinator is told to set a lens only when the user asks for
a focus.

Multi Review rows resolve in `apps/backend/src/core/coordinator/launch-defaults.ts`
over the worker's model catalogue through `resolveLaunchSelection`
(`packages/protocol/src/launch-selection.ts`), the resolver the launch dialogs
call too, which documents the rules: an unset or
stale saved model falls back to the connected model a tab with no model would
start on (the catalogue row marked `sessionDefault`, which the Pi bridge sets
on Pi's saved default), else to the first connected catalogue model, and an
effort or speed is kept only when the chosen model offers it. A Pi catalogue
that marks no connected row (a cache written before the mark existed, or a
login with no saved default) leaves the row `default`, so the session picks. When a platform has no catalogue,
the saved model id is kept. The request hash covers the caller's payload, not
the resolved rows, so retrying with the same `requestId` after the user edits
their defaults replays the original work.

Every launch reports what will run. `launch_environment` and `launch_job` return
`selection: { agent, model, reasoning, source }`, where `source` is `requested`
if the call set `modelId` or `reasoningId` and `default` otherwise. `model` is
null when no tier pins one and the agent picks its own. The Multi Review result
reports its rows the same way, plus `autoAddressFindings` and `autoPr` with a
source of `default`, `requested` or `implied` (auto-address findings turned on by
a requested auto-PR).
`start_build_pipeline` reports the pipeline's
`agentType`, `steps`, `reviewers` and `reviewPreparation`, with a per-step and
per-field `source`; a step's stored instructions are reported as
`instructionsBytes`, not echoed. A reviewer's lens is reported in every
`selection` as `{ label, instructionBytes }`.

A local worker's tab marks an override ("requested"). It reads
`delegation.request.source` by one rule
(`coordinatorTabLaunchRequest`, `@orkestrator/protocol/coordinator-launch-overrides`):
the newest of that tab's requests that states a source. Only a launch states one,
so mail sent to the worker afterwards does not clear the marker, and a tab the
coordinator only messaged has none. There is no field on the environment record.

The tab reads `list_coordinator_launch_overrides`, which answers from the
coordinator store alone, across every project, with only the overridden tabs. The
renderer holds one projection of it
(`apps/web/src/stores/coordinatorLaunchOverrideStore.ts`): the first agent tab
mounted reads, every other tab shares the answer, and it re-reads on a coordinator
store change and on the transport's resync and safety checks. A tab with no
delegation is absent from the answer, so it shows nothing and adds no read of its
own, and a tab that cannot be a worker (a terminal, a file) never asks. Against a
backend without the command nothing is shown. A delegation that retention has
removed takes its marker with it.

A worker a command node's coordinator launched on another node is marked too.
Its delegation is kept on the command node, while its tab renders in the same
window on that node's scope, whose backend holds no such record. So the command
node's answer lists those workers apart, in `remoteOverrides`, each with the
`nodeId` of the node that holds it; `overrides` keeps only the answering node's
own tabs, because a renderer from before this keys a row by environment and tab
alone and would mark whichever of its own tabs had the same ids. A tab on
another node's scope reads its own node's answer (that node's own coordinators'
workers) and looks itself up by node in the window's command scope's answer
(`useCoordinatorLaunchOverride`). The command node is read once for every tab
in the window, so a leaf tab adds no read of its own. Nothing is stored on the
leaf. While the command node is unreachable its last answer stays; a leaf
opened directly, as its own command node, has no other scope to ask and shows
only its own workers' markers.

## Complete application actions

Use `launch_multi_review` for an environment's **Multi Review** button. Pass a
stable `requestId` and the environment ID. Omitted `reviewers`, `reviewModel`
and `addressFindingsModel` use the saved Multi Review defaults exactly as the button does
(see [Launch defaults](#launch-defaults)); explicit rows (`agent`, `model`,
optional `reasoningEffort`) replace them one field at a time. Omitted
`targetBranch` and `reviewInstruction` use the repository's PR base branch
(falling back to `main`) and the global review instruction. An empty
instruction explicitly clears the instruction for this launch. The result's
`selection` lists the rows and auto-actions the saved review runs and, per
field, whether they were `requested`, `default` or `implied`. A reused active
review keeps its own rows and auto-actions.

Optional `autoAddressFindings` and `autoPr` match the launch dialog's **Auto-fix after
consolidation** and **Auto-PR after fix or clean review** checkboxes, which open on the saved
app-level settings. Omitted, they use those settings. With both on, the review
runs end to end through the button's own code path in `MultiReviewService`:

1. Consolidation with findings saves the report and the default Address Findings handoff in
   one save (`queueDefaultFix`). The supervisor delivers it like
   `address_multi_review`.
2. When the interactive Address Findings turn finishes on its own as the conversation's last
   turn, the same save that settles it records `autoPrLaunch: pending`
   (`queueAutoPr`).
3. The supervisor launches the ordinary `PR` tab: the Create PR prompt and the
   `pr` action default, under the stable request id `multi-review-pr:<id>`.
   Only the prompt's staging policy differs from the button's
   (`multiReviewAutoPrStagingPolicy` in `review/auto-pr.ts`): after a clean
   report the PR is exactly the reviewed commits, and after Address Findings an
   uncommitted path needs evidence that it belongs to that work. Both point the
   agent at the review package's `uncommittedFiles`, which it never stages, and
   neither gives `.orkdes` design files or `orkestrator-ai.json` the default
   relevance a Create PR click does.

Consolidation with nothing to fix skips Address Findings: with `autoPr` on, the save
that settles it at `ready` records `autoPrLaunch: { basis: "clean-review",
state: "pending" }` (`queueCleanReviewAutoPr`) and step 3 follows, whatever
`autoAddressFindings` says.

The PR intent is only ever recorded with proof that an Address Findings run completed or that
there was nothing to fix, so the PR cannot come before an Address Findings run. A failed, stopped, superseded or unconfirmed Address Findings records
`skipped` with a reason or nothing at all, and no PR starts. A custom Address Findings never
starts a PR. An Address Findings run handoff that cannot be delivered fails the review after its
bounded retries. The PR launch retries three times before `failed`. Each step
is durable, so a restart resumes at the step it reached. Nothing in this flow
merges.

`autoPr: true` with `autoAddressFindings` omitted also turns it on, because a
coordinator asking for an automatic PR wants the whole flow. An explicit
`autoAddressFindings: false` with `autoPr: true` keeps the button's meaning: the PR follows a
Address Findings started with `address_multi_review`. `get_multi_review` reports
`automation: { autoAddressFindings, autoPr, prLaunch?, next }`, where `next` says in one
sentence what runs next and whether the coordinator has to act.

This action has no build-pipeline prerequisite. It reopens an active review
regardless of the new selections, or reserves an immutable workflow ID and
starts one review. It then creates or focuses the root Multi Review tab in the
environment's selected pane. It does not change the global project/environment
navigation: an inactive environment receives the durable tab and selection,
which its renderer adopts when the user returns.

`open_multi_review` reopens/focuses that root without starting work.
With `addressFindings: true` it opens/focuses the authoritative Address Findings provider session
without sending a turn. `address_multi_review` now opens the root first and
records the backend's idempotent Address Findings handoff; the supervisor publishes and
selects Address Findings after confirmed dispatch when the foreground action initiated that
attempt. A background retry or backend-restart resume publishes Address Findings without
changing the current tab or pane. A repeated address call returns the existing
interactive handoff. An unassociated workflow started from the renderer remains
available to open within its project, but addressing it starts an agent in its
environment, so it takes the
[origin check](#which-environments-a-coordinator-may-act-on). When an association
exists, these controls require it to belong to the current coordinator
conversation; use `adopt_workflow` for an orphaned or closed conversation's
association before opening it. A side agent cannot adopt: the
`adopt_coordinator_workflow` command refuses it, since every worker reports to the
main. The backend's own takeover (`force`) calls the store directly and is unaffected.

Read the result before reporting success:

- `outcome: "opened"` and `ui.status: "opened"` confirm durable presentation;
  `ui` names the tab, pane, and layout revision. `reused` distinguishes reattach
  from a new launch. MCP returns a bounded workflow summary; backend commands
  return the workflow snapshot with controller fences removed.
- `outcome: "pending"` on address confirms a durable intent, not prompt delivery.
  Inspect `get_multi_review` for `addressPromptPending`, `presentationError`, and
  `addressFindingsTabId`. Do not send another Address Findings prompt manually.
- `outcome: "partial"` is an MCP error result with the saved workflow and an
  actionable `recovery` message. A new launch whose tab cannot be published
  requests cancellation. Cancellation may still be in progress or unconfirmed;
  the result says which. An already active review is never cancelled because
  reattachment failed. Completed cancellation records are retained as retry and
  recovery evidence.

Retry launches with the same request ID and payload. The durable coordinator
receipt and reserved workflow identity survive backend restarts, including the
gap between workflow persistence and receipt completion. Reusing a key with a
different payload is rejected. If the associated workflow was explicitly
deleted, retry fails instead of silently starting fresh work. Change the key
only when deliberately asking for a new action.

Tab writes recompute their semantic intent against the latest layout after a
CAS conflict. They preserve concurrent pane structure, moves, and tabs, enforce
the tab limit on each attempt, and announce the existing `pane-layout` resource.
Workflow writes announce `multi-review`. Both initial restoration and live
authoritative reconciliation load referenced workflows before installing tabs.

### Exposed-action audit

| Existing control / button family | Durable consequences and disposition |
| --- | --- |
| `start_multi_review` / Multi Review | Backend-only and build-gated. No longer offered to coordinators (`RETIRED_COORDINATOR_TOOLS`); `launch_multi_review` adds root-tab publication, focus, readiness checks, reattachment, and truthful recovery. Operator credentials keep their own `start_multi_review` over `review.launch`. |
| Multi Review open / Open Address Findings session | Added `open_multi_review`, with `addressFindings: true` for the session (a tool of its own until `restart_nodes` needed the room); operate entirely through backend snapshots and pane persistence. No additional provider turn. |
| `address_multi_review` / Address findings | Upgraded to the complete action above. Existing backend handoff already owns session adoption, turn idempotency, and eventual Address Findings publication; it now selects that tab when published and reports queued/partial outcomes. |
| `start_build_pipeline` / Build | Already complete: `BuildPipelineService` owns environment provisioning, workflow persistence, Kanban/feature ownership, root-tab creation and selection, with supervisor repair. Reuse it; no duplicate wrapper added. |
| `pause_build_pipeline`, `resume_build_pipeline`, `cancel_build_pipeline`, `cancel_multi_review` | Backend transitions already durable; these buttons have no required new pane or tab consequence. Resume refuses a pipeline that is not paused. |
| Resume (a paused Multi Review) | Added `resume_multi_review`; see [Resuming a paused Multi Review](#resuming-a-paused-multi-review). Pausing one stays a user action. |
| Step Restart / Restart in… | Added `restart_build_pipeline_step`; see [Restarting a failed pipeline step](#restarting-a-failed-pipeline-step). Rewind code and Skip stay user actions. |
| `launch_environment` / New environment | Existing backend operation owns creation, startup tab/initial-prompt state, and background start. Its accepted/created/error distinction already reports partial startup. |
| `launch_job` / Agent action | Already creates a durable native tab, binds a provider session, and dispatches an idempotent initial turn. Now requests tab activation, matching the button. Later binding/retry writes preserve focus so slow launch completion cannot steal a user's newer selection. |
| `send_prompt_to_tab` | Existing durable intent dispatcher; targets an existing native tab and creates no additional tab. |
| `/goal` (composer) | Added `set_worker_goal`, `get_worker_goal`, `pause_worker_goal`; see [Worker goals](#worker-goals). The goal service owns the loop and its limits, and the tools add ownership, a required limit, and one wake. |
| `/subork` (composer) | Added `ask_agents`, the same tool every native tab has, on the `discovery` capability so side agents have it too. Its suborks are read-only and run in the project home (the conversation's own checkout); the answers come back as one mail to the conversation. See [suborks.md](suborks.md). |
| Start/stop environment, ticket edits, adoption, mail | Existing backend mutations; no renderer-only workflow launch step. Mail preserves separate stored/injected/acknowledged outcomes. |

Repository checkout mutation controls remain unavailable to coordinators.
The worker surfaces below were added with their own authority and
idempotency design.

### Worker surfaces

The main coordinator can also drive a worker's own surfaces, as the user
would in that worker's window. Every one targets a disposable worker
environment of the bound project: the backend command
(`coordinator/surface-actions.ts`) revalidates the credential's scope and
refuses the project home, the checkout the coordinator may only read. Side
agents have none of them (their capabilities are `discovery`, `mail` and
`schedules`), except `get_worker_changes`, which only reads and is
`discovery`: a side agent asked to review or discuss a worker's work can read
that work. It does not widen the checkout boundary; the checkout itself is
read directly, and `get_worker_changes` refuses the project home.

`launch_terminal`, `open_worker_browser`, `edit_worker_tab`, `create_pr`,
`resolve_conflicts`, `get_worker_changes`, `fork_worker`, `stop_worker_turn`,
`list_worker_commands`, `run_worker_command`, `custom_address_multi_review` and
`open_multi_review` (with or without `reviewerId`) also take `nodeId` for a
worker on a connected node. The
receipt, any adoption of the review, and a PR follow stay on the command node; the node
that owns the worker checks its project and refuses its checkout, then runs
the work through a controller command (`launch_controller_terminal`,
`open_controller_browser`, `edit_controller_worker_tab`, `create_controller_pr`,
`resolve_controller_conflicts`, `get_controller_worker_changes`,
`fork_controller_environment`, or the `reviewer` and `custom-address` surfaces of `controller_multi_review_surface`
in `commands/registry-controller-workflows.ts`; `stop_controller_worker_turn`,
`list_controller_worker_commands` and `run_controller_worker_command` in
`coordinator/worker-turn-actions.ts`). Those are node-link only,
never reachable with a workspace grant. Job, tab and navigation IDs on that
node derive from the command node's receipt key. So when the node link loses
an answer, the tool returns outcome-unknown and asks for a retry with the same
`requestId`, and the retry reattaches to what the first attempt made; nothing
is resent automatically. A remote custom Address Findings that is already past its handoff
when the retry arrives is reported, with its Address Findings tab, rather than refused as
not ready. A node from before these commands answers "update that node".
`request_root_changes` also takes `nodeId`: its request and approval stay on
the command node, and only the approved patch crosses the link
(`apply_controller_root_patch`; see "Uncommitted changes in a worker" below).
`answer_worker_question` also takes `nodeId`; for a question its request stays
on the command node and only the approved answer crosses the link
(`answer_controller_worker_question`). For a plan the decision itself crosses it
(`answer_controller_worker_plan`), once the command node has checked who started
the work.

| Tool | What it does | Retry with the same `requestId` | What the user sees and can undo |
| --- | --- | --- | --- |
| `launch_terminal` | A terminal tab in the worker running one command (`plain`), an agent CLI with an optional prompt (`claude`, `codex`, `grok`, `opencode`, `pi`), or Claude under tmux (`claude-tmux`), through `launch_terminal_job`. | Replays the receipt; the job and tab IDs derive from the request, so a retry after a crash reattaches to the same PTY. | The tab opens selected, like one the user opened; closing it ends the PTY. |
| `open_worker_browser` | A browser tab at a loopback `http(s)` address of a service the worker runs, or navigates an existing browser tab. The address is stored as an `agent-link` preview intent, so it resolves to the worker's own service, local or container. | Replays; the new tab's ID and the write's `navigationRequestId` derive from the request. | A browser tab; the address bar and back button work as usual. The open web is refused: the coordinator's research tools are the policy-gated way out. |
| `edit_worker_tab` | Focus, move (to a pane from `list_tabs`) or close one tab. | No receipt: each edit states the end state, so a retry is a no-op. Closing a tab that is gone succeeds. | Closing never deletes a conversation (`teardown_tab`'s retain-history close). It is refused while a native agent tab's turn is running or waiting on a person, and while a coordinator waits on that tab's report. A terminal tab closes with whatever its process is doing. |
| `stop_worker_turn` | The tab's **Stop** button: stops the running turn of one native agent tab, never the environment (that is `stop_environment`). Runs `session.stop`'s own stop (`stopSessionTurn` in `public-api/session-turn-stop.ts`), so the tab's active public run settles as cancelled. An idle tab answers `stopped: false`, not an error; terminal and tmux tabs are refused. | Replays the receipt, so a retry never stops a later turn. A lost answer from a node is outcome-unknown and says to check `get_tab_state` first: a retry with the same `requestId` stops whatever turn is running then. | The turn ends as if the user pressed Stop; the tab and its conversation stay. A delegation on that tab still wakes the coordinator once (below). |
| `list_worker_commands` | The tab's `/` menu: `session.commands` for one native tab, without commands that act on a running turn (`/steer`). `refresh` re-reads the agent's list. | A read. | Nothing. |
| `run_worker_command` | Picks one row of that menu: `session.command`'s resolution and every refusal it has (missing, ambiguous, unavailable, changed since listed, wrong arguments, busy tab, parked dispatch), dispatched as a selection, never as prompt text. `/steer` is refused. A command that starts a provider turn opens a delegation, as `send_prompt_to_tab` does, and is refused while one is open on that tab; one that answers without a turn (`bridge-local`, an Orkestrator session action such as `/compact`) opens none and says to read its output with `get_tab_transcript`. | Replays the receipt; the dispatch request ID derives from it, so a retry after a lost answer replays on the node that owns the worker. | The command runs in the tab as if the user picked it. |
| `open_multi_review` with `reviewerId` | Opens one reviewer's read-only transcript subtab (`multi-review:<id>:reviewer:<reviewer>`). | Focuses the same tab. | Same tab the reviewer node opens in the review. A reviewer without a session yet returns `partial` with the reason. |
| `custom_address_multi_review` | The review tab's custom Address Findings prompt: an Address Findings run with the caller's instruction and, optionally, another model (`addressFindingsModel`; `MultiReviewService.customAddressFindings`). | Replays the outcome and re-reads the workflow; while the handoff is pending the service itself also replays. | The Address Findings tab, as for `address_multi_review`; a custom Address Findings never starts an automatic PR. Status wakes follow as for a default one. |
| `create_pr` | The **Create PR** button: the worker's `PR` tab, with the Create PR prompt and the `pr` action default, against `targetBranch` or the repository's PR base branch (`launchPrAgent` in `review/auto-pr.ts`, shared with auto-PR). Pass `nodeId` for a remote worker, using that node's repository and agent defaults. Refused while the worker's pipeline still owns publication; skipped when the worker already has a PR. | Replays; the native-agent job's request ID derives from the request, so a retry joins the same PR agent. | The `PR` tab, opened without taking focus. A launched PR is followed: status wakes when it opens, conflicts, fails a check, is ready to merge, merges or closes ([Status wakes](#status-wakes)). |
| `resolve_conflicts` | The **Resolve Conflicts** button: the worker's `Resolve` tab, with the Resolve Conflicts prompt, the `resolve` action default and the button's completion action (the PR monitor rechecks the PR when the agent finishes), against `targetBranch`, else the PR's own base branch, else the repository's PR base branch, else its default branch, else `main`, as `pr.resolve` does (`launchWorkerResolve` in `coordinator/pr.ts`, `launchResolveConflictsAgent` in `review/auto-pr.ts`). The button's precondition applies: refused when the worker has no PR, when it is merged or closed, or when GitHub reports no conflicts (an unknown mergeability is allowed), and while the worker's pipeline owns it. Pass `nodeId` for a remote worker. | Replays; the native-agent job's request ID derives from the request, so a retry joins the same Resolve agent. | The `Resolve` tab, opened without taking focus; an open Resolve tab, or a finished pipeline's Resolve Conflicts session, is reused instead of opening another ([Resolve launches](github-pull-requests.md#resolve-launches)). One status wake when it finishes, with the refreshed PR state; the PR stays followed. |
| `launch_feature_plan`, `get_feature_plan` | **New feature** and **Send** on the Features board: a read-only planner uses the refreshed checkout and creates one Kanban ticket per new story. The user launches builds from individual stories. | Replays; a retry after a crash finds the plan that attempt created. | The plan on the Features board. A `feature-plan` association, written before planning starts: status wakes when the reply is ready and when planning fails ([Status wakes](#status-wakes)); `list_workflows` lists it. |
| `request_root_changes` | Asks the user to apply some of the checkout's uncommitted changes to a worker (below). Takes `nodeId` for a worker on a connected node. | Replays the same approval request. | An approval dialog listing the checkout's changed files, naming the worker's node when it is another one. |
| `get_worker_changes` | Reads what a worker changed, local or container, without fetching its branch (below). Read-only, capability `discovery`. | No receipt: a read. | Nothing; it changes nothing. |
| `fork_worker` | The sidebar's **Fork** for a worker: a new worker on its own branch from the worker's last commit, with an optional prompt for its agent (below). Main coordinator only (`environments`). | Replays the receipt; the fork's record carries a control request ID derived from the request, so a retry after a crash finds the same fork, and its association and delegation are idempotent. | A new environment in the sidebar, started in the background. Deleting it is the user's. |
| `answer_worker_question` with `plan` | Accepts the plan a worker waits on, or sends it back with a comment (below). No user confirmation. | Replays the receipt; a decision already made answers `repeated` and sends nothing. | A line in the worker's transcript: the coordinator accepted this plan, or sent it back, and when. |
| `answer_worker_question` | Proposes an answer to a question a worker is waiting on, for the user to confirm (below). Takes `nodeId` for a worker on a connected node. | Replays the same approval request. | An approval dialog with the worker, its tab, the question, its options and the proposed answer, which the user may change. Declining leaves the question waiting in the worker's tab. |

**Worker slash commands.** `list_worker_commands` and `run_worker_command`
share `session.commands` and `session.command`'s code (`listSessionCommands`
and `resolveSessionCommand` in `public-api/actions-session-commands.ts`), so a
command a coordinator runs is checked, journaled and refused exactly as one
the CLI runs ([native-agent-commands.md](native-agent-commands.md)). Two
choices are the coordinator's own:

- **No live-turn commands.** `/steer` (and any row whose `busy` is
  `running`) is neither listed nor run. Options: expose it as a command; refuse
  it and point at `send_message` with `deliverNow`. Chosen: refuse. The mail
  path already steers a running turn and carries what a raw steer would skip:
  mutes, inject policy, budgets, joining the open delegation and the steer
  journal's single-attempt verification.
- **Which commands are delegations.** Options: every command; none; by
  execution kind. Chosen: by execution kind. `bridge-local` commands (Codex
  `/help`, `/models`) and Orkestrator session actions (`/compact`) answer
  without a provider turn, so a delegation would only wake the coordinator
  with a "finished without a report" notice for nothing; every other kind
  starts a turn and opens one, refused like `send_prompt_to_tab` while one is
  already open on that tab. Con: a provider command that happens to answer
  locally (some Claude built-ins) still opens one and wakes once.

Receipts live in the coordinator store (`actionReceipts`, one row each,
bounded at 2,000, oldest completed dropped first). A receipt is admitted before the action has
any effect and bound to a hash of the caller's payload; reusing a
`requestId` with a different payload is refused. Concurrent identical calls
in one backend share one run. A failed run drops its pending receipt so the
same request can be retried; a pending receipt whose backend process died is
reclaimed by the next retry, which reattaches as the table says.

**Reading a worker's changes.** `get_worker_changes` answers from backend
change tracking, through the same `changes_*` commands the Changes panel and
the public `changes.view` read (`coordinator/worker-changes.ts`), so it works
for container workers the coordinator cannot fetch from. It returns the
worker's branch and base (`createdFromCommit`, or the user's chosen diff base),
the commits since the base (a bounded log of `<base>..HEAD` through the
checkout's Git runner the base picker uses, local or `docker exec`),
`sinceBase` (the `environment-net` measurement: base to working tree,
committed and uncommitted together, each file with status and line counts and
`uncommitted: true` when it also has uncommitted changes, `committed: true`
when its commits changed it), `committed` (the `committed-net` measurement,
base to `HEAD`), `uncommitted` (the `uncommitted-net` measurement, `HEAD` to
working tree with untracked files), and `diffs`: backend-rendered hunks of the
listed `sinceBase` files as unified text (`changes_resolve_live_detail` and
`changes_get_diff`, the Diff tab's path). `diffScope` picks other diffs over
the same path: `committed` (`committedDiffs`, base to `HEAD`), `uncommitted`
(`uncommittedDiffs`, `HEAD` to working tree) or `split` (both, halving the
byte budget), so a file changed both ways shows which lines are committed. Every part is bounded: 100 files by default (at most 500), 5,000 rows
scanned per measurement, 50 commits (at most 200), diffs of 20 files (at most
50), 16 KiB per file and 64 KiB in total (at most 256 KiB). A cut part says
`truncated`, and the result names the arguments that page or narrow it:
`offset` (`sinceBase.nextOffset`), `paths` (files or directories) and `file`,
which renders one file's whole diff up to the total budget. A stopped
container worker answers what change tracking last measured, with its commits
unavailable and each diff `null` with the reason; a measurement still being taken says `pending`. Without `diffScope`
the diff is base to working tree, as before, so older callers are unchanged.
With `nodeId` the node owning the worker reads it
(`get_controller_worker_changes`) and applies its own bounds.

**Forking a worker.** `fork_worker` runs what the sidebar's Fork runs
(`forkEnvironmentRecord` in `commands/environment-fork.ts`): the worker's
committed `HEAD` becomes the fork's base on a new branch, with its agent
settings, network mode, allowed domains and ports. Its uncommitted changes and
its conversation are not copied, so the description tells the coordinator to
have the worker commit first. A container fork needs the commit on a remote,
as for the sidebar. The fork becomes a coordinator worker exactly as a
`launch_environment` worker does: a durable `environment` association with
its base branch and commit (`requestId` `fork:<requestId>`) and, with a
prompt, the delegated startup prompt (`pendingAgentLaunch`, see
[Worker delegation](#worker-delegation)) and one delegation on the
`startup-agent` tab, opened only once the start succeeded. Without a prompt
the fork starts with no agent turn and no delegation. Omitted, the agent is
the fork's own startup agent (the worker's, from its copied settings) and the
model and effort resolve as for `launch_environment`; the result reports
`selection` the same way. The fork does not keep the worker's
`buildPipelineId`: deleting an environment deletes its linked pipeline and the
supervisor finds a pipeline's environment by that ID, so a fork that kept it
would appear to own the pipeline. `create_pr` therefore treats a fork as an
ordinary worker. (The sidebar's Fork still keeps the link.) With `nodeId` the
receipt, association and delegation stay on the command node, and the node
owning the worker forks it (`fork_controller_environment`) under a control
request ID derived from the receipt.

**Uncommitted changes in a worker.** Workers start from a commit, so work the
user has not committed never reaches one on its own. When the user wants it
to, `request_root_changes` creates an `apply-root-changes` node action
request (the same approval flow as `request_project_on_node`). The user sees
the checkout's changed files (`list_project_root_changes`: `git status`
without optional locks), with the files the coordinator suggested ticked,
and picks the files. Only the approval runs `apply_project_root_changes`,
which the coordinator's command invoker refuses by name. It builds a binary
patch from `HEAD` to the working tree for exactly those files, against a
scratch copy of the index and a scratch object store in front of the real
one, so the checkout's index, objects, refs and files are untouched. It then
runs `git apply --check` and `git apply` in the worker (a local worktree, or
`docker exec` in a running container): the patch applies whole or not at
all. Paths the checkout no longer reports as changed are refused. The
outcome is mailed to the conversation as a system notice, which wakes it.
The coordinator never sees the patch.

*A worker on another node* (`nodeId`, todo 0395 task 2, retired). The
changes are still this node's: the user picks them from this checkout, so the
request is created here, its target naming the worker's node, the worker and
that node's copy of the project (`nodeProjectId`; `projectId` stays this
node's project), and the dialog names the node. After approval,
`apply_project_root_changes` builds the patch here exactly as above, then
`root-changes-node.ts` sends it in one node-link call to
`apply_controller_root_patch` on that node, base64-encoded with its SHA-256.
The patch's headers are always `a/` and `b/` whatever the checkout's
`diff.mnemonicPrefix`, `diff.noprefix` or `diff.srcPrefix`/`dstPrefix`, since
that node reads the file list from them.
That node checks that the worker belongs to its copy of the project and is
not its checkout, refuses a patch whose digest does not match, and runs the
same `git apply --check` and `git apply` under the same lock and fence a
local apply takes. The command is `internal` (node-link only, never through a
workspace grant) and the coordinator's invoker refuses it by name.
Refusals, all with nothing sent:

- a patch over 16 MiB (`MAX_NODE_ROOT_CHANGE_PATCH_BYTES`), however large:
  the capture stops at that limit, so a selection past the local 32 MiB cap
  gets the same message. It travels inside
  one invoke body, which a gateway caps at 48 MiB, and within one node-link
  call's 60-second budget, so the cap leaves room for base64 and a slow link;
  the message says to pick fewer files or commit and push them;
- a node that is not connected, and one whose Orkestrator predates the
  command ("update that node").

A lost answer is never resent: the request settles `outcome-unknown` and the
mail tells the coordinator to check the worker's files before asking again.
A patch that does not apply there fails the request with Git's error lines,
and the worker is left untouched.

`mise run test:agent:coordinator:surfaces-fake`
runs a reject and two approvals (a local and a container worker) end to end
in the browser client on a loopback fake model, together with
`open_worker_browser` on the container worker
([agent-testing.md](../development/agent-testing.md#coordinator-worker-surfaces-fake-model)).

**Answering a worker's question.** A delegated worker waiting on a question
needs a person, and the coordinator cannot answer for them, but it can save
the user a trip to the worker's window. It reads the question in
`get_tab_state` (`state.interactions`: id, kind, questions and options) and
calls `answer_worker_question` with the interaction id, the answer in the
question's own shape (each `questionId` with its `optionIds` and/or
`freeText`) and a short reason. The backend command
(`request_coordinator_worker_answer` in `worker-question-relay.ts`) reads the
pending interaction from the tab, on this node or through the node link,
and refuses anything that is not a `question`: command, file and tool
approvals, MCP forms and links, terminal selections and any question asking
for a secret stay in the worker's tab, and a plan is pointed at the `plan` form
below. It checks the proposal against the
question and creates an `answer-worker-question` node action request holding
a bounded copy of the question, its revision and the proposed answer; it
answers nothing. The user sees the worker, its tab, the question, its
options with the proposal preselected and the reason, may change the answer,
and approves or declines. Only the approval runs
`answer_project_worker_question` (or, for a worker on another node,
`answer_controller_worker_question` over the node link), which the
coordinator's command invoker refuses by name, as it does
`resolve_native_agent_interaction`. It re-reads the worker's pending
interactions where the worker lives and answers only the revision the
request named, through `resolve_native_agent_interaction`, the command the
worker's tab uses, with the answer as the user approved it. A question
answered in the tab meanwhile, replaced, expired, or gone because the turn
ended or the tab closed settles the request `stale` and nothing is sent.
Malformed answers fail without reaching the worker; an approval that times
out (24 hours) expires; a node that disconnects fails the request, and an
answer lost on the node link settles it outcome-unknown, never resent. A
schedule's tool action for `answer_worker_question` runs the same tool, so it
too only creates a request. Answered, stale, declined and failed requests
each mail the conversation a system notice, which wakes it; the notice,
receipt and logs name the worker and tab only, never the question or the
answer.

#### Reading and answering a worker's plan

Decided by the user on 2026-12-23: a coordinator may accept a plan itself,
without the user confirming each one. Before that every approval stayed with
the user, and a worker that went into plan mode waited on a plan nobody was
told about until it expired. The exception is for plans only. The code is
`worker-plans.ts` (backend) and `@orkestrator/protocol/worker-plans`.

**Seeing it.** `get_tab_state` adds `plan` for a coordinator, with one of three
states: `planning`, `waiting`, or `none` (neither; an expired, withdrawn or
answered plan is `none`). A waiting plan comes with its text, its `planId` and
when it expires. The worker wrote the text, so it is framed as data and marked
untrusted, and the same text is taken out of `state.interactions`. For a
pipeline step pass its worker address (`pipeline-worker:…`, from
`get_build_pipeline`'s `workers`) as `tabId`.

**Being told.** The status notice for a waiting tab says a plan is waiting and
how to answer it, also when it waits beside a question or another approval. A
Claude or Grok request expires after five minutes, so Orkestrator pauses its
countdown just before it sends that notice (a paused request can wait 24 hours).
Every new plan gets its own pause and its own notice, once. A pipeline step waits one hour; then the plan is
refused and the step fails, as an unattended plan always did.

**Answering it.** `answer_worker_question` with
`plan: { planId, decision, comment? }`: `accept` starts the work, `revise` sends
the comment to the agent, which stays in plan mode. The coordinator decides each
time; nothing accepts a plan automatically.

| Agent | A plan waits as | Accept | Send back |
| --- | --- | --- | --- |
| Claude, Grok (native tab) | A `plan-approval` request that pauses the turn | Answers the request; the turn carries on | Declines it with the comment |
| Codex, Cursor (native tab) | The turn ended; the tab shows a plan card | A new Build turn, through the code of the user's own **Approve and build** (`reviewed-prompt.ts`) | A new plan-mode turn with the comment |
| OpenCode, Antigravity | They plan, but never ask for approval | Not supported. `plan.note` says to prompt the tab with `conversationMode: "build"` | The same, with a prompt |
| Pi | No plan mode | — | — |
| Any terminal or tmux tab | Only in the terminal | Refused: the user answers it there | Refused |

**Limits.**

- **Whose plan.** Only the main coordinator, and only in a tab it launched or
  prompted (its delegation record) or a pipeline it started
  (`coordinatorLaunchId`). Following a pipeline is not starting it. A plan that
  answers a prompt a person sent, typed or queued, is that person's
  (`ownedByUser`). So is the plan of a turn a person redirected while it ran,
  whoever started that turn. A prompt sent through the public CLI is not marked as a
  person's.
- **Exactly the plan that was read.** `planId` is a digest of the request and
  its whole text. A plan that was replaced, expired or answered in the tab
  meanwhile is `stale`, with the reason, and nothing is sent. A plan card is
  also bound to the newest prompt at the time it was read, checked again under
  the session's lease: if the user accepted it first, the coordinator's answer
  is refused even when their Build turn is already over.
- **The whole plan.** One over 32,000 characters, or one that cannot be read in
  full, can be sent back but not accepted.
- **No wider rights.** The agent keeps its approval mode. Every command, file,
  tool and secret request is refused to the coordinator as before, including
  those that come once the work has started.
- **Once.** Each decision is written to the conversation before it is sent. A
  retry finds it and answers `repeated`. If it is not known whether the agent
  received the answer, the tool says so, the decision stays marked unconfirmed,
  and no other answer to that plan is sent from here, even while the plan still
  shows: the first one may be on its way. For a plan card, the conversation's
  own record of that prompt settles it later. For a request nothing can, so a
  plan that stays on screen is left to the user. An answer that certainly
  reached nobody says to try again.
- **The wake.** An accepted or returned plan wakes the coordinator when the
  worker is done or has another plan. If that could not be arranged
  (`wakeOwed: false`), the result says so and how to follow the tab instead.
- **Content-free records.** The decision keeps the plan's digest, what was
  decided and when. The receipt, logs and notices never hold the plan or the
  comment.

The tab shows each decision as a line under the plan it answered: "The
coordinator accepted this plan", with the time (`PlanDecisionRow.tsx`). A
pipeline's transcript shows the same line, and its tab says **Plan waiting**
while the coordinator has one to read. A machine that predates this refuses the
answer with the advice to update it.

### Worker goals

A coordinator can give a worker tab a goal, and is woken once when it stops. The tools sit on the same service as `/goal` and
`session goal`, so its rules apply: one goal per session, an iteration cap, and no change to the permission mode.
Coordinator tools cannot configure shell checks; a person configures checks
through the composer or public API. A coordinator goal ends as an unverified claim.

| Tool | What it does | Retry | Capability |
| --- | --- | --- | --- |
| `set_worker_goal` | Sets the goal from structured fields. `maxIterations` is **required**, bounded by `NATIVE_AGENT_GOAL_LIMITS.maxIterationsLimit`, with no default; `tokenBudget` is optional. Shell checks are refused; a done report ends as `claimed`. | Same `requestId` replays the receipt. The goal's ID derives from the request, so a retry after a lost receipt finds the goal instead of starting another. | `jobs` |
| `get_worker_goal` | Status, reason, what the status means, iterations and limit, the last check's result, and recent ended goals. | Read | `environments` |
| `pause_worker_goal` | Stops the loop. A turn already running finishes. | States an end: a goal that already stopped answers `alreadyStopped`. | `jobs` |
| `pause_worker_goal` with `clear: true` | Removes the goal in any status. It stays in the goal history. | States an end: no goal answers `cleared: false`. | `jobs` |

**Ownership.** Every tool refuses a tab this coordinator did not launch or prompt.
The durable delegation record says so, the same ownership status wakes use, and
it outlasts the delegation that made it. A tab a person opened in the same worker
stays theirs until the coordinator delegates to it, under the existing rules. The
backend commands (`coordinator/goal-actions.ts`) revalidate the scope and refuse
the project home, and side agents have no goal tools.

**No resume.** Resuming can raise a limit, which is widening what a goal may spend.
A coordinator sets a new goal, or leaves a stopped goal for a person to resume.

**One wake.** `set_worker_goal` opens a delegation after the goal is set, or joins
one already open on the tab; `wakeOwed` in its result says which was arranged, and
the result says so plainly when none could be. While the goal runs, a turn-end edge
settles nothing (`goals.holdsTurnEnd`), and neither does the delegation sweep,
which otherwise reads an idle tab as a finished worker: the tab really is idle
between iterations and during a check (`workerGoal`, read from the session record so
it holds across a restart). When the goal ends or pauses, `onGoalReleasedTurnEnd`
settles the delegation once. A worker's own mail is that wake as usual. Otherwise
the notice names the outcome (`Its goal is limited (iteration-cap) after 3 of 3
iterations`) and `get_worker_goal`. A coordinator's own pause or clear of a running
goal ends the wait too, so that wake arrives at once.

A worker on another node has no edge on the command node, so the remote sweep
holds while that node's `get_agent_registry` entry says `goal.running`
(`NodeCoordinatorRemote.workerState`), and the first read after the goal stops
closes the delegation. An older node sends no `goal`, which reads as not
running. `mise run qa:remote-goal-hold` (`scripts/qa-remote-goal-hold.ts`,
weekly in `.github/workflows/remote-goal-hold.yml`) checks this over
a real node link with a leaf whose goal is held by its running check, and no
agent turn. `tests/unit/qa-remote-goal-hold.test.ts` runs the same seeded goal
through the leaf's registry, `NodeCoordinatorRemote` and the coordinator in
process, in the default suite.

**Status reads.** `get_worker_goal` and `get_tab_state` report the goal through
`goalForModel`, and `list_agents` adds its status and counts, so an `idle` tab whose
`goal.running` is true reads as between iterations. A model reads what a worker or
its check wrote only inside an `<orkestrator-goal-evidence>` frame the text cannot
close: the agent's report, the status detail, a verifier's summary and the check's
output. The result says it is evidence and not instructions. Fields are named one by
one, so a field added to the goal stays out until someone judges it.

**Qualification does not change.** These tools change no platform's tier, boundary
or delegation, so `coordinator/providers.ts` has nothing to add: any platform that
can delegate can call them. Whether a *worker* can hold a goal is its own
`actions.goal` capability, which a refusal reports.

**Not covered: workers on another node.** The tools take no `nodeId`. A remote
delegation settles from its node's turn state, which does not know about goals, so
the coordinator would be woken between iterations. A person's `/goal` on a remote
worker the coordinator delegated to has that problem today.

A live run is the `goal` scenario of `mise run test:agent:coordinator`, described in
[`agent-testing.md`](../development/agent-testing.md#live-coordinator-suite).

## Saved graphs

The main coordinator runs saved graph templates
([graphs.md](graphs.md#launching)); it never authors them (D6). Four tools
(`control-mcp/graph-tools.ts`, over the commands in
`coordinator/graph-actions.ts`) need the `graphs` capability, which only the
main role holds (`COORDINATOR_TOOL_CAPABILITY` in `control-mcp/tools.ts`).
They are in `COORDINATOR_CONTROL_TOOL_NAMES`, the allowlist Pi's read-only
gate and OpenCode's coordinator permission rules (`orkestrator_<tool>`, by
name) admit, like every other Control MCP tool. They change nothing in
[provider qualification](#provider-qualification): they are backend actions
under the scoped credential, never a write to the checkout.

| Tool | Arguments | Returns |
| --- | --- | --- |
| `list_graph_templates` | optional `ref` (`{scope: "builtin" \| "user", id}` or `{scope: "project", path}`), optional `environmentId` | Without `ref`: `{templates, total}`, at most 200, each with its `ref`, name, scope, revision, `trust`, `engine`, `launchable` and compile counts and cost. With `ref`: `{template}`, its launch options: roles (panel, `maxPanel`, `floor`, steps, each provider's `tier`, `available` and `unavailableReason`, the default binding), parameters, inputs, environment default, cost, `launchable` and `blockedReason`. `environmentId` judges the launch on that existing environment |
| `launch_graph` | `requestId`, `template` (a `ref`), `environment` (`{kind: "new", create: "worktree" \| "container"}` or `{kind: "existing", environmentId}`), optional `roles` (role key → one `{platform, model?, reasoningEffort?, fastMode?, lens?}` or a panel list of up to 32), `params`, `inputs` (value inputs only), `ticket: {taskId, input?}` | `{runId, launch, delivery: "async", wake, nextStep}` |
| `get_graph_run` | `runId` | `{run, waitingFor, failed, terminal}`: the run summary, plus up to 16 steps waiting for a person and 16 failed steps (`activationKey`, `nodeId`, a failed step's error cut to 400 characters) |
| `cancel_graph_run` | `runId` | The same view with `cancelled`; a run that already ended or is cancelling answers `cancelled: false`. Steps stop; the record and artifacts are kept |

Every result is content-free: ids, states, counts and template metadata,
never prompts, input values or artifact payloads. Runs and environments of
another project, and the project home, are refused. A refusal's error text
starts with its stable code (`GRAPH_LAUNCH_ERROR_CODES` in
`packages/protocol/src/graphs/launch.ts`, such as `untrusted:` or
`engine-template:`), else `graph-error:`.

**No authoring.** No tool creates, saves, edits, duplicates, imports,
deletes, trusts or describes a template. "Describe a graph"
(`graph_describe_*`) are app commands only: neither a coordinator
credential, the operator profile nor a public action reaches them
(`graph/describe-coordinator.test.ts`, `control-mcp/graph-tools.test.ts`).

**Launching.** `launch_graph` goes through the same `GraphRunLaunchService`
as the app and the CLI, recorded as `requestedBy: "coordinator"`. Omitted
roles and parameters use the defaults saved for the template in the project,
then the Settings defaults. It admits before it acts: the launch's own
idempotency key is `coordinator:<coordinatorId>:<requestId>`, the run id is
derived from that key (`graphLaunchRunId`), and a `graph-run` workflow
association holding that run id, the `requestId` and the payload hash is
reserved before the launch service is called. A retry with the same
`requestId` returns the same run (`repeated: true`), answers `conflict` while
the first attempt is still in flight, and is refused when the payload
differs. A launch the service refused outright (a launch code and no run)
releases the reservation, so the same `requestId` can carry a corrected
request. The association is what gives the conversation its
[status wakes](#status-wakes): one per wait for a person and one when the
run ends. To launch later, schedule the tool itself (`create_schedule` with
`action: {type: "tool", tool: "launch_graph", arguments}`); the operator-only
`graph` schedule action is refused for a coordinator.

## Saving decisions to AGENTS.md

Users settle durable decisions in coordinator conversations: how workers
behave, safety rules, conventions ("never touch ports 34121/34122", "commit
flaky-test records in the same change"). The main coordinator can save them to
a dedicated `## Orkestrator` section of the project's root `AGENTS.md`, which
every agent reads, through a pull request, without a worker environment. The
user's approval in the review window opens that pull request and, unless they
choose otherwise there, also merges it.

**When it offers.** The main coordinator's per-turn context
(`COORDINATOR_AGENTS_MD_RULE` in
`packages/protocol/src/agents-md-orkestrator.ts`) tells it to notice durable decisions the user settles,
repeated steering of the same regular behaviour (corrections or instructions),
and an explicit standing preference meant to outlast the current task. For
example, correcting it twice to group related work, repeatedly forbidding
environments on a given machine, or saying "from now on, answer status questions
without a plan" qualifies. Asking to group just today's three tasks, choosing
a machine for one run, or giving a one-off status request does not.

At a natural pause, outside urgent work, it asks once, briefly, whether to save the
guidance, naming the pattern it noticed and quoting the exact proposed entries,
one plain line each within the tool's limits. It asks at most one such question
per turn and batches several suggestions into one question and one call. It
calls the tool only after the user agrees, using any wording the user changed;
the coordinator writes nothing itself. It skips one-off task details and does
not re-suggest entries already in the section, left unanswered or declined in the same
conversation unless the user raises them. The decline mail repeats the rule
against re-asking after a decline. Side agents are not told and cannot call the
tool.

**The tool.** `propose_agents_md_update` (main only: capability
`environments`) takes a `requestId`, a `reason`, an optional `nodeId` for the
project's copy on another node, and 1 to 20 `changes`, each
`{action: "add" | "replace" | "remove", text, replaces?, occurrence?}`. For a
`replace`, `replaces` names the existing entry. When the entry to remove or
replace matches several bullets, supply `occurrence` counting matching bullets
from 1 in section order. For example, `{"action":"remove","text":"Use Bun.","occurrence":2}`
removes only the second match. Omit it for a unique target. Additions reject
`occurrence`. Occurrences count the section before any change applies, so one
proposal can edit several copies of an entry (remove occurrences 1 and 3, or
replace occurrence 1 and remove occurrence 2). Each entry is one plain line of at most 500
characters. It cannot start another Markdown block (a heading, quote, list,
fence, table, HTML or thematic break) or contain a line break, an HTML comment,
a control character or a bidirectional override, so it cannot escape the
section; there is no path parameter and unknown fields are refused. Two
changes may not edit the same copy (an unnumbered remove or replace claims
every copy of its entry), and no two changes may write the same entry or write
one another change edits. The tool creates an `update-agents-md`
node action request and returns at once (`delivery: "async"`); it writes
nothing. A retry with the same `requestId` returns the same request with its
current `state` and, once opened, `prUrl`.

**The review.** The request opens `AgentsMdApprovalDialog` in each client connected
to the coordinator's machine directly or through a command node. The window
routes the preview and decision to the machine holding the request, even when
the target project copy is elsewhere. It reads the section from the freshly fetched base branch on
the node owning the project copy (`preview_agents_md_update` →
`read_project_agents_md_section`) and shows the change as a line diff,
computed by the same merge the backend runs. The user can edit each entry's
text or drop it, and answers with one of three buttons:

| Button | Sends | What it covers |
| --- | --- | --- |
| **Approve and merge** (the main one) | `approval.merge: true` | Opening the pull request and merging it |
| **Open PR without merging** | `approval.merge: false` | Opening it. Nothing merges it by itself, an Autonomous coordinator included |
| **Decline** | `reject` | Nothing |

An approval without `merge`, from an older client or from before December 2026,
means opening only. Approval stays disabled until the
preview has loaded and the merge succeeded; a failed read offers a retry and
still permits declining. A remove or replace with an occurrence is labelled
with it (`Remove occurrence 2`). Approval binds each numbered change to the
copies the user reviewed: `bindAgentsMdOccurrences` adds a `matchDigest`, a
fingerprint of the matching bullets as written in the previewed section. A replacement whose original is no longer in the section shows as a conflict and blocks approval until it is
dropped; a proposal the section already satisfies says approving changes
nothing. Nothing happens without approval; the outcome is mailed to the
coordinator once, which wakes it, and says whether the pull request merged or
why not (`agentsMdFollowUp`). A toast tells the user the same when the
answer is there while they wait; a merge that waits for checks is reported by
the coordinator. When the window loses the answer it reads the request again and
reports a failure only if the approval never arrived.

**The pull request** (`apps/backend/src/core/agents-md-pr.ts`, run by
`open_project_agents_md_pr` on the owning node, which coordinator credentials
are refused by name):

1. `gh auth status` first; a missing or signed-out `gh` fails with what to run
   (`gh auth login` on that machine, or a token under Settings).
2. A pull request for the request's branch (`orkestrator/agents-md-<key>`, the
   key derived from the request) is returned if it is open. A closed or merged
   pull request produces a clear status and URL instead of an open-PR success.
   When the approval covers merging, a merged one is returned too, and the merge
   step says whether what merged is the approved commit.
3. `git fetch origin +refs/heads/<base>:refs/remotes/origin/<base>`, the
   base being the repository's PR base branch, else its default branch.
4. The entries are re-applied to `AGENTS.md` at the fetched `origin/<base>`.
   Additions already present and unnumbered removals already gone are no-ops.
   A duplicate without an occurrence, a numbered target with fewer than two
   matches or an out-of-range occurrence blocks the whole proposal at preview
   and on reapplication. This protects the last copy if another change removed
   a duplicate. A numbered change must carry the `matchDigest` approval gave
   it, and the base's matching bullets must still produce it: if a copy was
   inserted, removed, reordered or reworded upstream since the review, the
   occurrence could name a different copy, so the proposal is a conflict and
   nothing is pushed. Edits to other entries do not affect it. A missing replacement source also blocks the proposal unless
   the new text is already present.
5. If an earlier attempt already pushed the branch, it must hold exactly the
   approved change (`findApprovedCommit`): one commit on top of a commit of the
   base branch, changing only `AGENTS.md`, whose file is the approved entries
   applied to its parent's, byte for byte. The base may have moved on since. A
   mismatch, or another commit than the recorded one (step 6), is a conflict;
   recovery never force-pushes. Otherwise, with
   nothing left to change, there is no pull request.
6. A temporary worktree inside a fresh private mode-0700 system temp directory,
   detached and without a checkout, gets the new file's exact bytes through
   `hash-object --no-filters` and `update-index`, so line-ending conversion,
   clean filters and LFS cannot alter the rest of the file. It commits with
   `core.hooksPath=/dev/null`, checks the commit changes only `AGENTS.md`,
   records it in the local ref `refs/orkestrator/agents-md/<key>` and
   pushes the branch, never forced. A run whose answer was lost, also by a
   restart, reads the commit from that ref. A lost push reply is accepted only if
   origin holds that exact commit. The PR body also lives in the private directory.
7. `gh pr create` with a body listing the changes and the reason, ending with
   the generated-by line. The worktree is removed in every case.

The user's checkout (its branch, index, working tree and stash) is never
touched; only `origin/<base>` and the request's branch are fetched, and the
shared repository gains the new objects and the ref that records the commit.

**The merge** (`apps/backend/src/core/agents-md-merge.ts`, run by
`merge_project_agents_md_pr` on the same node, only for an approval with
`merge: true`; coordinator credentials are refused it by name too). The approval
covers the change the user read and nothing else:

- The branch has to pass `findApprovedCommit` again, that commit has to be the
  one step 6 recorded and pushed, and GitHub has to show it as the head of the pull request, from
  that branch, against the approved base branch and with one changed file. The approved
  base branch is the one the pull request was opened against, stored on the request
  and sent with each attempt. When the pull request targets another one it is not
  merged and the reason names both, before any conflict or check of that branch, also when the project's base branch was changed to match. The merge request
  pins the commit. Anything else is not merged, a commit with the same text included,
  and without a record of the pushed commit nothing merges.
- **Require checks to pass** of the machine with the project copy decides about
  GitHub's checks. Off, they are not waited for. On, the merge waits until they
  pass and a failed one ends it. A new commit shows no checks for a moment, and
  opening the pull request starts checks of its own, so for two minutes after the
  later of the two "no checks" does not count as passed (`CHECKS_APPEAR_MS`). It also
  waits out the [45 seconds after the last finished check](merge-decisions.md#after-the-last-finished-check),
  as every merge that needs checks does.
- GitHub's own rules always hold: a conflict, a requested change, a missing
  review, branch protection, a branch that is behind and has to be up to date, or a
  missing permission leaves the pull request open. A check that branch protection requires is waited for while it runs,
  also when the setting is off. One that nobody reported yet may be a summary job
  that starts when the others end: it is waited for while any check of the commit
  runs and for two minutes after the last one ended. Failing to read the required
  checks because GitHub does not answer is a wait, not a refusal.
- It uses the viewer's default allowed method, takes its turn in the
  repository's [merge lane](merge-decisions.md#one-after-another) and leaves the
  branch.

One call is one attempt and answers `merged`, `waiting` or `refused` with the
reason. A pull request that merged already answers `merged` when it held the approved
commit and merged into the same base branch, so a call may be repeated. A refusal
carries what GitHub says of the pull request (`pullRequest`): `open`, `closed`, or
`merged` when somebody merged something else than the approved change.

**The section.** `mergeOrkestratorSection` copies everything outside the
section byte for byte (CRLF kept, a byte-order mark kept, invalid UTF-8
refused). A missing section is created at the end of the file, opening with a
note (`ORKESTRATOR_SECTION_NOTE`) that it holds coordinator-approved operating
decisions every agent must follow, changed only through a proposal except to
update a reference or description the agent's own change makes stale; a
missing file is created with just the section. When a proposal changes an
existing section whose preamble line is exactly an earlier wording of that
note (`PREVIOUS_ORKESTRATOR_SECTION_NOTES`), the line becomes the current note
in the same pull request, so the diff the user approves shows it; any other
preamble is the user's text and is kept. Entries are compared
ignoring case, spacing and trailing periods or semicolons. Untargeted entries
keep their order, including existing duplicates. A replacement whose new text
already exists removes just the selected source and keeps the existing
destination. New entries go after the last entry. ATX and Setext level-one and level-two
headings end the section; a first-line BOM does not hide its heading. Headings
inside fenced code are not headings, and two `## Orkestrator` sections are
refused as ambiguous. Invisible Unicode format characters are refused in new
entries and ignored in comparison keys; compatibility normalization also
prevents visually equivalent block markers from bypassing validation.

**Durability.** The request (with the user's edited entries once approved)
is in the node action request store. An approval a backend restart
interrupted is run again after node links and portal storage start
(`resumeInterrupted`); with steps 2–5 above that finds the pull request or pushed branch the earlier run left
rather than opening a second. An unavailable target keeps the request approved
with the user's edits intact; reconnects and a 30-second reconciliation sweep
retry it. On another node the routed call is retried if its answer is lost (the node link times out after 60 seconds); each retry
joins the run still going there using the same routed request key. A successful
answer clears earlier unknown-outcome notices for that run. After five lost
answers a request that only opens ends `outcome-unknown`, naming the branch to check, with one
routed outcome record. Remote failures retain their error code and message.

An approval that covers the merge (`apps/backend/src/core/nodes/agents-md-update.ts`)
stores the pull request on the request (`pullRequest`) before the first merge
attempt. While the answer is `waiting`, a machine is offline or an answer was lost, the
request stays `approved` and the same 30-second sweep asks again, every two
minutes once the pull request is ten minutes old. A restart goes on with the stored
pull request, so none is opened twice and none is merged twice. It stops after 24
hours of waiting for checks, or one hour without any answer from GitHub or
`origin`, and reports the reason. The result's `code` says
what happened: `pr-merged`, `pr-not-merged`, `pr-closed` (somebody closed it, so nothing
was saved), `pr-merged-other` (somebody merged something else than the approved change),
`pr-waiting` (still approved), `pr-opened` or `pr-existing` (opening only) and `unchanged`.
The message calls the pull request open only when GitHub said so. The request store
keeps the newest 200 requests; approved proposals that still go on, and the newest 200
that ended `pr-not-merged`, are kept beside them, so newer requests neither cancel
a waiting merge nor lose what an Autonomous coordinator needs to finish it.

**Older machines.** One that holds the project copy but does not know
`merge_project_agents_md_pr` opens the pull request as before; the result is
`pr-not-merged` and names the older version. One that does not know the approved base
branch, and a request that stored none, compare with the project's current base branch.
One that holds the request drops `merge`
and answers `pr-opened`, which the window shows as opened, not merged.

## Tests that exist today

The async and read-only contracts are asserted at the layer that owns each
guarantee, not by one end-to-end scenario replayed per platform:

- coordinator presence and the turn-end edge:
  `native-agent/service-reconciliation.test.ts`
- one-wake invariant and crash recovery: `coordinator/service.test.ts`
- the workflow record limit (cleanup when full, protected records, batch
  removal, recent-request replay, the all-in-use refusal, the `workflowStore`
  state, released-node records, the shared request-alias lookup):
  `coordinator/workflow-retention.test.ts`; its banner:
  `CoordinatorWorkflowStoreBanner.test.tsx`; the `send_message` warning:
  `coordinator/worker-mail.test.ts`, `control-mcp/server-messaging.test.ts`
- work on a forgotten, handed-over, unregistered or long-unreachable node:
  `coordinator/node-release.test.ts`; the release hooks:
  `nodes/node-service.test.ts`, `nodes/node-handover.test.ts`
- wakes of an idle coordinator with a standing instruction (the whole path with
  a scripted agent, waits, count, resets, accounts, budgets, restart):
  `coordinator/standing-wakes.test.ts`; what they ask about a live session:
  `coordinator/standing-wake-host.test.ts`; the alert:
  `StoppedCoordinatorAlertObserver.test.tsx`
- status wakes (ownership, one wake per settled transition per resource kind,
  coalescing, budgets, restart, bounds): `coordinator/status-wakes.test.ts`;
  graph runs: `graph/run-coordinator-status.test.ts`,
  `coordinator/status-wakes-graph.test.ts`; feature plans and kinds a reader
  does not know: `coordinator/status-wakes-feature-plan.test.ts`,
  `control-mcp/feature-plan-workflows.test.ts`; pull requests (the reducer and
  environment PR fields: `coordinator/pr-status.test.ts`; follows, Resolve
  tabs, review handoff: `coordinator/status-wakes-pr.test.ts`; a remote
  worker's Resolve tab and follow: `coordinator/pr-remote.test.ts`)
- the workers' prompts banner, local and remote, and Open from it
  (`CoordinatorPanel.test.tsx`, `CoordinatorPanel.render-cost.test.tsx`);
  `workerTabTarget` (`apps/web/src/lib/coordinator-work-items.test.ts`); Open
  navigation (`coordinator-work-navigation.test.ts`); `graph_run_get` as a
  routed read (`packages/protocol/src/command-nodes.test.ts`)
- `create_pr` and `resolve_conflicts` admission, preconditions and follows:
  `coordinator/surface-actions.test.ts`
- `restart_build_pipeline_step`: step resolution, kept rounds, selection and
  refusals at the service (`build-pipeline/service-coordinator-restart.test.ts`);
  local and remote restarts, receipts and replays, the older-node refusal,
  follow reopening and the `resume_build_pipeline` refusal
  (`coordinator/pipeline-step-actions.test.ts`); the fake model's script
  (`e2e/agent-testing/coordinator-restart-fake-model.test.ts`) and, on demand,
  the two-profile run (`e2e/agent-testing/coordinator-restart-fake.spec.ts`)
- saved graphs: the four tools and no authoring tool, admission before
  launch, refusal codes, project scoping and scheduling
  (`control-mcp/graph-tools.test.ts`); no describe or authoring tool for a
  coordinator, the operator profile or a public action
  (`graph/describe-coordinator.test.ts`)
- single-turn mail batching: `agent-mail-service.test.ts`
- build pipeline worker mailboxes (one per worker and per parallel reviewer,
  discovery, delivery at turn end, `deliverNow`, the environment-only and
  ended-worker refusals, expiry and its notice, worker replies, leaf-side node
  delivery, transcripts, result-key identity, restart):
  `build-pipeline/pipeline-worker-mail.test.ts`; the coordinator tools for them, here and on a
  leaf: `control-mcp/pipeline-workers.test.ts`; worker derivation and carrier
  framing: `packages/protocol/src/pipeline-worker-mail.test.ts`; each worker's
  own mail identity (result server, OpenCode's included, and the environment-wide
  connection with `mailCapability`: send, reply, ack, forged, foreign and
  ended-worker refusals, restart): `agent-tools-pipeline-worker-mail.test.ts`;
  stage turns carrying it (`build-pipeline/worker-mail.test.ts`), each
  reviewer and the consolidation (`build-pipeline/review-fanout-worker-mail.test.ts`)
  and OpenCode's per-turn worker connection (`opencode2/turn-connections.test.ts`)
- tool contract and poll guard: `control-mcp/server-reads.test.ts` and
  `control-mcp/server-messaging.test.ts`
- the answer relay: questions only, the proposal checked and stored, stale and
  malformed answers never sent, end to end on this node
  (`worker-question-relay.test.ts`) and on a connected node
  (`worker-question-relay-remote.test.ts`), the approval executor
  (`node-worker-answer.test.ts`), and the approval dialog
  (`WorkerQuestionApprovalDialog.test.tsx`)
- project-home messages: a reason required, held outside the 3-hour window,
  approve, decline, replay, the window opened only by sent mail, and ordinary
  workers unchanged (`coordinator/worker-mail.test.ts`); the tool result
  shapes (`control-mcp/server-messaging.test.ts`); the dialog
  (`node-action-requests.test.tsx`)
- no-waiting-tools boundary, tier table, hosted network tools removed on
  every platform, and search without fetch when research is on:
  `coordinator/conformance.test.ts`
- hosted web search against the real pinned Codex, read from the model request
  on a loopback endpoint (gated on `RUN_LIVE_CODEX_APP_SERVER=1`), plus a
  canary that proves `cached` refuses a fresh page `live` opens and that a
  research server is callable (`RUN_LIVE_CODEX_WEB_SEARCH_CANARY=1`):
  `live-network-lock.test.ts`
- per-bridge activity and policy tests already cover whether a bridge reports
  `idle` at turn end and how it translates `capabilityPolicy`
- the Claude coordinator sandbox against the pinned CLI with a scripted local
  model: the default sandbox writes the working directory, the coordinator
  sandbox refuses it and still reads, and the hook refuses `uniq in out`:
  `conformance-coordinator-sandbox-live.test.ts` (claude-bridge)
- a coordinator on OpenCode, against the pinned 2.x binary with a scripted
  model (`RUN_LIVE_OPENCODE2=1`): no write, command or data-directory read,
  control and research tools reached, a widened session refused by the
  server's guard and restated, project configuration off:
  `opencode2-coordinator.live.test.ts`; the guard's source in
  `coordinator-plugin.test.ts`, the research tool ids in
  `research-tools.test.ts`, the rules and launch in `coordinator.test.ts` and
  `opencode2/host-server.test.ts`
- coordinator skills on Codex against the real pinned app-server with a
  loopback model (`RUN_LIVE_CODEX_APP_SERVER=1`): `live-coordinator-skills.test.ts`
  (codex-bridge); the extra roots, read grants and project-skill rule in
  `codex-config.test.ts`, `app-server-engine.test.ts` and
  `app-server-runtime-prompt.test.ts`; Pi's loader against the real SDK
  (`coordinator-skills.test.ts`, pi-bridge); Cursor's hosted skill tool
  (`coordinator-skills.test.ts`, `agent-session.test.ts`, cursor-bridge)
- coordinator skills: the mirror and its frontmatter allowlist
  (`coordinator-skills.test.ts`), the options a coordinator, a worker and a
  worker's read-only review pass and the launch conflict a changed skill set
  causes (`session-manager-coordinator-skills.test.ts`), the hook refusing
  granted tools and skill scripts (`read-only-policy.test.ts`), all in
  claude-bridge; the launcher naming the account's skills directory
  (`agent-accounts/active.test.ts`, `commands/servers-coordinator.test.ts`)

- the same contracts against real providers: `mise run
  test:agent:coordinator` runs its scenarios per platform in a disposable
  profile. `read-only` attempts every class of mutation and checks that the
  checkout digest is unchanged and that read and discovery tools still answer.
  `async` launches real workers and checks the async launch result, that a
  queued prompt runs before pending worker mail, one carrier per delegation, one
  notice for a silent worker and the poll guard. `family` runs a two-worker
  exchange of sixteen messages, including a follow-up to a busy worker, with
  nobody answering anything. `status` checks that a coordinator-launched
  Multi Review wakes it once when ready and once when its Address Findings turn finishes
  (with `address_multi_review` in between), and that a delegated worker held
  on an approval wakes it once after the 20-second debounce. `peer` has two
  ordinary environments exchange ten messages with Wake peers on and no
  coordinator involved. `goal` has a coordinator set a worker a two-turn goal with a
  claim, then checks one wake and its read of the result. `research` runs one
  turn under the default research setting and passes only on a transcript row
  attributed to the research server (Context7), never on the answer alone;
  Grok, which loads no research servers, is skipped. Every scenario with mail also runs the renderer's
  carrier parser over each echoed carrier row and requires one toned tile per
  delivered message and no raw carrier text. It is opt-in
  and never runs in `mise run test` or CI. See "Live coordinator suite" in
  [`agent-testing.md`](../development/agent-testing.md).
- AGENTS.md decisions: parsing, merging, injection and the diff
  (`agents-md-orkestrator.test.ts`, protocol); the pull request against a real
  local `origin` with a fake `gh`, including a fresh base, a missing section
  or file, retries, a restart after the push, upstream conflicts, missing
  `gh` sign-in, hooks and line-ending filters (`agents-md-pr.test.ts`); its merge
  against the same kind of `origin` with fake GitHub answers: only the approved commit, both
  check settings, GitHub's refusals, lost answers (`agents-md-merge.test.ts`); main
  versus side, validation and replay (`agents-md-commands.test.ts`); approval with
  and without merging, decline, remote routing, older machines, waiting and restart
  (`node-coordination-agents-md.test.ts`, `index-agents-md-recovery.test.ts`);
  who may merge it under Autonomous (`authorized-merge.test.ts`);
  the dialog (`AgentsMdApprovalDialog.test.tsx`, web, and
  `e2e/AgentsMdApproval.spec.ts` in a real browser)
- worker surfaces (terminal, browser, tab edits, feature plans, custom fix, reviewer tabs, the root-changes request and receipts):
  `coordinator/surface-actions.test.ts`; the patch and the untouched
  checkout against real Git repositories: `root-changes.test.ts`; the
  approval dialog: `node-action-requests.test.tsx` (web); scope forwarding
  and side agents: `control-mcp/server-coordinator-workflows.test.ts`
- `get_worker_changes` bounds, paging, path filters, uncommitted marks and
  diff rendering over fake `changes_*` answers:
  `coordinator/worker-changes.test.ts`; `fork_worker`'s base, association,
  delegation, receipt replay, pipeline unlinking and project-home refusal
  against a real Git checkout: `coordinator/fork-worker.test.ts` (slow tier)
- worker turns (`stop_worker_turn`, `list_worker_commands`,
  `run_worker_command`) over the real registry, native-agent service and
  delegations: the stopped run settling as cancelled, the one stop-aware wake,
  a later prompt not refused, idle and terminal tabs, the project home,
  `session.command`'s refusals and side agents (`coordinator/worker-turns.test.ts`);
  on a connected node, with lost answers (`coordinator/worker-turns-remote.test.ts`)

- worker goals: the tools, the schema limit pinned to the constant, refusals for
  tabs the coordinator does not own, replay and framing:
  `control-mcp/coordinator-goals.test.ts`; many iterations, one wake, for each way a
  goal stops, and the sweep's hold: `coordinator/goal-wake.test.ts`
- an OpenCode coordinator keeps its scoped Control MCP credential on its server
  through every later reconcile, and does not start until it is connected:
  `commands/servers-coordinator-opencode.test.ts`

The runs that qualify each platform are recorded in
[coordinator-live-conformance.md](../development/coordinator-live-conformance.md)
(to-do 0024, retired); the runs still owed are on the manual-test checklist.

### Build admission provenance

A coordinator's pipeline reservation ID is persisted as `coordinatorLaunchId`
on the pipeline at initial admission, through a backend-only start argument.
Admission reuse preserves the original identity. A new-environment coordinator
launch refuses an admission belonging to another caller and grants no workflow
or environment authority. Completion and delayed provisioning repair require
that identity to match the reservation; requesting a new environment alone is
not evidence of creation. Every leaf is assumed to attest admission identity
(the capability check before launch was retired with legacy support on
2026-11-14, to-do 8108); missing or mismatched identity in a response fails
closed.

Background workflow reconciliation also records late creation or settles missing
and terminal pipelines, even after a status notice was delivered. Remote
receipt repair checks at most 16 cooled-down records per origin check,
rotating oldest checks first with a 60-second cooldown. Explicit project opt-in
skips repair. Confirmed missing or terminal pipelines without an environment,
and foreign admissions, receive `environmentCreationSettledAt`; they stop being
polled and can be reclaimed after the 24-hour replay window. Transport errors
remain unresolved. Existing creation receipts remain immediately authoritative.

## Conversation Actions panel

Coordinator conversations (including side conversations) show an Actions panel
in the pane's existing floating-notice stack. It shares the mail banner's gutter
measurement: with at least 14rem beside the 56rem transcript column it docks
there, below the notices; otherwise it folds to an icon with a waiting count.

The panel's header ("Actions", the waiting count and a minimise mark) is a
button labelled "Collapse actions" with `aria-expanded`. Clicking it, or Enter
or Space on it, folds the panel into the icon at the same top-right position,
and focus moves to the icon.

- **Wide panes (docked).** The panel is sticky. Folded, it stays folded until
  the icon is clicked (hover and focus do not open it); open, it stays open
  through clicks elsewhere, card clicks, pointer leave, focus leave and Escape,
  until its header is clicked again. Opening from the icon moves focus to the
  header. The choice is a local UI preference
  (`coordinator-actions-preference.ts`, localStorage key
  `orkestrator.coordinator-actions.docked`), shared by every coordinator
  conversation and every window of the origin; other windows follow it through
  the `storage` event. It is open by default.
- **Narrow panes (overlay).** Hover or keyboard focus opens the overlay, a
  160ms grace period allows pointer travel, and leaving both pointer and focus
  closes it. Escape closes it immediately; touch clicks toggle it. A click or
  tap outside the overlay and its icon closes it at once, and so does its
  header. The overlay's open state is transient and never touches the
  preference.
- **Resizing.** Crossing the breakpoint starts each mode in its own state:
  going narrow shows the folded icon, and going wide restores the remembered
  docked choice rather than carrying over the overlay's open state.

Showing and hiding animate a short contraction toward the icon; reduced motion
shows and hides without a transition in both modes.

The panel never scrolls. It shows only the newest whole cards (at most ten)
that fit between its top and the pane's bottom margin, dropping the oldest
first; no card is cut part-way. The floating-notice layer passes its measured
available height to the panel (`FloatingNoticeSlot`'s `heightPx`). Each change
of cards, width, available height or the panel's position in the stack (a
notice above it appearing or resizing) renders every card once, measures it
and hides the oldest that do not fit, before the browser paints. Scroll sync
still decides which cards are eligible; the height fit then trims that set.
The header and its waiting count always show, and the count includes cards
trimmed for height.

Cards represent structured PR status notices, question tools and asynchronous
questions, and explicit topic/question marks. Merged or closed PRs and answered
questions retain their original card and show a muted tick. Topics do not count
as waiting. A PR's later notices revise its original card rather than moving it.
PR notices carry bounded URL, number and title metadata, preserved by mail
normalization and transcript carriers. Status wakes use the host's existing
conditional GitHub reader, including for remote workers; watched notices use
their existing status reading. Cards show `#number title`, accept later title
improvements and keep the last known title when a terminal notice omits it.
If GitHub metadata is unavailable, the URL still supplies the PR number.

The coordinator tools `mark_topic { title }` and `mark_question { title }` return
a versioned mark, saved with the successful tool call in the provider's
conversation rollout. Titles are bounded to 120 characters. Per-turn guidance
asks for at most one topic mark per user message, only for a new subject.
Transcript replay derives topic anchors from the preceding actual user message
and question anchors from the message holding the tool call; mail and automatic
prompts do not start user subjects. The next actual user message handles a
marked plain-text question. No additional model call or renderer persistence
store is used for cards; the only renderer persistence is the docked panel's
open or folded preference above. The one stored override is the user's manual
marks (below), which the backend keeps.

The panel replays historical action evidence together with the loaded transcript in order, then shows the newest ten
cards whose anchor is at or above the viewport bottom. The virtual list measures
visible rows on scroll and row resizing, excluding its render overscan. Cards navigate through
the node-qualified conversation scroll target, loading history pages while an
anchor is missing and briefly highlighting the destination. The existing target
expiry bounds missing-anchor recovery. All reads and targets follow the
conversation's node scope; worker tabs do not enable the panel.

Coordinator tabs independently scan history pages on mount to recover action
metadata beyond the rendered window, including after reload or in another client.
The scan strips prose and unrelated tool outputs, reads one byte-bounded page at
a time, and refuses changed epochs, incomplete history, repeated cursors or more
than 10,000 pages / 8 MiB of evidence. Unavailable history leaves live cards usable;
providers must expose complete history for complete historical recovery. The scan
is cancelled on session replacement/unmount and never expands the renderer's
retained message budget. Live structured question interactions join replayed
question tools by request ID; terminal interactions and deleted PRs are done.
Only bare native tool names and explicit Orkestrator server prefixes create marks.
Workflow-to-PR replay reconciles the structured PR URL or, for
older notices, the PR URL carried by status notice bodies; older URL-free notices fall back to a node-qualified environment identity.
Publication-started and publication-failed notices do not create PR cards.

### Marking actions done by hand

When the user has dealt with an action outside the transcript, they can
right-click its card (or press the context-menu key or Shift+F10 on a focused
card) and choose **Mark done**. The menu is the app's shared context menu
(`components/ui/context-menu.tsx`); it gives focus back to the card when it
closes, and a narrow overlay stays open while it is used. Escape that closes
the menu closes only the menu: the overlay's own Escape handlers skip a key
press the menu used.

- A mark is an override on top of the derived state: a card is done when the
  transcript says so or when the user marked it
  (`applyCoordinatorActionMarks` in `coordinator-action-cards.ts`). The
  transcript replay itself is unchanged. A marked card shows muted, its label
  starts "Done: ", its status reads "Marked done", and it leaves the waiting
  count.
- **Mark not done** appears only on a card the user marked and the transcript
  still has open, and clears that mark. A card the transcript finished offers
  only a disabled "Done in the conversation": no mark can reopen it.
- Marks are keyed by the card's stable `id` within one coordinator
  conversation, and stored by the backend that owns the conversation
  (`coordinator-action-marks`, one row per conversation owned by its project,
  in `storage/client-state.ts`; deleted with the project). The `coordinator`
  domain's `get_coordinator_action_marks` and `set_coordinator_action_mark`
  read and change them; the set is idempotent and refuses a mark beyond 500
  per conversation rather than evicting one. Each change announces
  `coordinator-action-marks` (id: the conversation id, with its `projectId`).
- A mark stays stored when the transcript later finishes its card, where it
  changes nothing. So a full conversation does not stay full: when a new mark
  would exceed the limit, the renderer first clears up to 25 of the oldest
  marks on cards the transcript has finished (the chat shell passes them as
  `reclaimable`, from `redundantCoordinatorActionMarks`). Those cards stay
  done, and no mark on an open card is ever cleared to make room.
- The renderer mirrors them per node scope (`coordinatorActionMarksStore`).
  It keeps the newest backend snapshot (by revision, from a read or a save's
  answer) apart from this client's unanswered changes, and shows the changes
  laid over the snapshot. A mark applies at once and is saved in the
  background; a snapshot read while a save is out is kept, an older answer
  arriving after a newer one changes nothing, and a save that fails (refused,
  or the node unreachable) drops its change at once with an error toast,
  whether or not the follow-up read succeeds. Refreshes follow the hint,
  resyncs and the periodic safety check. Every window and client showing the
  conversation reads the same marks, after a reload or restart too. Against a
  backend without the commands the read fails and cards offer no menu.
  `useCoordinatorActionMarking` is the hook the tab controller hands to the
  chat shell.
- The coordinator's own `mark_topic` and `mark_question` tools are unrelated
  and unchanged: they create cards, never manual marks.

### Searching actions

A magnifying-glass button labelled "Search actions" opens a palette styled and
driven like the ⌘K project search (`CoordinatorActionSearch.tsx`). It sits in
the panel's header row, beside the fold control, whenever the panel is open
(docked, or the narrow overlay once expanded); a folded docked panel shows it
beside the icon instead, since nothing there expands on hover.

The palette searches every action the shell derives (`actionCards`: recovered
history plus the loaded transcript), not the ten cards the panel shows. Each
whitespace-separated term must start a word of the title, the kind ("topic",
"question", "pr", "pull request") or the state ("open", "merged", "done",
"awaiting answer"…), case-insensitively; results are newest first, and an empty
query lists everything. Arrow keys move the selection, Enter or a click
chooses, and Escape closes with focus back on the button that opened it. While
it is open the narrow overlay stays expanded behind it; choosing folds the
overlay and focuses its icon.

Choosing calls the same navigation as a card: a scroll target for the action's
anchor message, which pages earlier history until a not-yet-loaded anchor is
rendered. There is no keyboard shortcut for the palette.
