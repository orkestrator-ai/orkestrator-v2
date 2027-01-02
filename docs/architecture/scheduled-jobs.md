# Scheduled jobs

Status: Living — backend-timed schedules: model, timing and DST rules,
missed-fire catch-up, exactly-once claims, authority, surfaces and the
decisions behind them.

A schedule tells the backend to do one thing at a set time: once ("at 03:12
tomorrow") or repeatedly (a cron expression or a fixed interval). The backend
owns the timing. Nothing depends on an agent session staying alive, awake or
connected, so a coordinator can say "wake me at 03:12 and I will resume the
stalled workers" in one durable tool call and end its turn.

The app calls these automations, together with those that fire when something
happens instead of at a time. This page covers timing and everything the two
share (records, claims, actions, authority, surfaces);
[automations.md](automations.md) covers events.

| File | Purpose |
| --- | --- |
| `packages/protocol/src/scheduled-jobs.ts` | Record types, limits, trigger normalization, next-slot maths, owner keys |
| `packages/protocol/src/schedule-time.ts` | Time zones, cron parsing, DST-aware next fire, one-shot time forms (`Intl` only, shared with the renderer's preview) |
| `apps/backend/src/core/scheduled-jobs/model.ts` | Pure state transitions run inside one storage transaction: claim, heartbeat, settle, pause, resume, manual run |
| `apps/backend/src/core/scheduled-jobs/store.ts`, `layout.ts` | The `scheduled-jobs` database store, one row per schedule, its limits, and `scheduled-job-receipts` for the finished ones that were removed |
| `apps/backend/src/core/scheduled-jobs/retention.ts` | Which schedules count towards the limits, and which finished ones are removed |
| `apps/backend/src/core/scheduled-jobs/service.ts` | Timer loop, claims, execution with heartbeats, CRUD with visibility rules, lifecycle hooks |
| `apps/backend/src/core/scheduled-jobs/executor.ts` | Runs a fire as its owner; refuses at creation what the owner could not do |
| `apps/backend/src/core/scheduled-jobs/tools.ts` | `create_schedule`, `list_schedules`, `cancel_schedule` for agents and coordinators; `pause_schedule`, `resume_schedule`, `update_schedule` for coordinators |
| `apps/backend/src/core/mcp-in-process.ts` | Calls one MCP tool of a scoped server in-process |
| `apps/backend/src/core/public-api/actions-schedules.ts` | The `schedule.*` public actions (CLI, Control MCP operator credentials) |
| `apps/backend/src/core/commands/registry-scheduled-jobs.ts` | Registry commands the UI and the coordinator tools call |
| `apps/web/src/components/settings/SchedulesSettings.tsx` | Settings → Automations |
| `apps/web/src/components/settings/ScheduleManager.tsx`, `ScheduleDialog.tsx`, `schedule-api.ts` | The schedule list and create/edit dialog shared by Settings → Automations and a project's Automations tab |
| `apps/web/src/components/projects/ProjectSchedulesView.tsx` | A project's Automations tab |
| `packages/cli/src/client/commands/schedule.ts` | `orkestrator schedule …` |

## Experimental switch

Automations are experimental and off by default. `global.experimentalScheduling`
(Settings → Experimental → Automations) turns it on for that backend. The
switch is shown only when Settings is editing the window's own machine; the
Automations page and its actions use that same backend. While it is off:

- Settings → Automations is not offered, and a project's Automations tab shows
  a notice instead of the list. On the window machine it opens Settings →
  Experimental; on a remote node it enables scheduling there with a scoped
  `patch_global_config` call, preserving other settings and the command node.
- Every `*_scheduled_job` and `*_automation_*` registry command and every `schedule.*` public
  action (so `orkestrator schedule …` and operator Control MCP calls) is
  refused, the public actions with `capability-unavailable`.
- Agents and coordinators are not offered `create_schedule`,
  `list_schedules` or `cancel_schedule`, and coordinators not
  `pause_schedule`, `resume_schedule` or `update_schedule`.
- The scheduler claims nothing (`ScheduledJobService` option `enabled`, read
  each tick). Stored schedules are kept. When it is turned back on, a missed
  fire runs or is skipped under the usual [missed-fire](#missed-fires) rules.

Saving the global config wakes the scheduler, so the switch takes effect at
once rather than at the next safety tick. Environment-deletion cleanup of
schedules runs either way.

## Model

A schedule (`ScheduledJob`) records:

- **owner** and **ownerLabel**: who created it, and so whose authority each
  fire runs with (see [Authority](#authority)). `ownerKey` is the indexed row
  owner (`operator`, `control-mcp:<id>`, `env:<environmentId>`,
  `coordinator:<id>` or `coordinator:<id>:<conversation>` for a side agent).
- **trigger**: `{kind: "once", at}`, `{kind: "cron", expression}`,
  `{kind: "interval", everySeconds, anchorAt}` or
  [`{kind: "event", …}`](automations.md#event-triggers), normalized at creation.
- **timeZone**: an IANA zone, always stored. It defaults to the backend
  host's zone (`Intl.DateTimeFormat().resolvedOptions().timeZone`, `UTC` when
  the runtime cannot name one); a coordinator's `create_schedule` defaults to
  the user's own zone instead once it is known (see [Self-timers](#self-timers)).
- **action**: what fires (see [Actions](#actions)).
- **catchUpMinutes**: the per-schedule missed-fire window (default 15, 0 to
  10 080).
- **state**: `active`, `paused` (with `pausedReason`: `user`,
  `target-deleted`, `authority-lost`, and for events `limit-reached` or
  `source-unreadable`, and a message) or `completed` (a
  one-shot that fired, or a schedule with no future slot).
- **watch**: an event trigger's progress ([automations.md](automations.md#from-a-change-to-a-firing)).
- **nextFireAt**, **revision**, **fireCount**, and **fires**: the bounded
  history (20 fires; pending and running fires are never dropped).

Each **fire** has a stable `fireId`: `<scheduleId>@<slot epoch ms>` for a
scheduled slot, `<scheduleId>@run-<n>` for a manual run and
`<scheduleId>@event-<n>` for an event. Its state is
`pending`, `running`, `succeeded`, `failed` or `skipped`, with the attempt
count, a separate count of stale-claim interruptions, the claiming backend's token and heartbeat, start and finish times,
the number of coalesced missed slots, an `{code, message}` error and a small,
content-free outcome (operation, message, environment, session and run ids;
the base a launch resolved).

"Succeeded" means the action was **accepted**, as everywhere in the public
API ("Responses mean submitted"). A launched environment or a prompted turn
keeps running; follow it with `run get <operationId>` or in the app.

## Timing

`ScheduledJobService` arms one timer for the earliest moment any schedule
needs attention (its next slot, a pending retry, a running fire's heartbeat
deadline), capped at 30 s (`SAFETY_TICK_MS`). The cap makes a schedule
written by another backend sharing the data directory, a wall-clock change or
a host sleep visible within 30 s; `HostSuspendDetector` also wakes it on
resume. A tick lists the store (one uncached indexed read), claims due fires
row by row, executes up to four at once, and re-arms. Deadlines are wall
clock (`Date.now()`), not monotonic: a schedule names a time of day.

### Cron and DST

Cron expressions have five fields (minute, hour, day of month, month, day
of week) with lists, ranges, steps, month and weekday names, `7` as Sunday,
and `@yearly`/`@monthly`/`@weekly`/`@daily`/`@hourly`. When both day fields
are restricted a day matching either fires (classic cron). Wall times are
evaluated in the schedule's zone, with the same disambiguation as
`Temporal`'s default (`compatible`):

- A wall time that does not exist (the spring-forward gap; 01:30 in London
  on the last Sunday of March) fires once at the same wall time shifted
  forward by the gap: 02:30 BST.
- A wall time that occurs twice (the autumn fall-back hour) fires once, at
  its first occurrence, when the hour field names fixed hours (`30 1 * * *`).
  An expression whose hour field is `*` follows real time and fires in both
  copies of the repeated hour, so `*/15 * * * *` keeps its rhythm through the
  change.

The search walks calendar days in the zone. Days without an offset change are
plain arithmetic; a day with a change finds the change once by bisection and
classifies each wall time arithmetically. An expression that cannot fire in
five years (`0 0 31 2 *`) is refused at creation.

Intervals are elapsed time from an anchor (default: one interval after
creation), at least 60 s, and ignore the zone and DST entirely.

One-shot `at` accepts `HH:MM[:SS]` (its next occurrence in the zone: today if
still ahead, else tomorrow), `YYYY-MM-DDTHH:MM[:SS]` or with a space (a wall
time in the zone), an ISO time with `Z` or an offset (absolute), and relative
`+90s`, `+15m`, `+2h`, `+1d`, `+1h30m`.

### Missed fires

When a slot has passed by the time the scheduler looks (the backend was down,
the host slept, a fire of the same schedule was still running), every slot
up to now is coalesced into the latest one:

- If that latest slot is no more than `max(catchUpMinutes, 1 minute)` late,
  it fires **once** (`kind: "catch-up"` when more than a minute late), with
  `missed` counting the earlier coalesced slots.
- Otherwise it is recorded as `skipped` with error `missed` and the count.

Either way `nextFireAt` moves strictly past now, so missed ticks are never
replayed one by one. The one-minute floor keeps timer slop and short host
pauses from ever counting as missed, even with `catchUpMinutes: 0`. Time a
schedule spends paused is not caught up: resuming starts at the next slot
after now.

### Exactly once

- **Claims are transactions.** Moving a fire to `running` is one
  `updateStoreRow` (`BEGIN IMMEDIATE`) that re-reads the row, so two backends
  sharing a data directory can never both claim it. The store's only kind of
  writer is that single-row transaction ([storage.md](storage.md#concurrency)).
- **Only the writer fires.** The service fires only while this backend holds
  the registry writer lease (`registry-writer-lease.ts`), the same
  single-writer guard container reconciliation uses. Any backend may create
  and edit schedules; the writer picks the change up within one safety tick.
  `list_scheduled_jobs` answers whether this backend fires in `scheduler`
  (`{ firing: true }`, or `firing: false` with `writer-lease-lost`,
  `another-backend` or `newer-data-directory`), and Settings → Automations
  shows a notice from `schedulerPausedMessage` when it does not and there are
  schedules. The public `schedule.list` result carries the same `scheduler`
  (omitted, like the command's, after a clean lease release), and
  `orkestrator schedule list` prints that notice as a warning (stderr in human
  and ID output, where `--output id` prints the schedule IDs one per line; the
  envelope's `warnings` in JSON) whenever it is
  `firing: false`; listing still succeeds with exit 0. A lost lease is final until a restart; losing it announces a
  `scheduled-job` change, so an open Settings view rereads. A backend that
  started without the lease (`another-backend`) keeps trying every heartbeat
  and takes it once its holder stops refreshing it for 30 s, which is what a
  backend restarted just after a crash needs (`ReclaimingRegistryWriter`).
  It counts those 30 s on its own clock, from what it has itself watched,
  each retry adding at most one heartbeat, so a holder whose heartbeat could
  not fire while the host slept keeps its lease on wake.
  A lease won that way first settles the container operations the crashed
  holder left, writing with the won lease while the backend still reads as
  not holding it, so no schedule fires and no container mutation is admitted
  until that recovery is done; only then does it announce the same change. A
  live holder keeps its lease fresh,
  so a second backend beside it never wins. The field is
  additive: a renderer that predates it ignores it, and a backend that
  predates it sends none, which reads as no known pause.
- **One fire per schedule at a time.** A running fire or pending busy retry blocks the next slot
  until it settles.
- **Request keys make re-runs replays.** Every dispatch carries the request
  key `sched:<fireId>`: the public operation ledger, agent-mail idempotency
  and the coordinator's durable receipts all return the first attempt's
  outcome for a repeated key.
- **Abandoned fires are re-claimed.** A running fire heartbeats every 20 s. A
  fire whose heartbeat is 90 s old was left by a backend that stopped; the
  writer re-claims it and dispatches again under the same key (a replay if
  the first attempt got through). After three stale claims it fails as
  `interrupted`; busy refusals do not consume this recovery budget. A fire that fails while its own backend is shutting down is
  left running for the next backend rather than recorded as a failure.
- **Busy targets retry.** A refusal the target can outgrow (`busy`,
  `not-ready`, `dispatch-parked`, no main coordinator open) returns the fire
  to `pending` and retries every 30 s for up to 15 minutes from its first
  attempt, then fails. A refusal before admission consumes no request key.
- **A one-off self-timer waits for room in agent mail.** It is the only wake its
  owner will get, so when the mail store or the owner's mailbox is full
  (`store-full`, `mailbox-backlog-full`) it is retried every 60 s with no deadline.
  A repeating timer fails that fire and goes on with its next. A one-off self-timer
  that an earlier version gave up on for this reason in the last 7 days is
  sent once after the update, under its original request key (`reviveForRoom`). It
  is active again until then, so it can be paused or cancelled.
- **A late timer says so.** A reminder delivered more than 10 minutes after it was
  due begins with when it was due. When its text leaves no room for that, its
  subject says it.

## Finished schedules

Only schedules that can still fire count towards the limits on how many an
owner, or the data directory, may have (`canStillFire`): active ones, paused
ones, and a finished one while a manual run of it waits or runs. A paused
one-shot whose time has passed cannot be resumed, so it does not count, however
it came to be paused. Giving such a schedule or a finished one a new time, or
running it now, makes it count again, so that needs room as well. The check runs
under the write lock of the row it admits, so two creations cannot pass it
together.

A finished schedule stays in every list with its last outcome, and the
scheduler then removes it on its own:

- **Which.** A one-shot whose last fire succeeded, and a one-time event
  automation that fired or was called off and has nothing left to tell. One
  that repeats, is paused, or whose last fire failed or was missed is never
  removed on its own (`isRemovable`).
- **When.** 7 days after its last change, or earlier when its owner has 50
  newer ones or the data directory 1 000. The tick of the backend that fires
  removes at most 50, each in its own transaction, which leaves the row alone
  when it changed after it was picked. A finished schedule whose record has no
  readable owner or time of last change is kept and logged once per run
  (`job.remove-failed`); the others still go.
- **What is kept adds up.** Failed ones, and paused ones whose time has passed,
  do not count as able to fire, so a separate bound on stored rows (300 per
  owner other than the operator, 3 000 in all) refuses new schedules until some
  are deleted.

**A repeated request stays a repeat.** The id of an agent's or coordinator's
schedule comes from its owner and `requestId`, and its row is what recognises a
repeat. The transaction that removes the row therefore writes a receipt under
the same id: the owner key and project, nothing of the content. Creating a
schedule whose id has a receipt is refused (`ScheduleConflictError`), before its
time is read and again under the write lock. Receipts have no age limit, because
"+2h" repeated a year later would be a new timer. They are read only by id, and
are deleted with their owner: the environment, the side conversation or the
project. A schedule that someone deletes leaves no receipt, as before.

The operator's and a Control MCP credential's schedules leave no receipt. They
are created through `schedule.create`, whose repeats the
[operation ledger](public-cli.md) answers before the scheduler is asked. The key
the scheduler gets is the operation's id, which is new for every admission and
runs once, so a receipt could never match and nothing would ever delete it.

## Actions

| Kind | Operator / Control MCP credential | Agent | Coordinator |
| --- | --- | --- | --- |
| `action` | Any public **mutation** by name with its input (`mail.send`, `ticket.comment`, …) | One of its own agent tools by name (`send_message`, `create_ticket`, …) | One of its own tools by name (`send_message`, `start_environment`, …) |
| `prompt` | `session.prompt` to an idle session | Refused | `send_prompt_to_tab` (with `nodeId`) |
| `launch` | `environment.launch` | Refused | `launch_environment` (with `nodeId`) |
| `graph` | Operator only: the graph launch service | Refused | Refused: schedule its own `launch_graph` (`kind: "action"`) |

A scheduled turn has nobody to approve a plan, so outside an Interactive
environment its agent cannot switch itself to plan mode
([the rule](agent-engines.md#plan-mode-and-unattended-turns)). A schedule that
asks for plan mode by name still plans where the same tool may.

An event automation can also use [`tell`](automations.md#telling-someone).

`mail.send` is accepted on every surface and means "send agent mail as the
owner": external, inbox-only mail for the operator; the agent's or
coordinator's own `send_message` otherwise, with its normal routing (a
worker's mail to `"coordinator"` wakes it; peer mail follows the recipient's
policy).

A **reminder to oneself** is the one addition. No tab may mail its own
mailbox, so mail from an agent to its own environment (and tab), or from a
coordinator to `"coordinator"` or its own runtime id, is delivered as a
backend notice: a system sender (`source: "self-reminder"`, `resourceId` = the
schedule id) like a workflow status notice, which wakes the recipient subject
to mute, Off, pause and the hop budget. Mail to `"coordinator"` resolves to
whichever conversation is main when it fires and starts one if none is open,
exactly as a worker's mail would.

### Self-timers

A coordinator's `remind_me` action (tool surface only) is a reminder to
oneself with a fixed shape: `send_message` to `"coordinator"` for the main
coordinator, or to the side agent's own runtime id, so it comes back to the
conversation that set it, through the reminder path above. Its default name
is `Self-timer: <body>`, so the inbox subject says what it is for.

- **Limits.** Every coordinator reminder to itself counts as a self-timer,
  whether set with `remind_me` or as `send_message` to its own address. A
  one-shot one is at most 7 days ahead (`maxSelfTimerDelayMs`, also checked
  when one is retimed) and one owner (the main coordinator, or one side
  agent) holds at most 20 active ones (`maxPendingSelfTimers`), inside the
  general 50 per owner. Agents' reminders to themselves keep the general
  limits.
- **Time zone.** `at: "14:30"` and `"2026-10-30T14:30"` are read in the
  schedule's zone. For a coordinator that defaults to the user's own zone: the
  renderer sends its IANA zone (`clientTimeZone`) with every prompt it
  dispatches or queues, and a coordinator dispatch the user started records it
  as the workspace's `userTimeZone` (mail, timers and recovery never do). So a
  coordinator on a machine in another zone still means the user's 14:30. Until
  a renderer has sent one (an older renderer, a CLI-only user), the backend
  host's zone is used. The create result adds `timeZoneUsed` ("… (as given)",
  "… (the user's local time zone: the device they last prompted you from)" or
  "… (the user's local time zone is not known yet, so this machine's …)") and
  every schedule view adds `nextFireLocal`. A user who moves changes the zone
  with their next prompt.
- **Busy.** A reminder is mail from a system sender, so a coordinator that is
  mid-turn when it fires gets it when the turn ends (the mail drain holds it
  as busy and retries); several waiting messages arrive in one turn. It never
  steers into a running turn.
- **Account-switch permission.** `authorizeAccountSwitch: {platforms,
  nodeIds?, userInstruction}` stamps `input.grant`
  (`ScheduleAccountSwitchGrant`) on the reminder. The coordinator tool backend
  accepts it only for a one-shot timer from the main coordinator and only
  when the conversation's `lastTurnOrigin` is `user`; a `tool` action naming
  `grant` is refused, so it cannot be passed through. Turn origin is persisted
  before provider dispatch; a failed write blocks dispatch, and an ambiguous
  acknowledgement retains the new origin. Replaying a parked request cannot
  promote it to a user turn. The fired reminder says what the permission
  covers and that it lasts `selfTimerGrantWindowMs` (2 hours) after delivery;
  `switch_provider_account` checks the timer's newest succeeded fire against
  that window. Settings → Automations badges a timer that carries it ("May
  switch Claude accounts when it fires", "… until <time>", then "… lapsed"),
  with the user's words in its tooltip, and a switch it allowed is recorded
  and listed with the account. See
  [agent-accounts.md](agent-accounts.md#coordinator-switching).

A **launch** without `baseCommit` resolves its base when it fires: the newest
commit of `baseBranch` (the repository's base branch by default), fetched
through `get_project_base_branch_tip`, which now takes an optional `branch`.
The resolved pair is persisted on the claimed fire before dispatch and reused
on every busy retry or stale-claim recovery. A coordinator launch on another
node resolves that node's default base through `get_launch_options`; a
different branch on another node needs a pinned `baseCommit`. An operator
launch with neither field resolves and persists the default branch and its tip
through the same path.

A **graph** action (item 214) launches a saved graph template:
`{kind: "graph", request: {ref, projectId, environment, roles?, params?,
inputs?, ticket?}}`, the launch request without `requestId` or
`saveDefaults`. Creation parses it (`parseGraphLaunchRequest`) and refuses a
template that is not launchable now (untrusted, an engine template, compile
errors or pending acknowledgements). A fire calls the graph launch service
with `requestedBy: "schedule"`, the schedule's id and the request key
`sched:<fireId>`, from which the run id is derived, so a re-claimed fire finds
the run the first attempt created. The fire's outcome records the run id. A
template removed since creation (`not-found`) fails the fire and pauses the
schedule (`target-deleted`). Only the operator (the app, the CLI) schedules a
`graph` action; a coordinator schedules its own `launch_graph` tool so the
run, and its status wakes, are its own; agents and Control MCP credentials
cannot. Never authoring. Roles and parameters left out of the request take
the template's saved launch defaults for the project when the schedule
fires (then the settings' and the template's own); inputs, the ticket and
the environment are always in the request. Settings → Automations creates and
edits one ("Run a graph", with **Use the saved launch defaults** or pinned
roles and parameters), and so does `orkestrator schedule create|update
--graph TEMPLATE --project P (--environment ENV | --new-worktree |
--new-container)` with the other flags of `graph launch`
([public-cli.md](public-cli.md#graphs)).

A schedule can never create, change or cancel schedules, never runs a read,
and never runs an action that always needs a confirmation (`project.create`,
`environment.delete`, `environment.recreate --discard`, …), since nobody can
confirm at fire time.

## Authority

A schedule runs with the authority of whoever created it, re-established at
every fire:

- **Operator** (UI, `orkestrator` CLI): `public_action` as `operator`.
- **Control MCP credential**: `public_action` as `control-mcp:<id>`, with
  `controlMcpActionAllowed` checked against the credential's *current*
  policy. A revoked credential, or one no longer granted the action, pauses
  the schedule with `authority-lost`.
- **Agent** (agent tools MCP): the owner is the agent's mailbox tab,
  resolved exactly as `send_message` resolves its sender. A fire calls the
  agent's own tool in-process with the scope the HTTP endpoint would have
  authenticated for that tab, including its mail rate limits. Agents cannot
  schedule prompts or launches because they cannot perform them directly.
- **Coordinator** (Control MCP coordinator credential): a fire rebuilds the
  coordinator scope from the stored workspace — the current main
  conversation for a main schedule, the creating side conversation for a
  side schedule — with that role's capabilities, revalidates it like a
  request (`coordinatorInvoker`), and calls the coordinator's own tool
  in-process. Project, environment and project-home checks, the denied
  command list and node routing are the tool's own; coordinator read-only
  rules therefore still apply. A side agent can schedule only what it can
  call: mail and reminders. The owner also records the origin of the turn
  that created the schedule (`turnOrigin`, made `mail` by any update or
  resume from a turn the user did not start). The fire's scope carries it,
  so its mail and delegated prompts say they arose from agent mail when the
  schedule did, whichever turn the conversation ran last
  ([coordinator.md](coordinator.md#delegated-prompts-from-a-turn-the-user-did-not-start)).

At creation the executor refuses what the owner could not run directly
(`ScheduleAuthorityError`): a tool the owner's server does not list, a read,
a schedule tool, `restart_nodes` (only the user's own message may ask for a
restart), an ungranted public action, input the action's own parser
refuses. An update that replaces the action runs the same check against the
owner's current scope, and a new action that makes the schedule a
self-timer gets the self-timer delay limit even when the time is unchanged.
The fire-time check is the authoritative one.

Owners see and manage only their own schedules: a credential its own, an
agent its environment's (sibling tabs already share the environment), a
side agent its own, the main coordinator all of its coordinator's. The
operator sees and manages every schedule, and may retime, pause, resume, run
or delete any of them, but only the owner can change a schedule's action,
since it always runs as the owner.

### When the owner or the target goes away

| Event | Effect |
| --- | --- |
| Environment deleted | Its agents' schedules are **deleted**; other owners' schedules whose action targets it are **paused** (`target-deleted`) |
| Agent mailbox tab removed | The next fire pauses its schedules (`authority-lost`); revoking a session credential alone leaves durable schedules intact |
| Side coordinator conversation closed | Its schedules are **deleted** |
| Main coordinator conversation closed | Nothing: main schedules follow the next main |
| Project removed | Its coordinator's schedules are deleted; schedules launching into it pause |
| Control MCP credential revoked | The next fire pauses the schedule (`authority-lost`) |
| Target missing at fire time (an operator or credential prompt or mail answered `not-found`) | The fire fails and the schedule pauses (`target-deleted`) |

## Surfaces

- **Agents** (agent tools MCP, when messaging is enabled):
  `create_schedule`, `list_schedules`, `cancel_schedule`. Not on the bridges'
  auto-approve lists, so they follow the environment's approval policy.
- **Coordinators** (Control MCP): the same three tools, plus
  `pause_schedule`, `resume_schedule` and `update_schedule` (the coordinator
  form of `schedule.pause`, `schedule.resume` and `schedule.update`), under
  the coordinator capability `schedules`, granted to the main and side roles
  (`coordinatorRoleCapabilities`) and listed in
  `COORDINATOR_CONTROL_TOOL_NAMES` so Pi and OpenCode admit them. Each acts
  only on schedules the conversation may manage (above). `update_schedule`
  takes the create fields it changes (`name`, one of `at`/`cron`/
  `everyMinutes`, `startAt`, `timeZone`, `catchUpMinutes`, `action`); an
  action goes through the same conversion as `create_schedule`, so
  `remind_me` and `authorizeAccountSwitch` keep their rules (main only, a
  user-started turn, one-shot). A self-timer that carries the user's
  account-switch permission cannot, on its own, have anything changed that
  can move when it fires (`at`, `cron`, `everyMinutes`, `startAt`,
  `timeZone`, or `catchUpMinutes`, which would let a missed timer fire days
  late): the permission was given for that time, so the action has to be
  given again with `authorizeAccountSwitch` in a user turn, or the timer
  cancelled and set again. Its name can still change.
- **Operator MCP credentials**: the public actions below, as direct tools
  (`schedule_create`, …) and through `run_action`, under the new
  `schedules` capability (in `full` and `read-only`, not in `voice`).
- **CLI**: `orkestrator schedule list | get | create | update | pause |
  resume | run | delete | events` ([public-cli.md](public-cli.md#command-surface));
  `create` and `update` build mail (`--mail`), prompt (`--session`), launch
  (`--launch-project`), graph (`--graph`) and other (`--action`) actions, and `--on` waits for an
  event ([automations.md](automations.md#where-automations-are-made)).
- **UI**: Settings → Automations lists every automation with its owner, when it
  fires next (in its zone) or what it waits for and whether that can be
  checked, its state and last outcome; creates and edits
  every action kind, a graph launch included (with a client-side preview of
  the next three fires), pauses, resumes, runs now, shows history and
  deletes. It reads `list_scheduled_jobs` on mount, on
  every `scheduled-job` resource change and on view safety checks.
- **UI, per project**: the project page's **Automations** tab (after
  Coordinator) lists that project's schedules with the same list and dialog,
  on the project's own node. A project's schedules are those its agents or
  coordinator own and those whose action names the project (`launch`,
  `graph`, an action with `projectId`) or targets one of its environments (a
  prompt, mail to one of its tabs). `list_scheduled_jobs` and `schedule.list`
  with `projectId` resolve the project's environments from storage for that
  last case (`withProjectEnvironments`). A schedule created there runs as the
  operator; the dialog starts on "Launch an environment" in the project,
  offers only the project's agent tabs, fixes the project for launches and
  graphs, and leaves out "Other public action", so whatever it creates is
  listed with the project.

The tool form takes `everyMinutes`; the public action takes `everySeconds`.
Agent schedule tools also accept a caller `tabId`, required when an
environment credential has several mailboxes it may act as (OpenCode turns
are told theirs). A tab credential cannot claim another tab, and an
environment credential cannot claim a native tab that has its own.

```text
create_schedule {
  requestId: "wake-0312",
  at: "03:12",
  action: { type: "send_message", toEnvironmentId: "coordinator",
            body: "Usage window reset: resume the stalled workers." }
}
```

## Decisions

Each decision lists the options, the choice and its trade-offs.

1. **Where schedules live.** Options: a store on the `StorageService` chain;
   an engine store reached through `database.rows()` like usage history; a
   SQL table with a migration. **Chosen: an engine `record` store
   (`scheduled-jobs`), one row per schedule, written only with
   `updateStoreRow`.** Single-row transactions are exactly the claim
   primitive exactly-once needs, need no migration, and keep the
   whole-value/transactional writer rule trivially true. Cons: listing reads
   every row (fine at the 1 000-schedule bound); the writer-guard test does
   not parse engine stores, so the rule is upheld by having one write path.
2. **Who fires.** Options: every backend sharing the data directory; a new
   scheduler lease; the existing registry writer lease. **Chosen: the
   registry writer lease, with transactional claims underneath.** It is the
   repository's single-writer guard already; the claim transaction covers a
   lease handover. Con: a non-writer backend's edits wait for the writer's
   next tick (≤ 30 s).
3. **Missed fires.** Options: always run every missed fire; always skip;
   run once if within a window. **Chosen: coalesce to the latest slot, run it
   once if within `catchUpMinutes` (default 15, floor 1 minute), else record
   a skip.** Pros: no thundering herd after downtime, the 03:12 wake still
   arrives after a short outage, every decision is visible in history. Con:
   long outages skip work by design; a schedule that must always run sets a
   large window.
4. **Cron and DST maths.** Options: a library (croner, cron-parser);
   `Temporal` (available in Bun 1.4 but not in the repository's TypeScript
   `lib` or the renderer); a small `Intl` implementation. **Chosen: our own
   `Intl`-based module with `Temporal`'s `compatible` rules.** Pros: no
   dependency or lockfile churn, runs in backend, CLI and renderer, the DST
   semantics are ours and tested. Con: we maintain a cron parser
   (five fields; no seconds, `L`, `W` or `#`).
5. **Fire identity and idempotency.** Options: random fire ids; slot-derived
   ids. **Chosen: `<schedule>@<slot ms>` and dispatch key `sched:<fireId>`.**
   The same slot always has the same id, so a re-claimed fire replays rather
   than repeats through every existing idempotency store. Con: ids reveal the
   slot time (not sensitive).
6. **"Succeeded".** Options: wait for a launched turn or prompt to finish;
   record acceptance. **Chosen: acceptance**, with the operation id recorded
   for `run get`. A scheduler holding fires open for hours would block the
   next slot and duplicate the public run observer. Con: a turn that later
   fails still shows a succeeded fire.
7. **How agents' and coordinators' actions run.** Options: re-implement
   their permissions for the scheduler; dispatch public actions under a new
   authority; call their own MCP tools in-process with their own scope.
   **Chosen: their own tools, in-process.** Nothing can be scheduled that
   the owner could not do directly, every boundary check is the existing one,
   node routing works unchanged, and the public-action authority set stays
   `operator | control-mcp:<id>`. Con: a fire builds an MCP server per call
   (cheap; schedules fire rarely).
8. **Coordinator owner identity.** Options: the conversation; the project's
   coordinator. **Chosen: main schedules belong to the coordinator and run
   as the current main; side schedules belong to their conversation.** This
   mirrors how open delegations move to the next main, so "wake me at 03:12"
   survives the user swapping the main's provider. Con: a main schedule may
   wake a different agent than the one that created it (by design, the same
   as worker reports).
9. **Reminders to oneself.** Options: forbid them (mail to one's own mailbox
   is refused); a new mail source; a system notice with the existing
   `workflow` source. **Chosen: a system notice with `source: "workflow"`
   and `resourceId` = the schedule id.** It reuses the wake path status
   notices use, needs no protocol change in bridges and the renderer, and can
   only reach the owner's own mailbox. Con: in the inbox it looks like a
   workflow notice; the subject ("Scheduled reminder: …") and the `sch_`
   resource id tell them apart.
10. **Deleting an owner: pause or remove.** **Chosen: remove the schedules an
    environment's agents or a closed side conversation own; pause other
    owners' schedules that target a deleted environment or project.** The
    owner's authority (tab, mailbox, credential) cannot be re-established,
    so a paused schedule could never run again, and environment deletion
    already removes everything environment-scoped, prompt text included.
    Schedules owned by someone else are paused instead, because their owner
    still exists and should decide. Con: an agent's schedule history goes
    with its environment.
11. **Revoked credentials.** Options: delete; pause at revocation; pause at
    the next fire. **Chosen: pause at the next fire (`authority-lost`).**
    The fire-time check is required anyway and keeps the credential store
    free of scheduler hooks. Con: the paused state appears only when the
    schedule would have fired.
12. **What may not be scheduled.** Reads, `schedule.*` and the schedule
    tools, and actions that always need confirmation. Pros: no recursion, no
    unconfirmable destructive actions. Con: a nightly `environment.delete`
    must be done another way.
13. **Busy targets.** Options: fail at once; queue in the session; retry.
    **Chosen: retry every 30 s for 15 minutes.** `session.prompt` refuses a
    busy session rather than queueing; a scheduled prompt at 03:12 should not
    fail because a turn was still finishing. Con: a fire may land up to 15
    minutes late (recorded as attempts).
14. **CLI and MCP parity.** **Chosen: eight `schedule.*` public actions**,
    which give the CLI commands and the operator MCP direct tools through the
    existing parity tests (`command-actions.test.ts`, the direct-tool
    generator). Agent and coordinator surfaces get three tools in their own
    vocabulary (`type: "send_message"`, `everyMinutes`).
15. **UI placement.** Options: a project board tab; a Settings section.
    **Chosen: both.** Settings → Automations, a command-node section, lists
    this backend's schedules across projects (operator schedules need not
    belong to a project). A project's Automations tab lists and creates that
    project's schedules on the project's own node, sharing the list and
    dialog components. Membership is derived from the owner and the action
    rather than stored, so existing schedules need no migration and an agent's
    or coordinator's schedule appears without anyone tagging it. Con: an
    operator schedule whose action names no project or environment (an
    "Other public action" without `projectId`) appears only in Settings.
16. **Coordinator edits (pause, resume, update).** Options: only cancel and
    re-create; the three edit tools for coordinators only; the same for
    agents too. **Chosen: coordinators only.** A coordinator's schedule can
    carry an account-switch permission, a resolved launch base and fire
    history that a re-create would lose, and a coordinator postponing its own
    wake is the common case. Agents keep the three original tools: their
    schedules are mail and reminders, cheap to re-create, and a new agent tool
    would join every bridge's approval surface. `update_schedule` has no
    `expectedRevision`: the coordinator's views do not carry the revision.
    Con: a coordinator and the user editing the same schedule at once resolve
    last-writer-wins.
17. **Repeats of a removed schedule.** Options: keep the finished row for ever;
    a receipt that expires; a receipt that lives as long as its owner.
    **Chosen: a receipt that lives as long as its owner**, in its own store,
    and a repeat is refused rather than answered with the old schedule. Pros:
    a repeat never sets a second timer, and the scheduler, which reads
    every schedule on each tick, never reads receipts. Cons: about a hundred
    bytes stay for each removed schedule of a coordinator, and a very late
    repeat gets an error instead of the first answer. The operator and Control
    MCP credentials get none: the operation ledger recognises their repeats.

## Limits

1 000 schedules that can still fire per data directory; 50 per owner other than
the operator; the rest are kept and bounded separately
([Finished schedules](#finished-schedules)); 20
active self-timers per coordinator owner, each at most 7 days ahead; 20
fires of history each; action input 64 KiB; prompt 100 000 characters;
intervals 60 s to 366 days; catch-up 0 to 10 080 minutes; at most four fires
executing at once per backend.

## Testing

- `packages/protocol/src/schedule-time.test.ts`: cron parsing, DST gap and
  overlap in London and New York, one-shot forms, performance on a change day.
- `apps/backend/src/core/scheduled-jobs/service.test.ts`: persistence across
  a restart, catch-up within and beyond the window, the tolerance floor,
  re-claiming an abandoned fire, exactly-once claims across two backends on
  one data directory, the writer gate, busy retries, run now, pause and
  resume, bounded history, visibility and lifecycle hooks.
- `apps/backend/src/core/scheduled-jobs/retention.test.ts`: what counts towards
  the limits, for one owner and in all, which finished schedules are removed and
  when, months of use, and a repeated request after its schedule was removed.
- `apps/backend/src/core/public-api/public-api-schedules.test.ts`: the real
  registry and storage with a scripted provider. A schedule fires each action
  kind (mail, a prompt that waits out a busy session, a launch whose base
  commit is resolved at fire time), `schedule.*` and credential scoping, a
  revoked credential pausing its schedule, and an agent's schedules running
  through its own tools (peer mail and a reminder to itself).
- `apps/backend/src/core/scheduled-jobs/graph-schedules.test.ts`: an
  operator's graph schedule fires once through the launch service as the
  schedule; an unlaunchable template, a malformed request and other owners are
  refused at creation; a removed template pauses the schedule.
- `apps/backend/src/core/public-api/actions-schedules.test.ts`:
  `schedule.list`'s `scheduler` for each writer-lease state.
- `packages/cli/tests/schedule-command.test.ts`: the flags of every action
  kind, `--graph` included (the stored request the backend's parser accepts
  unchanged), refusals before anything is sent, and `schedule list`'s
  not-firing warning for each reason (stderr and JSON `warnings`), on stderr
  beside the IDs in `--output id`, none when firing or without a status.
- `apps/backend/src/core/scheduled-jobs/coordinator-schedules.test.ts`: the
  real Control MCP endpoint: a coordinator's "wake me at 03:12", a scheduled
  launch through its own `launch_environment`, side-agent refusal, listing
  and cancelling; pause and resume, an update re-checked as a creation (a
  side agent refused a tool it cannot call, schedule tools and reads refused,
  only the owner changing an action, the self-timer limit on a new action),
  and a timer carrying the account-switch permission retimed only in a user
  turn.
- `apps/backend/src/core/coordinator/timers-and-accounts.test.ts`: self-timers
  over the real Control MCP endpoint (relative and absolute times and the
  zone reported, delivery to the main or side conversation, cancelling, a
  restart, the delay and pending limits, a permission refused in a mail
  turn), and the "check in 2 hours and switch accounts" scenario end to end
  with fake accounts.
- `apps/web/src/components/projects/ProjectSchedulesView.test.tsx`: the
  project tab's filtered read, the dialog's project defaults, choices and
  locked project, untouched graph/mail/prompt edits, remote command and
  resource-change isolation, graph reads, and node-local feature enablement
  (saving, failure and remount). The project filter over environments is in
  `service.test.ts`; `public-api-schedules.test.ts` also checks it through
  `schedule.list`, retaining credential ownership restrictions.
- `e2e/WorkspaceBarHeight.spec.ts`: Scheduling participates in the keyboard
  focus walk in bar and grid presentations; a project schedule can be created
  from the tab and restored after switching away and reloading.
- `apps/web/src/components/settings/SchedulesSettings.test.tsx`: the
  settings list, actions, create/edit dialog (a graph schedule with saved
  defaults or pinned roles and parameters, and its edit) and history;
  `graph-schedule-model.test.ts` the graph form's rules.
