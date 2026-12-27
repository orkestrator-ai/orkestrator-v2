# Working well on a slow link

Date: 2026-12-23, against `main` at `6b0d58cc3`. An investigation: no product
code was changed. It follows the
[network bytes review](2026-12-11-network-bytes-review.md), whose 63 tickets
(`plans/network-bytes/`) trimmed individual payloads. This one asks what still
makes a phone on a weak connection slow, without giving up live updates.

## Summary

Payloads are mostly lean now. What is left is **structure**: too many round
trips, too much per-request overhead, queues sized for a LAN, and clients that
forget everything on reload.

| # | Change | What it buys | Size |
| --- | --- | --- | --- |
| 1 | [Send transcript changes inside the event stream](#1-send-changes-inside-the-event-stream) | About 10 times fewer bytes per streamed update over HTTP/1.1 and about 6 over HTTP/2; one one-way trip instead of three | L |
| 2 | [Bound backlog by time, not by 1 MiB](#2-bound-backlog-by-time) | A slow client stays about a second behind instead of up to 21 s | M |
| 3 | [Keep the app and recent transcripts on the device](#3-keep-things-on-the-device) | iOS stops downloading at least 0.7 MB before first use on every launch | M + M |
| 4 | [Fewer requests to open things](#4-fewer-requests-to-open-things) | Opening an environment sends 79 requests and 75 KB **up** today | M |
| 5 | [Notice a slow link and adapt](#5-notice-a-slow-link-and-adapt) | The right behaviour without finding a setting | S to M |
| 6 | [A longer compression memory](#6-a-longer-compression-memory) | About half of what remains after 1 | M |

Start with 1 and 2 together: they touch the same code, and 1 without 2 would
put more data into a queue that is already too deep.

## What was measured

Byte counts are exact. The host was very busy (load average 80 to 140), so
only times dominated by the shaped link are quoted.

### One streamed update

The push acceptance fixture, lean reads, 60 s of streaming with real prose in
place of its filler: 394 updates carrying 173 B of new text each. "Today" adds
the 660 B of browser request headers the repository records and an estimated
190 B of response headers to measured bodies and frames. The HTTP/2 row
assumes 100 B of compressed headers in total. The stream rows compress the
same deltas for real.

| Transport | Down | Up | Total | Against the text | One-way trips |
| --- | --- | --- | --- | --- | --- |
| Today, HTTP/1.1: frame, request, answer | 954 B | 1,037 B | 1,991 B | 11.5× | 3 |
| Today, HTTP/2 | 804 B | 437 B | 1,241 B | 7.2× | 3 |
| Delta in the stream, today's JSON, today's gzip | 390 B | 0 | 390 B | 2.3× | 1 |
| Delta in the stream, compact JSON, today's gzip | 202 B | 0 | 202 B | 1.2× | 1 |
| Delta in the stream, compact JSON, zstd or brotli, 256 KiB window | 104–107 B | 0 | 104–107 B | 0.6× | 1 |

Computed from those rows, at 400 kbit/s and a 300 ms round trip an update shows
about 490 ms after the backend announces it today and about 155 ms from the
stream. A minute at the fixture's rate is about 758 KiB today and 77 KiB with
the compact form and today's gzip.

### A real browser on a slow link

Chromium, the real Claude CLI with a loopback model, 400 kbit/s each way and
150 ms each way, a 10.6 s streamed answer, two runs:

| Measure | Run 1 | Run 2 |
| --- | --- | --- |
| Invoke requests in the turn | 64 | 59 |
| Down / up | 64.5 KB / 66.1 KB | 59.9 KB / 61.9 KB |
| Live transcript reads | 31 | 30 |
| Opening the environment (API only, unshaped) | 76 requests, 53.8 KB down, 72.4 KB up | 79 requests, 55.6 KB down, 75.2 KB up |

- **Upload costs as much as download**, and mobile uplinks are the weaker
  direction. Each request is about 1 KB up whatever it asks.
- **The round trip sets the liveness.** Reads fell to about 3 a second, from
  6.4 in the loopback fixture, because each waits for the last.
- **Half the requests are not the transcript.** In run 2, four discovery reads
  alone were 16.5 KB, against 22.7 KB for all 30 live reads.
- **Idle is already good**: 2.2 KB in 40 s on the project screen.

### Starting the app

The installed 2.43.7-beta client's startup files are 713 KB with brotli
(quality 9, so slightly above the shipped quality 11). That is 14 s at
400 kbit/s before any data. One first-party chunk, `startup-app`, is 472 KB
of it. The boot then makes 65 API requests: 35 KB down, 49 KB up.

## Recommendations

### 1. Send changes inside the event stream

Today a frame says "something moved" and the client asks what (push design
decision [D4](../architecture/push-events.md#d4-a-frame-may-carry-a-bounded-delta)).
That was right on a LAN: one source of truth and no second wire format. Two
things have changed since. The lean delta now exists, so the format is already
written, and asking (the frame, the request and the headers) now costs about
2.4 times the bytes of the answer.

**Change.** A negotiated push version where a `native-session` change may carry
the delta the read would have returned, with the base token it applies to.

- The client applies it only when it holds that base. Otherwise it reads, as
  today, so a missed or reordered frame is still found and repaired.
- Snapshots, large deltas and history stay reads. An inline delta has a size
  bound; past it the frame is a plain signal.
- The backend's observer already reads once for all viewers, so viewers on the
  same base can share one delta.
- **Between nodes it multiplies.** Each window's read now crosses the leaf's
  link separately. With the delta in the relayed stream, the leaf sends it once
  and the command node fans it out.

Start with transcripts, then session state, then discovery.

**Cost.** It reopens D4, needs version negotiation for older peers, and
`push-events.md` and the slow-consumer tests change with it.

### 2. Bound backlog by time

The gateway lets a client fall 1 MiB behind before it coalesces push frames or
drops terminal output (`SSE_CLIENT_SOFT_BUFFER_BYTES`,
`apps/backend/src/gateway-support-core.ts`). At 400 kbit/s that is 21 s of
stale data in front of anything new, approvals included.

**Change.** Estimate each connection's drain rate and set its soft limit to
about one second of it, between a small floor and today's 1 MiB. The push hub
already merges pending changes per key, so a slow client gets fewer, larger,
current updates. State events are still never dropped (invariant 6).

**Watch for.** The gateway cannot see bytes in the kernel's or Tailscale's
buffers, so a good estimate needs a small acknowledgement from the client. A
terminal that desyncs reloads a snapshot, which is itself large on a slow link:
the limit for terminals has to weigh that, or it will thrash.

### 3. Keep things on the device

- **iOS assets.** When this was written `RemoteWebView.swift` used a
  non-persistent store, so every cold launch downloaded the app again. Ticket
  [3005](../../plans/network-bytes/3005-ios-persistent-asset-cache.md) did this
  on 2026-12-26: iOS 18.4 and later keep the app's hashed files.
- **Recent transcripts.** Project and environment lists are already cached,
  sealed with a key only the live backend can give (`lib/list-cache.ts`). Doing
  the same for the last few transcript windows would let a reopened session
  fetch only what changed since. It would not paint instantly: the key has to be
  fetched first, which is a round trip, and a restarted backend makes the cache
  unreadable. A key kept on the device would avoid both, at a privacy cost.
- **Startup size.** Split `startup-app` so a phone does not load desktop-only
  surfaces first. Done on 2026-12-26 for the toolbar and workspace
  ([sizes](../architecture/narrow-layout.md#what-a-phone-loads-first)).

### 4. Fewer requests to open things

`open_environment` already seeds some first reads
([to-do 8373](../todo/transcripts-and-observation/8373-open-environment-agent-and-file-seeds.md)),
yet a visit still makes 76 to 79 requests. Several commands repeat (their
arguments were not compared, so some may be legitimate):
`get_agent_registry` 4, `get_compose_draft` 4, discovery 6, session activity 6.

**Change.** Remove any true repeats first, then let more of the remaining small
reads use the batch request that exists.

A single two-way connection per node (one socket for commands, answers and
events) would remove header cost entirely and allow real prioritisation. It is
a much larger change, and 1 takes most of its benefit, so decide on it only
after measuring 1.

### 5. Notice a slow link and adapt

Data saving is a manual switch, off by default, and does not act on a view
whose push subscription is healthy, which is the normal case. Safari has no
`navigator.connection`, so on iOS the idle preloads always run.

**Change.** Measure round trip and throughput from normal traffic, and have the
iOS shell report constrained or expensive paths. On a slow link skip idle
preloads, prefer thumbnails and load discovery later. Never slow approvals,
questions or completions. With 1 in place, streaming text needs no slowing, so
blocked ticket
[3004](../../plans/network-bytes/3004-push-read-floor-under-data-saving.md)
can probably be dropped.

**Built 2026-12-27** (ork-1175, with recommendation 4 and pushed session
state): [Slow-link behaviour](../development/remote-bandwidth.md#slow-link-behaviour).
3004 is dropped.

### 6. A longer compression memory

The event stream's gzip remembers 8 KiB. A 256 KiB zstd or brotli window halved
the bytes again (202 to about 105 B), while gzip at 32 KiB gained nothing. Try
it first between nodes, where both ends are ours. Memory per stream and flush
behaviour in real browsers were not measured, and the current pool is sized
tightly for memory.

**Measured 2026-12-27** (ork-1176):
[A longer compression memory](../development/remote-bandwidth.md#a-longer-compression-memory).
On text that does not repeat it saves at most 13 %, not half. Recommended: drop.

## Suggested order

1. **Pipeline A:** 1 for transcripts, with 2 for push frames. Acceptance: on the
   slow link above, at least 80 % fewer bytes per streamed update, and no push
   frame waiting behind more than about a second of backlog.
2. **Pipeline B:** the iOS asset cache, once approved, and the startup split.
3. **Pipeline C:** repeated opening reads, link detection, and 1 extended to
   state and discovery.
4. **Then measure again** before deciding on 6, the transcript cache and a
   single connection per node. Done 2026-12-27 (ork-1176):
   [figures](../development/remote-bandwidth.md#slow-links-measured-again-2026-12-27) and
   [recommendations](../development/remote-bandwidth.md#the-three-larger-ideas).

## Decisions

Decided by the user on 2026-12-24.

1. **Push frames may carry data (reopens D4).**
   - **Yes, for bounded deltas with a base token (chosen).** Pros: the largest
     gain here, in bytes and in delay. Cons: a second delivery path to keep
     correct, so it starts with transcripts and has an off switch.
   - No, only reduce headers and requests. Pros: one path. Cons: three trips
     per update remain.
2. **The iOS app may keep static files between launches.**
   - **Yes, static files only, after a feasibility check (chosen).** Pros: ends
     the repeated download. Cons: needs proof that WebKit can keep them while
     cookies, storage and service preview pages are not kept. If it cannot, a
     small cache of our own holds the app files only.
   - No. Pros: the recorded rule stands. Cons: every launch pays in full.
3. **Recent transcripts are not stored on the device for now.**
   - **Measure reopening first (chosen).** Pros: no conversation content on
     disk without a shown need. Cons: reopening stays as it is.
   - Yes, sealed. Pros: less to fetch on reopening. Cons: conversation content
     on disk, for a smaller gain than first claimed.

## Not done, needs live evidence

- Nothing ran on a real phone, a real mobile network or between two machines.
  The shaped link has a fixed delay and no packet loss.
- Item 2's 21 s is arithmetic from the constant, not an observed stall.
- WireGuard and TCP overhead is not counted. It adds to every packet, so it
  should favour fewer round trips further.
- Static load over the shaped link was not timed: test profiles serve
  unbundled development modules. The 14 s is computed from the file sizes.
- Whether the user's phone reaches the gateway over HTTP/1.1 or HTTP/2 was not
  observed. The iOS app takes a tailnet HTTPS origin, so HTTP/2 is likely.
- Whether WebKit can persist static files alone was not checked.
