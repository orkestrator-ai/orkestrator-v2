---
id: 2027
title: "Toolchain: download Grok compressed if the vendor publishes it so"
phase: 2
plan: "R-4"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline 706fc56f"
branch: "network-bytes-pipeline-2b022f49ef08-r1"
pr: "host downloads + CLI follow (opened by the pipeline)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Check the vendor's release listing for a compressed artifact of the pinned version, on each platform the manifest names.
- [x] If one exists, point the manifest at it with its hash and add the unpack step.
- [x] If none exists, check whether the download host honours `accept-encoding` for the binary and record the result. Otherwise drop the ticket with that note. (One exists; the `accept-encoding` result is recorded anyway.)

## Tests

- [x] The manifest test verifies the new hash and the unpacked binary's hash.
- [x] `tests/unit/version-drift.test.ts` still passes.

## Invariants to keep

- Every toolchain artifact stays pinned and hash-verified, before and after unpacking.
- Never run `mise run toolchain:install` against the real installation to test this.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] The manifest uses a compressed artifact, or Notes records that the vendor publishes none.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

### 2026-12-12: done

**Drift.** The Grok entries moved from `manifest.ts:576` to lines 576-650 (a
comment now sits above them); the pin is 1.0.106. The container image
downloads Grok in `docker/Dockerfile` (the `GROK_SHA` block), which the report
did not cite.

**What the vendor publishes.** The bucket refuses anonymous listing (401), so
each candidate name was probed with `HEAD` on 2026-12-12. For every platform
the manifest names, `grok-1.0.106-<platform>` has a `.gz` and a `.zst` sibling;
`.tar.gz`, `.tgz`, `.xz`, `.tar.xz`, `.tar.zst`, `.zip`, `.bz2`, `.br` and
`.sha256` do not exist. The raw asset is served with
`x-goog-stored-content-encoding: identity` and no `content-encoding` whatever
`accept-encoding` asks for, so transfer compression is not an option.

| Platform | Raw | `.gz` | `.zst` |
| --- | ---: | ---: | ---: |
| macos-aarch64 | 192,088,800 | 78,051,996 | 57,996,556 |
| macos-x86_64 | 207,534,400 | 83,863,052 | 62,566,293 |
| linux-aarch64 | 177,383,392 | 75,600,267 | 57,338,549 |
| linux-x86_64 | 207,793,288 | 80,924,201 | 60,681,897 |

Each `.gz` was downloaded and decompressed; all four decompress to exactly the
executable size and SHA-256 the manifest already pinned (measured).

**Change.** A new single-file archive format `gz` (the executable as one gzip
member, empty `entryPath`) in the manifest type, the desktop installer
(`manager.ts`: streamed through `createGunzip`, the output bounded by the
pinned executable size, then the usual executable size and digest checks), the
developer download script and the artifact verifier. The four Grok entries
point at the `.gz` assets with their archive digests; the executable digests
are unchanged, so an existing install is not re-downloaded. The image
downloads the `.gz` too, checks `GROK_SHA` (the download) and the new
`GROK_EXECUTABLE_SHA` (the decompressed binary), and
`tests/unit/version-drift.test.ts` binds both to the manifest.

**Saving.** 114,036,804 bytes on darwin-arm64 (59%), 126,869,087 on linux-x64
(61%) per Grok install or bump (computed from the sizes above).

**Decision: `.gz` over `.zst`.** `.zst` would save about 20 MB more per
platform, but the installer runs inside Electron's Node, under Bun and in the
image's shell, and zstd decoding is not available in all three (Node's
`zlib` gained zstd only in 22.15/23.8; the image has no `zstd` binary).
`node:zlib` gunzip and Debian's `gzip` are everywhere. Revisit when every
installer runtime has zstd.

**Tests.** `packages/toolchain/src/manager.test.ts` (installs a `gz`
artifact; rejects one that decompresses past the pinned size; rejects a wrong
executable digest), `tests/unit/download-agent.test.ts`,
`tests/unit/verify-toolchain-artifacts.test.ts` and
`tests/unit/version-drift.test.ts` pass. The image build is recorded under
[2026](2026-container-image-layer-order.md).
