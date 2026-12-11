---
id: 3001
title: "Terminal WebSocket: compress messages for leaf terminals"
phase: 3
plan: "W-1"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Measure Bun's per-socket zlib memory with and without context takeover at 1, 8 and 32 sockets. `remote-bandwidth.md` flags this as unknown, and it decides the bound.
- [ ] Follow the six steps that doc lists: `perMessageDeflate` for messages above about 1 KiB, no context takeover, a bound on compressor memory with an uncompressed fallback past it.
- [ ] Negotiate and inflate the extension in main's hand-written client, or keep that client uncompressed and say so.
- [ ] Rerun the bandwidth and latency harness cells for the terminal and update both docs, including the sentence that the socket is uncompressed "while it is opt-in".

## Tests

- [ ] A burst over the socket is compressed when negotiated and byte-identical after inflation.
- [ ] A client that offers no extension gets uncompressed frames.
- [ ] Past the memory bound a new socket runs uncompressed and says so in metrics.
- [ ] Keystroke echo latency in the harness stays within its present budget.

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

- [ ] The build-burst cell of the bandwidth matrix is within twice the event stream's bytes, and both docs carry the new figures and the changed decision.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow); `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing here was measured between two real machines. A run across a real link (two hosts) is a manual check.

## Notes

None yet.
