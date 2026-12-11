---
id: 3011
title: "Previews: macOS tries the last port first"
phase: 3
plan: "V-4"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 3011 · Previews: macOS tries the last port first

- **Report:** [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) (V-4)
- **Depends on:** none
- **Batch:** previews, with [1010](1010-seed-annotation-asset-cache.md), [2018](2018-compress-private-origin-preview-responses.md), [3010](3010-preview-tunnel-frame-compression.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/desktop/electron/preview-external-forward.ts`. Read first: [browser-previews.md](../../docs/architecture/browser-previews.md).

## Goal

Re-opening a preview in the external browser on macOS reuses its origin, so the browser's cache is warm.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| V-4 | On macOS the external forward takes a new port each time, so the browser cache (keyed by origin) starts cold on every re-open. | `apps/desktop/electron/preview-external-forward.ts:155-173` | One cold page load per re-open | reported; partly against a recorded decision |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Read why `browser-previews.md` chose an OS-assigned port on macOS and whether the reason covers re-binding a port this app held before.
- [ ] Remember the last port per preview target and try it first, falling back to an OS-assigned port when it is taken.
- [ ] Bound the remembered set.

## Tests

- [ ] A re-open binds the remembered port when it is free.
- [ ] A taken port falls back without an error.
- [ ] Two previews never share a remembered port.

## Invariants to keep

- Every new cache, buffer, list and queue has a byte bound and a count bound.
- A port is never taken from another process: bind, and fall back on failure.
- One preview's origin is never reused for a different target, since browser storage is keyed by origin.

## Decisions

1. **Whether to reopen the recorded decision.**
   - **Try the last port, fall back to OS-assigned (recommended)**. Pros: warm cache on re-open; same behaviour when the port is taken. Cons: an origin that persists across re-opens keeps that site's storage too.
   - Keep OS-assigned ports. Pros: each open is isolated. Cons: a cold load every time.

## Done when

- [ ] A re-open in the Electron suite reuses the port, and the doc states the new rule.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- The reused origin keeps the previewed site's storage between opens; the user confirms that is wanted.

## Notes

None yet.
