---
id: 2005
title: "Build-pipeline passes and observer reads"
phase: 2
plan: "L-1, T-2, T-5, T-6, T-7, T-8, T-9"
status: not-started
depends_on: [2002]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
---

# 2005 · Build-pipeline passes and observer reads

- **Report:** [L. Background loops](../../docs/reports/2026-12-05-efficiency.md#l-background-loops-and-external-processes) (L-1), [T. Native-agent transcript pipeline](../../docs/reports/2026-12-05-efficiency.md#t-native-agent-transcript-pipeline) (T-2, T-5 to T-9)
- **Depends on:** [2002](2002-container-read-and-start-path.md), for shared files (`push/native-session-push-topic.ts`, `native-agent/session-operations.ts`)
- **Blocks:** nothing
- **Parallel with:** 1001–1005, 2001, 2003, 2004, 2006–2009
- **Size:** M
- **Area:** backend build pipeline, HTTP bridge provider, OpenCode provider, native-agent progressive reads. Read [`bridges/AGENTS.md`](../../bridges/AGENTS.md) and [`docs/architecture/agent-engines.md`](../../docs/architecture/agent-engines.md) first.

## Goal

A build-pipeline pass, an OpenCode observer round and a progressive
transcript read each ask a bridge only for what may have changed, and do not
repeat hashing, sizing or ledger reads within one read.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| L-1 | Every pipeline in an active phase is advanced every 1.5 s, and each pass fetches all bridge side routes in full (three GETs for Claude, two for other HTTP bridges, plus a status snapshot), because `revisionGate` returns `undefined` unless the session already has a state read and only the client's state view makes one. 40 passes a minute per active pipeline, no backoff. | `apps/backend/src/core/http-bridge/state-revision.ts:95-104`, `:111-133`; `http-bridge/progressive.ts:341-342`; `http-bridge/interactions.ts:972-993`; `http-bridge/provider.ts:169-170`, `:501-503`, `:583-590`; `build-pipeline/service-supervisor.ts:698-730`; `build-pipeline/service-interactions.ts:74-81`; `build-pipeline/context.ts:95` | re-checked | Medium–High |
| T-2 | An OpenCode observer round makes about eight HTTP requests, four of them the same `getSession`; no cache or in-flight join; a changed read re-normalises the whole window. Cadence 500 ms running, 1.5 s idle. | `opencode2/transcript-snapshot.ts:406-418`; `opencode2/provider.ts:408-431`, `:553-557`, `:980-1000`; `opencode2/session-state.ts:98-166`; `opencode2/features.ts:334-338`; `opencode2/interactions.ts:147-153`; `opencode2/environment-provider.ts:287-290`, `:328-335` | traced | Medium |
| T-5 | The state token hashes the whole state view on every read, `unchanged` answers included. | `native-agent/progressive-session-state.ts:481-483` | traced | Low |
| T-6 | `recordObservedSettled` serialises the whole projection only to size it. | `native-agent/progressive-reads.ts:222-246`, `:513-521` | traced | Low |
| T-7 | The artifact ledger revision is read four times per transcript read. | `native-agent/progressive-transcript.ts:1286`, `:1338`, `:1378`, `:672`; `native-agent/service-projection-artifacts.ts:247-313`; `transcript-artifacts/ledger.ts:78-85` | traced | Low |
| T-8 | `pruneToolDetailCache` spreads up to 4,096 keys per eviction; the observer's own delta is computed and discarded. | `native-agent/projection-parts.ts:484-531`; `native-agent/progressive-transcript.ts:1689`, `:294-297`, `:1126` | traced | Low |
| T-9 | While a pipeline session moves, each persist boundary (5 s) reads the whole transcript through `/messages` and rewrites the active turn's unsealed chunk with two fsyncs. Harness workload n, 20 passes over a 200-message fixture: 20 whole reads (4.87 MB), 20 chunk writes (4.69 MB), 40 fsyncs. Sealed chunks are already reused. | `build-pipeline/service-supervisor.ts:1406-1433`; `build-pipeline/transcript-store.ts`; `build-pipeline/service-helpers.ts:635` | measured at function level | Low–Medium |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** Add a harness workload that counts bridge requests per pipeline pass against a counting stub bridge that reports revisions (and one that does not), and one that counts OpenCode HTTP requests per idle observer round. Record both before changing anything.
- [ ] **L-1.** Let a pipeline pass use the conditional state read: route the pass's status read through `stateReads`, or let `revisionGate` issue the conditional read for a session it has not seen when the bridge reports revisions. A bridge without revisions keeps the full read.
- [ ] **L-1, same pattern elsewhere.** Check Multi Review's consolidation step (`build-pipeline/review-fanout.ts:1427-1445` is an unverified lead) and fix it in the same change if it repeats the pattern.
- [ ] **T-2.** Read the session once per round and share it; answer state from a view keyed on the session revision while the event stream is live; move the transcript's `getSession` after the `unchanged` check.
- [ ] **T-5.** Reuse the previous view and token when the bridge answered `unchanged` and the backend-side inputs match.
- [ ] **T-6.** Size the settled projection from the per-row memo the cache already keeps.
- [ ] **T-7.** Read the ledger revision once per transcript read and pass it through.
- [ ] **T-8.** Iterate and break in `pruneToolDetailCache`; skip the delta the observer discards.
- [ ] **T-9.** Refresh a moved pipeline transcript from the v2 window or a history cursor, not a whole `/messages` read. Sealing the tail inside a long turn changes what is durable when; see Decisions.

## Tests

- [ ] The harness counters: a pipeline pass over an unchanged session makes one conditional request; an idle OpenCode round issues one `getSession`.
- [ ] A pending approval raised between two passes is seen by the next pass and still denied on timeout within its 2 s budget.
- [ ] A bridge that reports no revisions gets full side-route reads, as today.
- [ ] An OpenCode state change is visible within one round with the stream live and with the stream down.
- [ ] The state token is unchanged when nothing changed and moves when the composer, queue or models change.
- [ ] Harness workload n: a moving session no longer does a whole `/messages` read per persist boundary, and a recovered pipeline transcript equals the provider's.

## Invariants to keep

- Never poll a tab-facing bridge route from a background loop. `/session/:id` and `/session/:id/status` are liveness touches; the pass must use the conditional state read or `/activity`, never a route that refreshes `lastAccessed` or hydrates a transcript.
- Approval timeout, disconnect, malformed answers and generation death deny; the pipeline keeps its 2 s approval budget.
- Never report `idle` for `cancelling` or `recovering`: the pipeline must not advance on a turn that may still be executing.
- Live events are incremental over authoritative snapshots; a shared session read within a round must not outlive the round.
- Do not add an OpenCode SDK; all requests stay in `OpenCode2Client`.
- Every cache added has byte and count bounds.

## Decisions

1. **L-1, how the gate engages.**
   - Let `revisionGate` issue the conditional read itself when the bridge reports revisions (recommended): fixes every caller that has not made a state read, not only pipelines.
   - Route the pipeline's read through `stateReads`: smaller change. Con: the next background caller repeats the mistake.
2. **L-1, backoff.**
   - Keep 1.5 s and make each pass cheap (recommended): approvals keep their latency.
   - Back off while a turn runs with nothing pending: fewer passes. Con: slows the pipeline's reaction to a finished turn unless a hint wakes it.
3. **T-9, sealing inside a long turn.** This changes the on-disk shape of the pipeline transcript.
   - Bounded refresh only (recommended): removes the whole read; the tail rewrite stays.
   - Also seal at row boundaries inside a turn (needs maintainer sign-off): bounds the rewrite. Con: recovery code must accept more, smaller sealed chunks.

## Done when

- [ ] Before and after counters for a pipeline pass and an OpenCode round are in Notes.
- [ ] No pipeline pass issues an unconditional side-route read against a bridge that reports revisions.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning
tests through `mise run test:files`. Review preparation runs `mise run test`.
Exercise the inactive-environment path on a `dev:test` profile with a fake
model: start a pipeline, switch away, let a phase finish and an approval
appear, return and reload.

## To-dos to update

- [8102](../../docs/todo/transcripts-and-observation/8102-push-event-layer.md): open question 5 (OpenCode cadence) once T-2's request count is known.

## Notes

## Work log
