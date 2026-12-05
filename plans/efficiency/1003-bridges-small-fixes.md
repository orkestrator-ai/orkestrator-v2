---
id: 1003
title: "Bridges: small fixes"
phase: 1
plan: "B-3, B-4, B-5, B-8, B-9, B-10, B-12, B-13, B-14"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **B-3.** In `reconcileCodexSubagentTimeline`, return before `currentParts.set(key, part)` when the fingerprint matches. Replace the whole-card `JSON.stringify` fingerprint with a cheap signature (state, action count, last action id and length).
- [ ] **B-5.** Send `excludeTurns: true` on `thread/resume` and on fork, and remove `extractTurns` if nothing reads its result. First confirm the pinned app-server honours the flag (generated `ThreadResumeParams.ts:38-44`); see Decisions.
- [ ] **B-14.** Compare the transcript token first and build status only on a mismatch.
- [ ] **B-4.** Route `usage_update` and `state_update` through `markStateChanged` and `scheduleStreamingPersist`.
- [ ] **B-8.** Use `BoundedTextAppender` for `session_message_chunk` and `compaction_summary_chunk`; check the last row before searching from the start.
- [ ] **B-9.** Reuse the model list for a short window, invalidated when sign-in state changes.
- [ ] **B-10.** Read `agents.ndjson` once per request and index it by id.
- [ ] **B-12.** Put a short trailing delay on the command-change persist trigger. See Decisions.
- [ ] **B-13.** Cache the tool card's title and argument rendering per call id.

## Tests

- [ ] Codex: two probes over an unchanged sub-agent card emit no `message.patched` and leave the row revision where it was; a changed card still publishes.
- [ ] Codex: a resume sends `excludeTurns: true`, and the transcript still hydrates from the rollout.
- [ ] Codex: an unchanged transcript read does not build status or scan the journal.
- [ ] ACP: a usage update moves the state revision only, and a burst of them produces at most one whole-state write a second.
- [ ] ACP: appending N chunks encodes O(N) bytes in total (count through a spy on the appender).
- [ ] Cursor: `/session/list` with many agents reads the file once.
- [ ] Pi: repeated `tool_execution_update` for one call renders its title and arguments once, and a custom tool still degrades to a plain card.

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
   - Short trailing delay on that trigger only (recommended, needs maintainer sign-off): coalesces a burst of commands. Con: a crash inside the delay loses the last command-change record, which the next persist would have rewritten anyway.
   - Leave as is: no durability change. The cost is rated Low.

## Done when

- [ ] Each box above is ticked or struck with a dated reason.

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

## Work log
