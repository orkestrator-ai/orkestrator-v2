---
id: 2017
title: "Gateway: large uploads stop travelling as uncompressed base64"
phase: 2
plan: "W-4, T-9"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2017 · Gateway: large uploads stop travelling as uncompressed base64

- **Report:** [W. Gateway transport](../../docs/reports/2026-12-11-network-bytes-review.md#w-gateway-transport), [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) (W-4, T-9)
- **Depends on:** none
- **Batch:** gateway transport and compression, with [2019](2019-compress-responses-without-a-length.md), [2037](2037-batch-invoke-for-bursts.md), [3001](3001-terminal-websocket-compression.md), [3002](3002-tailnet-leaf-hop-compression.md), [3003](3003-streaming-compressor-pool.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/backend/src/gateway-support-core.ts` (request body reader), `apps/web` transport, backend `core/nodes/node-file-transfer.ts`. Read first: [remote-gateway.md](../../docs/architecture/remote-gateway.md), [version-compatibility.md](../../docs/architecture/version-compatibility.md).

## Goal

A file chunk, a capture or a pasted image crosses the network near its real size.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| W-4 | Request bodies are never compressed and binary payloads ride as base64 in JSON: node file transfer in 4 MiB chunks, annotation captures up to 8 MiB. | `apps/backend/src/core/nodes/node-file-transfer.ts:185-197`; `apps/backend/src/core/nodes/node-link.ts:600-602`; `apps/web/src/lib/web-annotations/capture-commit.ts:252-271` | 104,287 B sent against 21,597 B gzipped for a 78 KiB source file (computed); 1.33 times for binary data | reported |
| T-9 | A pasted image is uploaded as base64 in an uncompressed body. | `apps/web/src/hooks/useNativeComposeBarPaste.ts:304-319` | A third more than the image, up to 8 MiB | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Accept `content-encoding: gzip` on invoke requests behind a hello capability, with every existing byte cap applied to the decoded size and a bound on the ratio.
- [ ] Compress text-heavy uploads in the node link and the browser transport when the peer advertises it.
- [ ] Decide the binary route below for images and captures, which gzip does not help.

## Tests

- [ ] A gzip body decodes to the same command; an oversized decoded body is refused with 413 before the command runs.
- [ ] A peer that does not advertise the capability gets identity bodies.
- [ ] A truncated or corrupt coded body is refused as a bad request.

## Invariants to keep

- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Per-command body limits still apply to decoded bytes.
- Authentication runs before any body is decoded.

## Decisions

1. **Binary payloads.**
   - **Gzip request bodies now; a binary upload route later if the size histogram shows a need (recommended)**. Pros: one small mechanism; text transfers shrink about five times. Cons: images keep the base64 third.
   - A binary upload route as well. Pros: removes the base64 third for images and captures. Cons: a new authenticated route, its own limits and its relay path.

## Done when

- [ ] A relayed text file transfer chunk is at least three times smaller on the wire, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Whether Tailscale Serve passes a coded request body untouched needs a real Serve route.

## Notes

None yet.
