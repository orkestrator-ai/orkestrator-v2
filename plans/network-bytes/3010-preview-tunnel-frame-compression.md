---
id: 3010
title: "Previews: compress tunnel frames for a remote desktop"
phase: 3
plan: "V-1"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 3010 · Previews: compress tunnel frames for a remote desktop

- **Report:** [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) (V-1)
- **Depends on:** none
- **Batch:** previews, with [1010](1010-seed-annotation-asset-cache.md), [2018](2018-compress-private-origin-preview-responses.md), [3011](3011-macos-preview-port-reuse.md). See the [index](0000-index.md#batches).
- **Size:** L
- **Area:** `apps/backend/src/preview-tunnel-mux-server.ts`, the desktop tunnel client under `apps/desktop/electron/`. Read first: [browser-previews.md](../../docs/architecture/browser-previews.md), [preview-two-machine-runbook.md](../../docs/development/preview-two-machine-runbook.md).

## Goal

A desktop previewing a dev server on another machine receives its modules compressed.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| V-1 | The desktop preview tunnel is a raw TCP relay in binary mux frames; a dev server such as Vite compresses nothing, so every module crosses at full size. | `apps/backend/src/preview-tunnel-mux-server.ts:214` | The repository's own built JavaScript deflates to 28.5 % per 32 KiB frame (computed); real dev modules were not measured | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Measure a fixture Vite dev server's page load through the tunnel: bytes, and how much of it is already coded or TLS.
- [ ] Add a per-frame deflate flag, advertised in READY, used only when the desktop is not on the same host.
- [ ] Count flow-control credit on decoded bytes, and send a frame raw when deflate does not shrink it.
- [ ] Bound the inflated size of one frame.

## Tests

- [ ] A text payload crosses compressed and arrives byte-identical.
- [ ] An already compressed or TLS payload is sent raw.
- [ ] A peer that does not advertise the flag gets raw frames.
- [ ] A frame that inflates past the bound closes the stream with an error.

## Invariants to keep

- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Credit accounting uses decoded bytes on both ends.
- A local desktop pays no compression CPU.
- The latency rule in the preview rollout (within 1.5 times the direct route) still holds.

## Decisions

1. **Granularity.**
   - **Per frame, no shared context (recommended)**. Pros: frames stay independent, so loss of one stream cannot corrupt another. Cons: a lower ratio than a stream context.
   - Per stream context. Pros: better ratio. Cons: state per stream and a reset rule.
   - Leave the tunnel raw. Pros: simplest. Cons: a remote preview transfers about three and a half times the bytes for text.

## Done when

- [ ] The fixture page load through the tunnel is at least halved in bytes for a remote desktop, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:preview:browser` (preview origins and forwarding); `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- A real remote desktop is two machines: follow the two-machine runbook as a manual check.

## Notes

None yet.
