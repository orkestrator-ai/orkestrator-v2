# Tickets: kinds, sections and checkable acceptance criteria

## Ticket numbers

A ticket has one number, such as `ork-1245`, on its card, in its dialog and in
every tool (`ticketNumber`). On a board that several machines share, the
command node gives it and every machine shows that whole reference, stub
included. The ticket id stays the key for commands, links and sync.

**Giving a number.** A board that no command node syncs numbers its own
tickets, and so does the command node's board. The first ticket fixes the
project's lowercase stub. The first word of the project name keeps up to six
letters or digits, with longer words shortened to three characters. A name without Latin letters falls back to `task`.
Projects with the same stub get a suffix (`ork2`, `ork3`, …). Numbers start
at one and survive renames, moves and deletion of other tickets. A number on
the command node never changes.

**Temporary references.** On a leaf, a ticket the command node has not numbered
shows `temp-` and letters, such as `temp-kxqmbz`. A number always ends in
digits, so the two cannot be mixed up. It is not a number to quote; agents'
ticket tools say so beside it (`ticketNumberNote`).

- A ticket created on a connected leaf shows it for a moment, until the command
  node has collected the ticket and sent it back. On an offline leaf it stays
  until the leaf reconnects. The leaf then changes it by itself.
- A ticket that exists only on the leaf, such as one from before sync began,
  keeps it until the user shares it ([New tickets on a leaf](#sync-across-machines)).
  A number the leaf gave it earlier is replaced, because the command node may
  have given that number to another ticket.

The reference comes from the ticket's id, so it needs no counter, and is made
longer when the board already shows the same one.

**When a leaf changes its command node:**

- **It becomes standalone** (the command node detaches, or removed the
  project): its tickets keep the numbers they have, and those with a temporary
  reference get a number of this board, after the highest one it shows. The
  former command node goes on with its own, so from then on one number can mean
  two tickets on the two separate boards.
- **It gets another command node:** the tickets that command node has show its
  numbers. Every other ticket shows a temporary reference until the user shares
  it, and then gets a new number there. Back at the former command node, the
  tickets that still exist there show its numbers again.
- **It becomes a command node itself:** as standalone, and its leaves get every
  ticket it kept, with the numbers it shows. While it is still a leaf for the
  project, it sends its own leaves no number for a ticket that has a temporary
  reference.
- **Two command nodes sync one project here:** each gives its own tickets their
  numbers. If both gave the same one, the ticket that already shows it keeps it
  and the other shows a temporary reference.

**What is not covered.** A project that only one machine has is a board of its
own, numbered there. Two projects whose names shorten to the same stub on two
machines can therefore both have an `ork-5`. Numbers already quoted in chats,
documents and pull requests are not changed.

**How it works.** Snapshots carry `ticketNumber`, and the leaf keeps it on the
copy (`sync.replica.ticketNumber`). `settleTicketNumbers`
(`apps/backend/src/core/storage/kanban-numbers.ts`) decides from it what each
ticket of a project shows, in the commit of the sync, detach or acknowledgement
that changed it, so a repeated or interrupted sync never leaves a number on two
tickets. It also keeps the board's own counter past every number shown.

**Older versions and upgrading.** A command node declares the `ticket-numbers`
feature when it collects. While either side is older, sync goes on and the leaf
numbers its tickets itself, as it did before 2026-12-31. That includes a
command node that goes back to an older version: at its next collection,
tickets with a temporary reference get a number of the leaf's, until it is
updated again. The first time the feature is declared, and again after such a
return, the leaf makes the numbers it gave temporary and reads the board again
from the start, as for [priority](#sync-across-machines). This is the whole
migration: it runs per command node, is safe to repeat, and adds only fields
that the previous release ignores. There is no numbered database migration,
because after one the previous release would refuse to open the database.

## Content

A Kanban ticket has a **kind**, **typed optional sections** stored as JSON, and
two plain-text **mirrors** that every older reader keeps using. Acceptance
criteria are items that a Build pipeline's Verify step marks passed, failed or
not checked, with evidence. The design options were weighed in to-do 0742
(retired 2026-11-10).

Code: `packages/protocol/src/ticket-sections.ts` (schema, markdown, mirrors,
migration), `apps/backend/src/core/storage/kanban.ts` (reads and writes),
`apps/web/src/components/tickets/` (tiles).

## Features and Kanban

Each new story from Features gets its own backlog ticket. A saved plan with
unlinked stories offers **Convert to tickets**; a story whose ticket was
deleted from the board counts as unlinked and is relinked to a new ticket.
The backend records the story ids before creating tickets and uses a stable
request key per feature and story so a retry can finish a partial conversion.
Conversion is refused while a planning or refinement turn is running. Removing
a story from a plan leaves its board ticket intact.

Open a story to refine it. The planner reads the current ticket and checks its
version before writing, so a concurrent board edit requires another review. A
refinement writes only the ticket's title, summary and acceptance criteria;
delivery policy and every other section stay as they were, and a `## ` heading
the planner writes into the description is escaped rather than read as a new
section. Once a story has a ticket the feature chat cannot change its text:
the planner keeps it exactly, and an edit it returns anyway is dropped with a
note in the chat. Story tabs show the ticket's current board title. Each
linked story has its own **Build**, which opens the same launcher as the Kanban
card, so each ticket can run its own pipeline while other stories are still
being refined.

Planning uses the project's local checkout and a private read-only bridge for
the selected agent. The picker lists only agents a coordinator could use on
this host, with the caveat for any whose read-only boundary is not enforced by
the system; it waits for that list before sending, and a failed read shows an
error with **Retry**. When no agent is chosen (a coordinator launching the
plan), the plan's own agent is kept, then Codex, then the first eligible one.
Before each turn the backend fetches the tracking branch. A current checkout
is used even while another turn runs; a checkout that is behind waits until
nothing else holds it, then fast-forwards when safe. The turn holds the same
reservation as an agent turn until it has been sent, so nothing moves the
checkout under it, and the bridge is re-admitted each turn so a moved checkout
or changed account gets a new bridge and session. If the upstream cannot be
verified, the checkout is blocked, or it stays busy past the turn's deadline,
the turn fails with the cause; resolve it and retry. A turn past its deadline
is stopped and stays active until the agent reports idle.
Only launching a build requests a build environment.

## Kinds

| Kind | Who writes it | What it says |
| --- | --- | --- |
| `feature` (default) | The user, or a coordinator filing board work | *What* to build: summary, acceptance criteria, out of scope. |
| `work-brief` | A coordinator, for one worker | *How* to work: problem, context, decisions, constraints, delivery, reporting. |

A ticket without a stored kind is a feature ticket. Follow-up and steer
messages to a running worker stay agent mail, not a ticket kind (see the design
record).

An acceptance criterion is a functional or non-functional requirement of the
product, written from the point of view of a user or other actor (a person, an
operator, another system) as "Given <situation>, when <action>, then
<outcome>". It says what someone can do, see or rely on, not which files,
functions or tests change: a list naming exported functions and the doc rows to
edit reads as an implementation plan, not as something a person can accept.
`ACCEPTANCE_CRITERIA_FORM` holds that wording, and Verify judges such a
criterion by the code, tests or docs in the change that produce the behaviour,
without needing a person to watch it happen.

An acceptance criterion names something the committed change itself can be
checked against: what its code, tests or documentation do. Rules for how the
work is carried out (what the worker may read, run, sign in to or touch on the
host) go in Constraints. `ACCEPTANCE_CRITERIA_RULE`
(`packages/protocol/src/ticket-sections.ts`) says so to every writer of
criteria: the ticket tools' `sections` guidance (`TICKET_SECTIONS_GUIDANCE`,
which the agent and coordinator tools carry once rather than on each field, to
stay inside the coordinator tool-surface byte bound), the public CLI's ticket
inputs, the auto-pipeline draft prompt and tool, and feature planning and story
refinement prompts (both state-block and tool modes).
Verify applies the same boundary when it judges them
([Verify](#verify)).

Standing project rules (report format, the checks every change runs, the PR
flow, safety rules) belong in the project's `AGENTS.md` `## Orkestrator`
section. Tickets carry only what differs for this piece of work; the tool
descriptions say so.

A constraint that limits which files the work may edit never covers updating
references to files the work deletes, moves or renames, or descriptions (a
status scheme, a layout example) the work makes untrue. The sections guidance
in the ticket tools tells ticket writers to say so, and every build, rework
and address prompt tells the worker to repair such references and
descriptions anyway (`REFERENCE_UPDATE_RULE` in `build-pipeline/prompts.ts`;
root `AGENTS.md`, "Keep references current"). Edit bans had left `AGENTS.md`
naming deleted to-dos and an outdated status rule, with the work reported
incomplete.

## Sections

All optional. In render order:

| Key | Heading | Type | Notes |
| --- | --- | --- | --- |
| `summary` | (none) | text | Text before the first `##` heading. |
| `problem` | Problem | text | |
| `context` | Context | text | Aliases: Background, Why, Evidence, Where to start. |
| `decisions` | Decisions | text | Choices already made. |
| `constraints` | Constraints | text | |
| `acceptanceCriteria` | Acceptance criteria | items | `{ id, text, check? }`. Aliases: Done when, Definition of done. |
| `checks` | Checks | list of strings | Standard commands, kept out of the criteria. |
| `delivery` | Delivery | `{ policy?, note? }` | `policy`: `commit-only`, `push-no-pr`, `open-pr`; none means `open-pr`. A build follows it ([Delivery](#delivery)). |
| `reporting` | Reporting | text | Report fields beyond the project's standard report. |
| `outOfScope` | Out of scope | text | Aliases: Non-goals. |
| `custom` | (its own title) | `{ title, body }[]` | Any `##` heading that names no known section. |
| `notes` | Notes | text | |

## Markdown form and round trip

Editing is text. The editor shows the whole ticket as markdown: the summary,
then one `## Heading` per section. Rules:

- Only `##` lines outside code fences start a section. `#`, `###` and deeper
  headings stay inside the section they are in.
- Headings match case-insensitively, with trailing `:` and `**` ignored, against
  each section's heading and aliases. An alias is rewritten to the canonical
  heading when the ticket is next saved from structured input.
- An unknown heading becomes a custom section with that title, so freeform text
  always survives.
- Acceptance criteria and checks are list items (`-`, `*`, `+`, `1.`, with an
  optional `[ ]`/`[x]`). Lines that are not top-level items continue the item
  above, with the marker's indent removed. A body with no list markers is split
  into one item per paragraph. Text before the first item is an item too.
- Delivery: a first line `Policy: <id or label>` sets the policy; the rest is
  the note. An unknown policy stays in the note.
- A repeated known heading is appended to the earlier one.

`render(parse(text))` is byte-identical for text in canonical form, and stored
sections are always a fixed point of `parse(render(...))`
(`canonicalTicketSections`). Tests: `packages/protocol/src/ticket-sections.test.ts`.

## Criteria ids and results

Each criterion has an id (`ac-1`, `ac-2`, …). When text is parsed against the
previous criteria, an item whose text is unchanged keeps its id and its result.
Any other item is new: a fresh id that was never used on the ticket, and no
result, because changing a criterion's text invalidates its result.

A result (`check`) is `{ status, evidence, checkedAt, source, pipelineId? }`.
`status` is `passed`, `failed` or `not-checked`; no `check` means Verify has not
judged it yet. Results are never written into the markdown, so editing text
cannot forge one. One exception: ticking a box by hand (`- [x]`) on an item with
no result records a `manual` pass.

## Mirrors and migration

Every ticket keeps `description` (markdown of every section except the
criteria) and `acceptanceCriteria` (the criteria as a list). Pipeline prompts,
Linear and GitHub sync, the CLI, and older backends sharing the data directory
read these.

- **Structured writes** (`sections` or `markdown`) render both mirrors from the
  sections.
- **Text-only writes** (`description` and/or `acceptanceCriteria`, perhaps with
  `kind`) are stored exactly as written, and the sections are derived from them.
  This is how every writer that predates sections changes a ticket.
- **Legacy rows** (no sections, written before v2.34.2-beta) were given their
  sections once, by a storage migration (`upgradeKanbanTaskRecords`,
  `storage/record-upgrades.ts`, version 10): sections are derived from the
  text, which is kept as written. A legacy `- [x]` becomes a manual pass dated
  at the ticket's creation, and an edit that keeps the criterion keeps that
  date.
- `sectionsBasis` is a fingerprint of the mirrors the sections were written
  with. If an older writer changes a mirror, the fingerprint no longer matches
  and the sections are rebuilt from the text, keeping the results of criteria
  whose text did not change.

## Priority

A ticket has one priority, independent of its column, manual order and build
schedule. New tickets default to **Medium**. Older tickets without a value
also read as Medium. Omitting priority from an edit keeps the current value.

| Priority | Tool and CLI value | When to use it |
| --- | --- | --- |
| Critical | `critical` | Active outage, data loss or security breach. |
| Very high | `very-high` | Core work blocked with no workaround. |
| High | `high` | Major disruption with a costly workaround. |
| Medium | `medium` | Routine fix or planned improvement. |
| Low | `low` | Minor friction with an easy workaround. |
| Very low | `very-low` | Optional polish with no impact on work. |

Hover over the priority on a card or in the ticket header for its meaning.
The new ticket form and Edit show all six explanations in the priority
picker. The picker, hover text, CLI and tool guidance share
[`ticket-priority.ts`](../../packages/protocol/src/ticket-priority.ts).
Edit saves only the fields it changed, so a title or text change that
arrives from elsewhere while the editor is open is kept, and the picker is
disabled while a save is in flight.

Priority syncs across machines as its own field (`set-priority`, with its own
revision), not inside ticket content, so a priority change never carries a
copy's older text or criteria results. See **Priority** under
[Sync across machines](#sync-across-machines).

## Labels

A ticket carries label names (`labels`), in the order they were added; a
ticket with none has no field. Each project also has a label catalogue (store
`kanban-labels`, one row per project): labels created ahead of use, with an
optional colour (`#rrggbb`) and description. Code:
`packages/protocol/src/ticket-labels.ts` (rules and limits),
`apps/backend/src/core/storage/kanban-labels.ts` (the catalogue) and
`KanbanRepository.setKanbanTaskLabel`/`getKanbanLabels`/`createKanbanLabel`.

- **Names.** One line, 1 to 50 characters, whitespace runs collapsed to one
  space. They match ignoring case, and a name the project already uses (in
  its catalogue first, then on its tickets) keeps that spelling: adding `BUG`
  where `bug` exists adds `bug`. A ticket holds at most 20; a catalogue 200.
- **What a project offers** (`ticket.labels`, `list_ticket_labels`) is the
  catalogue in creation order, then every other name its tickets carry,
  alphabetically, each with `ticketCount`. A label used on a ticket but never
  created is listed too, without colour; it disappears once no ticket carries
  it.
- **Creating** a name that exists (any case) is not an error: it reports
  `created: false` and takes a colour or description the call gives.
- **Adding** a label to a ticket does not require creating it first. Adding
  one a ticket has, or removing one it lacks, changes nothing.
- **Sync.** Labels are part of a ticket's `content` field across machines
  (same revisions and conflicts as the text). New nodes always send the list,
  empty when there are none; content from a node that predates labels has no
  list, and the receiver keeps the labels it has. The catalogue is not synced:
  each machine lists its own catalogue plus the labels on its tickets.

## Tools

`create_ticket` and `update_ticket` (worker agent tools and the coordinator's
Control MCP), the public `ticket.create`/`ticket.update` actions, the CLI
(`--priority`, `--kind`, `--sections-file`) and the `add_kanban_task`/`update_kanban_task`
commands accept `priority`, `kind` and `sections`. A `sections` update replaces only the
sections it names; an empty value clears one. `update_ticket` publishes
`kind` and `sections` as pointers to `create_ticket`'s shapes rather than a
second copy of them, and checks a call against the full schemas all the same
(network-bytes 2031). `description` and
`acceptanceCriteria` are still accepted. Reads return `priority`, `kind`, the text
mirrors, `criteria` (id, text start, status, evidence; bounded),
`deliveryPolicy` and `labels`.

The `create_ticket` schema describes each priority. `update_ticket` lists the
same values and points to those criteria. Both tools validate the choice.

Labels: `create_ticket` and `update_ticket` take `labels` (update replaces the
list; `[]` clears it), `list_tickets` and `ticket.list` filter by `label`, and
three tools manage them one at a time. Worker agent tools and the Control MCP
(coordinators and operators) call them `list_ticket_labels`,
`create_ticket_label` and `set_ticket_label` (`present: false` removes); the
public actions, and the operator's direct tools named after them, are
`ticket.labels`, `ticket.label.create` and `ticket.label`
(`ticket_labels`, `ticket_label_create`, `ticket_label`). The worker groups
are `orkestrator:tickets.read` (list) and `orkestrator:tickets.write` (create,
set). A command node coordinator's ticket tools also take a
`nodeId` ([Sync across machines](#sync-across-machines)).

### Deleting a ticket

Coordinators delete a ticket with `delete_ticket` (`projectId`, `ticketId`;
`control-mcp/ticket-tools.ts`), for a ticket the user asked to remove or one
the coordinator made by mistake or merged into another. It scopes the initial read to the project, then uses
`delete_idle_kanban_task` to recheck project membership and work under the
board and pipeline-admission leases before removal. Comments and images go
with it, and the deletion syncs to every machine with the project. Local and
remote `sync.work` links block non-done tickets, including backlog setup work.
Any nonterminal pipeline reservation for the ticket blocks deletion regardless
of column or source-link timing. Done tickets with historical links can be
removed once their pipeline is terminal. Admission refuses deleted tickets so
a pending launch cannot start after removal. It takes no
`nodeId` (a ticket made only on a leaf cannot be deleted from here) and no
`requestId`: deleting is keyed by the ticket id, and a retry after the ticket
is gone answers "not found"; its idempotency hint is false. Worker agent tools, graph activations and
operator credentials have no delete tool; operators' ticket tools are adapters
over public actions, and there is no `ticket.delete` action.

## Verify

When a pipeline starts, the backend stores the criteria in the task snapshot
(`acceptanceCriteriaItems`) under the Kanban ticket's own ids, if the ticket's
criteria text still matches the snapshot. Otherwise, and for snapshots written
before this existed, ids are derived from the snapshot text deterministically
(`taskSnapshotCriteria`).

The Verify prompt lists the criteria as JSON and asks for one entry per id. The
verdict schema is `{ complete, rationale, acceptanceCriteria: [{ id, status,
evidence }] }`. The prompt allows `passed` only on evidence the verifier
established itself and requires `not-checked`, never `passed`, for a criterion
it cannot establish here. A verdict in the old two-field shape (a verify turn
started before the upgrade) is still accepted and records no criteria.

Verify judges the committed change and nothing else. A criterion about how the
work was to be carried out is judged by what the change does (a default or
guard the diff adds), and is `not-checked` when the change has nothing to show
for it. What earlier runs did on the host, and whether the worker kept to the
ticket's constraints, is evidence neither for nor against any criterion. A
Verify that once failed a criterion because an earlier run had read a
directory the ticket forbade sent the build to Rework, which no commit can
satisfy, so it would only loop.

A `not-checked` criterion does not by itself fail a run. No later stage can
supply a real device, a live provider or a person, so failing would only loop
until the iterations ran out. The prompt tells Verify to answer `complete: true`
when the change does everything it could establish, and the criterion is flagged
in the pull request and the pipeline's
[Notes step](build-pipeline-view.md#notes) for a person to check.

The backend stores the results on the verify session
(`acceptanceCriteriaResults`, one per snapshot criterion; a skipped criterion is
`not-checked`, an unknown id is dropped), appends the failed criteria to the
feedback the Fix step reads, and writes the results to the Kanban ticket
(`record_kanban_criteria_checks`, best effort, only for criteria whose id and
text still match).

Each check written to the ticket names the code it judged: `commit` is the
HEAD the Verify session's read-only guard held the worktree to for the whole
turn (`validationHeadAtStart`), and `uncommittedChanges: true` says the
worktree also had uncommitted paths then (`verifySessionJudgedCode` in
`build-pipeline-criteria.ts`). Code can change after Verify (conflict
resolution, a later fix round, the user's own commit), so the ticket view and
`get_ticket` compare that commit with the build environment's HEAD when they
read the ticket and say "the branch has moved since" when it differs
(`criterionCheckBasis` in `ticket-sections.ts`). Nothing is rewritten when
code moves: the record of what passed stays. A deleted or unreachable
environment shows the commit with no comparison. A Verify check with no
commit (recorded before this field, or by a session whose baseline could not
be read) reads as "commit not recorded", never as current; a hand tick judged
no code and shows neither. The graph engine's `update-ticket` system action
records checks without a commit.

## Delivery

The ticket is the source of truth for what a build does once its work is
verified. Build reads the policy at the moment Verify passes, so it can change
while the build runs, and the latest passing Verify is the one that counts,
including after fix rounds. Skipping Verify is treated the same.

| Policy | Label | After Verify passes |
| --- | --- | --- |
| `open-pr` (or none) | Open a PR, don't merge | The PR stage hands conflicts to the resolver. If the PR has yet to open, the PR stage runs again after resolution. |
| `push-no-pr` | Push, no PR | A Push session runs and the pipeline completes once origin has the commit. No Multi Review starts on its own: the coordinator is told the branch is pushed and decides what follows. |
| `commit-only` | Commit, don't push | Nothing runs. The pipeline completes and says the commits stayed in the environment, and how many uncommitted paths remain, since no agent turn commits them. |

The ticket's Delivery tile and the Build launcher's Pull request card share a
"When verified" dropdown (`DeliveryPolicySelect`). It offers "Open a PR, don't
merge" and "Push, no PR"; `commit-only` stays valid for text and tools, and
appears only as the current selection of a ticket that has it, so neither
viewing it nor launching changes it. The tile always shows on the ticket dialog,
even with no policy; the pipeline's Ticket node keeps the read-only view of its
snapshot. A launch saves its choice to the ticket on the machine that runs it
(`launch_ticket_build`), and
a choice equal to the ticket's own writes nothing. The delivery note is kept.
The form's "Pipeline" option has the same control under Advanced and saves it
on the ticket it creates. Features uses the same control as the Kanban card for each story.
The coordinator's `start_build_pipeline` uses its linked ticket's policy
without an override, so the too-late comment below reaches it too.

**Too late.** Once Verify passes the decision is on the pipeline
(`BuildPipeline.delivery`), and an edit cannot undo it. The ticket still accepts
the edit, for the next build, and says it came too late for this one: a comment
(`KanbanRepository.onDeliveryPolicyChange` hears every writer) and a note under
the tile's dropdown (`pipelineDeliveryTooLateNote`). These warnings apply to
active runs, including legacy PR-stage records without delivery metadata;
completed runs and the policy write accompanying a new launch do not warn.
Restarting from Verify or
earlier clears the decision, so the next pass reads the ticket again. Retrying
or restarting the push or the PR stage itself keeps it.

**Not frozen at launch.** A launch freezes the ticket's content, criteria,
discussion and images for every stage, but not its delivery policy. A launch
bound to a ticket revision captures the policy it started with
(`BuildPipeline.deliveryPolicy`), and Verify still reads the ticket's current
policy when it passes, so a choice the user changes on the ticket while the
build runs is the one that decides. This is deliberate: delivery is the user's
standing instruction for the ticket, not part of the content being built.

**No ticket to read.** The pipeline keeps the last policy it saw
(`BuildPipeline.deliveryPolicy`): captured at launch and refreshed on every
change. Deletion durably retains the ticket's final policy before removing its
row, so Verify sees an edit followed by deletion even when the pipeline listener
is queued behind Verify's lock. The ticket lifecycle steps then do nothing
rather than fail the run. A failed read of the board is not a deleted ticket:
launch rejects admission without a captured policy, and a Verify read fails the
stage instead of guessing. A build
from a Linear or GitHub ticket has only this copy: the launch dialog's choice
stays with that pipeline, and its completion comment says how it was delivered.

## Build lifecycle

A ticket linked to a build pipeline moves through the board on its own. The
events and their columns are one table,
`apps/backend/src/core/build-pipeline/kanban-lifecycle.ts`, read by the
pipeline (`build-pipeline/service-supervisor.ts`, `-recovery.ts`) and the graph
`update-ticket` node (`graph/system-ticket.ts`):

| Event | Column | Writer |
| --- | --- | --- |
| The build is admitted (the Build button, a coordinator or the public API) | In progress | `BuildPipelineRecovery.moveTicketOnAdmission`, before its environment is created |
| Build starts, including a restart | In progress | `startStage("build")`; the supervisor's reactivation after a restart |
| A rework (fix) round | unchanged (In progress) | none |
| The PR stage finds the pull request open | Review, PR linked | `persistPullRequest` (`pr-raised`) |
| The PR stage finds the pull request already merged | Done | `persistPullRequest` closes it (below) instead of `pr-raised`'s Review |
| The build completes with Notes (open PR, `commit-only` or `push-no-pr`) | Review | `reconcileTerminalState` (`complete`) |
| The build fails or is cancelled | Backlog | `reconcileTerminalState` (`failed`) |
| The pull request merges | Done | PR monitor, a build ending, startup sweep (below) |
| The pull request closes without merging | Backlog, unless moved by hand since the build or a newer build owns the ticket; while the build still runs, when it ends | PR monitor, or `reconcileTerminalState` when the build found it closed (below) |
| The build ends after its pull request closed | Backlog | `reconcileTerminalState` |
| The build's environment is deleted before the build finished | Backlog, with a comment | `build-pipeline/kanban-environment-deleted.ts` |
| The build's environment is deleted after its PR merged | Done | the same |

**The build holds the column.** From admission until the build ends
(`complete` or `failed`; a paused build has not ended), only these lifecycle
events move the ticket (`build-pipeline/ticket-hold.ts`). Any other status
change is left out of the write while the rest of it applies, so the ticket
can still be edited, commented on and labelled: a drag on the board (which
snaps back with a toast), an agent's `update_ticket`, the public API,
self-improvement and a graph's hand-set status. A closed pull request stays
undecided until the hold ends. The PR monitor retries the column move separately
from the comment and metadata, even if the build's terminal write fails.

A leaf building the ticket restores its column when a command-board edit
attempts to move it. The command board uses the revision of the rejected move
to explain the restoration to the user who made it. If the command node also
has an active build for that ticket, its column takes precedence. A newly
confirmed merge takes effect with its merge marker in either direction, even
during a hold.

The reservation records the pending In progress write. The supervisor retries
it while the build is active, including before review of an adopted Build, and
checks the reservation under the board lease before writing. Lifecycle
authority comes from the build's in-process command context. The legacy
`preserveDoneStatus` argument on a workspace command can protect a Done ticket
but cannot bypass a hold. Once the build has ended, a move by the user is kept
until the next lifecycle event (a new build or a restart).

Each lifecycle move records its column on the ticket (`lifecycleStatus`, local
to the machine that wrote it). A hand move or an accepted remote move clears
that ownership. While a leaf holds its column, a corrective echo or an
away-and-back command revision preserves ownership. After the hold ends, a
newer revision for the same column clears ownership unless it acknowledges
the leaf's lifecycle write or its specific corrective revision. A ticket
moved away and back after release is still one the user placed, which is what a
closed pull request respects. A ticket's PR state, checks and conflicts are not
columns: they are shown on the ticket's Notes tab.

**On another machine.** A build started on a leaf from the command node's
board (`start_build_pipeline` with `nodeId`) runs this same code on the leaf,
against its copy of the ticket. Every column change, comment and pull request
link queues in the leaf's ticket outbox and reaches the command node's board,
and from there every other copy ([Sync across machines](#sync-across-machines)).
The pull request monitor also runs on the leaf, where the environment is, so
merge and close events reach the board the same way. A command node's ticket
built elsewhere links no pull request itself; the leaf reports it as the
ticket's work location (`sync.work`), which the startup sweep reads too.

The Kanban ticket's Build dialog starts the same kind of build: when another
machine holds a project for the ticket's repository (matched by
`repositoryHint`), its **Machine** choice offers it beside this one. The
launch goes to the window's command node through `launch_ticket_build` with
that machine's `nodeId`; the command node reserves the source and dispatches
it to that machine's own project
(`useBuildPipeline`, `machine` option), with the ticket's id and Kanban
source so the leaf links its synced copy. The pipeline is the other machine's,
so it is not added to this window's pipeline store; the confirmation names the
machine and offers to open it there. Container availability is read from that
machine's Docker, not this one's, and stays unavailable until it answers; Local
is offered only when that machine's project has a checkout (its summary's
`pathName`), since a repository match alone may be a remote-only project. A
machine that goes offline after being picked falls back to this one. A ticket created in the same step may not
have reached the other machine yet, in which case the destination refuses the launch. Retry after the selected
revision has synced.

**Why tickets stuck (2026-11).** Three causes, fixed together:

- The PR or conflict resolution stage that found the pull request again after it
  merged applied `pr-raised`'s Review without the done check, moving a ticket
  the monitor had just closed back to Review. Its merge was already recorded
  (`prMergeDoneUrl`), so nothing closed it again.
- Deleting an environment removed its pipelines without a terminal event, so
  an unfinished build's ticket stayed In progress, and one whose pull request
  merged later was never closed (the monitor stops with the environment).
- Builds made before ticket sync (2026-11-03), or launched without the ticket
  (prompt environments, a leaf-local ticket), updated no ticket on the command
  node's board at all. The fix cannot reach those; they were moved by hand.

### Merged pull requests close the ticket

A ticket whose linked pull request merged moves to done, from whichever column
it is in. The rule is in `apps/backend/src/core/kanban-merge-closure.ts`, and
every writer applies it through one storage method,
`KanbanRepository.closeKanbanTasksForMergedPullRequests`:

| Writer | When |
| --- | --- |
| PR monitor (`git/pr-monitor.ts`, the `status` reconciliation step) | It sees the environment's pull request merge, or repairs a merge it recorded before a restart. |
| Build pipeline (`updateKanbanLifecycle`, terminal events) | The build completes, fails, is cancelled or deleted after its PR stage opened a pull request that has since merged. Without this the `complete` and `failed` events would move the ticket back to review or backlog. |
| Build pipeline (`persistPullRequest`) | The PR or conflict resolution stage finds the pull request already merged. |
| Environment deletion (`build-pipeline/kanban-environment-deleted.ts`) | The environment being deleted records its pull request as merged. |
| Startup sweep (`git/pr-monitor-runtime.ts`, the first sync of each backend process) | A merge recorded on a ticket that never closed it: one an older build left in backlog or review, or one whose environment was deleted before the monitor applied the merge. |

A merge is recorded when the ticket links a pull request in state `merged`;
for a ticket with no linked pull request, when its work location on another
machine (`sync.work`) names one in state `merged`; or, with neither, when its
latest pull-request comment is the monitor's `🎉 PR merged: <url>`. A later
`🔗 PR raised` or `❌ PR closed` comment means other work followed. The sweep
leaves in-progress tickets alone, because a ticket being built again keeps its
earlier pull request until the new build raises one.

A merge of a build started from a Linear issue also queues the `merged`
label for that issue ([Merged builds label their issue](#merged-builds-label-their-issue)).

The closure happens once per pull request. The ticket records the merged pull
request that closed it (`prMergeDoneUrl`), even if it was already done when the
merge was observed. Recording that merge leaves a done ticket’s order alone.
The marker travels with status in sync snapshots and outbox changes, sharing
its revision and conflict rules. A ticket the user moves back out of
done afterwards stays where they put it, until a different pull request merges.

### Closed pull requests return the ticket

When the PR monitor sees the build's pull request close without merging, it
asks `KanbanRepository.returnKanbanTaskForClosedPullRequest`; so does the build
itself when a re-detection (a conflict resolution) finds the pull request
closed (`persistPullRequest`), because the closed link it records first would
otherwise look like work already done. The store decides each closed pull
request once (`prClosedReturnUrl`), moved or not, so the other writer, a
replay or a restarted monitor never moves the ticket again. The ticket goes
back to the backlog only when it is not done, that pull request never merged
it, its column is still the one the lifecycle set, and the build that set it
raised this pull request (`lifecyclePrUrl`, set by `pr-raised` and cleared
when a build starts) (`kanbanTaskReturnsForClosedPullRequest`). A ticket the
user moved by hand since, one a newer build owns (an older environment's pull
request closing), or one no build ever moved keeps its place. A build that
ends after its pull request closed sends the ticket to the backlog rather than
Review: there is nothing left to review.

### Completion comments on GitHub issues

A build started from a GitHub issue comments on it as it ends: `✅` when it
completes (with what was delivered) or `❌` when it fails or is cancelled
(`postCompletionComment` in `build-pipeline/service-recovery.ts`, then
`github-completion-comments.ts`). It is posted with this machine's GitHub
credential.

- **Once per ending.** Each comment carries a hidden marker naming the
  pipeline (`<!-- orkestrator-github-run:<pipeline> -->`), and a completion
  has its own (`…:<pipeline>:complete -->`), so a build that failed,
  commented, was retried and then completed gets both comments, and repeating
  either ending adds nothing. Each outcome keeps its own delivery receipt.
  When a receipt is missing, the attempt looks for the marker on the issue.
  Each scan page and the POST get their own request deadline. A legacy
  completion with the plain marker and `✅` text counts as a completion.
  Attempts for one pipeline are serialized in the process and across processes
  sharing the data directory.
- **The ending is queued before posting.** There is one
  `github-pending-comments` row per pipeline, holding the latest ending, its
  saved revision, repository, issue number and text (up to 20,000 characters).
  Admission persists every owed comment and the drain attempts a bounded
  batch at a time. A newer ending replaces either outcome. The row survives
  restart and environment removal and is cleared after delivery is recorded
  on any retained pipeline. A failed attempt is retried after a minute,
  doubling to an hour. The pipeline shows the reason and says the comment is
  queued. Startup restores failed GitHub comments from retained terminal
  builds. Project removal deletes its pending comments.
- **Retry** on the build posts at once through the same queue.

*What was wrong before (found 2026-12-03):* the comment was tried once and
again only on Retry, so it was lost when the environment was deleted, and
comments were deduplicated by pipeline alone, so a build that failed,
commented, was retried and then completed never got its completion comment.

## Views

**The board's read** (`kanbanStore.loadTasks`) asks for rows without ticket
bodies (`get_kanban_tasks` with `omitBodies`, `kanbanTaskListRow` in
`@orkestrator/protocol/kanban-list-row`): no text mirrors, no comments (a
`commentCount` instead), and of the sections only the card's blurb (the first
of summary, problem and context, cut to 280 characters), the criteria with
their text cut to 120 characters, and `checks` and `delivery`. Such a row is
marked `bodyOmitted`. The read also names the Kanban revision the board was
last read at, so an unchanged store answers `unchanged` with no rows; any
local change to the board forgets the revision. Opening a ticket reads it
whole (`refreshTask`, `get_kanban_task`); until it arrives the ticket view
shows a skeleton and offers no Edit, and a later board read keeps the whole
ticket while its row reports the same `updatedAt`, sync sequence, status and
order. A pipeline's ticket view compares the live ticket only when it is
whole. Every other caller of `get_kanban_tasks` (agent tools, the build
pipeline, scoped snapshots) passes neither argument and gets whole rows.
Measured with `apps/backend/scripts/kanban-board-bytes.ts` on the synthetic
761-ticket board (network-bytes 2002): 11.7 MB raw before, 1.0 MB for a first
load, 116 B unchanged.

**The ticket view** (`KanbanTaskDialog`, parts in
`apps/web/src/components/kanban/ticket-view/`) is a large modal (72rem, the
top of the modal scale, 90% of the window's height) laid out like the
full-tab Notes page. It has two tabs, **Ticket** and **Notes**, as a tablist.
Each tab has an action bar that sits above its scrolling content, so it stays
visible, and below it a narrow index down the left (from the `@3xl` container
width) and one wide content column on the right; sections never sit side by
side.

- **Ticket**: the bar has Build… (the build launcher, disabled while a build
  of the ticket runs), Edit (the markdown editor, in place) and View build.
  The index lists the ticket's sections (summary, criteria, the other
  structured sections, Delivery), Images, Comments and activity (the
  lifecycle's comments are the activity) and Pull request. Index entries are
  links that scroll the column.
- **Notes**: the linked build's Notes (`KeyInformationDocument`, single column,
  led by the recorded test results and what needs a look), with the Notes
  headings as its index. The bar
  shows the pull request's state (open, draft, checks running or failed,
  conflicts, ready to merge, merged, closed) from the same readiness rule as
  the environment name and auto-merge, a Merge button that opens the action
  bar's Merge PR dialog (`MergePrDialog`) with two options, Merge PR (enabled
  only when that rule says ready) and Auto-merge & Cleanup (offered while
  checks are still pending), and the auto-merge toggle (the action bar's
  switch), which merges when ready and launches Resolve for conflicts. The
  ticket view leaves out Resolve and Merge & Cleanup, which need the action
  bar.
  Nothing merges without a click. The tab is disabled, with the reason shown,
  when the ticket has no build here with Notes; a ticket built on another
  machine says which.

- **Test results** appears once the ticket's build or Multi Review is gone with
  its environment, for the 90 days its results are kept: each command's counts,
  duration, exit code and the known lines at the end of its output
  ([kept test output](work-history.md#kept-test-output)). **Load earlier
  results** adds older work, ten at a time.

A ticket opened from the Review column with Notes opens on the Notes tab;
every other ticket opens on Ticket (`defaultTicketViewTab`).

Cards keep Open and Build visible. Card Build, the card menu's Build… and the
ticket view's Build… all read the whole ticket first: a board row carries no
description, criteria or comments (`bodyOmitted`), so the card launcher reads
the ticket and checks again that it exists and is not already building before
it starts; a failed read starts nothing. Features lists a built plan's one
ticket (`buildTaskId`) and opens it in the ticket view; its build stays the
plan-level Build. See the [shared controls and browser
examples](../development/ticket-views.md).

**A card's right-click menu** (`TicketContextMenu`, shared with the Linear
tab) has Open (the ticket view), Build…, Run graph… (when graphs are on),
Clear status (when the build has stopped), Share (on a leaf that has not
shared the ticket yet) and Delete…. Build… opens the same launcher as the
ticket view's, over the board, with the same "Environment already exists"
question (`KanbanCardBuildLauncher`), and is disabled while a build of the
ticket runs. Delete… asks first, then removes the ticket, its comments and
images (`delete_kanban_task`, as the ticket view's Delete button does); its
environment, branch and pull request are kept, and a running build carries
on, which the question says. Right-clicking does not pick a card up: only the
primary button starts a drag.

**Starting a build from the board** (`startKanbanBuildInBackground` in
`components/kanban/kanban-build-start.ts`) leaves the user on the board,
whether the build runs on this machine or another: the ticket view closes as
soon as the launcher confirms, and the environment is never selected
(`openEnvironment: false` on `useBuildPipeline`). The backend's start call
creates and starts the environment before it answers, so it settles in the
background. The pending start in `buildStarts` disables Build… and Clear
status, and a launch waits for any clear already in flight. A failed start
shows a toast naming the ticket. The originating scope also watches the
admitted pipeline on its owning machine through setup, including pauses.
The pipeline and local lifecycle reporters share one toast for a setup failure.
The card marks its linked environment red when that environment reports an
error, needs setup approval, or belongs to a pipeline that failed during
environment setup. A replacement attempt whose environment has yet to be
linked shows a separate red "Environment failed" label. Local pipeline and
environment failures can be read again after a reload. Failed launch requests
and remote setup feedback from the launch watcher are held in the originating
window. A new start or Clear status clears that feedback.

**Created and updated times.** Every ticket records `createdAt` and
`updatedAt`. `updatedAt` equals `createdAt` on a new ticket and is refreshed
by every change to the ticket's content or state: title, sections, criteria
and their results, status, labels, comments, images, and its build, pull
request and remote-work links (`touchTicket` in `storage/kanban-sync.ts`,
called from the board's one commit). Moving a ticket within its column, and
local bookkeeping such as lifecycle markers, are not updates. A row stored
before `updatedAt` existed reads as updated when it was created
(`ticketUpdatedAt`); nothing is written back until it next changes. The
ticket view's header shows "Created …" and, when it differs by a minute or
more, "Updated …" beside the Notes line, each with its exact local time as a
tooltip (`ticket-view/ticket-times.ts`). A change within that first minute
is folded into "Created", whose tooltip then also gives the exact update
time. Board cards show a muted "Updated …" from the exact `updatedAt` in the
space their Open button already keeps.

`TicketSectionsGrid` renders the sections as tiles in render order for the
pipeline Ticket node inspector. It sizes to its container: one column, two
from 36rem, three from 56rem; the summary spans the row and the criteria span
two columns. The ticket view reads the same entries (`ticketSectionEntries`)
as one column. Criteria show a status icon, evidence and a tally. The Ticket
node inspector takes the ticks from the newest verify session that is not
superseded and says which round they came from; the node face shows
`n/m criteria`. Board cards show the first prose section and, once Verify has
run, a criteria tally. The [Verify report](build-pipeline-view.md#inspector-and-actions)
lists the snapshot criteria under the rationale, matching each result by id
from the selected run. Missing results read “Not checked”.

## Sync across machines

A project's board is shared by every machine in a fleet that has a copy of
the same repository (matched by repository identity, as everything else
across nodes is). Code: `@orkestrator/protocol/ticket-sync` (wire shapes,
limits, messages), `apps/backend/src/core/storage/kanban-sync.ts` (the rules),
`KanbanSyncRepository` (`storage/kanban-sync-repository.ts`, reached as
`storage.ticketSync`: the sync methods, under the Kanban lease it shares with
`KanbanRepository` through `KanbanBoardStore`),
`nodes/node-ticket-sync.ts` (the command node's runs),
`commands/registry-ticket-sync.ts` (the leaf commands) and
`coordinator/node-tickets.ts` (coordinator tools with a `nodeId`). It is
qualified over two live `dev:test` profiles by `fleet-ticket-sync-live.spec.ts`
([agent-testing.md](../development/agent-testing.md#live-fleet-ticket-sync-two-profiles)).

**One board, one id.** The command node's board is authoritative. A leaf
holds a copy (a *replica*) of each of its tickets under the same id, so a
ticket is recognisable on every machine and a coordinator never needs a
leaf-local id. A replica row carries `sync.replica` (the command node, its
project, and the revisions it last saw). Each command node project pairs with
the first leaf project of the same repository; a second copy on the same leaf
is left alone (one ticket id is one row on a machine), and both boards say so:
the command node's sync line names the leaf copy that syncs and counts the
others, and the other copy's sync line names the copy that syncs.

**Down.** Every synced change to a ticket on any machine is stamped with that
machine's next change sequence (`sync.seq`) and the revision of each field
that changed (`sync.revs`: `title`, `content`, `status`). A deleted ticket
leaves a tombstone with its own sequence. The command node sends a leaf every
snapshot and tombstone after the leaf's cursor, in sequence order, 100 at a
time (`apply_ticket_sync`); the leaf answers with its new cursor
(`get_ticket_sync_cursor` reads it). A leaf that reconnects after any gap
catches up from its cursor. A cursor from another store (`epoch`), or older
than a pruned tombstone (5,000 are kept), gets a full resync that also removes
copies the board no longer has. The later pages of a full resync go on from its
first page although their cursor is still older than that tombstone, and the
last page moves the cursor past it. An interrupted one starts again. A field
with a leaf change still queued keeps the leaf's value until the command node
has decided it.

**Up.** A change made on a leaf to a replica (edit, status, comment, criteria
results, the build or environment linked to it, deletion) is queued in that
leaf's ticket outbox for that command node in the same commit as the change.
Every queued operation remains immutable until acknowledged: later edits and
deletions receive new sequences, even for newly created tickets or comments.
This preserves changes made while an earlier operation is in transit. The leaf announces queued changes (`ticket-sync-outbox-ready`
on its event stream, which the command node subscribes to by name in
`NODE_SUMMARY_EVENT_PREFIXES`; a leaf's gateway sends nothing outside that
list); the command node collects them (`collect_ticket_sync_outbox`) on that
event, on every connect and stream resync, when it reads a change in the
leaf's project list (its first read after attaching included), and every
60 s, applies them in order,
then acknowledges (`ack_ticket_sync_outbox`). Each outbox has an epoch and a
sequence, and the command node records the last one it applied, so a lost
acknowledgement or a retry never applies a change twice. Over 10,000 queued
changes or 32 MiB the leaf refuses the edit with a message, rather than drop
anything.

**New tickets on a leaf.** A ticket created on a leaf after the command node
first synced that project goes up under its own id and becomes the board's.
Tickets that existed on the leaf before sync began stay on the leaf until the
user shares them: the leaf board's sync line offers "Share N older tickets
with <command node>", and each such card's menu "Share with <command node>"
(`share_tickets_with_command_node`, `KanbanSyncRepository.shareTicketsWithCommandNode`).
Sharing queues the same creation a new leaf ticket does. Nothing is adopted
on first sync: that could copy tickets a user had already duplicated by hand,
and could not be undone.

**Conflicts.** A leaf change to `title`, `content`, `priority` or `status` made against
the revision the board still has is applied. Against an older one (the field
changed on the command node meanwhile) the board's value is kept, and the
conflict is recorded: in the board's conflict list (the last 200, each with an
id; `get_ticket_sync_status` returns the latest 20 and the total) and as a
comment on the ticket naming the machine and quoting its value, which every
machine then sees. The sync line's conflict count opens the list, where each
conflict opens its ticket or is dismissed, or all are
(`dismiss_ticket_sync_conflicts`); dismissing keeps the ticket's comment. A change that follows the same
leaf's own earlier change is not a conflict. Comments merge by id; criteria
results merge as Verify's do (by id and text), so they never conflict with a
text edit. A change to a ticket deleted on the command node is recorded as a
conflict and not applied; the deletion wins.

**Deletes.** A deletion on either side removes the ticket everywhere. The
tombstone stops a reconnecting leaf from bringing it back, and a leaf keeps
its own so that a snapshot sent before its deletion was collected does not
revive it.

**Priority.** Priority is a synced field of its own: a leaf sends
`set-priority` (and the priority on a creation) only to a command node that
declared the `priority` feature when it collected. For a command node that has
not, a leaf refuses a priority change, and a new ticket at any priority but
Medium, with a message to update that command node, instead of queuing a
change it would drop and acknowledge. A snapshot without `priority` (an older
command node) leaves a copy's priority alone. When a command node first
declares the feature, the leaf resets its cursor for that command node's
projects, so every copy is sent again with its priority; a copy that took
snapshots while one side was older would otherwise show Medium until its
ticket next changed. A competing priority change is a conflict like any other
field's; its record keeps both the lost priority and the board's
(`boardValue`), and the ticket comment names both.

**Images.** Images sync as references (`id`, `filename`, `createdAt` and the
machine holding the bytes, `nodeId`); each machine keeps the bytes of images
attached on it. A command node's snapshots list a ticket's images; a leaf
sends `add-image` and `delete-image` (and its images on a creation) only to a
command node that declared the `images` feature when it collected
(`collect_ticket_sync_outbox` `features`), so an older command node never
receives a change it cannot read, and a snapshot without `images` (an older
command node) leaves a leaf's list alone. Reading an image whose bytes are
elsewhere (`ticket-sync-images.ts`): a command node reads it from the leaf
that holds it (`read_ticket_image`); a leaf, which never reaches its command
node, records a want, announces it like queued changes, and the command node
delivers it on that collection (`wantedImages`, `put_ticket_image`), reading
it from another leaf first when needed. Both keep the copy, so an image
crosses a link once. A machine that is not connected cannot serve its images;
the board says so. Images are bounded per ticket (200 references) and per read
(16 MiB of base64). A leaf's own image the board never listed (attached before
image sync) stays on the leaf; one the board listed and then dropped is
removed there too. The build owner resolves these references directly into the frozen
snapshot. A direct launch, and a coordinator launch that names the ticket
revision (`expectedRevision`), refuses unreadable or over-budget images. A
coordinator launch without one takes the images that fit in order and names
each one it left out in the snapshot's coordinator brief, so no stage takes the
snapshot for the whole ticket. The coordinator adds its own guidance within
the remaining budget.

**Updated times.** Snapshots and creations carry `updatedAt`, so a leaf's
copy shows the command node's created and updated times. A leaf adopts the
board's time unless a change of its own, of any kind, is still queued. The
merged copy then holds content the board never had, so it keeps its own newer
time or moves one millisecond past the board's, never taking a board time: a
build launched with the board's revision is refused on that copy rather than
building the leaf's unsynced edits under it. When a leaf creates a ticket and edits it before the
next sync, the command node applies both in one batch and the edit refreshes
the time the creation brought. A change to only the board's own build or pull request links bumps
the ticket's `seq` without a field revision, so the copy's time follows. A
peer that predates `updatedAt` sends none: a creation then uses `createdAt`,
and a leaf refreshes its copy's time only when the snapshot changed it.

**Numbers.** A ticket's number is the command node's
([Ticket numbers](#ticket-numbers)). A leaf never sends one up.

**Order within a column is per machine.** Status syncs, but the order of
tickets within a column does not: `order` changes on every drag and status
move, so syncing it would make most drags conflict. Each machine keeps its
own order; a moved ticket goes to the end of its new column there.

**Where the work runs.** A ticket whose build pipeline or environment runs on
another machine carries `sync.work` (machine, pipeline, environment, pull
request). `start_build_pipeline` with a `nodeId` records it at once; the
leaf's own reports keep it current. The board's cards name that machine.

**The board's sync line.** Above the columns the board names each machine
that shares it, with its state: in sync, syncing, behind, offline (changes
wait here), update needed (its `ticket-sync` version range shares none with
this machine's) or failed (retried), and how
many leaf changes lost a conflict. On a leaf it names the command node its
copies come from (`get_ticket_sync_leaf_status`), with the changes waiting for
it and Share for older tickets, and each copy's card carries a small mark with
the command node's name. Nothing shows on a board no other machine shares.

**Older leaves.** A leaf that does not advertise `ticket-sync` is never sent
tickets; the board says to update it. Coordinator tools with its `nodeId`
work on its own board as before (see
[coordinator.md](coordinator.md#tickets-on-other-machines)).

**Detaching.** When a command node detaches, the leaf's copies of its tickets
become the leaf's own, keeping what they say, and nothing more is queued for
it. Each gets a new change sequence (`releaseReplica`), so the leaf's own
leaves receive it if it becomes a command node.
[Ticket numbers](#ticket-numbers) says what their numbers do.

**Removing a project.** Removing a project deletes that machine's rows of its
board: its tickets, the image files attached on that machine, its label
catalogue, its notes and feature plans (`KanbanRepository.deleteProjectContent`,
called first by `removeProject`, so a failure keeps the project for a retry;
user decision of 2026-11-14, to-do 5820, retired), with the delivery
sidecars of its deleted tickets. The remove-project confirmation says so.

`removeProject` first writes a content fence for the project
(`KanbanRepository.fenceProjectContent`, held by `KanbanProjectRemovalStore`
in `storage/kanban-project-removal.ts` as a tombstone in
`storage-deletion-fences`). Every writer that creates content for a project
checks it under the lease or transaction the delete also takes: creating a
ticket, applying a sync snapshot, recording a leaf's pairing, creating a
label, saving notes, creating a feature plan. So a write racing the removal
either lands before the delete (and goes with it) or is refused; a command
node neither applies nor acknowledges a leaf's change for a fenced project, so
it stays queued on the leaf with every change after it until the removal
settles. The fence outlives a completed removal and is lifted only when a
failed removal kept the project. Image ids are journaled
(`kanban-image-deletions`) in the commit that deletes their tickets and
unlinked from the journal; a file or sidecar that cannot be removed fails the
removal, keeping the project, and the journal lets a retry, even after a
restart, find files whose tickets are already gone. It is not a ticket deletion as far as sync is
concerned: no deletion is queued for a command node and no tombstone is
written (`forgetSyncProject` in `storage/kanban-sync.ts`). The removed
project's replica links, tombstones, pruned cursor, each leaf's pairing with
it and its conflicts are dropped. So:

- removed on a leaf, the command node's board and every other machine's
  copies stay; a re-added copy of the repository is a new project
  (`createProject` mints a new id), pairs again and receives the board's
  tickets in a full sync. Changes the leaf had already queued for the
  command node stay queued, because they name the command node's project;
- removed on the command node, its board is gone from that machine and it no
  longer sends that project to any leaf; each leaf's own project and its
  copies are that machine's to remove. A change a leaf queues for the removed
  project is dropped when the command node next collects (`NodeTicketSync`;
  from to-do 8111 task 2, retired 2026-11-16): project ids are never reused,
  so a project absent from a strict read of the projects store
  (`loadProjectIdsForCleanup`) is gone for good. The command node acknowledges it in its place, in order, so it no
  longer holds back the leaf's changes for other projects, and names the
  project in the acknowledgement's `removedProjects`; the leaf then keeps its
  copies of that board as its own, as when a command node detaches, and
  drops anything else queued for it. The sync result counts the dropped
  changes (`dropped`). When the projects store cannot be read, nothing is
  dropped: the changes from the first unknown project on stay queued and the
  sync reports an error and is retried. The leaf returns the actual discarded
  count, including queued changes beyond the collected batch. Only removed
  projects reached in the settled prefix are named in the acknowledgement.

**Rows left by earlier removals.** Before 2026-11-15 removing a project left
its board behind. Each backend start runs `sweepRemovedProjectContentAtStartup`
(`removed-project-content-sweep.ts`; from to-do 8111 task 1, retired
2026-11-16), which deletes the tickets, ticket image files, deleted-ticket
delivery sidecars, label catalogues, notes, feature plans and sync
bookkeeping that name a project no longer stored, and the Linear and GitHub completion comment records of
pipelines no longer stored (`sweepRemovedProjectRows`,
`storage/kanban-removed-projects.ts`). Each decision reads the owner store
strictly inside the lease or transaction that deletes, so a project added
meanwhile keeps its rows; an unreadable or invalid projects store, or one
holding no project, refuses the whole sweep and deletes nothing, and an
unreadable store being swept, or a missing or unreadable pipelines store,
skips only that step. Nothing is queued for a command node, and a machine
with nothing left over writes nothing.

Kanban tickets are not linked to Linear issues or GitHub issues (see
[Linear](#linear)), so removing a project changes nothing in either.
`storage/kanban-project-removal.test.ts`,
`storage/kanban-removed-projects.test.ts` and
`nodes/node-ticket-sync-project-removal.test.ts` cover it.

## Linear

A project uses Kanban or a Linear board, not both for one ticket: nothing
links a Kanban ticket to a Linear issue. Kanban stays the default, and the
coordinator's Linear tools say so.

**The connection is per machine.** A Linear connection is a personal API key,
stored on each machine that uses it (`linear-auth`, sensitive). It is never
returned to a renderer, a log or the model. Connection status carries a
16-character SHA-256 fingerprint of the key (`keyFingerprint`, from
`linearKeyFingerprint` in `linear/boards.ts`) so machines can tell whether
they hold the same key without exposing it. The connect dialog in a
project's Linear tab lists the machines the window can reach that have a
project for the same repository, and the window sends the key to each one
the user ticks (`connect_linear` through `invokeOnMachine`); each machine
checks the key with Linear itself. A machine is ticked by default only when
its status is known and it holds no key or this same one: one still being
checked, one whose status could not be read, and one holding a different key
are left for the user to tick, so Connect never replaces a key the dialog
could not see.

**A key copied from a machine the window cannot reach.** A leaf never reaches
its command node, so a window on a laptop cannot connect the home server. The
command node's Linear tab then shows which machines are connected
(`get_linear_node_connections`, read during sync), and Use it here copies that
machine's key once over the node link (`copy_linear_connection_from_node`,
which calls the leaf's link-only `export_linear_connection`). This is the one
exception to "credentials never travel"
([command-nodes.md](command-nodes.md#settings)): it runs only when the user
asks, only over the authenticated link, and the key is verified and stored
here like a typed one.

**Disconnecting disconnects everywhere.** `disconnect_linear` records the key's
fingerprint and the time (`linear-sync`), and sync carries it to every
machine. A machine clears its key when the fingerprint matches and its key was
connected before the disconnect, so a machine connected again afterwards
stays connected and a different key is left alone. The check and the clear
share the connection's storage lease (`clearLinearAuth` with a predicate), so
a reconnect saved while sync was reading the disconnects is judged on its own.
Until a leaf's next pass, the command node reports a reading of a revoked key
as disconnected (`nodeConnections`), so Use it here never offers it back.
Disconnects are kept for 180 days, at most 50.

**One board per project, by repository.** A project links to one Linear team
(its board), optionally narrowed to one Linear project in that team
(`set_linear_board_link`). The link is keyed by the project's repository
(`repo:<host/owner/name>`, `linearBoardLinkKey` in `storage/linear.ts`), so the
same repository's project on every machine uses it; a project with no Git
remote is keyed by its id and stays on its machine. A machine refuses a second
of its projects on a board another one already has, and sync keeps that rule:
when a synced link names the board another of the receiving machine's
projects has, the link changed last keeps it and the other becomes a
tombstone stamped now and naming the winner (`supersededBy`), so every machine
settles on the same owner (`mergeLinearBoardLinks`). The Linear tab of an
unlinked project shows a board picker instead of every issue the key can see,
and a linked one lists only that board's issues (`get_linear_issues` with
`projectId`).

**List and board views.** The Linear tab shows a project's issues as a list
grouped by workflow state, or as a board with one vertical lane per workflow
state, like the Kanban board. Lanes come from the board's states
(`get_linear_board_options`), so empty stages still show; an older node, or a
failed read, falls back to the states the issues are in. The Lanes menu hides
and shows individual lanes. The chosen view and hidden lanes are a renderer
preference per project and node (`linearViewPreferencesStore`); they change
nothing in Linear. Cards open the same issue detail as the list. Each card
shows its issue's labels, in Linear's order, as a chip with a dot in the
label's Linear colour (`issueLabels` on each issue from `get_linear_issues`,
read with `color` from Linear; a colour that is not a hex value gets a neutral
dot). Four are named and the rest fold into `+N`, whose tooltip names them;
an issue with no labels, or one read from an older backend that does not send
`issueLabels`, has no label row.

An assigned card shows its assignee's avatar in the top-right corner, as
Linear's own board does (`LinearAssigneeAvatar`). The issue reads carry the
assignee's Linear `avatarUrl` and `avatarBackgroundColor` as
`assigneeAvatarUrl` and `assigneeAvatarColor`. The backend keeps only an
`https:` image URL and a hex colour. Without an image, or when it fails to
load, the avatar is the assignee's initials on that colour (neutral when there
is none). The image loads directly from Linear's host, which the renderer's
`img-src` allows, with no referrer. The avatar's tooltip and accessible name
give the assignee, so the card no longer repeats the name as text; the list
and detail views show a small avatar beside it. An unassigned issue shows no avatar;
one read from an older backend, which sends only the name, shows neutral
initials.

**Moving a card.** Dragging a card to another lane moves the issue to that
lane's workflow state in Linear (`start_linear_move` with `stateId`, which
the backend refuses for an issue not on the project's board). The card moves
at once and goes back, with the reason, if Linear refuses. A card cannot be
dragged again until its move settles. A refresh that lands during a move wins
over its rollback, and Linear's answer is not applied over a newer read of the
issue (`updatedAt`). Only lanes read from
the board's states take a card, so a board whose states could not be read, or
a node from before board links, shows the lanes without dragging. While a card
is held the board stops snapping to lanes, because snapping fights the drag's
edge scrolling.

**Keeping the tab current.** Linear sends the tab nothing when an issue
changes, so the tab reads it again on its own (`linear-board-refresh.ts`).
Each node scope remembers the board it last read per project (the last 12
projects), and a reopened tab paints that at once instead of a loading
state. A background read then follows: when the tab mounts, when its node is
shown again after another node was (a hidden node's workspace stays mounted,
so it would otherwise keep what it showed when the user left), and when the
window regains focus (at most every 10 seconds). Only the tickets that changed
redraw. A background read that fails keeps the board on screen and logs
(`web.linear` `issues.refresh-failed`, `connection.refresh-failed`) rather
than showing an error, and one that a card move overtook is dropped, since it
may have read Linear before the move. The Refresh button's icon spins while a
background read is in flight; pressing it still does a full load.

**Reordering.** Under the "Linear board" ticket order (the default), lanes are
sorted by Linear's own manual order (`sortOrder`; issues without one last), and
a card dropped above or below another card lands there, in its own lane or
another. A line shows where it will land while it is held. The board sends the ordered issue ids and the drop anchor.
The backend reads the linked board and spreads new positions evenly between
the current neighbours, or one unit past
the lane's first or last card. Empty lanes get fresh increasing positions;
tied or exhausted gaps assign fresh positions to the destination lane as well.
Dropping on the header places cards first, gaps use the next card, and dropping below a lane's cards puts the card at
the end. A reorder within a lane is not announced unless it fails, when the
card goes back and the error names it. Under the priority or date orders a
drop only changes the lane, as before. A backend without batch commands refuses the drop.
The client rolls back without falling back to individual writes.

**Moving several cards.** Cmd- or Ctrl-click toggles a card's selection, and
Shift-click selects the run of cards in a lane from the last one picked. A
pill at the foot of the board counts the selection and offers Clear; Escape
or a plain click (which opens the issue) clears it too. Dragging a selected
card carries the whole selection, in board order, and the drag preview shows
a stack with the count; dragging any other card carries only that card and
drops the selection. The backend accepts one batch of up to 100 issues at a
time, including neighbours that need fresh positions. It writes serially
and shares a provider cooldown across clients. The board shows progress and
the issues that failed, changed or still need confirmation. Check and retry
reads uncertain writes and skips completed ones. See
[operation recovery](backend-operations.md#linear-board-moves).

**Right-click menu.** Right-clicking a board card or a list row opens the
ticket menu the Kanban board shares (`TicketContextMenu`): Open (the issue
detail, as a click does), Build… and Delete…. It acts on that one issue,
whatever is selected. Build… reads the issue (a build needs its detail) and
opens the build launcher over the board, so the board stays on screen; the
launch is the detail view's, including its check that no machine is already
building the issue. Build… is disabled, with the reason under it, while a
build of the issue runs, while build status from every machine is not known
yet, while loading a ticket for Build, or while another build is starting.
The launcher names the ticket. Delete… on the board or in issue detail asks
first, then calls `delete_linear_issue`. The backend checks the issue and
its active sub-issues against the linked board and refuses the delete if
it finds an off-board sub-issue or cannot verify the hierarchy. Linear's
`issueDelete` moves the issue and its active sub-issues to the trash for
30 days. The board refreshes after success to remove trashed sub-issues.
A project with no linked board offers no Delete. `delete_linear_issue` is
a new `kanban` command (no domain
version change); an older backend answers `unknown-command`, shown as the
failure toast. Coordinators have no delete tool.

**Sync.** `NodeLinearSync` (`nodes/node-linear-sync.ts`) runs on the command
node beside Kanban sync, at the same moments: a (re)connect, a leaf's project
list being read, shortly after a change here, and the minute reconcile (every
5 min for a leaf whose event stream has stayed continuous when neither side
uses Linear: no links, revocations or connection there, and no key, links or
revocations here; see [command-nodes.md](command-nodes.md#tickets-across-nodes)). For
each connected leaf it reads the leaf's links, disconnects and connection
(`get_linear_sync_state`), merges them here (for each link the side that
changed it last wins; a clear is a tombstone), and sends the merged set back
(`apply_linear_sync_state`). A change made on a leaf therefore reaches the
command node within a minute, and other leaves on the pass after. These link
commands and `export_linear_connection` are link-only
(`NODE_ROUTING_EXCLUDED_COMMANDS`) and check the caller is an attached command
node. An older leaf answers `unknown-command` and keeps its own links.

**Writes stay on the board.** `create_linear_issue`, `update_linear_issue`,
`delete_linear_issue` and,
with a `projectId`, `get_linear_issue` and `post_linear_issue_comment` refuse
an issue that is not on the project's linked board (its team, and its Linear
project when the link names one). `create_linear_issue` records its
`requestKey` and the issue it made (`linear-issue-creates`, at most 500), so a
retry returns that issue instead of creating another. Calls with one request
key run one at a time, so a concurrent retry finds the first call's record.
Linear has no idempotency key, but it takes a client-chosen issue id: the
issue gets one derived from the board link and request key
(`linearIssueCreateId`), so a retry after Linear accepted the create but the
record was lost meets Linear's uniqueness check, and the backend returns the
issue it already made.

**Coordinator tools.** `list_linear_issues`, `get_linear_issue`,
`create_linear_issue`, `update_linear_issue` and `add_linear_comment`
(`control-mcp/linear-tools.ts`; `list_linear_issues` with `options: true`
returns the board's states, labels and members) are offered to
coordinators, not to operator credentials. They run on the coordinator's own
machine with its own key; with a `nodeId` they act on the coordinator's
project on that machine through `invoke_on_node`. On another machine every
tool reads the project's board link there first and stops unless it is live:
a machine from before board links answers `unknown-command`, and its older
`get_linear_issue`, `get_linear_issues` and `post_linear_issue_comment` would
ignore `projectId`. `add_linear_comment` is not idempotent: a retry posts
again.

**Decisions behind the design** (from to-do 7767, retired 2026-11-16):

- *Kanban first is said in the tool descriptions, not the coordinator's
  context prompt.* Each Linear tool says Kanban (`list_tickets`) stays the
  default board and to use Linear when the user works from Linear or names an
  issue, and an unlinked project answers "no Linear board linked". A context
  line would cost every coordinator turn for projects that never use Linear;
  if coordinators are seen reaching for Linear unasked, a prompt line is the
  next step. A per-project "Linear is the source of truth" switch was not
  asked for and nothing depends on it.
- *Board-link sync is its own small service.* `NodeLinearSync` swaps the
  whole (small) state each pass instead of adding a third record kind to
  Kanban sync's cursors and outbox: a machine has one link per repository, so
  a full read is simpler to reason about. The cost is that a leaf's change
  waits for the command node's next pass (at most a minute).
- *A synced link names no project*, because project ids differ between
  machines; lookups go by the repository key.
- *A status read keeps when the key was connected.* `get_linear_connection`
  refreshes the viewer but not `connectedAt`, since a disconnect made
  elsewhere is compared with it; rewriting it would let a status read undo a
  disconnect.
- *Only non-secret state syncs* (links, disconnects, the connection's
  fingerprint and viewer name), and each machine keeps working with Linear
  when it is cut off from the others.

**Verification.** Every path has deterministic tests with real storage and a
faked Linear API and node link (`linear-boards.test.ts`, `linear.test.ts`,
`linear/merged-label.test.ts`, `environments/delete-tickets.test.ts`,
`commands-registry-linear.test.ts`, `nodes/node-linear-sync.test.ts`,
`control-mcp/linear-tools*.test.ts`), and `linear-two-machines.test.ts` runs
the whole two-machine sequence through the real command handlers and the
command node's real sync: connect and link on a leaf, a sync pass, Use it
here, a board read, disconnect everywhere and reconnect. It also runs a leaf
without a key whose label and comment the command node writes, and
`linear/completion-comments.test.ts` covers the comment queue. The same sequence on
two live profiles with a throwaway Linear key, and the board labels and the
`merged` label in the user's real workspace, are in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).
The board's labels are covered by `LinearIssueBoard.test.tsx` (an issue with
labels, one with none and one with many).

### Linear files

A file added to a Linear issue is a link to `uploads.linear.app` in the issue's
Markdown (or an attachment there). That host answers 401 without the
workspace's key, and a restricted container cannot reach it at all. Only the
backend holds the key, so the backend reads the files and never hands the key
out. Code: `packages/protocol/src/linear-files.ts` (recognising links) and
`apps/backend/src/core/linear/` (`issue-files.ts` and the `files-*.ts`
modules).

**What may be read.** Nobody names an arbitrary file. Each read fetches the
issue live and serves only the files that its description, comments or
attachments refer to. An issue on the linked board is eligible. Off-board
access is limited to the Linear issue of the credential's own Build attempt.
For a general environment connection, the latest Build determines whether
there is a source issue.

**Agents** get ordinary files under `.orkestrator/linear-files/<issue>/`.
The backend checks the exact destination against Git's ignore rules and index
before writing through confined workspace helpers. The backend resolves the
current worktree or container under the mutation fence after fetching each
file. A canonical URL supplies the filename stem. If the URL has no extension,
the backend can infer one from the file metadata or label and reuses the path
on later downloads. Download results keep the attachment name alongside its path.

- **Before a Build** started from Linear, Orkestrator stages live files named
  in the ticket snapshot's description, acceptance criteria and selected
  comments. The prompt lists the paths and gives a reason for each failure.
  Decodable raster images join the ticket snapshot as resized WebP within
  the prompt's image budget. Pause and Cancel interrupt preparation before a
  session opens.
- **`download_linear_files`** is available on writable environment and pipeline
  connections when the environment's build came from Linear or the project has
  a linked board. OpenCode registers a session-specific file connection
  for writable pipeline turns. The backend verifies its signed attempt
  credential on every call. Closing the attempt cancels its downloads and
  waits for active writes to settle. Read-only, graph activation, subork and
  shared broker credentials cannot publish files.

The backend checks membership across the paginated live issue before applying
the 50-file batch limit. It counts bytes from rejected streams toward the
200 MiB issue budget. Each file can use up to 50 MiB. The Build and tool
deadlines are three minutes and 50 seconds respectively, including the write.
A container writer stages the contents before the backend authorizes
publication. The key goes only to `uploads.linear.app`, and redirects to
other HTTPS hosts carry no Linear credentials.

**The Linear tab** pages through `get_linear_issue_files` when an issue opens
and refreshes after a comment with file links is posted. Linear signs the links
for ten minutes so the tab can render images. A download
reserves the browser tab at the click and requests a fresh signed link for
that file. The backend checks the file host's response before the tab
navigates, so the app can display a refusal. Older nodes without the board or
file commands open the unsigned link. Linear signatures are stripped from
the Build snapshot, including links already pasted into a description or
comment.

**Decisions.**

- *The backend downloads, rather than agents receiving signed links.* A signed
  link would need no tool, but it would sit in prompts and transcripts as a
  working link, would expire inside a long build, and a restricted container
  could not fetch it.
- *Both a download before the Build and a tool.* The first needs nothing from
  the agent; only the second covers resumed builds, later files and environments
  that no pipeline started.
- *Each machine uses its own key.* A build running on a machine that is not
  connected to Linear says so in its prompt; no key or file crosses a node link.

**Outstanding live check.** Linear files have run only against a faked Linear
API and file host; agents may not use the user's Linear workspace or key. Not
yet observed on real Linear: whether the file host accepts a personal API key
(Linear's documentation shows only an OAuth bearer token), whether it redirects
downloads, and whether signed links cover files in descriptions, comments and
attachments. The check is task 3 of
[8174](../todo/cross-cutting/8174-linear-board-labels-and-merged-label-live-checks.md),
which also says what to do if the file host refuses the key. Its steps are in
the [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md),
item "8174 task 3".

### Merged builds label their issue

When a build started from a Linear issue (pipeline source `linear`) has its
pull request merged, the issue gets a label named `merged` in Linear. The
rule is in `apps/backend/src/core/linear/merged-label.ts` and the Linear calls
in `linear/issue-labels.ts`.

- **Which label.** The issue's labels are read first; if one is already named
  `merged` in any case, nothing is written. Otherwise the label is looked up
  by name, case-insensitively (`issueLabels` filtered with `eqIgnoreCase`),
  among the labels the issue's team can use: a label of the issue's own team
  first, then a workspace label. Other teams' labels and label groups (which
  Linear refuses to apply) are skipped. When none exists, a team label
  `merged` is created on the issue's team (`issueLabelCreate`) and then
  applied.
- **Existing labels are kept.** The label is added with `issueAddLabel`,
  which adds one label without replacing the others, so a concurrent edit in
  Linear is not overwritten either.
- **Only on a merge, only for Linear builds.** A Kanban or GitHub-issue build
  never reaches Linear, and neither does a pull request closed without
  merging. A pipeline must have run the PR stage and persisted that exact
  PR URL (`shippedPullRequestUrl`); a reused environment's previous PR is never
  evidence for its new build. Older pipelines without this evidence are safely
  skipped until their own PR stage re-detects the PR.
- **Who notices the merge.** Every merge writer only queues the label: the PR
  monitor's terminal follow-up for a confirmed merge
  (`PrMonitorRuntime.resumeTerminalEffects`), the build finding its pull
  request already merged (`persistPullRequest`, through the pipeline option
  `onPullRequestMerged`), environment deletion when the environment recorded a
  merge (`environments/delete.ts`, before the pipeline records go), and a sweep
  at backend startup that queues merges recorded on environments that
  still hold a Linear build and restarts the drain for records an earlier
  process left pending. Failed environment reads or enqueues do not skip the
  remaining builds; an incomplete sweep is retried at the next monitor sync.
  The backend's explicit merge command also queues before reconciliation.
- **Linear failures never block.** Queueing is a local write
  (`linear-merged-labels`, one record per issue and pull request, owned by
  `BackendRuntime.linearMergedLabels`); nothing on the merge or deletion path
  waits for Linear. A failed attempt (Linear down or refusing, or the issue
  gone) is logged as
  `[linear] merged-label.failed` with the reason and retried after a minute,
  doubling to at most an hour, until it lands; pending records survive a
  restart and the environment's deletion. Each attempt has a cancellable
  30-second overall deadline, including response bodies and pagination, so one
  stalled job cannot hold the queue. Storage failures re-arm a one-minute
  fallback retry even without a new merge event. A landed label is logged as
  `merged-label.applied` with how it landed (`added`, `created`,
  `already-present`).
- **Once per pull request.** The record stays after the label lands, so the
  monitor, the build and the sweep reporting the same merge label the issue
  once while retained, and a label the user removes afterwards is not put back
  on replay of a retained record. Applied history is pruned first above the
  500-record target; unapplied durable obligations are always retained, including
  when an environment is deleted during an extended Linear outage.
- **Which machine.** The label is added by the machine where the build ran,
  with that machine's Linear key. On a machine without a Linear connection it
  stays due (`merged-label.waiting`) and is landed as
  [Builds on a machine without Linear](#builds-on-a-machine-without-linear)
  says.

### Completion comments on Linear issues

A build started from a Linear issue comments on it as it ends: `✅` when it
completes (with what was delivered) or `❌` when it fails or is cancelled
(`postCompletionComment` in `build-pipeline/service-recovery.ts`).

- **Once per ending.** Each comment carries a hidden marker naming the
  pipeline, and a completion has its own marker, so a build that failed, was
  retried and then completed gets both comments, and repeating either ending
  adds nothing. A post looks for the marker first, so a lost answer is never a
  second comment.
- **The ending is queued before posting.** There is one
  `linear-pending-comments` entry per pipeline, holding the latest ending.
  The queue holds up to 500 entries and limits local comment text to 10,000
  characters. The queue survives restart and environment removal. Direct retry,
  background posting and the relay share the same lease. A later completion
  replaces a queued failure. A successful post leaves a receipt in the queue
  until the posted comment and pipeline status are reconciled. Linear failures
  are retried after a minute, doubling to an hour. Startup restores comments
  from retained terminal snapshots with a failed comment status. Project
  removal revokes leases and deletes pending writes.
- **A merge ends conflict resolution.** GitHub reports a merged pull request's
  mergeability as unknown for good, so a build still resolving conflicts when
  its pull request merges completes then, and comments.
- GitHub-issue builds have the same guarantees through their own queue
  ([Completion comments on GitHub issues](#completion-comments-on-github-issues)).

### Builds on a machine without Linear

A Linear issue's launcher can build on any connected machine, but the Linear
key is only on the machines the user connected. What a machine without a key
owes Linear (labels and completion comments) stays in its own queues, and its
command node writes it (`linear/write-relay.ts`):

- **The command node takes, writes and reports.** A leaf never reaches its
  command node, so after each Linear sync pass (a reconnect, or the minute
  reconcile) a command node that holds a key calls the leaf's link-only
  `claim_linear_writes`, makes each write with its own key, and reports it
  with `settle_linear_writes`. The key never travels. This does not hold up
  link sync.
- **The command node authorizes the board.** The repository must have its
  Linear board linked on the command node. A link learned through sync carries
  no write authority. The command node resolves the issue using Linear and
  checks its team and, when configured, its project. Relayed comments use
  fixed text for completion or failure. Titles and error text stay on the
  build machine.
- **Leases.** A poll takes at most eight writes, with slots for both queues
  when both have work. Each lease expires after five minutes and belongs to
  the attached command node that took it. The command node rechecks the lease
  immediately before mutation and bounds the operation by the remaining
  lifetime. A report with an expired or replaced lease leaves the new work
  intact. Linear failures go back to the leaf with retry backoff.
- **A leaf with a key claims nothing out**: it writes for itself, and
  connecting Linear on a machine writes what waited there at once.
- **A version mismatch leaves the queue intact.** Both machines need the
  leased relay. An older leaf may answer `unknown-command` (`relay.older-node`). With no command node holding a key, writes
  wait until a machine is connected.

*Why the command node writes rather than handing out its key:* a key leaves a
machine only when the user asks ("Use it here"), and copying it to every build
machine would widen who holds it. Relaying moves the repository and issue
identifiers, lease metadata and the type of write. A write can wait until the
next sync pass.

*What was wrong before (found 2026-11-25):* each machine wrote only with its
own key, and builds had moved to machines without one. On one such machine a
label had failed 55 times with "Linear is not connected on this machine", while
the connected machine's labels all landed; a comment that failed was never
retried and went with its environment.
