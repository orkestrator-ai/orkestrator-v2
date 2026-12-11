---
id: 1013
title: "Bridges: do not ask host bridges for gzip on loopback"
phase: 1
plan: "B-4"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Measure a large transcript read to a host bridge with and without gzip (time and CPU).
- [ ] Ask host bridges for `identity` if the measurement favours it.
- [ ] Leave container bridges as they are until the Docker Desktop hop is measured.

## Tests

- [ ] A host bridge request carries `Accept-Encoding: identity` and a container bridge request is unchanged.
- [ ] No bridge compresses an answer that was not asked for.

## Invariants to keep

- Never compress a response the client did not ask for, and never send a `content-encoding` that does not describe the bytes.
- The observe stream is still opened without an `Accept-Encoding`.

## Decisions

1. **Which bridge hops change.**
   - **Host bridges only (recommended)**. Pros: pure loopback, nothing to lose. Cons: container bridges keep the cost.
   - Every bridge. Pros: one rule. Cons: on Docker Desktop the hop crosses a user-space proxy where fewer bytes may still pay.

## Done when

- [ ] The measurement is in Notes and the transport follows it.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- The Docker Desktop hop needs a machine running Docker Desktop.

## Notes

None yet.
