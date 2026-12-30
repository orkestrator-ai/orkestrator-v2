# Steering a running Claude turn

How `bridges/claude-bridge` delivers a message into a turn that is already
running, and the rules for changing it. The backend's half, following a steer
until it is read, is in
[native-agent-service.md](native-agent-service.md#steers-the-agent-has-not-read-yet).

## Steering waits for the current step

What the CLI does with a message written into a running turn is recorded from
the real CLI in
[`test-fixtures/claude-steer-priority.json`](../../bridges/claude-bridge/test-fixtures/claude-steer-priority.json)
by `bridges/claude-bridge/src/services/claude-steer-priority.live-probe.ts` (credential-free,
loopback model). `claude-steer-priority.live.test.ts` compares the two in the
slow tier; record again and read the diff on a CLI bump. It shows:

- **`priority: "now"` does not stop a running command.** The command runs to
  its end, a later call of the same response is refused, the turn ends as
  `aborted_tools`, and only then does the message start a turn of its own. It
  costs the rest of the step and saves no time, so nothing here sends it.
- **`priority: "next"` is read at the next step**, inside the command's tool
  result and in the same turn. Every steer is sent this way.
- **A command moved to the background keeps running**, and the message is read
  at once. A later call of the same response then starts immediately, without
  the first one's result.
- **The CLI can only move a command it has reported as a task** (`task_started`,
  about 3 seconds after the command starts, later on a busy machine). Before
  that `backgroundTasks()` answers `false` and changes nothing. The probe waits
  for that frame, and the bridge asks again (`claude-steer-background.ts`).
- **An interrupt kills the command at once**, and a message already queued
  runs next. `cancelQueued` withdraws that message instead: it is never read.
- **An interrupt also works with nothing queued.** A message written after it
  is read next, in the main turn and in a continuation that background work
  started. The interrupted result names no input.
- **`cancelAsyncMessage(uuid)` withdraws one queued message** and leaves the
  rest, task notifications included. The SDK has it at runtime but not in its
  types. It answers `true` for a message still unread and `false` for one
  already read, so the answer is proof either way. Two waiting messages
  withdrawn together, an interrupt, and the second sent again under a new uuid:
  the command was killed and the model read that one message, once.

## Rules for a change

When touching steering (in `bridges/claude-bridge/src/services/`: `claude-steer-delivery.ts`,
`claude-steer-background.ts`, `claude-steer-interrupt.ts`, `steerClaudeSession`):

- **`applied` means the CLI holds the steer, not that Claude read it.** The
  transcript row (`steer:<requestId>`) is added when the CLI's
  `command_lifecycle` frame says the message started. Until then the reading is
  `waiting`; `GET /session/:id/steer/dispatch` reports it, and the backend acts
  on it.
- **`unread` needs proof.** Either the CLI said it withdrew the message, or its
  process ended and the rollout does not hold it. Anything else is `unknown`,
  because the backend sends an `unread` steer again. After a bridge restart the
  rollout can only prove that a steer was read. A rollout with a line that does
  not parse proves nothing unless the steer is in it: the record cut short may
  be the steer.
- **A steer settled before the request that sent it is answered is reported as
  settled.** Unread answers `idle`, unaccounted for `unknown`, never `applied`.
- **Move only a root Bash call that nothing waits on.** A call with a later
  unstarted call in the same response stays in the foreground: the bridge
  cannot tell whether that call needs the result, so it assumes so.
- **Never await `backgroundTasks()` on the frame or hook path.** A refusal, or
  background tasks being disabled, means the steer waits. It fails neither the
  steer nor the turn.
- **"Interrupt and send" is an interrupt, then a `next` message.** The steer is
  reserved on the turn first (`reserveSteerInput`), so the interrupted result
  does not end the turn. Steers that were already waiting are withdrawn one by
  one before the interrupt, so the urgent message is read first; the backend
  queues them again. Not `cancelQueued`: it would also drop a finished
  background command's report.
- **Interrupting for a steer that already waits takes it back first**
  (`claude-steer-interrupt.ts`, `POST /session/:id/steer/interrupt`). The
  chosen steer and the others waiting are withdrawn, then the step is
  interrupted, then the chosen one is pushed again under a new uuid. Its
  request id and its `waiting` reading stay throughout, so nobody else sends
  it. The others settle `unread` and the backend queues them again in order.
  - When Claude does not say that it let one of the others go, that one could be
    read first. Nothing is interrupted then: the chosen one is sent again to
    wait behind it, and the answer has `interrupted: false`.
  - A `cancelled` frame is the interrupt's own doing only between asking for the
    message and acting on the answer (`takingBack`). Before and after that it
    means the CLI dropped the message, by the user's Stop or a refusal, and the
    message is `unread` at once.
  - Claude refusing the withdrawal means it has read the message: nothing is
    interrupted, so a later step is never stopped.
  - The new uuid is journaled (`nextInputUuid`) before the withdrawal, so after
    a crash the rollout is searched for both.
  - Pressing twice joins the interrupt under way, and the user's own Stop wins
    over it.
- **A result skipped for a steer still ends the turn if that steer never runs.**
  The CLI is idle after it and sends no other. The turn keeps it
  (`supersededResult`) until the CLI starts something else, and
  `settleSupersededResult` ends the turn on it when the last unanswered steer is
  given back, dropped or never sent.
- **Check the run again after every await in a steer.** Another turn can have
  replaced the one it was for. A steer that reserved, interrupted and pushed
  nothing answers `idle`, and the new turn is never interrupted.
- **Report an interrupt only when the CLI confirmed it** (`interrupted` on the
  answer). The renderer says "Interrupted" on that alone.
- **Never offer the CLI a uuid it has cancelled.** It drops the message without
  a word. A withdrawn steer that is sent again gets a new uuid
  (`steerInputUuid`); the request id stays the journal's key.
- **No result names relayed text** (`isSynthetic`), so the turn stops waiting
  for a relayed steer when it starts, not when a result names it. The backend
  does not mark agent mail this way today.
