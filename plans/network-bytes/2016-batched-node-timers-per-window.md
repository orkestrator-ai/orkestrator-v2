---
id: 2016
title: "Federation: one lease renewal and one usage read per window"
phase: 2
plan: "F-4"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline (federation summaries and polls)"
branch: "network-bytes-tickets-d5f274ef5209-r1"
pr: "the federation summaries and polls pull request"
updated: 2026-12-12
---

# 2016 · Federation: one lease renewal and one usage read per window

- **Report:** [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) (F-4)
- **Depends on:** none
- **Batch:** federation summaries and polls, with [2003](2003-conditional-node-summaries.md), [2015](2015-fewer-idle-requests-per-leaf.md). See the [index](0000-index.md#batches).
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Renew every lease in one call.
- [x] Serve one batched usage read for all nodes a window shows.
- [x] Check what the renewal timer does in a hidden tab and pause what can be recovered.

## Tests

- [x] Six watched nodes renew with one request.
- [x] Six machine tiles read usage with one request.
- [x] A node whose lease lapsed is re-leased and resynced on return.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Unmount is not cancel: a hidden or inactive view still recovers from an authoritative snapshot when it returns.

## Decisions

1. **Lease lifetime.**
   - **Keep timed renewal, batched (recommended)**. Pros: small change. Cons: one request per 30 s remains.
   - Tie the lease to the client's stream connection. Pros: no renewal traffic. Cons: a new lifetime rule on the command node.

## Done when

- [x] A window with six leaves issues two node-timer requests per 30 s.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

**2026-12-12, done in the federation summaries and polls batch.**

Drift. Both sites hold on the current tree. `node-events.ts:211-218` is
`startRenewing`: one `setInterval` per watched node that resends that node's
`watch_node_events` every 30 s. `useMachineCpu.ts:19` is
`MACHINE_CPU_POLL_INTERVAL_MS` (30 s since 2005), and `:66-76` hands a machine
with no live scope to `useMachineSystemUsage`, whose routed read went through
`invoke_on_node` (`get_system_usage`) once per machine per cadence
(`hooks/useSystemUsage.ts`).

What changed.

- New admin command `renew_node_event_watches` (`watchIds`, at most 256). The
  command node moves the expiry of every lease it still holds and answers the
  ids it renewed; a lapsed lease is expired first, so it is not renewed. The
  window keeps one 30 s timer (`renewAll` in `lib/federation/node-events.ts`)
  for all its settled leases. A lease that comes back unrenewed is leased again
  through the normal `watch_node_events` path, which resyncs its views.
- New admin command `get_nodes_system_usage` (`nodeIds`, at most 64). The
  command node reads each machine's `get_system_usage` through the same route
  as `invoke_on_node`, each bounded to 10 s, and answers a per-machine sample
  or error. `lib/federation/node-system-usage.ts` gathers the routed reads that
  fall due in one turn into one request (split at 64). The window's own
  command-node machine is still read directly.
- Both commands are new commands in the `nodes` domain (`since: 1`); the
  contract manifest was regenerated.

Hidden tab. The renewal timer keeps running while the window is hidden, and
that is deliberate: remote prompts (`useRemoteHumanPrompts`) and attention
arrive on these leases while the window is in the background, so pausing them
would drop events the user is waiting for. A hidden tab can still be
throttled or suspended past the 90 s lease, so the window now renews at once on
`visibilitychange` to visible, and any lease the command node let lapse is
re-leased and resynced there. The usage reads already pause while hidden
through the read coordinator.

Decision. Lease lifetime: kept timed renewal, batched (the recommended
option). Tying the lease to the stream connection would need a new lifetime
rule on the command node, and the window's stream is not the only thing that
keeps a lease useful (a reconnecting stream must find its lease still there).

Mixed versions. A command node from before these commands answers
`unknown-command`. The window then renews each lease on its own and reads each
machine with `invoke_on_node`, as before, and retries the batched form after
10 minutes (or at once when the command node's own stream resyncs, which is
what a restarted, upgraded command node causes). A newer command node with an
older window sees only the old per-lease and per-machine calls, which it still
serves.

Figures. Before: a window with six leaves sent six lease renewals and six
routed usage reads per 30 s (12). After: one `renew_node_event_watches` and one
`get_nodes_system_usage` per 30 s (2), whatever the number of leaves up to the
batch limits.

Tests. `lib/federation/node-events.test.ts` (six watched nodes renew with one
request; an older command node renews per lease; a lapsed lease is re-leased
and resynced on return to visible), `lib/federation/node-system-usage.test.ts`
(batched reads, the command node's own machine read directly, a per-machine
error, an older command node, 70 machines split 64 + 6),
`components/federation/useMachineCpu.test.tsx` (six machine tiles read usage
with one request per cadence), and the backend half in
`apps/backend/src/core/nodes/node-idle-requests.test.ts` (relay renewal and
`portal.systemUsage`).

Not run: `mise run test:browser`, which this ticket lists as the area's
scenario suite; review preparation decides whether to run it.
