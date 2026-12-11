---
id: 3002
title: "Federation: stop treating a tailnet leaf as a LAN for compression"
phase: 3
plan: "F-1"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Read the 2026-12-05 efficiency review's G-1 and its fix (`git show 57152c1e1:docs/reports/2026-12-05-efficiency.md`), which chose identity to save CPU, and record the CPU figure it relied on.
- [ ] Pass the leaf's coded bytes through to the client without decoding when the client accepts the same coding and the relay does not rewrite the body.
- [ ] Where the relay must read the body, ask for a coding unless the route is loopback, private, link-local or `.local`/`.lan`.
- [ ] Apply the same rule to the command node's own event subscriptions and the multiplexed stream.
- [ ] Update the compression section of `remote-gateway.md`.

## Tests

- [ ] A relayed read from a `100.64.0.0/10` or `.ts.net` leaf is requested with a coding.
- [ ] A pass-through answer reaches the client with the leaf's bytes and its `content-encoding`.
- [ ] A client that did not ask for that coding gets a decoded or re-coded body.
- [ ] A loopback or private-address leaf is still asked for identity.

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

- [ ] A relayed transcript read over a tailnet-addressed route transfers within 15 % of the coded size, with CPU per request before and after in Notes, and the doc updated.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Two real machines on a tailnet are needed to confirm the gain on a real link; two `dev:test` profiles on one host prove only the negotiation.

## Notes

None yet.
