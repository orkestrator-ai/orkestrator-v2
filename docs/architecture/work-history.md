# Work history

A finished build or Multi Review leaves one small record behind: how long each
step took, how long its tests waited (for the machine and for their own run) and
ran, how it ended and its pull request. The record outlives the environment, so "how long do builds
take, and why" can be answered after the environments are deleted.

- Format: `packages/protocol/src/work-history.ts` (`WorkRecord`)
- Reducing a live record to it: `apps/backend/src/core/work-history/`
- Store: `apps/backend/src/core/storage/work-history.ts`, `storage.workHistory`
- Read: the `list_recent_work` command, and the coordinator tool of that name

What its tests printed and gave is kept beside it, in a store of its own: see
[Kept test output](#kept-test-output).

## What a record holds

| Field | Meaning |
| --- | --- |
| `kind`, `id`, `projectId`, `environmentId`, `environmentName` | What it was |
| `ticket` | Id, number (board number, Linear identifier or GitHub issue number) and title. A read shows the board number the ticket has now, while the ticket exists. A Multi Review has the ticket of the build that made its environment, when that build has a record |
| `startedAt`, `endedAt`, `elapsedMs` | A Multi Review ends with its [Test step](#a-multi-review-with-a-test-step). One that tests before its reviewers ends when its report is ready, and again when a step that ran after that ends |
| `outcome` | `completed`, `failed`, `cancelled`, or `stopped` when its environment or record was deleted first |
| `reachedStep`, `failureKind` | The step it was on when it ended, never a long check running beside it, and the kind of failure |
| `rounds`, `testOrder`, `change` | Rounds (of a Multi Review, of its tests and Address Findings turns), when its tests ran, and files, additions and deletions |
| `steps` | Every step of every round with its start, end and result. Reviewers of one pass are one step with a count. A step a restart replaced is `superseded` |
| `tests.runs` | Each test run with its commands: result, exit code, running time, waiting time and the machine's part of it, test counts |
| `tests.selected` | In work that tests after the fixes, how many tests were chosen and how they ended |
| `pullRequest` | Address and state |

Rules for the format:

- **A value nobody recorded is `"unknown"`.** No time is derived from another.
  Work that finished before this store existed gets a record only while its own
  record still exists, with `unknown` for what that never held.
- **Waiting is never in running time.** `waitedMs` and `ranMs` of a run add up
  its commands, so commands that wait side by side both count and the sum can
  exceed the run's `elapsedMs`. Only test steps measure waiting; it is `unknown`
  for agent steps.
- **The machine's wait is shown apart.** `waitedMs` is all of a command's
  waiting. `machineWaitMs` is the part it spent in the machine's test queue; the
  rest is its own run's: the command budget, a resource another of its commands
  holds, and earlier commands. A run and the whole record add up both, but their
  `machineWaitMs` is `unknown` when any command that waited has an unknown one:
  a partial total would show that wait as the run's own. The validation worker
  measures it (`ReviewValidationResult.machineWaitMs`) and keeps it once the
  command starts, unlike `capacityWaitMs`, which only says that a command still
  waits or never ran. A cooperative command such as
  `mise run test` reports its own queue wait, in which time counts only while
  none of its groups runs. The value is `unknown`, never zero, for a command
  whose runner never reported, and in records made before it was measured: those
  lack the field in the store, and every read fills it in (`withMachineWaits`),
  also for records from a connected machine with an older version.
- **No content.** No prompts, code, file contents, test output, error text or
  secrets. The end of a test command's output is kept only in the store
  [below](#kept-test-output), never in this record. A command keeps what is known to be harmless, not whatever does not
  look like a secret: a listed build or test tool keeps its script name, flags,
  and arguments that name a file, a package or a number; any other program,
  shells included, keeps only its name (`bash` also a `.sh` file it runs).
  Values of environment assignments, piped and inline text, and all lines but
  the first are left out and show as `…`, and at most 300 characters are kept
  (`work-history/safe-command.ts`). To show more of a tool's commands, add the
  tool there. A new field that could hold any of these does not belong here.
- **Bounded.** At most 200 steps, 40 runs, 40 commands per run and 64 KiB of
  UTF-8, reached by leaving out the oldest runs, then commands of the last run,
  then the oldest steps; `omitted` and `omittedCommands` count them.

## When it is written

The build and Multi Review repositories call `storage/work-history.ts` where a
record is stored or deleted, because every path that ends or removes work passes
there:

- a save that leaves a build `complete` or `failed`, or a Multi Review
  `completed`, `cancelled` or `failed`, or `ready` or `interactive` with nothing
  left to test;
- when a record is deleted, alone or with its environment. This catches
  unfinished work and a pull request merged since. A Multi Review deleted alone
  is recorded right after its row goes, from the row that was removed, so the
  delete reads it once.

A later write replaces the row but keeps what only an earlier one could know,
such as the size of a change whose worktree is being removed. Apart from its
Test step a Multi Review records no end of its own, so its end is the save that
ended it. While nothing
in it has started since, later saves keep that end, and abandoning it keeps its
outcome too: a ready review stays `completed` and a failed one `failed`.

These calls never throw. A record that cannot be written logs
`work-history.record-failed` and the save, merge or deletion goes on.

## Keeping and reading

One row per piece of work in the `work-history` store, owned by its project. The
maintenance job sweeps at most hourly: it removes records 90 days after the work
ended and writes missing records for finished work that is still stored, keeping
the newest 5,000 of both together. The age is that of the work, not of its
record's last save, so expired work is not recorded again while its own record
remains. Expired records are hidden from reads at once. A project's records are
deleted in the transaction that deletes the project, and none is written after.

`list_recent_work` answers newest first, 5 records unless asked for up to 50,
and pages with `nextBefore`. Work that is running again is left out until it
ends. While the environment exists, the pull request is the current one, also
when it was opened after the work ended.
Coordinators and their side agents have it as a tool for their own project, with
`nodeId` for a connected machine: each machine keeps the history of the work it
ran.

## Kept test output

Deleting an environment takes the build or Multi Review with it, and the output
files with the workspace. The `kept-test-results` store
(`storage/kept-test-results.ts`, `packages/protocol/src/kept-test-results.ts`)
keeps what a person still asks for afterwards: the
[results in words](test-step.md#what-the-results-say), and for each command of
each run its counts, duration, exit code and the end of its output.

- **One row per piece of work**, written by the work history repository wherever
  it notes a save or a deletion. It expires with the work's record, 90 days after
  the work ended, is swept by the same job and goes with its project. Deleting
  finished work later does not move its end. At most 1,000 rows are kept.
- **Output is read when a command has ended**, not when the environment goes,
  because a stopped container cannot be read (`work-history/kept-test-output.ts`).
  Deleting an environment stops its tests and first notes its stored work, so a
  build that ended before this store existed gets its row while the files are
  still there. It then waits up to 15 seconds for output that is missing, and
  asks once more for output an earlier read failed to get. What the wait or a full
  queue (500 commands) leaves without a result is marked as unreadable. A later
  good read replaces that mark, and a failed read never replaces good output.
- **Little is kept**: the last 4 KiB of each stream and 128 KiB for a piece of
  work, the oldest runs losing theirs first, in at most 20 runs of 40 commands.
- **Secrets are removed first** (`work-history/safe-output.ts`): secrets by shape,
  whole cookie headers, assignments to names that say they hold a secret
  (`DB_PASS`, `SECRET_KEY_BASE`), long random runs and private keys become
  `[redacted]`. This covers the last 64 KiB before anything is cut, so a value is
  not kept because its name was cut off. Like all redaction by shape it is best
  effort.
- **Only known lines are kept** (`work-history/known-output.ts`): what test
  runners, compilers and formatters are known to print for a result or an error.
  Any other line may be code or a prompt, so it shows as `…`, and so do the source
  lines, diffs and listings around a failure. A tool this does not know keeps
  little more than its counts; to keep more, add the shape of its lines there. The
  command line goes through `safe-command.ts`, which works the same way.
- **Failures never fail the work.** They log `kept-test-output.read-failed` or
  `kept-test-output.write-failed`, without any of the output.

`list_kept_test_results` answers a ticket's rows, newest first and ten at a time,
and only for work whose own record is gone: while it exists, the Test step shows
more. While there are earlier rows the answer has `nextBefore`, which the next
call passes as `before`. The ticket view reads the first page when a ticket opens
and then has a **Test results** tab (`TicketTestResultsTab.tsx`, loaded on
demand), whose **Load earlier results** button reads the next. Each machine keeps
the results of what it ran, so a ticket built on another machine has them there.
A backend without the command has no tab.

## A Multi Review with a Test step

A Multi Review in the default order ends with its
[Test step](test-step.md#multi-review), and so does its record:

- **When it has ended.** Its phase alone does not say: it rests on `ready` or
  `interactive` before its tests too. `reviewHasEnded` therefore asks for the
  step's outcome (`multiReviewTestStepEnded`). A review whose findings wait for
  the user, or whose Address Findings turn was stopped, has no record yet, and is
  `stopped` if it is deleted like that. Running the tests again takes the record
  off the list until they end.
- **Its end** is the step's own, so launching the pull request does not move it.
- **Its outcome** is `completed` when the step passed and `failed` when it did
  not. `failureKind` says why: `tests-failed`, `tests-stopped` (the user stopped
  them), `tests-unfinished` (a test gave no result) or `test-list` (the list
  could not be used).
- **Its test runs.** The live record's `validationRun` is only the newest run.
  `testing.history` keeps a summary of up to 20, written when the step ends and
  when a run is dropped, so runs before a repair or a stop are recorded with
  their waiting, results and test counts, as in a build. One dropped by an older
  version has `unknown` counts. A run after another Address Findings turn is the
  next round.
- **A step that ran nothing** (no test was needed, the list could not be used, or
  it ended before its first run) is a `tests` step without a `runId`.

- **Its Address Findings turns.** Each is an `address-findings` step with its
  start, end and round. A turn after a test run belongs to the next round, like
  the run that follows it. A turn sent again to a replaced session counts as
  another turn, and one nobody saw end is `unfinished`.

`stepRuntimes` keeps one turn per step, so each save that replaces an Address
Findings turn notes the one it replaces in `addressFindingsTurns`
(`work-history/address-findings-turns.ts`): its start, end and round only, for
the newest 20 earlier turns. The list is a field of the stored record, beside the
snapshot and never sent to an app, because an older version refuses a snapshot
with an unknown field. An older backend ignores the list and drops it at its
next save, which loses those earlier times and rounds and nothing else.

The round is noted while the test run before the turn is still in
`testing.history`, which keeps only 20 runs, so it stays right once that run is
dropped. For the same reason the turn the snapshot still holds is listed too,
with its start and round, once it is past the first round. A turn without a noted
round gets it from the runs that are left.

One thing is not in it: restarting preparation starts the review over, on its
live record and so in this one.
