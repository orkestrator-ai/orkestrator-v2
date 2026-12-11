---
id: 2027
title: "Toolchain: download Grok compressed if the vendor publishes it so"
phase: 2
plan: "R-4"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2027 · Toolchain: download Grok compressed if the vendor publishes it so

- **Report:** [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) (R-4)
- **Depends on:** none
- **Batch:** host downloads, with [2026](2026-container-image-layer-order.md), [2028](2028-generate-precompressed-siblings-on-host.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `packages/toolchain/src/manifest.ts`, the toolchain installer, `docker/Dockerfile`. Read first: [upgrade-agents.md](../../docs/development/upgrade-agents.md).

## Goal

The Grok toolchain download is about half its present size, or the ticket records that no compressed asset exists.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| R-4 | Grok is the only uncompressed toolchain download. | `packages/toolchain/src/manifest.ts:576` | 192 MB on darwin-arm64; about 100 MB saved (estimate) | reported; whether a compressed asset exists was not verified |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Check the vendor's release listing for a compressed artifact of the pinned version, on each platform the manifest names.
- [ ] If one exists, point the manifest at it with its hash and add the unpack step.
- [ ] If none exists, check whether the download host honours `accept-encoding` for the binary and record the result. Otherwise drop the ticket with that note.

## Tests

- [ ] The manifest test verifies the new hash and the unpacked binary's hash.
- [ ] `tests/unit/version-drift.test.ts` still passes.

## Invariants to keep

- Every toolchain artifact stays pinned and hash-verified, before and after unpacking.
- Never run `mise run toolchain:install` against the real installation to test this.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] The manifest uses a compressed artifact, or Notes records that the vendor publishes none.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
