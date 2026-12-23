# Automations: events and hooks

Status: Living — the event catalogue, saved events, event triggers, how a
firing happens exactly once, loop and safety rules, and how to add an event
or a template.

An automation says "when this happens, do that". *When* is a time
([scheduled-jobs.md](scheduled-jobs.md)) or an event (this page). *That* is
one action, done with the permission of whoever made the automation. In the
app both are called automations; a "schedule" is an automation that runs at a
set time. The commands, tools, public actions and stored settings keep their
older names (`orkestrator schedule`, `create_schedule`, `schedule.*`,
`experimentalScheduling`).

Any part of Orkestrator can publish an event, and anyone who can make a
schedule can act on one. Nothing in the engine, storage, screens, agent tools
or CLI knows what any event is about.

| File | Purpose |
| --- | --- |
| `packages/protocol/src/automation-events.ts` | The shape of a catalogue entry, an event and an event trigger; validation, matching and wording from the catalogue alone; limits |
| `packages/protocol/src/automation-templates.ts` | The shape of a template, and filling one in |
| `apps/backend/src/core/automation-events/types.ts` | `EventSource`: what an event source promises |
| `apps/backend/src/core/automation-events/ledger.ts`, `layout.ts` | Saved events and the last known state behind them (`automation-events` store) |
| `apps/backend/src/core/automation-events/service.ts` | Reads the sources in use: sweeps, hints, time limits |
| `apps/backend/src/core/automation-events/runtime.ts` | Builds the service for the backend |
| `apps/backend/src/core/automation-events/sources/` | The event sources: every event type, and all knowledge of what it is about |
| `apps/backend/src/core/automation-events/templates/` | The ready-made automations, as data |
| `apps/backend/src/core/scheduled-jobs/event-model.ts` | Pure transitions of an event automation: starting point, counting, deadlines, limits, health |
| `apps/backend/src/core/scheduled-jobs/event-delivery.ts` | Who is told, and the text that is sent |
| `apps/backend/src/core/scheduled-jobs/event-action-policy.ts` | What an event may never do |
| `apps/web/src/components/automations/` | The event and template parts of the automation dialog, built from the catalogue, and what an alert from an automation opens |
| `apps/web/src/lib/automation-alerts.ts`, `components/layout/AutomationAlertObserver.tsx` | Automation notices as rows of the alerts pane |

## The catalogue

Each event type is one `AutomationEventType`: its stable name
(`<area>.<what-happened>`), labels, the noun it is about, the fields it can be
filtered on, the people it can lead to (`targets`), whether it means a problem
or progress (`signal`), how "already true" is decided, which of its text comes
from outside and how soon it is noticed. Surfaces render that entry; they hold
no list of their own.

A field may have a closed set of `choices`, may be a `lookup` (the source lists
current values), and may be marked `identifies`: its value names one particular
thing, such as one session. That mark is what "wait for all" works from. Names
and existence are looked up for the owner's project: an agent that asks about
something in another project gets the answer something absent gets.

`tests/unit/automation-generality.test.ts` fails when an engine, storage,
screen, tool or CLI file names an event type or a template, or contains logic
about what one is about.

## From a change to a firing

1. **Read.** A source answers with *readings*: for each subject, a `state`,
   the events that are true now, and for each a `key` that says which
   occurrence it is. A source never publishes or counts anything.
2. **Compare and save.** `EventLedger.apply` compares each reading with the
   remembered one and saves an event for every key that differs, in the same
   transaction that remembers the new state.
3. **Match.** Each automation keeps the number of the last saved event it has
   considered (`watch.cursor`) in its own row. The scheduler's tick reads on
   from there.
4. **Fire.** The new cursor, what has been counted and the firing are written
   in one row transaction, then the action runs under the request key
   `sched:<fireId>` like any schedule.

Sources are read once a minute while some active automation uses them, and
shortly after a hint that something changed (at most every two seconds). Hints
only make it sooner; the sweep is what finds everything. **An automation does not make
anything be noticed faster than Orkestrator already notices it**: what is
polled is still polled. A catalogue entry says so in `timing`.

### Once only

- Reading the same state again finds no difference, whoever reads it.
- An event the automation has considered is behind its cursor, and the cursor
  moves in the transaction that starts the firing.
- A firing that was interrupted runs again under the same request key, which
  mail, public actions and coordinator tools answer with the first attempt's
  result. Outside text is read again after a restart, so a repeated message can
  differ and be refused because its request key was used already; for an
  interrupted firing that means it was sent. Any other conflict is a failure.
- Only the backend that holds the registry writer lease reads sources and
  fires.

### Nothing missed

The remembered state outlives the backend, so the first sweep after a restart
publishes what changed meanwhile, once. The cursor waits while an earlier firing runs; a burst is worked through
one firing at a time. 2,000 events are kept. An automation that falls further
behind says how many it missed.

Something a source marks `deferred` (it is not settled) changes nothing that is
remembered, so its event is published later if it is still true then. An event
marked `kept` was published before and is not known to be true now, or someone
is dealing with it: its key is remembered, so the same occurrence is not
published twice, but it does not count as being so.

At most 5,000 things are remembered. Something gone is remembered for 7 days,
so it can come back without repeating its events, and less long when its place
is needed. A source with more things than fit is refused whole and shown as not
readable, until it fits again.

### Deadlines

A deadline fires only after a sweep from past the deadline, so what happened in
time is found first. An event may say the earliest it can have happened
(`occurredAt`). One from after the deadline does not beat it: the deadline
fires, and the event counts for the next round (`watch.later`). Where that time
is not recorded, an event found by that sweep counts as in time.

A deadline is kept when a source cannot be read. The message then says what
could not be checked (`cause.unchecked`) instead of claiming that it had not
happened. `quietMinutes` waits for a successful read, because silence and not
knowing are different things.

### The starting point

A new, resumed or edited automation starts at the newest saved event, taken by
the next refresh:

- **One-time**: its whole condition is also checked against how things are now,
  and it fires at once if that already holds, also when it names nothing in
  particular ("any pull request in this project"). With "all" or a count, what
  is already true counts. The automations behind something already true count
  toward the chain limit like those behind an event.
- **Repeating**: it waits for the next event.

What is not known at that moment (`kept`, `deferred` or unreadable) is asked
again at every refresh until it is (`watch.start`). A source that cannot be read
then does not hold up the others: their events count, and a deadline runs, from
the first refresh. When that source is read at last, what it finds first is not
delivered to a repeating automation, because it may be older than the
automation (`watch.skip`).

A source nobody uses is not read. When it is used again, its first reading is
remembered without publishing anything. The same happens while the
experimental switch is off: nothing that happened meanwhile is acted on, and
every automation takes a new starting point when it is turned on again.

## The first events

| Event | Published when | Read from |
| --- | --- | --- |
| `turn.ended` | An agent stopped, with nothing queued and no goal running. `outcome` says how | The session's dispatched requests and their recorded outcomes. Live activity can only hold it back |
| `turn.waiting` | An agent has waited 15 seconds for an answer, an approval, a card or a secret | Observed activity and `pendingUserRequests` |
| `pr.opened`, `pr.closed`, `pr.merged` | The state of a pull request linked to an environment changed | The environment record, as the pull request monitor saved it |
| `pr.checks-failed`, `pr.conflicts`, `pr.ready` | The same state coordinators are woken for (`prCondition`), once per head commit | The monitor's last confirmed reading |
| `workflow.finished` | A build pipeline, Multi Review or graph run ended, or a review's report is ready for the user | Their saved records |

- **Not covered:** Claude Code in a terminal (tmux) tab, which has no durable
  record of a turn; pull requests with no environment on this machine; other
  machines' sessions and workflows.
- **Held back:** `pr.checks-failed` and `pr.conflicts` wait while the
  environment's build pipeline runs or a Resolve tab works on it. If the
  problem is still there afterwards it is published then. After a restart,
  nothing about a pull request is taken as so until the monitor has read it.
- **Two projects:** a pull request linked in two projects is followed once for
  each. An automation limited to one project hears about it once; one that
  names no project hears about it for each.
- **When it happened** (`occurredAt`) is known for a turn whose outcome was
  recorded while the backend ran, a card or secret left with the user, a graph
  run, and as a lower bound for a build pipeline or Multi Review: the end of
  its last session. It is not known for pull requests.
- **Cannot be checked:** a pull request whose container is stopped, or that
  GitHub refused to answer for twice in a row; an agent whose container
  stopped in the middle of a turn.
- **`opener`**, the tab that opened a pull request, is noted when it is first
  detected (`Environment.prOpenedByTab`, `git/pr-opener.ts`): the only agent tab
  that ever worked in the environment, or the only one that worked since the
  last check that did not find the pull request. When several could have opened
  it nobody is named, and the message goes to the alerts pane instead of to an
  agent that may know nothing about it. For one detected before that was
  recorded, only the first rule applies, when an automation first looks.
- **Details** of failed checks come from the reader "Fix with agent" uses
  (`git/github-failed-checks.ts`), at the moment the message is sent. The event
  remembers its commit; when the pull request has a newer one by then, the
  message says so and leaves the details out.

## Adding an event

1. Write a source in `automation-events/sources/`, or add a type to one that
   already reads the same thing. A source is an `EventSource`; the smallest is
   `types` and `read`.
2. Declare the type as an object literal with a literal `name`. The
   generality test finds the declared names that way.
3. In `read`, return every subject with the events that are true **now**. Give
   each a `key` that stays the same while nothing new happened and differs when
   the same thing happens again: a request id, a commit, a finish time. Never
   use the current time or a counter kept in memory, because a restart would
   publish it again.
4. When the state is not known yet, or someone is already dealing with it,
   repeat the previous key with `kept: true`, or return `deferred`. Never list
   something as true from memory alone. When it cannot be read, return `unreadable` with a sentence a
   person understands. Returning nothing means "it is over".
5. Return `causes` when you know what started it (`request:<id>`, `run:<id>`).
   The environment is added for you.
   Return `occurredAt` when the time it happened is recorded, never the time it
   was noticed.
6. Put someone else's text only in `details`. Facts and `summary` are saved.
7. `label` and `exists` get the owner's project: answer for something outside it
   as if it were absent.
8. Say in `timing` how soon it is noticed, if a person might expect it at once.
9. Add it to `createEventSources`. Nothing else changes: the engine, screens,
   agent tools and CLI read the catalogue.

Test a source by reading it through a real ledger with the helpers in
`sources/sources-test-support.ts`: once per occurrence, nothing after a
restart, and nothing while the state is unknown.

## Templates

A template is a ready-made automation the person only has to aim. It is data:
an ordinary trigger and an ordinary action with places left open. Nothing is on
until someone makes an automation from one.

| Template | Asks for | Does |
| --- | --- | --- |
| `watch-pull-request` | One pull request, or a project for every pull request in it | Whenever a required check fails or it conflicts, tells the tab that opened it. For one pull request it ends when that merges or closes. Pauses after 10 firings in a row without progress or 8 failed reads in a row; says so when nothing follows for 15 minutes |
| `agents-finished` | Agent tabs, and optionally how long to wait | Tells its owner once, when the last one finishes or time runs out |
| `launch-after-merge` | A pull request, a project, an agent and a prompt | Launches an environment once the pull request is merged |

A surface passes `on: {template, values}` instead of `on: {events, …}` and
leaves `action` out; an `action` or `name` that is given replaces the
template's. `ScheduledJobService.create` fills it in, and from there it is
checked, stored and fired like one put together by hand: the owner's permission,
the refused actions and the limits all apply. The record keeps the template's id
in `template`, which nothing acts on. Changing a template later does not change
automations already made from it, and editing one shows its ordinary parts.

An agent or coordinator can only mean its own project, so inputs taken from a
field with `scope: "project"` are filled in for it. A project's own page does
the same.

Watching turned on after a check has already failed waits for the next event,
like every repeating automation.

### Adding a template

1. Add an entry to `AUTOMATION_TEMPLATES` in
   `automation-events/templates/index.ts`. Nothing else changes: the dialog,
   agent tools, public actions and CLI list what is there.
2. Declare what it asks for in `inputs`. `field` takes a value of an event's
   field, with the choices that field offers (`many` for several); `text`,
   `minutes` and `choice` are what they say. Without `optional` an input is
   required; `unless` names another input that makes it unnecessary, and `empty`
   says what leaving it out means.
3. Write `on` and `action` as a caller would, with `{$input: "name"}` where a
   value goes. A place whose input was not given disappears with its key. An
   object with `$if: "name"` disappears when that input was not given.
4. Set `limits` for anything that repeats.
5. If it needs something the parts cannot say, extend the general part or the
   event's source. A template has no code of its own, which
   `templates/templates.test.ts` and the generality test check.
6. Test it in `templates/templates.test.ts`, over the real sources and a made-up
   machine.

## Event triggers

`{kind: "event", on, wait, repeat, deadlineMinutes?, until?, limits, labels}`,
given to the surfaces as `on: {events, wait?, repeat?, deadlineMinutes?,
until?, limits?}`.

| Part | Meaning |
| --- | --- |
| `events` | Conditions, each an event type with `where`: field name to accepted values. Every named field must match one of its values |
| `wait` | `any` (default), `all`, or a count. When a condition lists values of an `identifies` field, each value is one thing to wait for, and a count counts different things. Otherwise a count counts events. Either way one event counts once, however many conditions it meets |
| `repeat` | Fire every time, or once (default) |
| `deadlineMinutes` | Fire after this long anyway, with the reason and what had not happened, or how many more a count needed. A repeating automation starts the time again after each firing |
| `until` | End when one of these happens. An event that also fires the automation fires it first |
| `limits` | See below |

An event automation is stored with record version 2. A version of Orkestrator
from before events skips records it does not know, so it can neither run nor
change one, and never takes it for a timed schedule. Timed schedules stay at
version 1 and are unchanged.

## Limits and loops

| Limit | Default | Then |
| --- | --- | --- |
| `perHour` | 20 firings (at most 100) | Paused, `limit-reached` |
| `withoutProgress` | 10 firings in a row about one thing | Paused, `limit-reached` |
| `failedReads` | Not set | Paused, `source-unreadable`. Failures less than 45 seconds apart count once |
| `quietMinutes` | Not set | The owner is told once that nothing has changed since it fired |
| Chain depth | 5 automations | Paused, `limit-reached` |

Reaching a limit always pauses and says why, to the owner: an agent or
coordinator in its own inbox, a person in the alerts pane.

A firing counts as *without progress* when its event's `signal` is `problem`,
or when automations led to it. An event with the signal `progress` about the
same thing clears the count.

**An automation is not set off by its own action.** A firing records which
request it made, and which workflow run or environment it started, together
with the chain of automations behind it. Events that come from one of those
carry the chain, and an automation ignores events whose chain includes it. This
also stops two automations setting each other off. What an agent goes on to do
in *other* conversations is not traced; the hourly and progress limits bound
that.

## Safety

- **Permission.** The action runs as the automation's owner, through the
  owner's own surface, checked at creation and again at every firing
  ([Authority](scheduled-jobs.md#authority)). Agents and coordinators only hear
  about their own project.
- **Not the user speaking.** A coordinator's automation keeps the origin of
  the turn that made it, so one made because of agent mail never passes as the
  user's instruction. It cannot carry the user's permission (`grant`).
- **Refused for everyone.** Merging or turning on auto-merge, deleting,
  running commands, changing settings or accounts, answering a question put to
  a person, and anything that always needs a confirmation. A timed schedule
  keeps the rules it had.
- **Outside text is data.** Titles, logs and comments are fetched when the
  message is sent and placed between two boundary lines with an id their author
  cannot know, after a sentence saying they are not instructions. They are
  never in a saved event, the automation's record or a log.
- **Told, not hidden.** When a source cannot be read, or something waited for
  by name no longer exists, the automation shows that it cannot be checked. An
  action that fails for good, or is given up after too many restarts, is shown
  too, since its event will not come again.

## Telling someone

The action `tell` sends a message about the event: to a role the event type
declares, to one agent tab, or to the automation's owner. When the target is
gone the result goes to the alerts pane and nothing is started, unless the
automation sets `ifGone: "launch"` with an environment to launch.

The operator's messages are backend notices, which wake an idle agent and wait
for a busy one. An agent or coordinator sends with its own `send_message`.
Prompts, launches and messages used as the action of an event automation get
the same account of what happened added to their text.

What an automation has to say to a person is kept on its own record
(`watch.notices`, at most 10) until it is dismissed.

The alerts pane lists the notices with `channel: "alerts"` under Needs you and
under its own Automations filter, for every connected machine. A row holds only
ids; opening it reads the text from the automation's record and offers the
environment while that still exists. Dismissing it there, in the automation's
history or with `dismiss_automation_notice` removes it for every window. It
does not count toward the app icon, which counts environments that wait, and
raises no desktop or phone notification.

## Where automations are made

Every surface asks the backend for the catalogue, so a new event appears in all
of them without a change.

| Surface | The events and templates | Making one |
| --- | --- | --- |
| Settings → Automations and a project's Automations tab | `list_automation_events`, and `list_automation_event_choices` for the values of a `lookup` field | "Start from" a template, or "When something happens" in the dialog. In a project the field with `scope: "project"` is filled in and not shown |
| Agents and coordinators | `list_schedules {"events": true}` | `create_schedule` with `on` and the action type `tell`, or `on: {template, values}` alone; coordinators can also change one with `update_schedule` |
| Public actions | `schedule.events`, with `event` and `field` for one field's values | `schedule.create` and `schedule.update` with `on` |
| `orkestrator` CLI | `schedule events [EVENT] [--field FIELD]` | `schedule create --on "EVENT field=value"` with `--tell`, or any other action; or `--template ID --set NAME=VALUE` |

The events are not listed in `create_schedule`'s description: that text is sent
with every turn, and the list grows with every event
(`agent-tools-schema-size.test.ts`, `coordinator-schema-size.test.ts`).

An automation keeps its kind: an event cannot be changed into a time or back.
