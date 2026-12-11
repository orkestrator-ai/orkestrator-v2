---
id: 2015
title: "Federation: fewer idle requests from a command node to each leaf"
phase: 2
plan: "F-3"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2015 · Federation: fewer idle requests from a command node to each leaf

- **Report:** [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) (F-3)
- **Depends on:** none
- **Batch:** federation summaries and polls, with [1002](1002-node-summary-rows-without-opening-prompts.md), [2003](2003-conditional-node-summaries.md), [2016](2016-batched-node-timers-per-window.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** Backend `core/nodes` (`node-link.ts`, `node-coordination.ts`, `node-mail-collector.ts`, `node-read-model.ts`, `node-event-relay.ts`). Read first: [federation.md](../../docs/architecture/federation.md), [command-nodes.md](../../docs/architecture/command-nodes.md), [recurring-work.md](../../docs/architecture/recurring-work.md).

## Goal

A quiet leaf costs its command node about two requests a minute, not eight, and its change events cross once.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| F-3 | Every 30 s a full hello and a `list_controllers`; every 60 s ticket sync, Linear sync and a mail collect that resends `repositoryHints`; two event streams per leaf both carry `resource-changed`. | `apps/backend/src/core/nodes/node-link.ts:60`, `:693-738`; `apps/backend/src/core/nodes/node-coordination.ts:297-313`; `apps/backend/src/core/nodes/node-mail-collector.ts:210-219`; `apps/backend/src/core/nodes/node-read-model.ts:98-104`; `apps/backend/src/core/nodes/node-event-relay.ts:95-99` | About 8 requests and 4 to 6 KiB a minute per leaf (estimate) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Count requests per minute to an idle fixture leaf as the baseline.
- [ ] Fold the heartbeat into one request that also says whether this controller is still attached.
- [ ] Slow the outbox polls while the read-model stream is cursor-continuous, since the ready events arrive on it.
- [ ] Share one upstream subscription between the read model and the relay.

## Tests

- [ ] An idle leaf sees at most three requests a minute.
- [ ] A dropped stream returns the polls to their present cadence at once.
- [ ] A detached controller is still noticed within the present interval.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- A leaf that stops answering is still detected within the present heartbeat budget.

## Decisions

1. **How far to slow the outbox polls.**
   - **To the 60 s reconciliation interval while the stream is continuous (recommended)**. Pros: matches an existing budget. Cons: a lost ready event waits up to 60 s.
   - Keep them as they are. Pros: no latency risk. Cons: most of the idle requests stay.

## Done when

- [ ] Requests per minute to an idle leaf are in Notes, before and after.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- A lossy link between two machines is not exercised on one host.

## Notes

None yet.
