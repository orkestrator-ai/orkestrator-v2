# Claude steer probe: asked to move a command the CLI had not registered yet

- **ID:** 10757
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Base commit:** `31959a872` and `824fafa60` (both on main)
- **Test:** `a message sent while a command runs behaves as recorded`
- **File:** `bridges/claude-bridge/src/services/claude-steer-priority.live.test.ts`
- **Original command:** the CI `Tests (root-bridges)` shard, runs 52791982415
  and 52815903547. The file passed when rerun alone each time (17.1 s and
  16.4 s).
- **Failure:** the same in both runs, in the scenario "next, moved while a
  later call needs its result": `act` was `false` instead of `true`,
  `steerReadBeforeCommandEnd` was `false` instead of `true`, the tool results
  were `first-done` and `first`, and the result of the turn that reports a
  moved command was missing.

## Resolution (2026-12-30)

- **Root cause:** the probe asked the CLI to move the command 3.5 seconds after
  the `PreToolUse` hook. The CLI answers `false` until it has registered the
  command as a task, which it announces with a `task_started` frame about 3
  seconds after the shell starts. A traced copy of the probe that asked every
  50 ms saw that frame 3.1 to 3.3 seconds after the hook in three runs, and 3.3
  to 3.6 seconds with five burners on its core. Every answer before the frame
  was `false`, and the first question after it was answered `true`. So the
  margin was 0.2 to 0.4 seconds, and a busy machine used it up. The command had
  started and had not ended.
- **A second race, seen only under contention:** the message was written 1
  second after the hook, which could be before the shell had started. A `now`
  message then aborted the command before it ran ("Command aborted before
  execution").
- **Not a product fault:** the bridge asks again every second while the answer
  is `false`, and once more at `task_started` (`claude-steer-background.ts`).
- **Fix:** the probe waits for events instead of times. The message follows the
  file the command writes as it starts, the action follows the message's
  `queued` state and `task_started`, and the command ends only once the turn
  that read the message has ended. The observation ends when every message is
  settled, a moved command has been reported, and the CLI has been silent for 4
  seconds. `steerReadBeforeCommandEnd` now asks whether the command had ended,
  not how much time had passed. Every scenario, every compared field, the exact
  comparison and all recorded outcomes are unchanged. A CLI that never gets
  there runs into a bound and its outcome is still reported. The command is
  let go 25 seconds after it started at the latest, also when the action is
  still waiting: a refused move leaves the message unread until the command
  ends, so the two would otherwise wait for each other.
- **Still fails on a real difference:** copies of the probe in which the move
  was refused, the interrupt or the cancel was ignored, a `next` message was
  sent as `now`, the command was moved early, or the message was lost each
  differed from the recording, within 30 seconds.
- **Reproduced:** yes — asking at 2.9 seconds instead of 3.5 gave the recorded
  failure field for field. Pinned to one core with
  `scripts/test-under-contention.ts`, the old probe failed 3 of 3 runs (0, 1 and
  3 burners), each with that failure among others. The new probe passed the
  same three.
- **Stress:** in `bridges/claude-bridge`,
  `env -u CLAUDE_CLI_PATH bun ../../scripts/test-under-contention.ts --core <C> --burners <K> -- bun test ./src/services/claude-steer-priority.live.test.ts --preload ../../tests/setup-node.ts`
  passed 12 of 12: four rounds of three runs side by side on their own cores,
  with 1, 3 and 6 burners, on an 18-core host that was already busy. Three more
  runs without burners passed. Everything ran against a loopback model with a
  fake key.
- **Limit of the check:** the probe no longer notices a CLI that does the same
  things, only a few seconds later. That cannot be told from a busy machine.
