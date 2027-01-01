# The unattended deletion outlasts the test's ten seconds on a busy disk

- **ID:** 11140
- **Status:** resolved
- **Date observed:** 2027-01-01
- **Test:** `an unattended deletion survives lost acknowledgement, switching away, last-window quit, reload and service restart`
- **File:** `apps/desktop/tests/service-backend.integration.test.ts`

## Observation

- **Command:** `mise run test:files -- <13 files>` in a build pipeline's Test
  step, on a shared Linux host; the two desktop files ran with `--parallel=2`.
  Base `bb403120e`.
- **Failure:** the environment was still there ten seconds after its deletion
  was released, in the deletion step `records`. The case took 31.6 s, over its
  own limit of 30 s. In the same command, single SQLite transactions took 3 to
  4.4 s, nearly all of it in the commit.
- **Alone:** the file passed 7 of 7 in 2.8 s, at a load average of 25.9.

## Resolution (2027-01-01)

- **Root cause:** in the test. It gave a deletion that does real Git and SQLite
  work ten seconds by the clock, and the whole case thirty. A deletion makes
  several commits, so a few slow ones used that up while it was still working.
- **Fix:** the test waits for the deletion itself to return, and then for the
  operation's state and the new address, without limits of their own. Only the
  case's limit bounds them, now 120 s. What it asserts is the same.
- **Reproduced:** no. The cause is read from the recorded deletion step and the
  commit times of the failed run; no slow disk was simulated.
- **Stress:** not run.
