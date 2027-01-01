# Unread attention

What an environment's unread mark holds, why a failure in it happened, and when
a success replaces it. One stored mark feeds the sidebar row, the alerts pane with its count,
the desktop app's badge, the coordinator's `list_waiting_on_user` and every
connected machine's copy of them. How it is shown is in
[federation.md](federation.md#sidebar-presentation).

The rules are pure functions on the environment record in
[`storage/unread-work.ts`](../../apps/backend/src/core/storage/unread-work.ts).
`ProjectsRepository` calls them under the environment's lease, so the mark, its
revision and the last-activity time are one write.

## What the mark holds

- **One entry per tab** (`unreadSessionEntries`, at most 32): the newest result
  of that tab's agent, with its own time and, for a failure, its
  `failureReason`.
- **One environment-wide reason** (`unreadEnvironmentReason`) for work no tab
  owns: a build pipeline, a graph run, a review or a terminal.
- **The environment-wide failures** (`unreadEnvironmentFailures`,
  backend-private): at most one per source, each with the source that recorded
  it, its time and its `reason`. Clients see the newest one: its time as
  `unreadEnvironmentFailureAt`, its reason as `unreadEnvironmentFailureReason`
  and, when a build recorded it, `unreadEnvironmentFailureSource`, which
  `toClientEnvironment` works out from the list.
- **A session no tab owns**, such as the one that fixes a review's findings, has
  an entry like a tab's, but nothing to open. A summary has one place for a
  failure without a tab (`environmentFailureAt`, its source and its reason): the
  newer of this one and the environment-wide one, with all three fields from the
  same failure. The row, the alerts pane and the message on opening then agree
  on which failure is the newest.
- **`unreadRevision`**: moves with every change of the mark. It is part of what
  the push layer compares, so a connected machine's row follows a change nobody
  opened.

`unreadReason` is the reason that matters most of all of them: a question or
wait, then a failure, then a finish.

## Why it failed

A failure is stored with a short reason when it is recorded and something named
the cause. The reason is a code from one fixed list,
[`failure-reasons.ts`](../../packages/protocol/src/failure-reasons.ts), never
text: no prompt, code, path, account, credential or provider message can reach
the record, the sidebar or another machine through it. **An unknown cause stores
nothing** and the failure keeps its general words ("Agent failed"). It is never
guessed.

| Code | Shown as | Where it comes from |
| --- | --- | --- |
| `authentication` | Agent failed: sign-in needed | The provider's error |
| `usage-limit` | Agent failed: usage limit reached | The provider's limit signal, else its error |
| `rate-limit` | Agent failed: rate limited | The provider's error |
| `billing` | Agent failed: billing problem | The provider's error |
| `model-unavailable` | Agent failed: model unavailable | The provider's error |
| `context-exhausted` | Agent failed: conversation too long | The provider's error |
| `provider-unavailable` | Agent failed: provider unavailable | The provider's error |
| `network-problem` | Agent failed: network problem | The provider's error |
| `connection-lost` | Agent failed: lost connection to the agent | The bridge or runtime that ran the turn is gone, or says it lost the turn, and no planned stop explains it |
| `tests-failed` | Build failed: tests failed, Review failed: tests failed | The Test step's recorded results have a failure that blocks |
| `step-environment`, `step-setup`, `step-build`, `step-review`, `step-fix`, `step-tests`, `step-verify`, `step-pull-request`, `step-conflicts` | Build failed in the Review step, Build failed during setup, and so on | The step the build's record says it stopped in, when no cause is known |
| `review`, `review:<cause>` | Review failed, Review failed: usage limit reached | A Multi Review's record |
| `interrupted-update` | Interrupted by an app update | A [planned stop](#planned-stops) by another version |
| `interrupted-restart` | Interrupted by a restart | A planned stop by the same version |

- **The provider's error** is classified by `turnFailureCause`
  (`provider-failures.ts`), the classifier behind the error card in the tab, so
  the two agree. A native turn is read in
  [`native-agent/turn-end.ts`](../../apps/backend/src/core/native-agent/turn-end.ts).
  When the activity sweep knows only that a turn failed, it reads the session's
  own error once, for at most three seconds: the mark matters more than its
  reason.
- **A claude-tmux tab** takes it from the `StopFailure` hook's error code, and
  from its text where the code leaves it open (`tmux/stop-failure.ts`).
- **A build or a review** takes it from its record
  (`workflow-failure-reason.ts`). Only an error its agent session reported is
  classified, and its words name the cause
  ([`provider-stop.ts`](../../apps/backend/src/core/provider-stop.ts)). One from
  git, GitHub, Docker or Orkestrator itself says nothing about an agent, so the
  step is named instead.
- **No reason, by design:** a graph run, a paused goal, and Claude in a
  container's terminal. Their records do not name a cause.

A reason is part of its failure's own record, so it goes when a success replaces
that failure or someone sees it.

### Planned stops

Work cut off by Orkestrator's own update, restart or quit is **interrupted**, not
failed. It stays unread and says that the work may be unfinished, in amber
rather than red.

1. The backend writes a **planned stop** as the first thing it does when asked
   to stop: a SIGTERM or SIGINT (the desktop app quitting or updating, a
   service manager) or the standalone updater's shutdown. It is one synchronous
   row in the `planned-stop` store with the time, version and commit
   ([`planned-stop.ts`](../../apps/backend/src/core/planned-stop.ts)), written
   before any agent goes down, so quitting does not wait for anything else. When
   the backend stops because its parent process died, that is a crash and
   nothing is written.
2. From then on that backend records no failures and drops no session whose
   agent is gone: its agents go down with it, and the next start finds their
   unfinished turns.
3. The next start **reads and deletes** the row before it observes any agent, so
   it can explain one start only and never excuses a later crash. The same
   version and commit is a restart; anything else is an update.
4. A lost turn is interrupted only when all of this holds: the environment is
   local, the turn was unfinished and this backend never saw it run, and it was
   last seen running no later than a minute after the stop. Its cause must also
   be a lost connection, the only one that stopping an agent produces. Any other
   error stands with its own cause, or with none when nothing names it: a usage
   limit, an unavailable provider or a network problem ended the turn whether or
   not the backend was stopping.
5. A prompt queued behind the lost turn does not hide it. The queue may read the
   turn's failed end before the first sweep does, so a failure first read after
   the stop still counts as unfinished work.

A container's agent outlives the app, so an update does not interrupt it. If it
is gone afterwards, that is a lost connection.

An interruption keeps the reason `agent_failed` and differs only in its code, so
everything that handles a failure handles it: it counts, opens its tab, and is
replaced by a later finished turn of that tab under the rules below.

**One quiet notification.** The turns one stop cut off are found together, right
after the start, so the backend raises one `environment-attention` event for all
of them. The window shows it without a sound and says that other agents may have
been cut off too. Each environment still has its own mark.

The start finds those turns before the gateway listens, so no client can hear
that event. The backend therefore keeps it in memory
([`interruption-notice.ts`](../../apps/backend/src/core/interruption-notice.ts))
and gives it to the first window that calls `take_interruption_notice`. A window
asks its own node once it listens and whenever that node's stream opens anew, and
another machine whenever its link is back. Only a window that may show
notifications asks, so one that may not leaves it for another. The answer goes
through the same path as the live event, so one `attentionId` is shown once.
Nothing is given once that environment holds no interrupted work, and a backend
that stops first leaves only the marks. No other missed event is kept: a late
sound is not state.

### Older machines and clients

- **An older machine** sends no reason. Its failures keep the general words on
  every client.
- **An older client** ignores the reason and shows "Agent failed", also for an
  interruption. Its mark is not lost, because the unread reason is one it knows.
  It does not ask for the interruption notice, and an older machine has none to
  give; either way the marks are there.
- **A code a client does not know** reads as none (`failureReason`). A new code
  therefore needs no protocol version.

## When a success replaces a failure

A failure stays until someone sees it or **the same work** succeeds.

| Failure recorded by | Replaced by |
| --- | --- |
| A native agent tab, or a claude-tmux tab | A later turn of that tab that finished |
| A build pipeline | A pipeline that completes, once no pipeline of the environment is still failed. A pipeline that had stalled counts the same |
| A graph run | A run that completes, once no run of the environment is still failed |
| A review | A review that finishes, once no review of the environment is still failed |
| Claude in a container's terminal | Nothing: the container's terminals share one state file, so a finish cannot be tied to the one that failed |
| Other terminals | They record no failure. Their finish settles none, because it names no terminal |
| Anything whose record names no source | Nothing |

A completed pipeline, run or review also takes the failed marks of the tabs it
ran itself: a retried step runs in a new tab, so no later turn of the old one
could. It does so at once, also while another of its kind is still failed,
because nothing names it again later. A tab is its own only when the tab's
session key has the form that source uses, with the id in its place
(`ranSession`); the same text elsewhere in a key proves nothing. A review that
finished without one of its reviewers leaves the reviewers' tabs alone.

A graph run can complete without the source going from working to idle: from its
own wait, or while another run waits or works. It then replaces the same
failures, rings nothing, and leaves every wait and the last-activity time.

These never replace a failure:

- **Another tab or source.** Two agents, one failed: the other's finish leaves
  the failure in place.
- **A turn someone stopped**, or one nothing shows the end of. It still rings
  as a finish when no failure is held. The evidence is the recorded interrupt,
  a Stop not yet recorded, a requested stop of the runtime, the provider's own
  "stopped by user" answer, and a goal that paused because its turn was cut off.
  A Codex, Cursor, Grok, Pi or Antigravity session that reads idle also needs its
  bridge's dispatch journal to know the request: a journal that cannot be read,
  or does not know it, proves no success.
  A tab whose turn a workflow sent has no such evidence, so only the workflow's
  success replaces its failure.
- **A cancelled or paused pipeline, run or review.** A review that paused by itself
  because its environment did not answer about the tests is a failure instead: only
  its user can resume it.

A question or a wait is shown in front of a failure without settling it. The
failure comes back when the question's turn is stopped, and is gone when it
finishes.

**A kept failure keeps its own time.** The alerts pane tells occurrences apart
by time, so moving it would bring back an alert the user had dismissed. A
failure after a success is a new one: it has a new time and its own
notification. Replacing a failure rings nothing beyond the finish itself, and a
finish under a badge that is already lit rings nothing.

## Marks stored before the rule

Older backends kept a failure after its own success, and moved the tab entry's
time forward each time. `StoredFailureCorrection`
([`environments/stored-failure-correction.ts`](../../apps/backend/src/core/environments/stored-failure-correction.ts))
corrects those once per data directory, in the background after startup. It
rings nothing and leaves the last-activity time and the order of environments
alone. It takes one environment at a time, copies only that environment's
pipelines, and yields to startup's other work in between.
`environment-corrections` holds a row once it has finished; a stopped or failed
pass runs again at the next start.

It changes a failure into an unread finish only on this proof:

- **A tab:** the session's newest turn is recorded as completed and was
  announced, an earlier announced turn is recorded as failed, and nothing is
  stopped, pending, running or waiting for a usage limit. Only Claude, Codex and
  OpenCode sessions count: the other bridges can restore a turn that was cut
  short as idle, which was then recorded as completed. The entry's own time is
  not evidence.
- **A pipeline:** the failure names the pipeline source, a pipeline's recorded
  end is later, and no pipeline of the environment is still failed. The tabs a
  completed pipeline ran need only its own later end.

Every other failure is kept, including those of reviews and graph runs, whose
source was not recorded before.

## Changing it

- A new environment-wide source passes `completionOutcome: "succeeded"` to
  `setEnvironmentAgentActivity` only when nothing of that source is still
  failed. Leaving the outcome out is an ordinary finish that settles nothing.
  `completedWork` names the work that ended well, whatever its siblings did, and
  `ranSession` must know the session keys the source gives its tabs.
- A completion no working-to-idle edge announces goes through
  `failuresReplacedBy` and `replaceProvenEnvironmentFailures`.
- More about a failure, such as its reason, belongs on its
  `unreadEnvironmentFailures` record or its tab entry, so it is dropped with it.
- A new reason is a code and its words in `failure-reasons.ts` and a row in the
  table above. Add one only when something names the cause; never store or parse
  a provider's text further on than the classifier.
- Tell an interruption apart with `isInterruption(reason)`, never by adding a
  value to the unread reasons: an older client drops a mark whose reason it does
  not know.
- Records from an older backend lack the list. Read failures through
  `unreadEnvironmentFailures()`, never from the fields.
