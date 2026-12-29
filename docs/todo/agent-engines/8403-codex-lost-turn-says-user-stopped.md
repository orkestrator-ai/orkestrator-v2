# A Codex turn lost with its bridge also says the user stopped it

## Task analysis

Analysed 2026-12-29 against `main` at `c18ccd245`. Found by the tab check that ork-1203 added to the failed-turn live spec.

### Tasks

1. **Stop blaming the user for a Codex turn its bridge's death cut short**. Status: open.

### 1. Stop blaming the user for a Codex turn its bridge's death cut short

**Problem.** When the Codex bridge dies under a running turn, the reopened tab shows the right error ("Turn failed", with "Codex restarted before this turn finished" in its details), but above it a false "Interrupted by user" row. Nobody stopped the turn.

**Context.** Claude, Pi and OpenCode show only the error. The false row was there before ork-1203; no check had read the tab until then. ork-1203 covered Pi and OpenCode, so it left Codex as it was.

**Investigation.** In the live `bridge-kill` case the turn's rollout ended with `turn_aborted`, `reason: "interrupted"`, although only the bridge had been killed. The likely writer is Codex's app-server shutting down when the bridge's end of its pipe closes. `rolloutInterruption` (`bridges/codex-bridge/src/messages/turn-failure.ts`) reads that reason as the user's stop, because the rollout cannot tell the two apart. The record does carry the `turn_id`. The bridge knows better when it settles the recovered turn: `completeRecoveredTurn` (`app-server-runtime-lifecycle.ts`) fails it with `CODEX_RESTARTED_MID_TURN_MESSAGE`, and `finalizeTurn` stores the turn's id in `session.restartFailure`. That notice is cleared by the next prompt, so a fix that only reads it would bring the false row back on a later reload.

**Decisions.**

- **How does a reload know which turns a restart cut?**
  - **Keep a small bounded list of restart-cut turn ids with the persisted session, and give those turns' `turn_aborted` rows the source `provider` (recommended).**
    - Pros: stays right after the next prompt and further restarts; a real stop keeps its row.
    - Cons: one more persisted field, which needs a bound and validation in `sessions/persistence.ts`.
  - **Read `session.restartFailure` while replaying the rollout.**
    - Pros: no new state.
    - Cons: right only until the next prompt.
  - **Drop the row for every `interrupted` abort.**
    - Pros: smallest change.
    - Cons: a turn the user did stop would no longer say so after a reload.

When it is fixed, remove `FALSE_STOP_PLATFORM` and its test from `e2e/agent-testing/failed-turn-bell-support.ts`, so the live spec holds Codex to the same rule as the others, and run the spec's Codex cases (no login and no paid calls).

## Related

- [Restart continuation](../../architecture/agent-engines.md)
- [The failed-turn live spec](../../development/agent-testing.md)
