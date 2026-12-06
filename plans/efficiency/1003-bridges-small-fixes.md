---
id: 1003
title: "Bridges: small fixes"
phase: 1
plan: "B-3, B-4, B-5, B-8, B-9, B-10, B-12, B-13, B-14"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline db043bd4"
branch: "bridge-fixes-4ba4a06f66d1-r1"
pr: ""
updated: 2026-12-06
---

# 1003 · Bridges: small fixes

- **Report:** [B. Bridges](../../docs/reports/2026-12-05-efficiency.md#b-bridges)
- **Depends on:** none
- **Blocks:** nothing
- **Parallel with:** everything, including [2006](2006-bridge-write-paths.md) (different files)
- **Size:** S (nine small changes across four bridges)
- **Area:** `bridges/codex-bridge`, `bridges/acp-bridge`, `bridges/cursor-bridge`, `bridges/pi-bridge`

## Goal

Bridges stop republishing unchanged content, stop asking for data nobody
reads, and stop doing whole-history work per chunk. Read
[`bridges/AGENTS.md`](../../bridges/AGENTS.md) and the bridge's own
`AGENTS.md` before editing each one.

## Findings covered

| ID | Bridge | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- | --- |
| B-3 | Codex | Unchanged sub-agent cards are re-serialised and republished on every 2 s probe: the new part object is stored before the fingerprint comparison returns, so the row revision moves and the backend re-reads the transcript. | `bridges/codex-bridge/src/codex-collaboration.ts:517-546`; `messages/render-turn.ts:484-500`; `app-server-runtime-rows.ts:393-415` | re-checked | Medium–High |
| B-5 | Codex | `thread/resume` asks app-server for the full turn history and adapts every item; no caller reads it. | `bridges/codex-bridge/src/engine/app-server-engine.ts:2085-2107`, `:2746-2795`; callers `app-server-runtime-lifecycle.ts:607`, `:1923`, `app-server-runtime-sessions.ts:200` | re-checked | Medium |
| B-14 | Codex | Transcript routes build the full status and sort the dispatch journal before the token check. | `bridges/codex-bridge/src/transcript-routes.ts:72-73`; `app-server-runtime-sessions.ts:1457-1482`; `sessions/dispatch-journal.ts:597-601` | traced | Low |
| B-4 | ACP | `usage_update` and `state_update` bump the transcript revision and take the 25 ms whole-state write path, not the 1 s streaming path. | `bridges/acp-bridge/src/acp-context.ts:1815-1852`; `acp-state-revision.ts:32-70`; `acp-session.ts:2041-2055`; `acp-persist-writer.ts:231-293` | traced | Medium |
| B-8 | ACP | Two chunk kinds re-encode the whole accumulated text per chunk (quadratic) and look the row up from index 0. | `bridges/acp-bridge/src/acp-stable-updates.ts:376-399`, `:526-533`; `packages/protocol/src/node/bridge-transcript-text.ts:19-22` | traced | Low–Medium |
| B-9 | ACP | `GET /global/models` starts and tears down an agent child on every call (Antigravity). | `bridges/acp-bridge/src/acp-persistence.ts:83-130`; `acp-http.ts:231-234` | traced | Low–Medium |
| B-10 | Cursor | `/session/list` re-reads and re-parses the whole `agents.ndjson` for each listed agent. | `bridges/cursor-bridge/src/agent-session.ts:950-1022` | traced | Low–Medium |
| B-12 | Cursor | Each persist re-encodes every session and fsyncs; a measured shell command triggers one with no delay. | `bridges/cursor-bridge/src/persistence.ts:247-431`; `command-changes.ts:127` | traced | Low |
| B-13 | Pi | Each `tool_execution_update` re-renders the whole tool card. | `bridges/pi-bridge/src/translate.ts:457-541`, `:1183-1192`; `tool-rendering.ts:95-145`, `:317-340` | traced | Low |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **B-3.** In `reconcileCodexSubagentTimeline`, keep the stored part when the compact signature and exact card comparison both match. Compare every action without serializing the full card.
- [x] **B-5.** Send `excludeTurns: true` on `thread/resume` and on fork, and remove `extractTurns` if nothing reads its result. First confirm the pinned app-server honours the flag (generated `ThreadResumeParams.ts:38-44`); see Decisions.
- [x] **B-14.** Compare the transcript token first and build status only on a mismatch.
- [x] **B-4.** Route `usage_update` and `state_update` through `markStateChanged` and `scheduleStreamingPersist`.
- [x] **B-8.** Use `BoundedTextAppender` for `session_message_chunk` and `compaction_summary_chunk`; check the last row before searching from the start.
- [x] **B-9.** Reuse the model list for a short window, invalidated when sign-in state changes.
- [x] **B-10.** Read `agents.ndjson` once per request and index it by id.
- [x] **B-12.** Put a short trailing delay on the command-change persist trigger. See Decisions. *Approved by the maintainer on 2026-12-06 (Decision 2, first option); see Notes.*
- [x] **B-13.** Cache the tool card's title and argument rendering per call id.

## Tests

- [x] Codex: two probes over an unchanged sub-agent card emit no `message.patched` and leave the row revision where it was; a changed card still publishes.
- [x] Codex: a resume sends `excludeTurns: true`, and the transcript still hydrates from the rollout.
- [x] Codex: an unchanged transcript read does not build status or scan the journal.
- [x] ACP: a usage update moves the state revision only, and a burst of them produces at most one whole-state write a second.
- [x] ACP: appending N chunks encodes O(N) bytes in total (count through a spy on the appender).
- [x] Cursor: `/session/list` with many agents reads the file once.
- [x] Pi: repeated `tool_execution_update` for one call renders its title and arguments once, and a custom tool still degrades to a plain card.

## Invariants to keep

- The Codex stdout loop never awaits rendering or SSE writes.
- Pi's `applySessionEvent` and Cursor's `applyInteractionUpdate` never await.
- Cursor's `persistBarrier()` remains a mandatory publication for dispatch, create, resume and identity-changing attach; only the best-effort trigger may be delayed.
- A Codex resume must never be relied on to change a loaded thread's configuration (`reloadThread` stays as it is).
- Every bound added (the model list reuse, per-call caches) has a count bound and is freed when the session closes.
- A tool variant the SDK adds must degrade to a plain card, never throw.

## Decisions

1. **B-5, if the pinned app-server ignores `excludeTurns`.**
   - Send the flag and keep `extractTurns` removed (recommended when the generated type documents the field): app-server may still serialise the history, but the bridge stops adapting it.
   - Leave as is until a version that honours it: no change in behaviour. Con: keeps the adaptation cost.
   Record which case the pinned version is in; a real-provider check needs the user's approval and is not required here.
2. **B-12, delaying a persist that follows a shell command.** This weakens how soon that state reaches disk.
   - Short trailing delay on that trigger only (recommended; **chosen, maintainer, 2026-12-06**): coalesces a burst of commands. Con: a crash inside the delay loses the last command-change record, which the next persist would have rewritten anyway.
   - Leave as is: no durability change. The cost is rated Low.

## Done when

- [x] Each box above is ticked or struck with a dated reason.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and each
bridge's owning tests. Pi tests need the isolation preload
(`--preload ./src/testing/test-isolation.ts`, or `test:bridge`). Review
preparation runs `mise run test`. No paid provider call: fake or recorded
streams only.

## To-dos to update

- [5900](../../docs/todo/agent-engines/5900-acp-state-write-cost-at-the-cap.md): note that usage updates no longer take the whole-state path (B-4).
- [8320](../../docs/todo/agent-engines/8320-antigravity-live-qualification.md): B-8 and B-9 affect Antigravity only; mention them if its tasks list known costs.

## Notes

### Status (2026-12-06)

Every box is done. B-12 was left open for the maintainer's sign-off on
Decision 2; the maintainer approved the short trailing delay on 2026-12-06 and
it was built then, so the item is `done`.

### B-12: approved by the maintainer, 2026-12-06

Decision 2, first option (a short trailing delay on the command-change trigger
only), approved by the maintainer on 2026-12-06. What was built:

- `persistence.ts` has `scheduleDelayedPersist()`, which arms one 250 ms timer
  (`COMMAND_CHANGE_PERSIST_DELAY_MS`) that calls `schedulePersist()`. Calls
  inside the window join the armed timer rather than restarting it, so a
  burst of commands shares one write and a steady stream still writes at
  least once per window.
- `command-changes.ts` uses it in place of `schedulePersist()` when a
  measured shell command changed files. No other trigger changed:
  `schedulePersist()` and `persistBarrier()` still write at once.
- Any write that starts first (its snapshot is taken synchronously) covers
  the mutation and cancels the timer. `drainPersistence()` cancels it before
  the final write, and `reopenPersistenceForTests()` cancels it, so the timer
  has an explicit stop (invariant 15). The timer is `unref`ed.
- Durability: a crash inside the 250 ms window loses only the last
  command-change badges; the dispatch, create, resume and attach barriers are
  untouched.
- Tests (`command-changes.test.ts`, all three fail on the old code): "B-12: a
  burst of commands that change files persists once, after a short delay"
  (eight commands, no write before the delay, one after); "B-12: any other
  write covers a pending command change and cancels the delayed one"; "B-12:
  shutdown drains a pending command change and disarms the delay".

Before the sign-off, re-checked 2026-12-06: `bridges/cursor-bridge/src/command-changes.ts:127`
still calls `schedulePersist()` directly when a measured shell command changes
files, and `schedulePersist` (`persistence.ts:206`) queues a whole-state
re-encode and fsync with no delay. The finding stands. Options are in
Decision 2; the recommended one (a short trailing delay on that trigger only)
weakens how soon that record reaches disk, so it waits for the maintainer.

### Drift found when re-opening the sites (2026-12-06, against `cd59fada5`)

- **B-3.** `reconcileCodexSubagentTimeline` is still at
  `codex-collaboration.ts:517-546`. Its caller in `render-turn.ts` is now at
  `:878-884` (`:484-500` is now the loader's part mapping), and
  `app-server-runtime-rows.ts:393-415` is now `scheduleSubagentProbe`. A
  second whole-card `JSON.stringify` fingerprint the report did not cite is in
  `trackedAgainRenderState` (`app-server-runtime-rows.ts:247`); it now uses the
  same signature.
- **B-5.** `resumeThread` is at `app-server-engine.ts:2085-2108`,
  `forkThread` at `:2149-2174`, `extractTurns` at `:2746`. Callers as cited;
  `app-server-runtime-sessions.ts:200` was the one passing `includeTurns: true`.
- **B-14.** The route read is at `transcript-routes.ts:70-73`; `getStatus` is
  at `app-server-runtime-sessions.ts:1549` (`:1457-1482` is now
  `getCachedMessages`), and the journal sort is its `latestForSession` call.
- **B-4.** `acp-context.ts:1815-1852` no longer holds the usage path (it is
  vendor MCP code). The real site is the usage branch of `applySessionUpdate`
  (`acp-session.ts:2041-2055`) and `recordTurnUsage` (about `:2576-2668`).
  `acp-state-revision.ts` and `acp-persist-writer.ts:231-293` match.
- **B-8.** `writeSessionMessagePart` is at about `acp-stable-updates.ts:366-396`
  and the compaction append at about `:533-536`. Rows were already searched
  newest first; the search from index 0 was over the *parts* of a row, which
  now search from the last part backwards.
- **B-9.** `acp-persistence.ts:83-130` and `acp-http.ts:231-234` match.
- **B-10.** `agent-session.ts:950-1022` matches. The per-agent read is
  `hasUnusedInitialRun` (`sdk-runtime.ts:97`), one `agents.get` per listed
  agent, each a whole re-read of `agents.ndjson` in the SDK's JSONL store,
  plus a `runs.get` for the few that pass the agent-level screen.
- **B-12.** As cited; see "B-12: approved by the maintainer" above.
- **B-13.** `translate.ts:457-541` (`applyToolExecution`), `:1183-1192`
  (`chargeToolPart`), `tool-rendering.ts:95-145` (`renderToolCall`) and
  `:317-340` (`boundArguments`) match.

### What each fix does (2026-12-06)

- **B-3.** The reconcile keeps the published object after matching both the
  compact signature and the full card. The signature covers every action's
  state and text lengths, including parallel calls in the middle. The exact
  comparison catches equal-length output changes and changed arguments without
  serializing the card. A stable card keeps its revision and emits no
  `message.patched`.
- **B-5.** `thread/resume` and `thread/fork` send `excludeTurns: true`; the
  resume no longer calls `extractTurns`, and the unused `includeTurns` option
  of `ResumeThreadOptions` is gone. `extractTurns` stays because
  `readThread(includeTurns)` still uses it. Decision 1 case: the pinned
  app-server is codex 0.173.0 (`app-server/generated/protocol-manifest.json`),
  and the generated `ThreadResumeParams.ts:37-44` and `ThreadForkParams.ts:36-43`
  both document `excludeTurns` ("return only thread metadata ... without
  populating `thread.turns`"), so this is the documented case. No code read a
  resume's `thread.turns`; every `.turns` reader uses `thread/read`. Not
  checked against a real provider (needs the user's approval).
- **B-14.** A new `getTranscriptStamp(sessionId)` returns only the token's
  counters (title as `getStatus` reports it, engine generation, message
  revision, content epoch). Every transcript route uses it instead of
  `getStatus`, so none builds status or reads the dispatch journal, whether or
  not the token matches. It never touches liveness.
- **B-4.** `usage_update` and `state_update` call `recordTurnUsage` with
  `"state-streaming"`: `markStateChanged` plus `scheduleStreamingPersist`. The
  once-per-turn carriers (prompt result, vendor `turn_completed` and
  `response_completed`) keep the session revision and prompt write. Usage from
  those two updates can now take up to a second to reach disk; shutdown still
  flushes it.
- **B-8.** One module-level `BoundedTextAppender` (reserve-notice policy)
  handles the pending message text, the child message part and the compaction
  summary. The byte check treats a split surrogate pair as one code point.
  A truncated buffer ends with the standard notice, and later discarded
  chunks leave the row revision, persistence and read-side budget alone.
- **B-9.** Antigravity's `GET /global/models` reuses the last successful,
  non-empty list for 30 s (`ANTIGRAVITY_MODEL_REUSE_MS`). A new sign-in counter
  (`acpSignInEpoch`) moves on every recorded sign-in refusal and on a success
  that clears one, and ends the reuse. Bound: one process-wide entry, not per
  session, so a session close does not free it (it is not session state).
  The probe captures the epoch with its result before teardown. If the epoch
  changes before the probe finishes, discovery retries once with a fresh
  probe. After a sign-out from a terminal, the list can be stale for up to
  30 s until a session request records the refusal.
- **B-10.** The picker asks the SDK for one workspace-scoped page of up to
  2,000 agents. The same request captures the raw records returned to the SDK
  and uses them to screen warm-ups. The SDK still projects and orders the
  picker rows. The bridge moves archived rows to the end when requested and
  keeps rows whose initial-run record cannot be read.
- **B-13.** The tool card's title, bounded arguments and todo list are
  rendered once per call (`renderToolInput`) and kept beside the call's
  remembered input, reused while the SDK passes the same arguments object (the
  pinned Pi SDK passes the same object on start and every update). The cache
  lives in the existing `toolInputs` entry, so it shares its 256-call bound and
  is freed when the call settles or is interrupted, the turn resets, or the
  session's rendered history resets.

### Measurement

None required: every box here is a Phase 1 small fix whose mechanism is
plain (`docs/development/efficiency-harness.md`, "Rules for efficiency
changes"). Each test below counts the work the fix removes.

## Work log

- 2026-12-06: build pipeline `db043bd4`. Implemented B-3, B-4, B-5, B-8,
  B-9, B-10, B-13 and B-14 with the tests below; B-12 left open for the
  maintainer.
  - Codex (`app-server-runtime-rows.test.ts`): "probes over an unchanged card
    publish nothing; a changed card still publishes" (fails with 80 extra
    patches on the old reconcile); "transcript reads > an unchanged read
    builds no status and scans no journal". `codex-collaboration.test.ts`:
    "an unchanged card keeps the part already stored; a changed one replaces
    it", "the card signature ignores action text it does not need".
    `engine/app-server-engine.test.ts`: "resume and fork ask app-server to
    leave the turn history out" (replaces "resume returns reconstructed
    turns"). `app-server-runtime-sessions.test.ts`: "a resume asks for no turn
    history and still hydrates from the rollout". The fake app-server returns
    `turns: []` on a resume that sends `excludeTurns`.
  - ACP: `acp-state-revision.test.ts` "usage_update and state_update move the
    state revision only"; `acp-persist-writer.test.ts` "a burst of usage
    updates shares one streaming write, not one whole-state write each" (50
    updates, one 1 s timer, no 25 ms write); new
    `acp-stable-updates-chunks.test.ts` (1,000 and 600 chunks encode at most
    4x the appended bytes, counted through spies on the appender and
    `Buffer`; the cap notice); `acp-antigravity-sign-in.test.ts` "listings in
    a row share one probe child". The existing "model discovery does not
    reuse a catalogue after the current login fails" now records the refusal
    through a session request first, since a listing alone is now reused.
    All six new tests fail on the old code.
  - Cursor (`initial-run.test.ts`, real JSONL store): "the picker reads the
    agent records once however many agents it lists" (41 agents: one
    `agents.list`, no `agents.get`; fails on the old code with zero lists),
    "a picker whose agent index cannot be read offers every row".
  - Pi (`translate.test.ts`): repeated updates read the arguments once (a
    counting getter); a reused call id renders the new title; custom tools
    with odd partial results or non-object arguments still give a plain card.

- 2026-12-06: addressed Multi Review findings. Regressions cover equal-length
  child output and changed tool arguments, refusal during catalogue teardown,
  cache expiry and clock rollback, exact-cap surrogate pairs, and transcript
  reads after discarded chunks. The real Cursor SDK picker test counts one
  physical read with over 10,000 foreign records and more than 2,000 workspace
  records. It covers the workspace cap and archive and warm-up filtering
  through the single-read path that replaced pagination and per-agent fallback.
- 2026-12-06: B-12 built after the maintainer's sign-off (efficiency
  sign-offs pipeline, branch `efficiency-signoffs-4e59ade519b4-r1`). Every
  box is done; status `done`.
