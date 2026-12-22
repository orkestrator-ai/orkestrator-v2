---
id: 3010
title: "Previews: compress tunnel frames for a remote desktop"
phase: 3
plan: "V-1"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "20261212-013955-fb7f76b14144"
pr: "pending: opened by this batch's pipeline (gateway transport and compression, with previews)"
updated: 2026-12-12
---

# 3010 · Previews: compress tunnel frames for a remote desktop

- **Report:** [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) (V-1)
- **Depends on:** none
- **Batch:** previews, with [2018](2018-compress-private-origin-preview-responses.md), [3011](3011-macos-preview-port-reuse.md). See the [index](0000-index.md#batches).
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Measure a fixture Vite dev server's page load through the tunnel: bytes, and how much of it is already coded or TLS.
- [x] Add a per-frame deflate flag, advertised in READY, used only when the desktop is not on the same host.
- [x] Count flow-control credit on decoded bytes, and send a frame raw when deflate does not shrink it.
- [x] Bound the inflated size of one frame.

## Tests

- [x] A text payload crosses compressed and arrives byte-identical.
- [x] An already compressed or TLS payload is sent raw.
- [x] A peer that does not advertise the flag gets raw frames.
- [x] A frame that inflates past the bound closes the stream with an error.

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

- [x] The fixture page load through the tunnel is at least halved in bytes for a remote desktop, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:preview:browser` (preview origins and forwarding); `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- A real remote desktop is two machines: follow the two-machine runbook as a manual check.

## Notes

**2026-12-12, sites re-opened.** `preview-tunnel-mux-server.ts:214` still
sent each upstream read as raw binary mux frames (`pumpToClient`), and
nothing in the tunnel compressed. The finding held.

**Baseline and result (2026-12-12, one host, loopback).**

*Method.*
- A Vite 8.3.8 dev server ran with a page, two modules and a stylesheet.
- It was registered as a preview service and loaded through the real
  `PreviewTunnelServer` and the desktop's `PreviewTunnelSession`.
- Requests: the page, `/@vite/client`, `/@vite/env`, `/src/main.js`,
  `/src/util.js` and `/src/style.css`, each with
  `accept-encoding: gzip, br`.
- The WebSocket's binary bytes were counted on the client. Two stable runs
  each.

| Response | Decoded | Raw frames | Deflated frames |
| --- | ---: | ---: | ---: |
| `/` (427 B, under the 512 B floor) | 427 | 431 | 431 |
| `/@vite/client` | 223,662 | 223,698 | 52,274 |
| `/@vite/env` | 3,592 | 3,596 | 1,450 |
| `/src/main.js` | 1,022 | 1,026 | 630 |
| `/src/util.js` | 663 | 667 | 478 |
| `/src/style.css` | 778 | 782 | 436 |
| **Page load** | **230,144** | **230,196** | **55,699** |

- **Result.** The page load is 4.1 times smaller (24.2 %), which meets
  "at least halved".
- **Already coded or TLS.** None of it was. Vite sent every response
  identity, even though gzip was asked for. The tunnel refuses TLS upstreams
  ("The desktop tunnel carries HTTP services only"), so no tunnel bytes are
  TLS.
- **A first run hit a cold Vite.** It returned two empty responses, in both
  modes alike, while Vite was still optimising dependencies. The figures are
  from the following runs.
- **Level.** Per 32 KiB frame of Vite's client, level 1 gave 43.3 % at
  6.6 ms/MiB, level 4 gave 31.9 % at 9.2 ms/MiB and level 6 gave 31.5 % at
  19.7 ms/MiB. Level 4 was chosen.

**What changed.**
- **Wire** (`packages/protocol/src/preview-tunnel-mux.ts`, step 8):
  - READY may carry `deflate: true`.
  - The client frame DEFLATE is accepted once, before the first OPEN.
  - Once agreed, the top bit of a server data message's stream id
    (`PREVIEW_TUNNEL_MUX_DEFLATED`) marks a payload deflated alone, and the
    client's stream ids stay below it.
- **Server** (`preview-tunnel-mux-server.ts`):
  - It offers deflate in every READY.
  - After DEFLATE, each stream gets a `PreviewTunnelDeflateGate`
    (`packages/protocol/src/node/preview-tunnel-deflate.ts`). The gate
    deflates frames of at least 512 B and keeps the result only when it saves
    an eighth. After a miss it skips the next 2, 4, … 32 frames.
  - Credit is charged on decoded bytes.
  - Counters: `tunnel.deflate_sessions`, `tunnel.deflated_frames`,
    `tunnel.deflate_source_bytes` and `tunnel.deflate_wire_bytes`.
- **Desktop** (`preview-tunnel-session.ts`):
  - The connector asks only when the tunnel URL's host is not loopback
    (`previewTunnelPeerIsRemote`).
  - The session sends DEFLATE when READY offers it.
  - Each flagged frame is inflated with `maxOutputLength` set to one frame's
    data size, and credit is returned on the decoded bytes.
  - A corrupt frame, or one that inflates past the bound, destroys that
    stream with `invalid-request`. The session stays up.
- **Docs.** `docs/architecture/browser-previews.md` ("Connections through the
  tunnel") and a register row in `version-compatibility.md`.

**Decision applied: per frame, no shared context (the recommended option).**
Frames stay independent, nothing is retained between them, and a refused
frame ends only its own stream.

**Decision: who decides "remote".**
- *The desktop, from its tunnel URL (chosen).* Pros: it knows the address
  it dialled, so a backend behind Tailscale Serve, which sees loopback, is
  still treated as remote. Cons: a remote backend reached through an SSH
  local forward looks local and stays raw.
- *The backend, from the socket's peer address.* Pros: one side decides.
  Cons: Tailscale Serve and other local proxies make every remote desktop
  look local.

**Invariants.**
- Every buffer is one frame. Deflate and inflate run per call with no state
  kept, and the gate holds two integers.
- Older desktops ignore the READY field, and older backends never get
  DEFLATE.
- A local desktop pays no compression CPU.
- Latency: on this host the deflate path adds level-4 CPU of about 9 ms/MiB
  on the backend. The 1.5-times latency rule was not rerun across a real
  link; that is the manual item below.

**Tests.**
- `packages/protocol/src/node/preview-tunnel-deflate.test.ts`: the READY
  offer and the strict DEFLATE frame; the flag read only once agreed; text
  byte-identical; small, already-coded and random payloads sent raw; the
  inflate bound and corrupt frames refused; the gate's back-off and reset.
- `apps/desktop/tests/preview-tunnel-deflate.test.ts`:
  - over the real server, 1 MiB crossing deflated through four credit windows
    with a matching SHA-256;
  - raw frames for a desktop that does not ask, and the remote-host rule;
  - DEFLATE after OPEN, or twice, closes the session with 4400;
  - a backend without the offer is never asked;
  - a frame past the bound fails only its stream.
- The existing tunnel suites (`preview-tunnel-session.test.ts`,
  `preview-tunnel-mux-server.test.ts`) pass unchanged.

**Not done here.** The real two-machine check is
in [7568-manual-test-checklist.md](../../docs/todo/manual-test/7568-manual-test-checklist.md)
("Network bytes between two machines").
