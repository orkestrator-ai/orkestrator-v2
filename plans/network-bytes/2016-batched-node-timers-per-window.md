---
id: 2016
title: "Federation: one lease renewal and one usage read per window"
phase: 2
plan: "F-4"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2016 · Federation: one lease renewal and one usage read per window

- **Report:** [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) (F-4)
- **Depends on:** none
- **Batch:** federation summaries and polls, with [1002](1002-node-summary-rows-without-opening-prompts.md), [2003](2003-conditional-node-summaries.md), [2015](2015-fewer-idle-requests-per-leaf.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web/src/lib/federation/node-events.ts`, `apps/web/src/components/federation/useMachineCpu.ts`, backend node commands. Read first: [federation.md](../../docs/architecture/federation.md) (events, node scopes).

## Goal

A window's idle cost does not grow by two requests per node every 30 s.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| F-4 | One `watch_node_events` renewal per watched node every 30 s, and one `get_system_usage` per machine tile every 30 s routed through the command node. | `apps/web/src/lib/federation/node-events.ts:211-218`; `apps/web/src/components/federation/useMachineCpu.ts:19`, `:66-76` | About 3 KiB a minute per node per window (estimate) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Renew every lease in one call.
- [ ] Serve one batched usage read for all nodes a window shows.
- [ ] Check what the renewal timer does in a hidden tab and pause what can be recovered.

## Tests

- [ ] Six watched nodes renew with one request.
- [ ] Six machine tiles read usage with one request.
- [ ] A node whose lease lapsed is re-leased and resynced on return.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Unmount is not cancel: a hidden or inactive view still recovers from an authoritative snapshot when it returns.

## Decisions

1. **Lease lifetime.**
   - **Keep timed renewal, batched (recommended)**. Pros: small change. Cons: one request per 30 s remains.
   - Tie the lease to the client's stream connection. Pros: no renewal traffic. Cons: a new lifetime rule on the command node.

## Done when

- [ ] A window with six leaves issues two node-timer requests per 30 s.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
