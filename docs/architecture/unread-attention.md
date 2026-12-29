# Unread attention

What an environment's unread mark holds, and when a success replaces a failure
in it. One stored mark feeds the sidebar row, the alerts pane with its count,
the desktop app's badge, the coordinator's `list_waiting_on_user` and every
connected machine's copy of them. How it is shown is in
[federation.md](federation.md#sidebar-presentation).

The rules are pure functions on the environment record in
[`storage/unread-work.ts`](../../apps/backend/src/core/storage/unread-work.ts).
`ProjectsRepository` calls them under the environment's lease, so the mark, its
revision and the last-activity time are one write.

## What the mark holds

- **One entry per tab** (`unreadSessionEntries`, at most 32): the newest result
  of that tab's agent, with its own time.
- **One environment-wide reason** (`unreadEnvironmentReason`) for work no tab
  owns: a build pipeline, a graph run, a review or a terminal.
- **The environment-wide failures** (`unreadEnvironmentFailures`,
  backend-private): at most one per source, each with the source that recorded
  it and its time. Clients see the newest one: its time as
  `unreadEnvironmentFailureAt` and, when a build recorded it,
  `unreadEnvironmentFailureSource`, which `toClientEnvironment` works out from
  the list.
- **`unreadRevision`**: moves with every change of the mark. It is part of what
  the push layer compares, so a connected machine's row follows a change nobody
  opened.

`unreadReason` is the reason that matters most of all of them: a question or
wait, then a failure, then a finish.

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
- **A cancelled or paused pipeline, run or review.**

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
- More about a failure, such as a short reason, belongs on its
  `unreadEnvironmentFailures` record or its tab entry, so it is dropped with it.
- Records from an older backend lack the list. Read failures through
  `unreadEnvironmentFailures()`, never from the fields.
