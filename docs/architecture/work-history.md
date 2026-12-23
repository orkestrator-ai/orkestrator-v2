# Work history

A finished build or Multi Review leaves one small record behind: how long each
step took, how long its tests waited for the machine and ran, how it ended and
its pull request. The record outlives the environment, so "how long do builds
take, and why" can be answered after the environments are deleted.

- Format: `packages/protocol/src/work-history.ts` (`WorkRecord`)
- Reducing a live record to it: `apps/backend/src/core/work-history/`
- Store: `apps/backend/src/core/storage/work-history.ts`, `storage.workHistory`
- Read: the `list_recent_work` command, and the coordinator tool of that name

## What a record holds

| Field | Meaning |
| --- | --- |
| `kind`, `id`, `projectId`, `environmentId`, `environmentName` | What it was |
| `ticket` | Id, number (board number, Linear identifier or GitHub issue number) and title. A Multi Review has the ticket of the build that made its environment, when that build has a record |
| `startedAt`, `endedAt`, `elapsedMs` | A Multi Review ends when its report is ready, and again when Address Findings ends |
| `outcome` | `completed`, `failed`, `cancelled`, or `stopped` when its environment or record was deleted first |
| `reachedStep`, `failureKind` | The step it was on when it ended, and the kind of failure |
| `rounds`, `testOrder`, `change` | Rounds, when its tests ran, and files, additions and deletions |
| `steps` | Every step of every round with its start, end and result. Reviewers of one pass are one step with a count. A step a restart replaced is `superseded` |
| `tests.runs` | Each test run with its commands: result, exit code, running time, waiting time, test counts |
| `tests.selected` | In a build that tests after the fixes, how many tests were chosen and how they ended |
| `pullRequest` | Address and state |

Rules for the format:

- **A value nobody recorded is `"unknown"`.** No time is derived from another.
  Work that finished before this store existed gets a record only while its own
  record still exists, with `unknown` for what that never held.
- **Waiting is never in running time.** `waitedMs` and `ranMs` of a run add up
  its commands, so commands that wait side by side both count and the sum can
  exceed the run's `elapsedMs`. Only test steps measure waiting; it is `unknown`
  for agent steps.
- **No content.** No prompts, code, file contents, test output, error text or
  secrets. A command keeps its first line only, without inline code, values of
  environment assignments or secret flags, and at most 300 characters
  (`work-history/safe-text.ts`). A new field that could hold any of these does
  not belong here.
- **Bounded.** At most 200 steps, 40 runs, 40 commands per run and 64 KiB;
  `omitted` and `omittedCommands` count what was left out.

## When it is written

The build and Multi Review repositories call `storage/work-history.ts` where a
record is stored or deleted, because every path that ends or removes work passes
there:

- a save that leaves a build `complete` or `failed`, or a Multi Review `ready`,
  `interactive`, `completed`, `cancelled` or `failed`;
- just before a record is deleted, alone or with its environment. This catches
  unfinished work and a pull request merged since.

A later write replaces the row but keeps what only an earlier one could know,
such as the size of a change whose worktree is being removed.

These calls never throw. A record that cannot be written logs
`work-history.record-failed` and the save, merge or deletion goes on.

## Keeping and reading

One row per piece of work in the `work-history` store, owned by its project. The
maintenance job sweeps at most hourly: it removes records 90 days after the work
ended (5,000 rows at most, oldest first) and writes missing records for finished
work that is still stored. Expired records are hidden from reads at once. A
project's records are deleted with the project.

`list_recent_work` answers newest first, 5 records unless asked for up to 50,
and pages with `nextBefore`. Work that is running again is left out until it
ends. While the environment exists, the pull request's state is the current one.
Coordinators and their side agents have it as a tool for their own project, with
`nodeId` for a connected machine: each machine keeps the history of the work it
ran.

## A Multi Review with a Test step

`work-history/summary.ts` reads a Multi Review's tests through `TestSource`,
which names the same fields a build has (`validationRun`, `validationHistory`,
`changeTests`, `testOrder`), and takes every entry of `stepRuntimes`. A review
that starts to keep them is recorded with them; until then they are absent or
`unknown`.
