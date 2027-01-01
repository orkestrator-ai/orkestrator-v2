# Slow tier cut off by its group deadline on a busy Mac

- **ID:** 11049
- **Status:** open
- **Date observed:** 2026-12-31
- **Base:** `d2a95f4b3`, branch commit `c3dd4911d` (macOS update install)
- **Original command:** `mise run test:slow`, three times in a pipeline's Test step
- **Host:** macOS arm64, 18 cores, shared with other workspaces; load average 66 just
  after the third run

## No result: the group deadline

All three runs ended incomplete. The workspace group and the root group reached the
absolute limit of 30 minutes each time, still passing tests. Of 280 slow backend
files, 249, 134 and 41 had finished. The longest times seen for them add up to
4,490 s, which is 37 minutes on the group's two backend workers.

**Fixed:** each group of `mise run test:slow` now has 90 minutes
(`SLOW_TIER_GROUP_TIMEOUT_MS` in `scripts/test-all.ts`). The limit of five minutes
without output is unchanged and still ends a stuck group. A complete run with the
new limit has not been seen yet.

## Failures beside it

| Test | File | Failed in | Alone |
| --- | --- | --- | --- |
| `bounded bridge output > the writer handles rotation failures, output errors, signals and fallback` | `apps/backend/tests/container-log-service.test.ts` | runs 1 and 3 (20,016 and 20,149 ms) | passed twice (11.7 s, 9.0 s) |
| `stopping one command keeps its partial output and lets the rest of the run finish` | `apps/backend/src/core/review/validation-worker.lifecycle.test.ts` | run 1 (2,050 ms) | passed (33.8 s) |

- The first was killed by the test's own limit of 20 s on `log-writer-test.sh`: its
  exit code was `null` and it had printed no failure. This is not the split write of
  [9916](../environments-and-containers/9916-log-writer-marker-data-split-printf.md).
- The second got no output where `partial output` was expected. It is fixed, see
  below.
- The first was not reproduced, and its test did not change.

The portable worker checks and the long transcript fixture also failed. They are
recorded in
[10506](../environments-and-containers/10506-portable-worker-interruptions-timeout.md),
[10602](../environments-and-containers/10602-portable-worker-endless-output.md) and
[0627](../native-agents-and-transcripts/0627-long-transcript-fixture-aggregate-timeout.md).

## The stopped command: recurrence and fix (2027-01-01)

`stopping one command keeps its partial output and lets the rest of the run finish`
failed again on base `75e0ded0d` in a pipeline's Test step: `mise run test:files` on
eleven backend files, `--parallel=4`, macOS arm64 with 18 cores, 1,567 ms. Only this
part of the case is settled. The group deadline and the log writer stay open.

- **Root cause:** the test. The worker reports a command as `running` before its
  shell has started. The test waited for that state and stopped the command at once,
  so on a busy machine nothing had been printed yet.
- **Fix:** the test waits until the worker has also seen output (`lastOutputAt`), as
  the test of a stopped cooperative command in the same file does.
- **Reproduced:** yes. With `sleep 1` before the command's `printf`, the old test
  failed after 1,628 ms with the recorded message, and the new one passed.
- **Stress:** none run.
