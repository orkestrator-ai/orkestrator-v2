---
id: 2037
title: "Gateway: one request for commands the client issues together"
phase: 2
plan: "W-3"
status: done
depends_on: [1012, 2013, 2014]
blocked_by: ""
owner: "pipeline e36b06c1 (gateway build)"
branch: "batch-network-reads-e36b06c118d7-r1"
pr: ""
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Take a harness baseline of invokes per minute and header bytes for an idle window, a resync and a project open.
- [x] Find out whether a batch route already exists for resource snapshots and extend it before adding another.
- [x] Add a batch invoke behind a hello capability for read commands issued in the same tick, each answered and failed on its own.
- [x] Keep per-command metrics, limits and authorization applied to each entry.

## Tests

- [x] Three reads issued together become one request with three answers.
- [x] One failing entry does not fail the others.
- [x] A mutation is never placed in a batch.
- [x] A backend without the capability gets single invokes.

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

- [x] The harness shows fewer requests and fewer header bytes for a resync, with figures in Notes. [1012](1012-narrower-small-reads.md), [2013](2013-pane-layout-selection-intent.md) and [2014](2014-files-panel-one-request-per-tick.md) land first, so this measures what is left.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

**2026-12-12, sites re-opened against main at e1da71f8d.**
`apps/backend/src/gateway-lifecycle.ts:235` is unchanged: `listen()` still
calls Node's `createServer`, so every listener is plain HTTP/1.1. The
`node-transport.ts` lines had drifted to 1585-1600 (`invokeImmediately`,
one `POST /__orkestrator/invoke` per command) with the same behaviour. The
Files panel's N+2 requests a tick were already gone ([2014](2014-files-panel-one-request-per-tick.md),
done), as were [1012](1012-narrower-small-reads.md) and
[2013](2013-pane-layout-selection-intent.md), so the baseline below measures
what was left.

**Existing batch route.** One existed: the `get_scoped_resource_snapshots`
command answers several resource snapshots, and the reconnect path already
uses it in chunks of 32. It is a command on the ordinary invoke route, not a
route of its own, and it covers only resource snapshots. It was kept as it
is. No new route was added: `/__orkestrator/invoke` was extended to accept a
`{ batch: [...] }` body behind the `invoke-batches` hello capability, and the
snapshot command now travels in a batch with the other reconnect reads.

**Decision applied: batch invoke for same-tick reads (the recommended
option).** HTTP/2 was not served. What changed:

- Contract `packages/protocol/src/invoke-batch.ts`: body and answer forms,
  bounds (16 entries, 64 KiB a body, 16 KiB an entry, 8 MiB an answer) and
  the shared allow-list of local reads. Client admission also checks for
  hot-path and encoded commands, critical fields and idempotency-like keys.
- Backend `apps/backend/src/gateway-invoke-batch.ts`, called from the invoke
  handler: each entry is checked against the registered contract
  (`commandBatchable`) and answered `{ single: true }` unless it is such a
  read; terminal, push-subscription and public-action commands always go
  alone. Each entry gets the envelope check, the grant's refusal, the
  per-command limit, the traffic monitor and per-command metrics, as alone;
  `invokeBatches` metrics count requests, entries and singles. The gateway
  runs eligible entries in order, reserves room for fallback markers and
  stops launching reads when response headroom runs low.
- Client `apps/web/src/lib/native/invoke-batcher.ts`, used by
  `node-transport.ts`: calls the domain layer marks batchable queue for one
  macrotask; a lone call is posted as an ordinary invoke. A refused or
  unreadable batch falls back to singles and turns batching off until the
  next hello.
- Command-node relay: a batch is forwarded only when every entry is
  admitted; the relayed hello adds `x-orkestrator-relay-invoke-batch: 1`, and
  a client behind a relay batches only with that header.
- Rollback: `ORKESTRATOR_INVOKE_BATCH=off` drops the capability. `dev:test`
  profiles pass it through (both profile allowlists).
- Documented in [remote-gateway.md](../../docs/architecture/remote-gateway.md#batched-invokes).

**Initial implementation harness figures (2026-12-12).** `scripts/invoke-batch-live.ts` against an
isolated `dev:test` profile (`--fixture --no-agent-credentials --headless
--agent-platforms claude`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`),
headless Chromium at 1400x900, through a loopback relay. Phases: page load
(15 s), opening the fixture project (15 s), an idle window (60 s) and a
resync: every connection cut, 3 s offline, then the stream reconnects with an
expired cursor so the gateway answers reconcile-required, as after a long
outage (15 s). Before is the same build with `ORKESTRATOR_INVOKE_BATCH=off`;
request header bytes are Chromium's `request.sizes()` for
`/__orkestrator/invoke`.

| Phase | Requests before | Requests after | Commands | Batches after | Header bytes before | Header bytes after |
| --- | --- | --- | --- | --- | --- | --- |
| Resync | 28 | 18 | 28 | 2 | 18,607 | 11,963 |
| Project open | 42 | 29 | 42 / 45 | 7 | 27,926 | 19,283 |
| Idle, per minute | 7 | 7 | 7 | 0 | 4,652 | 4,652 |
| Page load | 69 | 51 | 69 | 6 | 45,828 | 33,874 |

The resync is 36% fewer requests and header bytes (93 to 60 requests a
minute over its window); its manifest read and snapshot reads now travel in
the two batches. Response headers fell from 7,927 to 5,113 bytes. Request
bodies stay the same size (4,096 and 4,129 bytes), since each entry carries
its own body. The idle window is unchanged: its seven reads a minute are
issued on separate ticks, so none share a request, which is the intended
rule (batch only what is issued together). Project-open command counts
differ between runs by a few polls.

**Startup budget.** `apps/web/src/startup-closure.test.ts` was already over
its source budget on main (896 modules, 7,750,581 bytes against 7,750,000).
This ticket adds two modules and about 16 KB on the boot path (898 modules,
7,766,947 bytes), so the budget was raised to 903 modules and 7,770,000
bytes with that reason beside it.

**Browser suite (2026-12-12).** `mise run test:browser`: 2,156 passed,
168 skipped, 2 failed. Both failures are `e2e/KeyInformationTab.spec.ts:167`
"hydration error is visible and recoverable" (desktop and mobile): the page
shows the loaded brief instead of "Could not load key information.". It
fails the same way run alone, and also with this ticket's renderer changes
(`node-transport.ts`, `command-client.ts`, `domain-api.ts`,
`typed-invoke.ts`) reverted to main, so it is not caused by batching; the
fixture talks to `window.orkestrator`, which never batches. Not fixed here.

**Initial implementation commit.** One commit on `batch-network-reads-e36b06c118d7-r1` with 2037 in
the subject.
