---
id: 2026
title: "Container image: order layers so a CLI bump does not re-pull Chromium"
phase: 2
plan: "R-3"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2026 · Container image: order layers so a CLI bump does not re-pull Chromium

- **Report:** [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) (R-3)
- **Depends on:** none
- **Batch:** host downloads, with [2027](2027-compressed-grok-download.md), [2028](2028-generate-precompressed-siblings-on-host.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `docker/Dockerfile`, `scripts/docker-image-layers.ts`. Read first: [docker/AGENTS.md](../../docker/AGENTS.md), [upgrade-agents.md](../../docs/development/upgrade-agents.md), [container-lifecycle.md](../../docs/architecture/container-lifecycle.md).

## Goal

Changing one agent CLI pin costs a host that CLI's layer and little above it.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| R-3 | Claude is the first CLI layer and Chromium sits above the CLIs, so every CLI pin change re-pulls Chromium and everything above it. | `docker/Dockerfile:230`, `:367-376` | A few hundred MB per bump per host (estimate); a first pull is 1.50 GB | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Run `scripts/docker-image-layers.ts` on the current image and record each layer's size and position.
- [ ] Move Playwright and Chromium, Starship and mise earlier in the Dockerfile than the CLI block, so they sit in lower layers.
- [ ] Order the CLI layers from rarest to most frequent change, using the pin history in git.
- [ ] Rebuild, rerun the layer script, and run `bash docker/tests/final-image-smoke.sh <image>`.

## Tests

- [ ] `tests/unit/version-drift.test.ts` still passes.
- [ ] The final image smoke passes for the rebuilt image.
- [ ] The root boundary and Playwright verification steps in the build still run as both identities.

## Invariants to keep

- Both `FROM` lines keep the pinned digest.
- Bridge builds stay in the `bridge-build` stage.
- The build still fails when a managed CLI is not runnable.
- Never retag or replace `orkestrator-v2:latest` from a test build.

## Decisions

1. **Where Chromium goes.**
   - **In a lower layer than every CLI (recommended)**. Pros: its pin changes least often of the large layers. Cons: a Playwright bump re-pulls every CLI.
   - Leave it above the CLIs. Pros: a Playwright bump is cheap. Cons: every CLI bump re-pulls Chromium.

## Done when

- [ ] The layer table before and after is in Notes, with the bytes a single CLI bump now re-pulls.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:agent:docker` (Docker lifecycle). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- The arm64 image is built in CI, not on the fleet; its layer sizes come from that run.

## Notes

None yet.
