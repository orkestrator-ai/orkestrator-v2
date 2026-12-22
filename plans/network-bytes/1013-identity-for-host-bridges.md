---
id: 1013
title: "Bridges: do not ask host bridges for gzip on loopback"
phase: 1
plan: "B-4"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 1013 · Bridges: do not ask host bridges for gzip on loopback

- **Report:** [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) (B-4)
- **Depends on:** none
- **Batch:** small backend fixes, with [1002](1002-node-summary-rows-without-opening-prompts.md), [1005](1005-pr-batch-contexts-only-when-due.md), [1006](1006-background-fetch-without-tags.md), [1007](1007-lean-tool-schemas.md), [1008](1008-lean-environment-naming-run.md), [1009](1009-conditional-small-outbound-reads.md), [1014](1014-watched-pr-sweep-only-when-notifying.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/http-bridge/transport.ts`. Read first: [bridges/AGENTS.md](../../bridges/AGENTS.md).

## Goal

The backend stops paying a gzip and a gunzip for bridge answers that never leave the machine. This saves CPU, not network bytes.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| B-4 | `Accept-Encoding: gzip` is set on every bridge fetch. Every bridge connection is `http://127.0.0.1:<port>`, container bridges included through a published port. | `apps/backend/src/core/http-bridge/transport.ts:465` | No network bytes; one compress and one decompress per large read | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Measure a large transcript read to a host bridge with and without gzip (time and CPU).
- [x] Ask host bridges for `identity` if the measurement favours it.
- [x] Leave container bridges as they are until the Docker Desktop hop is measured.

## Tests

- [x] A host bridge request carries `Accept-Encoding: identity` and a container bridge request is unchanged.
- [x] No bridge compresses an answer that was not asked for.

## Invariants to keep

- Never compress a response the client did not ask for, and never send a `content-encoding` that does not describe the bytes.
- The observe stream is still opened without an `Accept-Encoding`.

## Decisions

1. **Which bridge hops change.**
   - **Host bridges only (recommended)**. Pros: pure loopback, nothing to lose. Cons: container bridges keep the cost.
   - Every bridge. Pros: one rule. Cons: on Docker Desktop the hop crosses a user-space proxy where fewer bytes may still pay.

## Done when

- [x] The measurement is in Notes and the transport follows it.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- The Docker Desktop hop needs a machine running Docker Desktop.

## Notes

2026-12-12, branch `network-bytes-fixes-fef058474588-r1`.

**Drift.** `authHeaders` in `apps/backend/src/core/http-bridge/transport.ts` still set `Accept-Encoding: gzip` on every bridge request (now line 462, cited 465). `bridgeEventStreamFetch` still deletes the header for the observe stream. Every bridge connection is `http://127.0.0.1:<port>`, as reported. `BridgeConnection` had no field that told a host bridge from a container one: native-agent sets `containerId` for containers, but the build pipeline, graph, review and planning connections do not, so `containerId` could not be the signal.

**Measurement** (this host, Bun 1.4.5, loopback, a separate server process, a synthetic transcript of text and tool-output parts; 40 reads after 5 warm-up reads, median and p90 wall time, CPU per read from `process.cpuUsage` on each side). "hono" is the `compress()` middleware the Claude and Codex bridges use; "zlib-6" is the `node:zlib` gzip level 6 the ACP, Cursor and Pi bridges use.

| Body | Server | gzip median / p90 | identity median / p90 | client CPU gzip / identity | bridge CPU gzip / identity |
| --- | --- | --- | --- | --- | --- |
| 256 KiB | hono | 9.7 / 10.1 ms | 0.7 / 0.9 ms | 0.8 / 0.7 ms | 9.3 / 0.1 ms |
| 256 KiB | zlib-6 | 10.0 / 11.5 ms | 0.3 / 0.6 ms | 0.7 / 0.4 ms | 9.2 / 0.05 ms |
| 2 MiB | hono | 42.1 / 43.9 ms | 2.6 / 3.1 ms | 5.1 / 2.9 ms | 38.5 / 0.8 ms |
| 2 MiB | zlib-6 | 63.1 / 74.2 ms | 2.7 / 4.1 ms | 5.4 / 3.0 ms | 58.2 / 1.0 ms |
| 8 MiB | hono | 173 / 199 ms | 21 / 39 ms | 29 / 15 ms | 172 / 5.7 ms |
| 8 MiB | zlib-6 | 359 / 483 ms | 8.6 / 9.9 ms | 31 / 8.4 ms | 345 / 2.3 ms |

Identity wins on every size: the read is 10 to 40 times faster, and almost all the saved time is the bridge compressing. The backend's own CPU also drops (gunzip plus parse against parse alone).

**Change.** `BridgeConnection` gains `placement?: "host" | "container"`. Every site that builds a connection to a bridge this backend spawned on the host sets `placement: "host"`: the native agent service (start and observe), the build pipeline, the graph, Multi Review and its retired-review cleanup, planning, and the Antigravity account probe. `bridgeAcceptEncoding()` answers `identity` for a host connection and `gzip` otherwise, so a container bridge, or a connection whose placement is unknown, is unchanged. The observe stream still sends no `Accept-Encoding`. The model-catalogue fetchers (`fetchCodexBridgeModelsAt`, `fetchAcpNormalizedModelsAtResult`) do not use this transport and were left as they are.

**Bridges.** Cursor, Pi and ACP already had tests that refuse gzip to a client that did not ask for it. Codex (`/messages`) and Claude (`/transcript/detail`) now have the same `identity` test, and ACP's existing negotiation test also checks an `identity` request.

**Not done.** The Docker Desktop hop was not measured: this host runs Docker Engine on Linux. Container bridges keep gzip until someone measures it on a machine running Docker Desktop.
