---
id: 2019
title: "Proxy and relay: compress compressible responses that declare no length"
phase: 2
plan: "V-3"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2019 · Proxy and relay: compress compressible responses that declare no length

- **Report:** [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) (V-3)
- **Depends on:** none
- **Batch:** gateway transport and compression, with [2017](2017-compressed-or-binary-request-bodies.md), [2037](2037-batch-invoke-for-bursts.md), [3001](3001-terminal-websocket-compression.md), [3002](3002-tailnet-leaf-hop-compression.md), [3003](3003-streaming-compressor-pool.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/backend/src/gateway-proxy.ts`, `apps/backend/src/core/nodes/node-relay.ts`, `gateway-relay-encoding.ts`. Read first: [remote-gateway.md](../../docs/architecture/remote-gateway.md) (compression and terminal transport).

## Goal

Chunked HTML or JSON from a proxied server is compressed for a client that asked.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| V-3 | The path proxy and the relay's client hop buffer and compress only when a length is declared; a response without one streams as identity. | `apps/backend/src/gateway-proxy.ts:311-316`; `apps/backend/src/core/nodes/node-relay.ts:654-657` | Low volume; unmeasured | reported; described as intended in the gateway doc |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Count, on the preview fixture and a relayed leaf, how many compressible responses arrive without a length. Stop if it is negligible.
- [ ] Otherwise use streaming gzip with a sync flush per chunk, inside the existing streaming slots, identity when none is free.

## Tests

- [ ] A chunked text response is delivered incrementally and compressed.
- [ ] With no free slot it is identity.
- [ ] An event stream's behaviour is unchanged.

## Invariants to keep

- Never compress a response the client did not ask for, and never send a `content-encoding` that does not describe the bytes.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Delivery stays incremental: no chunk waits for a later one.

## Decisions

1. **Slot use.**
   - **Share the streaming pool and count first (recommended)**. Pros: no new bound. Cons: takes slots from event streams, which matter more (see [3003](3003-streaming-compressor-pool.md)).
   - A separate short-lived pool. Pros: event streams unaffected. Cons: a second ceiling to size.

## Done when

- [ ] The count is in Notes, and either streaming compression exists with a test or the ticket is dropped with the figure.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:preview:browser` (preview origins and forwarding). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
