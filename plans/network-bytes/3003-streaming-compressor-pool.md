---
id: 3003
title: "Gateway: the busiest streams get the compressors"
phase: 3
plan: "W-2"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "20261212-013955-fb7f76b14144"
pr: "pending: opened by this batch's pipeline (gateway transport and compression, with previews)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Measure retained heap per streaming compressor at the current settings and at a smaller window and memory level. The ceiling is a settled bound, so this figure comes first.
- [x] Expose how often a stream starts uncompressed for lack of a slot, as a content-free counter.
- [x] Apply the decision below.

## Tests

- [x] With every slot held by quiet streams, a new terminal stream is compressed under the chosen rule.
- [x] Total compressor memory stays under the stated bound at the new ceiling.
- [x] A stream that starts uncompressed stays valid for a client that asked for gzip.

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

- [x] The heap figures and the new ceiling are in Notes and in `remote-gateway.md`, with a test at the ceiling.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- How often real use reaches the ceiling is unknown until the counter runs on a working profile.

## Notes

**2026-12-12, sites re-opened.** `MAX_CONCURRENT_STREAMING_COMPRESSIONS = 8`
was still at `apps/backend/src/gateway-support-core.ts:318`, and the relay's
event-stream slot request at `apps/backend/src/gateway-relay-encoding.ts:119-123`.
Drift: a content-free refusal counter already existed
(`compression.streamingDeclined` in `/__orkestrator/metrics`), but it did not
say which kind of stream was refused, so a terminal or relayed stream left
uncompressed could not be told from a main stream. Three code paths built a
streaming gzip each with their own options (`GzipEventClientWriter`,
`createSseGzipCompressor`, `GzipRelaySink`), all at zlib's defaults with
64 KiB output chunks.

**Heap figures (measured 2026-12-12, Bun 1.4.4, Linux x64).**
`apps/backend/scripts/streaming-compressor-memory.ts`, one setting per
process, compressors opened from 32 to 288 after a 316,645 B build-log burst
each; the figure is the growth per compressor between the two counts, three
runs:

| Setting (window bits : memory level, output chunk) | Resident per compressor | JS heap per compressor | Build log ratio | Agent events ratio |
| --- | --- | --- | --- | --- |
| 15 : 8, 64 KiB (before) | 381 to 388 KiB | 69 KiB | 8.04 | 8.79 |
| 14 : 7, 16 KiB | 263 to 278 KiB | 21 KiB | 7.96 | 8.61 |
| 13 : 7, 16 KiB (chosen) | 241 to 248 KiB | 21 KiB | 7.93 | 8.40 |
| 12 : 6, 16 KiB | 229 to 238 KiB | 21 KiB | 7.98 | 8.09 |

The old pool held 8 x about 384 KiB = about 3.0 MiB at its ceiling. The new
one holds 12 x about 244 KiB = about 2.9 MiB. zlib's own state (window, hash
tables, one output chunk) goes from 8 x 320 KiB = 2.5 MiB to 12 x 112 KiB =
1.3 MiB.

**Decision applied: smaller window, higher ceiling, same memory (the
recommended option).** Every streaming compressor now comes from
`createStreamingGzip` (8 KiB window, memory level 7, 16 KiB chunks), and the
ceiling is 12. The ticket allowed this only within the bound the pool already
spends, which it is, so no user decision was needed. 12 : 6 saves a little
more memory but loses 8 % on agent events; 13 : 7 loses 1 % on build output
and 4 % on agent events. A ceiling above 12 would spend more memory than the
pool did, so it was not taken.

**Counter.** `compression.streamingByKind` counts starts and refusals per kind
(`events`, `terminal`, `proxied`, `relayed`, `unsized-body`), counts only.

**Tests.** `apps/backend/tests/gateway-events.test.ts` ("compresses a
terminal stream behind eight quiet streams and counts one refused at the
ceiling"): eight quiet compressed main streams, then a terminal stream is
gzip; at the ceiling a terminal stream is identity with no
`content-encoding`, readable as plain text, and counted as `terminal`
declined. `apps/backend/tests/gateway-support-extra.test.ts`: the pool's zlib
state at the ceiling stays under `STREAMING_COMPRESSION_STATE_BUDGET_BYTES`
(the earlier pool's 2.5 MiB), the per-kind counts, and a sync-flushed
stream that decodes per write and ends with a trailer.

**Doc.** `docs/architecture/remote-gateway.md` (compression section) and
`docs/development/remote-bandwidth.md` ("What is settled") carry the figures
and the new ceiling.

How often real use reaches the ceiling is still unknown until the counter runs
on a working profile.
