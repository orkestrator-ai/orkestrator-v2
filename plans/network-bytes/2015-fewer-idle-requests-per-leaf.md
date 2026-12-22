---
id: 2015
title: "Federation: fewer idle requests from a command node to each leaf"
phase: 2
plan: "F-3"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline (federation summaries and polls)"
branch: "network-bytes-tickets-d5f274ef5209-r1"
pr: "the federation summaries and polls pull request"
updated: 2026-12-12
---

# 2015 · Federation: fewer idle requests from a command node to each leaf

- **Report:** [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) (F-3)
- **Depends on:** none
- **Batch:** federation summaries and polls, with [2003](2003-conditional-node-summaries.md), [2016](2016-batched-node-timers-per-window.md). See the [index](0000-index.md#batches).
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Count requests per minute to an idle fixture leaf as the baseline.
- [x] Fold the heartbeat into one request that also says whether this controller is still attached.
- [x] Slow the outbox polls while the read-model stream is cursor-continuous, since the ready events arrive on it.
- [x] Share one upstream subscription between the read model and the relay.

## Tests

- [x] An idle leaf sees at most three requests a minute.
- [x] A dropped stream returns the polls to their present cadence at once.
- [x] A detached controller is still noticed within the present interval.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- A leaf that stops answering is still detected within the present heartbeat budget.

## Decisions

1. **How far to slow the outbox polls.**
   - **To the 60 s reconciliation interval while the stream is continuous (recommended)**. Pros: matches an existing budget. Cons: a lost ready event waits up to 60 s.
   - Keep them as they are. Pros: no latency risk. Cons: most of the idle requests stay.

## Done when

- [x] Requests per minute to an idle leaf are in Notes, before and after.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- A lossy link between two machines is not exercised on one host.

## Notes

**2026-12-12, done.**

*Drift.* Every cited site holds on the current tree:
- The heartbeat is `node-link.ts` `heartbeat()`, at `NODE_HEARTBEAT_MS` (30 s, line 60). It sent a hello and then `list_controllers`. The hello did not name the command node, so only the second request recorded its contact.
- The 60 s pass is `node-coordination.ts` `start()`: ticket sync, Linear sync, and a mail collect per connected leaf that resends `repositoryHints` (`node-mail-collector.ts` `collectOnce`).
- The read model and the relay each opened a `NodeEventStream` (`node-read-model.ts` `sync()` and `node-event-relay.ts` `startRelay()`), both carrying `resource-changed`.

Two more per-leaf costs exist outside this finding:
- The node summary reconcile (60 s, [2003](2003-conditional-node-summaries.md), one `get_projects` plus one conditional read per project).
- The shared usage-readings pass (`NodeUsageSync`, `core/index.ts`: a collect and an apply per leaf every 60 s).

Both are left as they are (see Decisions). Linear sync has no ready event (a leaf never announces a Linear change; tickets.md, "Sync"), so the reason the outbox polls can slow down does not cover it alone.

*What changed.*
- **Heartbeat.** It is one hello that names the command node (`x-orkestrator-controller`). The leaf's gateway answers a top-level `controllerAttached` (`GatewayNodeHooks.controllerAttached`, the same answer `list_controllers` gives) and records the contact as any named request does. An older leaf omits the field, and the link then asks `list_controllers` as before.
- **Shared stream.** The read model and the relay share one stream per leaf through `NodeEventHub` (`node-event-hub.ts`), for the union of their prefixes. A change to that union reopens the stream from its cursor, so consumers see a resumed open. A consumer that joins an open stream is told it opened, with the last `gateway.connected` (the push offer). The reconcile frame and push frames reach every consumer; other events reach only the consumers whose prefixes match. `NodeEventStream.setPrefixes` reconnects at once, without the backoff delay.
- **Polls.** The read model exposes a continuity token per leaf (`streamContinuity`). It is `null` while the stream is not open and changes on a fresh open, a reconcile frame or a revision gap. `NodePollSchedule` (`node-poll-schedule.ts`) polls a leaf on the minute pass if any of these hold:
  - the token is `null` or changed since its last poll;
  - the repositories this node tells leaves about changed;
  - 5 min have passed.
- **Linear.** Linear sync keeps the minute while either side uses Linear (`NodeLinearSync.inUseWith`), because no event would carry a leaf's change.

*Requests per minute to an idle fixture leaf*, from `node-idle-requests.test.ts`:
- The setup is a TestNodeNetwork pair: command node and leaf, no projects, no Linear.
- The hello, stream and invoke counts are measured.
- The poll's cost is computed from the code: a ticket-sync collect, a Linear read and apply, and a mail collect, so 4 requests.

| | Heartbeat | Outbox polls | Total |
| --- | --- | --- | --- |
| Before | 4 (2 hellos, 2 `list_controllers`; the legacy-leaf test still measures this pair per beat) | 4 every minute | 8 |
| After | 2 hellos (measured: 20 in 10 minutes, nothing else) | 4 every 5 min, about 0.8 | about 2.8 |

The event stream itself is one long-lived request in both cases. A watched leaf used to hold two: the read model's and the relay's. It now holds one; the test sees one open stream, and a `resource-changed` crosses once. Not counted in either row:
- the summary reconcile ([2003](2003-conditional-node-summaries.md): 1 + one per project a minute, about 1.9 KB for a 200-environment leaf);
- the usage-readings pass (2 a minute).

So with those, a quiet leaf with P projects costs about 4.8 + 1 + P requests a minute after this, against 10 + 1 + P before.

*Mixed versions.* None of the new fields needs a version change:
- `controllerAttached` is a new top-level hello field. Older parsers rebuild the hello field by field and drop it, like `domains`.
- An older command node sends no header on its hello, so it gets no answer and keeps asking `list_controllers`; the gateway test covers this.
- An older leaf never answers, so a new command node falls back to `list_controllers`; the legacy-leaf test covers this.
- The shared stream and the poll schedule are command-node internal.

*Decisions* (decision 1 in the ticket):
- **How far to slow the outbox polls: to 5 min while the stream is continuous, not to the 60 s recommended.** The polls already ran every 60 s, so the recommended option would change nothing and could not meet the ticket's goal of about two requests a minute. 5 min is the bound for a leaf that failed to announce; a stream that drops, breaks continuity or moves the repository list returns to the minute at once.
  - Alternative: 10 min. Pros: fewer requests. Cons: a lost announcement waits longer.
  - Alternative: keep 60 s. Pros: no added latency. Cons: the goal is unmet.
- **Linear sync keeps the minute while Linear is in use.** Recommended and done.
  - Alternative: slow it too. Cons: a leaf's link change or owed Linear write would wait up to 5 min with nothing announcing it.
  - Alternative: add a Linear ready event to the leaf. Pros: correct for every pair. Cons: a new leaf-side event and an older-leaf path, larger than this ticket.
- **The summary reconcile and the usage-readings pass are left at 60 s.**
  - The summary reconcile is what notices an agent's activity change, which no event on that stream carries (`node-event-stream.test.ts`). Slowing it would delay remote activity badges.
  - The usage pass is not in this finding, and it also notices new logins on a leaf, which no event announces.
  - Both are recorded here and in recurring-work.md so a later ticket can take them.
- **One stream per leaf through a shared hub, rather than the relay reading the read model's events.** Pros: the relay keeps its own prefixes, push and resync rules, and the read model keeps its hydrate rules. Cons: a filter change reconnects the shared stream, which costs one request and is resumed from the cursor.

*Tests.*
- `node-idle-requests.test.ts` (6 tests):
  - a heartbeat is one hello;
  - a detached controller is noticed at the next beat without `list_controllers`;
  - an older leaf is asked `list_controllers` and its detach is noticed;
  - one shared stream, widened and narrowed from its cursor, with a change crossing once;
  - polls slow to the bound and return at once on a drop;
  - an idle leaf at most three heartbeat and outbox-poll requests a minute.
- `gateway-command-nodes.test.ts`: the hello answers `controllerAttached` for a named controller, and not for an unnamed caller or a gateway without the hook.
- `backend-profile.test.ts`: the field is parsed only as a boolean.
- The existing node, relay, push and coordinator suites pass unchanged.

*Not run here.* A lossy link between two machines, as the ticket says. `apps/backend/tests/node-ssh-integration.test.ts` skips itself on this host.
