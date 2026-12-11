---
id: 2037
title: "Gateway: one request for commands the client issues together"
phase: 2
plan: "W-3"
status: not-started
depends_on: [1012, 2013, 2014]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2037 · Gateway: one request for commands the client issues together

- **Report:** [W. Gateway transport](../../docs/reports/2026-12-11-network-bytes-review.md#w-gateway-transport) (W-3)
- **Depends on:** [1012](1012-narrower-small-reads.md), [2013](2013-pane-layout-selection-intent.md), [2014](2014-files-panel-one-request-per-tick.md)
- **Batch:** gateway transport and compression, with [2017](2017-compressed-or-binary-request-bodies.md), [2019](2019-compress-responses-without-a-length.md), [3001](3001-terminal-websocket-compression.md), [3002](3002-tailnet-leaf-hop-compression.md), [3003](3003-streaming-compressor-pool.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/src/lib/native/node-transport.ts`, the gateway invoke route, `packages/protocol` contract. Read first: [remote-gateway.md](../../docs/architecture/remote-gateway.md), [version-compatibility.md](../../docs/architecture/version-compatibility.md), [efficiency-harness.md](../../docs/development/efficiency-harness.md).

## Goal

A burst of small commands pays for one set of request headers.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| W-3 | The gateway speaks HTTP/1.1 only and every command is its own POST, so each carries its headers in full. A resync loads several snapshots and the Files panel sends N+2 requests a tick. | `apps/backend/src/gateway-lifecycle.ts:235`; `apps/web/src/lib/native/node-transport.ts:1562-1571` | About 0.7 KiB per small invoke (measured, in `remote-bandwidth.md`). Behind Tailscale Serve the client hop is HTTP/2 and most of this goes | checked for the transport; sizes from the doc |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Take a harness baseline of invokes per minute and header bytes for an idle window, a resync and a project open.
- [ ] Find out whether a batch route already exists for resource snapshots and extend it before adding another.
- [ ] Add a batch invoke behind a hello capability for read commands issued in the same tick, each answered and failed on its own.
- [ ] Keep per-command metrics, limits and authorization applied to each entry.

## Tests

- [ ] Three reads issued together become one request with three answers.
- [ ] One failing entry does not fail the others.
- [ ] A mutation is never placed in a batch.
- [ ] A backend without the capability gets single invokes.

## Invariants to keep

- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Metrics and logs stay content-free: sizes, counts and ids only.
- Mutations and anything with an idempotency key keep their own request.
- One slow entry must not hold back answers the client is waiting on: batch only what is issued together.

## Decisions

1. **Batch invoke or HTTP/2.**
   - **A batch invoke for same-tick reads (recommended)**. Pros: works on every route, including the plain HTTP/1.1 gateway. Cons: a new route and its failure rules.
   - Serve HTTP/2 from the gateway. Pros: fixes every request at once. Cons: a transport change for the terminal socket, proxies and relays, and needs TLS on every route.

## Done when

- [ ] The harness shows fewer requests and fewer header bytes for a resync, with figures in Notes. [1012](1012-narrower-small-reads.md), [2013](2013-pane-layout-selection-intent.md) and [2014](2014-files-panel-one-request-per-tick.md) land first, so this measures what is left.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
