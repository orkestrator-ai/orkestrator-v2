---
id: 2035
title: "Discovery: skip the bridge's command read while its revision holds"
phase: 2
plan: "B-3"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2035 · Discovery: skip the bridge's command read while its revision holds

- **Report:** [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) (B-3)
- **Depends on:** none
- **Batch:** backend polls and caches, with [2029](2029-terminal-pr-discovery-batched.md), [2033](2033-change-evidence-pulled-when-it-moves.md), [2034](2034-idle-backoff-for-every-observed-bridge.md), [2036](2036-tools-list-cached-per-scope.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/native-agent/progressive-discovery.ts`, `apps/backend/src/core/http-bridge/catalog.ts`. Read first: [native-agent-commands.md](../../docs/architecture/native-agent-commands.md).

## Goal

The backend re-reads a bridge's command catalogue when `commandRevision` moves, not every 30 s.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| B-3 | Discovery sections are re-read from the bridge every 30 s with no revision; the state snapshot already carries `commandRevision`. | `apps/backend/src/core/native-agent/progressive-discovery.ts:255-276`; `apps/backend/src/core/http-bridge/catalog.ts:90-95` | Loopback only: a request count | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Skip the commands read while the snapshot's `commandRevision` equals the one the held catalogue was read at.
- [ ] Keep a slow unconditional read as the floor for bridges that do not report a revision.

## Tests

- [ ] An unchanged revision causes no commands read.
- [ ] A moved revision causes one.
- [ ] A bridge with no revision is read at the floor interval.

## Invariants to keep

- A failed read is `stale` or `unavailable`, never a ready empty list.
- Catalogue reads do not touch liveness, hydrate or re-attach.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] Commands reads for an idle session fall to the floor interval, shown by a test count.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
