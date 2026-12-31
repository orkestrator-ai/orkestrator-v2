# Backend-owned operations

A window can disappear after sending a mutation and before receiving any
reply. The owning backend admits and runs the work. A second authorized
client can observe it without the first client's memory or event stream.

## Contract for a domain

1. Route preview, start and reads through the same node scope. Resolve the
   installation, generation and authority in the backend. A workspace adapter
   must name the single action it authorizes. It must never accept a generic
   operator envelope. Use a versioned command with required fields for any
   safety precondition. If that command is unavailable, fail closed.
2. Validate intent in the action parser. Bind a request ID to authority,
   action and target scope and fingerprint the canonical intent, including
   what the user reviewed. The dispatcher checks for replay before preparing
   the target. Under the public operation store lease, check again for replay,
   reject conflicting reservations across authorities, then publish the row.
   An identical key and intent reconnect, even after the target disappears.
   Changed intent conflicts. See [request keys and retention](public-cli.md#request-keys-and-receipts).
3. Keep execution in the domain. A prepared mutation can set `background`
   to return after the running record is durable. Use the operation handle to
   persist stages before external work and outcomes after it. Record the
   identity of the item in flight when completion could be uncertain.
   No component, transport or observer owns cancellation.
4. Project the authorized row with `operationStatus` and the protocol's
   `OperationStatusSchema`. The tuple of installation and operation ID
   identifies the work. The stage describes the step, and state gives the
   current outcome. Each persisted update increments revision for that
   operation under the same lease. Older records read as revision zero.
   Return domain-specific available actions and a bounded projection of
   counts, IDs and fixed outcomes. Exclude names, paths, free-text errors,
   prompts, credentials and provider identifiers.
5. Read a fresh snapshot on mount, reconnect, missed updates and after an
   uncertain response. Scope lookup by authority and either request key or
   latest operation on the target. Reconcile before projecting. Serialize
   reads or discard stale responses by identity and revision. A missing or
   expired receipt does not establish that an effect never ran. Never
   automatically replace an uncertain key with a fresh one.
6. Register recovery with the reconciler. Settle only from evidence specific
   to the operation. When cancellation is supported, keep observing until a
   stop is confirmed. Otherwise expose no cancel action. A client that stops
   observing only releases its own subscriptions and timers.

## Project removal

Both deletion dialogs use the projects domain on the project's node.

- `get_project_removal({projectId})` discovers active or latest retained
  operator work, even after a reload. With `requestId` it looks up that
  exact request. The snapshot reports installation, operation and a review
  when the project still exists and is available. The review counts hidden
  project homes too. Its token binds the installation, project revision and sorted
  membership including home flags.
- `start_project_removal({projectId, requestId, namespace, token})` returns
  the operation ID. A stale set is refused before deletion. The reviewed
  objects are captured once. The CLI's explicit cascade captures its set
  during preparation. Control MCP cannot cascade. Legacy `remove_project`
  waits for the same service and only accepts an empty project.
- While `refresh` is available the dialog reads once a second. Close stops
  polling. There is no cancellation for removal. Each environment uses the
  normal deletion queue and cleanup ledger. The records stage removes session
  mappings and buffers without issuing any vendor history deletion.
  Progress includes aggregate totals, at most 50 completed details within
  3,500 bytes, an omitted count and the in-flight ID when applicable.
- The reviewed registration is held. Workspace `update_project` refuses
  an edit while a removal is active, and storage refuses every edit once the
  removal fence is written. Execution compares the project's revision with
  the reviewed one before each environment, again under the project lock
  after fencing, and in the registration delete itself. An edit that landed
  anyway (between preparation and admission, or from a writer that does not
  consult the ledger) stops the removal with `revision-conflict` before its
  next side effect; what was already deleted is reported.
- Every cleanup step runs before the registration row is deleted, and each
  is idempotent. A cleanup failure keeps the project, lifts the fence and
  fails the operation; a new reviewed request finishes it. So a missing
  registration means cleanup completed, which is what the restart
  reconciler relies on.
- The ledger and snapshots carry fixed text only. The cause of an
  environment, fence or cleanup failure is logged on the owner under the
  `public-api` area (`project-remove.*` events, with operation and
  environment IDs).
- A failure retains the project. A create that wins the environment lock
  leaves the project registered. A later create encounters the removal fence.
  Only an empty, fenced project reaches registration cleanup. A stale
  reconciler cannot release a newer operation's fence.
- After a restart, reconciliation checks the recorded process identity
  before treating another generation as dead. A never-started admission is
  interrupted. A missing registration after execution confirms removal.
  Otherwise the project is kept and any unconfirmed item is reported as
  unknown. The `review` action means inspect the remaining set and explicitly
  confirm a new request. Replaying the old key only returns its outcome.
  Environment cleanup already journaled has its own recovery lifecycle.
  A previous-generation `environment.delete` whose recovery stopped with a
  recorded error, and which is not in flight in this process, is settled
  `interrupted`, so it does not hold project removals busy indefinitely.
- A node whose projects domain predates these commands (version 1) cannot
  serve them. The dialog fails closed there: it explains that the node must
  be updated and offers no deletion. It never falls back to deleting
  environments from the window.

## Reviewed prompts, session forks and one-shot terminal launches

The workspace commands in the native-sessions domain use the same ledger.
They require the installation and namespace returned by `get_tab_action`.
The node scope chooses the machine. The handler fixes the authority and action.
A node without these commands cannot accept the action. A client that loses
the response looks up its original key. `list_tab_actions` returns the latest
operation per tab and kind in an environment, up to 50, prioritizing running
work and unfinished adoptions. Reconnect, focus and remount read this snapshot.
The renderer owns focus, draft edits and terminal dimensions.

- `start_reviewed_prompt` checks the native session mapping and the last
  assistant message before and after applying Build mode. A structured plan
  must match the provider's current plan reference and Markdown. The dispatch
  lease checks the conversation, previous dispatch and required mode again,
  and a dispatch parked for retry keeps those guards. The review hash covers
  each part's text, so an edited message invalidates the review. Implement
  accepts a session already in Build, so a retry after a refused dispatch
  works; a failure before anything was sent switches the session back to
  Plan. A pending or failed plan card refuses Implement, and the generic
  approval prompt is accepted only without a plan or with a finished one.
  Address All uses the review tab's existing flag and a fixed follow-up.
  A coordinator accepting a Codex or Cursor plan uses the same checks and send
  (`reviewed-prompt.ts`), so its answer and the user's cannot both start work;
  that send is not recorded as the user's.
  Claude tmux serializes transcript and mode checks with input; the review
  tail ignores slash commands, tool results and system lines, and a session
  being stopped or replaced refuses the send. An agent PTY cannot prove the
  agent is ready or in which mode, so a terminal's Address All only fills the
  editable compose draft for the user to send.
- `start_session_fork` saves the returned child and controls privately, then
  adopts that child and publishes a new tab without the source opening prompt.
  Only the call that performed the fork receives the source prompt's draft
  text; a replay or receipt read never carries it. Collection keeps a
  namespace while a recorded fork still waits for adoption.
  `finish_session_fork` can complete a recorded adoption after a restart.
  If the provider may have forked but the backend never recorded the child,
  inspect provider history. Recovery never calls the provider's fork again.
- `start_tab_launch` waits for setup, then uses the terminal job and bootstrap
  services. Setup handoffs reserve one launch per startup generation; a
  startup launch stopped before its effect is reclaimed under the same
  request after a restart, and one that may have written is left for the
  user to inspect. A launch refuses a PTY that is already bootstrapped or a
  tmux session already running instead of reporting it as its own delivery.
  Each launch is a new request, so a closed tab's id can be launched again.
  A successful receipt confirms submission to the PTY or tmux. It says nothing
  about the command's exit status or completion of a model turn. Reconnecting
  a dead shell carries no command. Interactive sign-in and approvals still
  require the person at the terminal.

A restart checks the recorded owner and the native dispatch journal. Without
proof of submission, a receipt that reached an external effect asks the user
to inspect the tab. A request id the dispatch journal has retired is treated
the same way: it may have run. A request stopped before submission can be reviewed
again. An operation never stores the command, plan or provider session ID in
the receipt.

## Project notes

One text per project, written by the user on the Notes page and given to every
agent that works on the project. The limits, the record shapes and the one place
that writes notes into a prompt are `packages/protocol/src/project-notes.ts`.
Notes never reach a log: sizes and revisions only.

### The Notes page

The project's Notes tab (`components/kanban/ProjectNotesView.tsx`) switches
between two views of the text on screen. **Read** formats it as Markdown and
**Edit** is the plain text, so what is saved is exactly what was typed. It opens
on Read, or on Edit when there is an unsaved draft or nothing is written yet.
Read shows the draft when there is one and says so.

- Notes can come from another machine or from the coordinator, so Read follows
  the rules for agent mail: pictures are named and never fetched, and only
  valid `http(s)` addresses are links.
- The Markdown renderer stops at 32,000 characters. `notesSections` cuts longer
  notes between blocks and formats up to 16 parts; what follows them, and any
  single block over the limit, is shown as written. A part brings the link
  definitions it uses from other parts; a footnote works only within its own.
- The reader and the editor each scroll themselves and span the pane, with the
  text in a column of 80 to 90 characters. The warnings above them take at most
  40% of the page and scroll on their own.
- The header says who last saved the notes, when and on which machine, from
  `list_project_notes_versions`. It says nothing when the machine does not know
  that command, the read fails or the answer is about another revision.
- Save is also Cmd+S on macOS and Ctrl+S elsewhere. **Discard changes** deletes
  the draft after a question, and waits for a save under way: until that ends the
  draft is the only copy of a text that may not be saved.
- From 80% of the 32 KiB that agents are sent whole the page shows how much is
  used, and past it by how much the notes are too long. That never blocks a save.

### Saving

Project notes use a single SQLite compare and write. The editor sends the
revision it edited to `commit_project_notes`. Missing notes start at zero and
legacy notes at one. A stale write returns the current note and revision.
Identical content acknowledges a lost reply without advancing the revision.
The legacy command can create notes or acknowledge identical text. Replacing
existing text requires the checked command; the refused text is kept as a
version for the user to choose from, so an older app loses nothing. Only the
editor reads recovery drafts. Agent prompts read the saved note. A text can have
at most 8 Mi characters, which is also the most that is sent between machines;
the editor says so and keeps the longer draft.

A project's main coordinator saves with its `save_project_notes` tool
(`save_coordinator_project_notes`). It passes the revision it read; a stale one
is refused with the current text. It works only while a turn the user started is
running: mail, a timer, another agent and a status wake never start one. There
is no approval card, because the user's request is the approval and the earlier
text is kept. Side agents and workers only read.

### Earlier versions

`ProjectNotesStore` (`storage/project-notes.ts`) keeps the text a write replaces
in the same row and the same write: the last 20 versions, cleared notes
included, each with its time, its machine and who saved it. None is dropped for
its size. The Notes page lists them in **History**, shows one and restores it; a
restore is a new revision, even of the text already in use. A version that was
set aside rather than replaced is marked, does not count toward the 20 and waits
for the user to use it or to keep the current notes. It also stops waiting when
its text becomes the current notes in another way, such as a sync. Every read of
the notes says how many wait (`undecided`).

### Which agents get them, and when

Every agent that is given the notes keeps them for its whole conversation: it
gets them again when they change and when its context is compacted.

| Agent | A prompt carries them when | Where in the prompt | After a compaction in a turn |
| --- | --- | --- | --- |
| Main coordinator, side agents | It does not hold the current revision, or its context was rewritten since | In the coordinator context block | Yes |
| Agent tabs in an environment (Task, Interactive, job, the Fix tab of a Multi Review) | The same | A system-instructions frame after the prompt, which the transcript leaves out | Yes |
| Claude in tmux | The same | The same frame | Yes |
| Agents of build pipelines (their reviewers included) and graphs | Each stage's prompt | Beside the ticket | Yes |
| Reviewers and consolidation of a Multi Review | Never | | Yes |
| Agents a shell command starts | The first prompt, when the launch has one | The frame names a file, `.orkestrator/project-notes.md` | No: the agent can read the file again |
| Suborks, feature planning, goal checks | Never | | No |

- `native-agent/project-notes-delivery.ts` decides for coordinators and native
  tabs just before a turn is journaled, and what was given is journaled with the
  session (`projectNotes`), so a turn that never left does not count. "Rewritten"
  is the provider's context generation (`contextGeneration`): Claude, Codex, Pi
  and Cursor report one on `/activity`, and OpenCode's is its newest compaction
  and staged undo. A provider that reports none (Grok) gets the notes again after
  20 turns (`NOTES_REFRESH_TURNS`). Codex reports none before its first turn and
  after an idle detach: the first one it reports becomes the one to compare with,
  and a different one after a detach gives the notes once more. A failed read
  changes nothing.
- A change of the notes alone never touches a running turn: it arrives with the
  next prompt, or with the next compaction if that comes first. When the user
  removes the notes, an agent that had them is told once, with its next prompt.
- A provider command (`/review`) parses its whole prompt and carries nothing. The
  next ordinary prompt does.
- `tmux/project-notes.ts` follows the same rule for a Claude tmux tab and keeps
  what the conversation holds in the session's hook directory, so a restarted
  backend knows. That directory goes when the tab is closed, so a resumed
  conversation gets the notes once more. `/clear` sent from Orkestrator counts as
  a rewritten context; one typed into the pane is not seen.
- A shell command line is typed into an interactive shell, where a tab or a `!`
  in the notes would act, so `launch_terminal_job` writes the file and the
  prompt names it (`terminal-project-notes.ts`). When the notes were removed
  meanwhile or the file cannot be written, the launch goes on and its prompt
  does not name the file, so no agent is sent to an earlier text. The file is
  written again before every launch whose prompt names it. An agent terminal
  opened without a prompt gets nothing, and Grok's terminal takes no prompt.
- Up to 32 KiB goes whole. A longer text is cut there and says so, and
  `get_project_notes` reads the rest; every native agent and coordinator has
  that tool. Pipelines, reviews and graphs send the whole text, as before.
- Each line of the notes is quoted after a `|`, and a tag of Orkestrator's in
  them loses its bracket, so notes cannot close the context block or pass for
  another section of a prompt.
- A project without notes adds nothing. The top-level Orkestrator coordinator
  gets no project's notes, and the read tool answers for the caller's own
  project only.

### When the notes cannot be read

Reading the notes never stops a prompt. `prompt-project-notes.ts` reads them for
every prompt; when that fails it logs `project-notes.read-failed`, without any
of their text, and the prompt goes out as it was written.

- Nothing is journaled for that turn, so the next prompt of a coordinator, a
  native tab or a tmux tab that can read the notes decides as if this one had
  not been sent: it carries them unless the conversation already holds them.
- A pipeline stage or a graph's agent runs without them, and the next one reads
  them again.
- A shell launch reads them once more just before its line is typed. If that
  fails too, the prompt does not name the file, and the file is left as it is.
  A startup launch that is tried again is the same launch whether or not its line
  names the file, so notes that come, go or become readable in between do not
  stop the retry. A line that only the reference makes longer than a launch may
  be goes out without it.
- A session whose notes are kept ready for a compaction keeps the text it was
  handed. This read logs the same warning, the only one for a Multi Review,
  whose prompts carry no notes. A provider that did not take the text is
  `project-notes.hand-over-failed` instead.
- No agent is told that the notes were removed. Damaged notes read as none on
  the Notes page, but as a failure here (`unreadable: "throw"`).

### After a compaction in the middle of a turn

A long turn can be compacted many times before anyone sends a prompt, so the
notes are put next to the agent ahead of time and the provider's own side adds
them. Before each prompt that names a project
(`ProviderSendOptions.notesProjectId`), and when the notes change while a turn
may be running, `native-agent/compaction-notes.ts` hands the current text to
whatever runs the session: a bridge through `POST /session/:id/project-notes`,
OpenCode's provider directly, a tmux tab as a file. Holding it changes nothing
the agent sees. What was added, and to which context generation, is read back
before the next prompt (`GET` on the same route), so that prompt does not repeat
it. The text says that the context was compacted, that nobody needs to answer,
and quotes the notes as a prompt does. It starts no turn, ends none, and no
transcript shows it.

| Provider | How a compaction is noticed | How the notes get in during a turn | Limits |
| --- | --- | --- | --- |
| Claude (native) | The `SessionStart` hook with source `compact`; the `compact_boundary` frame confirms it | The hook's `additionalContext`, in the first request after the compaction. Claude Code keeps only 2 KB of a hook's text over 10,000 characters, so longer notes go out in numbered parts, one hook each (`claudeHookParts`) | None known |
| Claude in tmux | The same hook, from the workspace's hook script | The same, from the file the backend keeps in the session's hook directory. `PreCompact` copies it, so every part and the receipt are of one text, and the receipt is written once all parts were given | A tab started by an older version has no such hook until it is started again |
| Codex | The completed `contextCompaction` item | `thread/inject_items` with a developer message | It arrives one request after the compaction. If the first answer after it would have ended the turn, the model is asked once more in the same turn. After `/compact` the next prompt carries them |
| OpenCode | `session.compaction.started` | A `synthetic` message with `delivery: "steer"` and `resume: false` | A very quick compaction can put it one step later. After `/compact` on an idle session the next prompt carries them |
| Pi | The SDK's `compaction_end` event | A custom message with `display: false`: steered into a run that goes on, else appended without starting one | None known |
| Cursor | The `summary-completed` update | `run.steer()` with a system-instructions frame, the only way its SDK has | One that comes too late for the run is not sent as a follow-up; the next prompt carries them, as after `/compact` |
| Grok, Antigravity | Not reported | None | The next prompt after 20 turns |

- Rules for a bridge that serves the route: both methods answer for an unknown
  session (`POST` holds the notes for it), and never touch, hydrate or start
  anything. `POST` is signed; `GET`, like every read, is not
  (`bridgeRequestNeedsAuthority`). Only 404 or 405 means that the bridge has no
  such route.
- At most once per compaction, also when Codex reports one twice or with both
  its item and `thread/compacted`. An addition that failed, or whose turn was
  stopped before the model can have read it (Codex), does not count: the next
  prompt carries the notes.
- Notes a stopped OpenCode run left waiting in its inbox are withdrawn before the
  next prompt when they are not the current ones.
- The short prompt that continues a turn after a provider error or a usage limit
  carries no notes, but names their project, so a compaction in the continued
  turn is covered too.
- Provider recordings (`ORKESTRATOR_PROVIDER_RECORD_DIR`) leave the added text
  out (`withoutCompactionNotes`).
- Each compaction adds the notes and about 430 characters around them, plus two
  for every line. With notes at the 32 KiB limit that is about 34,000
  characters, and at most about 66,000 when every line is one letter.
- A backend that restarts in the middle of a turn no longer hands a change to
  that turn's agent; a compaction then gives the text it was handed last, and the
  next prompt the current one. Tmux tabs are followed again as soon as their tab
  is attached.

### Sharing between machines

The command machine keeps one text per project the same on every connected
machine that has the project, paired as ticket sync pairs projects
(`nodes/node-project-pairs.ts`, [tickets.md](tickets.md#sync-across-machines)).
`NodeNotesSync` (`nodes/node-notes-sync.ts`) runs when a machine connects, when
notes or projects change on either side, and with the periodic node check, so a
machine that was offline catches up. It compares digests and transfers a text
only when the other side lacks it.

- For each machine the command machine remembers the last text both held. A
  side that still has that text follows the other one. There is no queue of
  changes to lose: a failed or repeated pass compares again.
- It also remembers a text it sent until the answer arrives. If the answer is
  lost and that machine's notes were edited since, even back to the text shared
  before, they count as changed there and are not overwritten.
- A machine that has no notes takes the other's.
- When both changed, or two different texts meet for the first time, the command
  machine's text stays current on both. The other text is kept on both as a
  version set aside under its machine's name, and each machine's Notes page
  offers it. Keeping the current notes settles it on that machine only; using
  the other text makes it current everywhere.
- A machine whose Orkestrator has no notes sync is skipped and keeps its own
  notes. A text over 8 Mi characters, saved before there was a limit, stays where
  it is, and the Notes page there says that it is not shared until it is shorter.

## Settings saves

The two settings dialogs use `save_workspace_settings` and discover progress
with `get_settings_save` on the owning node. Reads select the latest operation
for the operator and target or one request ID after a lost reply. A replay
uses the original namespace, request ID and intent. Closing a dialog stops
polling and leaves the backend responsible for the admitted work.

- Each edited field carries its previous value. Lists and agent settings are
  each compared as a unit. Under the project and configuration locks the
  backend checks both groups before writing either. Repository configuration
  lives in a file and project metadata in SQLite. A failure between writes
  can leave only the repository settings saved. Review the recorded stage
  and reopen to compare saved values before submitting another edit.
- The environment lifecycle queue serializes a save with runtime changes.
  One environment update records the name, branch result, domain list, ports
  and agent settings. Ports wait for start or rebuild. The network service
  checks effective policy and applies the latest saved configuration.
  A failed live update can be retried separately. A branch retry requires
  the original checkout binding and a confirmed source ref. Both retries
  require the latest operation and matching runtime. If a backend dies
  during a rename, inspect the checkout before making another change.
- A request refused before admission (an invalid value, a busy or local
  environment, a concurrent save, a stale retry) throws the typed
  `settings-save-rejected` error and records nothing, so the dialog frees
  the form for a corrected save under a new request ID. Only an uncertain
  reply keeps the original request ID for a replay.
- The save rechecks the admitted runtime inside the lifecycle queue, so a
  rebuild queued ahead of it (including ahead of a network retry) refuses
  the save as `runtime-changed` before any effect. The Git rename runs
  there too, outside the shared environments lease; the record write then
  rechecks the edited fields, runtime and rename identity, and marks the
  branch for review if it cannot record a rename that already happened.
- Outstanding outcomes (a failed network update, an unconfirmed or
  interrupted rename) are carried from the predecessor read under the
  admission lease, so a save that finished in between is never skipped.
- Progress is tracked in memory as well as in the ledger. A ledger write
  that fails after an effect reports a partial outcome at the stage reached,
  never a rejection. A save whose first progress write fails is settled as
  failed; if that fails too, the owning process settles the abandoned row on
  its next read. Failed saves carry a fixed, content-free error code and
  message; the cause of an unexpected one is logged.
- A dialog advances its saved baseline only from a settled receipt of its
  own submission, including one recovered after a lost reply, and only for
  the fields the receipt proves were written. Environment names are compared
  in their stored (slug) form.

## Environment work

The environments domain at version 2 exposes four workspace commands for
launch and lifecycle work. Local and forwarded clients use the same commands
on the selected machine. When the owner answers the read-only
`get_environment_work` preflight with "unknown command" (a peer on the
previous release), the client uses that peer's legacy commands for start,
stop, restart, delete, fork and ordering (`arrange_environment` falls back
to `reorder_environments` with the displayed order). A create cannot be
split safely across legacy commands, so it fails closed there with an
"update this machine" message and keeps the form's draft.

- `get_environment_work` reads the owner installation, current namespace and
  latest operation for a kind and target. Supply `requestId` to recover an
  exact attempt. Target the project for create, the source environment for
  fork and each selected environment for start, restart, stop or delete.
  The snapshot gives the operation revision, stage, state, resulting
  environment ID, failure and available actions. A missing receipt after a
  disconnect gives no permission to repeat an effect.
- `list_environment_work` takes up to 128 environment IDs and returns the
  latest owner-managed operation on each (its launch, or its latest start,
  restart, stop or delete), so a client that reloaded, reconnected or never
  sent the request can show a recorded failure without issuing a mutation.
  The web client reads it after installing an environment list, for
  owner-managed rows that are not running cleanly and rows in error, and
  shows a failure as a notice on the row.
- `launch_environment` binds the request to the installation and namespace.
  The owner reserves the new ID and saves the requested start state and
  setup preview with the configured environment. Prompt attachments stay
  private. Setup checks the actual checkout and still requires approval
  where applicable. Selecting a row with `ownerManagedLaunch` never starts
  it. A stopped create needs an explicit start.
- `run_environment_lifecycle` takes up to 128 IDs on one machine. Each target
  has its own reservation and recoverable outcome under the shared request
  ID. A target whose request failed before a receipt could be read (a
  request conflict, a capacity refusal) gets a failed row at stage
  `admission` carrying the cause. A null result means that target has no
  confirmed receipt. Restart holds
  the lifecycle queue across stop, session reconciliation and startup.
  An explicit stop or delete can interrupt setup after runtime startup.

A failed launch or lifecycle receipt names its stage and a bounded cause
(for example "Project has no local path"), and the backend logs the full
cause (`public-api` `environment-work.failed`). `launch_environment` answers
a failed receipt with that message even when an environment was created;
the client then reads the same request to learn whether it exists. The
client distinguishes three outcomes after an error: a definite rejection
(the form reopens, "not created"), a recorded failure after the environment
was saved (the row is shown with its failure, never offered for a second
create) and an unconfirmed outcome (the form reopens saying it may already
exist). An unconfirmed submission keeps its request key, by content-free
fingerprint, for 24 hours on the client, so submitting the same form again
replays that request rather than creating a second environment.

While an opening agent is retried after a transient failure
(`pendingAgentLaunch` stays set), the launch receipt stays active at
`opening-agent`; it fails only when the backend stops retrying. A public
start whose setup is ended by an explicit stop is settled as interrupted,
so a later start is not refused as busy.

Refresh observes progress. Approve uses the existing setup approval flow.
Review means inspect the recorded stage and the environment before choosing
a new action. On owner loss, uncertain starts and opening prompts are never
resubmitted by operation recovery. Retrying the original key observes the
recorded outcome.

Ordering uses a single write. Under the environment mutation lease,
`arrange_environment` resolves both rows in the current project, moves the
active row before or after the anchor and preserves hidden home slots.
A missing or invalid anchor rejects the move.

## Complete tickets and ticket builds

Pipelines v3 exposes three workspace commands. The backend fixes the action
and authority. An older peer cannot accept these requests through a sequence
of individual ticket edits.

- `create_complete_ticket` binds the draft's installation, namespace and
  request key to the complete form and optional local build choices. It uses
  the public operation ledger in a separate project scope. The board publishes
  the ticket with its criteria and normalized image references in one commit.
  The draft retains the key through a lost reply. A partial result identifies
  the saved ticket so the user can review it without creating another copy.
- `launch_ticket_build` binds a request key to a project, source, ticket,
  revision and launch choices. The owner checks the revision and resolves
  content and defaults before admission. The persisted pipeline holds the
  snapshot. Receipts contain identifiers and status only. The browser keeps
  an ordinary launch's request key (`useBuildPipeline`, in local storage:
  identifiers, the revision and a digest of the choices, at most 32 entries)
  until it sees the outcome. The next launch of that ticket reconciles the
  key first, so losing both the reply and the status read, or reloading,
  never sends a second key for the same launch. Build refuses before saving
  a key when the admitting node or the node that runs the build has a
  negotiated pipelines range without v3 (older, or newer only). A machine
  with no negotiated range that answers `unknown-command` to both
  `launch_ticket_build` and `get_ticket_operation` started nothing, so its
  key is dropped and Build asks for an update instead of offering a replay.
  If the status read fails, Build shows the error and offers a retry with
  the original key. A subsequent click checks status again before
  replaying. Replay requires the same revision and choices, a request
  within receipt retention and no earlier confirmation that the build was
  starting; an answer that the build is still starting records the owner's
  identity and withdraws any retry offer, so a later failed read cannot
  replay it and a later answer from another owner is reported.
- `get_ticket_operation` reads by project and optional request key. Supply a
  ticket ID to find its creation or launch. The owner reconciles the receipt
  with its pipeline and environment, including setup approval and failure.
  Environment setup signals count only while the pipeline is still in setup;
  a later setup attempt on a reused environment does not rewrite a past
  build. On restart the deterministic ticket ID and reserved pipeline ID
  establish what committed. Missing proof never triggers another start.
- A finished creation whose receipt names no ticket is checked against the
  board by its request before it is reported, and the receipt is repaired
  when the ticket exists (its final write can fail after the board commit).
  So a finished creation with no ticket ID, or no operation for the key,
  means nothing was saved, and the dialog may release the draft for a fresh
  request.
- While a build of the ticket is active, a new launch answers with it only
  when it runs the same content and delivery choice. Otherwise the launch is
  refused before the ticket's policy is written.
- A launch that includes a Linear or GitHub discussion reads the comments
  strictly (a failed read refuses the launch) and reads the issue again after
  them; both reads must agree on the revision and the discussion.

For a machine selection the source saves the complete ticket first. The
destination owns the launch and status read under its own project. The
current client pins the destination installation and admission window before
saving, then hands off the key and saved revision. If disconnected before
handoff, retry from the draft. A Kanban or Linear launch for another machine,
or from a leaf's workspace, is sent to the window's command node, which admits
it ([Ticket build admission](#ticket-build-admission)) and runs it on the
destination. A window connected directly to a leaf has no command node in it:
its launch goes to the leaf, which relays it to its command node
([Leaf launches](#leaf-launches)). A leaf's Create & Build, in either window
(`scopeNodeIsLeaf`), saves the ticket first and then launches it the same way,
because a leaf refuses a build in `create_complete_ticket`. A destination
missing the selected revision refuses the launch.

## Ticket build admission

The command node owns admission for a fleet. The destination owns the pipeline
and its launch record. On a command node, `launch_ticket_build` for a Kanban or
Linear ticket (and `create_complete_ticket`'s build, `start_build_pipeline`,
`launch_build_pipeline` and the CLI's `build.launch`) is admitted first: the
command node resolves the destination project (`nodeId`, or itself) and keys
the reservation by repository identity, source kind and ticket or issue id.
The destination then runs the launch exactly as its own `launch_ticket_build`
would, under the caller's request key: it checks the revision and freezes the
ticket content against its own copy (`execute_ticket_build` carries the
revision-bound launch, never a snapshot). Only that launch is dispatched to
another machine; the other entry points admit builds of the command node's own
projects. GitHub builds are not admitted; they go straight to their owner.
Projects without
a remote stay local to their node and project. The existing checkout, feature
plan and delegated base distinguish explicit attempts. Changing the selected
machine alone does not create a new attempt.

The admission and Linear move ledgers use the operation contract's request
keys, intent fingerprints and revisioned status. Each has a typed SQLite store
so summary trimming cannot remove an unresolved item. The synchronous
transaction checks replay and conflicting owners together. Every write that
grows a store drops its settled rows older than seven days. Past 2,000 rows,
or past 14 MiB, the oldest settled rows go even inside those seven days, so a
request key's replay is best-effort on a large store (`retainTicketRows`).
Running and unknown rows, a Linear cooldown still in force and a refused
admission whose fences are not yet released are never dropped. A store refuses
new work at 10,000 entries or 14 MiB, which only unresolved rows can reach;
updates to rows already held are never refused, and the megabyte above that
(to 15 MiB) is reserved for them. Fences (`ticket-fences`) are never dropped
to make room: see below.
No prompts, ticket text, provider errors or credentials are saved in these rows.

The destination saves the operation id with the first pipeline snapshot.
A coordinator launch uses its existing association id. A lost answer triggers
a read by that id, then by pipeline id once known. Node recovery checks on startup,
reconnection and every 30 seconds. A new admission and a replay of the same
request key also consult the owner. The client reads a launch's outcome from
the destination (`get_ticket_operation`), which keeps the receipt under the
same key. A reply lost before the dispatch reached the destination reads as
no launch there; a later launch of the same attempt under a new key is then
refused by the held reservation, never run twice.
A missing or unreachable pipeline keeps the reservation unknown. Paused
pipelines still hold it. A terminal result or definite refusal releases it.
A destination that answers it has no pipeline for the operation releases it
only ten minutes after dispatch (`DISPATCH_SETTLE_MS`), so a launch still in
flight is not mistaken for one that never arrived. The process that saved a
reservation marks it as its own before the row is visible and until its
dispatch answers, so neither the recovery sweep nor a second launch settles it
while it is still fencing copies or sending; it checks the row is still its
own before sending. A reservation for a machine the operator removed from the
command node (forgotten, or paired again under a new id) is abandoned
(`stage: "abandoned"`) by the next recovery pass rather than held forever: no
outcome can ever be read from it. Abandoned is not "never ran", so the fences
it set stay, and if that machine is attached again its copies count through
the scan below. A request key whose only admission provably never ran
(`rejected` or `absent`, its fences released) can be retried: the retry with
the same choices takes the key again, so Create & Build's saved ticket can be
launched again under its original key after a definite refusal.
A leaf never admits a board launch itself ([Leaf launches](#leaf-launches)), and an older destination that
cannot answer the outcome probe cannot receive a new board launch.

Every launch, the coordinator's included, runs the same checks before it
reserves: the destination's outcome probe and a scan of every other copy of
the repository (`ticket-admission-copies.ts`). The scan reads each node's
projects and pipelines itself rather than trusting portal summaries, and
records what it found per node and project (`ticket-evidence`): the first
500 copies in full and the ticket attempts of up to 2,000 more, so a copy
seen online still blocks its own attempt once its machine is offline. The
destination must answer. An answer that cannot be read (malformed JSON, an
incomplete envelope, a response over the size budget; NodeLink marks these
`NodeInvalidResponseError`) and malformed project or pipeline records stop
the launch, whichever machine sent them. Another machine that cannot answer
(offline, a lost connection or timeout, a refusal, an HTTP error, a version
incompatibility) is judged from what was last seen there. The machines are read
together, and one that is not the destination has 10 seconds (`PEER_READ_MS`)
before it counts as not answering, so a slow machine does not use up the time a
coordinator's start may take. Only evidence of
the same ticket attempt blocks the launch. Projects read in full earlier in
the same scan keep that fresh read; the others use the saved evidence. A
shared project, a missing first read or a truncated inventory alone cannot
block unrelated work. This means a build absent from both the saved
evidence and the admission ledger can go undetected until the machine
reconnects. A recorded dispatch still counts until a newer complete read
resolves it, even if it failed or finished and could be restarted offline.
A copy built from before the ledger counts like a ledger row. An active copy
refuses the launch and names the machine, unless it is in the destination's
own project under the launch's admission key, which the destination's build
service returns instead of starting another. An explicit checkout is its own
attempt on its own machine, so for one only the destination is read, for
copies in that checkout.

A failed or complete copy is fenced on its owner (`fence_ticket_build`, store
`ticket-fences`). The build service refuses to resume, retry or restart a
step of a fenced pipeline, so restarting an old build cannot run beside the
newer one. Fences are released when the newer admission ends without running.
They are never evicted: when a machine holds 5,000, fences whose pipeline was
deleted are pruned, and a store still full refuses the new fence and so the
admission. A leaf attached to more than one command node refuses
`execute_ticket_build` and a coordinator's ticket build
(`start_controller_build_pipeline`, with the code the coordinator reads as not
started), because neither command node's ledger would see the other's
builds.

A coordinator launch fingerprints the node and the input it was given, not
the saved defaults or the ticket's current text, so a replay after either
changed returns the same operation. A launch refused before anything was
dispatched answers `ticket-build-not-started`, and the coordinator releases
its pending association for it. `start_build_pipeline` with a complete
legacy configuration does not merge saved launch defaults.

### Leaf launches

A board launch made on a leaf itself (`launch_ticket_build` from its own
window, CLI or agents) is admitted by its command node
(`ticket-launch-relay.ts`). A leaf has no link to its command node, so it
holds the launch in memory and announces it on its own event stream
(`node-ticket-launch-requested`, under the `node-` prefix the command node
already follows). The command node collects it
(`collect_ticket_launch_requests`), admits it for that leaf under the
launch's own request key exactly as a routed launch from its window
(`execute_ticket_build` runs it on the leaf), and answers
(`answer_ticket_launch_request`) with the pipeline or the refusal, which the
leaf's caller receives. It also collects on every reconnect, and a collected
launch is returned again until answered, so a lost answer or a restarted
command node replays the same admission rather than starting a second build.
The leaf refuses at once, with nothing started, when it is attached to no
command node or to more than one, when its command node has missed three
heartbeats, or when 32 launches are already waiting. A launch no command node
takes within 20 seconds (say, one too old to collect it) is refused as not started;
one taken but not answered within ten minutes reads as an unknown outcome,
which the caller resolves from the leaf's receipt (`get_ticket_operation`).
Launches that are not revision-bound (`start_build_pipeline`,
`launch_build_pipeline`, the public `build.launch` and `ticket.create` with a
build) are still refused on a leaf.

## Linear board moves

`start_linear_move` accepts a project, request id, ordered issue ids and
destination state. An omitted anchor changes only the lane. A null anchor
appends, and an issue anchor places cards before or after that issue.
The backend validates the board and state, plans against the current list
and saves each issue's original update time before the first write.
It records the item in flight and checks the board, connection and current
issue before writing. One batch runs per backend at a time; a second drop is
queued (`stage: "queued"`) behind it rather than refused. A whole drop is one
batch, saved with every card before the command answers, so the backend moves
all of it whether or not the board stays open, and its progress and retry
cover the entire drop. A batch holds at most 500 issues, renumbered
neighbours included (`LINEAR_MOVE_LIMIT`); the board refuses a larger drop
before moving any card.
After each write the backend reads the issue back and reports a card that did
not land where it was planned as unknown. HTTP 429 and GraphQL rate limits
(including `RATELIMITED` errors on an HTTP 200, and `Retry-After` as an HTTP
date) stop writes and persist a cooldown across clients and restarts. The
cooldown is at least one second, a minute without `Retry-After`, and at most an
hour however far the header points. If the
ledger itself cannot be written, the batch is abandoned as unknown
(`stage: "storage-error"`) so a retry can reconcile it.

`get_linear_move` returns the latest batch for the project's current board
binding (none after a relink) or an exact request. The board reads on mount,
focus and reconnect and polls while observing. It refreshes once for a batch
that settled between two reads, and a start whose answer was lost is read
back by request id rather than sent again. When observation stops mid-batch
(the board was unlinked) the cards are released and the batch continues in
the backend. After process death the in-flight write becomes unknown and
untouched work is marked failed.
`retry_linear_move` checks the operation revision and board binding. Only a
batch that was planned before it failed can be retried; one that failed
earlier is reviewed and dropped again, so its plan is never re-made over later
edits. A retry reads unknown writes without resending them, skips completed
issues and protects newer edits and changed ordering, and a drop anchor that
has left the lane leaves the remaining cards changed rather than blocking
reconciliation. When equal or exhausted positions renumber the whole lane,
the anchor and its neighbours join the batch, so a retry also requires the
anchor to be in the lane and each renumbered neighbour (and each confirmed
write) to sit where it was or where the plan put it; otherwise every unwritten
card is marked changed rather than written at a stale position. A retry cannot
replace a newer batch.

## Prompt transfers

The native sessions domain (version 7) exposes two workspace commands.
`get_prompt_transfer` returns the queue and draft revisions, installation,
request namespace and latest operation for the authenticated owner and queue.
Passing a request ID reads that specific outcome. `start_prompt_transfer`
uses those revisions and a fresh request ID. The operation ledger holds a
hash of the target and fixed stages. Prompt content stays in the queue or draft.

- The backend derives the draft key from the queue. Under both writer leases,
  one SQLite transaction checks the item, lease, revisions and draft occupancy,
  saves the draft with its source and removes the item. Both records are
  announced after commit. A stale drainer must read again before reserving.
- Deleting a compose draft leaves a content-free tombstone that keeps the
  key's revision. The key's next draft, saved or transferred, starts above it,
  so a client still holding a deleted draft's revision cannot overwrite or
  delete a later draft under the same key. Removing the owner removes its
  tombstones.
- A tmux interrupt first tries to move the reviewed head. An occupied composer
  keeps the queue in place. A refused move still sends the interrupt while the
  reviewed head is still the queue's head, and leaves it queued; once that head
  has been dispatched the request sends nothing (`transfer-refused`). An
  interrupt with no head to move (`messageId: null`) is sent only while the
  queue is at the reviewed revision; otherwise it ends `stale-review` and the
  user interrupts again. The backend records the interrupt stage before
  sending Escape. A lost reply leads to a status read with the same key.
  An uncertain interrupt requires inspection and never runs again automatically.
- A node older than version 7 has no transfer commands. The renderer knows
  this from the negotiated range before sending anything, and its tmux stop
  sends the plain scoped `claude_tmux_interrupt` and leaves the queue alone.
- If a stage write fails after admission, the executor records a review state
  when storage allows. Otherwise the reconciler settles the row once no
  executor in this process holds its request key (as it does for a row from an
  earlier process), so the queue's transfer scope is not held busy until a
  restart. Neither path repeats the interrupt.
- The renderer restores the saved draft only into an empty composer. On reload
  or reconnect it reads the owning node. Active operations offer refresh,
  transferred drafts offer resume and failures offer review. A backend restart
  leaves the committed draft or original queue intact. A composer that adopted
  a transfer keeps its operation ID in its autosave while the text is
  unchanged, so another mounted window can still resume it, and recovery
  never reapplies an operation that composer already adopted (it was sent,
  cleared or is still shown). A native composer that recovers a transfer it did
  not start restores the prompt's queued settings once the session accepts
  settings changes, and says so when it cannot.


## Git workflows

The toolbar uses the projects domain on the environment's node.
`get_git_workflow` returns the installation and request namespace, launch
eligibility and the active or latest operator run. A request ID selects an
exact receipt. `start_git_workflow` requires the installation, namespace and
request ID. It admits only `pr.create`, `pr.resolve`, `pr.push` and
`review.start` through their public handlers. Older nodes without these
commands answer `unknown-command`; the toolbar then says the node needs an
update instead of starting anything.

Create PR, Push Changes and Resolve Conflicts each reserve the environment
across authorities (`holdsEnvironmentReservation` in
`public-api/operation-ledger.ts`); reviews may run side by side. Admission
and the snapshot's `canStart` and `busy` apply the same rule. A run holds the
reservation until it settles, except that a run whose turn has provably
ended (an unqualified provider's `unsupported` result, or an ended turn with
no outcome record) releases it while staying `unknown`, and a record admitted
by a process that is gone releases it at once; reconciliation closes such a
record out instead of running it later. A parked dispatch keeps the
reservation. Closing a window or losing its response leaves the receipt and
native dispatch journal in charge: a lost launch reply follows the new tab's
journal or a reused tab's job receipt for every workflow. A parked opening
prompt stays in the native session. Use its existing retry or discard
controls after inspection. Confirmed dispatch arms the PR monitor; a watch
that fails is retried by the run's next observation (once per backend
process), never by resending. Resolve arms the existing completion recheck: a
plain press continues an open Resolve tab on its own agent and model
(`any-agent`), while an explicit agent, model, reasoning or speed reuses only
a tab of that agent (`same-agent`). The receipt reports the reused tab's own
selection. The snapshot reports the actual tab, dispatch and execution states,
failure code and available actions. Prompt contents stay out of the snapshot.

## Fleet updates

Settings → Machines uses two admin commands on the command node. Neither is
routable through a workspace grant or `invoke_on_node`. An older command node
that lacks them cannot start a batch from this UI.

- `get_fleet_update({})` returns the installation, current namespace and active
  or latest operator batch. Pass `requestId` for an exact lookup after losing
  a reply. The operation exposes revisions, ordered targets, the idle policy
  and fixed outcomes. While `refresh` is available, the page polls every
  1.5 seconds. `review` allows a new selection and confirmation. Individual
  machines retain their own cancellation controls.
- `start_fleet_update` binds the installation, ordered IDs, drain and idle wait
  to one request. The public operation store admits one fleet-scoped
  `host.update.apply` at a time across callers. To fit its 8 KiB record limit,
  a batch accepts up to 32 distinct installation IDs totaling 2,000 characters
  (`FLEET_UPDATE_LIMITS`). Settings checks the same limits before it sends,
  and keeps the confirmation and the selection open with the reason when a
  start is refused. A start reply that does not arrive within 20 seconds is
  never resent: the page looks the request up by its ID and reports it
  unconfirmed when the command node has no record of it.
  Non-local checks run concurrently. The command node goes last, once the
  other submissions have been attempted or skipped.
- The runner starts after node links and resumes the active batch even
  without a client. Each check has 90 seconds, with a 15-second limit per
  call. A call that hits that limit, including a check whose reply never
  comes, is followed by snapshot reads until the 90 seconds pass; the check
  is never sent again. It joins pending checks and requires a fresh result. Each submission
  has a durable marker and its own host-scoped request key derived from
  the operation and target position. A lost reply or restart leads only to
  `run.get` for that key on the same installation. The host reconciles its
  receipt against its own retained maintenance job. Only a typed refusal
  (`busy`; `unsupported`, `capability-unavailable` or `backend-incompatible`,
  which settle as unsupported; or an input or conflict code) or a receipt that
  names the job settles a submission. A failure that names no job, such as a
  receipt the host could not write after creating its job, stays observed
  and becomes unconfirmed at the deadline. An interrupted receipt is
  unconfirmed at once.
- An accepted job still needs a terminal receipt. The coordinator allows
  90 seconds to confirm submission and the idle wait plus an hour to observe
  completion. It makes a final lookup even after an outage exceeding those
  limits. Missing evidence leaves the target unconfirmed. A mixed batch is
  partial. Closing Settings stops observation in that window only.
- Each settled target carries `settledAt` and, once a receipt names it, the
  `jobId` it created. A row shows that job's own state when the host reports
  it, and shows the batch result until the host reports something newer: a
  job requested after `settledAt`, a later update check, or, for a machine
  the batch found offline, any successful read. Those comparisons use each
  machine's clock against the command node's, so they assume clocks that
  roughly agree.

## GitHub credentials in containers

Container access follows the latest saved choice on each machine. The config
writer commits a private operation ID and increasing sequence in the same
atomic rename as a changed token or container source. Completing an in-app
GitHub sign-in also advances it when containers share the host login. Changing
only the account the backend uses leaves the container choice alone.

This is a single replaceable desired state. The config entry is the durable
admission even if the owner stops before it can enumerate containers. Every
writer of `config.json`, including the repository-settings patch, goes through
the config writer, which carries the entry forward. A start on a config that
has no entry yet mints one first, so every write is fenced. The registry
writer wakes on a local save and sweeps every 15 seconds for another process's
saves and for assignment changes (a running container attached or removed
without a start). It reconstructs missing work on startup. The SQLite
`github-delivery` record retains the latest operation's revision and outcomes
by environment and assigned container. No token or digest is copied into it.
A newer config entry immediately supersedes the old projection.

An unassigned container that was given a credential at its start stays in the
record, across operations, until Docker reports it gone or an environment
adopts it, so a later clear reaches it too. It is counted in the totals and
listed with an empty environment ID; its Docker ID is never shown.

- `get_github_delivery` reads the installation and shared operation status,
  totals and up to 25 environment IDs and outcomes at an offset. The Settings
  view polls while open. Closing it only stops those reads.
- A failed or stopped target gets two automatic retries, after 2 and 10
  seconds. A start also triggers reconciliation. A start the event stream did
  not deliver (the backend was down) is found by the sweep: the first sweep
  after startup checks every outstanding target, later sweeps those last seen
  stopped, and a running one is rearmed once. A manual
  `retry_github_delivery` compares the installation, operation ID and observed
  revision under the delivery lease. Only outstanding targets are rearmed.
  After a lost reply, read the snapshot again.
- Startup, the legacy propagation command and the worker share the lease and
  permission cache rotation. The lease covers one container at a time (a host
  token lookup and one docker exec), with limits sized for that, and each hold
  re-reads the intent and the target. A Docker command may survive a
  disconnect, so the script checks a (sequence, generation) fence under a
  container lock and refuses anything older. Each distinct write of one
  sequence takes a new generation, so a delayed clear cannot undo a later
  retry; only the recovery of an interrupted write of the same effect reuses
  one and checks its receipt. The receipt is written only after every
  token-bearing Git rewrite and origin is verified gone (except the one just
  written); a cleanup Git refuses, such as a held config lock, fails the write.
- An unavailable host login clears old access and leaves a retryable failure.
  It does not fail an environment start; only a failed write does, with a
  cause that carries no command output. A save that lands during a start is
  re-planned under the newer intent up to three times, then left to the
  worker without failing the start. Each failed target is logged as
  `github-delivery.target-failed` without the error's message.
- A Settings client talking to a backend from before delivery existed asks
  `get_github_delivery` after a token or source change. Only an
  unknown-command answer sends the older `propagate_github_token_to_containers`
  request, once; an uncertain answer is reported and never replayed.

