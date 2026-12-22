# Event hooks: where they would help

22 December 2026 · against `9c4813aef` · read from code and docs; nothing was run or measured

## Summary

**Build hooks, as a second kind of trigger on the scheduled-jobs engine.** A
schedule already says "at this time, do this, as this owner", with durable
claims, retries, history and authority checks. A hook says "when this happens,
do this, as this owner". Only the "when" is new.

- **The coordinator example half exists.** A coordinator is already woken when a
  worker it launched or prompted finishes. It cannot follow a tab it did not
  prompt, wait for several workers and wake once, or have anything happen other
  than its own model turn.
- **For PR notices, hooks should replace who gets told, not mail itself.** Mail is
  the delivery layer and is good at it. The weak part is that recipients are
  hard-coded broadcasts. A merge starts a turn in every open agent tab of the
  environment, although most have nothing waiting on it.
- **The largest gains are elsewhere:** waiting for several things at once,
  starting dependent work on a merge without a model turn, and reacting to review
  comments and failed checks.
- **One fix needed no hooks.** Awareness-only PR notices now use mail's existing
  `rideAlong` mode, which never starts a turn on its own.

**Decided by the user on 22 December 2026:** make the PR notice fix now; build a general
feature that anything can use, not only coordinators; leave phone notifications for later.

## What exists today

Orkestrator already has many hooks. Each is hard-wired, and several carry their own
bookkeeping for "exactly once".

| When | Then | Where |
| --- | --- | --- |
| A delegated worker's turn ends | Close the delegation, wake the coordinator | `core/index.ts` (`onActivityTransition`), `coordinator/service.ts` |
| Any worker turn ends | Finalize changes, look for a new PR, drain the queue and mail, advance the goal | `core/index.ts` |
| A review, build, graph or followed PR settles | Wake the coordinator | `coordinator/status-wakes.ts` |
| A worker's PR merges or closes, or the worker is deleted | Tell the coordinator | `coordinator/worker-outcomes.ts` |
| A PR the coordinator only linked changes | Tell the coordinator | `coordinator/pr-watches.ts` |
| An environment's PR merges | Tell every open agent tab | `git/pr-merge-tab-notices.ts` |
| An environment's PR merges | Ticket to Done, Linear label, update the project checkout, optional cleanup | `kanban-merge-closure.ts`, `linear/merged-label.ts`, `project-checkout-merge-follow.ts` |
| A PR is ready, or conflicts | Auto-merge, or launch Resolve | `git/pr-auto-merge.ts` |
| A review finishes | Auto-fix, then auto-PR | Multi Review service |
| A session hits a usage limit | Switch account, resend, tell the coordinator | `agent-accounts/auto-switch.ts`, `coordinator/usage-limit-notices.ts` |
| A worker needs a sign-in, or setup needs approval | Tell the coordinator | `coordinator/service.ts` |
| An agent stops or asks something | Badge, sound; a desktop notification for questions and waits only | `useNotificationSoundService.ts` |

What this leaves out:

1. **No user-defined rules.** Every pairing above was written by a developer.
   Status updates have one global three-way setting.
2. **Only work the coordinator started counts.** A review, build or tab turn the
   user started has no workflow association, so it never wakes the coordinator.
   `adopt_workflow` takes over an existing association; it cannot create one.
3. **Ordinary agents cannot subscribe to anything.** They can only set timers.
4. **The reaction is nearly always a model turn,** even when the right reaction
   is mechanical.
5. **Every delegation wakes separately.** Five parallel workers can cost five
   coordinator turns before there is anything to decide.

## Hooks or mail for PR notices?

They are different layers, and the answer is both.

```mermaid
flowchart LR
  A[Detection<br/>PR monitor, turn ends] --> B[Subscription<br/>who cares, and when]
  B --> C[Action<br/>what should happen]
  C --> D[Agent mail<br/>wake an agent]
  C --> E[Backend action<br/>launch, ticket, graph]
  C --> F[Tell the user<br/>desktop, phone, webhook]
```

Mail supplies things a hook would otherwise have to rebuild: a durable inbox, waiting
for a busy agent, batching, loop budgets, restart recovery and delivery between
machines. Any hook that wakes an agent should send mail. A hook that starts an
environment or notifies the user should not involve mail at all.

| Question | Mail as used today | Hook that delivers by mail |
| --- | --- | --- |
| Who is told of a merge | Every open agent tab that accepts injected mail | Tabs that asked, plus the coordinator following it |
| Cost when nobody is waiting | A turn per tab, to acknowledge and stop | Nothing |
| Follow-up without a model | Not possible | Launch, ticket or graph action directly |
| Speed | Unchanged | Unchanged |
| Surviving a restart or a busy agent | Yes | Yes, the same mechanism |

**Hooks do not make PR news faster.** Detection is polling: about 20 s for an open
PR, 2 minutes once it is quiet, and at most every 2 minutes for a PR the coordinator
only linked. Faster detection needs GitHub webhooks, which need an address GitHub
can reach. That is a separate decision, and hooks would benefit without changing.

### The fix that needed no hooks

At `9c4813aef`, `pr-watches.ts` described its notices as awareness only but sent them as
ordinary waking mail. It counts a change to "checks running" as news, so one push could
wake the coordinator when checks started and again when they finished, for a PR nobody
asked it to follow.

The change made with this report sends every watched-PR change as `rideAlong`, except a
merge, close or deletion, which end the watch. It arrives with the next real wake and
expires after 24 hours. The cost is that the coordinator may never hear of a change if
nothing else wakes it, which suits news it can read again at any time. The user still sees
the line in the transcript at once.

The broadcast to tabs stays until agents can subscribe, then becomes opt-in.
How often either happens on a real installation has not been measured.

## Where hooks could help

"Today" is what the code does now. **Value** weighs how often it would matter against
what it saves. Items marked ★ are the ones I would build first.

### Coordination

| # | Hook | Today | Value |
| --- | --- | --- | --- |
| 1 ★ | Wake me when this tab finishes, whoever started it | Only for tabs the coordinator prompted | High |
| 2 ★ | Wake me once when **all** of these finish (or any, or the first N) | One wake each | High |
| 3 ★ | Wake me if this has **not** finished in 45 minutes | A separate timer that fires regardless | High |
| 4 ★ | When worker A's PR merges, launch worker B from the new base | A coordinator turn has to notice and launch | High |
| 5 | When a worker finishes without a report or fails, retry it once, then tell me | Coordinator decides each time | Medium |
| 6 | Worker to worker: wake me when the API branch is pushed | Workers cannot subscribe; mail between siblings does not wake | Medium |
| 7 | When main moves, tell workers whose changed files overlap | Only a conflict on an open PR is noticed | Medium |
| 8 | When the user takes over a worker's tab, tell the coordinator to stand back | Not signalled | Medium |

### Pull requests and CI

| # | Hook | Today | Value |
| --- | --- | --- | --- |
| 9 ★ | A review comment or change request arrives: prompt the PR's tab to address it | Follows do not report comments | High |
| 10 ★ | A required check fails: prompt the PR's tab with the failing job's log | Wakes the coordinator, which then relays | High |
| 11 | PR merged: run a graph (changelog, docs, smoke test) | Fixed merge effects only | High |
| 12 | PR open and untouched for three days: remind me, or close it | Nothing | Medium |
| 13 | PR ready: notify me on my phone (deferred) | A shimmer in the sidebar | High |
| 14 | A dependency-bot PR opens: run Multi Review on it | Manual | Medium |
| 15 | A check on main goes red: launch an investigation from that commit | Nothing; main is not watched | Medium |
| 16 | A release is published: comment on the tickets it contains | Nothing | Low |

### Tickets and planning

| # | Hook | Today | Value |
| --- | --- | --- | --- |
| 17 ★ | A ticket moves to a chosen column or gets a label: start a build pipeline | The Build button, or a coordinator | High |
| 18 | A blocking ticket is done: start the ones it blocked | Coordinator tracks this by hand | High |
| 19 | A Linear issue is assigned to me: create a ticket, or draft a plan | Manual | Medium |
| 20 | A ticket is created by Self-improvement: triage it and add criteria | Filed and left | Medium |
| 21 | The last ticket of a feature closes: summarize the feature | Nothing | Low |

### Quality

| # | Hook | Today | Value |
| --- | --- | --- | --- |
| 22 | A prompt environment finishes with commits: start Multi Review | Coordinator, or by hand | High |
| 23 | Review finds a critical issue: hold auto-PR and notify me | One path for all severities | Medium |
| 24 | Changes touch auth, migrations or CI files: add a specialist reviewer | Same panel for everything | High |
| 25 | A test fails, then passes alone: file a flaky-test case | Agents are told to in AGENTS.md | Medium |
| 26 | Before a PR opens or merges: a check must pass (a **gate**) | Pipelines only | High, but later |

### Environments, machines and cost

| # | Hook | Today | Value |
| --- | --- | --- | --- |
| 27 | Container idle for two hours: stop it | No idle stop found in the code searched | High |
| 28 | Environment ready: warm caches, start the dev server | Setup commands only | Medium |
| 29 | Setup failed: launch an agent to diagnose it | Badge only | Medium |
| 30 | Container ran out of memory: tell its agent why its command died | Counted in Docker settings only | Medium |
| 31 | Disk or memory passes a limit: pause new launches and tell me | Figures shown, no reaction found | Medium |
| 32 | A machine reconnects: resume the work queued for it | Coordinators waiting on it are told | Medium |
| 33 | A usage window resets: resume what stopped | Resend exists per session | Medium |
| 34 | A session or project passes a token budget: pause and ask | Goals and graphs have their own limits | High |

### Reaching the user and other tools

| # | Hook | Today | Value |
| --- | --- | --- | --- |
| 35 | An agent has waited on me for five minutes: escalate to my phone (deferred) | Desktop only, and only while a window is open | High |
| 36 | Daily digest: merged, waiting, stuck | A schedule could prompt an agent for it | Medium |
| 37 | Post to Slack, Discord or any URL | Nothing outbound | High |
| 38 | Another tool starts Orkestrator work through an inbound webhook | CLI and Control MCP calls only | Medium |
| 39 | `orkestrator` CLI waits for an event in a script | `--follow` polls | Medium |
| 40 | Voice client speaks up when something needs an answer | A relay polls every few seconds | Low |

## Proposed design

```text
Automation
  owner      operator | control-mcp | agent | coordinator     (as schedules)
  trigger    { at | cron | interval }                         (as schedules)
           | { on: event, filter, count: all | any | n, deadline?, repeat }
  action     remind_me | send_message | prompt | launch | graph | tool | notify
  limits     max fires per hour, coalescing window, expiry
```

A coordinator call would look like this:

```text
create_schedule {
  requestId: "after-api-and-ui",
  on: { event: "turn.ended", tabs: [A, B, C], count: "all", deadline: "+45m" },
  action: { type: "remind_me", body: "All three finished. Compare and pick one." }
}
```

`remind_me`, its delivery by mail, the owner checks, `sched:<fireId>` replay keys and
the fire history all exist. The new parts are an event ledger, matching, and the
trigger form.

### First events

| Event | Source | Note |
| --- | --- | --- |
| `turn.ended` | `sessionRequestOutcome` | Carries completed, failed, interrupted or unknown. Idle alone is not success |
| `turn.waiting` | Activity observer | After the existing 20 s debounce |
| `pr.opened`, `pr.checks-failed`, `pr.conflicts`, `pr.ready`, `pr.merged`, `pr.closed` | PR monitor | Reuse `pullRequestStatus` |
| `workflow.settled` | Reviews, builds, graphs | Reuse the status keys |
| `environment.ready`, `environment.setup-failed`, `environment.deleted` | Environment record | |
| `ticket.moved`, `ticket.labelled` | Kanban writes | |

`pr.commented` (item 9) needs new polling, so it follows the first set.

### Decisions

**D1. Where hooks live.**

| Option | For | Against |
| --- | --- | --- |
| **Extend scheduled jobs (recommended)** | Reuses owners, authority, claims, history, UI and CLI. One list of everything automatic | The model must grow beyond time. Scheduling is still experimental and off by default |
| A separate hook service | Clean model | A second copy of claims, authority and UI |
| Trigger nodes in graphs | Visual, good for long flows | Heavy for "tell me when X is done". Graphs stay available as an action |

**D2. Where events come from.**

| Option | For | Against |
| --- | --- | --- |
| **A durable ledger of a few named events, with a repair sweep (recommended)** | Survives restarts, can be tested, stable names | A new store, and each event has to be added on purpose |
| Listen to `resource-changed` | Already emitted for everything | Says only that a record changed. Its journal is in memory and bounded, so events are lost on restart |
| Each hook polls | No new plumbing | Slow, and the cost grows with hooks |

Where the change is one store write, the event should be recorded in the same
transaction. `prMergeNoticePendingUrl` already does this for merges. Turn ends are
observed, not written, so they also need the sweep.

**D3. A hook armed after the fact.** A tab may finish just before the hook on it is
created. Options are to wait for the next event, to refuse, or to check the current
state while arming. **Recommended: check while arming.** A one-shot hook whose
condition already holds fires at once; a repeating one waits for the next event. Without
this, the coordinator would sometimes wait forever.

**D4. Authority.** Options are the hook's own permissions or its owner's.
**Recommended: the owner's, checked again at every fire,** as for schedules. A
coordinator could watch any tab in its project, because that is a read, but still act only on
environments it created unless the project setting allows more.

**D5. Shell commands as actions.** Options are host commands, commands inside an
environment, or none. **Recommended: none at first, then inside an environment.** A
host command triggered by an outside event gives whoever caused the event a way
to reach the machine.

**D6. Naming.** Settings already uses "Hooks" for the provider hooks inside
plugins. **Recommended: call the feature Automations,** covering schedules and events
together, and keep "hook" for conversation.

### Rules it must keep

- **Loops.** Hook, action, event, hook again is the main hazard. Each fire carries
  its chain depth, a hook cannot be triggered by its own action, and hourly limits pause a hook
  rather than drop events silently. Wakes keep mail's existing budgets.
- **Outside text is data.** PR titles, comments and issue bodies can be written by
  strangers. They go to agents in a marked untrusted frame and are never merged
  into an instruction. Comment hooks should default to people with write access.
- **A fired hook is not the user speaking.** It keeps the origin of the turn that
  created it, as schedules do, so a worker's message cannot arm a hook that later
  passes as the user's instruction.
- **Nothing that needs confirmation** can be an action: deletes, discards, project
  creation. Merging stays with auto-merge and the authorized-merge setting.
- **Hooks shipped in a repository** need approval on each machine, as `setupLocal` does.
- **Gates are a different feature.** Most items react after the fact, so a failure delays
  or loses a reaction but blocks nothing. Items 23, 24 and 26 change or hold work before it
  proceeds, so they need a timeout and a rule for what happens when the check itself breaks.
  They should cover only operations Orkestrator performs, not each provider's tool calls.

### A constraint on the coordinator's tools

The coordinator's tool list is at its enforced limit: 98 of 98 tools, and 106,696 of
106,700 bytes (`coordinator-schema-size.test.ts`), because it is sent on every turn.
Adding an `on` field to `create_schedule` avoids a new tool, but still needs
other descriptions trimmed or the limit raised.

## Suggested order

| Step | Contents | Result |
| --- | --- | --- |
| 0 | `rideAlong` for watched-PR updates (done with this report) | Fewer empty coordinator turns; no new concepts |
| 1 | Event ledger, `on` trigger, all/any/deadline, and turn, PR and workflow events, for every owner schedules have: the user, any agent and coordinators. The user creates them in the Schedules view and the CLI, agents with `create_schedule` | Items 1 to 4, 6, 10, 11, 22 |
| 2 | Ticket and environment events; ready-made templates; desktop `notify`; the merge broadcast becomes opt-in | Items 12, 17, 18, 20, 28, 29 |
| 3 | PR comment events; outbound webhook | Items 9, 37 |
| 4 | Gates; repository-shipped hooks; inbound webhooks | Items 23, 24, 26, 38 |
| Later | Phone delivery | Items 13, 35 |

Step 1 serves every owner from the start, so the trigger, filters and authority checks are
not shaped around coordinators and widened afterwards.

**Leave the hard-wired behaviours in place.** Status wakes, auto-merge and ticket
closure encode many edge cases with tests. They can publish events to the ledger, but
rewriting them as user-editable rules would add risk without a visible gain.

## Not established

- How many coordinator and tab turns PR notices cost in practice. The mail store
  holds the data; a count from before step 0 would show its worth.
- Whether hooks on another machine's tabs should be evaluated there or on the
  command node. Relayed events exist; the restart behaviour needs a design.
- Phone delivery. The iOS app has no push notification code today, so item 35
  needs either Apple push set up or a webhook to an existing service.
