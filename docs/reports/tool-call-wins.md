# Tool call wins: where agents wait, and what to speed up

Date: 2026-12-30, against `main` at `e08e6a906`. Session history of this project
from seven machines. Nothing proposed here has been built. The same day the user
went through every proposal; the [decisions](#what-was-decided) and the checks made
for them are included.

Each figure says how it is known:

- **measured**: read from the history, or timed for this report;
- **calculated**: arithmetic on measured figures;
- **inferred**: what the gaps between recorded events most likely were;
- **estimated**: a judgement, with its assumption stated.

## The short answer

- **Agents wait about 61 hours a week for commands and answers**, added up
  over all seven machines (four-week average, measured). On top of that, test
  runs in builds and Multi Reviews are held for **up to 28 hours a week**
  (calculated from five days, so a rough rate). That is an upper bound: it
  includes a run's own commands waiting for each other.
- **Tests are the largest part.** Whole suites and browser suites make up
  53% of the waiting.
- **The largest win is already made.** Agents and pipelines now run named test
  files instead of the default suite. One `mise run test:files` command
  typically takes 3.1 seconds and one `mise run test` command 6.5 minutes. These
  are times per command for different amounts of testing. A change usually needs
  several commands, so this is not how much faster a whole change is checked.
- **Next:** record how long a test waits for the machine, let the app suite run only
  the specs a change needs, and give the full browser suite more than 30 minutes.
  Then count again. See [What was decided](#what-was-decided).
- **Most tool calls are already fast.** Reading a file, a Git command or one of
  Orkestrator's own tools typically takes under a fifth of a second. Making
  those 10 times faster would change nothing you could notice.

| Win | Saved per week | How sure | Effort | Really 10x? |
| --- | ---: | --- | --- | --- |
| [1. Test queue](#1-end-the-long-waits-in-the-test-queue) | Not known, at most 28 h | Upper bound, calculated from five days | Small to check, medium if more is needed | Not known |
| [2. App suites in pipelines](#2-fix-the-app-suites-in-pipelines-and-name-their-specs) | about 7 h of command time, effect on builds not known | Cost measured, saving estimated | Small to medium | No, about 4 to 5x |
| [3. Release approval](#3-take-the-approval-wait-out-of-releases) | at most 3.3 h, agent only idle | Calculated scenario, waits measured | Medium, not verified | Only for the few long waits |
| [4. Browser suites cut off at 30 minutes](#4-let-the-browser-suite-run-past-30-minutes) | Not known, the runs in question cost 4.5 h | Cost calculated, cause measured on A | Small | No |
| [5. Several look-ups at once](#5-ask-for-several-look-ups-at-once) | at most about 6 h | Estimated from a sample | Small to medium | No |
| [6. Spread the work](#6-spread-heavy-work-over-the-machines) | Not known | Only historical medians | Medium | No, under 4x |

The savings overlap, so do not add them up. Wins 1 and 2 shorten test runs in
builds and Multi Reviews and are not part of the 61 hours that agents wait. The
order is a judgement of likely value, certainty and effort. It is not an order by
hours, because the hours mix measured costs, estimates and upper bounds.

## What was decided

| Proposal | Decision, 30 December 2026 |
| --- | --- |
| 1. Test queue | Record the wait for the machine apart from a run's own waits (ork-1229), then count again after a normal week (ork-1230). No tuning yet |
| 2. App suites | Add the isolated app suite to the existing nightly run, then let it take spec names (ork-1229) |
| 3. Release approval | Leave as it is |
| 4. Browser suite | Raise its limit from 30 to 90 minutes (ork-1229), instead of stopping after a number of failures |
| 5. Several look-ups | One sentence in `AGENTS.md` (ork-1229), then measure (ork-1230). No new tool |
| 6. Spread the work | One line in the project notes: use the favoured machine with the lowest load. No automatic choice |
| 7. Small ones | `git grep` or `rg` goes into the same sentence (ork-1229). The other two are dropped |

## Where the time goes

### The machines

| Machine | System | Cores | Sessions | Tool calls | History from | Waiting, last four weeks |
| --- | --- | ---: | ---: | ---: | --- | ---: |
| A | macOS | 18 | 6,482 | 256,269 | 30 September | 80.3 h |
| B | Linux | 16 | 3,712 | 96,655 | 31 October | 44.4 h |
| C | Linux | 16 | 1,750 | 59,384 | 8 November | 38.8 h |
| D | Linux | 12 | 1,843 | 73,579 | 3 September | 46.1 h |
| E | macOS | 10 | 657 | 23,787 | 18 October | 10.6 h |
| F | macOS | 18 | 735 | 29,647 | 4 July | 9.5 h |
| G | Linux, in a container | 18 | 213 | 7,310 | 21 December | 14.9 h |
| **All** | | | **15,392** | **546,631** | | **244.5 h** |

"Last four weeks" is 2 to 29 December. Two things are left out of the waiting
because they would hide the rest:

- **Questions to a person:** 1.2 h in these weeks. Over all history it is
  2,070 h. Two long recorded calls on B make up about 2,065 h of it. How the two
  are related was not checked.
- **One hung call on D:** `validate_workflow_result` took 19.1 h on one occasion. It normally
  takes 0.01 s. The history does not show why. The machine may have been asleep.

### A quiet last week

The last week held a holiday, so both rates are given. These are summed hours of
heavy commands (tests, checks, builds and waits for them). Commands that ran side
by side are added up, so the figures are larger than the waiting.

| Machine | Average week, 2 to 29 December | Last week, 23 to 29 December |
| --- | ---: | ---: |
| A | 27.5 h | 30.6 h |
| B | 14.1 h | 9.3 h |
| C | 12.7 h | 5.9 h |
| D | 16.7 h | 23.4 h |
| E | 4.0 h | 3.7 h |
| F | 2.5 h | 0.5 h |
| G | 4.8 h | 6.1 h |
| **All** | **82.3 h** | **79.5 h** |

23 December was still a normal, heavy day. From 24 December on the rate is
61.2 h a week, against 88.0 before.

### A working session

1,838 hours of agent work over all history, without the time spent waiting for a
person. The time in tools is measured. The rest is inferred from the gaps between
recorded events:

| What the agent was doing | Hours | Share |
| --- | ---: | ---: |
| The model thinking and writing (inferred) | 1,137 | 62% |
| Waiting for tools inside a turn | 424 | 23% |
| Not explained by the history | 171 | 9% |
| Waiting for its own background command, between turns (inferred) | 94 | 5% |
| Waiting for helper agents | 13 | 1% |

The history does not record when the model works. A gap inside a turn with no
recorded wait counts as model time up to 20 minutes, and as not explained above
that. So a short pause can count as model time, and a very long answer as not
explained. Most of the unexplained time is on F (125 h) and D (39 h).

Time between two turns is left out, with one exception: when the next turn was
started by the end of the agent's own background command, the gap counts as
waiting for that command. Those are the 94 hours. The waiting tables include such
a gap only for the moments when a recorded command was running; for 13 hours
over all history none was. Gaps before a person's prompt or another agent's
message are never counted as slow tools.

### What the waiting was for

Elapsed time in the last four weeks. Each moment is counted once: when several
commands ran together, it goes to the most expensive kind.

| Waiting for | All | A | B | C | D | E | F | G |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Browser and app suites | 71.0 | 17.4 | 11.4 | 10.7 | 22.1 | 3.6 | 2.4 | 3.3 |
| Whole test suites | 59.7 | 16.6 | 12.0 | 8.9 | 12.5 | 4.1 | 2.2 | 3.4 |
| Named test files | 19.4 | 4.3 | 3.9 | 4.1 | 3.6 | 1.0 | 0.9 | 1.5 |
| Releases | 18.8 | 18.2 | 0.0 | 0.0 | 0.0 | 0.0 | 0.6 | 0.0 |
| Scripts | 11.4 | 2.8 | 2.6 | 3.2 | 0.9 | 0.4 | 0.9 | 0.8 |
| Watching a local run | 15.4 | 5.4 | 2.7 | 3.5 | 2.1 | 0.2 | 0.4 | 1.1 |
| Searching and reading files | 10.8 | 3.0 | 3.3 | 1.5 | 0.8 | 0.7 | 0.3 | 1.2 |
| Git | 6.3 | 2.0 | 1.5 | 1.1 | 0.7 | 0.2 | 0.6 | 0.2 |
| Type checks, lint, format, guards | 7.8 | 1.0 | 2.2 | 1.8 | 1.7 | 0.2 | 0.3 | 0.6 |
| Helper agents | 4.3 | 1.7 | 0.8 | 1.2 | 0.1 | 0.0 | 0.0 | 0.5 |
| GitHub | 3.5 | 1.2 | 0.2 | 0.4 | 0.5 | 0.0 | 0.1 | 1.2 |
| Tests of changed files | 2.4 | 0.9 | 0.9 | 0.4 | 0.0 | 0.2 | 0.0 | 0.0 |
| Everything else | 13.7 | 5.8 | 2.9 | 2.0 | 1.1 | 0.1 | 0.7 | 1.1 |
| **Total** | 244.5 | 80.3 | 44.4 | 38.8 | 46.1 | 10.6 | 9.5 | 14.9 |

The hung call on D and the questions to a person are left out here too.

### The slowest commands

The last four weeks, all machines. **Summed** adds up commands that ran side by
side.

| Command | Runs | Summed hours | Typical (median) | Slowest 5% take over |
| --- | ---: | ---: | ---: | ---: |
| `mise run test` | 531 | 68.9 | 6.5 min | 21 min |
| `mise run test:browser` | 135 | 40.9 | 19 min | 46 min |
| Playwright directly | 1,506 | 35.4 | 28 s | 5.9 min |
| `mise run release:publish` | 29 | 14.7 | 5.9 min | 120 min |
| `mise run test:full` | 32 | 9.9 | 17 min | 42 min |
| `mise run test:files` | 3,855 | 9.6 | 3.1 s | 34 s |
| `bun test` with one path | 3,585 | 7.9 | 1.3 s | 27 s |
| `mise run release:desktop` | 28 | 5.0 | 7.6 min | 20 min |
| `mise run typecheck` | 535 | 2.6 | 11 s | 53 s |
| `mise run lint` | 473 | 1.8 | 9.2 s | 42 s |
| `mise run guards` | 431 | 1.5 | 8.7 s | 31 s |
| `grep` | 22,958 | 8.7 | 0.14 s | 1.2 s |
| `git diff` | 8,170 | 1.3 | 0.09 s | 0.63 s |

`mise run test` is the default suite, without the slow tests. `bun test` with one
path was recognised by the shape of its argument, which can also be a folder.

Codex records very quick steps as 0 milliseconds: 136,471 over all history, 24,498
of them on B, and not all of them shell commands. Where the call around such a step
gave a usable start, the time was taken from that. The others can still count as 0.
So **times of short Codex commands are estimates**.

### Build pipelines

51 builds and 2 Multi Reviews, 25 to 30 December, 75.9 hours from start to end
(measured). Older ones are not in the records, and E has none.

| Step | Hours | Share |
| --- | ---: | ---: |
| Test | 35.0 | 46% |
| Build | 19.6 | 26% |
| Fix, after review and after tests | 10.9 | 14% |
| Review and consolidation | 4.6 | 6% |
| Verify, pull request, setup | 2.7 | 4% |
| Other | 0.2 | under 1% |

The remaining 2.8 hours are not allocated. They are time between steps, and two
steps whose length was not recorded, one each on B and G. "Other" is 6 timed steps
whose names were not on the script's list. They are most likely conflict resolution and review preparation,
but the merged file does not keep their names.

## The wins, in the suggested order

### 1. End the long waits in the test queue

- **What is slow:** 140 test runs in builds and Multi Reviews took 35.0 hours. The
  longest command of each run adds up to 15.2 hours. The other 19.8 hours are called
  **held** here (calculated from recorded times). The typical run was held about
  78 seconds, but 27 runs were held for more than 10 minutes, the worst for 125
  minutes.

  | Machine | Test runs | Hours | Held, upper bound for the queue |
  | --- | ---: | ---: | ---: |
  | A | 31 | 7.8 | 3.7 |
  | B | 48 | 16.2 | 12.1 |
  | C | 37 | 9.5 | 3.4 |
  | D | 4 | 0.5 | 0.1 |
  | F | 2 | 0.1 | 0.0 |
  | G | 18 | 0.8 | 0.3 |

- **What held time is not:** it is not all waiting for the machine. It also holds
  commands that wait for an earlier one, for the run's own limit of two heavy or four
  light commands at once, or for a suite that needs the workspace to itself
  (`apps/backend/src/core/review/validation-worker.ts:1109`). All commands together
  ran for 25.1 hours, so up to 9.9 of the 19.8 held hours can be the runs' own work.
  In at least the other 9.9 hours no command of the run was running
  (calculated: 35.0 minus 25.1). The records give one wait per command and do not
  split it into the machine's queue and the run's own waits. The longest recorded
  wait of each run adds up to 22.8 hours, more than the held time, because such a
  wait can overlap the run's longest command. The test runner does measure the wait
  for the machine, but deletes it when the command starts
  (`apps/backend/src/core/review/validation-worker.ts:613`).
- **Why:** each command reserves processor slots and memory before it starts
  (`apps/backend/src/core/review/validation-worker.ts:496`). The reservation is
  an estimate, and a few long suites can hold most slots. Whether the machines were
  really full during these waits is not known: load records cover only the last day
  and were not compared with single waits.
- **What to change:** first check
  [#3069](https://github.com/orkestrator-ai/orkestrator-v2/pull/3069), merged on
  29 December. It shares slots between builds and gives back unused ones. A command
  that has queued for 10 minutes can also start by itself
  (`packages/protocol/src/node/host-test-scheduler.ts:231`), but only if the machine
  has measured room. Only one such command starts per minute on the whole machine,
  and at most a quarter of the cores' number may run at once. Count again after a
  normal week on builds made after 2.43.11-beta, and record queue waits apart from a
  run's own waits. If commands still queue on a machine that is half idle, reserve
  what a command really uses, or start it by itself sooner.
- **Time after:** not known. The 10 minutes are counted for each command, not for
  a run, and they are not a limit: a command on a full machine waits longer, and a
  run's later commands queue later.
- **Saved:** not known. At the rate of those five days, held time is 28 hours a week.
  That is the most any change here could save, and only if all commands of a run could
  run at once.
- **Effort and risk:** checking is small. Starting commands sooner can overload a
  machine and slow every test on it.

The test runner's own records do show waits in the queue, on a small scale: 2.5 h
in 49 suite runs on D, the longest 23 minutes. This is a small source: 1,296 summaries
were left, and 1,460 test groups in them have no queue time. Those are **not
recorded**, which does not mean they did not wait. The figure is not added to
the ones above.

### 2. Fix the app suites in pipelines, and name their specs

- **What is slow:** `test:agent:browser:isolated` ran 36 times in those five days
  for 9.1 hours, typically 14 minutes, and **failed 34 times** (measured). The Docker
  and design versions failed 29 of 39 and 20 of 53 times.
- **Why:** it starts throwaway copies of the app and runs its specs one at a time
  in each (`e2e/agent-testing/playwright.browser.config.ts:122`). It takes no spec
  names (`apps/desktop/scripts/test-agent-browser-isolated.ts:14`), so a small
  change runs all of them. One known cause of the failures is a Docker dialog in
  front of the app. [#3066](https://github.com/orkestrator-ai/orkestrator-v2/pull/3066) and
  [#3076](https://github.com/orkestrator-ai/orkestrator-v2/pull/3076) fixed part of that on
  29 December, and
  [to-do 8405](../todo/cross-cutting/8405-browser-specs-stop-at-the-docker-dialog.md)
  covers machines without Docker access. How many failures had this cause was not
  counted.
- **Since then:** #3076 also fixed the file tree test, the only failure named in the
  results of #3066 and #3076. The [flaky test registry](../tests/flaky-tests/previews-annotations-and-gateway/2930-capped-file-tree-exceeds-test-budget.md)
  records a full pass on a Linux machine with these fixes: 99 passed, 159 skipped.
  [#3089](https://github.com/orkestrator-ai/orkestrator-v2/pull/3089) (open) and
  ork-1225 cover further unreliable tests.
  [#3054](https://github.com/orkestrator-ai/orkestrator-v2/pull/3054) split the suite
  into three parts that run side by side. On A its runs went from 25 or 26 minutes to
  8 to 11 (measured, few runs).
- **What to change:** let the suite take spec names, and pass only those a change
  needs. A change to shared test code still runs everything. **First add the whole
  suite to a regular run.** A runs `mise run test:full` and `mise run test:browser`
  every night at 03:00, but neither contains this suite, and no agent session on any
  machine ran it from 10 to 28 December. Without that, the specs nobody names might
  not run at all.
- **Time after:** about 2 minutes (**estimated**, because starting the app stays).
- **Saved:** about 7 hours of command time a week (estimated: 36 runs of about 10
  minutes less 2 minutes each, at a weekly rate, if the split made the other machines
  as fast as A). At the 14 minutes typical before, it would be 11 hours. How much sooner builds would end
  is not known. The suite needs the workspace to itself
  (`.orkestrator-test-scheduler.json:33`), so other commands of the same run normally
  wait for it. The app copies it starts side by side all belong to the suite itself. It is
  also chosen only on demand, when a change touches the files listed there, so these
  five days may not be a normal rate.
- **Effort and risk:** small to medium. A break in a spec nobody named shows up only
  in the next regular run, once there is one.

### 3. Take the approval wait out of releases

- **What is slow:** on A, `release:publish` ran 27 times in four weeks for 14.6
  hours. No wait is counted twice: summed and counted once give the same figure.
  10 runs of more than 24 minutes make up 13.5 hours of it. That is their whole
  length, including the work that has to happen anyway. How long each one waited for
  the approval is not in the audit, so it was read from GitHub (next point).
- **How long the approval took** (measured on GitHub, 28 published releases from 2 to
  30 December, 27 of them Beta): typically about 5 minutes. 6 waited more than 20
  minutes, the longest 8.9 hours. Together they waited 13.9 hours, or 5.0 without the
  longest. The publish job then took 1 to 2 minutes.
- **Why:** publishing is held until a person approves it on GitHub
  (`.github/workflows/publish-npm.yml:45`), and the command waits up to two hours
  for that (`scripts/release-desktop.ts:498`). The publish job itself took 73 to
  116 seconds in the ten runs checked on GitHub (measured).
- **What to change:** nothing (**decided**). The usual wait is short, and the release
  instructions already have agents publish in the background. The approval is also the
  last step where a person decides, and a version on npm cannot be replaced. The
  options were:
  - *Approve only Stable releases, and let Beta and Unstable publish by
    themselves.* They come out sooner. A bad one would go out without a person looking.
  - *Keep the approval, and have the agent end its turn and resume later.* The
    release is not ready any sooner.
  - *Leave it (chosen).* Since `e08e6a906` agents send the approval link at once, which
    may already shorten the wait.
- **What stands in the way of the first option:** all channels publish through one
  protected GitHub environment, `npm-publish`. npm trusts one publisher per package,
  and that trust names this environment
  ([releasing guide](../development/releasing.md)). So Beta and Unstable cannot simply
  use a second environment, and taking the reviewer off this one also takes away
  Stable's check. Either npm's trusted publisher has to change, or the required
  reviewer has to move from `npm-publish` to an approval step in the workflow that
  only Stable goes through. Neither was tried. Trusted publishing and the rule that
  only `main` may publish must stay.
- **Time after:** about 2 minutes for a release that needs no approval (estimated from
  the publish job).
- **Saved:** at most 3.3 hours a week (calculated scenario: all 10 long runs need no
  approval and still take 2 minutes each). Stable releases among them make it less.
  **The agent is only idle in that time, so this frees no machine time.** What you
  gain is an earlier release. Letting the agent end its turn saves the idle time but
  not the wait for the release.
- **Effort and risk:** medium, not verified, because of the publishing setup. The risk
  is the lost check.

### 4. Let the browser suite run past 30 minutes

- **What is slow:** 36 of 135 runs of `test:browser` in four weeks lasted between about
  29 and 30.5 minutes, roughly 18 hours in all (whole run time). D and E are the
  slowest: the typical run on D takes 30 minutes, and 4 of 5 runs on E are in this
  group.
- **Why:** on A, time limits cut off runs that were still working (measured, from the
  recorded output). 12 full runs there ended at almost exactly 30 minutes:
  - 7 were stopped by `mise run test:logged`, which ends what it runs after 30 minutes
    by default (`scripts/test-all.ts:440`). Their output says "Exceeded the 1800000ms
    group deadline".
  - 1 was stopped by the agent's own limit for background commands, also 30 minutes.
  - For 4 the history does not show the reason.

  One of these runs had passed test 2,344 of 2,414. Another had 2 failed tests and
  1,161 that never ran. The nightly run on A takes 11 to 20 minutes for the same suite,
  so other work probably slowed the ones that were cut off (inferred). The output from
  the other machines was not read. D and E may hit the same limit.
- **What to change:** give this suite 90 minutes in `test:logged`, and have agents give
  their background command a limit to match. A run without progress for 5 minutes is
  still stopped. The first version of this report proposed to stop after a number of
  failures. That does not help a run that is cut off while it works.
- **Time after:** a slow run takes as long as it needs, but gives a result.
- **Saved:** not known. The group costs about 4.5 hours a week at the four-week rate
  (calculated), and a run that is cut off has to be repeated. Agents now rarely run the
  whole suite: since 24 December all its runs together take 1.7 hours a week.
- **Effort and risk:** small. A slow run can hold the machine for longer.

### 5. Ask for several look-ups at once

- **What is slow:** agents often read or search one thing, wait for the model,
  then look up the next. The history holds 90,633 **candidate gaps** between two such
  steps in four weeks, 165 hours in all. The look-ups themselves are almost instant.
- **What a candidate gap is:** 50 milliseconds to 20 minutes between two steps that
  look like look-ups. For Claude, its helper agents and OpenCode, that is a call that
  reads, searches or asks Git. For Codex it is any outer call of under 3 seconds,
  which can also hold an edit or several commands. Codex alone has 30,519 of the gaps
  and 80 of the hours, so almost half of the total is not verified. Codex's helper
  agents and all coordinators are left out (about 1,000 gaps).
- **Why:** every separate call is another round trip to the model. The first
  version of this report assumed that half of the steps did not need the previous
  answer. A check by code on A, of 20,152 steps, gives this share of steps that used
  nothing new from the answer before:

  | Agent | Steps checked | Could have been sent together | Time that would save |
  | --- | ---: | ---: | ---: |
  | Claude | 11,482 | 48.4% | 18.6% |
  | Codex | 6,072 | 24.7% | 10% |
  | OpenCode | 2,598 | 71.6% | 22.4% |

  The time saved is much smaller than the share of steps, because part of each gap
  is thinking that would remain. The last column assumes that a joined look-up saves
  its gap, counted as no longer than the typical one, less at least 1 second for
  writing the extra call.
- **What to change:** ask for it in one sentence in `AGENTS.md`, which had no such
  instruction, and measure again. That costs almost nothing, but may change little:
  Claude is already told to do this and still often does not. A look-up tool that takes
  several searches and files was not chosen. Agents may ignore it, and its description
  costs tokens in every session.
- **Saved:** at most about 6 hours a week (**estimated**, by using A's shares for every
  machine and every candidate gap). About 2 of these hours are Codex's. They are the
  least certain, because the check on A looked only at real look-ups.
- **Effort and risk:** small for prompts, medium for a tool. Agents may read more
  than they need, which costs tokens.

### 6. Spread heavy work over the machines

- **What is slow:** the same command takes longer beside other heavy commands of
  this project. Medians for `mise run test` (measured, all history):

  | Machine | Alone | Beside about one other | Beside four or more |
  | --- | ---: | ---: | ---: |
  | A | 308 s | 393 s | 945 s |
  | B | 266 s | 323 s | 412 s |
  | C | 266 s | 412 s | 433 s |
  | D | 339 s | 501 s | too few |
  | E | 580 s | 777 s | too few |
  | F | 339 s | too few | too few |
  | G | 339 s | 339 s | too few |

- **What exists already:** coordinators see each connected machine's load over the last
  5 minutes, hour and day
  ([Choosing a machine](../architecture/coordinator.md#choosing-a-machine)). 49 of the 51
  builds ran on four machines: 17, 13, 11 and 8 (measured).
- **What to change:** start new environments on the favoured machine with the most room,
  as the project notes now say. Which machine that usually is has to be measured first. Processor load is known
  only for A and only for the last day: a median of 61%, and below half in 36 of 93
  samples.
- **What it would really save:** not known. In these medians the default suite took
  945 s on a busy A and 266 s alone on B or C, 3.6 times as long. That compares past
  runs. It does not show that the other commands caused the difference, because busy
  times may also have held the harder runs. Such runs are now rare, too.
- **Effort and risk:** medium. Work then depends on more machines being awake.

### 7. Small ones

| Change | Before and after | Worth |
| --- | --- | --- |
| Search with `git grep` or `rg`, not `grep -r` from the top of a checkout, which also reads `node_modules` | 25 to 45 s against 0.35 to 0.45 s, two rounds on A (measured) | Minutes a week |
| Let a background command report its end instead of sleeping | Two different clocks, see below | Not known |
| Do not repeat a browser or app suite when no file change was recorded since the last run | 370 such runs, 234 of them after a failure (measured) | Up to 28.0 h over all history |

The two clocks for the end of a command (measured, all history):

| What was timed | Cases | Typical (median) | Average | Sum |
| --- | ---: | ---: | ---: | ---: |
| A heavy command ended during a sleep or poll: time left in that sleep or poll | 1,348 | 15 s | 21 s | 7.7 h |
| A background command reported its end: time until the agent's next turn, if within 10 minutes | 501 | 0.03 s | 39 s | 5.4 h |

A report usually starts a turn at once, but some wait until the agent's current turn
ends, so its average is the higher one. The 7.7 hours are a gross sum: two commands
that end in the same poll count that time twice. The rows do not show a speed-up.

### Only on Linux, in the container or on slower machines

Nothing found here is large enough to be a win of its own.

- **D is slow at type checks:** typically 28 s, against 7 s on A. That is 0.8 h of waiting in
  four weeks.
- **D and E often need about 30 minutes or more for the whole browser suite**, see
  win 4.
- **G, the container, waits for GitHub:** 1.2 of its 14.9 hours. G has only 9 days of history.

## Which are really 10x

**10x per command, shown by a measurement**

| Change | Factor | Does it change the total? |
| --- | ---: | --- |
| One command with named test files instead of the default suite: 393 s to 3.1 s | about 125 | Yes. **Already in use** |
| One command with named browser specs instead of the whole browser suite: 1,149 s to 28 s (13 runs) | about 41 | Yes. **Already in use** |
| `git grep` instead of a recursive `grep` | about 60 to 100 | Barely, it is rare |

The two test rows compare typical times of single commands that do different amounts
of testing. They are faster because they run less, so a regular full run must keep
covering the rest. They do not say how much faster a whole change is checked: in the
pipelines, 140 test runs used 981 `test:files` commands, typically 9.2 s each, beside
other checks. The gain per change was not measured.

**10x only in a few cases**

- Releases that wait long for an approval: 6 of 28 waited more than 20 minutes, against
  about 2 minutes without one. The typical wait is 5 minutes, and the agent's work does
  not get faster.

**Useful, but less than 10x**

- Naming the app specs: about 4 to 5 times (estimated, against 8 to 11 minutes).
- Spreading the load: under 4 times, for the default suite on a busy A.
- Several look-ups at once: 10 to 22% less time between look-ups.

**Not known**

- The test queue. Even if every command of a run could start at once, all test runs
  together would be at most 2.3 times faster. The worst waits may shrink by more, but
  no run with the new queue was measured.
- A longer limit for the browser suite.
- Being told that a command ended instead of sleeping.

### What the change on 23 December already shows

Since [#3026](https://github.com/orkestrator-ai/orkestrator-v2/pull/3026), pipelines
run only a change's own tests, after the fixes
([how it works](../architecture/test-step.md)). Runs in agent sessions on all
machines, without the pipelines' own test runs (measured):

| Per week | 2 to 23 December | 24 to 29 December |
| --- | ---: | ---: |
| `mise run test` | 163 runs, 21.3 h | 22 runs, 2.3 h |
| `mise run test:browser` | 41 runs, 12.6 h | 8 runs, 1.7 h |
| `mise run test:files` | 1,109 runs, 2.6 h | 432 runs, 1.7 h |
| `mise run test:full` | 7 runs, 1.7 h | 13 runs, 5.4 h |

The second period held the holiday, so not all of the fall is due to that change.
What started each run is not recorded, so scheduled runs cannot be told apart from
the ones an agent waited for.

## Checked and dropped

| Idea | Why it was dropped |
| --- | --- |
| Let type checks, lint and format checks skip the test queue | Longer tests waited beside them. On A, starting everything under 30 seconds at once would have saved 0.1 of 7.8 hours (calculated). B's runs were held longer, but this could not be calculated there |
| Faster type checks, lint, format and guards | Together 7.8 h of waiting in four weeks on seven machines |
| Faster file reads, searches and Git | 17.1 h of waiting together, spread over very many calls that are already short |
| Faster Orkestrator tools | 1.4 h in four weeks, without the hung call on D |
| The hook that checks each shell command | About 0.02 s per command |
| Faster full runs (`mise run test:full`) | 32 runs, 9.9 h in four weeks. Whether anyone waited for them is not recorded, so no saving can be shown |
| Splitting the backend test group | Whole runs are now rare. [To-do 0030](../todo/cross-cutting/0030-test-suite-and-ci-health.md), task 7, keeps it as deferred |

The [repository efficiency review](2026-12-12-repository-efficiency.md) covers
the app's own speed and is not repeated here.

## What was counted, and what was not

- **This project only:** a session counts when its working folder was the
  project's checkout or one of its Orkestrator worktrees. Test profiles and all
  other projects are left out.
- **Copies count once:** 8,358 repeated calls were removed.
- **This report's own work is not in the weekly figures.** It ran on 30 December,
  after the four weeks end. In the totals over all history it is small: heavy
  commands of all agents on that day add up to 0.8 h.

| Agent | Sessions | Tool calls |
| --- | ---: | ---: |
| Codex | 9,190 | 300,424 |
| OpenCode | 2,555 | 112,577 |
| Claude | 3,342 | 99,318 |
| Coordinators | 47 | 18,393 |
| Helper agents | 251 | 15,905 |
| Grok and Pi | 7 | 14 |

**Missing**

- Older Claude sessions: Claude deletes them after about 30 days.
- Cursor: its 1,871 sessions carry no times.
- Builds before 25 December, and machine load before the last day.
- Processor load of B to G: the files kept from those machines hold only the ratio of
  memory use to processor use, which says nothing about how busy they were.
- 104 background commands whose end is not in the history.

**Could not be measured**

- Whether #3069 shortened the queue.
- How much of the held time in test runs was the machine's queue.
- Why the browser suite runs of about 30 minutes on machines other than A ended.
- How much of a slow run was due to other projects on the machine.
- Why each isolated app suite run failed. Only the known causes in win 2 were found.

**How the count was checked:** a second program read 22 sessions on A directly.
The number of calls agreed in all 22 and the time in 18. In four Claude sessions
the script counts 3 to 17% less, because it uses the recorded start of a call
instead of the moment it was requested. The length of Codex turns agreed with
Codex's own figure in 8 of 8 sessions.
