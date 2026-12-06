---
id: 3005
title: "First window while the backend starts"
phase: 3
plan: "D-4 (large part)"
status: not-started
depends_on: [3001]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-06
---

# 3005 · First window while the backend starts

- **Report:** [D. Desktop startup, toolchain, containers and CLI](../../docs/reports/2026-12-05-efficiency.md#d-desktop-startup-toolchain-containers-and-cli) (D-4)
- **Split from:** [3001](3001-launch-path.md), whose D-4 box said to give this part its own Phase 3 ID if it was taken on. 3001's measurement showed the backend wait is the largest part of launch.
- **Depends on:** [3001](3001-launch-path.md), for the launch timing marks and the measurement script.
- **Blocks:** nothing
- **Parallel with:** everything except other work on `apps/desktop/electron/main.ts` startup ordering
- **Size:** L
- **Area:** `apps/desktop/electron/main.ts`, `window.ts`, the renderer's startup path (`apps/web/src/main.tsx` and what it reads before mounting). Read [`docs/architecture/renderer-security.md`](../../docs/architecture/renderer-security.md) before touching windows or preloads.

## Goal

The first window is created while the Local backend starts, and shows its
connecting state until the backend is ready, so the user sees the app as soon
as Electron can draw it.

## Evidence

Measured by 3001 on a throwaway `dev:test` profile on 2026-12-06 (macOS,
mini), after 3001's changes, medians of five launches:

| Launch | First window shown | Backend spawned → connected | Window created → shown |
| --- | --- | --- | --- |
| Warm | 1113 ms | 686 ms (203 → 889) | 159 ms |
| Cold (interleaved, loaded host) | 2575 ms | 1894 ms (291 → 2185) | 268 ms |

About 60% of launch is the backend's own start (Bun start and module
evaluation is the largest single step, about 500 ms). The window's creation
and load (about 210 ms) runs only after it. Overlapping them would move the
first window to roughly 200 + 210 ms, with the workspace mounting when the
backend is ready.

## Work

- [ ] Re-measure with 3001's script (`apps/desktop/scripts/measure-launch.ts`), five warm and five cold, and record the baseline.
- [ ] List every read the renderer makes before it mounts the workspace, and what each does when the backend is not there yet.
- [ ] Create the first window after the toolchain and permission steps, before or alongside the backend start, and show the connecting state until the connection initialises.
- [ ] Keep the auth file and event stream ordering: the renderer must not read a gateway token before the backend has written it.
- [ ] Measure again and record both the first-window time and the time to a mounted workspace.

## Tests

- [ ] A window created before the backend is ready shows the connecting state and mounts the workspace once the connection initialises.
- [ ] A backend that fails to start still shows the existing failure path in that window.
- [ ] `mise run test:agent:electron` passes.

## Invariants to keep

- Every desktop window and view runs `sandbox: true`; preloads may require only `electron`.
- Invariant 16: the backend's ready line stays last; the window never treats a spawned backend as ready.
- Measure on a throwaway `dev:test` profile only.

## Decisions

1. **When to create the window.**
   - Alongside the backend spawn, with the renderer waiting on the connection (recommended): the largest gain, one window.
   - A lightweight placeholder window replaced by the real one: no renderer change. Con: a second window, and a visible swap.

## Done when

- [ ] The first window is shown before the backend is ready, measured before and after, warm and cold.

## Needs live evidence or user approval

- Launch timings on the user's real install are theirs to take, as for 3001.

## Notes

## Work log
