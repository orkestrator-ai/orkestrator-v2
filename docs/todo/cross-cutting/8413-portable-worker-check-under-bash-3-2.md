# The portable worker check fails under the system Bash of macOS

## Task analysis

Analysed 2026-12-31 against `main` at `e8955630f`. Found by the Test step of a build that changes no portable worker code.

### Tasks

1. **Tell a subshell from its owner without `BASHPID`**. Status: open.

### 1. Tell a subshell from its owner without `BASHPID`

**Problem.** `a subshell under bash that runs the EXIT trap of check.sh leaves everything as it is` in `tests/unit/portable-worker-stopping.integration.test.ts` fails every time when the `bash` first on `PATH` is Bash 3.2, the system Bash of macOS. `mise run test:slow` then fails there, whatever the change under test does.

**Context.** `finish` in `tests/unit/portable-worker/check.sh` compares `BASHPID` with the value noted at the start, so that a subshell that runs the inherited EXIT trap does nothing. #3059 added this for flake [10602](../../tests/flaky-tests/environments-and-containers/10602-portable-worker-endless-output.md).

**Investigation.** Bash 3.2 has no `BASHPID`. Both sides are then empty, the guard sees no difference, and the subshell removes the fixture. The comment in `check.sh` expects this only of dash, which does not have the fault. Reproduced on macOS on 2026-12-31 by running `bash --posix tests/unit/portable-worker/check.sh inherited bash` with each Bash first on `PATH`: 3.2.57 fails with `FAILED: a subshell cleaned up`, and 5.3.20 passes. Whether a signal can make Bash 3.2 run an inherited trap by itself was not tested; the test calls `finish` in a subshell directly.

**Decisions.**

- **How should `finish` recognise its owner?**
  - **Compare the PID that a child reports as its parent, `$(exec sh -c 'echo "$PPID"')`, as `stop_group` already does (recommended).**
    - Pros: works in every shell. A small probe told a subshell from its owner under Bash 3.2, Bash 5.3 and dash.
    - Cons: starts a process at the beginning of the clean-up, which can itself fail on a host out of processes; an empty answer needs a safe default.
  - **Skip the case where `BASHPID` is missing.**
    - Pros: smallest change.
    - Cons: leaves the check without its guard on the shell that most Macs have.

## Needs verification

- On macOS, run the test file once with Bash 3.2 and once with a current Bash first on `PATH`.

## Related

- [Flake 10602](../../tests/flaky-tests/environments-and-containers/10602-portable-worker-endless-output.md)
