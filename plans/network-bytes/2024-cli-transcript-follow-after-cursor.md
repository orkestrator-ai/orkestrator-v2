---
id: 2024
title: "CLI: `session transcript --follow` reads only what is new"
phase: 2
plan: "A-8"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline 706fc56f"
branch: "network-bytes-pipeline-2b022f49ef08-r1"
pr: "host downloads + CLI follow (opened by the pipeline)"
updated: 2026-12-12
---

# 2024 · CLI: `session transcript --follow` reads only what is new

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-8)
- **Depends on:** none
- **Batch:** CLI follow (on its own). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `packages/cli/src/client/commands/session.ts`, `apps/backend/src/core/public-api/`, `packages/protocol/src/public-api*.ts`. Read first: [public-cli.md](../../docs/architecture/public-cli.md), [cli-testing.md](../../docs/development/cli-testing.md).

## Goal

Following a transcript costs about the size of the new content.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| A-8 | `orkestrator session transcript --follow` resends the whole 100-message window on every changed poll. | `packages/cli/src/client/commands/session.ts:1235-1245` | 658 KB in 18 reads for about 75 KiB of new content (from `public-cli.md`) | reported; polling within budget is a recorded decision |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Add an after-cursor form to the transcript read, as `attention --follow` has.
- [x] Have `--follow` pass its last cursor and print only new or revised rows.
- [x] Fall back to the window read against a backend that does not know the cursor.

## Tests

- [x] A follow over a growing fixture transcript transfers under twice the new content.
- [x] A revised earlier row is still printed.
- [x] An expired cursor answers in band and the client re-reads the window.

## Invariants to keep

- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Receipts and summaries stay content-free.
- Client commands never start a backend.

## Decisions

1. **Polling or push.**
   - **Keep polling, add the cursor (recommended)**. Pros: stays inside the recorded decision. Cons: one request per interval remains.
   - A push follow. Pros: no idle requests. Cons: reopens the decision in `public-cli.md` for little gain.

## Done when

- [x] The scenario in `public-cli.md` is re-measured and its figure updated there.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:cli:scenarios` (published CLI). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

**2026-12-12, drift.** The follow loop the report cites at
`packages/cli/src/client/commands/session.ts:1235-1245` sat at 1234-1277 on
the base commit (216b60d11). It already sent `knownToken`, so an idle poll
was a 126 B `unchanged`; a changed poll carried the whole window as reported.
It also skipped any id it had printed, so a revised earlier row was never
printed again: the test "a revised earlier row is still printed" describes
new behaviour, not a regression guard. The finding stands.

**Contract (additive).**

- `session.transcript` takes an optional `after`: the `afterCursor` of the
  newest page the caller holds. It is not allowed with `before`.
- Every newest page now carries `afterCursor`. An answer to `after` has
  `delta: "after"` and holds only the messages that are new since the
  cursor, plus revised held rows, oldest first. When the cursor no longer
  lines up (another session, a new `historyEpoch`, or an anchor that has left
  the window), the answer is in band: the whole newest page with
  `delta: "reset"`.
- `knownToken` still wins first, so an idle poll is still `unchanged`.
- Advertised by `features.transcriptAfterCursor`.
- An older backend refuses the unknown key with `invalid-input`
  (`onlyActionKeys`), so the client can tell it apart and fall back.
- The contract manifest was checked current (`mise run contract:check`).

**Cursor.** `ta1.` followed by base64url of truncated SHA-256 digests (6
bytes each):

- the scope (session id and `historyEpoch`);
- the anchor (the newest id);
- one digest per held row (id, role, `createdAt`, text, truncation, parts),
  for the newest 32 rows.

At most 276 characters, stateless, and content-free: no text, ids or tokens
can be read back from it (`packages/protocol/src/node/public-transcript-after.ts`).
The backend still reads the window once per poll, as the `knownToken` read
already did, so it keeps no per-follower state.

**Client.** `--follow` (`packages/cli/src/client/commands/transcript-follow.ts`)
behaves as follows:

- It sends `after` once a page has given it an `afterCursor`.
- On `invalid-input` it drops `after` for the rest of the follow and re-reads
  the window at once.
- A backend that issues no cursor is followed by the window, as before.
- A row whose content changed since it was printed is printed again with
  `revised: true` (human output: `(revised)`). The client keeps a per-id
  digest map bounded at 10,000 entries.
- A reset, or a delta truncated by the page byte or count budget, prints the
  existing `gap` record.

**Measured (2026-12-12).** The `public-cli.md` busy-session scenario was
re-run with `after` and its table updated there. Same schedule as before (34
reads: 18 busy, 15 idle).

| Measure | Window follow | With `after` |
| --- | --- | --- |
| Downloaded while busy | 658 KB | 90,319 B |
| Sent while busy | not measured | 6,241 B, at most 451 B a request |
| Idle, both ways | about 1.9 KB downloaded | 8,655 B: the cursor rides on each request |
| Whole minute, both ways | over 743 KB | 107,308 B, for 83,625 B of new messages (1.28×) |

The backend test, a 40-poll growing transcript against the real action,
transferred 172,202 B for 99,840 B of new content. Window reads transferred
1,754,250 B.

**Decision.** Keep polling and add the cursor, as recommended. That stays
inside the recorded decision in `public-cli.md`.

Revisions are reported only within the newest 32 rows the cursor holds.

- Reporting every row would need either an unbounded cursor or state on the
  server.
- An edit older than that is not reprinted.
- Such an edit is rare in practice: the late updates that revise rows land on
  the open turn.

**Tests.**

- `packages/protocol/src/node/public-transcript-after.test.ts`: 6 tests.
- `apps/backend/src/core/public-api/public-api-transcript-after.test.ts`: 4
  tests, including the under-twice transfer.
- `packages/cli/tests/client-transcript-follow.test.ts`: 6 tests, covering
  the revised row, an in-band reset re-read as the window, a truncated delta,
  the older-backend fallback, a backend without a cursor, and the measured
  scenario.
