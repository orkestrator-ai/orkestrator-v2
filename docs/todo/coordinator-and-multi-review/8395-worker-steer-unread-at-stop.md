# A message steered into a pipeline or review worker is lost if the worker stops before reading it

## Task analysis

Analysed 2026-12-22 against `main` at `5892f4afa`, plus the ork-1139 branch that makes a Claude steer wait for the current step.

### Tasks

1. **Put back a worker steer that Claude never read**: the pipeline and the review keep an accepted steer until it is read, and return it when the worker stops first. Status: open.
2. **Offer "Interrupt and send" in the pipeline message box**: the urgent action exists in agent tabs only. Status: open (depends on 1).

### 1. Put back a worker steer that Claude never read

**Problem.** A message sent to a running Claude pipeline or review worker is reported as delivered as soon as the bridge accepts it. Claude reads it at its next step. If the worker is stopped, or its process dies, in between, nobody reads the message and nothing says so.

**Context.** Before ork-1139 a steer cut the current step short, so the gap between accepted and read was short. It now lasts until the step ends, or until a long command is moved to the background after about 3 s. A step that cannot be backgrounded can hold it for minutes. Agent tabs are covered: their session record keeps the steer in `waitingSteers` and the poller returns an unread one to the queue ([native-agent-service.md](../../architecture/native-agent-service.md#steers-the-agent-has-not-read-yet)).

**Investigation.** Three callers steer the provider directly and treat `applied` as final: `steerLiveTurn` in `build-pipeline/service-user-messages.ts`, `steer` in `build-pipeline/worker-mail.ts` and `steer` in `review/worker-mail.ts`. Each drops the `reading` field of the outcome. Both `reconcileSteer` methods also count a `waiting` answer as dispatched, so agent mail settles as applied. At a normal turn end nothing is lost: the CLI runs an unread steer itself, which was seen against the real CLI with a loopback model. Loss at a stop follows from the code (the bridge reports such a steer as unread and no pipeline caller asks); it has not been reproduced in a pipeline.

**Decisions.**

- **Where should an unread worker steer be kept?**
  - **In the pipeline's `pendingUserSteers`, and in the mail store for agent mail, until the provider says it was read (recommended).**
    - Pros: both records exist and survive a restart. A user's message can go back to `pendingUserMessages`, and mail back to its mailbox.
    - Cons: two owners each need the poll that agent tabs have.
  - **On a native session record created for each worker.**
    - Pros: one poller for every steer.
    - Cons: workers have no such record, and the pipeline lock owns their turns, so two owners could restart the same worker.

### 2. Offer "Interrupt and send" in the pipeline message box

**Problem.** A user who needs a pipeline's Claude worker to stop its current step at once can only stop the stage.

**Context.** ork-1139 added the action beside the steer controls of agent tabs. The pipeline message box was not one of them.

**Investigation.** The provider action already takes `interrupt: true`, and `native-agent/steer-support.ts` answers whether the running bridge supports it. The pipeline command that steers a queued message has no field for it. An interrupt settles the turn's current step, so it has to be checked against the stage supervisor, which advances on turn end.

**Decisions.**

- **Should pipelines offer it?**
  - **Yes, for user messages only, after task 1 (recommended).**
    - Pros: the same choice everywhere a user can steer Claude.
    - Cons: the stage must not advance on the interrupted step.
  - **No, keep stopping the stage as the only urgent action.**
    - Pros: no new path through the supervisor.
    - Cons: stopping loses the stage's progress.

## Constraints and rationale

- At most once: a steer whose fate is unknown stays parked for the user and is never sent again on its own.
- Agent mail never interrupts.

## Needs verification

- Reproduce the loss with the scripted fake Claude: steer a worker during a step that cannot be backgrounded, stop the stage, and read the worker's transcript and the pipeline's queue.

## Related

- [Mid-turn steer and interrupt](../agent-engines/0005-mid-turn-steer-and-interrupt.md)
- [Native agent service](../../architecture/native-agent-service.md#steers-the-agent-has-not-read-yet)
