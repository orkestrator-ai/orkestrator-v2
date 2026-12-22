---
id: 2001
title: "Workflows: a transcript checkpoint does not make every client re-read the control record"
phase: 2
plan: "P-1"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
---

# 2001 · Workflows: a transcript checkpoint does not make every client re-read the control record

- **Report:** [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) (P-1)
- **Depends on:** none
- **Batch:** renderer recurring reads, with [2002](2002-kanban-board-conditional-and-lighter.md), [2012](2012-manifest-check-without-wasted-snapshots.md), [2013](2013-pane-layout-selection-intent.md), [2014](2014-files-panel-one-request-per-tick.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** Backend build pipeline and Multi Review storage and commands, `apps/web` workflow resource handlers. Read first: [build-pipeline-view.md](../../docs/architecture/build-pipeline-view.md), [push-events.md](../../docs/architecture/push-events.md).

## Goal

A client re-reads a pipeline's or a review's control record when its control state changed, not every 5 s because a stage transcript was checkpointed.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| P-1 | Every pipeline save announces `build-pipeline`; a running stage checkpoints every 5 s; each client answers with `refreshPipeline`, on screen or not (only a hidden document defers), and gets the control record whenever the revision differs. `get_multi_review_workflow` answers the whole record with no detail split. | `apps/backend/src/core/storage/build-pipelines.ts:798`; `apps/backend/src/core/build-pipeline/service-helpers.ts:659`; `apps/web/src/lib/workflow-resource-handlers.ts:137-140`; `apps/backend/src/core/commands/registry-build.ts:331-343`; `apps/backend/src/core/commands/registry-reviews.ts:134-147` | 18 to 53 KB per read before compression, 12 or more a minute per client per running pipeline (computed) | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Count, on a fixture pipeline, how many saves in a running stage change anything outside transcript detail. This is the baseline.
- [x] Apply the decision below so a checkpoint-only save costs a client at most a small answer.
- [x] Give `get_multi_review_workflow` the same treatment.
- [x] Keep a client that is showing the stage transcript reading its detail as today.

## Tests

- [x] A checkpoint-only save makes a client not showing that transcript issue no control read, or receive an `unchanged`-sized answer.
- [x] A status or phase change still reaches every client at once.
- [x] A client that missed the events picks up the new revision from the manifest check.
- [x] The same three cases for a Multi Review workflow.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Unmount is not cancel: a hidden or inactive view still recovers from an authoritative snapshot when it returns.
- Status changes and phase transitions still persist and announce immediately.

## Decisions

1. **How a client learns that only transcript detail moved.**
   - **A fingerprint of the control section, so an unchanged one answers `unchanged` (recommended)**. Pros: works for every client and every missed event; no new event field. Cons: each client still issues one small request per checkpoint.
   - A cause on the announcement (`transcript-checkpoint`). Pros: no request at all for clients not watching. Cons: a new field on a broadcast event that older clients ignore, and the client must still learn the revision.
   - Both. Pros: fewest bytes. Cons: two mechanisms to keep correct.

## Done when

- [x] With one running stage and one idle client, the client's pipeline read bytes per minute fall by at least 90 %, with the before and after counts in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

**2026-12-12, drift.** The cited sites hold on `main` at `ba5c2c8e3`: the
announce is at `apps/backend/src/core/storage/build-pipelines.ts:797`, the
5 s interval at `service-helpers.ts:659`, the handler at
`workflow-resource-handlers.ts:137-140`, the control answer at
`registry-build.ts:331-343`, and `get_multi_review_workflow` at
`registry-reviews.ts:134-147`. Since the report, a control read already
leaves out the detail it holds (`knownDetailFingerprint`), so a "before" read
was about 26 KB here rather than the whole record.

**2026-12-12, baseline and result.** `apps/backend/scripts/control-read-bytes.ts`
drives the real store and the real read handlers over a fixture pipeline of
145 KB (80 % detail) whose running stage saves every 5 s, and a review whose
two running reviewers report progress on the same cadence. A checkpoint
moves the session's transcript cursor, usage and activity; a progress
observation moves the reviewer's progress clock, digest and usage.

| Record | Saves a minute | Saves that changed anything else | Read bytes a minute, before | After |
| --- | --- | --- | --- | --- |
| Build pipeline | 12 | 0 | 315,134 | 8,846 (97.2 % less) |
| Multi Review | 12 | 0 | 397,870 | 8,158 (97.9 % less) |

The fixture's checkpoint fields are the ones the checkpoint save path writes;
a real stage that also changed something else (an interaction, a status, a
stage result) would answer that read whole, as it should.

**Decision 1: a control fingerprint (as recommended), carrying the live
fields.** A fingerprint of the control section alone would rarely match,
because each checkpoint also moves usage and activity, which the view shows.
So the fingerprint covers the control record without its detail and without
a short list of live fields (`@orkestrator/protocol/build-pipeline-live`,
`@orkestrator/protocol/multi-review-live`), and a matching read is answered
with just those fields (`controlOmitted`, `live`), which the renderer lays
over the record it holds. Correctness does not rest on the list: a live field
left off it only changes the fingerprint and costs a whole read. The cause on
the announcement (option 2) was not added: each client still issues one
small request per checkpoint, but no event field changes and every missed
event is still caught by the revision.

**Compatibility.** Both arguments are optional; an older backend ignores
them and answers the record, and an older client never sends them and gets
the record. No domain bump. A transcript read (`transcripts: true`, the
shown stage) does not send the argument and reads as before.

**Tests.** `apps/backend/src/core/build-pipeline/live-read.test.ts` (both
commands: a checkpoint- or progress-only save answers the live fields, which
laid over the held record equal a full read; a phase or status change answers
the record; a stale fingerprint, a changed detail and callers that name none
get the record). `apps/web/src/lib/build-pipeline-persistence-detail.test.ts`
and `multi-review-persistence.test.ts` (the live answer is laid over the
held record; a phase change replaces the fingerprint; a live answer that
does not fit reads the record; a record installed some other way, as a
resync after a missed event does, is not named, so the change arrives whole).
`packages/protocol/src/build-pipeline-live.test.ts` and
`multi-review-live.test.ts` for the split itself.
