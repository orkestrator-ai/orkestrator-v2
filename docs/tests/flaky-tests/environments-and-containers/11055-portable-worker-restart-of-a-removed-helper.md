# Portable worker interruptions: a restart of a helper that the other one removed

- **ID:** 11055
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `ork-worker works against a fake engine under bash: helper-interruptions-after-restart`
- **File:** `tests/unit/portable-worker-helper-interruptions.integration.test.ts`
  (`tests/unit/portable-worker/helper-interruption-checks.sh`)
- **Command:** the slow tier in a pipeline's Test step, beside other suites on a busy
  16-core x64 Linux machine. Branch commit `354ab2ef5`, base `45a9b88dc`. The branch
  had not changed `tests/unit/portable-worker/`.
- **Failure:** after 69.9 s, `FAILED: a command exited 1 after call 22, after: ended
  <group> (in helper-after-restart-1)`.
- **Evidence:** the calls of that round end with `restart-policy beef0`,
  `crash beef1`, `rm -f beef1`, `restart-policy beef1`.
- **Isolated rerun:** the file passed alone (43.9 s).

## Resolution (2026-12-31)

- **Root cause:** a race in the check, not in `ork-worker`. After the kill, the round
  restarted the two helpers one after the other. The first, `beef0`, found the
  unfinished `beef1` and removed it, as it should. On a busy host it did so before
  the check came to restart `beef1`, and the fake engine refuses to restart a
  container that is gone.
- **Fix:** in `tests/unit/portable-worker/` only. The round stops all helpers before it
  looks at them, and restarts them in one call. The fake's `restart-policy` marks all
  of them as running before the first one acts, and skips one that has been removed
  by its turn, like Docker. A stop of a helper that another call removes at that
  moment is no error either.
- **Reproduced:** no. The cause is read from the recorded calls.
- **Stress:** not run.
