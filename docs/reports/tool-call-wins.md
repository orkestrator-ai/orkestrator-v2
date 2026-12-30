# Tool call wins: where agents wait, and what to speed up

Date: 2026-12-30, against `main` at `e08e6a906`. **First version, from one
machine.** The same count will be run on the other machines and merged in, so
the weekly figures and the order of the wins may still change. Nothing proposed
here has been built.

Each figure says how it is known:

- **measured**: read from the session history, or timed for this report;
- **calculated**: arithmetic on measured figures;
- **estimated**: a judgement, with its assumption stated.

## The short answer

- **Agents on this machine waited 216 hours for commands and answers between
  30 September and 30 December.** In the last four weeks it was 81 hours, about
  20 a week. Each moment is counted once, however many commands ran.
- **Three things make up two thirds of the last four weeks:** releases (18 h),
  browser and app test suites (17 h) and whole test suites (17 h).
- **The largest win has already been made.** Until 23 December agents ran the
  whole suite about 48 times a week by day, for a typical 6.5 minutes. Running
  only the tests a change needs takes a typical 3 to 8 seconds. Keep it that way.
- **What is worth doing next:**
  1. Stop build pipelines waiting for room in the test queue: 3.7 of their
     7.8 hours of testing in four days was queueing.
  2. Decide whether every release needs an approval. The publish job takes under
     two minutes, but agents waited up to two hours at a time for a person.
  3. Have agents ask for several look-ups at once. This is time spent in the
     model, not in tools, and it is larger than any single command.
- **Most tool calls are already fast.** Reading a file, a Git command or an
  Orkestrator tool typically takes 0.05 to 0.1 seconds. Making those 10 times
  faster would change nothing you could notice.

## Where the time goes

### A working session

704 hours of agent turns, plus 48 hours in which Claude had ended its turn to
wait for its own background command (measured, all history):

| What the agent was doing | Hours | Share |
| --- | ---: | ---: |
| The model thinking and writing | 519 | 69% |
| Waiting for tools inside a turn | 172 | 23% |
| Waiting for its own background command | 48 | 6% |
| Waiting for helper agents | 6 | 1% |
| Waiting for the user to answer or approve | 2 | under 1% |
| Not explained by the history | 5 | 1% |

Time between turns is not in this table and is never counted as slow tools:
agents sat idle until the next prompt, or until mail from another agent, for far
longer than they worked.

### What the waiting was for

Elapsed time, each moment counted once. When several commands ran together the
moment goes to the most expensive kind.

| Waiting for | All history, hours | Last four weeks | Last week |
| --- | ---: | ---: | ---: |
| Whole test suites | 77.0 | 16.6 | 4.4 |
| Browser and app suites | 63.2 | 17.4 | 3.7 |
| Releases | 18.7 | 18.2 | 10.2 |
| Named test files | 9.5 | 4.3 | 0.9 |
| Helper agents | 6.5 | 1.7 | 0.0 |
| Searching files | 4.6 | 2.2 | 0.6 |
| Local Git | 4.2 | 1.3 | 0.3 |
| Scripts | 4.0 | 2.8 | 1.0 |
| A watcher on a background command | 3.6 | 3.6 | 0.0 |
| Plain sleeping | 3.4 | 0.2 | 0.1 |
| Orkestrator's own tools | 3.1 | 1.1 | 0.5 |
| Everything else | 18.5 | 11.8 | 3.5 |
| **Total** | **216.3** | **81.2** | **25.2** |

"Last four weeks" is 2 to 30 December and "last week" is 23 to 30 December. The
last week had 162 sessions against about 350 in an average week of the four, so
its lower test figures come partly from less work. It also includes about 4 hours
of nightly tests that nobody waits for.

### The slowest commands

The last four weeks. **Summed** time adds up commands that ran side by side, so
it is larger than the waiting above.

| Command | Runs | Summed hours | Typical (median) | Slowest 5% take over | Longest |
| --- | ---: | ---: | ---: | ---: | ---: |
| `mise run test` | 161 | 20.1 | 6.5 min | 18 min | 30 min |
| `mise run release:publish` | 27 | 14.6 | 7.6 min | 2 h | 2 h |
| `mise run test:browser` | 47 | 11.5 | 12 min | 30 min | 39 min |
| Playwright directly | 490 | 7.7 | 21 s | 3 min | 19 min |
| `mise run release:desktop` | 26 | 4.5 | 7.6 min | 20 min | 30 min |
| `mise run test:full` | 10 | 4.5 | 24 min | 60 min | 60 min |
| `bun test` on one file | 1,153 | 3.1 | 1.4 s | 24 s | 22 min |
| `mise run test:files` | 1,095 | 2.4 | 3.5 s | 28 s | 4 min |
| `mise run typecheck` | 180 | 0.4 | 7 s | 20 s | 91 s |
| Searches of all kinds | 11,880 | 3.3 | 0.2 s | 1.8 s | 12 min |
| Local Git | 15,581 | 1.7 | 0.1 s | 1 s | 3 min |
| Orkestrator's own tools | 7,557 | 1.8 | 0.06 s | 2.7 s | 3 min |

### Waiting inside commands

| Kind of wait | What was found (measured) |
| --- | --- |
| Test queue | 3.7 of 7.8 hours in pipeline Test steps, see [win 1](#1-stop-builds-waiting-for-room-in-the-test-queue) |
| A person's approval of a release | Up to 14 hours in four weeks, see [win 2](#2-take-the-approval-wait-out-of-releases) |
| Runs that ended at a time limit | `mise run test` 75 times, 29.5 h; `mise run test:browser` 34 times, 14.9 h (all history) |
| Sleeping and polling | 4,987 sleeps, 53 summed hours, nearly all in October and November. In December a sleeping agent noticed 110 finished commands late, 0.65 h in all |
| GitHub checks | 0.4 h in four weeks |

### Build pipelines

Eleven builds from 26 to 30 December, 14.5 hours from start to end (measured).
Older builds are not in the database.

| Step | Hours | Share |
| --- | ---: | ---: |
| Test | 7.8 | 54% |
| Build | 2.9 | 20% |
| Fix, after review and after tests | 2.0 | 14% |
| Review and consolidation | 0.8 | 6% |
| Verify, pull request, setup | 0.5 | 3% |
| Between steps | 0.5 | 3% |

### How a busy machine changes the figures

The same command takes longer beside other heavy commands of this project
(measured, all history, medians):

| Command | Alone | Beside four or more | Slower by |
| --- | ---: | ---: | ---: |
| `mise run test` | 308 s | 945 s | 3.1 times |
| `bun test`, one file | 1.1 s | 5.4 s | 4.7 times |
| `mise run test:agent:electron` | 38 s | 580 s | 15 times |
| `mise run test:agent:docker` | 56 s | 219 s | 3.9 times |
| `mise run typecheck` | 4.9 s | 9.6 s | 2.0 times |

This counts only this project's commands. Other programs and projects also used
the machine, and its own load record covers only the last day.

## The wins, biggest first

"Saved per week" gives the average of the last four weeks, unless it says
otherwise.

### 1. Stop builds waiting for room in the test queue

- **What is slow:** 31 Test steps took 7.8 hours. Their longest commands needed
  4.1, so 3.7 hours was queueing (calculated from recorded times). Eight steps
  account for 3.4 of it. The worst took 74.7 minutes for commands that needed at
  most 1.5.
- **Why:** each command reserves processor slots and memory on the machine
  before it starts (`apps/backend/src/core/review/validation-worker.ts:496`). A
  few long suites hold them all.
- **What to change:** first measure
  [#3069](https://github.com/orkestrator-ai/orkestrator-v2/pull/3069), merged on
  29 December. It shares slots between builds and starts a command by itself
  after 10 minutes if the machine really has room
  (`packages/protocol/src/node/host-test-scheduler.ts:231`). No build in this
  history is known to have used it. If waits stay long, run the Test step on a
  less busy machine.
- **Time after:** at most about 10 minutes of waiting per held step
  (calculated), only while the machine has room. It was at 70 to 120% load
  during the worst wait, so that is not certain.
- **Saved:** about 3.5 hours a week with the 10 minute cap, 6.5 at most
  (calculated from four days, so a rough rate).
- **Effort and risk:** measuring is small. Using another machine is medium, and
  copying the work there may cost more than a short test saves.

### 2. Take the approval wait out of releases

- **What is slow:** `release:publish` ran 27 times for 14.6 hours. Eleven runs of
  more than 24 minutes make up 14.0 of them. On 28 December four in a row reached
  the two hour limit.
- **Why:** publishing is held until a person approves it on GitHub
  (`.github/workflows/publish-npm.yml:45`), and the command waits up to two hours
  for that (`scripts/release-desktop.ts:498`). The publish job itself took 73 to
  116 seconds in the ten runs checked on GitHub (measured).
- **What to change:** this is your decision.
  - *Approve only Stable releases and let Beta and Unstable publish by
    themselves.* These releases get faster. A bad one would go out without a
    person looking.
  - *Keep the approval and have the agent end its turn, then resume.* It frees
    the agent, but the release is not ready any sooner.
- **Time after:** about 2 minutes instead of up to 2 hours (calculated).
- **Saved:** about 3.4 hours a week of agent waiting, and 9 in the last week.
  This is waiting, not computing, so it frees no machine time.
- **Effort and risk:** small. The risk is the lost check. Since `e08e6a906`
  agents already send the approval link at once, which should shorten the wait.

### 3. Ask for several look-ups at once

- **What is slow:** agents often read or search one thing, wait for the model,
  then look up the next. In four weeks there were 24,600 such steps in Codex and
  Claude sessions, with 50.5 hours of model time between them (measured). The
  look-ups themselves typically take 0.05 to 0.2 seconds, the model step before
  each one 2.6 seconds in Claude and 6.2 in Codex.
- **Why:** every separate call is another round trip to the model.
- **What to change:** tell agents in their prompts to send independent look-ups
  together, and offer one look-up tool that takes several searches and files.
- **Time after:** perhaps half (**estimated**, assuming half of these steps did
  not need the previous answer). Part of the gap is thinking that would remain.
- **Saved:** about 6 hours a week, but only about 1 at last week's rate. It ranks
  third because it is the least certain figure here.
- **Effort and risk:** small for prompts, medium for a tool. Agents may read more
  than they need, which costs tokens.

### 4. Stop a failing browser suite early

- **What is slow:** 12 of 47 runs of `test:browser` ended at the 30 minute limit,
  6 hours in all.
- **Why:** neither Playwright configuration sets a limit on failures, so a broken
  run goes on to the end.
- **What to change:** stop after a set number of failures, for example 10, when
  an agent runs it.
- **Time after:** not measured. It depends on how soon the failures come.
- **Saved:** at most 1.5 hours a week (calculated), and nothing last week, when
  no run reached the limit.
- **Effort and risk:** small. A shortened run does not list every failure.

### 5. Name the app specs a change needs

- **What is slow:** `test:agent:browser:isolated` ran 7 times in pipelines for
  1.9 hours, typically 11 minutes, and failed 5 times.
- **Why:** it starts throwaway copies of the app and runs its specs one at a time
  in each (`e2e/agent-testing/playwright.browser.config.ts:122`). It accepts
  options for the app copies but no spec names
  (`apps/desktop/scripts/test-agent-browser-isolated.ts:14`).
- **What to change:** let it take spec names, and pass only those the change
  needs. Keep the whole suite for the nightly run.
- **Time after:** 1 to 3 minutes (**estimated**; starting the app stays).
- **Saved:** up to 2 to 3 hours a week at the pipelines' rate of those four days
  (estimated).
- **Effort and risk:** small to medium. A break in a spec nobody named shows up a
  day later.

### 6. Spread heavy work over the machines

- **What is slow:** most commands run 2 to 5 times slower on a busy machine, see
  [above](#how-a-busy-machine-changes-the-figures).
- **What to change:** start new environments on the least busy machine.
- **Saved:** cannot be given until the other machines' figures are in.
- **Effort and risk:** medium. Work then depends on more machines being awake.

### 7. Small ones

| Change | Before and after | Saved per week |
| --- | --- | --- |
| Search with `git grep` or `rg`, not `grep -r` from the top of a checkout, which also reads `node_modules` | 25 to 45 s against 0.35 to 0.45 s, two rounds on this machine at load 51 (measured) | About 5 minutes |
| Let a background command report its end instead of sleeping | 16 s late against 0.03 s over all history, 3.5 s late in December (measured) | About 10 minutes |

## Which are really 10x

**10x, shown by a measurement**

| Change | Factor | Does it change the total? |
| --- | ---: | --- |
| Named test files instead of the whole suite: 393 s to 3.3 s | about 120 | Yes. **Already in use** |
| Named browser specs instead of the whole browser suite: 887 s to 24 s (7 runs) | about 37 | Yes. **Already in use** |
| `git grep` instead of a recursive `grep` | about 60 to 100 | Barely, it is rare |
| Being told that a command ended instead of sleeping | over 100 | Barely, the waits are short |

The two test rows compare different amounts of testing. They are faster because
they run less, so the nightly run must keep covering the rest.

**10x likely, not shown**

- The test queue, for the steps that were held long: 74.7 minutes of waiting for
  1.5 of work. Not for the average step, where about half is real testing.
- Releases without an approval: up to 2 hours down to about 2 minutes.

**Useful, but less than 10x**

- Several look-ups at once: about 2 times.
- Stopping a failing browser suite early: not known, likely 2 to 5 times.
- Naming the app specs: about 4 to 10 times.
- Spreading the load: 2 to 5 times.

### What the last week already shows

Pipelines have run only a change's own tests, after the fixes, since
[#3026](https://github.com/orkestrator-ai/orkestrator-v2/pull/3026) on
23 December ([how it works](../architecture/test-step.md)). Daytime runs, without
the nightly ones (measured):

| | 2 to 23 December, per week | Since 24 December, per week |
| --- | ---: | ---: |
| Whole suites | 60 runs, 7.1 h | 15 runs, 1.8 h |
| Browser and app suites | 198 runs, 6.6 h | 56 runs, 2.3 h |

There was also less work in the last week, so not all of the fall is due to that
change.

## Checked and dropped

| Idea | Why it was dropped |
| --- | --- |
| Let type checks, lint and format checks skip the test queue | They waited about 5 minutes each for seconds of work, but longer tests waited beside them. Starting everything under 30 seconds at once would have saved 0.1 of 7.8 hours (calculated) |
| Faster type checks, lint, format and guards | Each is under 0.4 hours of waiting in four weeks |
| Looking for `AGENTS.md` files with `find` from the parent folder | 60 s against 0.02 s for `git ls-files`, but the last such call was in November |
| Faster Orkestrator tools | Typically 0.06 s. Only `start_build_pipeline` stands out: 316 calls, typically 2.5 s, 0.6 h in four weeks |
| The hook that checks each shell command | About 0.02 s per command |
| Splitting the update tests for the portable worker | Five files add up to 860 s, but run only in the slow tier, mostly at night |
| Faster nightly tests | Nobody waits for them |
| Splitting the backend test group | The longest group in 47 of 52 December runs. Whole runs are now rare. [To-do 0030](../todo/cross-cutting/0030-test-suite-and-ci-health.md), task 7, keeps it as deferred |

The [repository efficiency review](2026-12-12-repository-efficiency.md) covers
the app's own speed and is not repeated here.

## What was counted, and what was not

- **Period and size:** 30 September to 30 December 2026, one machine (A: macOS,
  18 cores), 6,482 sessions and 251,760 tool calls.
- **This project only:** a session counts when its working folder was the
  project's checkout or one of its Orkestrator worktrees. Test profiles and all
  other projects are left out.
- **Copies count once:** 507 copied or resumed session files were skipped and
  39,108 repeated calls removed.

| Agent | Sessions | Tool calls | From |
| --- | ---: | ---: | --- |
| Codex | 4,543 | 157,576 | 30 September |
| OpenCode | 840 | 42,330 | 1 October |
| Claude | 948 | 27,221 | 28 November |
| Coordinators (Claude and Codex) | 35 | 17,250 | 15 October |
| Helper agents (Claude and Codex) | 111 | 7,380 | 1 October |
| Grok and Pi | 5 | 3 | 20 October |

**Missing**

- Claude sessions before 28 November: Claude deletes them after about 30 days.
- Cursor: its 552 sessions carry no times.
- Sessions inside containers and on other machines.
- Pipelines before 26 December, and machine load before the last day.

**Could not be measured**

- How long a very quick Codex command took. Codex records 0 for it, so the time
  of the call around it was used, or 0 where the agent had first waited on a
  timer.
- Whether a look-up needed the previous one's answer.
- Whether #3069 shortened the queue.
- How much of a slow run was due to other projects on the machine.

**How the count was checked:** a second program read 22 sessions of different
kinds directly. The number of calls agreed in all 22 and the time in 18. In four
Claude sessions the script counts 3 to 17% less, because it uses the recorded
start of a call instead of the moment it was requested. The length of Codex turns
agreed with Codex's own figure in 8 of 8 sessions.
