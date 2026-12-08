# Renamed owning files

- **ID:** 0049
- **Status:** resolved
Every entry below records the file name, line number, command, and counts
**exactly as observed at the time of the run**. Those are evidence and are never
rewritten, because a rewritten stack location or a rewritten command no longer
identifies anything that was actually executed.

Several owning files were split into narrower ones on 2026-08-16
(`refactor(tests): split oversized test modules`). Historical entries still name
the pre-split file. This table records where the tests moved in that split.
The recorded line numbers refer to the pre-split file and can be resolved
against the commit named in the entry, or against `main` before that split.

| Historical file | Destination at the 2026-08-16 split |
| --- | --- |
| `apps/backend/src/core/build-pipeline-service.test.ts` | `apps/backend/src/core/build-pipeline-service-*.test.ts` |
| `apps/backend/src/core/native-agent-service.test.ts` | `apps/backend/src/core/native-agent-service-*.test.ts` |
| `apps/web/src/components/terminal/TerminalContainer.test.tsx` | `apps/web/src/components/terminal/TerminalContainer*.test.tsx` |
| `apps/web/src/lib/opencode-client.test.ts` | `apps/web/src/lib/opencode-*.test.ts` |
| `bridges/acp-bridge/src/index.test.ts` | `bridges/acp-bridge/src/acp-*.test.ts` |
| `bridges/claude-bridge/src/services/session-manager.test.ts` | `bridges/claude-bridge/src/services/session-manager-*.test.ts` |
| `bridges/codex-bridge/src/app-server-runtime.test.ts` | `bridges/codex-bridge/src/app-server-runtime-*.test.ts` |
| `tests/unit/components/ClaudeTmuxChatTab.test.tsx` | `tests/unit/components/ClaudeTmuxChatTab.test.tsx` and `ClaudeTmuxChatTab.parts.test.tsx` |
| `tests/unit/electron/commands.test.ts` | `tests/unit/electron/commands-*.test.ts` |
| `tests/unit/electron/gateway.test.ts` | `tests/unit/electron/gateway-*.test.ts` |
| `tests/unit/electron/tmux-backend.test.ts` | `tests/unit/electron/tmux-*.test.ts` |

For a rerun today, look up the exact test name in the current tree and check
the [owning-group indexes](../0000-index.md) for its case. Record a new
observation against the file that ran.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: covered by
owning-group cases. It records no failure of its own; the failures it refers
to are tracked in their own cases.

- **Root cause:** the split on 2026-08-16 moved the owning files. The
  historical failures that name the old files are tracked in their own cases.
- **Fix:** none in this change.
- **Owning cases:** see the registry for the current owner of an individual
  failure.
- **Reproduced:** no - sweep closure from the recorded evidence; there is no
  failure to reproduce.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
