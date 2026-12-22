---
id: 2017
title: "Gateway: large uploads stop travelling as uncompressed base64"
phase: 2
plan: "W-4, T-9"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "20261212-013955-fb7f76b14144"
pr: "pending: opened by this batch's pipeline (gateway transport and compression, with previews)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Accept `content-encoding: gzip` on invoke requests behind a hello capability, with every existing byte cap applied to the decoded size and a bound on the ratio.
- [x] Compress text-heavy uploads in the node link and the browser transport when the peer advertises it.
- [x] Decide the binary route below for images and captures, which gzip does not help.

## Tests

- [x] A gzip body decodes to the same command; an oversized decoded body is refused with 413 before the command runs.
- [x] A peer that does not advertise the capability gets identity bodies.
- [x] A truncated or corrupt coded body is refused as a bad request.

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

- [x] A relayed text file transfer chunk is at least three times smaller on the wire, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Whether Tailscale Serve passes a coded request body untouched needs a real Serve route.

## Notes

**2026-12-12, sites re-opened.** `node-file-transfer.ts:185-197` still reads
4 MiB chunks (`NODE_FILE_CHUNK_BYTES`) and sends each as `contentBase64`.
`node-link.ts` built the invoke body at what was `:600-602` (now in
`request`). `capture-commit.ts:252-271` still stages each annotation image as
base64 through `assetStage`. `useNativeComposeBarPaste.ts:304-319` still
writes a pasted image as base64 through `writeContainerFile` or
`writeLocalFile`. No drift beyond line numbers. Every browser path goes
through the node transport's `invokeImmediately`. Electron's own window goes
over IPC and crosses no network.

**Figures (computed 2026-12-12, Bun 1.4.4, gzip level 6).** Each body is the
invoke JSON with the payload as `contentBase64`, as the transfer sends it.

| Payload | Bytes | Sent before (base64 JSON) | Sent coded | Coded against sent | Coded against the bytes |
| --- | --- | --- | --- | --- | --- |
| 334 repository text files over 4 KiB (`apps/backend/src`, `docs/architecture`, `apps/web/src/components`) | 6,489,638 | 8,691,384 | 2,692,890 | 3.23 times smaller (median per file 2.84, 10th percentile 2.24) | 0.41 |
| `gateway-support-core.ts` (81,316 B) | 81,316 | 108,467 | 35,358 | 3.07 times smaller | 0.43 |
| 1 MiB of random bytes | 1,048,576 | 1,398,147 | 1,053,104 | 1.33 times smaller | 1.004 |
| A 342,312 B PNG | 342,312 | 456,459 | 336,296 | 1.36 times smaller | 0.98 |

Coding costs about 13.5 ms of CPU per MiB of body at level 6 (level 1: 7.4 ms,
but random base64 then stays at 1.33 times its bytes). The done-when figure is
met on the bytes sent across the corpus (3.23 times); a single small file can
fall below 3 (median 2.84), because base64 hides repeats that gzip would find
in the text itself: the same files as UTF-8 text in JSON would code 5.25 times
smaller than today's base64. That would need a text field on the file
commands, a contract change outside this ticket.

**Decision applied: gzip request bodies now; no binary route (the recommended
option).** gzip's Huffman stage takes base64 back to about its 6 bits per
character, so an image or capture sent coded is within 2 % of its binary size.
The binary route's only gain, the base64 third, is already recovered, so its
new authenticated route, limits and relay path are not worth adding.

**What changed.**

- The hello advertises `coded-invoke-bodies` (`BACKEND_CAPABILITIES`).
- `/__orkestrator/invoke` decodes `content-encoding: gzip` after
  authentication (`readCodedRequestBody`). The 48 MiB cap and each
  per-command limit apply to the decoded bytes. A body may decode to at most
  256 times its coded size (`MAX_CODED_INVOKE_BODY_RATIO`), with 413 past
  either bound. A corrupt, truncated or trailing-garbage body is a 400, and
  any other coding is a 415. `Content-Encoding` joins the CORS allowed headers.
- A command node's `NodeLink` and the browser's node transport code a body of
  16 KiB or more (`CODED_INVOKE_BODY_MIN_BYTES`) for a peer whose hello
  advertises it, and only when it saves a tenth and stays within the ratio
  (`codedInvokeBodyWorthSending`). The browser uses `CompressionStream` and
  sends identity while the page is hiding. A later hello without the
  capability turns it off.
- The relay decodes a coded invoke under the same bounds to apply its
  allowlist, forwards the coded bytes to a leaf that advertises the
  capability, and forwards the decoded body without the header to any other.
- `/__orkestrator/metrics` counts coded bodies with their wire and decoded
  bytes. A route's request bytes are now the bytes on the wire.

**Tests.** `apps/backend/tests/gateway-coded-invoke-bodies.test.ts` (hello,
decode, identity, per-command limit on decoded bytes, cap and ratio, corrupt
and truncated bodies, 415, authentication first, CORS),
`apps/backend/src/core/nodes/node-relay-coded-invoke.test.ts`,
`apps/backend/src/core/nodes/node-link.test.ts` (capable and older nodes,
small bodies), `apps/web/src/lib/native/node-transport.test.ts` and
`packages/protocol/src/backend-profile.test.ts`.

**Doc.** `docs/architecture/remote-gateway.md` (compression section) and a
register row in `docs/architecture/version-compatibility.md`.

Whether Tailscale Serve passes a coded request body untouched needs a real
Serve route; it is on the manual-test checklist
(`docs/todo/manual-test/7568-manual-test-checklist.md`).
