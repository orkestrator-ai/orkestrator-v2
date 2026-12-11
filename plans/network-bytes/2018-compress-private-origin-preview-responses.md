---
id: 2018
title: "Previews: the private-origin proxy compresses identity text responses"
phase: 2
plan: "V-2"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2018 · Previews: the private-origin proxy compresses identity text responses

- **Report:** [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) (V-2)
- **Depends on:** none
- **Batch:** previews, with [1010](1010-seed-annotation-asset-cache.md), [3010](3010-preview-tunnel-frame-compression.md), [3011](3011-macos-preview-port-reuse.md). See the [index](0000-index.md#batches).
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Reuse the path proxy's rule: code only when the client asked, the upstream sent identity, there is no `no-transform` and the type is compressible.
- [ ] Derive a weak validator as `gateway-proxy-etag.ts` does, and revalidate with the upstream's own tag.
- [ ] Cap concurrent compressions with an identity fallback.
- [ ] Amend the two sentences in `browser-previews.md` that say tags pass through unchanged and bodies are not rewritten.

## Tests

- [ ] A text response is compressed when asked and identity when not.
- [ ] A reload revalidates to `304` with the tag the client holds.
- [ ] A coded or `no-transform` upstream response passes through untouched.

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

- [ ] A fixture dev server's module is served compressed through the private-origin route, with sizes in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:preview:browser` (preview origins and forwarding). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
