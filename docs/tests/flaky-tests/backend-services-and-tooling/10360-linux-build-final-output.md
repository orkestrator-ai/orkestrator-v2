# Linux release follower dropped the last output

- **ID:** 10360
- **Status:** resolved
- **Test:** `release-linux-remote.sh > build checks out the commit, runs the release build and reports its exit`
- **File:** `tests/unit/release/release-linux-remote-script.test.ts`

## Observation (2026-12-14)

Run 49198507058, job 151350176799, PR #2841, base `a5fed526b`. `ORKESTRATOR_TEST_GROUPS=root,bridges,codex-protocol mise run test:full`, root shard, 131 passed and one failed. Missing `build-called: exec -- bun scripts/release-desktop.ts build --no-publish` after 695.75 ms. CI reran the owner alone with one worker and passed in 3.9 s. The focused file passed all 13 tests locally.

## Resolution (2026-12-16)

- **Root cause:** The status file can arrive before the background tail process prints the final build output. A fixed sleep did not synchronize them.
- **Fix:** `3f888ab71` reads through one descriptor and drains it once more after observing the result.
- **Reproduced:** no — the original CI log confirms the missing line. No pre-fix injection in this session.
- **Stress:** 10/10 passed on branch base `7da8e2f13` with `mise run test:logged -- --name build-log --show-output -- bun test ./tests/unit/release/release-linux-remote-script.test.ts --parallel=1 --rerun-each=10 --test-name-pattern='build checks out the commit' --only-failures`.
- **Review follow-up:** each build start now has its own log, result and PID files (`release-desktop-<version>/<attempt>.*`), so a follower paused across a same-version retry reports its own attempt's log and exit code. The follower also returns only after the build has released the checkout lock, and reports a build that died still holding it.
