# Self-improvement

Status: Living. Experimental and **off by default**. Turn it on in
Settings → Experimental → Self-improvement.

Self-improvement finds what to fix or improve from how your machines actually
behave, files it as tickets on a project's board, and checks each fix on
the app versions that carry it. It looks in two places, on this machine and,
on a command node, on every connected leaf node too
([Leaf nodes](#leaf-nodes)):

- **The app's own diagnostics.** The
  [essential event log](logging.md#the-essential-event-log), the
  [health summary](logging.md#health-summary-and-the-clean-exit-marker) and
  the database figures, built in process as a
  [diagnostics bundle](logging.md#the-diagnostics-bundle). These give
  crashes, errors, faults, slow queries and memory growth. Fixed rules rank
  them; no model is involved.
- **Conversations with agents** (optional). A model reads your Claude Code
  and Codex conversations to find friction rules cannot see: instructions
  you keep repeating, confusion, workarounds, mistakes you have to catch,
  missing features and slow or stuck work.

Diagnostics findings become tickets labelled `improvement`.
Conversation themes become tickets labelled `insight`. Neither kind has a title prefix: the label is what tells them apart, and the board card shows it.

## Using it

1. **Turn it on.** Settings → Experimental → Self-improvement. While it is off,
   the tab is hidden, nothing runs (not even the daily run), and the commands
   refuse to start a run.
2. **Settings → Self-improvement:**
   - **Project for tickets.** The board that receives tickets. A run needs one.
   - **Review conversations.** On by default once the feature is on. Turn it
     off to use diagnostics only.
   - **Run daily.** Off by default. While the app runs, it runs once a day
     on its own.
   - **Preview.** Shows what a run would file. It files nothing, saves
     nothing and calls no model.
   - **Run now.** Starts a run in the background. The page lists each stage
     of the run with a tick box (done, in progress, waiting or skipped) and
     says whether the run is moving. Click a stage to open a window with the
     detail behind it: how long each stage took, history files checked,
     parts read, notes found, model calls in flight. The run keeps going if
     you close the window or the page.
3. **Work the tickets as usual.** A pipeline, a PR, a merge; the merge moves
   the ticket to Done.

Your controls are on the board:

| On the board | The next run |
| --- | --- |
| Move a ticket to Done | Marks it fixed, and checks the app versions released after that point |
| Move a Done ticket back out, even a confirmed one | Treats it as open again |
| Delete a ticket, even a confirmed one | Ignores that problem from now on (for noise you accept) |
| Nothing | Keeps watching. Nothing is filed twice |

A ticket stays on the project it was filed on. Choosing another project
sends new tickets there; the older ones are still read, commented on and
moved on their own board.

Once a newer version has been used long enough (a day for diagnostics, 10
conversations for an insight), a run judges each fix. A fix that worked is
**confirmed** with a comment on its ticket. If the problem is still there,
the run comments with the numbers and **moves the ticket back to the
backlog**.

The page also lists the last run's results, the tracked tickets and where
their fixes stand, and the conversation themes. Each tracked ticket shows the
creation date from its board record when available. Selecting a tracked ticket
closes Settings and opens it on the board of the project that holds it.

From a terminal, with a default CLI connection
([public-cli.md](public-cli.md#selecting-a-backend)):

```bash
orkestrator self-improvement status
orkestrator self-improvement run [--dry-run] [--wait]
mise run improvement            # in this repository: run --wait
mise run improvement:preview    # run --dry-run --wait
mise run improvement:status
```

## What a run does

The run is `runLoop` in `apps/backend/src/core/self-improvement/loop.ts`; the
service around it is in `service.ts`. Its steps are those the page shows
(see [Progress](#progress)):

1. **Exporting.** Builds this backend's diagnostics bundle in memory
   (`buildDiagnosticsBundle`, redaction included, without debug logs, which a
   run never reads) and reads it. On a command node it also asks every
   connected leaf for its bundle, all at once ([Leaf nodes](#leaf-nodes)).
2. **Board.** For each tracked problem with a ticket, reads the ticket on
   the project it was filed on (the ledger entry's `projectId`) and applies
   the table above. Done records "fixed in any version newer than the one
   running now" (`fixedAfter`): on a command node, the newest version running
   on any machine whose diagnostics were read, including the last known
   versions of unavailable leaves that contributed to the fault's baseline.
3. **Reading conversations** and **grouping themes**, when the review is on
   (see [Conversation review](#conversation-review)).
4. **Digesting.** Ranks every signal from the bundle and the themes, and
   judges each fix (see [Verdicts](#verdicts)).
5. **Filing.** Comments on judged tickets and moves failed ones back to the
   backlog. Then files new tickets:
   - **Diagnostics:** score of at least 50, roughly an error seen about once a
     day. At most 3 in any 24 hours.
   - **Insights:** a theme seen in two conversations, or in one that blocked
     the work. At most 2 in any 24 hours.

   An open ticket with the same title is linked rather than duplicated (for a
   diagnostics signal, either its readable title or the signal's own title,
   which older tickets carry). The `improvement` and `insight`
   labels are created the first time they are needed. What a diagnostics
   ticket says is described in [Diagnostics tickets](#diagnostics-tickets).
6. Saves the digest and the run's summary.

The ledger is saved after the board is read and after every board change, so
a run that fails part-way keeps the tickets it filed and the verdicts it
posted: the next run neither files them again nor bypasses the daily limit.
A verdict comment carries a request id that stays the same across runs, so a
retry posts it once.

One run happens at a time. A run that fails records a fixed reason for the
step it was on ("Could not export this machine's diagnostics."), never the
error text. A leaf that fails does not fail the run: the run goes on without
it and lists it in its summary.

### Diagnostics tickets

A diagnostics signal names a log event or a measurement
(`bridge.claude:prompt.processing-failed:claude`), which means nothing to a
reader who does not know the code. The ticket (`diagnostics-ticket.ts`, with
the wording in `explain.ts`) therefore explains it:

- **Title.** Readable: the part of the app, the event in words, and the
  platform and failure kind (`Claude bridge: prompt processing failed
  (claude)`). Signals the digest measures itself keep their own sentence.
- **Summary.** The kind of problem, how often it was seen, and on which
  machines. Rate summaries also show the latest date. Windows shorter than a
  day are shown in hours.
- **Problem.** What happened in plain words, and why it matters to someone
  using the app. A logged event's meaning is the event's sentence in the
  [log vocabulary](logging.md#vocabulary), so a new event is explained as
  soon as it is declared. A signal, error or exit code (`SIGKILL`, `ENOSPC`,
  `code-1`) is spelled out. Crashes, memory, CPU, stalls, recurring jobs and
  the database figures have their own explanations.
- **Context.** Background on the part of the app involved, what the app
  recorded, the full timestamp of the latest observation, and the signature
  the ledger tracks. Investigation guidance includes a literal `git grep`
  for log event names that follow the vocabulary grammar and a vocabulary
  pointer when the event is declared. The ticket points to relevant docs and
  asks readers to reproduce before fixing. The diagnostics hold no messages
  or stacks.
- **Notes** and the acceptance criterion: how the next runs check the fix.

## Leaf nodes

On a command node ([command-nodes.md](command-nodes.md)) a run reads every
leaf node that is connected when it starts, as well as this machine. A
standalone node or a leaf reads only itself. Nothing is set on the leaf: it
needs neither the experimental switch nor Claude Code. Its user's projects
and settings are not involved; the tickets go to the command node's chosen
project.

- **How.** Two commands in the `system` domain, sent over the command node's
  own link with its `controllerId`, like shared usage readings
  ([command-nodes.md](command-nodes.md#self-improvement-across-nodes)):
  `collect_self_improvement_diagnostics` answers the leaf's bundle (without
  debug logs, base64, at most 16 MiB), and
  `collect_self_improvement_conversations` answers the leaf's unread
  conversation parts. Both are `internal`, refused to anything but an
  attached command node (`attachedController`), and never routed, granted or
  relayed (`NODE_ROUTING_EXCLUDED_COMMANDS`). Both only read.
- **Diagnostics are merged by signature** (`fleet.ts`), so the same problem on
  two machines is one signal, one ticket and one verdict, and ledger entries
  saved before leaves were read keep matching. A signal's evidence names the
  machines it was seen on (`machines=Desk, VPS`).
  - Fleet rates use occurrences per machine-day of observed source exposure.
    Uncovered machines contribute no hours. Crashes use each machine's health
    summary or essential-log fallback. Host restarts use detection hours from
    that source: health runs with boot metadata on their own or their first
    successor's start, or log intervals whose startup declares support for
    detection or whose end was reported as a host restart.
  - Fix verdicts compare the machines that saw the baseline fault. If an
    affected leaf is unavailable when a ticket moves to Done, its last known
    version also contributes to the inferred fix boundary. Each machine must
    supply at least 24 hours on fix-carrying versions. For rates, each
    contributor has equal weight in both measurements. An older fleet
    baseline without recoverable contributors remains awaiting evidence.
  - A gauge is the worst value on any machine.
  - The score ranks by the fleet's total rate, so a problem on every machine
    outranks the same problem on one.
  - With no leaf read, signals are this machine's alone, exactly as before.
- **Conversations.** The leaf selects and renders its parts as this machine
  does (settled, its own data directory left out, redacted, capped); the
  command node redacts them again, runs the model and keeps the notes and
  themes. Read positions for each leaf are kept on the command node
  (`insights/nodes/<hash of node id>/cursor.json`), so the leaf keeps no
  record and a run that fails before saving them reads the same parts again.
  A leaf's conversation ids carry its node id (`@<nodeId>/claude:<session>`),
  so two machines never share one. The run reserves at least one of its 30
  slots for local review. It rotates the remaining slots across large fleets
  using a saved position, and the local node takes any unused slots. The app
  version resolved for a reviewed leaf part stays with the cursor and notes
  across runs. With no version evidence at review time, the part counts as
  unknown and cannot serve as fix-carrying evidence.
- **Summary.** `lastRun.machines` lists each leaf asked: its name, app
  version, and whether its diagnostics and conversations were `read`,
  `failed` or `needs-update` (it predates the commands), or `off` (the review
  is off), with the parts read from it. The page lists them under the last
  run; the digest's Markdown names every machine in it.
- **Digest.** Its `bundle` is this machine's; `machines` lists every bundle
  in it, and its id is made from all of them.

A leaf that also runs self-improvement itself reviews its own conversations
separately, with its own positions: a conversation can then be read once by
each.

## Progress

A run reports where it is so the page can show that it is moving, not only
that it is "running". `status.running.progress` (`SelfImprovementProgress`,
`packages/protocol/src/self-improvement.ts`) is built by `RunProgress`
(`progress.ts`) and read afresh by every `status()`:

- **Stages.** All six steps in order, each `pending`, `running`, `done` or
  `skipped`, with start and finish times. A stage the run does not do is
  skipped: reading and grouping when the review is off, filing in a preview,
  and grouping when no saved notes needed it (marked when the run passes it).
  Each skipped stage carries its `skipReason` (`review-off`, `preview`,
  `no-notes` or `not-needed`), set by the run. The page shows that reason and
  never works one out from the current settings: the review switch can change
  while a run that started with the other value is still working.
- **Heartbeat.** `lastActivityAt` moves when a step begins, a history file is
  checked, a part is read or fails, or a model call starts or ends. The
  history scan reports a file at a time, because on a busy machine it checks
  thousands of files before the first model call.
- **Conversation figures.** History files checked of total, parts to read,
  read, failed, notes found, and parts waiting for the next run. A preview
  lists the parts it would read but calls no model, so its progress keeps
  `read` at 0 and the page says "a preview reads none"; the run summary's
  `conversations.read` counts the parts a real run would have read.
- **Model calls.** How many are in flight and when the oldest started. A call
  is given up after `MODEL_TIMEOUT_MS` (10 minutes), so a quiet run waiting on
  one is waiting, not stuck. The page calls a run **stuck** only when nothing
  has happened for 2 minutes (`QUIET_MS`) and no model call is in flight.
- **Clocks.** `observedAt` is the backend's clock when the status was read. The
  page measures an age as the gap between two backend timestamps plus the time
  since it received the status, so a window on another machine's clock does not
  show false stalls.

It holds numbers and timestamps only (the content-free rule below). An older
backend sends no `progress`, and the page then shows only the status line.

## Conversation review

1. **Which conversations.**
   - Claude Code: `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`) and
     each Orkestrator-managed Claude account's `projects/` under the data
     directory.
   - Codex: `${CODEX_HOME:-~/.codex}/sessions`.
   - On a command node, the same places on each connected leaf, read there
     and sent back ([Leaf nodes](#leaf-nodes)).

   Every project is read. A conversation is read once it has been quiet for
   an hour, and only its new part, so nothing is analysed twice. Where the
   last run stopped is a byte offset in the history file, so a history over
   24 MiB, read from its end, resumes correctly as it grows. The first run
   looks back 14 days. A run reads at most 30 parts; the rest wait for the
   next run. Conversations whose working directory is inside the data
   directory are never read. Finding the new parts reads every quiet history
   file of the last 14 days (thousands on a busy machine), so the scan yields
   to the backend's event loop every 20 ms rather than holding it for seconds.
2. **What is sent.**
   - Sent: your messages, the agents' replies (shortened), which tools ran
     (names and counts), tool errors and interruptions. Lines are marked as
     written by you, by another agent or by the system.
   - Never sent: tool inputs or outputs, file contents, or the agents'
     thinking.
   - Secrets are redacted (`redactSecrets`), and each part is capped at
     60,000 characters.
3. **Notes, with Sonnet 5.5.** Each part becomes friction notes. Each note
   says where it is best fixed: in Orkestrator, in the agent instructions
   (`AGENTS.md`, a skill or a prompt), or in the model itself. Bugs in the code
   being worked on are the task, not friction.
4. **Themes, with Opus 5.5.** The last 30 days of notes are grouped into
   themes, reusing a theme's name when it comes up again. Notes are saved
   before grouping; if grouping fails, the next run groups them again
   (`pendingGrouping` in `themes.json`) without reading the conversations
   again, and no insight fix is judged until it succeeds.
5. **Verification.** A theme's measure is **the share of conversations read
   that show it**, per app version, so a quiet week cannot pass for a fix.
   Only conversations a model actually reviewed count. One with nothing but
   system messages is skipped, and is no evidence either way.

**How it runs.** Through Claude Code in print mode, using the Claude binary
Orkestrator resolves and the account it has active, so it uses that plan's
limits rather than an API key. Each call:

- has no tools, no MCP servers, no slash commands, no settings files and no
  saved session;
- runs in the state directory, so no project instructions load and the review
  never reads its own calls;
- is aborted when the backend stops.

The provider is Anthropic, so Codex conversations are sent to Anthropic too.
If Claude Code is missing, the run says so once and carries on with
diagnostics.

**Cost.** Measured on a synthetic conversation: a notes call took 6 s and
$0.016, and a themes call 10 s and $0.04, at list prices. A run of 30 real
parts costs well under $2. The run summary shows each run's list-price cost.

## Signals and scores

Each signal has a stable **signature**, so the same problem matches across
runs. Ids of environments, sessions and processes are left out on purpose:

| Source | Signature | Example |
| --- | --- | --- |
| Essential log | `area:event[:provider][:kind]` | `storage:snapshot.failed:ENOSPC` |
| Bridge exits | `local-server:bridge.exited:<provider>:<signal or code-N>` | `local-server:bridge.exited:codex:SIGKILL` |
| Throttled faults | the site's signature, counting `throttle.suppressed` | `tmux:poll.snapshot-failed:EACCES` |
| Renderer failures | `renderer-errors:<class>:<boundary>:<fingerprint>` | `renderer-errors:TypeError:message-row:0badf00d` |
| A process that died | `logging:writer-died:<owner>` | `logging:writer-died:desktop` |
| Health rows | `backend:crashed`, `backend:host-restarted`, `backend:rss-growth`, `backend:rss-peak`, `backend:cpu`, `backend:event-loop-stalls`, `recurring:<kind>:failed`, `recurring:<kind>:busy` | `recurring:git-scan:failed` |
| Database | `storage:slow:<db>:<op>:<table>`, `storage:lease-timeout:<family>`, `storage:lease-wait:<family>`, `storage:busy`, `storage:wal-large` | `storage:slow:main:select:sessions` |
| Conversation themes | `insight:<theme>` | `insight:use-mise-not-npm` |

`backend:crashed` counts ended backend runs with no clean exit and no applicable
reboot evidence. The first backend start at or after the old run's last row
can establish a host restart if it records a newer boot. With two boot IDs,
the IDs must differ. With only boot times for both runs, their boot estimates
must be at least five minutes apart. An older run with no boot metadata can
still be classified from its immediate successor's newer boot time. If that
successor has no boot evidence, the run stays in the crash count.

`backend:host-restarted` is a `warning`. A power loss, freeze or forced restart
can stop the backend before it can write an exit marker. In essential-log-only
bundles, the `previous-run` event credits the version from the preceding
startup, or `unknown` when that startup has expired.

Each signal's category has a weight:

| Category | Weight | What falls in it |
| --- | --- | --- |
| `crash` | 100 | Backend crash or kill, uncaught exception, unhandled rejection, desktop writer death |
| `data` | 90 | Migration failure, snapshot integrity failure |
| `error` | 40 | Any `error` line; unrequested bridge exits, lost writer leases and failed session resumes |
| `fault` | 30 | Recurring job failures, lease timeouts, `SQLITE_BUSY` |
| `insight` | 30 | Conversation themes, ranked also by their severity |
| `performance` | 20 | Stalls, slow SQLite operations, long lease waits |
| `resource` | 15 | Memory growth or peak, CPU, busy recurring jobs, a large WAL |
| `warning` | 8 | Other `warn` lines; `backend:host-restarted`, a run the machine stopped under |

The score is `weight × (1 + log10(1 + per day)) × (1 + min(active days, 7) / 7)`.

A signal's **measure** is a rate (occurrences per day over what its source
covers; for an insight, the share of conversations), or a gauge (the worst
value, such as MiB per hour of growth).

## Verdicts

A fix is judged only on the app versions that carry it:

| Verdict | Meaning | What the run does |
| --- | --- | --- |
| `awaiting-deploy` | No version carrying the fix has run yet | Waits |
| `awaiting-evidence` | Watched for less than 24 hours (10 conversations for an insight) | Waits |
| `improved` | At or below 20% of the baseline | Confirms it and comments |
| `partly-improved` | Between 20% and 80% | Lists it on the page: your call |
| `unchanged` | 80% of the baseline or more | Comments and moves the ticket back to the backlog |
| `holding` | Confirmed, still at or below 50% | Nothing |
| `regressed` | Confirmed, now above 50% | Comments and moves the ticket back to the backlog |

The baseline is the measure in the run that filed the ticket. If a ticket
goes to Done after you are already running the release that carries the
fix, the run waits for the next release before judging it.

## Where things live

| Thing | Where |
| --- | --- |
| Settings and status shapes, models and limits | `packages/protocol/src/self-improvement.ts` |
| Commands `get_self_improvement_status`, `run_self_improvement` | `system` domain (`access: admin`), `packages/protocol/src/contract/domains/system/commands.ts`; handlers in `apps/backend/src/core/commands/registry-self-improvement.ts` |
| Public actions `self-improvement.status`, `self-improvement.run` | `apps/backend/src/core/public-api/actions-self-improvement.ts`; CLI in `packages/cli/src/client/commands/self-improvement.ts` |
| Service and run | `apps/backend/src/core/self-improvement/` (`service.ts`, `loop.ts`, `signals.ts`, `ledger.ts`, `bundle.ts`, `report.ts`, `diagnostics-ticket.ts`, `explain.ts`, `insights/`) |
| Leaf nodes | `leaves.ts` (both sides' answers and parsing) and `fleet.ts` (merging signals); the commands `collect_self_improvement_diagnostics` and `collect_self_improvement_conversations` (`system` domain, `access: internal`), and the command node's list of leaves (`selfImprovementFleet`) in `commands/registry-self-improvement.ts` |
| Settings page | `apps/web/src/components/settings/SelfImprovementSettings.tsx`, `SelfImprovementLists.tsx` |
| Run progress | `apps/backend/src/core/self-improvement/progress.ts`; the stage list and its window in `apps/web/src/components/settings/SelfImprovementProgress.tsx`, with the wording and liveness rules in `apps/web/src/lib/self-improvement-progress.ts` |
| Config | `global.experimentalSelfImprovement`, `global.selfImprovement` (`projectId`, `conversationReview`, `dailyRun`) |
| State | `<data dir>/self-improvement/`, owner-only: `ledger.json`, `digests/` (newest 120, as `.json` and `.md`), `last-run.json`, `last-counted-run.json`, and `insights/` (notes for 90 days, at most 3,000; themes; read positions, and each leaf's under `insights/nodes/`) |

## Rules

- **Experimental gate.** With `experimentalSelfImprovement` off, nothing runs:
  `run` refuses with `disabled` (the public action with
  `capability-unavailable`), and the daily check does nothing.
- **The backend owns runs.** The page only reads status. Closing it never
  stops a run, and reopening it shows where the run is.
- **One run at a time.** A second start is refused (`already-running`, or
  `busy` for the public action).
- **One backend per data directory.** Runs need the registry writer lease,
  as scheduled jobs do: a second backend sharing the data directory never
  starts one, daily or manual (`not-writer`), because the ledger, notes and
  read positions are shared files.
- **Stop is explicit** (invariant 15). `stop()` clears the daily timer, aborts
  model calls in flight, waits up to 5 seconds for the run, and refuses new
  runs. The backend calls it during shutdown.
- **Refuse before admission.** The public run action checks the switch, the
  project and a running run before its request key is admitted, so a refused
  run leaves no record. Its receipt says only whether it started.
- **The progress window sits above fullscreen settings.** Settings is a
  fullscreen surface, so a dialog launched from it takes `Z_FULLSCREEN_DIALOG`
  on both its content and its overlay (`apps/web/src/constants/z-index.ts`); the
  default `z-50` renders behind the panel while Radix freezes the page.
- **Content-free logs.** The `self-improvement` log area holds triggers,
  steps, counts and fixed labels. Errors are logged by name and code without
  their message, which can quote a path. Notes and themes (paraphrases and short
  quotes of your own words) stay in the state directory and the tickets you
  asked for.

## Limits

- **Where, not why.** The essential log holds event names and fixed labels
  only. A ticket asks for a reproduction before a fix.
- **Rate-limited counts.** The essential log keeps 10 entries per event and
  then one per 10 minutes.
- **Windows differ by source.** The essential log reaches back as far as its
  4 MiB holds, the health rows seven days, database counters only this
  backend's run.
- **Container bridges are missing** from the bundle a run reads. Only the
  Export dialog adds container server logs, per environment, when the user
  opts in ([logging.md](logging.md)).
- **A model only sees what was said.** UI friction you never mention to an
  agent does not reach it. Themes are judgements: delete a wrong one's
  ticket.
- **Only Claude Code and Codex conversations** are read. OpenCode, Cursor,
  Grok and Pi keep theirs in other formats.
- **This machine and its connected leaves.** It runs on the machine the
  window runs on and reads that machine's diagnostics and conversations,
  and, on a command node, those of every leaf connected when the run starts.
  A leaf that is offline is not waited for; its diagnostics are missing from
  that run, and its conversations are read on a later one.

## Changing it

- New signal sources go in `signals.ts`, with a case in `signals.test.ts`.
  `bundle-contract.test.ts` builds a bundle with the backend's own builder
  and fails when its layout changes under the reader.
- `loop.test.ts` and `insights/analyze.test.ts` drive whole runs against a
  fake board (`testing/fake-board.ts`, which can fail a chosen call) and a
  fake model. `service.test.ts` covers the gate, the writer lease, the
  background run, the daily run and stop.
  `commands/registry-self-improvement.test.ts` covers the board over real
  Kanban storage, `public-api/public-api-self-improvement.test.ts` the public
  actions and `packages/cli/tests/self-improvement-command.test.ts` the CLI's
  `--wait`. `fleet.test.ts` covers merging machines' signals and whole runs
  with leaves (a leaf's problem filed, conversations from two machines with
  the same session id), `leaves.test.ts` the leaf's answers and every bound
  the command node checks.
- When you change a prompt or schema in `insights/analyze.ts`, also run one
  real call: real models can refuse a schema a fake accepts.
- A signature format change orphans existing ledger entries. Avoid it, or
  migrate `ledger.json` in the same change. To say more about a signal without
  splitting it, count a label as evidence instead (`EVIDENCE_COUNT_FIELDS` in
  `signals.ts`, which keeps a backend exit's `exitCause` and `error.signal` as
  `exitCause.killed=1` and the like), and name the field something that is not
  a qualifier (`kind`, `reason`, …).
  Fleet digests sum backend exit cause, signal and crash-report counts across
  machines. They report the largest sampled `oomKills` delta and `ranForMs`
  across those exits. Cgroup deltas can cover overlapping process lifetimes.
