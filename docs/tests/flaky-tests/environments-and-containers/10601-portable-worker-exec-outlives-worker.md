# Portable worker helper recovery: an exec outlives the worker it asked

- **ID:** 10601
- **Status:** resolved
- **Test:** `ork-worker works against a fake engine under dash: helper-recovery`
- **File:** `tests/unit/portable-worker-helper-dash.integration.test.ts`, until
  2027-01-02 `tests/unit/portable-worker-helper.integration.test.ts`
  (`tests/unit/portable-worker/helper-recovery-checks.sh`)

## Observation (2026-12-28)

GitHub Actions run 52365369951 on `main` at `536a1a2e9`, job
`Tests (root-bridges)`. The case failed after 49,831 ms with exit code 1. No
limit stopped it. The group's counts were 188 pass and 1 fail across 10 files.
The file passed when rerun alone (47.2 s).

The failing step was the last one, `a helper that would not work does not take
over`: `FAILED: waited for: reported one succeeded`. The helper had reported
`failed`, `The new worker did not start. Restored the previous worker.`, so the
45 s of `await` passed without the state it waited for. That line came before
about 430 kB of the calls that the helper repeats while it waits, so the end of
the output did not show it.

This is not a recurrence of
[10506](10506-portable-worker-interruptions-timeout.md): nothing ran out of time
for lack of CPU. Its fix is in the base of this run.

## Resolution (2026-12-28)

- **Root cause:** a race in the fake engine, `tests/unit/portable-worker/docker`,
  not in `ork-worker`. During an update the helper keeps asking the worker how
  it goes, with `docker exec ... worker-helper`. Docker ends such a process when
  its container stops, and gives each start an empty `/dev/shm`. The fake let it
  live on, and kept that memory in one directory for all workers, `runtime`. An
  exec that a busy machine delayed ran `mkdir -p runtime/helper` between the
  `rm -rf runtime` and the `mkdir runtime` of the next worker's start. That
  `mkdir` failed with `cannot create directory 'runtime': File exists`, and with
  it `docker run`. The helper then rightly restored the previous worker.
- **Fix:** in `tests/unit/portable-worker/` and its tests only.
  - Each start of the fake worker gets a directory of its own, and an exec keeps
    the one of the worker it asked. A worker that does not run refuses the exec.
    `helper-recovery` has a new check that holds an exec open over an update.
  - The same kind of assumption, that the check or the helper is fast enough,
    was in six other places. Each now waits for the state that it needs:
    - `slowcall` held a call for half a second, in which the check had to look.
      It now holds the call until the check has looked.
    - An update is reported as ready while its step still holds the lock. Two
      checks went on to run `ork-worker` on the host, which then refused.
      `await_ready` also waits for the lock.
    - `with_helper` returned once the helper's container ran, before the helper
      had cleared old locks in its own name. It now waits for its first report.
    - The checks of rapid requests and of the wait between updates had to be done
      within 30 and 60 real seconds. The fixture's clock now stands still between
      two calls of `set_clock`.
    - The helper gives up on a lock of the host after 60 short waits, about a
      second in the fixture. The check of that lock now uses longer ones.
    - The terminal of `answer_prompt` closed after 100 tries. It now stays open
      until the command has ended, for at most 45 s.
  - `await` gives up after 45 s without progress of the helper, not 45 s after
    its start. While there is progress it says so every five seconds, also from
    the interruption runs, whose output goes to files. So the limit of 60 silent
    seconds does not stop a slow check. No limit in `checks.ts` changed.
  - A failed check ends with the step that failed. The calls that a waiting
    helper repeats are shown once, with their number. A command that fails under
    `set -e` no longer ends a check without a word: `must` names the `ork-worker`
    command, each worker that is set up has a number, and an interruption run
    names its round and shows its own output and calls.
- **Reproduced:** yes, with delays, in copies of the scripts under dash. Load
  alone did not: 60 runs of `helper-recovery` on one core with six busy loops
  all passed, as did 130 runs of the failing step on two or three cores with
  two to eight. With the exec delayed by 0.05 s before its `mkdir`, the old
  scripts failed 1 of 10 times with the recorded message and the `mkdir` error
  above. With 0.1 s more between the `rm` and the `mkdir` of the start they
  failed at once, and the new ones passed 6 of 6. The others, old and new:

  | Delay | Old scripts | New scripts |
  | --- | --- | --- |
  | 1 s before the check looks at the held call | 3 of 3 failed: `missing  running  in c.ork-worker` | 3 of 3 passed |
  | 0.6 s between the report `ready` and the end of its step, `helper-releases` and `helper-failures` | 6 of 6 failed, without a message | 6 of 6 passed |
  | 0.2 s at the start of the helper, 0.5 s before the call from outside | 2 of 2 failed: `a helper killed before a call from outside still runs` | 2 of 2 passed |
  | 31 s before the rapid requests | failed: `unexpected pull  in calls` | passed |
  | 61 s before the request after an update | failed: `backoff: ... Try again in 3 min` | passed |
  | 3 s before the host's lock is removed | 3 of 3 failed: `waited for: reported one ready` | 3 of 3 passed |

- **Reproduced again, with repeats:** the two delays of the recorded failure (0.05 s
  and 0.1 s) in copies of the scripts under dash. At `536a1a2e9`, 4 of 10 runs of
  `helper-recovery` failed with `waited for: reported one succeeded`. At
  `ab37e9987`, 12 of 12 passed.
- **Stress:** commit `ab37e9987`, on Linux arm64 with 18 cores, where `sh` is dash.
  Each run was pinned to a core of its own together with its busy loops, at most
  five runs at a time (load average 50 to 93):
  `bun scripts/test-under-contention.ts --core <n> --burners <k> -- bun test
  ./tests/unit/portable-worker<...>.integration.test.ts --parallel=1 -t "under <shell>"`
  (without `-t` for `portable-worker.integration.test.ts`, whose cases use `sh`).
  Every combination ran twice, and `helper-recovery` under dash with 14 busy loops
  ten more times, in 30.6 to 33.9 s. No case failed, was skipped or was stopped by a
  limit. The longest time of each check; the limit is 150 s:

  | Check | dash, 6 loops | dash, 14 loops | bash, 6 loops | bash, 14 loops |
  | --- | --- | --- | --- | --- |
  | `helper-recovery` | 15.6 s | 33.1 s | 25.9 s | 52.1 s |
  | `helper` | 11.3 s | 24.4 s | 20.4 s | 46.0 s |
  | `helper-requests` | 11.7 s | 19.3 s | 15.7 s | 26.2 s |
  | `helper-failures` | 9.4 s | 18.7 s | 16.0 s | 27.3 s |
  | `helper-releases` | 25.1 s | 56.7 s | 42.9 s | 83.2 s |
  | `helper-interruptions-before-restart` | 32.7 s | 65.4 s | 48.3 s | 92.9 s |
  | `helper-interruptions-before-host` | 31.6 s | 60.0 s | 48.9 s | 93.9 s |
  | `helper-interruptions-after-restart` | 22.1 s | 41.0 s | 32.4 s | 60.4 s |
  | `helper-interruptions-after-host` | 20.1 s | 37.2 s | 31.3 s | 59.9 s |
  | `interruptions-before-updates` | 30.5 s | 59.1 s | 54.6 s | 113.9 s |
  | `interruptions-before-rest` | 19.1 s | 37.5 s | 36.3 s | 71.6 s |
  | `interruptions-after-updates` | 19.6 s | 42.3 s | 40.9 s | 79.4 s |
  | `interruptions-after-rest` | 11.9 s | 26.8 s | 25.6 s | 46.5 s |
  | `setup` | 9.9 s | 29.1 s | — | — |
  | `setup-relaxed` | 9.7 s | 21.4 s | — | — |
  | `setup-options` | 7.6 s | 16.1 s | — | — |
  | `updates` | 14.2 s | 29.5 s | — | — |
  | `update-channels` | 19.4 s | 38.9 s | — | — |
  | `rollbacks` | 14.4 s | 30.3 s | — | — |
  | `failures` | 10.4 s | 20.0 s | — | — |
  | the checks of `portable-worker-stopping` | 21.0 s | 22.4 s | 21.2 s | 23.1 s |

  The longest silence of a check that runs to its end was 14.9 s, of `helper` under
  bash. The limit is 60 s. `interruptions-before-updates` under bash is the one
  closest to a limit: with 14 busy loops it took 109 to 129 s in the runs at this
  commit and the three before it, of 150 s.
- **The terminal of `answer_prompt`:** its 45 s do not follow progress, and were left
  so. The longest of the 25 commands that it waits for took 0.1 s on a quiet host,
  0.6 s with six busy loops and 1.4 s with 14, in two runs each at `cc4621336`. A
  check as slow as the 45 s need would long have reached its own 150 s. With the
  bound at 0 s and each command 3 s longer, `setup`, `setup-relaxed` and `updates`
  still passed on Linux. Not measured on macOS, whose `script` handles the end of its
  input in another way.
- **ShellCheck under load:** its case had the default limit of 60 s. It takes 11 s of
  CPU time, 45 s with six busy loops and 87 to 91 s with 14, and was stopped at 60 s
  in 5 of 5 runs with 14. It now has the 180 s of the other cases in its file.
