---
id: 2019
title: "Proxy and relay: compress compressible responses that declare no length"
phase: 2
plan: "V-3"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "20261212-013955-fb7f76b14144"
pr: "pending: opened by this batch's pipeline (gateway transport and compression, with previews)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Count, on the preview fixture and a relayed leaf, how many compressible responses arrive without a length. Stop if it is negligible.
- [x] Otherwise use streaming gzip with a sync flush per chunk, inside the existing streaming slots, identity when none is free.

## Tests

- [x] A chunked text response is delivered incrementally and compressed.
- [x] With no free slot it is identity.
- [x] An event stream's behaviour is unchanged.

## Invariants to keep

- Never compress a response the client did not ask for, and never send a `content-encoding` that does not describe the bytes.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Delivery stays incremental: no chunk waits for a later one.

## Decisions

1. **Slot use.**
   - **Share the streaming pool and count first (recommended)**. Pros: no new bound. Cons: takes slots from event streams, which matter more (see [3003](3003-streaming-compressor-pool.md)).
   - A separate short-lived pool. Pros: event streams unaffected. Cons: a second ceiling to size.

## Done when

- [x] The count is in Notes, and either streaming compression exists with a test or the ticket is dropped with the figure.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:preview:browser` (preview origins and forwarding). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

**2026-12-12, sites re-opened.** `gateway-proxy.ts:311-316` still buffered
and compressed only a body with a declared length (`shouldBufferBody`), and
`node-relay.ts:654-657` still returned to plain streaming when the leaf
declared none (`relayEncoded`). The behaviour was as the report described;
the gateway doc called it intended ("A response without a declared length
streams immediately").

**Count (2026-12-12).** Each response was requested with
`accept-encoding: identity` and its headers read.

- The preview fixture (`test-fixtures/preview-app/server.ts`, run under Bun
  1.4.4), 16 paths: all 14 compressible responses (HTML, CSS, JavaScript,
  JSON, source maps, plain text) arrived chunked with no length, because the
  fixture writes the head and then ends the body, as many plain Node servers
  do.
- A Vite 8.3.8 dev server with an HTML page, two modules and a stylesheet,
  6 requests including `/@vite/client` (223,449 B): every one had a
  `Content-Length`.
- A relayed leaf passes on what its own path proxy got from the application,
  so it has the same split; the leaf gateway's own invoke and hello answers
  carry a length.

Not negligible for servers that answer like the fixture, so the ticket went
ahead.

**Decision applied: share the streaming pool and count first (the
recommended option).** A chunked compressible body takes a streaming slot of
its own kind, `unsized-body`, counted in `compression.streamingByKind`. The
pool is the larger one from [3003](3003-streaming-compressor-pool.md)
(twelve slots in the memory eight held), so no new bound was added. Only the
`on` mode does this; `body` mode keeps such bodies identity, since `on` is the
mode that runs streaming compressors.

**What changed.** The path proxy (`gateway-proxy.ts`) codes a compressible,
transformable body with no length as gzip with a sync flush per chunk when the
client asked for gzip and a slot is free. It keeps a weak tag derived from the
application's (`W/"<tag>|ork:<w|s>:gzip"`). Otherwise the body is identity,
as before. The relay (`node-relay.ts`, `gateway-relay-encoding.ts`
`openBodyStream`) does the same on the client hop, with the `ork-relay` tag
for a loopback preview. `no-transform`, binary types, ranges, `HEAD` and
bodyless statuses are untouched. A body under 1 KiB gains about 20 bytes of
gzip framing, because the coding is chosen from the headers, before any of
the body is seen.

**Tests.** `apps/backend/tests/gateway-proxy-unsized-compression.test.ts`
(chunks delivered one by one and compressed, the derived tag, slot release on
end; identity with no free slot, for a client that did not ask, for binary
and `no-transform` responses, and in `body` mode) and
`apps/backend/tests/gateway-relay-compression.test.ts` (a relayed chunked
text body gzip per chunk and identity with no free slot; an unknown-length
pre-coded body now re-coded by the command node and still delivered before
its end). The existing proxied and relayed event stream tests pass unchanged.

**Doc.** `docs/architecture/remote-gateway.md` (compression section).
