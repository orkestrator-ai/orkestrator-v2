# The OpenCode sub-agent live test stops waiting while the woken run is going

- **ID:** 11170
- **Status:** resolved
- **Date observed:** 2027-01-01
- **Base commit:** 6bab6928cca1ad676472e579ec28160e3bb21ec3
- **Test:** `a background sub-agent keeps its parent's work live and settles its card from the report`.
- **File:** apps/backend/src/core/opencode2/opencode2-subagents.live.test.ts
- **Original command:** `mise run verify:opencode2:live` with `OPENCODE2_CLI_PATH` set to a copy of the pinned 2.6.6 binary, and the file alone in a loop. Opt-in, so no default suite runs it.
- **Worker configuration:** one worker; scripted loopback model, no credentials.
- **Failure:** line 91, `Expected: "idle"`, `Received: "running"`, or line 93, `settleTurn` false instead of true. As reported on the ticket: 2 of 12 runs of the file alone on `main` (one at each line), and on the branch of #3220 once in a full live run and once in 15 runs of the file alone.
- **Isolated rerun:** the file alone fails now and then too, so load from the rest of the set does not cause it.
- **Disposition:** resolved, see below.

## Resolution (2027-01-01)

- **Root cause:** a test bug. The test waited until `observeSession(id).backgroundWorkLive !== true`. `OpenCode2Provider.observeSession` sets that field only while the session's status is `idle`, so the wait also ended when a poll met the run the report had woken, still `running`. What failed next depended on how soon that run settled: the status (line 91), the activity (line 92), or `settleTurn` (line 93), which rightly stays false for 3 s after the child settles (`OPENCODE2_CHILD_REPORT_GRACE_MS`).
- **Fix:** the wait also requires status `idle`. The 30 s limit and every assertion are unchanged, and so is product code.
- **Reproduced:** yes. The test's sequence, traced over 150 sessions, ended its old wait on `running` 4 times, and those 4 were the only failures (line 92). With the woken run's model answer held for 1 s (`fixture.model.hold`), the old wait failed 3 of 3 at line 91 with the recorded message and the new wait passed 3 of 3. Letting the woken run settle between the old wait and the assertions gave the line 93 state (status and activity idle, `settleTurn` false) in 3 of 5 sessions, and the line 92 state in the other 2. With the woken run held for good, the new wait fails with `timed out` after 30 s.
- **Regression check:** the test itself now holds the woken run's model answer for 1 s, the same hold as in the reproduction above, and checks that the hold took effect. A wait that again accepts a running parent therefore meets that run on every pass, not in a few of a hundred. The test stays opt-in, because it needs the pinned OpenCode binary.
- **Stress:** before the hold was added to the test, `RUN_LIVE_OPENCODE2=1 OPENCODE2_CLI_PATH=<copy of the pinned binary> bun test src/core/opencode2/opencode2-subagents.live.test.ts` from `apps/backend`, in three loops side by side, passed 60 of 60.
