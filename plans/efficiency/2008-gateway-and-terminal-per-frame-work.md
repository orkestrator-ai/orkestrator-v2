---
id: 2008
title: "Gateway and terminal: per-frame and per-chunk work"
phase: 2
plan: "G-2, G-4, G-7, G-8, G-9, G-10, U-11"
status: not-started
depends_on: [1001]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **G-2, small part.** Send `includeEventsExact=1` from the web client so the gateway uses a set lookup.
- [ ] **G-2, main part.** Update the terminal stream's filter in place, keyed by stream id, the way `push_set_subscriptions` does for push topics. Widening must not close the connection, so already-connected terminals are not marked desynced.
- [ ] **G-4.** Remember the last scrollback depth that fitted per session and start from it; skip the measuring-only `scrollback: 0` pass.
- [ ] **G-7.** Have the sink return the bytes it wrote, so the hub does not re-serialise to measure.
- [ ] **G-8.** Resolve the metric key once in `emit` and pass it to each client write.
- [ ] **G-9.** Slice the single data line directly; keep the general path for multi-line frames.
- [ ] **G-10.** Compute the chunk's byte length once and pass it down; use `timer.refresh()`.
- [ ] **U-11.** Skip the encode when `length * 3` is already under the cap.

## Tests

- [ ] Opening a second terminal leaves the first terminal's connection open and issues no snapshot read or acknowledgement for it.
- [ ] A terminal whose filter was widened in place receives events for the new session, and one narrowed stops receiving them; an event emitted during the change is not lost (subscribe before flush).
- [ ] An older backend without the in-place update still works through the reconnect path.
- [ ] A checkpoint of an unchanged-size session calls the serialiser once; one that outgrew its depth still converges under the target.
- [ ] A push flush to N clients serialises each frame once.
- [ ] `parseSseBlock` returns identical results for single-line, multi-line, comment-only and empty frames (table test against the old implementation).
- [ ] The byte accounting for terminal history and backpressure is unchanged for multi-byte chunks.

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

- [ ] Opening a terminal causes no request on behalf of any other terminal.
- [ ] A steady-state checkpoint serialises the screen once.
- [ ] Each remaining box is ticked or struck with a dated reason.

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

## Work log
