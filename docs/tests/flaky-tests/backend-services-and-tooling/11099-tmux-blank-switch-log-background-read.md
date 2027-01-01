# 11099: a background pane read lands between the blank-switch test's two log reads

- **ID:** 11099
- **Status:** open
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

Not reproduced on demand and not fixed here. A fix would hold the poll loop
during the comparison, or compare only the commands that send input.
