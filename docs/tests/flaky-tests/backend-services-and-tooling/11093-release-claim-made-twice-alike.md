# Two release builders made the same claim and both built

- **ID:** 11093
- **Status:** resolved
- **Test:** `release-linux-remote.sh > another builder does not build a version while one does, even started at once`
- **File:** `tests/unit/release/release-linux-remote-script.test.ts`

## Observation (2027-01-01)

Two check runs of PR #3171, base `819e5d6f7`, failed this test with
`timed out waiting for one start to be refused`, after 15.69 s and 15.62 s. The
command was
`mise run test:files -- tests/unit/release/release-linux-remote-script.test.ts`
(one worker). The other 25 tests passed at their usual speed. Runs of the same
commit in between passed. The PR changes neither the test nor the script.

## Resolution (2027-01-01)

- **Root cause:** A fault in `scripts/release-linux-remote.sh`, not in the test.
  A builder claims a version by pushing a commit to a ref on origin. When the
  push is refused, it compares the commit there with its own, because a push
  whose answer was lost may have worked. Two claims made in the same second
  differed only in the digits of `$RANDOM`. Scripts started together can get the
  same digits, most easily from bash 3.2, which macOS has in `/bin`: then both
  claims were one commit, the refused builder took it for its own, and both
  built. The dump of a failed run showed both builds running with one claim, and
  `reference already exists` in the output of one.
- **Fix:** `take_claim()` puts 128 bits from `/dev/urandom` in the claim instead.
  A new test, `two builders that claim in the same second with the same $RANDOM
  do not both build`, fixes the clock and `$RANDOM` and holds both builders until
  each has seen that there is no claim.
- **Reproduced:** yes — with `/bin` before any other bash on `PATH`, `main` failed
  10 of 75 runs with the recorded message and the fixed script none of 75, 15 of
  each beside four busy processes. With bash 5.3 the unfixed test passed all 66
  runs. The new test fails on the old script with bash 3.2 and with bash 5.3 (2 builds
  started, 1 expected) and passes with the fix.
- **Stress:** with bash 3.2 and the fix, 30/30 passed (15 runs of each of the two
  tests):

```sh
PATH="/usr/bin:/bin:/usr/sbin:/sbin:$(dirname "$(mise which bun)")" bun scripts/test-under-contention.ts --burners 4 -- bun test ./tests/unit/release/release-linux-remote-script.test.ts -t 'started at once|same second' --rerun-each=15
```
