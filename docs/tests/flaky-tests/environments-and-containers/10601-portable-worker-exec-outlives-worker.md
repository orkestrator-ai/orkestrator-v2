# Portable worker helper recovery: an exec outlives the worker it asked

- **ID:** 10601
- **Status:** resolved
- **Test:** `ork-worker works against a fake engine under dash: helper-recovery`
- **File:** `tests/unit/portable-worker-helper.integration.test.ts`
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

  The limit of `answer_prompt` was not reproduced.
- **Stress:** Linux arm64, 18 cores, `sh` is dash. All 30 cases under dash of the
  five files, each file on a core of its own with busy loops:
  `bun scripts/test-under-contention.ts --core <n> --burners <k> -- bun test
  ./tests/unit/portable-worker<...>.integration.test.ts --parallel=1 -t "under dash"`
  (without `-t` for `portable-worker.integration.test.ts`, whose cases use `sh`).
  Six and fourteen busy loops ran at the same time, on ten cores, beside other
  work on the host (load average up to 121). No case failed or was stopped.
  `helper-recovery` alone then passed 21 of 21 with six busy loops, in 15 to
  17 s.

  | Case under dash | Quiet | 6 busy loops | 14 busy loops |
  | --- | --- | --- | --- |
  | `helper-recovery` | 2.9 s | 33.2 s | 50.3 s |
  | `helper` | 3.1 s | 25.4 s | 46.4 s |
  | `helper-requests` | 7.1 s | 20.2 s | 29.8 s |
  | `helper-failures` | 3.4 s | 18.6 s | 27.0 s |
  | `helper-releases` | 4.5 s | 50.3 s | 57.0 s |
  | `helper-interruptions-before-restart` | 7.3 s | 60.1 s | 95.4 s |
  | `helper-interruptions-before-host` | 5.7 s | 52.6 s | 79.7 s |
  | `helper-interruptions-after-restart` | 3.4 s | 36.5 s | 42.3 s |
  | `helper-interruptions-after-host` | 3.3 s | 22.4 s | 39.0 s |
  | `interruptions-before-updates` | 5.6 s | 63.9 s | 102.7 s |
  | `interruptions-before-rest` | 2.8 s | 32.1 s | 55.7 s |
  | `interruptions-after-updates` | 3.1 s | 33.9 s | 44.1 s |
  | `interruptions-after-rest` | 1.7 s | 22.6 s | 25.9 s |
  | `setup` | 2.8 s | 19.4 s | 41.3 s |
  | `setup-relaxed` | 2.4 s | 23.4 s | 37.8 s |
  | `setup-options` | 2.1 s | 16.4 s | 21.1 s |
  | `updates` | 3.2 s | 27.9 s | 46.4 s |
  | `update-channels` | 2.5 s | 27.1 s | 39.0 s |
  | `rollbacks` | 1.6 s | 27.2 s | 30.3 s |
  | `failures` | 1.1 s | 15.6 s | 19.8 s |
  | the ten of `portable-worker-stopping`, longest | 11.5 s | 15.2 s | 16.0 s |

  These times are from before the review of this change, which added the lines
  about progress and the names in a failure, and lengthened the slow progress in
  the checks of `portable-worker-stopping` from 4 to 16 seconds.
  The cases under bash passed on a quiet host and were not run under load.
  ShellCheck is not installed on that host, so its case was skipped. Not run on
  macOS.
