---
id: 3002
title: "Federation: stop treating a tailnet leaf as a LAN for compression"
phase: 3
plan: "F-1"
status: in-progress
depends_on: []
owner: "claude"
branch: "optimize-data-transfer-90363530e8b7-r1"
pr: ""
updated: 2026-12-22
---

# 3002 · Federation: stop treating a tailnet leaf as a LAN for compression

- **Report:** [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) (F-1)
- **Depends on:** none
- **Batch:** gateway transport and compression, with [2017](2017-compressed-or-binary-request-bodies.md), [2019](2019-compress-responses-without-a-length.md), [2037](2037-batch-invoke-for-bursts.md), [3001](3001-terminal-websocket-compression.md), [3003](3003-streaming-compressor-pool.md). See the [index](0000-index.md#batches).
- **Size:** L
- **Area:** `apps/backend/src/core/nodes/node-relay.ts`, `node-event-stream.ts`, `node-event-multiplexer.ts`, `gateway-relay-encoding.ts`. Read first: [remote-gateway.md](../../docs/architecture/remote-gateway.md) (compression and terminal transport), [federation.md](../../docs/architecture/federation.md), [federation-benchmarks.md](../../docs/development/federation-benchmarks.md).

## Goal

A leaf reached over the internet answers its command node compressed, and the command node does not decode and re-encode what the client can take as it is.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| F-1 | `isLocalNetworkHost` counts Tailscale's `100.64.0.0/10`, its IPv6 range and `.ts.net` names as local, and a local HTTPS route makes the command node ask the leaf for `identity` on relayed requests, its own event subscriptions and multiplexed streams. A tailnet address is what two machines use when they are not on one LAN. | `apps/backend/src/core/nodes/node-relay.ts:212-255`, `:289-291`; `apps/backend/src/core/nodes/node-event-stream.ts:112`; `apps/backend/src/core/nodes/node-event-multiplexer.ts:386` | A relayed transcript read is 396,097 B uncompressed against 39,955 B coded (measured in commit `f5f7606ab`) | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Read the 2026-12-05 efficiency review's G-1 and its fix (`git show 57152c1e1:docs/reports/2026-12-05-efficiency.md`), which chose identity to save CPU, and record the CPU figure it relied on.
- [x] Pass the leaf's coded bytes through to the client without decoding when the client accepts the same coding and the relay does not rewrite the body.
- [x] Where the relay must read the body, ask for a coding unless the route is loopback, private, link-local or `.local`/`.lan`.
- [x] Apply the same rule to the command node's own event subscriptions and the multiplexed stream.
- [x] Update the compression section of `remote-gateway.md`.

## Tests

- [x] A relayed read from a `100.64.0.0/10` or `.ts.net` leaf is requested with a coding.
- [x] A pass-through answer reaches the client with the leaf's bytes and its `content-encoding`.
- [x] A client that did not ask for that coding gets a decoded or re-coded body.
- [x] A loopback or private-address leaf is still asked for identity.

## Invariants to keep

- Never compress a response the client did not ask for, and never send a `content-encoding` that does not describe the bytes.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- The relay never forwards a `content-encoding` the client did not accept.
- Event streams keep their sync flush, so a frame is not held back.

## Decisions

1. **How to decide that a leaf hop is worth compressing.**
   - **Pass coded bytes through, and class only loopback, private, link-local and `.local`/`.lan` as local (recommended)**. Pros: removes the command node's decode and encode as well as the bytes; a fixed rule. Cons: a tailnet between two machines on one LAN pays a little CPU on the leaf.
   - Decide per link from the heartbeat's round-trip time. Pros: right for both cases. Cons: a threshold to tune and a route whose behaviour changes while running.
   - Keep identity on tailnets. Pros: least CPU. Cons: about ten times the bytes on the links that are most often slow.

## Done when

- [x] A relayed transcript read over a tailnet-addressed route transfers within 15 % of the coded size, with CPU per request before and after in Notes, and the doc updated.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Two real machines on a tailnet are needed to confirm the gain on a real link; two `dev:test` profiles on one host prove only the negotiation.

## Notes

**2026-12-22, decided and built.** The user approved the recommended option.
It is uncommitted work on the branch above, so the status is `in-progress`
until a pull request carries it.

- *Rule.* `isLocalNetworkHost` no longer counts `100.64.0.0/10`, Tailscale's
  IPv6 range or `.ts.net`. The relay, the command node's event subscriptions
  and the multiplexed stream all read it.
- *Pass-through.* The relay asks `fetch` not to decode, and sends the leaf's
  bytes on when the client accepts the coding. Otherwise it decodes first.
- *CPU per relayed read* (one host, Bun 1.5.0, a stub leaf with fixed bytes, a
  102,407 B transcript body that brotli codes to 36,903 B, two runs of 300
  reads each, client and stub included): 1.1 and 1.5 ms before (identity leaf,
  relay codes), 0.31 and 0.53 ms after.
- *Bytes and time over a simulated link, same body.* The leaf hop falls from
  100 to 36 KiB, exactly the coded size. The median read falls from 53 to
  41 ms at 30 ms round trip and 100 Mbit/s, and from 109 to 90 ms at 80 ms and
  50 Mbit/s.
- *Not run.* A tailnet between two machines.

**2026-12-12: blocked until the user decides.** This ticket reopens the
G-1 leaf-hop decision of 2026-12-06 (commit `f5f7606ab`, "identity for a LAN
or tailnet leaf, compressed on the client hop", recorded in
[remote-gateway.md](../../docs/architecture/remote-gateway.md)). As the batch
brief asked, this pass took the baseline figures only and changed no
behaviour. `isLocalNetworkHost` and the three `accept-encoding: identity`
sites are unchanged. The ticked boxes above are the ones this pass finished.

**Sites re-opened.** The behaviour is as the report describes. The line
numbers in `node-relay.ts` moved because this batch added code above them
(2017's coded invoke bodies and 2019's unsized bodies):
- `isLocalNetworkHost` is now at `node-relay.ts:246-275`. It still classes
  `100.64.0.0/10` and `.ts.net` as local.
- The identity request is at `node-relay.ts:310`.
- `node-event-stream.ts:112` and `node-event-multiplexer.ts:386` are unchanged.
- `node-link.ts:384-385` sets `localNetwork` for any `https` route whose host
  passes that test.

**The decision's CPU figure.** The 2026-12-05 review's G-1
(`git show 57152c1e1:docs/reports/2026-12-05-efficiency.md`, lines 885-907)
proposed "send `accept-encoding: identity` to the leaf when that hop is a LAN
or tailnet". The reason it gave was that the leaf "has paid to compress"
bytes that the command node's `fetch` decodes straight away. Neither the
review nor the commit that applied it (`f5f7606ab`) gives a CPU figure. The
choice rested on that argument, not on a measurement.

**Baseline, measured 2026-12-12 on one host (Bun 1.4.4).**

*Method.*
- The body was transcript-shaped JSON, 398,600 B: rows of distinct
  architecture-doc text, so it compresses less well than a real transcript.
- Coding used the gateway's buffered settings: brotli quality 4 and gzip
  level 6.
- Each operation was run 60 times after a warm-up, three runs each.

| Step | CPU per read |
| --- | ---: |
| Brotli q4 encode | 3.5–3.7 ms |
| Brotli decode | 0.75–0.77 ms |
| Gzip 6 encode | 4.0–4.1 ms |
| Gzip decode | 0.80 ms |

On this body brotli gave 136,754 B (2.9× smaller) and gzip 137,574 B. The
report's real transcript (`f5f7606ab`, two `dev:test` profiles) was 396,097 B
against 39,955 B coded, 9.9× smaller. Encode CPU scales with input size, so
the CPU figures carry over to it.

| Leaf-hop choice for a tailnet leaf | Bytes on the leaf hop (report's transcript) | Leaf CPU | Command node CPU | Total |
| --- | ---: | ---: | ---: | ---: |
| Today: identity, coded on the client hop | 396,097 | 0 | about 3.6 ms (encode) | about 3.6 ms |
| Ask for a coding, decode and code again | 39,955 | about 3.6 ms | about 4.4 ms (decode and encode) | about 8 ms |
| Ask for a coding, pass the leaf's bytes through (recommended) | 39,955 | about 3.6 ms | about 0 | about 3.6 ms |

- **What pass-through changes.** It costs no more CPU in total than today.
  The encode moves from the command node to the leaf, and the bytes on the
  leaf hop drop about tenfold. Only the decode-and-re-encode form costs more,
  about 4.4 ms extra on the command node per 390 KB read.
- **Link time.** On a 10 Mbit/s tailnet path, 356 KB saved is about 0.28 s
  per transcript open, compared with 3.6 ms of CPU.
- **Not measured.**
  - A relayed read over a real tailnet between two machines. The two-machine
    check is in
    [7568-manual-test-checklist.md](../../docs/todo/manual-test/7568-manual-test-checklist.md).
  - Event streams. Their sync-flush gzip is per frame, and the 3003 probe
    gives its ratios.

**Recommendation.** Take the recommended option. Class only loopback, RFC
1918, link-local, ULA and `.local`/`.lan`/`.home.arpa` as local. Treat
`100.64.0.0/10`, Tailscale's IPv6 range and `.ts.net` as remote, and ask
those leaves for a coding. Pass the leaf's coded bytes through when the
client accepts the same coding and the relay does not rewrite the body. That
removes about 90 % of a transcript read's bytes on the hop most likely to be
slow, for no extra CPU in total. A tailnet between two machines on one LAN
would pay about 3.6 ms per 390 KB read on the leaf rather than on the command
node.
