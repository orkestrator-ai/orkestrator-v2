---
id: 2031
title: "Model requests: update tools take a patch, not a second copy of the schema"
phase: 2
plan: "M-5"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-model-1f03d6954ea0-r1"
pr: "pull request from branch network-bytes-model-1f03d6954ea0-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 2031 · Model requests: update tools take a patch, not a second copy of the schema

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-5)
- **Depends on:** none
- **Batch:** model requests, with [2030](2030-artifact-guidance-in-one-place.md), [2032](2032-goal-carrier-sends-changes.md), [3007](3007-coordinator-rules-sent-once.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md), [3009](3009-cursor-instructions-once-per-agent.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/agent-tools.ts` (artifact and ticket tools). Read first: [tickets.md](../../docs/architecture/tickets.md), [transcript-artifacts-agent-guide.md](../../docs/architecture/transcript-artifacts-agent-guide.md).

## Goal

A sub-schema shared by a create tool and its update tool is published once.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-5 | Shared sub-schemas are published twice (artifact draft 2,020 B, ticket sections 1,951 B). | `apps/backend/src/core/agent-tools.ts:1028-1130` | About 4 KB | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- Per-provider `$ref` resolution was skipped. Local schema generation rejects `$defs`, so the implementation uses portable patch inputs.
- [x] Give `update_*` a narrower input that names only what it may change, and validate the merged result on the backend.
- [x] Update the size pins.

## Tests

- [x] Every existing update call shape in the tool tests is still accepted.
- [x] An update that would produce an invalid artifact or ticket is refused by the backend.

## Invariants to keep

- The backend validates the full merged value whatever the published schema says.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.

## Decisions

1. **How to stop the repeat.**
   - **A patch-shaped update input (recommended)**. Pros: works on every provider. Cons: the update schema says less about the result.
   - `$ref` to one definition. Pros: full detail kept. Cons: not every provider follows references in tool schemas.

## Done when

- [x] The worker tool list pin falls by about 4 KB.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

- **2026-12-12, drift.** The cited range moved. The artifact tools are in `apps/backend/src/core/transcript-artifacts/tools.ts` (`draftSchema`, used by both `create_artifact` and `update_artifact`), and the ticket fields in `apps/backend/src/core/ticket-tool-fields.ts` (`ticketSectionsField`, `ticketKindField`), used by `create_ticket` and `update_ticket` in `agent-tools.ts` and in `control-mcp/ticket-tools.ts`. Measured on this tree after [2030](2030-artifact-guidance-in-one-place.md): `update_artifact` 3,192 B, `update_ticket` 2,685 B. The coordinator's `update_schedule` (4,404 B) repeated `create_schedule`'s action union the same way, so it is covered too; `update_interaction` and `update_linear_issue` repeat no large sub-schema.
- **`$ref`.** Not checked per provider, and not needed: the repository already refuses `$defs` in tool inputs (`toolJsonSchema` throws on identifier annotations) and keeps artifact schemas free of `$ref` for portability, so the patch form (the recommended decision) was used.
- **What changed.**
  - `toolInput` takes a `published` schema: `tools/list` publishes it instead of the validating schema, and `tools/call` still decodes with the whole one, so publishing less never accepts more (`tool-schema.ts`).
  - `update_ticket` (worker and coordinator) publishes `sections` as an open object ("only the sections to replace, each in create_ticket's sections shape") and `kind` as its enum with "As in create_ticket."; calls are checked against the full `ticketSectionsField` and `ticketKindField`, then `parseTicketSectionsPatch` and storage merge and normalise as before. `sections` was already a patch.
  - `update_schedule` publishes `action` as an open object pointing at `create_schedule`; calls are checked against the whole action schema and built by `toolScheduleAction` as before.
  - `update_artifact` takes a patch: `draft` may name any of `title`, `summary`, `payload` (whole, kind fixed) and `assets`; the backend (`ArtifactAuthoring.mergedDraft`) fills the others from revision `expectedRevision` (assets as `asset_<sha256>`, which `reusableAsset` resolves), then validates the merged draft with `validateArtifactDraft` exactly as a create. A draft naming title, summary and payload is a full replacement. Omitted assets are cleared for that shape, and inherited for a partial draft. A patch against a revision that does not exist answers `revision_conflict`, an unknown artifact `not_found`. A workflow snapshot's payload is never carried over (the stored form is the collected snapshot), so its update must give `payload`.
- **Sizes, before → after.** Worker tool list 38,230 → 34,781 B (−3,449; `update_artifact` 3,192 → 1,516 B, `update_ticket` 2,685 → 912 B). From before 2030, the worker list went 37,143 → 34,781 B, and with the instruction savings a worker request carries 4,202 B less. Coordinator list 110,286 → 105,521 B (−4,765; `update_ticket` and `update_schedule`).
- **Tests.** `transcript-artifacts/service-update-patch.test.ts` (new): a full draft still replaces; omitted fields and assets carry over; an invalid merged draft (a 500-character title, another kind) is refused and nothing is written; a missing revision is a conflict and a missing artifact is not found. `agent-tools.test.ts`: the published `update_ticket` has no sections properties and no guidance copy, and an unknown section, a 100,001-character section, an empty criterion, a two-line custom title and an unknown kind are all still refused. `tool-schema.test.ts`: `published` is listed and the whole schema still validates. Existing update tests (`service-races.test.ts`, `agent-tools.test.ts`, `operator-tools.test.ts`, `server-reads.test.ts`, `coordinator-schedules.test.ts`) pass unchanged. Pins: `agent-tools-schema-size.test.ts` 34,800 B, and each artifact kind's rules are published by `create_artifact` alone; `coordinator-schema-size.test.ts` 105,600 B.
- **Compatibility.** No command or contract changed. Tool lists are read fresh by each agent session, and every older call shape is still accepted.
- **Docs.** `transcript-artifacts-agent-guide.md` (lifecycle), `tickets.md` (Tools), `control-mcp.md` (tool inputs).
- **Commit** on `network-bytes-model-1f03d6954ea0-r1`: one commit, the one whose subject names `network-bytes 2031` (rework round 2 folded the earlier follow-up and review-fix commits into it, and rework round 3 folded in this ticket's part of the post-validation fix, so the ticket can be reverted alone).
