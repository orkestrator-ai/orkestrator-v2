# An approved Pi command never ran when the container's bridge was slow

- **ID:** 11022
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `Docker fixture Pi cell runs the container bridge under the container policy, firewall and approvals`,
  step `with approvals on ask, the call parks a card and approving runs it`
- **File:** `e2e/agent-testing/container-fake-engines.spec.ts`
- **Command:** `mise run test:agent:docker:isolated`, beside another Docker test on a very busy machine
- **Failure:** `Pi never answered` after 90 s. The step took 117 s; it takes 32 s in a passing run.

The approval had appeared, the command was held until then, the clicks completed
and the turn reported no error. The run kept no turn state, no result of the
answer and no logs, so what happened to that approval was not recorded.

## Resolution (2026-12-31)

Two faults that lose an approval were proven and fixed. The first gives exactly
the recorded symptoms and needs only a slow machine, so it is the likely cause.
That it was the cause of the recorded failure is **not proven**, because that
run left nothing to check it against.

- **Root cause 1, a slow bridge:** answering a card first runs the container
  bridge's start command. That gave the bridge one health check of 2 s. When the
  check was missed it minted a new token and checked again; if the bridge now
  answered, nothing was launched, yet the new token was returned. The bridge
  refused it with 401, so the answer failed while the turn stayed `blocked` with
  its approval pending and no error. When both checks were missed (about 4 s),
  the bridge was replaced and the turn ended with a visible error. Claude and
  Codex already returned the right token in the first case; Pi, Cursor and Grok
  did not.
- **Fix 1:** `reuseOrStartContainerBridge` and `containerBridgeAnswers`
  (`apps/backend/src/core/commands/containers.ts`). A bridge that Docker does not
  report as gone gets about 13 s more, as local servers already do, and a start
  always returns the token its bridge accepts, or fails. Claude's token check has
  the same patience.
- **Root cause 2, clocks that differ:** an answer dated before its request is
  refused. The request carries the container's clock and the answer the
  browser's or the backend's, so an answer sent sooner than the difference
  between them was refused. The container was 12 to 21 ms ahead (measured within
  about 20 ms), so this is an unlikely cause of the recorded failure.
- **Fix 2:** every sender dates its answer no earlier than the request.
- **The failure now explains itself:** `e2e/agent-testing/turn-diagnosis.ts`. The
  time limit and the checks are unchanged, and nothing is retried.
- **Reproduced:** yes, by injection. See the table.
- **Stress:** see the table. Reopen this case if the failure returns; its message
  now says which step was lost.

## Runs

All on an 18-core macOS machine with Docker Desktop, base `a5d1ed3e8`, on
throwaway profiles with the fake model. One run is one approval in a new session.
"Stopped" means the bridge process was suspended across the click. Except in the
last three rows, a throwaway copy of the step ran, and it stopped at the first
failure.

| Condition | Load average | Before the fixes | After |
| --- | --- | --- | --- |
| Bridge stopped 2.5 s | about 18 after, not recorded before | 0 of 1: 401, `blocked`, approval pending, command not run | 4 of 4 |
| Bridge stopped 8 s | about 11 after, not recorded before | 0 of 1: bridge replaced, turn ended with an error | 4 of 4 |
| Browser clock 60 s behind | not recorded | 0 of 7: answer `rejected`, `blocked`, approval pending | 6 of 6 |
| Nothing injected | about 28 | 8 of 8 | not run |
| Nothing injected, 8 or 10 CPU burners | 43 to 70 | 12 of 12 | 30 of 30 |
| Page reloaded while the card is up | not recorded | 8 of 8 | 6 of 6 |
| A second window open | not recorded | 6 of 6 | not run |
| The real Pi case, no burners | not recorded | 1 of 1 | in the row below |
| The whole spec file, no burners | not recorded | not run | 4 of 4 tests |
| The real Pi case, 8 burners | 58 to 105 | not run | 8 of 8 |

20 of the 30 loaded runs, the reload runs and the clock runs had only fix 2, as
did 3 of the 8 runs of the real case and the whole spec file. The rest had both.

These runs came before the changes made in review: the wait for a slow bridge no
longer waits for Docker, every launch result is checked, Claude's token check is
repeated, and the report keeps what the wait last saw. With those changes
(`7eab8f18d`) the pipeline's Test step ran `mise run test:agent:docker:isolated`
once and the whole spec file passed, the Pi approval step in 8 s; its load was
not recorded. Nothing was injected in that run, so how the changed code treats a
slow bridge is covered only by tests with a fake Docker or made-up turns.

## Still open

- Without an injected stop the approval was never lost, at any load tried. How
  long a busy machine really holds up a bridge was not measured.
- A bridge that does not answer for about 15 s is still replaced, which ends its
  turn with a visible error.
- With the container itself paused (`docker pause`, 6 s) the answer fails with
  "Container is not running" and the card stays answerable. Left as it is.
- [To-do 7042](../../../todo/agent-engines/7042-pi-container-cell-first-send-refused.md)
  records a first prompt that the same case had refused once. The slow-bridge
  fault could refuse a prompt the same way. That was not tested.
