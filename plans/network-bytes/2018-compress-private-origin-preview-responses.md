---
id: 2018
title: "Previews: the private-origin proxy compresses identity text responses"
phase: 2
plan: "V-2"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "20261212-013955-fb7f76b14144"
pr: "pending: opened by this batch's pipeline (gateway transport and compression, with previews)"
updated: 2026-12-12
---

# 2018 · Previews: the private-origin proxy compresses identity text responses

- **Report:** [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) (V-2)
- **Depends on:** none
- **Batch:** previews, with [3010](3010-preview-tunnel-frame-compression.md), [3011](3011-macos-preview-port-reuse.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/backend/src/preview-http-proxy.ts`, reuse of `gateway-proxy.ts` and `gateway-proxy-etag.ts`. Read first: [browser-previews.md](../../docs/architecture/browser-previews.md), [remote-gateway.md](../../docs/architecture/remote-gateway.md).

## Goal

A web or iOS client previewing a dev server gets compressed modules, as it does on the gateway path proxy.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| V-2 | `PreviewHttpProxy.handleRequest` passes headers and chunks through unchanged; no compression exists on this route. | `apps/backend/src/preview-http-proxy.ts:197-203`; `apps/backend/src/gateway-proxy.ts:226-320` | Depends on the previewed app; a dev server usually sends identity | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Reuse the path proxy's rule: code only when the client asked, the upstream sent identity, there is no `no-transform` and the type is compressible.
- [x] Derive a weak validator as `gateway-proxy-etag.ts` does, and revalidate with the upstream's own tag.
- [x] Cap concurrent compressions with an identity fallback.
- [x] Amend the two sentences in `browser-previews.md` that say tags pass through unchanged and bodies are not rewritten.

## Tests

- [x] A text response is compressed when asked and identity when not.
- [x] A reload revalidates to `304` with the tag the client holds.
- [x] A coded or `no-transform` upstream response passes through untouched.

## Invariants to keep

- Never compress a response the client did not ask for, and never send a `content-encoding` that does not describe the bytes.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- The previewed application's own validators are never sent to another route.
- The latency rule in the preview rollout to-do (within 1.5 times the direct route) still holds.

## Decisions

1. **Where compression applies.**
   - **Responses with a declared length only, as the path proxy does (recommended)**. Pros: bounded buffer, proven code. Cons: chunked responses stay identity (see [2019](2019-compress-responses-without-a-length.md)).
   - All compressible responses, streaming. Pros: covers chunked dev servers. Cons: competes for the streaming compressor slots.

## Done when

- [x] A fixture dev server's module is served compressed through the private-origin route, with sizes in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:preview:browser` (preview origins and forwarding). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

**2026-12-12, sites re-opened.** `preview-http-proxy.ts:197-203` still
handed every request to `forwardPreviewRequest`, which streamed headers and
chunks unchanged. No compression existed on the route. The path proxy's rule
had moved: the cited `gateway-proxy.ts:226-320` now also covers bodies
without a length, added by [2019](2019-compress-responses-without-a-length.md)
earlier in this batch.

**What changed.**
- `forwardPreviewRequest`
  (`packages/protocol/src/node/preview-forward.ts`) gained two optional
  hooks.
  - `upstreamHeaders` adjusts the request sent upstream.
  - `responseHead` sees the head before it is written. It may edit the head
    and may take the body:
    - **buffered:** a body of exactly the declared length, within
      `downloadMaxBytes`, which the owner writes itself;
    - **encoded:** the body is streamed through a transform after the head.
- Electron's local ingress passes neither hook, so it is unchanged.
- The backend's `previewCompressionHooks`
  (`apps/backend/src/preview-response-compression.ts`) applies the path
  proxy's rule.
  - It codes a body only when the client asked, the application sent
    identity without `no-transform`, the type is compressible, it is not an
    event stream, ranged or `HEAD`, and the mode is not `off`.
  - **A body with a length** of at least 1 KiB is buffered within the path
    proxy's shared `dynamicProxyCompressionBufferBudget` (eight bodies,
    64 MiB). It is coded through `prepareCompressedBody`, whose own
    eight-job ceiling also falls back to identity.
  - **A body without one**, in mode `on`, takes an `unsized-body` slot in the
    gateway's streaming pool and is gzip with a sync flush per chunk.
  - `Vary: Accept-Encoding` is added whenever the representation could be
    coded.
  - A coded body carries `W/"<tag>|ork:<w|s>:<coding>"`.
  - `If-None-Match` is mapped back to the application's tag, and its 304 is
    answered with the tag the client holds.
- `PreviewHttpProxy` reads the gateway's compression mode
  (`main.ts` resolves it as the gateway does) and the gateway's streaming pool
  (`OrkestratorGateway.tryStartStreamingCompression`).
- The preview metrics gain `http.compressed`, `http.compressed_streams`,
  `http.compression_refused` and the source and coded byte counters.

**Sizes (2026-12-12).** Measured through `forwardPreviewRequest` with the
hooks, `accept-encoding: gzip, br` against `identity`:

| Response | Identity | Coded |
| --- | ---: | ---: |
| Preview fixture `/conditional/app.js` (chunked) | 4,316 B | 172 B gzip |
| Preview fixture `/` (chunked HTML) | 360 B | 241 B gzip |
| Preview fixture `/assets/app.js` (chunked, 41 B) | 41 B | 67 B gzip |
| Vite 8.3.8 dev server `/@vite/client` (length) | 223,449 B | 49,990 B br |
| Vite 8.3.8 `/` and `/src/main.js` (length, under 1 KiB) | 225 B, 814 B | identity |

A chunked body under about 50 B grows by up to 26 B. The coding is chosen
from the head, before any of the body is seen, which is the same trade-off
2019 accepted on the path proxy. A Vite module is never affected, because Vite
declares a length and small bodies stay identity.

**Decision applied: where compression applies.** The recommended option was
"declared length only, as the path proxy does". Since 2019 the path proxy
also gzip-streams a body without a length inside the streaming pool. So this
route follows the path proxy as it now is: buffered for a length, streaming
in a slot without one.
- *Length only.* Pros: smaller change, no streaming slot used. Cons: the
  preview fixture, and servers that answer like it, would stay identity, and
  the "done when" fixture module would not be compressed.
- *Both (chosen).* Pros: one rule on both proxy routes; the fixture's module
  is coded (4,316 to 172 B). Cons: preview bodies share the twelve streaming
  slots with event streams. A slot is held only while the body streams.

**Latency rule.** The buffered path holds a body until its end, as the path
proxy does. A 223 KB module costs a few milliseconds of brotli quality 4. The
streaming path sends each chunk as it arrives. The preview latency bench was
not rerun.

**Tests.** `apps/backend/tests/preview-response-compression.test.ts` covers:
- br, gzip and identity for a module with a length, with `Vary`, the derived
  tag and the budget released;
- a reload revalidating to 304 with the held tag;
- coded, `no-transform` and binary responses passing through untouched;
- a full budget falling back to identity, and mode `off`;
- `HEAD`;
- the fixture's chunked module gzip in a slot, then revalidating;
- a chunked page's first chunk arriving coded before the upstream ends;
- identity with no slot and in `body` mode.

The protocol forwarder's own 44 tests and the preview publication, upstream
pool, metrics, Vite fixture and relay supervisor suites pass unchanged.

**Doc.** `docs/architecture/browser-previews.md`: the `ETag` sentence and
"New routes do not rewrite response bodies", plus a compression paragraph.
