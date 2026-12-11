---
id: 2024
title: "CLI: `session transcript --follow` reads only what is new"
phase: 2
plan: "A-8"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Add an after-cursor form to the transcript read, as `attention --follow` has.
- [ ] Have `--follow` pass its last cursor and print only new or revised rows.
- [ ] Fall back to the window read against a backend that does not know the cursor.

## Tests

- [ ] A follow over a growing fixture transcript transfers under twice the new content.
- [ ] A revised earlier row is still printed.
- [ ] An expired cursor answers in band and the client re-reads the window.

## Invariants to keep

- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Receipts and summaries stay content-free.
- Client commands never start a backend.

## Decisions

1. **Polling or push.**
   - **Keep polling, add the cursor (recommended)**. Pros: stays inside the recorded decision. Cons: one request per interval remains.
   - A push follow. Pros: no idle requests. Cons: reopens the decision in `public-cli.md` for little gain.

## Done when

- [ ] The scenario in `public-cli.md` is re-measured and its figure updated there.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:cli:scenarios` (published CLI). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
