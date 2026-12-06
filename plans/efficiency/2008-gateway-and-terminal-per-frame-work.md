---
id: 2008
title: "Gateway and terminal: per-frame and per-chunk work"
phase: 2
plan: "G-2, G-4, G-7, G-8, G-9, G-10, U-11"
status: done
depends_on: [1001]
blocked_by: ""
owner: "build pipeline (efficiency 2008)"
branch: "gateway-terminal-work-79e4287be5c5-r1"
pr: "opened by this branch's pipeline"
updated: 2026-12-06
---

# 2008 · Gateway and terminal: per-frame and per-chunk work

- **Report:** [G. Gateway and transport](../../docs/reports/2026-12-05-efficiency.md#g-gateway-and-transport) (G-2, G-4, G-7 to G-10), [U. Renderer rendering and bundle](../../docs/reports/2026-12-05-efficiency.md#u-renderer-rendering-and-bundle) (U-11)
- **Depends on:** [1001](1001-backend-event-loop-stalls.md), for a shared file (`terminals/history.ts`)
- **Blocks:** nothing
- **Parallel with:** 1002–1005, 2001–2007, 2009
- **Size:** M (G-2 is the Medium part; the rest are small)
- **Area:** backend gateway, push hub and terminals; `apps/web` terminal transport

## Goal

Opening a terminal does not disturb the terminals already open, a terminal
checkpoint serialises the screen once, and a frame or PTY chunk is serialised
and measured once on its way out.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| G-2 | Opening one terminal rebuilds the shared terminal event stream (its filter is fixed in the URL) and makes every other mounted terminal run a snapshot read and an acknowledgement. The web client does not send `includeEventsExact=1`, so the gateway matches by prefix scan. | `apps/web/src/lib/native/node-transport.ts:877-883`, `:941-1054`; `apps/web/src/hooks/useTerminal.ts:708-760`; `apps/backend/src/gateway-handlers.ts:342-348`; `apps/backend/src/gateway-support-extra.ts:725-740` | traced | Medium |
| G-4 | Each terminal checkpoint (every 5 s or 1 MiB per active session) serialises the headless screen at least twice, once only to measure, and more while over the target size. | `apps/backend/src/core/terminals/history.ts:608-631`, `:1183-1202`, `:1218-1239` | traced | Medium |
| G-7 | Push frames are serialised three times per flush and measured twice. | `apps/backend/src/core/push/push-hub.ts:872-875`, `:937-938`, `:967`, `:1018`; `apps/backend/src/gateway-events.ts:206-208`, `:220` | traced | Low |
| G-8 | Event metric label normalisation runs once per client per frame. | `apps/backend/src/gateway-events.ts:190`; `gateway-support-core.ts:656-663`, `:901-906`, `:1141-1154` | traced | Low |
| G-9 | `parseSseBlock` splits, filters, maps and joins every frame. | `packages/protocol/src/gateway-event-stream.ts:121-135` | traced | Low |
| G-10 | Each PTY chunk is measured for UTF-8 length four or more times and re-creates a 750 ms timer. | `apps/backend/src/core/terminals/runtime.ts:410`, `:952-962`; `terminals/history.ts:1147`, `:1150`, `:1255`, `:1275` | traced | Low |
| U-11 | The legacy terminal buffer save serialises the whole scrollback, then encodes it again to count bytes. | `apps/web/src/components/terminal/PersistentTerminal.tsx:90`, `:124-141`, `:1631-1660`, `:2193-2202` | traced | Low |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **G-2, small part.** Send `includeEventsExact=1` from the web client so the gateway uses a set lookup.
- [x] **G-2, main part.** Update the terminal stream's filter in place, keyed by stream id, the way `push_set_subscriptions` does for push topics. Widening must not close the connection, so already-connected terminals are not marked desynced.
- [x] **G-4.** Remember the last scrollback depth that fitted per session and start from it; skip the measuring-only `scrollback: 0` pass.
- [x] **G-7.** Have the sink return the bytes it wrote, so the hub does not re-serialise to measure.
- [x] **G-8.** Resolve the metric key once in `emit` and pass it to each client write.
- [x] **G-9.** Slice the single data line directly; keep the general path for multi-line frames.
- [x] **G-10.** Compute the chunk's byte length once and pass it down; use `timer.refresh()`.
- [x] **U-11.** Skip the encode when `length * 3` is already under the cap.

## Tests

- [x] Opening a second terminal leaves the first terminal's connection open and issues no snapshot read or acknowledgement for it.
- [x] A terminal whose filter was widened in place receives events for the new session, and one narrowed stops receiving them; an event emitted during the change is not lost (subscribe before flush).
- [x] An older backend without the in-place update still works through the reconnect path.
- [x] A checkpoint of an unchanged-size session calls the serialiser once; one that outgrew its depth still converges under the target.
- [x] A push flush to N clients serialises each frame once.
- [x] `parseSseBlock` returns identical results for single-line, multi-line, comment-only and empty frames (table test against the old implementation).
- [x] The byte accounting for terminal history and backpressure is unchanged for multi-byte chunks.

## Invariants to keep

- Terminal output may be dropped only under bounded backpressure, with an explicit desync signal and exact snapshot recovery.
- Replay subscribes before it calculates and flushes the replay range.
- A connected SSE frame echoes the client's cursor; it must not jump the client to the latest revision before replay completes.
- Authoritative state events are never silently dropped; every missed event stays detectable.
- Every queue and ring keeps its byte and count bounds: byte lengths computed once must be the same numbers the bounds use.
- A change to a backend command or its parameters follows [`docs/architecture/version-compatibility.md`](../../docs/architecture/version-compatibility.md#domain-contracts): an in-place filter update is a new command or parameter and older peers must keep working.

## Decisions

1. **G-2, the transport for a filter change.**
   - A command that updates the filter of an existing stream by id (recommended): mirrors push subscriptions, no reconnect.
   - Move terminal events onto push topics: one mechanism. Con: a much larger change to a path with its own backpressure rules.
   - Coalesce widening as narrowing already is: small. Con: still reconnects once per burst and still desyncs the others.
2. **G-4, moving checkpoint serialisation off the event loop.**
   - Not here (recommended): to-do [8312](../../docs/todo/cross-cutting/8312-terminal-echo-under-load-follow-ups.md) task 1 tracks it. This item only removes the repeated passes.

## Done when

- [x] Opening a terminal causes no request on behalf of any other terminal.
- [x] A steady-state checkpoint serialises the screen once.
- [x] Each remaining box is ticked or struck with a dated reason.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, `mise run contract:check` if a command or
domain changes, and `mise run test:browser`. Follow the frontend-to-browser
cycle on a `dev:test` profile: open several terminals, run output in one,
open another, reload, and check the inactive-environment path. Review
preparation runs `mise run test`.

## To-dos to update

- [8312](../../docs/todo/cross-cutting/8312-terminal-echo-under-load-follow-ups.md): note the checkpoint pass count after G-4.

## Notes

### Re-check of the cited sites (2026-12-06, against `064bbf4bb`)

No finding was wrong or already fixed, so no box is struck. Drift:

- **G-2:** `node-transport.ts` unchanged at the cited lines (`eventStreamPath`
  547, `refreshSharedTerminalConnection` 941); `useTerminal.ts`
  `reconcileOnce` 708 with the acknowledgement at 758; `gateway-handlers.ts`
  `includeEventsExact` at 346; `eventMatchesSubscription` at
  `gateway-support-extra.ts:725`.
- **G-4:** 1001 moved `history.ts`: `serializedState` is at 655-678 (cited
  608-631), `enqueueOutput` at 1180-1230 and `captureCheckpoint` at 1232.
- **G-7:** as cited, plus the `JSON.stringify(change)` per change at
  `push-hub.ts:967`, which measures one change, not a frame, and stays: it is
  what keeps a frame exactly under `maxFrameBytes` when a key needs escaping.
- **G-8, G-9:** as cited (`recordEvent` at `gateway-support-core.ts:1141`).
- **G-10:** `runtime.ts:410`, `:417`, `:952-962` as cited; the `history.ts`
  measurements moved to `:1196`, `:1199`, `:1304` and `:1324`. The chunk was
  also decoded from a `Buffer` twice (`appendOutput` and `emitOutput`).
- **U-11:** as cited (`PersistentTerminal.tsx:90`, `:124-141`, callers at
  `:1643` and `:2197`).
- Not in the item: Electron main's leaf terminal router
  (`apps/desktop/electron/terminal-output-router.ts`) also reopens its
  fallback stream to change its filter. It carries output only while a leaf's
  terminal WebSocket cannot, so it was left as it is.

### Decisions taken (2026-12-06)

- **G-2 transport (Decision 1):** the recommended option. A new command,
  `set_terminal_stream_events` (`system` domain, `since: 2`, `workspace`
  access), replaces an open terminal-only stream's names by stream id. The
  gateway answers it like `push_set_subscriptions`: only for the credential
  that opened the stream, ordered by a per-stream `revision` (`stale` for an
  older one), refused when empty or outside `terminal-output-`. The stream id
  is the stream's first frame, `gateway.terminal-stream`, a transport event an
  older renderer drops. A backend that sends no id, and any refused, stale or
  failed change, take the old reconnect path; the register row is in
  `version-compatibility.md`. The command's name, bounds and result type live
  in `gateway-event-stream.ts` so the renderer's transport does not load
  Effect Schema.
- **G-2 readiness:** an added terminal's stream is announced only after the
  gateway answers `applied`, so its snapshot read (which waits for that) covers
  everything before the change. A terminal that comes back from its WebSocket
  channel is told it reconnected and reads its snapshot, as before.
- **G-4 (Decision 2):** the recommended option; nothing moved off the loop.
  The search starts at the depth that fitted last time and halves as before.
  To get depth back after output shrinks, it doubles while the output is at
  most half the target and scrollback beyond the depth exists. In the case
  where doubling would have fitted but the output is just over half the
  target, a checkpoint keeps less scrollback than the old search did and may
  set `historyTruncated` where the old one would not; the flag still tells the
  truth about the checkpoint.
- **G-7:** `PushConnectionSink.write` answers the bytes written (`number`) or
  `false`; the hub counts frame bytes from that, and measures a batch's empty
  frame arithmetically.
- **G-10:** the byte length stays that of the decoded text, as every bound
  always counted it, not of the raw buffer.

## Work log

- 2026-12-06: build pipeline on branch `gateway-terminal-work-79e4287be5c5-r1`
  (the pipeline names the branch; the ID is in the PR title). Every Work, Tests
  and Done-when box done. New tests:
  `apps/web/src/lib/native/web-gateway-terminal-stream-filter.test.ts`,
  `apps/backend/tests/gateway-terminal-stream-filter.test.ts`,
  `apps/backend/src/core/terminals/history-checkpoint.test.ts`,
  `apps/backend/src/core/terminals/runtime-output-bytes.test.ts`,
  `apps/web/src/components/terminal/legacy-terminal-buffer.test.ts`, the
  frame-count test in `push-hub.test.ts` and the parser table test in
  `gateway-event-stream.test.ts`. To-do 8312 task 1 records the pass counts;
  its status is unchanged.
