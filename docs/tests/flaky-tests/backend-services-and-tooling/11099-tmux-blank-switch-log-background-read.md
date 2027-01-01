# 11099: a background pane read lands between the blank-switch test's two log reads

- **ID:** 11099
- **Status:** resolved
- **Owner:** `apps/backend/tests/tmux-commands-interactive.test.ts:382`
- **Test:** `Electron tmux launch flags and interactive controls > sends text and keys, resizes, rejects blank switches, and answers PreToolUse`
- **Observed:** 2027-01-01 at `afeb58b70`, base `63b5e2b42`, on a Linux host with 16 logical cores and a load average above 30.
- **Command:** `mise run test:files -- --parallel=4 <408 files> --allow-skipped`
- **Result:** the only failure, after 150.68 ms. The backend group had 6869 passed, 1 failed and 7 skipped in 183 s. The same command on the same test code had passed a few minutes earlier.
- **Alone:** `mise run test:files -- apps/backend/tests/tmux-commands-interactive.test.ts` passed three times in a row, 22 tests each.

## Failure

The test saves the fake tmux's command log, sends a blank model and a blank
effort, and expects the log to be the same afterwards. It had one more line:

```text
+ capture-pane -t <session> -p -J
```

## Hypothesis

The extra line is a read, not input. Starting a tab starts its poll loop
(`core/tmux/session-manager.ts`), which captures the pane on its own timer, with
these same flags. The test does not hold that loop, so a capture that falls
between the two log reads fails it. On a busy host the gap is wide enough. No
blank switch reached tmux: that would show as `send-keys` or a paste.

## Resolution (2027-01-01)

- **Root cause:** the test. It took any new line in the fake tmux's log for input.
  A started tab reads its own pane in the background: on its first poll tick, every
  3 s after that (every 0.5 s while busy), and at once after `claude_tmux_send_keys`,
  which asks for a fresh read and wakes the loop (`sendKeysAndRefresh` in
  `core/tmux/session-manager.ts`). The test sends keys just before it compares, so
  that read is usually done, but not always, when the first copy of the log is taken.
- **The app** sent nothing for either blank switch in any run.
- **Fix:** in the tests only. `tmuxCommandsSince` (`tmux-test-harness.ts`) returns
  what was added to the log without the poll loop's exact read-only lines for that
  session (`capture-pane -t <session> -p -J`, `has-session -t <session>` and the two
  as one sequence), and the test expects nothing else. The test also takes each of
  those three reads between the two looks at the log, through the poll's own
  `pollSnapshot`, so every run covers the case
  and a changed poll command fails it at once. The runs recorded below predate the two
  `has-session` reads: the test then took only the pane read.
- **Same fault elsewhere:** three more tests compared the whole log and now use the
  helper: `validates fast-mode requests and times out without inventing confirmation`
  in the same file, and `validates planMode strictly without sending input for malformed
  requests` and `marks a session busy after the backend submits an initial prompt` in
  `tmux-commands.test.ts`. None of them had a recorded failure.
- **Reproduced:** yes. With a wait of 3.3 s before the second look at the log, the old
  test failed 3 of 3 with the recorded line, and the new one passes 3 of 3. The old
  versions of the other three fail too with such a wait (3.3 s in the same file, 0.7 s
  in `tmux-commands.test.ts`), and the new ones pass. With the poll's tmux call put off
  by one timer turn and no wait in the test, the old test failed 1 of 20 with exactly the
  recorded difference.
- **Fault put back:** with a blank model made to send `Enter`, or a blank effort made to
  paste text, before it is refused, the new test fails and names the `send-keys`,
  `load-buffer` and `paste-buffer` lines.
- **Stress:** the four tests passed 80 of 80 (20 each) with
  `mise run test:contention -- --burners 6 -- bun test --cwd apps/backend ./tests/tmux-commands-interactive.test.ts ./tests/tmux-commands.test.ts -t '<the four names>' --isolate --rerun-each=20`.
  This alone proves little: the old version of the recorded test also passed 60 of 60
  under the same load.
