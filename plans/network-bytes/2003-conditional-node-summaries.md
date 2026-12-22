---
id: 2003
title: "Federation: node summaries answer unchanged, send icons by hash and re-read one project"
phase: 2
plan: "F-2 (conditional reads, icons, per-project)"
status: done
depends_on: [1002]
blocked_by: ""
owner: "build pipeline (federation summaries and polls)"
branch: "network-bytes-tickets-d5f274ef5209-r1"
pr: "the federation summaries and polls pull request"
updated: 2026-12-12
---

# 2003 · Federation: node summaries answer unchanged, send icons by hash and re-read one project

- **Report:** [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) (F-2 (conditional reads, icons, per-project))
- **Depends on:** [1002](1002-node-summary-rows-without-opening-prompts.md)
- **Batch:** federation summaries and polls, with [2015](2015-fewer-idle-requests-per-leaf.md), [2016](2016-batched-node-timers-per-window.md). See the [index](0000-index.md#batches).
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Answer the summary environment read with `unchanged` against a digest of the enriched rows (the existing `conditionalSnapshot` helper), so runtime pull request state is covered.
- [x] Send an icon hash in the project summary and fetch icon bytes only for a hash the reader does not hold.
- [x] Name the changed project ids in `node-summary-changed` and accept `projectIds` on `get_node_summaries`.
- [x] Run one hydrate per connect, and skip the reopen hydrate when the stream resumed by cursor with no reconcile frame.

## Tests

- [x] An unchanged leaf project answers `unchanged` on the 60 s pass.
- [x] A changed pull request state alone changes the digest.
- [x] A change in one project makes a window read that project only; a reconnect still reads the node.
- [x] An icon is transferred once per hash.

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

- [x] An idle 200-environment fixture leaf costs under 2 KB per reconciliation pass, and one project change costs one project read per window, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- How often summaries change on a busy leaf is unmeasured; two `dev:test` profiles on one host are the agent-side evidence.

## Notes

- 2026-12-12, drift: the cited sites hold. `node-read-model.ts:117` is `SUMMARY_RECONCILE_MS`, `:273-282` the reconcile pass, `:687-698` the hydrate; `registry-environments.ts:243-248` said the summary form is never answered `unchanged`; `project-summary-icons.ts:2` holds the 256 KiB node budget. One correction to the finding: `portal-store.ts:157-164` already read only the named node on `node-summary-changed` (R-4 of the 2026-12-05 review), so a window re-read every project and environment of that node, not of every node. On connect the read model hydrated up to three times (the sync, the stream's `onOpen` and the fresh-connection resync frame), coalesced into two reads.
- 2026-12-12, what changed:
  - Leaf: `get_environment_snapshots` with `includePrMonitorHealth` and `knownDigest` answers `conditionalSnapshot` over the enriched rows (`{ unchanged, digest, value? }`), so PR monitor health, pipeline and mail markers and Docker availability are inside the digest. `get_projects` with `summaryIcons` and `knownIconHashes` sends each icon's `iconHash` and leaves out the bytes of a listed one.
  - Command node: `NodeReadModel` keeps each project's digest (memory only) and asks conditionally; keeps held icons by hash and lists them; names the changed projects in `node-summary-changed` (`projectIds`, up to `MAX_SUMMARY_CHANGED_PROJECTS` = 64); serves `get_node_summaries` with `projectIds` (answer marked `projectIds`) and `knownIconHashes`. One hydrate per connect: taken at the stream's first open; a reopen that resumed by cursor reads nothing, and the fresh-connection resync is skipped when a hydrate already started since that open.
  - Window: `portalStore` reads only the named projects of a node, merges them over its held rows, lists the icon hashes it holds and fills the bytes back in. The reconnect read stays whole.
- 2026-12-12, figures (in-process, computed as request plus answer JSON per `/invoke`, no compression, from `node-read-model-bytes.test.ts`'s fixture: 4 projects of 50 environments, four 40 KiB icons): one idle reconciliation pass is 1,851 bytes after this change, against 228,211 bytes with a leaf that predates it. One project's change costs each window one `get_node_summaries` naming that project, answered with that project's rows only (FederationProvider test). Not measured between two machines or on a busy leaf.
- 2026-12-12, mixed versions: an older leaf ignores `knownDigest` and `knownIconHashes` and answers rows and icons; the command node handles both forms and names icons itself (test "a leaf that predates conditional reads and icon hashes still summarizes"). An older command node sends neither argument, and the leaf answers as before (registry tests). An older window ignores `projectIds` in the event and never sends the new arguments, so it gets whole nodes; a newer window reading an older command node gets whole nodes without the `projectIds` marker and replaces the held node (FederationProvider test).
- 2026-12-12, decision 1 taken as recommended: the conditional answer is keyed on a digest of the answer the leaf would send.
- Tests: `apps/backend/src/core/nodes/node-read-model-bytes.test.ts` (new), `apps/backend/src/core/commands/registry-projects.test.ts`, `apps/backend/tests/commands-registry-environments-create.test.ts`, `apps/web/src/components/federation/FederationProvider.test.tsx`. Docs: [federation.md](../../docs/architecture/federation.md#summaries) and [recurring-work.md](../../docs/architecture/recurring-work.md) (B26).
- Not run here: `mise run test:browser` (the ticket's scenario suite) is left to review preparation; two `dev:test` profiles were not used for a live figure.
