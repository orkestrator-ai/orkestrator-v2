# Tool call wins: where agents wait, and what to speed up

Date: 2026-12-30, against `main` at `e08e6a906`. Session history of this project
from seven machines. Nothing proposed here has been built.

Each figure says how it is known:

- **measured**: read from the history, or timed for this report;
- **calculated**: arithmetic on measured figures;
- **estimated**: a judgement, with its assumption stated.

## The short answer

- **Agents wait about 61 hours a week for commands and answers**, added up
  over all seven machines (four-week average, measured). Another
  **28 hours a week** is lost by builds standing in the test queue
  (calculated from five days of builds, so a rough rate).
- **Tests are the largest part.** Whole suites and browser suites make up
  53% of the waiting.
- **The largest win is already made.** Running only the tests a change needs
  takes a typical 3.1 seconds. The whole suite takes 6.5 minutes. Keep it that way.
- **Worth doing next:**
  1. Make sure the new test queue really ends the long waits. It was merged on
     29 December, too late for these figures.
  2. Get the isolated app suite in pipelines to pass, and let it run only the
     specs a change needs. It failed in 34 of 36 runs.
  3. Decide whether every release needs a person's approval.
  4. Stop a browser suite early when it is clearly failing.
  5. Have agents ask for several look-ups at once.
- **Most tool calls are already fast.** Reading a file, a Git command or one of
  Orkestrator's own tools typically takes under a fifth of a second. Making
  those 10 times faster would change nothing you could notice.

| Win | Saved per week | How sure | Effort | Really 10x? |
| --- | ---: | --- | --- | --- |
| [1. Test queue](#1-end-the-long-waits-in-the-test-queue) | 17 h, at most 28 h | Calculated, from five days | Small to check, medium if more is needed | For the longest waits only |
| [2. App suites in pipelines](#2-fix-the-app-suites-in-pipelines-and-name-their-specs) | about 7 h | Cost measured, saving estimated | Small to medium | No, about 7x |
| [3. Release approval](#3-take-the-approval-wait-out-of-releases) | 3.4 h, agent only idle | Measured | Small, your decision | Yes, for the releases that wait |
| [4. Stop failing browser suites](#4-stop-a-failing-browser-suite-early) | at most 4.5 h, now at most 1.7 h | Calculated | Small | Not known |
| [5. Several look-ups at once](#5-ask-for-several-look-ups-at-once) | about 6 h | Estimated from a sample | Small to medium | No |
| [6. Spread the work](#6-spread-heavy-work-over-the-machines) | at most 4.6 h | Calculated upper bound, for A only | Medium | No, under 4x |

The savings overlap, so do not add them up. Wins 1 and 2 shorten builds and are
not part of the 61 hours that agents wait. The order is by hours, except that a
win whose whole saving is an estimate stands below the measured ones.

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
  2,070 h, nearly all of it one question on B that stayed open for weeks.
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
person (measured):

| What the agent was doing | Hours | Share |
| --- | ---: | ---: |
| The model thinking and writing | 1,137 | 62% |
| Waiting for tools inside a turn | 424 | 23% |
| Not explained by the history | 171 | 9% |
| Waiting for its own background command | 94 | 5% |
| Waiting for helper agents | 13 | 1% |

Most of the unexplained time is on F (125 h) and D (39 h). Time between turns is
not in this table and is never counted as slow tools.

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
| `bun test` on one file | 3,585 | 7.9 | 1.3 s | 27 s |
| `mise run release:desktop` | 28 | 5.0 | 7.6 min | 20 min |
| `mise run typecheck` | 535 | 2.6 | 11 s | 53 s |
| `mise run lint` | 473 | 1.8 | 9.2 s | 42 s |
| `mise run guards` | 431 | 1.5 | 8.7 s | 31 s |
| `grep` | 22,958 | 8.7 | 0.14 s | 1.2 s |
| `git diff` | 8,170 | 1.3 | 0.09 s | 0.63 s |

Codex records very quick commands as 0 milliseconds. They were timed by the call
around them (136,471 commands, 24,498 of them on B), so **times of short Codex
commands are estimates**.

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

The rest is time between steps. "Other" is 6 steps whose names were not on the
script's list. They are most likely conflict resolution and review preparation,
but the merged file does not keep their names.

## The wins, biggest first

### 1. End the long waits in the test queue

- **What is slow:** 140 test runs in builds took 35.0 hours. Their longest commands
  needed 15.2, so 19.8 hours went on waiting for room (calculated from recorded times). The
  typical run was held about 78 seconds, but 27 runs were held for more than 10
  minutes, the worst for 125 minutes.

  | Machine | Test runs | Hours | Held in the queue |
  | --- | ---: | ---: | ---: |
  | A | 31 | 7.8 | 3.7 |
  | B | 48 | 16.2 | 12.1 |
  | C | 37 | 9.5 | 3.4 |
  | D | 4 | 0.5 | 0.1 |
  | F | 2 | 0.1 | 0.0 |
  | G | 18 | 0.8 | 0.3 |

- **Why:** each command reserves processor slots and memory before it starts
  (`apps/backend/src/core/review/validation-worker.ts:496`). The reservation is
  an estimate, and a few long suites hold most slots. B lost the most, yet its
  processors were at a median of 42% on the last day, the only day with
  load records. That suggests reserved slots, not a full machine.
- **What to change:** first check
  [#3069](https://github.com/orkestrator-ai/orkestrator-v2/pull/3069), merged on
  29 December. It shares slots between builds, gives back unused ones, and starts
  a command by itself after 10 minutes if the machine really has room
  (`packages/protocol/src/node/host-test-scheduler.ts:231`). Count again after a
  normal week. If builds are still held on a machine that is half idle, reserve
  what a command really uses, or start it by itself sooner.
- **Time after:** at most about 10 minutes per held run (calculated), as long as
  the machine has room.
- **Saved:** 12.0 of the 19.8 hours in those five days, about 17 hours a week. Without
  any queueing it would be 28.
- **Effort and risk:** checking is small. Starting commands sooner can overload a
  machine and slow every test on it.

The test runner's own records say the same on a small scale: 2.5 h of waiting in 49
suite runs on D, the longest 23 minutes. This is a small source: 1,296 summaries were
left, and 1,460 test groups in them have no queue time. Those are **not
recorded**, which does not mean they did not wait. The figure is not added to
the one above.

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
- **What to change:** get the suite to pass on every machine that builds. Then
  let it take spec names, and pass only those a change needs. Keep the whole
  suite for the nightly run.
- **Time after:** about 2 minutes (**estimated**, because starting the app stays).
- **Saved:** about 7 hours a week (estimated). The suite runs beside other tests, so not
  all of its time delays a build: on A, where this could be checked, 63% did
  (7 runs).
- **Effort and risk:** small to medium. A break in a spec nobody named shows up a
  day later.

### 3. Take the approval wait out of releases

- **What is slow:** on A, `release:publish` ran 27 times in four weeks for 14.6
  hours. No wait is counted twice: summed and counted once give the same figure.
  10 runs of more than 24 minutes make up 13.5 hours of it.
- **Why:** publishing is held until a person approves it on GitHub
  (`.github/workflows/publish-npm.yml:45`), and the command waits up to two hours
  for that (`scripts/release-desktop.ts:498`). The publish job itself took 73 to
  116 seconds in the ten runs checked on GitHub (measured).
- **What to change:** this is your decision.
  - *Approve only Stable releases, and let Beta and Unstable publish by
    themselves (recommended).* They come out sooner. A bad one would go out
    without a person looking.
  - *Keep the approval, and have the agent end its turn and resume later.* The
    release is not ready any sooner.
  - *Leave it.* Since `e08e6a906` agents send the approval link at once, which
    may already shorten the wait.
- **Time after:** about 2 minutes instead of up to 2 hours (calculated).
- **Saved:** 3.4 hours a week. **The agent is only idle in that time, so this frees no
  machine time.** What you gain is an earlier release.
- **Effort and risk:** small. The risk is the lost check.

### 4. Stop a failing browser suite early

- **What is slow:** 36 of 135 runs of `test:browser` in four weeks ended at the 30 minute
  limit, 18.0 hours in all. D and E are the slowest: the typical
  run on D takes 30 minutes, and 4 of 5 runs on E ended at the limit.
- **Why:** each group of tests may run for 30 minutes (`scripts/test-all.ts:440`),
  and no Playwright configuration here sets a limit on failures.
- **What to change:** stop after a set number of failures, for example 10, when
  an agent runs it. Do not run the whole browser suite on D and E.
- **Time after:** not measured. It depends on how soon the failures come.
- **Saved:** at most 4.5 hours a week at the four-week rate (calculated). Agents now
  rarely run the whole suite, so at the rate since 24 December it is at most 1.7.
- **Effort and risk:** small. A shortened run does not list every failure.

### 5. Ask for several look-ups at once

- **What is slow:** agents often read or search one thing, wait for the model,
  then look up the next. That is 90,633 steps in four weeks, with 165 hours of model
  time between them (measured). The look-ups themselves are almost instant.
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
  is thinking that would remain.
- **What to change:** offer one look-up tool that takes several searches and files.
  Asking for it in the prompts is cheaper, but Claude is already told to do this
  and still often does not.
- **Saved:** about 6 hours a week (**estimated**, by using A's shares for every machine).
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

- **What to change:** start new environments on the machine with the most room. On
  the last day B and C were below half load in 60 and 49 of 93 samples. The other
  machines almost never were.
- **What it would really save:** a whole suite on a busy A takes 945 s and on an idle B
  or C 266 s, so 3.6 times faster. But such runs are now rare. Over all commands on A
  the time lost to load was 18.3 hours in four weeks, at most 4.6 a week. It is an upper
  bound, because busy times may also have held the harder runs.
- **Effort and risk:** medium. Work then depends on more machines being awake.

### 7. Small ones

| Change | Before and after | Worth |
| --- | --- | --- |
| Search with `git grep` or `rg`, not `grep -r` from the top of a checkout, which also reads `node_modules` | 25 to 45 s against 0.35 to 0.45 s, two rounds on A (measured) | Minutes a week |
| Let a background command report its end instead of sleeping | Noticed 15 s late against 0.03 s (measured) | 7.7 h over all history |
| Do not repeat a browser suite when no file change was recorded since the last run | 366 such runs, 234 of them after a failure (measured) | Up to 27.9 h over all history |

### Only on Linux, in the container or on slower machines

Nothing found here is large enough to be a win of its own.

- **D is slow at type checks:** typically 28 s, against 7 s on A. That is 0.8 h of waiting in
  four weeks.
- **D and E often cannot finish the whole browser suite** within its limit, see win 4.
- **G, the container, waits for GitHub:** 1.1 of its 14.9 hours. G has only 9 days of history.

## Which are really 10x

**10x, shown by a measurement**

| Change | Factor | Does it change the total? |
| --- | ---: | --- |
| Named test files instead of the whole suite: 393 s to 3.1 s | about 125 | Yes. **Already in use** |
| Named browser specs instead of the whole browser suite: 1,149 s to 28 s (13 runs) | about 41 | Yes. **Already in use** |
| `git grep` instead of a recursive `grep` | about 60 to 100 | Barely, it is rare |
| Being told that a command ended instead of sleeping | over 100 | Barely, the waits are short |

The two test rows compare different amounts of testing. They are faster because
they run less, so the nightly run must keep covering the rest.

**10x likely, not shown**

- The test queue, for the worst waits: 125 minutes down to about 10. For all
  test runs together, even a queue with no waiting would make them only 2.3 times
  faster.
- Releases that wait for an approval: up to 2 hours down to about 2 minutes. The
  agent's work does not get faster.

**Useful, but less than 10x**

- Naming the app specs: about 7 times (estimated).
- Spreading the load: under 4 times, for a whole suite on a busy A.
- Several look-ups at once: 10 to 22% less time between look-ups.
- Stopping a failing browser suite early: not known.

### What the change on 23 December already shows

Since [#3026](https://github.com/orkestrator-ai/orkestrator-v2/pull/3026), pipelines
run only a change's own tests, after the fixes
([how it works](../architecture/test-step.md)). Runs started by agents and
nightly jobs, on all machines (measured):

| Per week | 2 to 23 December | 24 to 29 December |
| --- | ---: | ---: |
| `mise run test` | 163 runs, 21.3 h | 22 runs, 2.3 h |
| `mise run test:browser` | 41 runs, 12.6 h | 8 runs, 1.7 h |
| `mise run test:files` | 1,109 runs, 2.6 h | 432 runs, 1.7 h |
| `mise run test:full`, mostly nightly | 7 runs, 1.7 h | 13 runs, 5.4 h |

The second period held the holiday, so not all of the fall is due to that change.

## Checked and dropped

| Idea | Why it was dropped |
| --- | --- |
| Let type checks, lint and format checks skip the test queue | Longer tests waited beside them. On A, starting everything under 30 seconds at once would have saved 0.1 of 7.8 hours (calculated). B lost more in the queue, but this could not be calculated there |
| Faster type checks, lint, format and guards | Together 7.8 h of waiting in four weeks on seven machines |
| Faster file reads, searches and Git | 14.4 h together, spread over very many calls that are already short |
| Faster Orkestrator tools | 1.4 h in four weeks, without the hung call on D |
| The hook that checks each shell command | About 0.02 s per command |
| Faster nightly tests | Nobody waits for them |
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
- 104 background commands whose end is not in the history.

**Could not be measured**

- Whether #3069 shortened the queue.
- How much of a slow run was due to other projects on the machine.
- Why the isolated app suites failed.

**How the count was checked:** a second program read 22 sessions on A directly.
The number of calls agreed in all 22 and the time in 18. In four Claude sessions
the script counts 3 to 17% less, because it uses the recorded start of a call
instead of the moment it was requested. The length of Codex turns agreed with
Codex's own figure in 8 of 8 sessions.
