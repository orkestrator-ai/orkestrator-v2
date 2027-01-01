# Reproduce Bun's lost child event on the old pipe capture, with a strict probe

## Task analysis

Analysed 2026-11-06 against `main` at `e6c3da899`.
Updated 2026-11-11 against `main` at `14df96544`: the Linux half of task 1
reproduced on Linux host B (x64, 16 cores); macOS and the reduction remain.
Updated 2026-11-13 against `main` at `17d28238c`: the macOS half of task 1
reproduced on Mac A (Apple M5 Pro, 18 cores), and task 2 ruled out a watch
helper and aborts as the trigger. Corrected the same day: the schedule replays
did not rebuild the test's repository, so they rule nothing out (see "Task 2:
the first replays were not the recorded workload" below); `reduction.ts` now
does, and the abort step was re-run on it.
Reworked 2026-11-13 against `main` at `17d28238c`: task 2 done. The faithful
replay of test 1's commands loses nothing, standalone or in process, so the
trigger is in what the services do between those commands. The smallest case
that still loses events is test 1 cut after its clone, committed as
`scripts/lost-child-event/in-process.ts` and run by `scratch.ts`. Finding the
in-process trigger is the new task 3.
Updated 2026-11-13 after review: `reduction.ts replay` refuses a schedule with
a write it cannot make, and the probe attributes to a child only the pipes
and sockets opened across its spawn (see the two review subsections under
"Assumptions and decisions"). Task statuses are unchanged.
Updated 2026-11-14 against `main` at `dc90609bf`: task 3 done on Linux host B.
The trigger is a nested event-loop tick: an awaited `expect(promise).resolves`
or `.rejects` in `bun test` drops the completion of another child finishing
at the same moment. `scripts/lost-child-event/nested-tick.ts` reproduces it
with nothing from this repository. Task 4 added: run that on macOS, where the
same drop should lose an `exit`.
Updated 2026-11-14 after review: task 4 stays agent work here (see "Task 4:
the macOS run is agent work, not a checklist item" under "Assumptions and
decisions"); `scratch.ts --jobs` waits for every started run before removing
its worktree. Task statuses are unchanged.
Updated 2026-11-15 against `main` at `a8b89f154`: task 4 done on Mac A.
macOS loses events with `nested-tick.ts` too, mostly as a lost `exit` (an
unreaped zombie), as Bun's source predicts; `plain` and the no-second-child
control lose nothing. Bun canary 1.4.5-canary.1+ed4363334 loses nothing in any
mode, and Bun's open issue #33261 already tracks the mechanism, so the upstream
report is marked do not file. Task 5 added: re-run on the 1.4.5 release.

### Tasks

1. **Reproduce on the old pipe capture**: run the real test on a scratch copy of the pipe-based `runCommand` with the strict probe, on macOS and on Linux. Status: done (Linux 2026-11-11: 47 lost `close` events in 100 runs; macOS 2026-11-13: 4 lost `exit` and 3 lost `close` events in 100 runs).
2. **Reduce it from there**: delete from that test until the loss stops, then rebuild it as a standalone script. Status: done (2026-11-13). Faithful replays of test 1's 98 commands lost nothing: 0 in 98,000 children standalone and 0 in 9,800 inside `bun test` next to the harness. The smallest losing case is test 1 cut after its clone, with the watch host stubbed: `scripts/lost-child-event/in-process.ts`, which `scratch.ts` runs on the old pipe capture: 4 children lost in 3 of 350 runs, every one the 67th or 68th. No standalone form reproduced then; task 3 found one.
3. **Find the in-process trigger**: find what test 1's service calls do around its 66th to 68th child that a replay of the same commands lacks, then rebuild that ingredient standalone. Status: done (2026-11-14, Linux). The ingredient is the test's `await expect(...).rejects` right after its clone: Bun settles it with a nested event-loop tick, which skips the rest of the outer tick's ready polls. With that one `expect` replaced, the reduction lost 0 children in 100 runs, against 42 in 37 of 100; `nested-tick.ts` loses 91 of 3,000 children standalone, and 0 without `expect`.
4. **Run the standalone reproduction on macOS**: run `nested-tick.ts` on a macOS fleet node, in its four modes and with no other child, and record whether the dropped event is an `exit` there, as Bun's source predicts. Status: done (2026-11-15, Mac A: `rejects` 8 lost `exit` and 1 lost `close` of 3,000 children, `resolves` 11 and 0, `sleep` 16 and 4 of 2,000, `plain` and no second child 0; every lost `exit` an unreaped zombie).
5. **Re-run on the Bun 1.4.5 release**: run `nested-tick.ts` in `rejects`, `sleep` and `plain` modes on the first Bun 1.4.5 release, on macOS and on Linux, and act on the [upstream report](../../upstream-issues/bun-nested-tick-loses-child-process-events.md): delete it if nothing is lost, or set its **Status** to `ready to file, as a comment on #33261` if events are still lost, so the user posts it there through the manual-test checklist (agents never post it). Status: open (blocked: waits on the Bun 1.4.5 release).

### 1. Reproduce on the old pipe capture

**Problem.** Every real loss of a child's completion event was seen on the pipe-based `runCommand` that task 3 of to-do 4260 (retired 2026-11-10; its record is `git show 53340356c:docs/todo/cross-cutting/4260-bun-loses-child-process-events.md`) replaced: on Linux a pipe EOF whose `EPOLLONESHOT` was delivered and never re-armed, on macOS a child left `Z <defunct>` for a whole 10 s with no `exit` event. On 2026-11-06 a strict probe saw no loss at all on today's file capture, so the upstream report had no current reproduction and no reduced case.

**Context.** The strict probe reads the child's zombie state through `waitid(P_PID, pid, WEXITED | WNOHANG | WNOWAIT)` with `bun:ffi`: it starts no process and reaps nothing, so it can neither wake Bun nor change the outcome. A child counts as lost only after 5 s as an unreaped zombie with no `exit`, or 5 s after `exit` with no `close`. The single `ps` look the watchdog makes counts exits Bun reports milliseconds later as losses. In 150 runs of `apps/backend/src/core/diff-base-override.integration.test.ts` on file capture (macOS, host load 35 to 60), it saw 0 losses and 3 exits delivered 22 to 30 ms after the zombie appeared, while the watchdog's own count was 10. The probe and the standalone script are in to-do 4260's task 2, "Outcome (2026-11-06)", in `git show 53340356c:docs/todo/cross-cutting/4260-bun-loses-child-process-events.md`. The pipe capture is `executeCommandBytes` in `git show 96ee1eb3e:apps/backend/src/core/shell.ts` (lines 243 to 405), the parent of `8d4dde565`, which moved `runCommand` to file capture.

**Investigation.** Linux done 2026-11-11 on Linux host B (x86_64, 16 cores, Bun 1.4.4, git 2.56.0), natively rather than in a container. Host load average was 41 to 61 throughout, all of it other worktrees' suites; no CPU hogs were added.

The scratch copy was a throwaway `git worktree` under the temporary directory, never committed or pushed, and removed afterwards. In `packages/protocol/src/node/command-capture.ts` (where `runCommand` lives now) `runCommandBytes` called a copy of the old pipe `executeCommandBytes` instead of the file capture: `node:child_process` with `stdio: "pipe"`, settling on `close`, with the output limits adapted to today's options. Removed from the copy so that nothing settles a command before the probe sees it: the git output-close grace (which fails a git command 5 s after `exit`), the lost-exit watchdog and the reaper. Each child was registered with a probe module, and a `bun test` preload held the process after the last test until every tracked child had closed, up to 30 s, so a late `close` was still seen.

On Linux, Bun's `node:child_process` implements `stdio: "pipe"` as Unix socketpairs and watches the child's exit through a pidfd (`/proc/self/fd` after a spawn: three `socket:` entries and one `anon_inode:[pidfd]`). So a lost `close` here is an EOF on a socket that is not delivered, which matches the 2026-11-04 fdinfo. At each `LOST_CLOSE` the probe also recorded, without starting a process or reading any stream:

- whether the child's process group still existed (`kill(-pid, 0)`);
- which processes held the child's ends of its sockets (inodes read from `/proc/<pid>/fd/1` and `2` at spawn, then a scan of `/proc/*/fd`);
- `poll()` with a zero timeout on this process's own ends, recorded at spawn by comparing `/proc/self/fd` before and after the synchronous `spawn`. `IN|RDHUP|HUP` there means the kernel already reports EOF and nothing has read it.

Controls, all passing: a child held between `spawn` and a busy-wait reads as a zombie twice and is not reaped by the look; a socket end whose EOF the blocked event loop has not read polls `IN|RDHUP|HUP`; and `sh -c 'sleep 7 & exit 0'`, whose background `sleep` keeps the output open, is flagged `LOST_CLOSE` with its group alive and its ends polling `none`, then closes at 6.99 s. So the probe tells a descendant holding the output apart from an EOF Bun did not deliver.

The real test on the pipe capture, 100 runs (`bun test --preload ../../tests/setup-node.ts --preload <probe preload> src/core/diff-base-override.integration.test.ts` from `apps/backend`, one at a time):

| Measure | Result |
| --- | --- |
| Test runs passed | 100 of 100 |
| Children tracked | 10,175 |
| Lost `exit` (unreaped zombie for 5 s) | **0**; 2 exits delivered 144 to 145 ms after the zombie was first seen |
| Lost `close` (no `close` 5 s after `exit`) | **47, in 42 runs**: `git for-each-ref` 16, `rev-parse` 15, `merge-base` 9, `config` 3, `diff` 2, `status` 2 |
| Of those, group gone, no process holding the child's ends, and our ends polling `IN\|RDHUP\|HUP` | 47 of 47 |
| When the `close` came | 43 at the command's own timeout (18 at about 10 s, 25 at about 30 s), when the timeout destroyed the streams; 4 not within the 30 s hold |

So every lost `close` was a real loss: the child had exited, nothing else held its output, the kernel reported EOF on our end, and Bun delivered no `close` until something else destroyed the streams. The tests still passed because the commands that stalled were not ones the test waited on; this matches case 1537's finding that the stalled children belonged to superseded scans. Linux reproduced at a higher rate than case 1537's container (20 stalled children in 100 runs, aarch64, 4 CPUs).

**Decisions.**

- **Where to run the old capture?**
  - **A scratch worktree that restores the pipe capture in `command-capture.ts` only, never pushed (recommended, done for Linux).**
    - Pros: the real test unchanged; nothing reaches `main`; the strict probe drops in where the watchdog is.
    - Cons: the restore has to follow later edits to `command-capture.ts`, and the macOS watchdog has to be disabled for the run or it settles the command first.
  - **Copy the old capture into a standalone harness that imports the backend's services.**
    - Pros: no branch.
    - Cons: it is not the real test, which is the only thing that has reproduced.
- **What if macOS does not reproduce?** (Moot since 2026-11-13: it reproduced.)
  - **Record it, and narrow the macOS half of the upstream report to the 2026-11-04 traces (recommended).**
    - Pros: honest about what is current; the Linux half now has a current reproduction.
    - Cons: a weaker macOS claim.
  - **Keep searching with more load.**
    - Pros: case 1537's macOS rows used 36 CPU hogs.
    - Cons: open-ended, and hogs on the user's command node are disruptive.

**macOS, 2026-11-13**, on Mac A (macOS 27.2, arm64, 18 cores, Bun 1.4.4), natively. Host load average was 20 to 121 throughout, from the other builds sharing the host; no CPU hogs were added. The scratch copy was again a throwaway `git worktree` (under this worktree's git-ignored `output/`, never committed, removed afterwards) whose `runCommandBytes` called the old pipe capture with the git output-close grace, the lost-exit watchdog and the reaper removed. The probe is now committed as `scripts/lost-child-event/probe.ts` with its `bun test` preload (`preload.ts`): it picks `waitid` from `libSystem` (flags `0x25`, `si_pid` the fourth int) or `libc` (flags `0x01000005`, the fifth), lists this process's descriptors from `/dev/fd` or `/proc/self/fd`, and records the group's state and a zero-timeout `poll()` of our ends at a lost `close`; the cross-process descriptor scan is Linux-only and was dropped. On macOS too, `node:child_process` makes `stdio: "pipe"` three Unix sockets.

Controls, all passing on macOS: a child held between `spawn` and a busy-wait reads as a zombie twice and its `exit` still arrives; the ends of a child whose EOF the blocked loop has not read poll `IN|HUP`; and `sh -c 'sleep 7 & exit 0'` is flagged `LOST_CLOSE` with its group alive and its output ends polling `none`, then closes at 7.0 s.

The real test on the pipe capture, 100 runs, one at a time:

| Measure | Result |
| --- | --- |
| Test runs passed | 100 of 100 |
| Children tracked | 10,297 |
| Lost `exit` (unreaped zombie for 5 s) | **4, in 4 runs**: `git rev-parse` 2, `config` 1, and one recorded before the probe named subcommands. Each became a zombie 49 to 74 ms after spawn and **was still an unreaped zombie when the process exited**, 30 s later: Bun never delivered its `exit`, even after the command's own timeout had destroyed its streams |
| Lost `close` (no `close` 5 s after `exit`) | **3, in 2 runs**: `git merge-base` 2, `rev-parse` 1. Each had its group gone and our stdout end polling `IN\|HUP` (an EOF nothing read), and closed only when the command's timeout destroyed the streams (2 at about 30 s, 1 at about 10 s) |
| Slow but delivered | 1 `exit` (`git init`) 110 ms after the zombie appeared |
| Where | All 7 in test 1, "saved/reset overrides retarget real scans …", as on Linux |

So macOS shows both symptoms on the pipe capture, and the lost `exit` is the macOS-specific one that case 1537's traces showed (`Z <defunct>` with no `exit`): the kernel holds the zombie and Bun never reaps it. The lost `close` matches Linux exactly: an EOF the kernel reports and Bun does not deliver. The rate (7 in 10,297 children) is well below Linux host B's (47 in 10,175).

### 2. Reduce it from there

**Problem.** A reproduction inside the real test is not something Bun's maintainers can run.

**Context.** The real test brings a public API harness, SQLite storage, the diff-stats service with its watchers and admission pool, real Git with a `git clone`, and a nested `bun test`. Task 2 of to-do 4260 rebuilt the test's command pattern standalone with a watched repository, `bun:sqlite`, nested `bun` children and clones, and lost nothing in about 415,000 children, all on macOS.

**Investigation.** Started 2026-11-11 on Linux, after task 1's Linux half:

- **The standalone script on Linux.** 4260's `lost-child-event-probe.ts`, ported to Linux (`libc.so.6`, flags `0x01000005`, `si_pid` as the fifth int), with `capture=pipe`: 0 lost in 1,260 children, then 0 in 21,000 twice (5,000 iterations each, 68 s and 86 s); 0 in 21,000 run inside a `bun test` file; 0 in 21,000 with stdin opened as a pipe and ended, as the old `runCommand` did. About 85,000 children, none lost, at the same host load as the real test's 47.
- **Which test loses them.** The file has four tests, and the preload numbered them as they started. In 20 more runs (2,021 children) all 11 lost `close` events, in 10 runs, were children spawned during the first test, "saved/reset overrides retarget real scans and reverts; replacement drops an unpushed base", the only one that runs real Git through the backend's services. Most were reported while a later test was running, so the stalled children outlive the scan that started them.

So the trigger is in what that test brings and the script lacks: the public API harness and its storage, and the diff-stats service's watchers, admission pool and scan retargeting. That is where to delete from next.

**macOS, 2026-11-13.** Each step ran 100 times, against the same pipe-capture copy and strict probe as task 1. The probe recorded test 1's spawn schedule (98 children: every command, its working directory and its offset from the first spawn) so it could be replayed without the services that produced it. That recording held nothing else, which made the three replay rows below void, and the first abort row ran on a script that could abort its own fixture; both are explained after the table:

| Step | Children | Lost | Runs with a loss |
| --- | --- | --- | --- |
| Test 1 alone (`-t saved/reset`) | 10,151 | **12**: 9 `exit`, 3 `close` | 8 of 100 |
| Test 1 alone, with the capture marking any child it aborted or timed out (80 runs) | 8,191 | **12**: 7 `exit`, 5 `close` | 12 of 80 |
| Void: test 1's recorded schedule replayed inside `bun test` through the same scratch `runCommand`, the public API harness created first and left idle | 9,800 | 0 | 0 |
| Void: the same replay without the harness | 9,800 | 0 | 0 |
| Void: the same replay standalone (the first `reduction.ts replay`, 300 times) | 29,400 | 0 | — |
| 4260's command pattern standalone, with a long-lived `bun -e` watch helper on pipes, as the backend's macOS watch helper (`reduction.ts pattern --host`, twice 3,000 iterations) | 36,600 | 0 | — |
| Superseded: the pattern with half the children SIGKILLed and their streams destroyed 0 to 80 ms after spawn, as an aborted scan is (the first `reduction.ts pattern --abort=80`, setup abortable, outcomes unchecked) | 12,200 | 0 | — |
| Re-run on the fixed script: the fixture never aborted and checked, half the scan children (the five scans and the clone) picked for a SIGKILL 0 to 80 ms after spawn; 708 were still running when it fired and were killed, 25 `index.lock` files a killed `status` left were removed, 0 scans failed unexpectedly (`reduction.ts pattern 2400 --abort=80`, host load about 5) | 14,644 | 0 | — |

**Why the replays are void.** The recorded schedule held only argv, working directory and offset. The replay created an empty directory layout and a single `# comparison` README, so it never made the test's own file writes (`unpushed base`, `dirty`, `dirty again`), never passed the Git identity the harness gives its commits through the environment, and passed the recorded commit ids, which do not exist in a fresh repository, to the later `diff`, `checkout` and `cat-file` calls. Its `run()` ignored every exit status. A replay of a schedule shaped like test 1 with its writes withheld fails 15 of its 19 commands (exit 1 or 128), so most of the 98 replayed commands most likely failed early, and the zero says nothing about whether test 1's commands alone are enough. That question is open again.

**Why the first abort row is superseded.** The first `--abort` applied to every spawn, the fixture's `git init`, `add` and `commit` included, and ignored exit statuses, so a run whose commit was killed scanned an unborn repository without saying so. `reduction.ts` now never aborts the fixture's commands and fails if one of them fails, removes the `index.lock` a killed `status` leaves before the per-iteration `checkout` (which would otherwise fail), and exits 1 if any scan that was not aborted failed. The re-run row above is on that script. It also shows that "half the children" overstated what the first row aborted: a child is killed only if it is still running when its timer fires, which was 708 of the 12,240 scan children (about 6%) in the re-run. Before the fix, each of its 25 stale locks would have failed that iteration's `checkout` without a word. The watch helper row ran without aborts, so its fixture was intact, but its outcomes were not checked either.

In the marked runs no lost child had been aborted or had timed out when it was lost; the capture's abort path never ran at all, and 11 other children timed out. Every lost child whose position was recorded (10 of 12) was among the test's later spawns, the 66th to the 100th of about 100, from about the replacement checkout's `git clone` on, which matches 4260's note that a stuck child was spawned just before the clone exited.

So on macOS the trigger is neither a watch helper nor an abort racing the exit. Whether the commands and their timing are enough on their own, or the test's service calls between them are needed (the diff-stats service's scans and their admission pool, `set_environment_diff_base` and the other commands through the harness, storage writes, and the environment's worktree watch), needs a faithful replay. The probe now records one: every command's exit status, the revision it printed, its Git identity variables, which earlier children were still running when it started, and the test's file writes (`preload.ts`). `reduction.ts replay` makes those writes, waits for whatever had finished first in the recording, substitutes each recorded revision with the one its own command printed, refuses a schedule recorded before this, and exits 1 on any command that ends differently from the recording. A schedule recorded from a scratch fixture shaped like test 1's Git use (22 entries: 19 commands, 3 writes, 3 revisions) replayed 20 times with 0 mismatches.

The scripts are committed as `scripts/lost-child-event/` (`probe.ts`, `preload.ts`, `reduction.ts`) so the next step can start from them. `reduction.ts` is also what to attach to the upstream report as the non-reproducing reduction.

**macOS, 2026-11-13, rework: the faithful replay and the reduction.** On Mac A again (Bun 1.4.4), host load average 4 to 46 from the other builds; no CPU hogs. The scratch pipe capture was rebuilt as in task 1, in a throwaway worktree under this build's git-ignored `output/agent-testing/`, removed afterwards. Three recordings of test 1 alone gave the same schedule each time: 98 commands, 7 file writes and 25 printed revisions, over 565 ms. A 20-iteration `reduction.ts replay` of it had 0 mismatches. Rows counted in runs ran one `bun test` process per run, one at a time; rows counted in iterations ran in one process. All used the strict probe:

| Step | Children | Lost | Runs with a loss |
| --- | --- | --- | --- |
| Test 1 alone on the scratch pipe capture (baseline, host load 4 to 8) | 9,872 | **8**: 7 `exit` (`merge-base` 5, `rev-parse` 2), 1 `close` | 8 of 100 |
| Test 1's schedule replayed standalone, 1,000 iterations in one process (`reduction.ts replay`) | 98,000 | 0; 0 mismatches | — |
| The replay inside `bun test` through the scratch `runCommand`, the public API harness created first and left idle (a scratch test file calling the exported `replay`) | 9,800 | 0; every run passed with 0 mismatches | 0 of 100 |
| The same, with the backend's real watch host watching the replay's directory | 9,800 | 0 | 0 of 100 |
| The replay standalone with the event loop held in a busy-wait of 0 to 30 ms every 5 to 15 ms (`replay --block=30`, 300 iterations) | 29,400 | 0 | — |
| 4260's pattern with the same blocking (`pattern 1500 --block=30`) | 9,154 | 0 | — |
| Test 1 with the watch host stubbed out (`mock.module` on `watch-host.ts`) | 9,903 | **7**: 4 `exit`, 3 `close`; 5 of the 6 with a recorded position were the 67th or 68th child | 6 of 100 |
| The same, with a 1 ms event-loop lag sampler | 10,116 | **12**, in 11 runs; 8 of them the 66th to 72nd child | 11 of 100 |
| The clone race alone: harness, one commit, then `set_environment_diff_base` and a `git clone` repeated 10 times a run | 9,660 | 0 | 0 of 60 |
| Test 1 cut after its clone and `cat-file`, watch host stubbed (77 children a run) | 7,686 | **3**, all the 67th or 68th | 2 of 100 |
| The same, again, beside the next row | 11,538 | **4** | 4 of 150 |
| The same cut, with `runCommand` replaced through `mock.module` by `pipe-runner.ts` instead of edited in place (three runs) | 7,700 + 11,550 + 11,550 | 0 | 0 of 400 |
| The same cut, with `pipe-runner.ts` spliced into the scratch `command-capture.ts` | 11,536 | **4** `exit`, all the 67th or 68th | 4 of 150 |
| A shorter rewrite of that cut (no step timings, fewer reads) through `scratch.ts`, twice | 11,548 + 11,550 | **1** `exit`, the 67th | 1 of 300 |
| The committed reduction: the cut copied verbatim from test 1 (`in-process.ts`) through `scratch.ts`, 200 then 150 runs (host load 3 to 8) | 15,392 + 11,534 | **4**: 3 `exit`, 1 `close`, all the 67th or 68th | 3 of 350 |
| The same file copied into the worktree's `apps/backend/src/core` (`scratch.ts --in-tree`), beside the 150 | 11,542 | **2**: 1 `exit`, 1 `close`, the 67th and 68th | 1 of 150 |

What this settles:

- **The commands alone do not lose events.** The replay runs the same 98 commands with the same writes, identity, revisions, dependencies and offsets, and every command exits as recorded; it lost nothing in 117,600 children. So test 1's service calls between its commands are part of the trigger.
- **Neither the watch host nor a blocked event loop is the ingredient.** Test 1 loses events at the same rate with the watch host stubbed, and for 10 of the sampler's 12 losses the event loop never stalled more than 5 ms from 5 ms before to 40 ms after the lost child's spawn (the other two, one run's 99th child, saw 27 ms; runs without a loss show the same small gaps). Busy-waits in the standalone replay lost nothing.
- **The loss sits at one point in the test.** Nearly every lost child is the 66th to 68th: a `rev-parse`, `config` or `merge-base` of the diff scan the service starts in the background while the test resets the override and clones. A lost `exit` is a zombie, 7 to 136 ms after spawn (22 of 29 within 30 ms), that Bun never reaps, even 30 s later; a lost `close` is an EOF our end polls as `IN|HUP` that is never delivered. Repeating the clone race on its own does not lose events, so the history before it matters too.
- **The rate is low, and one contrast stands out.** Every form with `pipe-runner.ts` spliced into `command-capture.ts` lost a child in about 1 run in 100 (9 runs in 950 across the rows above), whatever the file's location or step timings. The form that swapped the runner in through `mock.module` lost nothing in 400 runs, about a 2% chance at that rate: suggestive, not proof. It also loaded the backend through dynamic imports and dropped test 1's step timings and some of its reads, so it names candidates for task 3 rather than one cause.

The committed reduction is two files. `in-process.ts` is test 1 copied verbatim up to its clone and `cat-file`, with its step timings, static imports and the watch host stubbed. `scratch.ts` adds a detached worktree of HEAD under the git-ignored `output/agent-testing/`, installs it, copies this directory over the worktree's copy, splices `pipe-runner.ts` into that worktree's `command-capture.ts`, runs `in-process.ts` once per process, prints the totals and removes the worktree.

**Decisions.**

- **How to reduce?**
  - **Delete one service at a time from the reproducing test, with the strict probe (recommended).**
    - Pros: each step is a direct comparison against a known rate. At about one loss in two runs on Linux host B, 20 runs per step tell a rate of zero from the baseline (10 of 20 runs had a loss).
    - Cons: each step needs the test to still drive the code that spawns, so some deletions need a stand-in.
  - **Add the remaining real-test ingredients to the standalone script.**
    - Pros: the result is directly reportable.
    - Cons: about 1.2 million children across macOS and Linux without a loss, and no signal yet about which ingredient to add.
- **Where to run the next step?** (2026-11-13; moot after the rework: the faithful replay ran on macOS, and Linux is task 3's)
  - **Linux on Linux host B, deleting the test's service calls one at a time
    (recommended).**
    - Pros: about one loss in two runs there, so 20 runs a step suffice.
    - Cons: the faithful replay still has to run first (record test 1 there with the preload, then `reduction.ts replay` and the in-test replay, with and without the harness), and the macOS symptom (a lost `exit`) is checked only at the end.
  - **macOS on Mac A.**
    - Pros: tests the platform-specific lost `exit` directly.
    - Cons: 8 runs in 100 with a loss, so each step needs about 100 runs (about 10 minutes) to tell zero from the baseline.
- **Which call to delete first?** (2026-11-13; superseded: the rework cut test 1 from its end and stopped at the clone, below which the loss stopped)
  - **Replace the diff-stats service's scans (`readFileList` with `refresh`, `diffStats.sync`) with the recorded commands, keeping the harness's commands and storage (recommended).**
    - Pros: they spawn most of the children, and their admission pool and retargeting are what a replay lacks.
    - Cons: the scans also drive the test's assertions, which must be dropped for that step.
  - **Drop the harness commands (`set_environment_diff_base` and the rest) first.**
    - Pros: smaller change to the test.
    - Cons: those commands start the scans, so the step removes both at once and says less.
- **How to commit a reduction that needs the pipe capture?** (2026-11-13, rework)
  - **Commit the runner as `pipe-runner.ts` and splice it into a throwaway worktree with `scratch.ts` (recommended, done).**
    - Pros: reproduces (3 of 350 runs); one command; `runCommand` on every branch stays on file capture.
    - Cons: needs a full worktree and `bun install` per session; the splice markers have to follow `command-capture.ts`.
  - **Swap the runner in with `mock.module`, with no worktree.**
    - Pros: runs in the checkout itself.
    - Cons: lost nothing in 400 runs, so it is not shown to reproduce.
  - **Keep the pipe capture only in a scratch copy, as before.**
    - Pros: nothing pipe-based in the repository.
    - Cons: nothing to run or attach; the verification of this to-do asked for a committed reduction.

### 3. Find the in-process trigger

**Problem.** The committed reduction still needed this repository's backend, so it could not go into an upstream report as it was, and the replay that would have been reportable lost nothing.

**Context.** Task 2's table: the same commands replayed faithfully lose nothing; test 1 cut after its clone loses a child in about 1 run in 100 on macOS, nearly always the 67th or 68th; and a rewrite of that cut lost nothing in 400 runs when `runCommand` was swapped through `mock.module` rather than spliced. On Linux the real test lost about one child in two runs (task 1).

**Investigation.** Done 2026-11-14 on Linux host B (x86_64, 16 cores, Linux 7.2.15, Bun 1.4.4, git 2.56.0), natively, with no Docker. Host load average was about 5 at the start and 41 to 48 from the other worktrees' suites later; no CPU hogs were added. Every row used the scratch pipe capture and the strict probe. Rows counted in runs ran one `bun test` process per run, through `scratch.ts` or a scratch driver of the same shape; "4 at a time" ran four such processes at once with the probe's hold after the last test cut from 30 s to 7 s (a loss is recorded 5 s after it, so none is missed, but a late event is no longer seen). Rows counted in iterations ran in one process.

The probe now also records, at a lost `close` on Linux, how the process's epoll instances hold the child's ends (`epollState`, read from `/proc/self/fdinfo`) and the JS state of its output streams (`streamState`). Every lost `close` below read the same: the child's group gone; its unread output ends polling `IN|HUP`; their registrations present and disarmed (`events: 40000000`, `EPOLLONESHOT` with no interest left); no other descriptor registered with the same poll object; and the JS stream flowing, empty, not ended, not destroyed, with its `data` listener. So Bun took the one-shot readiness from the kernel and never acted on it or re-armed it.

| Step | Children | Lost | Runs with a loss |
| --- | --- | --- | --- |
| `in-process.ts` through `scratch.ts`, one run at a time (the baseline) | 1,527 | **3** `close`, the 69th to 71st | 3 of 20 |
| The same, 4 at a time | 3,072 + 4,602 | **3 + 6** `close`, the 65th to 71st | 9 of 100 |
| Test 1's schedule recorded on Linux host B, replayed standalone (`reduction.ts replay`, 500 iterations) | 38,500 | 0; 0 mismatches | — |
| The replay inside `bun test` through the scratch `runCommand`, one iteration per process, 4 at a time | 7,700 | 0 | 0 of 100 |
| The same, with the public API harness created first | 7,700 | 0 | 0 of 100 |
| The replay standalone with an `fs.promises` `stat`, `lstat` or `access` every 0 to 2 ms (`replay --fs=2`, 300 iterations) | 23,100 | 0; 0 mismatches | — |
| `in-process.ts` with a tracing preload (every `fs` and `fs.promises` call, SQLite statement and timer logged by name and time), 4 at a time | 4,543 | **20** `close` | 18 of 60 |
| A scratch standalone script: a `git clone` with three chains of quick Git commands running across it, then a `cat-file`, as the trace showed (400 iterations) | 6,302 | 0, with 300 children counted spanning a clone's exit in the traced 100 | — |
| `in-process.ts` with only its `await expect(...).rejects` replaced by an awaited catch and an `expect` on the result, 4 at a time | 7,700 | **0** | **0 of 100** |
| `in-process.ts` unchanged, beside it | 7,565 | **31** `close` | 30 of 100 |
| The committed driver: `scratch.ts 100 --jobs=4 --hold=7000` | 7,501 | **42** `close`, the 64th to 70th | 37 of 100 |
| The committed driver: `scratch.ts 100 --jobs=4 --hold=7000 --no-expect` | 7,700 | **0** | 0 of 100 |

The trace located the loss. Across the 60 traced runs, all 20 lost children were spawned while the test's `git clone` ran and exited after it: 20 of the 104 children that spanned the clone's exit were lost, and 0 of the other 4,379. Each lost child's `exit` was reported just after the test spawned its `cat-file`, which it awaits through `expect(...).rejects`. The standalone clone script made the same overlap 300 times without a loss, so the overlap alone is not enough.

Bun's own source names the mechanism. Above `PROCESS_POLL_ONE_SHOT` in `src/spawn/process.rs` (Bun 1.4.4), Bun explains why it watches a Linux pidfd level-triggered: if a poll callback re-enters the event loop (its example is `expect(p).resolves` reaching `waitForPromise` and `autoTick`), the inner tick overwrites the loop's shared `ready_polls`, `num_ready_polls` and `current_ready_poll`, and the outer dispatch silently skips its remaining events; a skipped one-shot event is never seen again. A child's stdout and stderr readers are still one-shot polls (every epoll listing here shows them registered with `EPOLLONESHOT`), so on Linux the skipped event is a pipe's EOF and the child loses `close`, never `exit`, as every Linux record here and in task 1 shows. macOS watches the process itself with `EV_ONESHOT`, which would make a skipped event a lost `exit`, matching the zombies of task 1; that is task 4's to confirm.

`scripts/lost-child-event/nested-tick.ts` rebuilds it with nothing from this repository: a `bun test` file that spawns two `true` children on pipes, waits for the first to close, then waits on a promise. 1,000 iterations each, host load 45 to 48:

| `LOST_CHILD_NESTED_MODE` | Children | Lost |
| --- | --- | --- |
| `rejects`: `await expect(run(["false"])).rejects.toThrow()` | 3,000 | **91** `close` |
| `resolves`: `await expect(run(["true"])).resolves.toBeUndefined()` | 3,000 | **98** `close` |
| `sleep`: `await expect(Bun.sleep(1)).resolves.toBeUndefined()`, which spawns nothing | 2,000 | **116** `close` |
| `plain`: `await run(["false"]).catch(...)`, the same wait without `expect` | 3,000 | 0 |
| `rejects` with no second child (`LOST_CHILD_NESTED_OTHERS=0`) | 2,000 | 0 |

Every lost child was the second one, never the child that was awaited, and each read as above: group gone, ends at EOF, registrations disarmed. A prototype that consumed the output with `resume()` instead of a `data` listener lost 21 of 900. So the ingredient is any `expect(promise).resolves` or `.rejects` awaited while another child is finishing; nothing about Git, the scans, SQLite, the thread pool or the watch host is needed.

What this rules out, beside task 2's list: the commands, their order, overlap and timing (the replay, standalone and in process, with and without the harness); `fs.promises` calls between them; the clone overlap on its own; and the `runCommand` options the services pass (logged for test 1's children: no abort signal and no stdin, only timeouts and output limits). Task 2's `mock.module` contrast is not explained by this record: that rewrite was not committed, so whether it still awaited `expect(...).rejects` is not known, and at its rate the 0 in 400 runs was already only suggestive.

**Decisions.**

- **Where to run it?** (2026-11-13; done)
  - **Linux on Linux host B (recommended, done).**
    - Pros: a higher rate than macOS (task 1), so fewer runs a step.
    - Cons: `in-process.ts` had not been run there, and the macOS lost `exit` is checked only at the end (task 4).
  - **macOS on Mac A.**
    - Pros: the reduction is measured there.
    - Cons: about 1 run in 100 loses an event, so telling zero from the baseline needs about 500 runs (about 25 minutes) a step.
- **How to find the ingredient?** (2026-11-14)
  - **Trace what the process does around the losses, then test the strongest correlate (done).**
    - Pros: one traced batch located the loss at the clone and the `expect` after it; three runs of 100 then confirmed it.
    - Cons: the trace's own overhead raised the rate (18 of 60 runs), so the traced runs are not a baseline.
  - **Delete the test's service calls one at a time, as task 2 planned.**
    - Pros: each step a direct comparison.
    - Cons: the scans drive the lost children, so most deletions need a stand-in, and the clone-overlap script showed that rebuilding the services' command shape is not enough.
- **What does the committed reduction carry?**
  - **A `LOST_CHILD_NO_EXPECT` switch in `in-process.ts` and `--no-expect`, `--jobs` and `--hold` in `scratch.ts`, plus `nested-tick.ts` (recommended, done).**
    - Pros: the contrast and the standalone case are both one command; four jobs at a time cut 100 runs to about three minutes.
    - Cons: running four at a time and the shorter hold change the conditions from tasks 1 and 2, so their rates are compared within this task only.
  - **Only `nested-tick.ts`.**
    - Pros: smaller.
    - Cons: nothing would show that the same ingredient is what the real test hits.
- **Change this repository's tests?**
  - **No change here (recommended).**
    - Pros: `runCommand` no longer reads pipes (file capture) and the macOS reaper removes a zombie Bun never reports, so the product does not wait on a dropped event; `expect(...).resolves`/`.rejects` appears 7,364 times in 1,026 test files, so a rewrite is churn for a defect Bun can fix once.
    - Cons: a test that awaits `expect(promise)` while other children finish can still see a late event on macOS, as case 1537 did; that stays a flake-registry matter until Bun is fixed.
  - **Replace awaited `expect(promise)` matchers in tests that spawn children.**
    - Pros: removes the trigger from this repository's suites.
    - Cons: thousands of call sites, and other paths into `waitForPromise` would remain.

### 4. Run the standalone reproduction on macOS

**Problem.** Task 3 found the trigger and the standalone case on Linux only. The upstream report claims both platforms, and on macOS the expected symptom differs: Bun watches the process with `EV_ONESHOT`, so a skipped event should be a lost `exit` (a zombie never reaped), the symptom task 1 saw there.

**Context.** `scripts/lost-child-event/nested-tick.ts` needs only Bun and the probe, which already has a macOS path (`waitid` from `libSystem`, `/dev/fd`). On Linux it lost 91 of 3,000 children with `rejects` and none with `plain` (task 3).

**Investigation.** Planned as: run, from an isolated worktree on a macOS fleet node (Mac A, where tasks 1 and 2 ran; [Human-only work](../../README.md#human-only-work) counts a macOS node as somewhere an agent works on its own): `LOST_CHILD_PROBE_OUT=<abs path> LOST_CHILD_NESTED_MODE=<mode> LOST_CHILD_NESTED_ITERATIONS=1000 bun test ./scripts/lost-child-event/nested-tick.ts` for `rejects`, `resolves`, `sleep` and `plain`, and `rejects` with `LOST_CHILD_NESTED_OTHERS=0`. Record each mode's `SUMMARY` (children, `lostExit`, `lostClose`) and whether the lost children were zombies (`LOST_EXIT`). No real data directory, credentials or Docker are needed.

**Decisions.**

- **What if macOS loses nothing?**
  - **Record it and report the Linux case alone, citing task 1's macOS zombies as unexplained (recommended).**
    - Pros: honest; the Linux reproduction is already complete.
    - Cons: a weaker macOS claim.
  - **Raise the iteration count or load until it does.**
    - Pros: macOS rates were lower throughout.
    - Cons: open-ended, and CPU hogs on the user's command node need asking first.

**Result, 2026-11-15**, on Mac A (macOS 27.2, arm64, 18 cores, Bun 1.4.4), natively from this build's worktree, one `bun test` process per mode, one at a time, 1,000 iterations each, with `LOST_CHILD_PROBE_HOLD_MS=30000` so a late event would still be seen. Host load average was 18 to 26, all of it other builds; no CPU hogs. The probe records went to this build's git-ignored `output/` and were removed afterwards.

| Mode | Children | Lost `exit` | Lost `close` | Run took |
| --- | --- | --- | --- | --- |
| `rejects` | 3,000 | **8** | **1** | 32.0 s |
| `resolves` | 3,000 | **11** | 0 | 32.0 s |
| `sleep` (spawns nothing in the `expect`) | 2,000 | **16** | **4** | 32.5 s |
| `plain` (no `expect`) | 3,000 | 0 | 0 | 2.1 s |
| `rejects`, `LOST_CHILD_NESTED_OTHERS=0` | 2,000 | 0 | 0 | 2.1 s |

So macOS reproduces with nothing from this repository, and the controls rule out the spawning and the `expect` alone: a loss needs both the nested tick and a second child finishing beside it. Every lost child was the second child of its iteration (the first and the awaited one always settled, or the test would have hung). Each of the 35 lost `exit` events was a child that became a zombie 0 to 20 ms after spawn with its process group gone, and it was still an unreaped zombie when the 30 s hold ended (`neverClosed` held it with `zombie: true`): Bun never delivered its `exit`, which is the `EV_ONESHOT` process watch skipped by the nested tick, and the symptom task 1 saw on the pipe capture. The 5 lost `close` events read as on Linux: group gone, both output ends polling `IN|HUP`, streams flowing and empty with at least one not ended (`fdsAttributed` true for all five). The run times show the cost: a run with a loss waits out the full 30 s hold.

Two more `sleep` runs of 3,000 iterations (7 s hold) lost 23 `exit` and 8 `close`, and 19 and 8, of 6,000 children each, so the rate is about 0.5% of children on this host, against 3% (91 of 3,000 in `rejects`) on Linux host B.

**Canary, the same day.** Bun 1.4.5-canary.1+ed4363334, downloaded as the `canary` release's `bun-darwin-aarch64.zip` (checksum matched against the release's `SHASUMS256.txt`) into this build's git-ignored `output/`, never the toolchain, run directly and removed afterwards. All five modes above, 1,000 iterations each: 0 lost of 13,000 children. Interleaved with 1.4.4 in `sleep` mode, 3,000 iterations each, run back to back at load 16 to 20: 1.4.4 lost 31 and 27 of 6,000, the canary 0 and 0. No commit between `bun-v1.4.4` and `ed4363334` (171 commits) names the fix; the event-loop and spawn ownership refactors of 2026-11-13 to 2026-11-15 (#48866, #48885, #48893 and others) are the likely change, but that was not verified. The upstream duplicate search found [oven-sh/bun#33261](https://github.com/oven-sh/bun/issues/33261), open since 2026-07-02, which describes this mechanism and lists `expect().resolves`/`.rejects` as a trigger, so the [upstream report](../../upstream-issues/bun-nested-tick-loses-child-process-events.md) is now marked do not file until the 1.4.5 release is checked (task 5).

### 5. Re-run on the Bun 1.4.5 release

**Problem.** The canary loses nothing, but a canary is not a release, and the canary's fix has not been identified, so it could be accidental or reverted before 1.4.5.

**Context.** Task 4's canary run; [backend runtime](../../architecture/backend-runtime.md#one-shot-commands) has the reaper that removes a macOS zombie Bun never reports, and `runCommand` no longer waits on a pipe's `close`, so this repository's behaviour does not depend on the answer. The [upstream report](../../upstream-issues/bun-nested-tick-loses-child-process-events.md) waits on it.

**Investigation.** Not started: Bun 1.4.4 is the newest release on 2026-11-15. When 1.4.5 is out, run `nested-tick.ts` in `rejects`, `sleep` and `plain` modes (1,000 iterations, 30 s hold) on a throwaway install on Mac A and on Linux host B, or on the toolchain's Bun once the pin has moved.

**Decisions.**

- **What to do with the upstream report if 1.4.5 loses nothing?**
  - **Delete it and record the result here, then retire this to-do (recommended).**
    - Pros: nothing left to file; the [upstream-issues index](../../upstream-issues/0000-index.md) says a report may be deleted once the fix ships.
    - Cons: the macOS evidence is only in this to-do's history.
  - **Post the macOS result as a comment on #33261 anyway.**
    - Pros: gives Bun a regression case for the issue's planned assertion.
    - Cons: outward-facing work the user has to do, for a bug that is already fixed.

## Current state

Task 1 reproduced the loss on Linux (2026-11-11) and on macOS (2026-11-13), above. Task 2 is done: the faithful replay of test 1's commands loses nothing, and the smallest losing case, test 1 cut after its clone, is committed as `scripts/lost-child-event/in-process.ts` with `scratch.ts` to run it. Task 3 is done (2026-11-14): the trigger is an awaited `expect(promise).resolves` or `.rejects`, whose nested event-loop tick drops the rest of the outer tick's ready one-shot polls, and `scripts/lost-child-event/nested-tick.ts` reproduces it standalone on Linux. Task 4 is done (2026-11-15): macOS reproduces with `nested-tick.ts`, mostly as lost `exit` events, and Bun canary 1.4.5-canary.1+ed4363334 loses nothing. Task 5, the re-run on the Bun 1.4.5 release, is open and blocked on that release. The [upstream report](../../upstream-issues/bun-nested-tick-loses-child-process-events.md) is marked do not file: Bun's #33261 tracks the mechanism and the canary is fixed; task 5 decides whether it is ever posted. To-do 4260's task 6 reaper already removes a macOS zombie that Bun never reports, and `runCommand` no longer waits on a pipe's `close`, so this is about the upstream report, not about this repository's behaviour.

## Constraints and rationale

- Run on an isolated checkout or throwaway directory only; never against the real data directory.
- Do not put the pipe capture back into `runCommand` (`packages/protocol/src/node/command-capture.ts`) on any pushed branch. The reduction's own copy, `scripts/lost-child-event/pipe-runner.ts`, is imported by nothing in the product and is spliced only into a throwaway worktree, by `scratch.ts`.
- Do not add CPU hogs on the user's command node without asking.

## Assumptions and decisions

### Task 1: the Linux run was native on Linux host B, not in a 4-CPU container (2026-11-11)

Case 1537's Linux rows ran in an `oven/bun:1.4.4` container with `--cpus=4`. This run used the host directly: the session has no access to the host's Docker daemon, and the native run reproduced at once, so a container was not needed to show the loss. Its rate (47 in 100 runs) is therefore not directly comparable with 1537's (20 in 100).

### Task 1: the probe checks who holds the output before counting a loss (2026-11-11)

"No `close` 5 s after `exit`" also fits a descendant that legitimately keeps the output open. Each loss was therefore recorded with the process group's state, the holders of the child's socket ends and a zero-timeout `poll()` of this process's ends, and a control with a background `sleep` checks that such a case reads differently. All 47 losses read as an undelivered EOF.

### Task 1: the process is held up to 30 s after the last test (2026-11-11)

The 2026-11-06 hold was 7 s, long enough to report a loss but not to see whether its `close` ever came. A 30 s hold showed that 43 of 47 came only when the command's own timeout destroyed the streams, which separates a lost event from a slow one.

### Task 1: the macOS run used a worktree under this build's own `output/` (2026-11-13)

The scratch worktree was created under the build's git-ignored `output/agent-testing/` rather than the system temporary directory, so everything the run made stayed inside the build's own directory and was removed with it. It was never committed, and the pipe capture never reached a pushed branch.

### Task 1: no descendant-holder scan on macOS (2026-11-13)

macOS has no `/proc`, and every way to list another process's descriptors (`lsof`, `proc_pidinfo` across processes) either starts a process or reads other processes' state. The macOS symptom is a lost `exit`, which `waitid(WNOWAIT)` settles on its own, and for a lost `close` the group check (`kill(-pid, 0)` answering `ESRCH`) already shows no descendant is left to hold the output. So the scan was dropped there, and the `sleep 7` control checks the group check tells the cases apart.

### Task 2: replay the recorded schedule before deleting services (2026-11-13)

Deleting services one at a time from test 1 needs a stand-in for each, and at macOS's rate (8 runs in 100 with a loss) each step costs 100 runs. Replaying the exact recorded spawn schedule answers the larger question first, whether the commands alone are enough, at the cost of three runs. The first three replays did not answer it (next subsection), so the choice stands and the replay is still the next step.

### Task 2: the first replays were not the recorded workload (2026-11-13)

Review found that the replay rebuilt only the directory layout: no file writes, no commit identity, recorded commit ids passed to a fresh repository, and no exit status checked, so failed Git commands counted as a replayed workload. It also found that `--abort` could kill the pattern's own fixture. Options:

- **Make the recording and replay faithful, and mark the old rows void (chosen).**
  - Pros: the replay is still the cheapest way to tell commands from services; the record says plainly which rows count.
  - Cons: the in-test replays need the scratch pipe capture again, so they cannot be redone in the same change.
- **Remove replay mode and its claims.**
  - Pros: smaller.
  - Cons: throws away the cheapest next step.

The probe records outcomes, revisions, identity, dependencies and writes only when `LOST_CHILD_PROBE_SCHEDULE` is set; recording a revision adds a `data` listener to the child's stdout, so recording runs are kept apart from measuring runs. Revisions are mapped by the command that printed them rather than by forcing identical commit ids (fixed dates and identity), which would have depended on every byte of every write matching. A schedule from before the change is refused rather than replayed, since it cannot be made faithful.

### Task 2: the scripts are committed, the pipe capture is not (2026-11-13)

4260 kept its probe in the to-do's text. The probe now has a macOS and a Linux path, a preload and two reduction modes, which is more than a to-do should carry, and the upstream report needs a file to attach. They live in `scripts/lost-child-event/`, run nothing at build or test time, and never touch `runCommand`. The pipe capture itself stayed out of the repository then; the rework below changed that for the reduction only.

### Task 2: the reduction carries its own pipe runner (2026-11-13, rework)

The verification of this to-do asked for a committed reduction, and the only case that loses events needs the pipe capture. So the runner is committed as `pipe-runner.ts`, and `scratch.ts` splices it into a throwaway worktree's `command-capture.ts` (task 2's last decision has the options). The constraint above was narrowed from "the pipe capture" to "the pipe capture in `runCommand`", which is what it protects: no branch's `runCommand` goes back to pipes.

### Task 2: the watch host is stubbed in the reduction (2026-11-13, rework)

Test 1 lost events at the same rate with the watch host stubbed (7 in 100 runs against 8), and the stub keeps FSEvents, which is unreliable on the shared host (to-do 7551), out of the case. `in-process.ts` therefore stubs it with `mock.module`, which affects only the watch host, not the capture.

### Task 2: task 3 was added for the in-process ingredient (2026-11-13, rework)

The reduction ends in this repository's backend, so it is not yet a report Bun's maintainers can run. Finding the ingredient is agent work with a concrete next step, so it is a new task here rather than a manual item.

### Task 2: a replay refuses a schedule with a write it cannot make (2026-11-13, review)

Review found that a write recorded without its content (over 64 KiB) was counted as skipped while the replay still exited 0 when every command's exit status matched, so a replay could report itself faithful for a different repository. Options:

- **Refuse such a schedule before running anything (chosen).**
  - Pros: an incomplete schedule can never produce replay evidence; nothing runs, so there is nothing to tell apart afterwards.
  - Cons: a test whose writes are too large to record cannot be replayed until the bound is raised.
- **Run it and exit 1 at the end.**
  - Pros: the run's timings are still printed.
  - Cons: the run is not the recorded workload, so its counts mean nothing, yet they are printed as if they did.

`probe.ts` now marks such a write `skipped` (`too-large`, `unsupported-content`, or `unsupported-target` for a write through a descriptor, which it used to drop without a trace), and `replay` throws `IncompleteScheduleError` for it, or for a write outside the recorded test's directories, naming entry indexes only. `tests/unit/lost-child-event-scripts.test.ts` pins this with a fake runner, which spawns nothing. Test 1's three recordings in the rework hold 7 writes, all from the harness and the test under the recorded root and each a few bytes; their replay summaries were not kept, so whether any was counted as skipped then is not recorded. The replay rows above stand on their 0 mismatches; a re-recording would now be refused if a write had been skipped.

### Task 1: the probe attributes only pipes and sockets to a child (2026-11-13, review)

Review found that `track()` took every descriptor that appeared across the spawn as the child's stdio. On macOS, `openFds()`'s own listing holds a directory descriptor that appears in what it reads and is closed when it returns (checked: `/dev/fd` lists it, `fstat` then fails), so a spawn that reused that number hid one of the child's ends from the diff, and a later listing's own descriptor could pass for one; on Linux a pidfd would count too. Bun's `node:child_process` exposes no descriptor on the child's streams (`_handle` and `fd` are absent, checked on Bun 1.4.4), so reading them from the handles, the review's first suggestion, is not possible. Instead `openFds()` keeps only descriptors still open after the listing, `stdioFdsSince()` keeps only pipes and sockets, and a `LOST_CLOSE` record carries `fdsAttributed`, false when the count is not the child's number of piped streams. The `sleep 7` control still reads as before, with three attributed ends (`stdin` already closed polls `NVAL`, the output ends `none`). The macOS and Linux loss records above were taken with the old diff: an end recorded there as polling `IN|HUP` was an open, readable descriptor at EOF, but that it was the child's stdout end, rather than another descriptor opened at the same moment, is not proven for those records.

### Task 3: runs four at a time with a 7 s hold (2026-11-14)

At one run at a time with the 30 s hold, a run with a loss takes over 30 s, so 100 runs took most of an hour. Four processes at a time with the hold cut to 7 s (`scratch.ts --jobs=4 --hold=7000`) still record every loss, since the probe records one 5 s after it happens, and took about three minutes per 100 runs. They no longer show whether a late event ever came, which task 1 already settled. The rate rose from 3 of 20 runs one at a time to between 9 and 37 of 100 at four, with host load: comparisons are made only between rows run the same way, beside each other.

### Task 3: the probe reads epoll state and stream state at a lost `close` (2026-11-14)

The poll result says the kernel reports EOF, but not whether Bun's registration is armed or whether the JS side is waiting. `epollState` reads `/proc/self/fdinfo/<epoll fd>`, which starts no process and changes nothing, and `streamState` reads the streams' public fields without touching them. Both run only when a loss is recorded, never per child, so they cannot change the rate being measured. The fdinfo parsing is a pure function, `parseEpollRegistrations`, pinned in `tests/unit/lost-child-event-scripts.test.ts` with a listing taken on Linux host B.

### Task 3: the trace was a scratch preload, not committed (2026-11-14)

The tracing preload wrapped every `fs` and `fs.promises` function, `Database.prototype` statements and `setTimeout` to log names and times only, never arguments or contents. It raised the rate about threefold, so it is a locating tool, not a measurement, and the finding it pointed to is now pinned by the committed `--no-expect` contrast and `nested-tick.ts`, which need no trace. It was kept out of the repository with the scratch clone-overlap script for the same reason.

### Task 3: Bun's source was read, not run (2026-11-14)

The mechanism is quoted from Bun 1.4.4's `src/spawn/process.rs`, `src/io/PipeReader.rs` and `src/runtime/webcore/FileReader.rs`, fetched read-only from the `bun-v1.4.4` tag into this build's git-ignored `output/` and removed afterwards. Nothing from them was built or executed. The claim rests on the measurements; the source explains them and predicts the macOS symptom, which task 4 checks.

### Task 3: task 4 added rather than retiring the to-do (2026-11-14)

Task 3 is complete for Linux. The macOS run is agent work on another host with a concrete command, and its answer changes the upstream report's macOS claim, so it is a task here rather than a manual item. Filing the report stays the manual-test checklist's item, now pointing at `nested-tick.ts`; since 2026-11-14 the report itself is [`docs/upstream-issues/bun-nested-tick-loses-child-process-events.md`](../../upstream-issues/bun-nested-tick-loses-child-process-events.md).

### Task 4: the macOS run is agent work, not a checklist item (2026-11-14, review)

Review read task 4's "needs a macOS host" as a real-hardware check, which
belongs in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md),
and asked for a checklist item or the to-do's retirement. Options:

- **Keep task 4 here, worded as agent work on a fleet macOS node (chosen).**
  - Pros: matches [Human-only work](../../README.md#human-only-work), which
    defines human-only work as what an agent cannot finish in an isolated
    worktree "on a headless Linux node … or a macOS node"; tasks 1 and 2 ran
    their macOS halves on Mac A as agent work; the run needs no
    person, login, real data or outside hardware.
  - Cons: an agent has to be placed on a macOS node to pick it up.
- **Move it to the checklist and retire 6900.**
  - Pros: no open to-do waits on a particular host.
  - Cons: puts agent work in the list of what only the user can do, which
    the checklist exists to keep out, and drops the to-do the checklist's
    report item records its results in.

The task's wording now names the worktree and the fleet node instead of "a
macOS host", so it no longer reads as a hardware gate. The checklist's
upstream-report item already says what to cite with and without task 4's
result, so filing does not wait on it.

### Task 3: `scratch.ts` drains its runs before removing the worktree (2026-11-14, review)

Review found that with `--jobs` above 1 a failed spawn or record write
rejected the run loop at once, so the `finally` removed the shared worktree
while other `bun test` children were still using it. The pool is now
`scripts/lost-child-event/pool.ts`: after a failure it starts no further run,
waits for every started run to end, then rethrows the first failure.
`tests/unit/lost-child-event-scripts.test.ts` pins both halves with fake
tasks, which spawn nothing. Killing the other children instead would end the
driver sooner but would cut their records short; waiting costs at most one
run's length.

### Task 4: a 30 s hold, one mode at a time (2026-11-15)

Task 3 ran four processes at a time with a 7 s hold. On macOS the question was whether a dropped `exit` is ever delivered late, which a 7 s hold cannot answer, so each mode ran alone with a 30 s hold. The five runs took under three minutes in total, so speed did not matter. The two extra `sleep` runs used a 7 s hold, because they only compare rates with the canary.

### Task 4: the canary was checked here, not left to the upstream report (2026-11-15)

The upstream report's checklist asked for a canary run. Done on the same host straight after task 4, it showed the canary loses nothing, which changes what the report should be: a new issue would be a duplicate of #33261 about a bug the canary no longer has. So the report was marked do not file, and task 5 was added rather than retiring this to-do, because the [upstream-issues index](../../upstream-issues/0000-index.md) leaves acting on an upstream fix to the source to-do, and a canary is not a release. Options:

- **Add task 5, blocked on the 1.4.5 release (chosen).**
  - Pros: the to-do that holds the evidence also holds the last check; the report has an owner.
  - Cons: the to-do stays open for a check of a few minutes.
- **Retire this to-do and leave the check to the next Bun pin bump.**
  - Pros: one fewer open to-do.
  - Cons: [upgrade-agents.md](../../development/upgrade-agents.md) has no step for this case, so the report would have no owner.

### Task 2: the reduction started on Linux before the macOS half of task 1 (2026-11-11)

Task 2 depended on task 1 for a reproduction to reduce from. The Linux half gives one, so the first two reduction steps were taken there rather than waiting for a macOS host.

## Related

- To-do 4260 (retired 2026-11-10): the defect and the draft upstream report, in `git show 53340356c:docs/todo/cross-cutting/4260-bun-loses-child-process-events.md`; the reaper is in [backend runtime](../../architecture/backend-runtime.md#one-shot-commands), and the ready-to-paste report is [`docs/upstream-issues/bun-nested-tick-loses-child-process-events.md`](../../upstream-issues/bun-nested-tick-loses-child-process-events.md) (since 2026-11-14), which the user files through the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)'s "File the upstream reports" item. Canary 1.4.5-canary.1+ed4363334 did not reproduce on 2026-11-15 (task 4), so it is marked do not file; record an issue or comment URL in that file and here if one is ever posted
- [oven-sh/bun#33261](https://github.com/oven-sh/bun/issues/33261): Bun's open tracking issue for event-loop re-entry from a dispatch callback, the mechanism found in task 3
- [Flake case 1537](../../tests/flaky-tests/environments-and-containers/1537-diff-base-override-scan-timeout.md)
- `scripts/lost-child-event/`: the strict probe and its `bun test` preload; the standalone reproduction (`nested-tick.ts`, task 3); the standalone reductions that do not reproduce (`reduction.ts`: `pattern`, `replay`, `--block`, `--fs`); the in-process reduction (`in-process.ts`, with its `LOST_CHILD_NO_EXPECT` contrast) with its pipe runner (`pipe-runner.ts`) and driver (`scratch.ts`, whose run pool is `pool.ts`)
- Bun 1.4.4's own account of the re-entry: the comment above `PROCESS_POLL_ONE_SHOT` in `src/spawn/process.rs` at the `bun-v1.4.4` tag of <https://github.com/oven-sh/bun>

## Replaces

Task 2's recommended next step in to-do 4260, moved here on 2026-11-06.
