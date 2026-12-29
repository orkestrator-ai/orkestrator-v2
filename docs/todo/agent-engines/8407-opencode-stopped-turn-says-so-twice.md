# A stopped OpenCode turn says so twice

## Task analysis

Analysed 2026-12-29 against `main` at `dd53e5cd7`. Found by the failed-turn live spec once ork-1207 made it count how often a stopped tab says so.

### Tasks

1. **Say once that the user stopped an OpenCode turn**. Status: open.

### 1. Say once that the user stopped an OpenCode turn

**Problem.** After the user stops an OpenCode turn, the reopened tab shows two rows: "Interrupted by user", then "Query stopped by user.". No error is shown, and the bell is right.

**Context.** Claude, Codex and Pi say it once. Pi used to repeat one row's text (fixed by ork-1207, in the renderer); this is a different fault, two rows from two sources. ork-1207 covered Claude and Pi, so it left OpenCode as it was.

**Investigation.** Seen in the live `stop` case on macOS on 2026-12-29. The transcript writes an interruption `status` row for a run recorded as `interrupted` (`OPENCODE2_INTERRUPTION`, `apps/backend/src/core/opencode2/transcript.ts`). The session state also carries a `stopped` notice for the same outcome (`session-state.ts`), which `nativeTerminalMessages` (`apps/backend/src/core/native-agent/terminal-messages.ts`) turns into a second row. `withNativeTerminalMessages` (`packages/protocol/src/native-terminal-rows.ts`) leaves out a terminal row the transcript already states only for errors, never for a stop.

**Decisions.**

- **Which of the two rows goes?**
  - **Leave out a `stopped` terminal row when the transcript's last row is a user interruption (recommended).**
    - Pros: one rule beside the one errors already have; both the full and the progressive read use it; keeps the shared interruption row every other provider shows.
    - Cons: touches shared code, so it needs a test that a stop with no interruption row still gets its notice.
  - **Stop sending the `stopped` notice from OpenCode's session state.**
    - Pros: smallest change, OpenCode only.
    - Cons: a stop whose transcript row is missing or outside the window would say nothing.

When it is fixed, remove `DOUBLE_STOP_PLATFORM` and its test from `e2e/agent-testing/failed-turn-bell-support.ts`, so the live spec holds OpenCode to the same rule as the others, and run the spec's OpenCode cases (no login and no paid calls).

## Related

- [Provider-neutral turn shapes](../../architecture/agent-engines.md)
- [The failed-turn live spec](../../development/agent-testing.md)
