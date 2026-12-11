---
id: 2003
title: "Federation: node summaries answer unchanged, send icons by hash and re-read one project"
phase: 2
plan: "F-2 (conditional reads, icons, per-project)"
status: not-started
depends_on: [1002]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2003 · Federation: node summaries answer unchanged, send icons by hash and re-read one project

- **Report:** [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) (F-2 (conditional reads, icons, per-project))
- **Depends on:** [1002](1002-node-summary-rows-without-opening-prompts.md)
- **Batch:** federation summaries and polls, with [1002](1002-node-summary-rows-without-opening-prompts.md), [2015](2015-fewer-idle-requests-per-leaf.md), [2016](2016-batched-node-timers-per-window.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** Backend `core/nodes`, environment and project commands, `apps/web/src/lib/portal`. Read first: [federation.md](../../docs/architecture/federation.md), [recurring-work.md](../../docs/architecture/recurring-work.md) (B26).

## Goal

A leaf whose projects did not change costs its command node a small answer per 60 s pass, and one changed project costs each window one project's rows.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| F-2 | Every 60 s per leaf the command node reads the project list and one `get_environment_snapshots` per project; the summary form is never answered `unchanged`. Project icons ride on every read. On `node-summary-changed` every window re-reads every project and environment of that node. | `apps/backend/src/core/nodes/node-read-model.ts:117`, `:273-282`, `:687-698`; `apps/backend/src/core/commands/registry-environments.ts:243-248`; `apps/backend/src/core/nodes/project-summary-icons.ts:2`; `apps/web/src/lib/portal/portal-store.ts:157-164` | 165 KiB raw (8.9 KiB gzip) per 200-environment node, plus up to 256 KiB of icons that barely compress (computed, synthetic) | checked for the arguments, the unconditional answer and the cadence |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Answer the summary environment read with `unchanged` against a digest of the enriched rows (the existing `conditionalSnapshot` helper), so runtime pull request state is covered.
- [ ] Send an icon hash in the project summary and fetch icon bytes only for a hash the reader does not hold.
- [ ] Name the changed project ids in `node-summary-changed` and accept `projectIds` on `get_node_summaries`.
- [ ] Run one hydrate per connect, and skip the reopen hydrate when the stream resumed by cursor with no reconcile frame.

## Tests

- [ ] An unchanged leaf project answers `unchanged` on the 60 s pass.
- [ ] A changed pull request state alone changes the digest.
- [ ] A change in one project makes a window read that project only; a reconnect still reads the node.
- [ ] An icon is transferred once per hash.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- The 60 s reconciliation pass stays: it is what bounds a missed change.
- One presentation for both paths.

## Decisions

1. **What the conditional answer is keyed on.**
   - **A digest of the answer the leaf would send (recommended)**. Pros: covers everything in the rows, runtime state included. Cons: the leaf still builds the rows to hash them.
   - The environment manifest revision. Pros: no row build on an unchanged read. Cons: does not cover runtime pull request state, which is why this form is unconditional today.

## Done when

- [ ] An idle 200-environment fixture leaf costs under 2 KB per reconciliation pass, and one project change costs one project read per window, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- How often summaries change on a busy leaf is unmeasured; two `dev:test` profiles on one host are the agent-side evidence.

## Notes

None yet.
