---
id: 3001
title: "Terminal WebSocket: compress messages for leaf terminals"
phase: 3
plan: "W-1"
status: in-progress
depends_on: []
owner: "claude"
branch: "optimize-data-transfer-90363530e8b7-r1"
pr: ""
updated: 2026-12-22
---

# 3001 · Terminal WebSocket: compress messages for leaf terminals

- **Report:** [W. Gateway transport](../../docs/reports/2026-12-11-network-bytes-review.md#w-gateway-transport) (W-1)
- **Depends on:** none
- **Batch:** gateway transport and compression, with [2017](2017-compressed-or-binary-request-bodies.md), [2019](2019-compress-responses-without-a-length.md), [2037](2037-batch-invoke-for-bursts.md), [3002](3002-tailnet-leaf-hop-compression.md), [3003](3003-streaming-compressor-pool.md). See the [index](0000-index.md#batches).
- **Size:** L
- **Area:** `apps/backend/src/terminal-websocket-server.ts`, `packages/protocol/src/node/preview-websocket.ts` (Electron main's client), `apps/web/src/lib/node-scope/node-clients.ts`. Read first: [remote-bandwidth.md](../../docs/development/remote-bandwidth.md) ("If the WebSocket becomes the terminal transport"), [remote-gateway.md](../../docs/architecture/remote-gateway.md), [terminal-latency.md](../../docs/development/terminal-latency.md).

## Goal

Terminal output to a leaf workspace crosses the network compressed, as it does on the event stream.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| W-1 | Every node client for a leaf workspace defaults to the terminal WebSocket, and Electron main does the same for a desktop window. The server sets no message compression and main's client negotiates no extension. | `apps/web/src/lib/node-scope/node-clients.ts:490`; `apps/backend/src/terminal-websocket-server.ts:229-234`; `packages/protocol/src/node/preview-websocket.ts:12` | A 4,000-line build burst is 239 KiB over the WebSocket against 19 KiB over gzip SSE; on a 512 kbit/s link 3.9 s against 0.4 s (measured in the repository, on one host) | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Measure Bun's per-socket zlib memory with and without context takeover at 1, 8 and 32 sockets. `remote-bandwidth.md` flags this as unknown, and it decides the bound.
- [x] Follow the six steps that doc lists: `perMessageDeflate` for messages above about 1 KiB, no context takeover, a bound on compressor memory with an uncompressed fallback past it.
- [x] Negotiate and inflate the extension in main's hand-written client, or keep that client uncompressed and say so.
- [x] Rerun the bandwidth and latency harness cells for the terminal and update both docs, including the sentence that the socket is uncompressed "while it is opt-in".

## Tests

- [x] A burst over the socket is compressed when negotiated and byte-identical after inflation.
- [x] A client that offers no extension gets uncompressed frames.
- [x] Past the memory bound a new socket runs uncompressed and says so in metrics.
- [x] Keystroke echo latency in the harness stays within its present budget.

## Invariants to keep

- Terminal output stays a hint over the terminal snapshot, with the existing desync signal and exact snapshot recovery.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Metrics and logs stay content-free: sizes, counts and ids only.
- Small interactive messages are not delayed to improve the ratio.

## Decisions

1. **How to compress leaf terminal output.**
   - **`permessage-deflate` without context takeover, above 1 KiB (recommended)**. Pros: the route the doc already designed; bounded memory per socket. Cons: a lower ratio than a shared context, and main's client needs inflate support.
   - Move leaf terminals back to the gzip event stream. Pros: compression already works there. Cons: gives up the socket's latency, which is why leaves use it.
   - Context takeover. Pros: best ratio. Cons: a zlib window held per socket for its whole life.

## Done when

- [x] The build-burst cell of the bandwidth matrix is within twice the event stream's bytes, and both docs carry the new figures and the changed decision.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow); `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing here was measured between two real machines. A run across a real link (two hosts) is a manual check.

## Notes

**2026-12-22, decided and built.** The user approved the recommended option:
`permessage-deflate`, no context takeover, the default window, a 1 KiB
threshold, and inflate in Electron main's client. It is uncommitted work on
the branch above, so the status is `in-progress` until a pull request carries
it.

- *Bound.* 32 compressed sockets process-wide
  (`TERMINAL_WEBSOCKET_MAX_COMPRESSED_SOCKETS`); past it a socket opens
  uncompressed and counts in `compressionDeclined`.
- *Difference from the doc's six steps.* The doc proposed a small window. The
  baseline below showed that a small window costs more memory under Bun, so
  the window is the default and an offer that demands a server window is
  served uncompressed.
- *Mode.* Negotiated in mode `on` only. `body` is the rollback for streams and
  covers this too.
- *Figures.* A steady build log is 768 KiB/min against 4,241 uncompressed and
  456 on the event stream (1.7 times), and interactive output is unchanged at
  0.1 / 0.2 ms p50 / p95
  ([Terminal WebSocket compression](../../docs/development/remote-bandwidth.md#terminal-websocket-compression)).
- *Memory on Bun 1.5.0.* 1 to 32 sockets after the build burst, three runs each:
  134–141 KiB resident per socket uncompressed, 140–147 KiB with deflate.
- *Keystrokes.* `terminal-input-costs.ts`, 200 keys, four runs each way: median
  key-to-result time 0.13–0.21 ms in `body` (uncompressed) and 0.14–0.23 ms in
  `on`.
- *Not run.* The live two-client spec, any link between two machines, and
  `mise run test:agent:electron`: Electron cannot start on the build host
  (`libgtk-3.so.0` is missing). Main's client is covered by its own tests and
  one against a real gateway under Bun, not inside Electron.

**2026-12-12, blocked on the user's decision.** This ticket reopens the
settled decision in
[remote-bandwidth.md](../../docs/development/remote-bandwidth.md) ("No
`permessage-deflate` for the terminal WebSocket while it is opt-in"). The
batch brief asked for the baseline figures only, with no change in behaviour,
so no code was changed. The two boxes ticked above are the ones this pass
finished. The terminal socket still sends uncompressed frames.

**Sites re-opened, no drift.**
- `apps/web/src/lib/node-scope/node-clients.ts:490` still defaults a leaf's
  node client to `terminalTransport: "websocket"`.
- `apps/backend/src/terminal-websocket-server.ts:229-234` still builds the
  `WebSocketServer` with no `perMessageDeflate`.
- `packages/protocol/src/node/preview-websocket.ts:12` still says the
  hand-written client never negotiates an extension.

**Baseline, measured 2026-12-12 on one host (loopback).** The first runs used Bun 1.4.5, the binary on the host's `PATH`, three runs each. They were repeated on the repository's pinned Bun 1.4.4 (`mise exec`), two runs each. Both are shown.

*Method.*
- A server process ran Bun's built-in `ws` through `node:http`
  `handleUpgrade`, as `TerminalWebSocketGateway` does.
- A second process ran Bun `WebSocket` clients, which offer the extension,
  through a TCP proxy that counted the bytes from server to client.
- Each socket received the 4,000-line build burst from the 3003 probe: 182
  messages of about 1.7 KiB, 316,645 B in all.
- The clients opened 1 socket, then 8, then 32, held open as they went. After
  each step the server collected garbage twice and reported resident memory
  and heap.
- Each setting was run three times, each in fresh processes.
- "Retained extra per socket" is the growth from 1 to 32 sockets, divided by
  31, minus the same figure with no extension.

| Setting | Bytes on the wire per burst | Against no extension | Resident per socket, 1 to 32 (1.4.5 / 1.4.4) | Retained extra per socket (1.4.5 / 1.4.4) |
| --- | ---: | ---: | ---: | ---: |
| No extension (today) | 317,508 | 1× | 54–61 / 45–48 KiB | — |
| Deflate, no context takeover, default window (15) | 56,073 | 5.66× smaller | 44–57 / 55–69 KiB | about 0 / 10–20 KiB |
| Deflate, no context takeover, `serverMaxWindowBits: 10` (the doc's 2026-11-05 probe) | 55,363 | 5.73× smaller | 188–199 / 198–203 KiB | about 135 / 150 KiB |
| Deflate with context takeover (window 15) | 39,538 | 8.03× smaller | 333–336 / 343–345 KiB | about 278 / 297 KiB |

Bytes on the wire were identical on both versions.

Heap grew by 11–12.5 KiB per socket in every setting. The zlib state is native
memory, outside the heap.

- **Comparison with the event stream.** The same burst as gzip SSE frames (a
  JSON data line per write, through the 3003 compressor: window 13, memLevel 7,
  sync flush per write) is 40,138 B from 338,193 B. So deflate without context
  takeover would be 1.40× the event stream's bytes, inside the ticket's
  "within twice" target. With context takeover it would be 0.99×.
- **The window-size result is not what the doc assumed.** The doc proposed a
  small window. Under Bun, a non-default window keeps about 135–150 KiB per
  socket alive after the burst. The default window with no context takeover
  kept 0–20 KiB beyond an uncompressed socket, which suggests a shared
  compressor. At the gateway's socket limit, context takeover would cost about
  280–300 KiB per socket for as long as the socket is open.
- **What was not measured.**
  - Peak memory while many sockets compress at the same moment.
  - CPU. The doc's earlier probe gave roughly 30 ms of send CPU per MB.
  - Keystroke latency.
  - A real link between two machines.
- **Electron main's client.** The hand-written client in
  `preview-websocket.ts` cannot inflate. A desktop window's leaf terminals
  would stay uncompressed until it negotiates `permessage-deflate` and inflates
  each message: raw inflate after appending `00 00 ff ff`, bounded by
  `maxPayload`.

**Recommendation.** Make the decision: compress leaf terminal sockets with
`permessage-deflate` with no context takeover in either direction, the
**default** window and a threshold of about 1 KiB. Small keystroke echoes are
then sent as they are, and a burst is about 5.7 times smaller, within 1.4 times
of the event stream. Keep the doc's process-wide ceiling with an uncompressed
fallback as a guard, although this measurement shows at most about 20 KiB
retained per socket at this setting. Add inflate to main's client in the same change, so desktop
windows gain too. Reject context takeover: it saves a further 30 % of a burst
for about 280–300 KiB held per socket for the socket's life. Reject the small
window under Bun.

The two-machine check is in
[7568-manual-test-checklist.md](../../docs/todo/manual-test/7568-manual-test-checklist.md).
