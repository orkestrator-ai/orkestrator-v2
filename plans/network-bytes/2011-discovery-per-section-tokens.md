---
id: 2011
title: "Discovery: a token per section, and one read at a time"
phase: 2
plan: "P-4"
status: blocked
depends_on: []
blocked_by: "live re-measurement of the mount burst and the 1.1 KB change (push-events.md method; billed turns need the user's approval, or a loopback-model run)"
owner: "build pipeline f1bdd9fd"
branch: "20261212-014008-f16c55af31fc"
pr: ""
updated: 2026-12-12
---

# 2011 · Discovery: a token per section, and one read at a time

- **Report:** [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) (P-4)
- **Depends on:** none
- **Batch:** transcript and session reads, with [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2005](2005-history-reconciliation-names-rows.md), [2006](2006-lean-live-update-envelope.md), [2007](2007-opening-history-page-once.md), [2008](2008-derive-message-content-from-text-parts.md), [2009](2009-live-message-ids-as-a-splice.md), [2010](2010-session-state-delta.md), [3004](3004-push-read-floor-under-data-saving.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** Backend `native-agent/progressive-discovery.ts`, `apps/web` session hook. Read first: [push-events.md](../../docs/architecture/push-events.md) (discovery answers), [native-agent-commands.md](../../docs/architecture/native-agent-commands.md).

## Goal

A change to the runtime or MCP section does not resend the command catalogue, and a mount does not fetch discovery thirteen times.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| P-4 | Discovery has one token over four sections, so 1.1 KB of change resent 25 KB. A mount produced 13 answers and 127,260 B in 1.1 s, ten of them snapshots; a second viewer received three identical 25 KB snapshots in 105 ms. A read is not joined with one in flight. | `apps/backend/src/core/native-agent/progressive-discovery.ts:619-643`; `apps/web/src/hooks/useNativeAgentSession.ts:2425-2469` | Measured in the push-events doc, 2026-11-28 | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Give `models`, `commands`, `mcp` and `runtime` their own tokens in the request and the answer.
- [x] Answer only the sections whose token differs.
- [x] Join an explicit discovery read with one already in flight for the session.

## Tests

- [x] A runtime-only change returns the runtime section only.
- [x] Two reads issued together result in one backend read.
- [x] A failed section is `stale` or `unavailable`, never an empty ready list.
- [x] An older client that sends one token still gets a whole view.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Catalogue reads stay metadata: they do not touch liveness, hydrate a transcript or re-attach a session.
- Never seed or guess catalogue rows.

## Decisions

1. **Token shape.**
   - **A token per section (recommended)**. Pros: only what changed moves. Cons: four validators in each request.
   - One token and a section mask in the answer. Pros: smaller request. Cons: the server must remember which sections each token covered.

## Done when

- [ ] The mount burst and the 1.1 KB change are re-measured as in the push-events doc and are at least five times smaller.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

- **2026-12-12, sites re-opened.** Drift: the backend's single token is still one hash over the four sections (`progressive-discovery.ts:619-643`, now `:613-640`); the renderer's discovery read moved to `useNativeAgentSession.ts:2497-2600` and was still sent from every refresh that claimed it, with no join. The finding held.
- **Protocol.** `get_native_agent_discovery_update` takes an optional `sectionTokens` (a token per section; an older backend ignores it, the contract manifest records the new argument). A request that sends it, even `{}`, is answered with `sectionTokens` for every section, and a snapshot holds only the sections whose token differs; an `unchanged` carries them too. Without it the answer is the whole view as before. A section token is a hash over the identity and that section, so an identity change moves every token. `mergeNativeAgentDiscoveryAnswer` (protocol) merges an answer onto the held view and refuses (returns `null`) when the answer leaves out a section the client does not hold under that token or the identity moved; the renderer then forgets its section tokens and reads the whole view next.
- **Joining.** `NativeDiscoveryReads` (`apps/web/src/lib/native-discovery-reads.ts`) allows one discovery read in flight per view. A read that would start meanwhile joins it; one trailing read follows only when the schedule was marked due after the joined read started (a new cause) or a joiner asked for a forced read. The joined answer is applied unless a mutation moved the operation epoch (identity is checked on apply), because a newer refresh no longer means a newer discovery answer.
- **Section tokens across a remount** are kept in the progressive cache (`discoverySectionTokens`, valid only with the view token they came with).
- **Figures (fixture, not live).** A Claude-shaped view with 120 commands: whole view 27,598 B, a runtime-only change 729 B (37 times smaller), asserted under a fifth in `progressive-discovery-sections.test.ts`. Two explicit reads issued while one is in flight cause no further request (`useNativeAgentSession.discovery-sections.test.tsx`).
- **Not done: the Done-when measurement.** The push-events doc's mount burst and the 1.1 KB change were measured on a live profile with billed Claude turns (2026-11-28). They were not re-measured here: this pipeline makes no paid provider calls, and a loopback-model run of the same scenario was not set up. The fixture figure above covers the 1.1 KB change's mechanism; the mount burst's live size is unmeasured. The ticket is `blocked` on that re-measurement only; the code and tests are complete.
- **Decision 1:** a token per section (recommended option).
- **Doc:** [push-events.md](../../docs/architecture/push-events.md) ("Since network-bytes 2011").
