---
id: 2026
title: "Container image: order layers so a CLI bump does not re-pull Chromium"
phase: 2
plan: "R-3"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline 706fc56f"
branch: "network-bytes-pipeline-2b022f49ef08-r1"
pr: "host downloads + CLI follow (opened by the pipeline)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Run `scripts/docker-image-layers.ts` on the current image and record each layer's size and position.
- [x] Move Playwright and Chromium, Starship and mise earlier in the Dockerfile than the CLI block, so they sit in lower layers.
- [x] Order the CLI layers from rarest to most frequent change, using the pin history in git.
- [x] Rebuild, rerun the layer script, and run `bash docker/tests/final-image-smoke.sh <image>`.

## Tests

- [x] `tests/unit/version-drift.test.ts` still passes.
- [x] The final image smoke passes for the rebuilt image.
- [x] The root boundary and Playwright verification steps in the build still run as both identities.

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

- [x] The layer table before and after is in Notes, with the bytes a single CLI bump now re-pulls.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:agent:docker` (Docker lifecycle). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- The arm64 image is built in CI, not on the fleet; its layer sizes come from that run.

## Notes

### 2026-12-12: done

**Drift.** The Claude layer was at `docker/Dockerfile:230` and Playwright at
`:367-376` as cited. The finding understated the cost: the six agent version
`ARG`s were declared in one block above the first CLI, and BuildKit puts every
`ARG` in scope into the cache key of each later `RUN` (the history rows read
`RUN |10 … CLAUDE_CLI_VERSION=… CODEX_CLI_VERSION=…`). So a bump of *any* CLI,
not only Claude, rebuilt every CLI layer, Chromium, Starship and mise.
`scripts/docker-image-layers.ts` also failed on this host ("80 layers but 69
history rows with a size"): the containerd image store reports 0 bytes for
empty RUN, COPY and WORKDIR layers. It now falls back to counting those
instructions, with a test.

**Change.** Playwright and Chromium (and their two launch checks, as root and
as `node`), Starship and mise move below the CLIs. Each CLI's version `ARG`
moves to just before its own install. The CLIs are ordered by pin changes in
the Dockerfile's git history from 2026-09-12 to 2026-12-12, rarest first: Pi
(10), Grok (11), Claude (13), Codex (13), Antigravity (3 since it was added on
2026-11-23), OpenCode 2.x (5 since 2026-11-09). Every pin, ARG literal and
digest check is unchanged; the `codex-code-mode-host` check stays right after
Codex. A new `tests/unit/version-drift.test.ts` case fails if an agent pin is
declared before Chromium, Starship or mise, or anywhere but directly before
its install (checked to fail on the old Dockerfile). `docker/AGENTS.md`
records the rule.

**Layers (uncompressed bytes, linux/amd64, measured on Linux host A, x64, 16
cores).** Before: `orkestrator-v2:dev-5afbc2ce5fca`, built from main two hours
earlier (Claude 2.1.335, OpenCode 2.4.4, Pi 1.8.0; otherwise the same pins).
After: this branch, built with `docker/build.sh`'s arguments under a throwaway
tag.

| Layer | Before: position, size | After: position, size |
| --- | --- | --- |
| Claude CLI | 16, 422,989,824 | 25, 300,785,664 |
| OpenCode 2.x | 17, 266,805,248 | 29, 274,354,176 |
| Codex CLI | 18, 419,295,232 | 26, 419,295,232 |
| Grok | 19, 207,794,176 | 24, 207,794,176 |
| Pi | 20, 131,600,384 | 23, 131,735,552 |
| Antigravity | 21, 338,632,704 | 28, 338,632,704 |
| CLI `--version` check | 22, 8,933,376 | 30, 8,933,376 |
| Playwright npm | 24, 19,492,864 | 16, 22,155,264 |
| Chromium | 25, 1,086,881,792 | 17, 1,086,881,792 |
| Starship | 29, 12,668,928 | 21, 12,668,928 |
| mise | 30, 193,511,424 | 22, 193,511,424 |
| Bridge SDKs (3) and bundles (5) | 31-38, 261,944,320 | 31-38, 264,054,272 |
| Image size | 5,867,976,235 | 5,721,687,287 |

Layers 1-15 (base, apt, Node.js, git-delta) did not move. Claude's layer is
smaller after because Claude 2.1.341 is smaller than 2.1.335.

**What one CLI bump re-pulls (uncompressed).** Before, any CLI bump re-pulled
everything from layer 16 up: 3,379,634,176 bytes (computed from the layer
table, because of the shared ARG block). After, computed from the new table:
Pi 1,954,648,064; Grok 1,822,912,512; Claude 1,615,118,336; Codex
1,314,332,672; Antigravity 895,037,440; OpenCode 2.x 556,404,736. A probe build
of this branch with only `--build-arg CLAUDE_CLI_VERSION=2.1.340` and
`docker-image-layers.ts changed` measured 1,611,354,112 bytes in 52 of 80
layers, none of them Chromium, Starship, mise, Pi or Grok. Registry pulls are
compressed, so the bytes on the wire are smaller than these; the ratio is the
point.

**Decision: where Chromium goes.** Below every CLI, as the ticket
recommended. A Playwright bump (4 in the same three months) now re-pulls
every CLI, about 3.5 GB uncompressed, against about 1.6 GB saved on each of
about 50 CLI bumps in that period.

**Checks.** The build ran both Chromium launch checks (root, then `node`), the
root boundary verification and the image manifest step;
`bash docker/tests/final-image-smoke.sh` passed (through `test:logged`).
`tests/unit/version-drift.test.ts` and `tests/unit/docker-image-layers.test.ts`
pass. Both throwaway tags were removed afterwards. Only linux/amd64 was built;
the arm64 image is built in CI.
