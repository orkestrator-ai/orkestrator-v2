---
id: 2009
title: "Multi-machine: relay compression, node summaries and renderer projections"
phase: 2
plan: "G-1, G-3, G-6, G-11, R-4, R-7"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
---

# 2009 · Multi-machine: relay compression, node summaries and renderer projections

- **Report:** [G. Gateway and transport](../../docs/reports/2026-12-05-efficiency.md#g-gateway-and-transport) (G-1, G-3, G-6, G-11), [R. Renderer state and shell re-renders](../../docs/reports/2026-12-05-efficiency.md#r-renderer-state-and-shell-re-renders) (R-4, R-7)
- **Depends on:** none
- **Blocks:** nothing
- **Parallel with:** everything
- **Size:** M
- **Area:** backend `core/nodes`, `apps/web` federation and portal. Read [`docs/architecture/federation.md`](../../docs/architecture/federation.md) and [`docs/architecture/command-nodes.md`](../../docs/architecture/command-nodes.md) first.

## Goal

A client that reaches a leaf through a command node gets compressed
responses, and one change on one node does not make the command node or the
renderer re-read or recompute every node. These costs exist only with more
than one machine.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| G-1 | Relayed traffic reaches the client uncompressed after the leaf paid to compress it: the client's `accept-encoding` is forwarded, `fetch` decodes the leaf's body, `content-encoding` is dropped, and the decoded stream is piped to the client. Relay paths are routed before any handler that compresses. Covers relayed invoke responses, loopback-proxy responses, SSE frames and the multiplexed leaf stream. | `apps/backend/src/core/nodes/node-relay.ts:45-73`, `:172-199`; `nodes/node-event-multiplexer.ts:165-179`, `:243`, `:353-366`; `apps/backend/src/gateway-auth.ts:365-381` | re-checked | High for relayed remote clients |
| G-3 | One mail change on a leaf makes the command node re-read every project (one invoke each) and stringify the whole node summary twice; the mail store announces `"agent-mail-summary", "all"`. | `nodes/node-read-model.ts:164-172`, `:566-618`, `:668-686`, `:697-740`, `:815-818` | traced | Medium |
| G-6 | A relayed invoke body (up to 48 MiB) is fully parsed and copied to read `command`. | `nodes/node-relay.ts:75`, `:117-127`, `:153-175` | traced | Low–Medium |
| G-11 | Relayed federation events are parsed on arrival and re-stringified for the ring. | `nodes/node-event-relay.ts:327-328`; `apps/backend/src/gateway-event-replay.ts:73-75` | traced | Low |
| R-4 | The portal store refetches every node and re-renders all 43 `useFederation()` consumers on each node change, though the event names the node and the command accepts `nodeIds`. | `apps/web/src/lib/portal/portal-store.ts:65`, `:116-128`, `:151-157`, `:175-202`, `:217`, `:225`; `components/federation/FederationProvider.tsx:59`, `:88-109` | traced | Medium |
| R-7 | `useMachineViews` recomputes the same O(environments) projection in at least five always-mounted callers. | `components/federation/useMachineViews.ts:100-143`, `:162-209`, `:222-235`, `:270-282` | traced | Medium |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** With two `dev:test` profiles on one host (a command node and a leaf), record the response bytes on the client side of a relayed transcript read and a relayed event stream, before changing anything.
- [ ] **G-1, buffered responses.** Compress on the command-node-to-client hop with `prepareCompressedBody`, honouring the client's `accept-encoding`.
- [ ] **G-1, streams.** Wrap relayed SSE in the gzip writer with a sync flush per frame, inside the existing 8-slot streaming gzip limit; a stream that cannot get a slot goes out as identity.
- [ ] **G-1, leaf hop.** Send `accept-encoding: identity` to the leaf when that hop is a LAN or tailnet address, so the leaf does not compress bytes the command node immediately decodes. See Decisions.
- [ ] **G-6.** Read `command` with the bounded prefix extraction the multiplexer already has, and forward the body bytes without a parse and copy.
- [ ] **G-11.** Splice the raw payload text into the wrapper for the ring where the event is forwarded unchanged.
- [ ] **G-3.** Carry the project (or environment) in the mail announcement, or do one batched read; keep a per-project fingerprint so an unchanged project is not re-serialised.
- [ ] **R-4.** Read only the node the event names (`nodeIds`), keep the previous object for a node whose content is equal, and split the federation context so a consumer of one slice does not re-render for another.
- [ ] **R-7.** Compute machine views once, in the provider or a derived store, and let the five callers select from it.

## Tests

- [ ] A relayed JSON response over the compression threshold carries `content-encoding: gzip` (or `br`) when the client asked for it, and the bytes decode to the leaf's body; a client that sent `identity` gets identity.
- [ ] A relayed SSE stream delivers each frame without waiting for a later one (flush per frame), compressed.
- [ ] The response never carries a `content-encoding` that does not match its bytes, including on error and on a truncated leaf response.
- [ ] A relayed invoke with a large body reaches the leaf byte-identical, and a malformed or oversized body is refused as before.
- [ ] One mail change for one project issues one project read on the command node, and an unchanged project's summary is not re-serialised.
- [ ] A node event for node A issues a read for A only, and components that read node B do not re-render.
- [ ] `useMachineViews` computes once per input change with five consumers mounted.

## Invariants to keep

- Never forward a `content-encoding` header that does not describe the bytes sent.
- Never compress a response the client did not ask for.
- Every relay buffer keeps its byte bound (the 48 MiB invoke limit, the streaming gzip slots).
- Relay authentication and grant checks run before any body handling, as today; a prefix read must not skip a check the full parse performed.
- Live events are incremental over snapshots: a per-node read must still reconcile after a missed event or a reconnect.
- One presentation for both paths: projects and environments are listed the same way local and remote ([federation.md](../../docs/architecture/federation.md#one-presentation-for-both-paths)).
- Per-node state lives in node scopes; do not add a window store for it.

## Decisions

1. **G-1, what the leaf hop sends.**
   - `identity` on the leaf hop when it is a LAN or tailnet address, compressed on the client hop (recommended): the leaf stops paying for compression that is thrown away.
   - Pass the leaf's compressed bytes through untouched: least CPU. Con: `fetch` decodes by default, so this needs a raw-body path, and the leaf's encoding must match what the client accepts.
   - Compress on the client hop only and leave the leaf hop as is: smallest change. Con: the leaf still compresses for nothing.
2. **R-4, splitting the context.**
   - Selector hooks over a store, with the provider only supplying the scope (recommended): consumers re-render on their slice.
   - Several contexts: no store change. Con: 43 consumers to sort into the right context.

## Done when

- [ ] Relayed responses and streams are compressed on the client hop, with before and after byte counts from the two-profile setup in Notes.
- [ ] One node's change causes one node's read.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. Use two
`dev:test` profiles on one host for the relay path. Review preparation runs
`mise run test`.

## Needs live evidence or user approval

- Relay compression observed between two real machines over a WAN link needs two machines and is the user's to run. The two-profile proof on one host is the agent-side evidence; say so in the pull request.

## Notes

## Work log
