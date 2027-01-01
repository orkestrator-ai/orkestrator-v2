# Portable worker stopping check: output without end uses up the memory

- **ID:** 10602
- **Status:** open
- **Test:** `a check under bash waits for a helper that makes progress, and ends with the step that failed`
- **File:** `tests/unit/portable-worker-stopping.integration.test.ts`

## Observation (2026-12-28)

GitHub Actions run 52376153429 on #3059 at `cc4621336`, job `Tests (root-bridges)`.
The case failed after 157,960 ms. The part `beside-stalled`, which must be stopped
after three silent seconds, gave `RangeError: Out of memory` where
`FAILED: stopped by a signal` was expected. The group's counts were 189 pass and 2
fail across 10 files; the other failure was a ShellCheck finding. The file passed
when rerun alone (98.1 s).

## Resolution (2026-12-28)

- **The error** came from the test, not from a runner short of memory. `runCheck` in
  `tests/unit/portable-worker/checks.ts` kept everything that a check wrote in one
  string. With a check that prints without end, the old code gives exactly this
  error, on a host with 40 GB free. Normally `beside-stalled` writes 124 bytes and
  ends within five seconds.
- **What printed without end** is inferred, not observed: the output was lost with
  the error. Two faults of bash fit, and the runner has both, with bash 5.3.9:
  - A subshell that a signal hits before it has cleared the EXIT trap that it
    inherited runs it ([patch 12](https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-012)).
    In `check.sh` that is the whole clean-up, and a stop signals the whole group.
  - A subshell with an EXIT trap that calls `wait`, as that clean-up does, can loop
    for processes that are not its children
    ([patch 10](https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-010)).
- **Fix:** in `tests/unit/portable-worker/` only.
  - `finish` in `check.sh` does nothing in another process than the one that set it.
  - Of the output of a check, the tests keep the first million characters and up to
    two million of the end, and say how much they left out.
  - A check that has not ended 25 s after it was stopped is killed with its process
    group, and the failure says so. Before, nothing ended a shell that hung in its
    clean-up.
- **Reproduced:** the parts, not the whole. In a small script under bash 5.2.37, 239
  inherited traps ran in 1,345 stops. The failed case itself passed 36 of 36 times
  on that host, and `beside-stalled` ended rightly in 249 more stops, so bash 5.2
  does not show the loop. bash 5.3 was not available there.
- **Tests:** `a subshell under bash that runs the EXIT trap of check.sh leaves
  everything as it is` fails with the old clean-up. Two more cover a check that
  prints without end and cannot be stopped, and the shortened output. In CI, with
  bash 5.3.9, the job passed at `b993c41f7` and `ab37e9987`.

## Follow-up: the guard under Bash 3.2 (2026-12-31)

From to-do 8413 (retired;
`git show fadb1cdfaa:docs/todo/cross-cutting/8413-portable-worker-check-under-bash-3-2.md`).

- **Symptom:** `a subshell under bash that runs the EXIT trap of check.sh leaves
  everything as it is` failed every time, with `FAILED: a subshell cleaned up`, where
  the first `bash` on `PATH` was Bash 3.2, the system Bash of macOS. It passed under
  Bash 5.3.
- **Cause:** the guard that the fix above added to `finish` compared `BASHPID` with
  the value noted at the start. Bash 3.2 has no `BASHPID`, so both sides were empty
  and the subshell removed the fixture.
- **Fix:** `finish` compares the PID that a child reports as its parent with `$$`,
  which names the owner also in a subshell. It ignores signals before it asks, so that
  a stop cannot cut the answer off. Without an answer nothing is cleaned up, and the
  check fails with `cannot tell a subshell from its owner`. When a test started the
  check, its watcher then stops and removes what is left. The watcher takes its own
  PID from a file that the check writes when it starts it, and asks a child only
  without that file. Until it knows its PID it kills no single process: it would kill
  itself before the clean-up.
- **Tests:** the subshell test now runs under dash too, and `a check under ... that
  cannot tell a subshell from its owner fails and says so` covers the missing answer:
  the child that has to tell is killed, for the check and for its watcher, which still
  has to stop a helper.
- **Runs:** on macOS the whole file passed with Bash 3.2.57 and with Bash 5.3.20 first
  on `PATH`, each time also with dash. Without the guard, both tests failed under all
  three. That was before the watcher had its file, when the second test only left the
  answer empty, and only in the check.
- **Not tested:** whether a signal can make Bash 3.2 run an inherited trap by itself.
  The tests call `finish` in a subshell directly. Nor a watcher that has neither the
  file nor an answer, which takes a check that is killed right after it started it.

## Follow-up: the check without end was stopped too early (2026-12-31)

- **Symptom:** `a check under bash that prints without end and does not stop is killed,
  and says so` failed after 3.8 s on macOS with Bash 3.2 first on `PATH`, at a load
  average above 100. The check ended with `after "its start": FAILED: stopped by a
  signal` instead of being killed. It passed minutes earlier with Bash 5.3.
- **Cause:** the test stopped the check three seconds after it started it, and that
  included building the fixture. On that host this took longer, so the stop came before
  the check ignored signals, and it ended as any other check does. The time limit does
  not depend on the shell.
- **Fix:** the test's limit counts from the first line that the check prints
  (`talking` in `checks.ts`). By then the check ignores signals. The start still has the
  60 silent seconds that every check has.
- **Runs:** on the same busy host, the case passed once with Bash 3.2 and once with dash.

## Recurrence, reopened (2026-12-31, macOS)

macOS arm64, 18 cores, base `d2a95f4b3`, branch commit `c3dd4911d`, which does not
touch the test or its scripts. A pipeline's Test step ran `mise run test:slow`
three times, and this case failed in the third after 17,580 ms, with a load average
of 66 just after the run. It is not the endless output above: the part `beside`
printed one round and was then stopped as silent
(`FAILED: stopped by a signal, such as at the time limit`). This test allows it
12 s of silence. The runner's rerun of the file alone ended after 52.4 s without a
verdict, because the time for reruns was up. Load is the likely cause; it was not
reproduced. Nothing in the test changed.
