---
id: 3011
title: "Previews: macOS tries the last port first"
phase: 3
plan: "V-4"
status: blocked
depends_on: []
blocked_by: "user decision: reopen the recorded macOS rule (an OS-assigned port for the external forward) and keep a previewed site's origin and storage across re-opens; figures and recommendation in Notes, 2026-12-12"
owner: ""
branch: ""
pr: ""
updated: 2026-12-12
---

# 3011 · Previews: macOS tries the last port first

- **Report:** [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) (V-4)
- **Depends on:** none
- **Batch:** previews, with [2018](2018-compress-private-origin-preview-responses.md), [3010](3010-preview-tunnel-frame-compression.md). See the [index](0000-index.md#batches).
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Read why `browser-previews.md` chose an OS-assigned port on macOS and whether the reason covers re-binding a port this app held before.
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

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- The reused origin keeps the previewed site's storage between opens; the user confirms that is wanted.

## Notes

**2026-12-12: blocked until the user decides.** This ticket reopens a
decision on record. The batch brief asked for the figure and a
recommendation only, so no code was changed. The two ticked boxes above are
the ones this pass finished.

**Site re-opened, no drift.** `ExternalForward.listen()` is still
`apps/desktop/electron/preview-external-forward.ts:155-175`.
- On Linux and Windows it binds the application's own port when that port is
  browser-safe.
- On macOS and the BSDs it always asks the OS for a port, so each re-open
  gets a new origin.
- The rule has stood since commit `6c52f41b4` (2026-10-29).

**The reason on record, and whether it covers a port this app held before.**
[browser-previews.md](../../docs/architecture/browser-previews.md) (Port)
says: "macOS/BSD always use an OS-assigned port to avoid shadowing wildcard
listeners through SO_REUSEADDR". The code comment says the same. It does
cover a port this app held before:
- Once a forward closes, nothing stops another process (typically a dev
  server listening on `*:<port>`) from taking that port.
- Under BSD semantics, a later bind of `127.0.0.1:<port>` by this app then
  succeeds instead of failing with `EADDRINUSE`, and quietly takes that
  server's loopback traffic.
- So the ticket's invariant, "a port is never taken from another process:
  bind, and fall back on failure", cannot be met on macOS by binding alone. A
  connect probe before the bind would narrow the window but not close it.

**The figure.**
- **Size.** One cold page load per re-open, as the report says. For a Vite
  8.3.8 page (measured for [3010](3010-preview-tunnel-frame-compression.md)
  the same day) that is about 230 KB: the page, `/@vite/client`, `/@vite/env`
  and the app's modules. A warm cache would instead revalidate them, mostly to
  304s, because Vite serves modules with validators.
- **Where the bytes go.** For a backend on this machine, the load crosses
  only local loopback. For a remote backend, the forward's upstream is the
  desktop tunnel, so a cold re-open fetches the whole page through it again.
  That is about 230 KB raw, or about 56 KB since
  [3010](3010-preview-tunnel-frame-compression.md) deflates the tunnel for a
  remote desktop. A warm cache would send mostly 304s instead.

**Recommendation.** Keep OS-assigned ports on macOS, the current decision,
and retire this ticket as declined.
- The saving is one cold load per re-open: about 56 KB through a remote
  tunnel since 3010, and only local loopback for a local backend.
- The cost is a bind that, on macOS, can silently capture another local
  server's traffic.
- A reused origin would also keep the previewed site's storage across
  re-opens, which the ticket says needs your confirmation.

If you still want it, the safe form is narrower: try the last port only when
a connect probe to `127.0.0.1` and `::1` on that port is refused just before
the bind, keep at most one remembered port per preview target in a bounded
map, and record in the doc that a small race remains.

The decision item is in
[7568-manual-test-checklist.md](../../docs/todo/manual-test/7568-manual-test-checklist.md)
(Decisions, Service previews and web annotations). Until it is answered, the
remaining work, test and done-when boxes stay open.
