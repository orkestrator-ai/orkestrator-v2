---
id: 2005
title: "Build-pipeline passes and observer reads"
phase: 2
plan: "L-1, T-2, T-5, T-6, T-7, T-8, T-9"
status: done
depends_on: [2002]
blocked_by: ""
owner: "Claude (build pipeline 9b8344bc58d8)"
branch: "20261206-103703-9b8344bc58d8"
pr: "opened by this branch's pipeline"
updated: 2026-12-06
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** Add a harness workload that counts bridge requests per pipeline pass against a counting stub bridge that reports revisions (and one that does not), and one that counts OpenCode HTTP requests per idle observer round. Record both before changing anything.
- [x] **L-1.** Let a pipeline pass use the conditional state read: route the pass's status read through `stateReads`, or let `revisionGate` issue the conditional read for a session it has not seen when the bridge reports revisions. A bridge without revisions keeps the full read.
- [x] **L-1, same pattern elsewhere.** Check Multi Review's consolidation step (`build-pipeline/review-fanout.ts:1427-1445` is an unverified lead) and fix it in the same change if it repeats the pattern.
- [ ] ~~**T-2.** Read the session once per round and share it; answer state from a view keyed on the session revision while the event stream is live; move the transcript's `getSession` after the `unchanged` check.~~ Struck 2026-12-06: with the event stream down an idle round still reads the session twice (from 4), once for the transcript and once shared by status and state; see Notes, "Struck boxes".
- [x] **T-2, as built.** Share one session read between the round's status and state; answer state from a view keyed on the session revision while the event stream is live; move the transcript's `getSession` after the `unchanged` check (one read per idle round with the stream live).
- [x] **T-5.** Reuse the previous view and token when the bridge answered `unchanged` and the backend-side inputs match.
- [x] **T-6.** Size the settled projection from the per-row memo the cache already keeps.
- [x] **T-7.** Read the ledger revision once per transcript read and pass it through.
- [x] **T-8.** Iterate and break in `pruneToolDetailCache`; skip the delta the observer discards.
- [x] **T-9.** Refresh a moved pipeline transcript from the v2 window or a history cursor, not a whole `/messages` read. Sealing the tail inside a long turn changes what is durable when; see Decisions.

## Tests

- [ ] ~~The harness counters: a pipeline pass over an unchanged session makes one conditional request; an idle OpenCode round issues one `getSession`.~~ Struck 2026-12-06: true with the event stream live, but an idle round with the stream down issues two (workload `q`: 4 to 2); see Notes, "Struck boxes".
- [x] The harness counters, as built: a pipeline pass over an unchanged session makes one conditional request; an idle OpenCode round with the event stream live issues one `getSession`.
- [x] A pending approval raised between two passes is seen by the next pass and still denied on timeout within its 2 s budget.
- [x] A bridge that reports no revisions gets full side-route reads, as today.
- [x] An OpenCode state change is visible within one round with the stream live and with the stream down.
- [x] The state token is unchanged when nothing changed and moves when the composer, queue or models change.
- [x] Harness workload n: a moving session no longer does a whole `/messages` read per persist boundary, and a recovered pipeline transcript equals the provider's.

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

- [x] Before and after counters for a pipeline pass and an OpenCode round are in Notes.
- [ ] ~~No pipeline pass issues an unconditional side-route read against a bridge that reports revisions.~~ Struck 2026-12-06: a pass over a session whose revision moved still reads every side route in full (workload `p`, moving cases: 60 Claude and 40 Codex side-route reads in 20 passes, as before), because the side routes have no conditional form; see Notes, "Struck boxes".
- [x] No pipeline pass over an unchanged session issues a side-route read against a bridge that reports revisions (workload `p`: 60 to 0 for Claude, 40 to 0 for Codex).

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning
tests through `mise run test:files`. Review preparation runs `mise run test`.
Exercise the inactive-environment path on a `dev:test` profile with a fake
model: start a pipeline, switch away, let a phase finish and an approval
appear, return and reload.

## To-dos to update

- [8102](../../docs/todo/transcripts-and-observation/8102-push-event-layer.md): open question 5 (OpenCode cadence) once T-2's request count is known.

## Notes

Built 2026-12-06 by the build pipeline on branch
`20261206-103703-9b8344bc58d8` (the pipeline names the branch; the ID is in
each commit and the PR title), against `main` at `643275169`. Measurements
are the efficiency harness's deterministic counters (workloads `n`, `p` and
`q`, 3 repetitions, every counter stable), on beelink2 (linux/x64). No
provider was called: stub bridges, the fake OpenCode server and fake
providers only.

This item depends on 2002, which was still `in-progress` when this was
built; the ticket started it anyway. None of 2005's changes touch 2002's
files.

### Drift re-check (2026-12-06, against `643275169`)

Every cited site was re-opened before it was changed. None had drifted in
substance; line numbers matched within a few lines.

- **L-1.** `http-bridge/state-revision.ts:95-104` (`revisionGate` returns
  `undefined` with no state read) and `:111-133`, `progressive.ts:341-342`
  (the only `stateReads.read` caller), `interactions.ts:972-993`,
  `provider.ts:169-170`, `:501-503` (the pass's status read is
  `observeSession`, an unconditional `fetchSessionSnapshot` of the same route
  the state read uses), `service-supervisor.ts:698-730`,
  `service-interactions.ts:74-81` and `context.ts:95`
  (`BUILD_PIPELINE_PROGRESS_MS = 1_500`) read as the report describes.
- **T-2.** All `opencode2/` sites read as described.
- **T-5, T-6, T-8.** As described.
- **T-7.** The "four reads" are four call sites (`:1286`, `:1338`, `:1378`,
  `:672`); at most two run in one transcript read (the `:1286` check plus one
  of the others): one on a session's first read, two on every later one.
- **T-9.** `service-supervisor.ts:1406-1433` (`refreshMovedTranscript`) as
  cited; `service-helpers.ts:635` is `DEFAULT_TRANSCRIPT_PERSIST_INTERVAL_MS
  = 5_000`; `transcript-store.ts` unchanged, sealed chunks reused.

### Measurements

**L-1, pipeline pass reads** (workload `p`,
`scripts/efficiency/workloads-pipeline-pass.ts`: 20 passes over one running
session on a real `HttpBridgeProvider` and a counting stub bridge, measured
with warm caches; before `eff2005-p-before`, after `eff2005-p-after`):

| Case | Requests per pass, before | After | Side-route reads in 20 passes, before | After |
| --- | --- | --- | --- | --- |
| Claude, revisions, unchanged | 4 | 1 (conditional, answered `unchanged`) | 60 | 0 |
| Codex, revisions, unchanged | 3 | 1 (conditional, answered `unchanged`) | 40 | 0 |
| Claude, revisions, moving every pass | 4 | 4 | 60 | 60 |
| Codex, revisions, moving every pass | 3 | 3 | 40 | 40 |
| Claude, no revisions | 4 | 4 (unconditional, as before) | 60 | 60 |
| Codex, no revisions | 3 | 3 (unconditional, as before) | 40 | 40 |
| Claude, revisions, unchanged, sequential reads (a reviewer poll's order) | 4 | 2 | 60 | 0 (after its first counted pass) |

Before, every pass made an unconditional status read and read every side
route. After, an unchanged pass is one conditional request; a moving session
or an older bridge makes exactly the reads it made before.

**T-2, OpenCode idle observer round** (workload `q`,
`scripts/efficiency/workloads-opencode.ts`: one idle round, the transcript
window with its previous token, the state snapshot and the pending
interactions started together, against the fake OpenCode server):

| Round | Requests, before | After | `GET /api/session/:id`, before | After |
| --- | --- | --- | --- | --- |
| Event stream live | 8 | 3 | 4 | 1 |
| Event stream down | 11 | 9 | 4 | 2 |

Live, after: one session read, the permission list and the form list; the
transcript answers `unchanged` before reading the session. Down, after: two
session reads (one for the transcript, one shared by the round's status and
state), three message reads, `/api/session/active`,
`/api/experimental/job`, permission, form.

**T-9, pipeline transcript checkpoints** (workload `n`, 20 passes over a
200-message, 1 KiB-per-message fixture; before `eff2005-n-before`, after
`eff2005-n-after`):

| Case | Counter | Before | After |
| --- | --- | --- | --- |
| moving | whole `/messages` reads | 20 | 1 |
| moving | bounded raw window reads / splices | 0 / 0 | 19 / 19 |
| moving | messages / bytes returned by the provider | 4,350 / 4,866,853 | 968 / 1,084,485 |
| moving | chunk writes / bytes written / fsyncs | 20 / 4,687,245 / 40 | 20 / 4,687,245 / 40 |
| moving | committed copy equals the provider's | not checked | yes |
| unchanged | everything | 1 whole read, 1 save | the same; committed copy equals the provider's |
| no snapshot surface | everything | 20 whole reads | the same; committed copy equals the provider's |

The tail rewrite (chunk writes and fsyncs) is unchanged, as Decision 3's
recommended option says; only the whole read is gone.

**T-5 to T-8** have plain mechanisms and no baseline box. Exact counts from
their tests: an unchanged state read hashes the view 0 times (was once per
read: one whole-view serialization and SHA-256); a composer, queue or model
change moves the token with exactly 1 hash. Settling a transcript projection
serializes no rows (was the whole projection, up to 512 KiB, on every read).
The ledger revision is read once per transcript read (was 1 on a session's
first read and 2 on every later one; the new test failed with "Expected 1,
Received 2" against the old code). An eviction from the tool-detail cache
allocates no key array.

### Decisions taken

- **L-1, how the gate engages (Decision 1):** `revisionGate` issues the
  conditional read itself (recommended). It reads only once the bridge has
  answered a state read on this connection with a `stateRevision`
  (`reportsRevisions`), so a bridge without revisions, or one not yet heard
  from, keeps today's reads and never pays an extra state request. The read
  it makes is a new body-only conditional read (`readBody`), the state route
  alone with no Codex `/config` or Pi `/queue`: using the client's full read
  there would have cost a moving Codex session 5 requests per pass instead
  of 3. The pass's status read (`observeSession`) uses the same `readBody`,
  with the status read's own 16 MiB budget and labels, so for an older
  bridge it is byte-for-byte the request it was.
- **L-1, one request per pass:** the supervisor starts the status read
  beside the interaction snapshot (`build-pipeline/pass-observation.ts`,
  `observePipelinePass`), and the gate joins it in flight. Reading the status
  first changes nothing the pass decides: `enforcePendingInteraction` returns
  false only when it applied nothing to the provider, and when it returns
  true the pass ends and the status is dropped. The alternative, a
  short-lived reuse of the last read, would have let a session read outlive
  its round.
- **L-1, backoff (Decision 2):** kept 1.5 s and made each pass cheap
  (recommended); approval latency is unchanged.
- **L-1, the body cache:** bounded per session by
  `MAX_TRACKED_INTERACTION_SESSIONS` (1,024), per entry by 512 KiB (a larger
  body is not kept, so its next read is unconditional) and in total by
  16 MiB, oldest first. A reused body is only ever returned on the bridge's
  own `unchanged` answer for that revision.
- **L-1, same pattern elsewhere:** Multi Review's consolidation step
  (`review-fanout.ts:1427-1445`) did repeat it. It now starts its status read
  beside the interaction snapshot too, and reads the status again, after the
  answer, when it answered an interaction
  (`answerUnattendedReviewerInteractions` returns the count). Reviewer polls
  (`agent-branch-runner.ts`, shared by eight hosts) keep their order; the
  gate alone takes an unchanged reviewer poll from 4 requests to 2
  (workload `p`, sequential case). Joining them too needs the same change in
  each host and is left as a candidate follow-up (PR, Needs a look).
- **T-2, sharing the session read:** a per-round lazy memo
  (`OpenCode2SessionRound`) shared by the round's status and state, not an
  in-flight join in `OpenCode2Client`: a joined read could have started
  before a caller's ordering point (the run boundary precedes the status
  read). The kept state view is keyed on the session's event revision,
  history epoch and the job tracker's version, kept only while the stream is
  connected, the session is registered and jobs come from events, stored only
  if nothing moved during the read, and bounded (256 views, 64 KiB each,
  30 s). Backend-originated actions and job reconciliation invalidate the kept
  view. A failed run-boundary read leaves the view uncached so the next round
  can retry it. Local Undo and Redo invalidate the transcript immediately.
- **T-5:** the token and view are reused when the rebuilt view encodes
  exactly like the cached one (`native-agent/json-equality.ts`, a walk that
  allocates nothing and stops at the first difference). This covers a bridge
  `unchanged` answer with matching backend inputs, and is exact by
  construction. Carrying the bridge's `unchanged` through the provider
  contract and fingerprinting the backend inputs would also skip building the
  view, but needs a provider contract change and a fingerprint over the
  session record, queue, catalogue and clock.
- **T-7:** the overlay is read once, before the provider read, so a
  publication that commits during the read is seen by the next read.
- **T-9, bounded refresh (Decision 3):** bounded refresh only (recommended).
  The checkpointer keeps, beside each probe baseline, the copy that probe
  gated (bounded: 32 copies, 16 Mi per copy, 64 Mi in total, UTF-16 units
  measured during the fingerprint pass). When the summary probe moved, the
  raw v1 window (32 rows, 512 KiB) is spliced onto it only when the probe
  certifies the rows before the window unchanged: same epoch, generation and
  reconciliation token, every revised row outside the window with the summary
  digest it had, the window overlapping the copy's newest row at the copy's
  own absolute position (which also proves `/messages` had not trimmed the
  copy's head), no part cut from the window's first row, and every probe-window
  row inside it. Anything else reads the whole transcript as before. The pass
  that sees a turn end (`force`) still reads the whole transcript once, to
  re-anchor on the provider's exact read for the handoff window and
  request-id recovery. Raw v1 rows were chosen over v2 summaries because they
  are the rows `/messages` returns, so the copy stays equal to the provider's.

### Struck boxes (2026-12-06)

Acceptance review found three ticked boxes that the Notes above showed were
only partly done. Each is struck with its reason, and a narrower ticked box
beside it covers only the part that is done.

- **Work, T-2** ("Read the session once per round and share it; ..."):
  struck. With the event stream live an idle round reads the session once
  (workload `q`: 4 to 1). With it down the round still reads it twice (4 to
  2; 11 to 9 requests): the transcript's read and the read shared by status
  and state. Joining the transcript's read too would hand the state round a
  read started before its run boundary (Decisions taken, T-2), which this
  item does not trade away. Closing the gap needs an ordering change and
  belongs in a new item if wanted.
- **Tests, the harness counters** ("... an idle OpenCode round issues one
  `getSession`"): struck for the same stream-down round. The pipeline half
  and the stream-live OpenCode half hold and are kept as a narrowed box.
- **Done when, no unconditional side-route read**: struck. An unchanged pass
  makes none (60 to 0 for Claude, 40 to 0 for Codex in 20 passes), but a pass
  over a session whose revision moved reads every side route in full, as it
  did before (60 and 40). The bridges serve no conditional side-route read,
  so removing those needs a bridge change outside this item.

### Open: T-9 sealing inside a turn (needs maintainer sign-off)

Decision 3's second option, sealing the transcript tail at row boundaries
inside a long turn, was not built. It would bound the tail rewrite (20 chunk
writes, 4.69 MB and 40 fsyncs per 20 moving passes in workload `n`, unchanged
by this item), but it changes what is durable when, and recovery would have
to accept more, smaller sealed chunks. It stays open for the maintainer.

### Notes for review

- **T-2 with the event stream down** still reads the session twice per idle
  round (from 4): the transcript and the state round are separate provider
  calls, and sharing across them would hand the state round a read started
  before its run boundary. The boxes that claimed one read for every round
  are struck (see "Struck boxes"); the narrowed boxes cover the stream-live
  round only.
- **OpenCode revert markers from another client.** Whether OpenCode 2.x emits
  a session event when another client (a TUI in a terminal tab) stages or
  clears a revert was not verified. The live-stream fixtures suppress the
  event and exercise the 30 s REST backstop for both staging and clearing.
- **Approval timing.** The keyed supervisor test raises an approval between
  polls and verifies that the policy denies it at the next 1.5 s tick while
  status is still pending. Unknown and legacy bridges use the interaction
  routes immediately. A revision-aware bridge gets up to 100 ms to answer
  before the same fallback.

### Open: needs live evidence

- The inactive-environment path on a `dev:test` profile with a fake model
  (Validation). `mise run test:agent:auto-pipeline` (Pi on its loopback fake
  model, an isolated profile, stopped and reset by the runner) was run three
  times on 2026-12-06 and never reached that path:
  1. Playwright's `chromium_headless_shell-1255` was not yet installed on the
     host, so no browser launched.
  2. `test:logged`'s five-minute no-output watchdog ended the 20-minute spec
     while it waited silently on the pipeline.
  3. With `ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS=1500000`, the run promoted
     the tab and Build completed, but Prepare failed after 2m 2s: "The review
     package preparation finished without calling submit_validation_plan to
     submit its validation plan". Pi rejected the fake model's
     `submit_validation_plan` call twice.

  The same run on this branch's merge base (`643275169`, without any 2005
  commit, in a throwaway worktree) failed identically, so the Prepare
  failure is already on the base and is not caused by this item. Nothing
  after Prepare (Review, Verify, the unwatched finish, an approval) ran live.

## Work log

- 2026-12-06: drift re-check; workloads `p` and `q` and workload `n` baselines
  recorded on the unchanged code.
- 2026-12-06: T-5 to T-8 (`aa6c0a120`).
- 2026-12-06: T-2 and to-do 8102 open question 5 (`b40b7b906`).
- 2026-12-06: L-1, the consolidation step and T-9 (`69c36f2ce`); after
  counters recorded.
- 2026-12-06: acceptance review; struck the T-2 Work box, the harness-counter
  Test box and the side-route Done-when box as partial, with narrowed ticked
  boxes for the parts that are done.
