---
id: 3003
title: "Gateway: the busiest streams get the compressors"
phase: 3
plan: "W-2"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 3003 · Gateway: the busiest streams get the compressors

- **Report:** [W. Gateway transport](../../docs/reports/2026-12-11-network-bytes-review.md#w-gateway-transport) (W-2)
- **Depends on:** none
- **Batch:** gateway transport and compression, with [2017](2017-compressed-or-binary-request-bodies.md), [2019](2019-compress-responses-without-a-length.md), [2037](2037-batch-invoke-for-bursts.md), [3001](3001-terminal-websocket-compression.md), [3002](3002-tailnet-leaf-hop-compression.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/backend/src/gateway-support-core.ts`, `apps/backend/src/gateway-relay-encoding.ts`. Read first: [remote-gateway.md](../../docs/architecture/remote-gateway.md), [remote-bandwidth.md](../../docs/development/remote-bandwidth.md).

## Goal

A terminal or relayed stream is not left uncompressed for its whole life because quiet streams hold every slot.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| W-2 | The streaming compressor ceiling is 8 for the process. A browser holds two streams, and relayed and multiplexed node streams share the pool, so it fills sooner than the documented four browsers. A stream past it runs uncompressed for its whole life. | `apps/backend/src/gateway-support-core.ts:318`; `apps/backend/src/gateway-relay-encoding.ts:119-123` | 8 to 13 times more bytes on the stream that lost (measured ratios) | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Measure retained heap per streaming compressor at the current settings and at a smaller window and memory level. The ceiling is a settled bound, so this figure comes first.
- [ ] Expose how often a stream starts uncompressed for lack of a slot, as a content-free counter.
- [ ] Apply the decision below.

## Tests

- [ ] With every slot held by quiet streams, a new terminal stream is compressed under the chosen rule.
- [ ] Total compressor memory stays under the stated bound at the new ceiling.
- [ ] A stream that starts uncompressed stays valid for a client that asked for gzip.

## Invariants to keep

- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Never compress a response the client did not ask for, and never send a `content-encoding` that does not describe the bytes.
- Metrics and logs stay content-free: sizes, counts and ids only.
- A stream's coding never changes after its headers are sent.

## Decisions

1. **How to stop quiet streams starving busy ones.**
   - **Smaller per-stream window and a higher ceiling within the same memory (recommended)**. Pros: no stream is refused sooner than today; no priority logic. Cons: a slightly lower ratio per stream.
   - Reserve slots for terminal and relayed streams. Pros: the largest streams always compress. Cons: a main stream may run uncompressed instead.
   - Leave it. Pros: nothing to tune. Cons: a fifth browser or a few leaves fill the pool.

## Done when

- [ ] The heap figures and the new ceiling are in Notes and in `remote-gateway.md`, with a test at the ceiling.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- How often real use reaches the ceiling is unknown until the counter runs on a working profile.

## Notes

None yet.
