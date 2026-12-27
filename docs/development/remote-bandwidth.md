# Remote client bandwidth

How much a remote browser (over the tailnet, the hosted web client, iOS) pays
in bytes and requests, how that was measured, and the decisions the numbers
settled. This is the durable record of to-do 0052 (retired 2026-11-11; the
file is in Git history at `498b68766`, under
`docs/todo/transcripts-and-observation/0052-remote-client-bandwidth.md`). The
gateway behaviour itself is described in
[remote-gateway.md](../architecture/remote-gateway.md); the data-saving
cadences in [recurring-work.md](../architecture/recurring-work.md).

## What is settled

- **Compression is `on` by default** (since 2026-11-01): direct and proxied
  event streams are gzipped, each frame sync-flushed. `--compression body` (or
  `ORKESTRATOR_GATEWAY_COMPRESSION=body`) is the rollback, and the control
  listener is always `off`. Streaming gzip contexts share a ceiling of twelve
  (`MAX_CONCURRENT_STREAMING_COMPRESSIONS`, raised from eight on 2026-12-12 by
  network-bytes ticket 3003 within the same memory); past it a stream
  continues as identity and counts as declined for its kind. A browser holds
  two streams (main and the shared terminal stream), and relayed node streams
  share the pool, so six browsers with no relayed streams fill it.
- **The terminal transport stays the shared SSE stream** (decided 2026-11-11 on
  the single-host matrix below). With `on`, a burst of redundant build output
  costs a client about 19 KiB over SSE against 239 KiB over the opt-in
  WebSocket, and on a 512 kbit/s link the SSE burst reaches the client in
  0.35 s against 4.7 s. The WebSocket ties only on random output. It stays
  opt-in (`terminalTransport` or the `orkestrator-terminal-transport` key).
- **`permessage-deflate` on the terminal WebSocket in mode `on`** (decided
  2026-12-22, network-bytes 3001). Leaf workspaces use the socket by default,
  so the earlier "not while it is opt-in" no longer held. See
  [Terminal WebSocket compression](#terminal-websocket-compression).
- **Hidden terminal tabs stay subscribed** (decided 2026-10-27, measured
  2026-11-11). A background tab of the open environment receives exactly what a
  visible one does (about 18 KiB per build burst under `on`, 248 KiB under
  `body`). Detaching it is allowed only where recovery is exact, and the
  terminal state snapshot keeps the current screen exactly but halves
  scrollback to fit its byte target (`serializedState` in
  `apps/backend/src/core/terminals/history.ts`), so a detached tab would come
  back with less history. Other environments' terminals are already
  unmounted: only the selected environment's `TerminalContainer` mounts.
- **Data saving is a client-local preference, off by default** (Settings >
  General, `uiStore.dataSaving`, trial values in
  `apps/web/src/lib/data-saving-policy.ts`). It slows only backstop polls of the
  requesting client: a running native view's backstop goes from 500 ms to 1 s,
  the Files panel's All files poll backs off through 10, 15 and 30 s on a
  watched worktree (10 s on an unwatched target), and a running reviewer tab
  through 8, 15 and 30 s. Invalidations, explicit refreshes, resume and
  reconnect are never slowed, so approvals and completions keep
  recurring-work's 2 s and 3 s budgets. Measured live on 2026-11-11: 40 % fewer
  bytes on a running turn and 75 % fewer Files panel reads, with approvals and
  completions as fast as without it. Since 2026-12-27 it also turns on
  everything the app does by itself on a slow link
  ([below](#slow-link-behaviour)). It does not slow streaming text: with the
  changes in the event stream there is no read left to slow (network-bytes
  3004, dropped).
- **A slow link is noticed and adapted to** (2026-12-27, ork-1175): see
  [Slow-link behaviour](#slow-link-behaviour).
- **None of the three larger ideas is built** (recommended 2026-12-27, ork-1176):
  a longer compression memory is dropped, one connection per node and stored
  transcripts are deferred. See [The three larger ideas](#the-three-larger-ideas).
- Benefit is always shown in encoded or framed bytes, never inferred from
  serialised size, and one client's preference never changes a shared
  backend's cadence for other clients.

Still open, all on the [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)
(items citing `0052 (retired)`): the same matrix through Tailscale Serve from
a second machine with a real browser, exact terminal recovery after
backpressure and a reconnect over that real link, and a real device's screen
lock and resume with data saving on.

## Slow-link behaviour

`apps/web/src/lib/link-quality.ts` decides whether this window's own
connection is slow, and why. In order: the data saving setting is on; the iOS
app reports a cellular, hotspot or Low Data Mode path
(`window.__orkestratorReducedDataUse`); the browser reports a slow or
data-saving connection (`navigator.connection`, which Safari does not have);
or it was measured.

**Measured** means from the browser's own timings of requests the app makes
anyway (invokes and static files; never the event stream). It sends nothing.

| | Slow at | Fast again at |
| --- | --- | --- |
| Round trip | the best of the last 8 requests is 300 ms or more | the middle one is 150 ms or less |
| Throughput | the best of the last 4 downloads over 48 KiB is 700 kbit/s or less | the middle one is 1.5 Mbit/s or more |

The best measurement is used for "slow" because a busy backend only ever adds
time. Overlapping downloads count as one. The first judgement is made at once,
so it is there before idle preloads start; a later change needs every
measurement to agree for 5 s and 15 s to have passed since the last change, so a
brief spell around a threshold changes nothing. A new network (`online`, or a
browser `change` that names another `type`) is judged by its own requests. A
`change` with the same type is only a new estimate and keeps the measurements.

On a slow link the window:

- fetches no code ahead of use, and no pane layouts of other environments;
- shows a reduced copy of a Markdown image in a message until it is opened
  (attached and viewed images already did);
- reads discovery after the conversation and its state instead of beside them;
- collects small reads for 25 ms instead of 8 ms before sending them.

It never delays an approval, a question, a completion, an error or streaming
text, and nothing is sent to a backend, so another client's cadence cannot
change. Settings > General > Data saving says while it adapts, and why; the
switch wins over the measurement. Nothing about it is logged.

## The three larger ideas

Recommended on the figures of 2026-12-27
([slow links measured again](#slow-links-measured-again-2026-12-27),
[a longer compression memory](#a-longer-compression-memory)). None is built.

| Idea | Recommendation | In one line |
| --- | --- | --- |
| A longer compression memory for event streams | **Drop** | At most 13 % smaller updates on text that does not repeat, for over three times the sender's memory |
| One two-way connection per node | **Defer**, and drop it if phones turn out to use HTTP/2 | Headers are about 40 to 50 % of a turn over HTTP/1.1 and about a tenth over HTTP/2 |
| Recent transcripts stored on the device | **Defer** | Switching needs nothing. Coming back to the app is slow; stored text would help, but sending the opening request first should too, with no content on the device |

### A longer compression memory: drop

| Option | For | Against |
| --- | --- | --- |
| **Drop (recommended)** | A turn's stream is 15 to 18 KB on this link, so the best setting saves about 2 KB of the 48 to 64 KB a turn costs | A stream that does repeat itself would gain more; how often live streams do was not recorded |
| Try it between nodes first, as planned | Both ends are ours, so no browser has to offer the coding | The same saving at the higher price: a sender on one node and a receiver on the other for every window |
| Raise gzip from 8 to 32 KiB | 9 to 10 % for about 0.1 MiB per stream, in every browser | Under 2 KB a turn; worth taking only along with other work on that code |

### One two-way connection per node: defer

| Option | For | Against |
| --- | --- | --- |
| **Defer (recommended)** until the hotspot item on the [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md) shows which protocol a phone uses; if it is HTTP/2, drop it | Over HTTP/2 a turn costs 33 to 44 KB, of which the connection's own overhead is an estimated 2 to 5 KB, and no request waits for a connection | A client on HTTP/1.1 keeps paying 20 to 30 KB of headers a turn, and its start-up requests keep waiting for a connection (half of them 1.3 s or longer) |
| Build it | No headers, and we decide what goes first | Replaces the request path of every client and node, with its batching, replay and back-pressure rules, for a cost HTTP/2 mostly removes |
| Send start-up reads in fewer requests | The start still sends 51 to 58 requests, and the batch request exists | Helps starting and coming back only |

### Recent transcripts stored on the device: defer

| Option | For | Against |
| --- | --- | --- |
| **Defer (recommended)**: first do [to-do 8400](../todo/transcripts-and-observation/8400-slow-link-follow-ups.md), then judge by the phone item on the checklist | Switching back shows text in 0.1 to 0.4 s, from memory. After loading the page again the text took 0.6 to 1.7 s from the tap over HTTP/2 and 4.7 to 4.9 s over HTTP/1.1, where the opening request itself left only 3.5 s after the tap | Coming back stays slow until then: up to 5.6 s over HTTP/2 with loss, and over 13 s in two of three visits over HTTP/1.1 with loss |
| Store them, sealed as the lists are | Text would not wait for the opening request, the largest wait over HTTP/1.1. The key was there 1.2 to 3.0 s after the page loaded, about when a person taps | Conversation content on the device. Text would still wait for the code that shows it, and a restarted backend makes the store unreadable |
| Drop it | Settles it | The ticket's condition, reopening shown to be slow, is met for coming back to the app, if not for switching |

**The app's own code is the largest cost left**: about 790 KB at the start and
520 KB at the first opening of an environment, 15 to 17 s and 12 to 13 s on this
link. It is kept on the device afterwards.

## Harnesses

| Harness | What it measures |
| --- | --- |
| `e2e/agent-testing/remote-bandwidth-live.spec.ts` | The single-host matrix: real browsers on a real `dev:test` gateway and Claude CLI with a loopback model, per compression mode, terminal transport and link, plus data saving side by side. Each cell is recorded with an outcome (`qualified`, `incomplete`, `over-budget`) and the run fails unless every cell qualified. How to run it: [agent-testing.md](agent-testing.md#remote-bandwidth-matrix-fake-model). |
| `e2e/agent-testing/remote-bandwidth-meter.ts` | The per-client loopback link the spec uses: exact wire bytes per request class and per invoke command, with optional rate and latency shaping in both directions (kbit/s of 1,000 bits, as the baseline's limiter), and optional jitter and packet loss from a seeded generator. A lost packet arrives late and holds back its own connection, as TCP shows it; a sender slowing down after loss is not modelled. Requests are parsed incrementally, so TCP splits do not change attribution; a peer's end of stream waits behind its queued bytes; a destination that stops reading gets nothing more until it drains, and its buffered bytes count against the queue bound. |
| `e2e/agent-testing/remote-bandwidth-qualification.ts` | The spec's arithmetic (completion from the model's last delta, last stream byte) and its pass rule: expected sample counts, finished and settled terminal bursts, p95 budgets. |
| `apps/backend/scripts/remote-bandwidth-baseline.ts` | The real gateway in process against synthetic workloads (temporary data directory, ephemeral port, random token never printed): aggregate bytes, latency, CPU, heap and gauges, with one slow client that never reads. `--rate-kbps`/`--latency-ms` put each client behind a userspace limiter. |
| `apps/backend/scripts/push-wire.ts` | Bytes at the client's sockets per streamed transcript update, for a viewer that is told to read and for one that takes the change in its push frame. In process, with a fake bridge. Results: [push-events.md](../architecture/push-events.md#bytes-per-streamed-update). |
| `e2e/agent-testing/environment-open-requests-live.spec.ts` | Requests and bytes of a cold visit to an environment with one agent tab, with the same question asked twice shown as such, and a fast and a slowed link side by side. How to run it: [agent-testing.md](agent-testing.md#requests-to-open-an-environment-loopback-model). Results: [below](#opening-an-environment-2026-12-27). |
| `e2e/agent-testing/slow-link-live.spec.ts` | One session step by step over a slow link: starting, idling, opening an environment, a streamed turn, opening sessions again and coming back to the app. Fixed or lossy link, HTTP/1.1 or HTTP/2, the app's own files included; requests, bytes each way and time to visible text per step. How to run it: [agent-testing.md](agent-testing.md#a-session-over-a-slow-link-loopback-model). Results: [below](#slow-links-measured-again-2026-12-27). |
| `e2e/agent-testing/gateway-front.ts` | What that spec puts between its link and a profile's gateway: the built files served as the installed app's gateway serves them, and optionally HTTP/2 with TLS as Tailscale Serve gives a phone. |
| `apps/backend/scripts/stream-window-cost.ts` | Bytes per streamed update, and resident memory per stream on each side, for gzip, zstd and brotli memories from 8 to 256 KiB, on three kinds of text. In process, with a fake bridge. |
| `e2e/agent-testing/stream-window-browsers.ts` | Whether Chromium, Firefox, WebKit and Electron show each frame of a stream with a 256 KiB memory as it is sent, and which codings each offers per origin. `--serve` gives a phone the same check. |
| `apps/backend/scripts/sse-route-probe.ts` | Whether a route holds or re-encodes a gzip event stream (timestamped ticks, client against gateway bytes). |
| `e2e/SseGzipStreaming.spec.ts`, `apps/backend/tests/gateway-sse-gzip-routes.test.ts` | Incremental gzip SSE directly, through HTTP/1.1 and HTTP/2 test proxies, and in Chromium, Firefox and WebKit. |
| `e2e/DataSavingGateway.spec.ts` | Two isolated browser clients with different data-saving preferences against a disposable gateway: reload, hidden and resume, a dropped stream, response bytes and approval and completion latency. |

## Measurements

All figures below were taken on hosts busy with other builds; CPU and latency
are noisy, bytes are not.

### Opening an environment, 2026-12-27

A new browser signs in on the project screen, waits for quiet, opens an
environment with one finished Claude tab and waits for quiet again. Both
columns are commit `c3840a06e`, without and with ork-1175, on beelink, with a
production renderer, a loopback model and three environments in the profile
(`environment-open-requests-live.spec.ts`, three visits each; bytes include
HTTP headers).

| Phase | | Before | After |
| --- | --- | --- | --- |
| Opening the environment | Requests | 33, 33, 33 | 14, 13, 13 |
| | Commands inside them | 33 | 28 |
| | Bytes up | 24,130 | 12,284–12,789 |
| | Bytes down | 26,249 | 19,338–20,925 |
| Starting the app | Requests | 68, 68, 68 | 48, 46, 46 |
| | Commands inside them | 68 | 68–70 |
| | Bytes up | 41,214 | 30,176–31,528 |
| | Bytes down | 37,308–37,309 | 29,128–31,209 |

Five commands of an opening were true repeats: a second transcript and state
read and a second discovery read (both caused by the push subscription's own
first answer), a second list of published items (asked once before and once
after the node's identity was known), a second "To pipeline" offer, and the
deletion of a draft that never existed. The rest of the saving is small reads
sharing a request, so the backend's work falls less than the request count.

These runs still sent `list_human_prompts` in a batch. It has gone alone since
the review of the change. Measured again after that, at `1b41fdace`, three visits:

| Phase | Requests | Commands inside them | Bytes up | Bytes down |
| --- | --- | --- | --- | --- |
| Opening the environment | 14, 14, 15 | 28, 28, 29 | 12,801–13,439 | 19,855–20,847 |
| Starting the app | 48, 45, 46 | 68–70 | 29,671–31,528 | 28,898–31,220 |

On one link of each kind, in the same run: an idle window had fetched 58 script
files on the fast link and 21 on the slowed one (400 ms, 1.6 Mbit/s), the
slowed one said it was adapting because of the round trip, and a finished turn
showed 186 ms after the model's last byte on the fast link and 812 ms on the
slow one, which is the link's own delay (about one and a half of its round trips)
on top. One sample each.

### Slow links measured again, 2026-12-27

Whether the three changes of ork-1173 to ork-1175 (#3045, #3048, #3050) did what
the [report of 2026-12-23](../reports/2026-12-23-low-bandwidth-links.md) expected.
**Before** is `6b0d58cc3`, the report's commit; **after** is `4db8bb8c3`, `main`
with all three. Same host (beelink), headless Chromium, real Claude CLI with a
loopback model, both measured side by side over links of the same shape
(`e2e/agent-testing/slow-link-live.spec.ts`,
[how to run it](agent-testing.md#a-session-over-a-slow-link-loopback-model)).

**Beside the report's own figures.** 400 kbit/s and 150 ms each way, HTTP/1.1,
development renderer, API bytes only, starting and opening not shaped, as the
report did it. Three visits:

| Step | Report, 2026-12-23 | Before, measured again | After |
| --- | --- | --- | --- |
| A streamed answer of about 11 s: requests | 59–64 | 50–53 | 22–23 |
| KB up | 61.9–66.1 | 52.7–53.5 | 21.4–22.3 |
| KB down | 59.9–64.5 | 37.6–39.5 | 29.8–32.8 |
| Opening an environment: requests | 76–79 | 57–61 | 29–31 |
| KB up | 72.4–75.2 | 51.8–56.6 | 30.1–32.1 |
| KB down | 53.8–55.6 | 44.5–48.1 | 34.8–35.6 |

The report's harness was not kept, and this one counts less on the same commit.
**The saving is the step from the second column to the third**, not from the
first: 56 % fewer requests and 59 % fewer bytes up in a turn, and about half the
requests of an opening. `environment-open-requests-live.spec.ts` counts fewer
again (33 before ork-1175, 14 after) because its environment and its quiet period
differ.

**A whole session, the app's own files included.** Production renderer, the files
served compressed and kept as the installed gateway does, the link shaped from
the first byte. Loss is 2 % of packets and the delay varies by 100 ms either way.
HTTP/2 with TLS is what Tailscale Serve offers a browser. Each cell is before →
after, the range of three visits; idle steps were measured once per link. KB are
all bytes on the link.

**Fixed link, HTTP/1.1** (the baseline's link)

| Step | Requests | App files | KB up | KB down | Seconds to text |
| --- | --- | --- | --- | --- | --- |
| Start, to the project name | 61 → 55–56 | 48–49 → 29 | 67–71 → 69–70 | 1,027–1,048 → 836 | 16.5–16.6 → 15.1–15.3 |
| Idle on the project screen, 40 s | 16 → 1 | 19 → 0 | 26 → 0.8 | 420 → 0.4 | — |
| Open an environment for the first time | 48–63 → 28–34 | 26–46 → 38 | 61–87 → 54–59 | 472–892 → 560–563 | 11.4–20.0 → 12.3–12.9 |
| A streamed answer | 51–63 → 21–27 | 0–1 → 0–1 | 54–68 → 20–28 | 39–51 → 28–36 | 0.2–0.4, 0.4–0.5 → 0.2–0.3, 0.4 |
| Idle in the environment, 40 s | 10 → 10 | 0 → 0 | 9.2 → 9.2 | 5.1 → 5.2 | — |
| Open a long chat | 29–31 → 16 | 0 → 0 | 27–29 → 17 | 52–54 → 42 | 1.5 → 1.2–1.3 |
| Switch back to the first | 30 → 11–12 | 0–1 → 0–1 | 29 → 13–14 | 18–19 → 9.7–9.9 | 0.2 → 0.2 |
| Switch back to the long chat | 30–32 → 11–13 | 0 → 0 | 29–30 → 13–14 | 20 → 11–12 | 0.2 → 0.2–0.3 |
| Load the page again, open the long chat | 135 → 92–95 | 9 → 10 | 122–123 → 91–93 | 116–117 → 141–143 | 7.3–7.5 → 6.8–7.2 |

**Loss and changing delay, HTTP/1.1**

| Step | Requests | App files | KB up | KB down | Seconds to text |
| --- | --- | --- | --- | --- | --- |
| Start, to the project name | 61 → 51–58 | 48–51 → 29–51 | 69–73 → 63–68 | 1,043–1,048 → 839–1,016 | 15.6–17.3 → 15.5–17.2 |
| Idle on the project screen, 40 s | 16 → 7 | 18 → 18 | 26 → 19 | 412 → 418 | — |
| Open an environment for the first time | 43–62 → 28–32 | 26–46 → 26–38 | 57–87 → 49–57 | 468–891 → 466–563 | 11.6–19.5 → 10.6–13.4 |
| A streamed answer | 43–48 → 21–31 | 0–1 → 0 | 47–50 → 20–25 | 36–38 → 28–36 | 0.3–0.4, 0.5 → 0.3–0.4, 0.4–0.5 |
| Idle in the environment, 40 s | 10 → 10 | 0 → 0 | 9.2 → 6.9 | 4.9 → 2.8 | — |
| Open a long chat | 28–33 → 15–22 | 0 → 0–1 | 25–31 → 16–25 | 45–57 → 41–47 | 1.0–2.2 → 1.0–1.4 |
| Switch back to the first | 28–31 → 12 | 0–1 → 0 | 27–29 → 14 | 16–18 → 10 | 0.1–0.2 → 0.2 |
| Switch back to the long chat | 30–32 → 11–13 | 0 → 0 | 29–30 → 13–14 | 20 → 11–12 | 0.2–0.3 → 0.2–0.3 |
| Load the page again, open the long chat | 134–135 → 94–99 | 9 → 9–35 | 121–122 → 92–113 | 116–119 → 96–668 | 7.9–8.7 → 7.2–15.8 |

**Fixed link, HTTP/2**

| Step | Requests | App files | KB up | KB down | Seconds to text |
| --- | --- | --- | --- | --- | --- |
| Start, to the project name | 61–73 → 55–57 | 46–58 → 29 | 19–24 → 20 | 981–1,214 → 826–827 | 16.9–17.0 → 16.9–17.3 |
| Idle on the project screen, 40 s | 15 → 2 | 22 → 0 | 6.6 → 0.5 | 414 → 0.6 | — |
| Open an environment for the first time | 44–62 → 26–31 | 26–48 → 38 | 18–25 → 16–17 | 455–871 → 546–548 | 10.5–16.4 → 12.0–12.5 |
| A streamed answer | 52–56 → 18–24 | 0 → 0–1 | 26–28 → 7–11 | 31–35 → 25–31 | 0.3, 0.4 → 0.3, 0.3–0.4 |
| Idle in the environment, 40 s | 6 → 8 | 0 → 0 | 2.0 → 3.3 | 2.0 → 2.9 | — |
| Open a long chat | 28–33 → 14–21 | 0–1 → 0 | 9–11 → 7.3–9.4 | 38–41 → 39–40 | 0.9–1.6 → 1.1–1.5 |
| Switch back to the first | 30–32 → 12–13 | 0 → 0–1 | 11–12 → 6.8–7.0 | 12 → 7.5–7.7 | 0.2 → 0.1–0.3 |
| Switch back to the long chat | 28–30 → 12–13 | 0 → 0 | 10–11 → 6.8–6.9 | 11–14 → 8.8–9.0 | 0.2 → 0.1–0.4 |
| Load the page again, open the long chat | 108 → 74 | 9 → 10 | 29 → 24–25 | 67–69 → 110–112 | 2.9–3.3 → 3.8–4.1 |

**Loss and changing delay, HTTP/2**

| Step | Requests | App files | KB up | KB down | Seconds to text |
| --- | --- | --- | --- | --- | --- |
| Start, to the project name | 69–74 → 55–58 | 54–58 → 29 | 22–25 → 20 | 1,100–1,244 → 826 | 17.7–20.4 → 17.9–20.9 |
| Idle on the project screen, 40 s | 6 → 1 | 14 → 0 | 3.9 → 0.4 | 304 → 1.2 | — |
| Open an environment for the first time | 47–49 → 23–31 | 26–37 → 38 | 20–21 → 15–18 | 457–703 → 543–548 | 12.3–15.4 → 12.7–13.7 |
| A streamed answer | 46–49 → 23–29 | 0–1 → 0–1 | 20–25 → 10–12 | 26–32 → 29–31 | 0.4–0.5, 0.6–1.2 → 0.2–0.4, 0.4–0.6 |
| Idle in the environment, 40 s | 10 → 10 | 0 → 0 | 3.7 → 3.7 | 3.4 → 3.2 | — |
| Open a long chat | 30–31 → 15–16 | 0 → 0 | 10–11 → 7.5–7.6 | 40–48 → 38–39 | 1.1–1.3 → 1.2–1.9 |
| Switch back to the first | 27–30 → 12 | 0–1 → 0–1 | 10–11 → 6.8–6.9 | 10–12 → 7.5–7.8 | 0.2–0.3 → 0.2–0.3 |
| Switch back to the long chat | 28–32 → 12 | 0 → 0 | 10–11 → 6.7–6.8 | 11–14 → 8.6–9.7 | 0.2–0.3 → 0.2–0.3 |
| Load the page again, open the long chat | 113–134 → 88–94 | 9 → 10 | 30–38 → 31–32 | 70–86 → 120–123 | 4.9–5.6 → 5.6–8.0 |

For a streamed answer the last column is how old the text on screen was, at the
median and at the 95th percentile. For the last step it counts from loading the
page and holds a pause of 1.5 s before the test taps the chat.

- **A turn costs about half.** 48 to 64 KB both ways over HTTP/1.1 against 93 to
  118, and the text moves about twice as often (66 to 78 changes on screen
  against 29 to 34). Its age changed little: at this rate the link's own delay
  dominates.
- **Idle on the project screen is silent** when the link is known to be slow. The
  report's 2.2 KB in 40 s was the API alone.
- **The first opening is not faster.** The code it needs is no longer fetched
  ahead, so it is fetched then. The wide ranges of "before" are visits without the
  idle step, where that fetching was still going on.
- **Loading the page again over HTTP/2 got slower**, by about 0.8 s. Three
  project-screen files (46 KB: `shell-features`, `ProjectSearchBar`,
  `RestartBackendDialog`) that used to be fetched ahead are now fetched at that
  moment, beside the opening.
- **Detection misses a link whose delay varies.** Over HTTP/1.1 with loss, one of
  three starts and two of three page loads fetched code ahead, as on a fast link. On those two page loads (30 and 35 files) the text came after 15.7 and
  15.8 s, against 7.9 to 8.7 s before. The rule needs the best of the last eight
  round trips to be 300 ms or more, and this link's average is 300. It was not
  missed on the fixed link or over HTTP/2.

The last two are [to-do 8400](../todo/transcripts-and-observation/8400-slow-link-follow-ups.md).

**Limits.** Bytes and counts are firm; times are from a host busy with other
builds. This is a model of a mobile link: it leaves out connection set-up, a
sender slowing down after loss, and spells without signal, and over HTTP/2 only
totals are known. The window is a desktop's, not a phone's. No phone, mobile
network or second machine was used; those are on the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).

### A longer compression memory

The shipped event stream is gzip with an 8 KiB memory. On 2026-12-23 an
in-process model said a 256 KiB zstd or brotli memory would halve an update
(202 to about 105 B). Measured again on `4db8bb8c3` with
`apps/backend/scripts/stream-window-cost.ts`: one answer of 1,601 updates (739 B
each before compression) as the backend sends them since #3045, compressed
again with each setting, flushed after every update.

Bytes per update, on three texts: this repository's own documentation, a
generated text of about 150 different words without repeated phrases, and one
short text played in a loop. Resident memory per stream is from two runs of 96
streams each, on the documentation text.

| Setting | Docs | Generated | Looped | Sender, KiB | Receiver, KiB |
| --- | --- | --- | --- | --- | --- |
| gzip, 8 KiB (shipped) | 206 | 189 | 206 | 309, 341 | 114, 189 |
| gzip, 32 KiB | 186 | 172 | 185 | 412, 458 | 158, 228 |
| zstd, 256 KiB, level 1 | 200 | 192 | 140 | 535, 553 | 492, 574 |
| zstd, 256 KiB, level 3 | 192 | 182 | 128 | 1,112, 990 | 498, 565 |
| zstd, 256 KiB, level 3, small tables | 194 | 179 | 159 | 551, 617 | 510, 587 |
| zstd, 256 KiB, level 6 | 183 | 177 | 121 | 1,257, 1,231 | 518, 606 |
| brotli, 256 KiB, quality 4 | 187 | 178 | 125 | 854, 846 | 293, 286 |
| brotli, 256 KiB, quality 5 | 180 | 169 | 120 | 1,105, 1,075 | 311, 348 |

- **On text that does not repeat, the best 256 KiB setting saves 11 to 13 %**
  and the weakest almost nothing. Only the looped text comes near the halving of
  2026-12-23. That the earlier model's text repeated in the same way is likely
  but was not checked.
- **gzip at 32 KiB saves 9 to 10 %**, for about 0.1 MiB more per stream. It is
  most of what the best setting gives. The earlier figure was no gain at all;
  the difference is not explained.
- **Memory.** The best setting takes about 1.1 MiB per stream at the sender,
  against 0.3 MiB. Twelve streams, the pool's ceiling, would take about 13 MiB
  instead of 4. Resident memory is noisy: repeats differ by up to 15 % at the
  sender and more at the receiver.
- **Between nodes the cost is on both ends.** The command node opens one stream
  to each other node for every window and decodes it, so each window and node
  adds a sender on one side and a receiver on the other.

**Held-back frames.** None, in 600 frames per case sent one at a time, each only
after the page had shown the one before
(`e2e/agent-testing/stream-window-browsers.ts`), with a 256 KiB memory and with
the shipped gzip, read with `fetch` and with `EventSource`:

| Engine | HTTPS | HTTP on loopback | HTTP on another host name |
| --- | --- | --- | --- |
| Chromium 161; Electron 45.8.2 (Chromium 156), the desktop app's | gzip, brotli, zstd | gzip, brotli, zstd | gzip only |
| Firefox 162.0.1 | gzip, brotli, zstd | gzip, brotli, zstd | gzip only |
| WebKit 27.2, Playwright's Linux build | gzip, brotli | gzip only | not tested |

The table lists what each engine offers, and every offered coding delivered every
frame. A window opened over plain HTTP on a tailnet address could use neither
brotli nor zstd. Playwright's WebKit is not Apple's; what an iPhone offers is on
the [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).

### Live single-host matrix, 2026-11-11

`remote-bandwidth-live.spec.ts` at `498b68766` on `beelink2` (Linux x64, 16
cores, load average 8 to 39 during the runs), profile `rbw52`, Claude CLI
against the loopback model, three headless Chromium clients on one Claude
session and one environment's two terminal tabs (one visible, one in the
background). "Slow link" is each client's own 512 kbit/s link with 40 ms each
way, shaped in the client's loopback relay. Bytes are what crossed each
client's link (HTTP headers and WebSocket framing included), averaged over the
three clients. The gateway's compressor peak was 6 in every `on` cell (three
browsers, two streams each), with no declines, failures, soft desyncs or
dropped streams anywhere.

Idle (an open session and two quiet terminals, 20 s): about 17 KiB a minute per
client in every mode, transport and link, almost all of it invoke backstop
reads (`get_system_usage`, the native view's backstop); the event streams sent
nothing in the window (keepalives are 25 s apart). One cell (`body`, SSE,
loopback) read 52 KiB a minute because of extra backstop reads in its window.

A streamed agent turn (200 lines, one every 25 ms, sent by client 1, watched by
all three; three rounds). At the time the transcript reached a client through
invoke reads of its live update, compressed in both modes, and the event stream
only invalidated; since 2026-12-26 small changes arrive in the event stream
([push-events.md](../architecture/push-events.md#inline-transcripts)). Latency is from the model's first delta to the first line in each
client, and from the model's last delta to the last line:

| Mode | Transport | Link | KiB per client per turn (sender / watchers) | Of which events | First update p50 / p95 ms | Completion p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- |
| on | SSE | loopback | 38.9 / 32.5, 33.5 | 0.8 | 575 / 669 | 615 / 905 |
| on | SSE | slow | 33.1 / 21.2, 21.2 | 0.2 | 693 / 938 | 723 / 947 |
| on | WebSocket | loopback | 33.4 / 27.8, 27.8 | 0.5 | 641 / 674 | 654 / 689 |
| on | WebSocket | slow | 39.3 / 28.2, 28.8 | 0.5 | 652 / 673 | 693 / 703 |
| body | SSE | loopback | 44.7 / 39.1, 39.2 | 6.9 | 616 / 674 | 641 / 908 |
| body | SSE | slow | 39.0 / 33.1, 33.3 | 4.0 | 688 / 927 | 703 / 1,208 |
| body | WebSocket | loopback | 32.3 / 29.4, 26.9 | 2.6 | 637 / 671 | 648 / 682 |
| body | WebSocket | slow | 33.5 / 24.3, 24.3 | 2.6 | 724 / 998 | 757 / 1,012 |

Every client paid for the turn separately: a watcher costs nearly what the
sender does (multi-client bytes scale with clients; nothing is shared on the
wire). All completions were inside the 3 s budget.

These tables were taken with the first version of the relay and spec. A
review then found four measurement defects, all fixed before the `on`-mode
rerun below: the slow link counted 1,024 bits per kbit (so it ran at
524 kbit/s, 2.4 % fast); a completion check could match an earlier round's
identical last line; a connection's end of stream could overtake its queued
bytes; and requests split across TCP writes could be misattributed. The rerun
reproduces the byte and terminal findings, so the decisions stand on it.

### Rerun after the harness corrections, 2026-11-11

The same spec, `on` mode only, three clients and three rounds, on `beelink2`
with profile `rbwfix52`, from the working tree that became `bbf46aee2`. The
relay now parses requests incrementally, delivers a connection's end of
stream after its queued bytes, honours socket backpressure and shapes at
512 kbit/s of 1,000 bits in both directions. Completion is now measured only
when the round's own answer row holds its last line, and every cell must
qualify (expected samples, finished and settled bursts, p95 budgets) or the
run fails. All 25 cells qualified in 507 s.

| Transport | Link | KiB per client per turn (sender / watchers) | First update p50 / p95 ms | Completion p50 / p95 ms | Build KiB / last byte ms | Background tab KiB / last byte ms | Random KiB / last byte ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SSE | loopback | 52.9 / 52.3, 49.4 | 341 / 732 | 585 / 2,271 | 19.3 / 103 | 18.7 / 102 | 152.0 / 66 |
| SSE | slow | 46.8 / 36.9, 36.9 | 717 / 753 | 691 / 1,348 | 19.1 / 406 | 18.5 / 368 | 151.8 / 2,500 |
| WebSocket | loopback | 45.5 / 41.4, 40.6 | 324 / 886 | 385 / 1,134 | 239.3 / 722 | 239.0 / 125 | 200.2 / 43 |
| WebSocket | slow | 50.8 / 39.6, 40.0 | 779 / 981 | 655 / 2,486 | 238.9 / 3,904 | 238.9 / 3,924 | 200.2 / 3,284 |

Completions stayed inside the 3 s budget, but with a wider tail than the
first run (p95 up to 2.5 s against 1.2 s); the smallest sample was 104 ms, so
no round completed before its own last delta. Per-turn bytes were 10 to 35 %
higher than the first run's on a busier host. The terminal results repeat:
`on` SSE carries the build burst in 19 KiB against 239 KiB over the
WebSocket, and on the slow link delivers it in 0.4 s against 3.9 s. The
slow link's queue peaked at 18 KiB per client for an SSE build burst and
about 246 KiB for the WebSocket.

Data saving, same run, client 1 off and client 2 on: a running turn held for
30 s cost 101.6 against 57.1 KiB (71 against 40 invokes); an idle view
6.5 KiB each; the Files panel's All files tab 46.3 against 36.2 KiB (44
against 26 invokes). Completion p50 / p95 was 452 / 513 ms off and
505 / 572 ms on; approval card visible 33 / 62 ms off and 33 / 95 ms on, five
rounds each.

Terminal bursts, written to a terminal session through the backend: 4,000
lines of redundant build output (about 500 KiB of serialised SSE per stream),
the same in the background tab, and 150,000 random bytes as base64 (about
205 KiB). KiB is the terminal bytes each client received; "last byte" is from
the write to the last stream byte reaching the client (one burst per cell):

| Mode | Transport | Link | Build KiB | Build last byte ms | Background tab KiB | Background last byte ms | Random KiB | Random last byte ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| on | SSE | loopback | 19.3 | 580 | 18.3 | 49 | 152.1 | 1,009 |
| on | SSE | slow | 18.6 | 353 | 18.5 | 870 | 152.1 | 2,739 |
| on | WebSocket | loopback | 238.8 | 467 | 238.8 | 44 | 200.2 | 1,014 |
| on | WebSocket | slow | 238.9 | 4,659 | 238.8 | 3,793 | 200.3 | 3,200 |
| body | SSE | loopback | 249.4 | 593 | 248.2 | 103 | 209.4 | 881 |
| body | SSE | slow | 254.0 | 4,846 | 247.9 | 3,929 | 204.5 | 3,255 |
| body | WebSocket | loopback | 238.9 | 78 | 238.9 | 79 | 200.2 | 947 |
| body | WebSocket | slow | 238.8 | 5,210 | 238.8 | 3,813 | 200.2 | 3,191 |

Findings:

- `on` SSE carries redundant terminal output in about a thirteenth of the
  WebSocket's bytes (19 against 239 KiB) and keeps a 512 kbit/s link at its
  latency, where the WebSocket and `body` SSE take 4 to 5 s to deliver the
  same burst. On random output `on` still saves about a quarter (152 against
  200 to 209 KiB). This is what decided the terminal transport.
- A background terminal tab costs exactly as much as a visible one.
- The WebSocket's mode-independence shows: when this was measured it was
  uncompressed in both modes. Since 2026-12-22 it is compressed in `on`.
- The slow link's queue held up to 19 KiB per client for an `on` build burst
  and about 250 KiB for the WebSocket and `body`.

### Data saving in real browsers, 2026-11-11

The same spec and profile, `on` mode, shared SSE terminal stream, loopback:
client 1 with data saving off, client 2 with it on, both on one Claude session
in an environment whose composer was set to Claude's "ask" approval mode. The
byte cells come from one run; the completion row spans five runs and the
approval row three, five rounds each.

| Cell | Data saving off | Data saving on |
| --- | --- | --- |
| Running turn held at "provider working", 30 s | 95.1 KiB, 71 invokes (62 live-update reads) | 57.1 KiB, 40 invokes (32 live-update reads) |
| Idle native view, 30 s | 6.8 KiB, 9 invokes | 6.8 KiB, 10 invokes |
| Files panel, All files tab, watched quiet worktree, 60 s | 38.8 KiB, 43 invokes (12 file-tree and 12 git-status reads) | 28.7 KiB, 25 invokes (3 and 3) |
| Files panel, Changes tab, 60 s | no Files panel read | no Files panel read |
| Completion, release to answer visible, p50 / p95 ms (3 s budget) | 351 to 569 / 355 to 864 | 345 to 567 / 363 to 887 |
| Approval, backend parked to card visible, p50 / p95 ms (2 s budget) | 55 to 60 / 102 to 235 | 60 to 145 / 220 to 265 |

The backend parked each approval 205 to 358 ms (p50) after the model's tool
call. The Changes tab is owned by the event-driven change projection, so it
never polls; data saving changes nothing there. Idle native views were already
backed off for every client. The reviewer tab's backoff was not run live (it
needs a running Multi Review); its read counts are the fake-clock figures
below.

`e2e/DataSavingGateway.spec.ts` passed on the same host and day (desktop and
mobile Chromium projects): over 4.2 s the data-saving client made 5 reads
(390 body bytes) against 8 and 9 (624 and 702), and approvals and completions
reached both clients in 12 to 40 ms.

### In-process baseline, Linux, 2026-11-11

`remote-bandwidth-baseline.ts --sessions 1,4 --duration-ms 6000 --idle-ms 2000`,
then the same with `--idle-ms 3000 --rate-kbps 512 --latency-ms 40`, at
`498b68766` on `beelink2` (load average 34 to 39). KiB a minute per healthy
client, latency p95 in ms; one slow client that never reads:

| Workload | Terminals | body | on | WebSocket | Slow link p95 body / on / WebSocket |
| --- | --- | --- | --- | --- | --- |
| interactive | 4 | 163.7 | 66.9 | 66.7 | 46.5 / 52.9 / 43.0 |
| build | 1 | 4,094 | 495 | 3,815 | 2,566 / 47.3 / 1,993 |
| build | 4 | 16,376 | 1,842 | 15,206 | 7,040 / 55.5 / 7,048 |
| incompressible | 4 | 18,540 | 14,167 | 17,928 | 7,260 / 6,845 / 7,156 |
| agent events | 0 | 345.5 | 38.5 | 345.4 | 44.5 / 45.2 / 42.7 |
| agent + build | 4 | 16,775 | 1,843 | 15,445 | 6,858 / 53.5 / 6,868 |

The ratios match the macOS run below. Unlike it, no slow client was soft
desynced in any case here. On the slow link the `body` and WebSocket cases
with four build terminals had not delivered 2,500 to 2,700 frames when the
case ended, and `on` had delivered every frame.

### Live probe through Tailscale Serve, 2026-11-01

`sse-route-probe.ts` at `0bd214ee4`. Server node `omarchy-hp` (Linux, Tailscale
1.104.1), client a Mac on the same LAN over a direct tailnet path (Tailscale
1.102.4). Each run sent 30 ticks at 1 s, a 60 s idle gap and one last tick, using
a browser's `Accept-Encoding` unless stated. The node's existing Serve handler on
443 was left alone; the probe used 8443 and removed it afterwards.

| Run | Encoding | Missing / duplicates | Held ticks | Delay p50 / p95 / max ms | Keepalives | Client vs gateway bytes |
| --- | --- | --- | --- | --- | --- | --- |
| Serve, HTTP/2 | gzip | 0 / 0 | 0 | 1 / 2 / 10 | 4 | 941 = 941 |
| Serve, HTTP/1.1 | gzip | 0 / 0 | 0 | 1 / 2 / 64 | 5 | 976 = 976 |
| Direct tailnet (control) | gzip | 0 / 0 | 0 | 2 / 53 / 68 | 4 | 940 = 940 |
| Serve, `identity` | none | 0 / 0 | 0 | 1 / 48 / 53 | 5 | 4,260 = 4,260 |
| Serve, reconnect after tick 10 | gzip | 0 / 0 | 0 | 1 / 35 / 83 | 5 | n/a across two connections |

Findings: Serve neither holds nor re-encodes gzip SSE, a quiet stream survives
the 60 s gap, and a reconnect replays with no loss or duplicate
(`streamingActiveAfterClose` was 0 in every run). This workload is 4.5 times
smaller with gzip. It is a slow synthetic stream on a good link, so it proves
route behaviour, not bandwidth or CPU under load.

### In-process baseline, macOS, 2026-10-27

Command: `mise exec -- bun apps/backend/scripts/remote-bandwidth-baseline.ts
--sessions 1,4 --duration-ms 6000 --idle-ms 2000` at `863b5782`, macOS arm64,
Bun 1.4.4, on a machine busy with other builds (CPU figures are noisy and
include the clients, which share the process). Three healthy clients and one
slow client that never reads; keepalive scaled to 5 s (production 25 s);
loopback, no limiter. Bytes are TCP bytes a healthy client read, per minute.
Latency is emit to arrival over every frame; "Missing" counts frames a healthy
client never received.

| Workload | Terminals | Transport | KiB/min per client | Source KiB | Encoded/framed KiB | p50 / p95 ms | CPU ms | Compressors peak | Slow-client desyncs | Missing |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| quiet | 1 | body / on / websocket | 0.3 / 0.4 / 0.1 | 0.1 | 0.1 | n/a | 7 / 11 / 8 | 0 / 8 / 0 | 0 | 0 |
| interactive | 1 | body | 41.5 | 21.2 | 21.2 | 0.3 / 1.6 | 41 | 0 | 0 | 0 |
| interactive | 1 | on | 18.0 | 21.2 | 8.6 | 0.9 / 5.3 | 36 | 8 | 0 | 0 |
| interactive | 1 | websocket | 17.2 | 6.4 | 9.1 | 0.3 / 0.8 | 36 | 0 | 0 | 0 |
| interactive | 4 | body | 163.7 | 83.6 | 83.6 | 0.2 / 0.6 | 31 | 0 | 0 | 0 |
| interactive | 4 | on | 66.9 | 83.6 | 32.0 | 1.6 / 11.3 | 72 | 8 | 0 | 0 |
| interactive | 4 | websocket | 66.7 | 24.6 | 35.6 | 0.2 / 0.6 | 37 | 0 | 0 | 0 |
| build | 1 | body | 3,774 | 2,007 | 2,007 | 0.2 / 0.9 | 95 | 0 | 0 | 0 |
| build | 1 | on | 469 | 2,051 | 244 | 0.6 / 3.5 | 218 | 8 | 0 | 0 |
| build | 1 | websocket | 3,517 | 1,856 | 1,877 | 0.2 / 0.5 | 94 | 0 | 0 | 0 |
| build | 4 | body | 15,259 | 7,903 | 7,903 | 0.2 / 0.6 | 150 | 0 | 115 | 0 |
| build | 4 | on | 1,723 | 8,144 | 893 | 0.6 / 5.6 | 508 | 8 | 0 | 0 |
| build | 4 | websocket | 14,070 | 7,422 | 7,507 | 0.2 / 0.7 | 163 | 0 | 0 | 0 |
| incompressible | 1 | body | 4,352 | 2,313 | 2,313 | 0.2 / 0.5 | 90 | 0 | 0 | 0 |
| incompressible | 1 | on | 3,297 | 2,297 | 1,752 | 0.5 / 4.8 | 261 | 8 | 0 | 0 |
| incompressible | 1 | websocket | 4,163 | 2,200 | 2,222 | 0.2 / 1.5 | 102 | 0 | 0 | 0 |
| incompressible | 4 | body | 17,340 | 8,731 | 8,731 | 0.2 / 0.4 | 129 | 0 | 233 | 0 |
| incompressible | 4 | on | 13,316 | 9,056 | 6,104 | 0.5 / 2.9 | 509 | 8 | 110 | 0 |
| incompressible | 4 | websocket | 16,719 | 8,832 | 8,918 | 0.3 / 0.5 | 174 | 0 | 0 | 0 |
| agent events | 0 | body | 345 | 183 | 183 | 0.2 / 0.5 | 29 | 0 | 0 | 0 |
| agent events | 0 | on | 38.5 | 183 | 19.1 | 0.3 / 1.0 | 36 | 8 | 0 | 0 |
| agent events | 0 | websocket | 340 | 180 | 180 | 0.2 / 0.3 | 23 | 0 | 0 | 0 |
| agent + build | 1 | body | 4,203 | 2,233 | 2,233 | 0.2 / 0.3 | 105 | 0 | 0 | 0 |
| agent + build | 1 | on | 505 | 2,226 | 262 | 0.5 / 4.0 | 220 | 8 | 0 | 0 |
| agent + build | 1 | websocket | 3,941 | 2,079 | 2,101 | 0.2 / 0.5 | 110 | 0 | 0 | 0 |
| agent + build | 4 | body | 15,719 | 8,130 | 8,130 | 0.2 / 0.4 | 138 | 0 | 123 | 0 |
| agent + build | 4 | on | 1,763 | 8,326 | 913 | 0.6 / 5.3 | 492 | 8 | 0 | 0 |
| agent + build | 4 | websocket | 14,727 | 7,768 | 7,855 | 0.2 / 0.4 | 153 | 0 | 0 | 0 |

WebSocket ACK frames per output frame: 0.25 for 50 ms bursts, 0.75 for
interactive bursts. The slow WebSocket client was never desynced within a
case; its queue peaked at 1.1 to 1.5 MiB with four build terminals.

Findings:

- `on` cuts redundant output and agent events 8 to 9 times and random
  printable output about 25 %, for 2 to 3 times the CPU of `body` (clients
  included) and a few ms of extra p95 latency. No frame was buffered or lost.
- Removing SSE and JSON overhead (the WebSocket) matches `on` only for small
  interactive frames; for bulk output it saves about 7 %, so it does not meet
  a bandwidth target on its own.
- Every `on` case ran the compressor pool full: three healthy browsers plus
  the slow one hold eight streams. A fifth browser would get identity.
- A slow SSE client's terminals are desynced at the soft limit (the expected
  recovery path); with `on`, compression keeps it under the limit for redundant output.

### In-process constrained link, macOS, 2026-10-27

Same harness and build, `--rate-kbps 512 --latency-ms 40 --idle-ms 3000`: each
client connection behind its own 512 kbit/s, 40 ms userspace limiter.
"Backlog" counts frames still queued behind the link when the case ended
(9 s); no stream was dropped or desynced in any case.

| Workload | Terminals | Transport | KiB/min per client | p50 / p95 ms | Completion ms | Backlog frames |
| --- | --- | --- | --- | --- | --- | --- |
| quiet | 1 | body / on / websocket | 0.2 / 0.3 / 0.2 | n/a | n/a | 0 |
| interactive | 1 | body / on / websocket | 36.9 / 16.0 / 15.4 | ~44 / ~45 all | ~44 | 0 |
| interactive | 4 | body / on / websocket | 145.5 / 59.5 / 59.4 | ~44 / ~44 all | ~43 | 0 |
| agent events | 0 | body / on / websocket | 302 / 33.7 / 307 | ~44 / ~44 all | ~43 | 0 |
| build | 1 | body | 3,466 | 1,211 / 2,230 | 2,332 | 0 |
| build | 1 | on | 415 | 43.5 / 43.9 | 42 | 0 |
| build | 1 | websocket | 3,265 | 963 / 1,720 | 1,878 | 0 |
| build | 4 | body | 3,761 (link full) | 3,614 / 6,950 | not reached | 2,418 |
| build | 4 | on | 1,538 | 44.7 / 51.6 | 54 | 0 |
| build | 4 | websocket | 3,769 (link full) | 3,596 / 6,870 | not reached | 2,349 |
| incompressible | 1 | body | 3,742 | 1,691 / 3,099 | not reached | 45 |
| incompressible | 1 | on | 3,039 | 695 / 1,280 | 1,340 | 0 |
| incompressible | 1 | websocket | 3,750 | 1,577 / 2,892 | not reached | 12 |
| incompressible | 4 | body / on / websocket | ~3,800 each (link full) | ~3,500-3,800 / ~6,900-7,300 | not reached | 2,296-2,544 |

Findings: on a 512 kbit/s link one terminal of build output already saturates
`body` and the WebSocket (seconds of terminal lag), while `on` keeps it at the
link's latency, and four terminals stay under 55 ms p95 only with `on`. Small
interactive frames and quiet streams are latency-bound in every mode.

### Data-saving read budget (fake clock)

`apps/web/src/lib/data-saving-policy.test.ts` runs the coordinator on a fake
clock with the demands the hooks build and counts scheduled reads for ten
quiet, visible minutes (no invalidations):

| View | Off | On | Change |
| --- | --- | --- | --- |
| Running native view | 1,200 | 600 | −50 % |
| Idle qualified native view | 42 | 42 | 0 |
| Files panel, watched worktree | 120 | 22 | −82 % |
| Files panel, unwatched target | 120 | 60 | −50 % |
| Running reviewer tab | 150 | 22 | −85 % |

Each Files panel read is a list and (on All files) a tree request. These are
request counts; the live run of 2026-11-11 above measured bytes and requests
in real browsers.

## Running the probe through Tailscale Serve

Run on 2026-11-01; the results are under [Measurements](#measurements). Repeat it when Tailscale
or the gateway's stream handling changes. It adds a Serve handler to a tailnet
node, so never run it on a machine whose Tailscale setup must not change. It
uses a synthetic gateway only, so no real data, token or provider is involved.
It takes about ten minutes.

Use a node that is not serving production, and a second tailnet device as the
client. Tailscale Serve needs HTTPS enabled for the tailnet; if `tailscale serve`
asks for that, it is an administrator's decision. In the commands, `PROBE` is
`mise exec -- bun apps/backend/scripts/sse-route-probe.ts`, run from a checkout
of this branch or later.

On the server node:

1. Record `tailscale version`, and check that `tailscale serve status` shows
   nothing on port 8443. Stop if it does.
2. Start the gateway Serve will proxy, in its own terminal. Serve only proxies
   to the local machine, so this one stays on loopback:
   `PROBE serve --port 34990`
3. Start the control, in another terminal, on the tailnet address:
   `PROBE serve --bind "$(tailscale ip -4)" --port 34991`
4. Each prints a `url` and a `tokenFile`. If a port was taken, the gateway moved
   on to another, so use the port in `url` below. Copy both token files to the
   client, for example to `serve.token` and `direct.token`, and keep them private.
5. Publish the first gateway:
   `tailscale serve --bg --yes --https=8443 http://127.0.0.1:34990`

On the client, with `SERVE=https://<node>.<tailnet>.ts.net:8443` and
`DIRECT=http://<tailscale-ip>:34991`. Each run takes about 90 seconds and exits 0
when `incremental` is true:

```bash
PROBE measure --url "$SERVE"  --token-file serve.token  --label serve-gzip-h2 --http2 --out serve-gzip-h2.json
PROBE measure --url "$SERVE"  --token-file serve.token  --label serve-gzip-h1 --out serve-gzip-h1.json
PROBE measure --url "$DIRECT" --token-file direct.token --label direct-gzip   --out direct-gzip.json
PROBE measure --url "$SERVE"  --token-file serve.token  --label serve-identity --accept-encoding identity --out serve-identity.json
PROBE measure --url "$SERVE"  --token-file serve.token  --label serve-reconnect --reconnect-after 10 --out serve-reconnect.json
```

Then clean up on the server node. Do not use `tailscale serve reset`, which
removes every handler on the node:

1. `tailscale serve --yes --https=8443 off`
2. Check `tailscale serve status`, then press Ctrl+C in both `serve` terminals.

Reading the results:

- **Serve does not hold frames** if `serve-gzip-h2` and `serve-gzip-h1` have
  `heldTicks: 0` and `missing: 0`, and their delay is close to `direct-gzip`'s.
  A run over a bad link can show held ticks on the control too, which is the
  link rather than Serve.
- **Serve does not re-encode** if they have `contentEncoding: "gzip"` and
  `bytesMatch: true`.
- **Idle survives** if the last tick arrives (`missing: 0`) after the 60 s gap,
  with `keepalives` of at least 2.
- `serve-reconnect` should show `reconnects: 1`, `missing: 0`, `duplicates: 0`
  and `streamingActiveAfterClose: 0`. A tick missed during the gap can count as
  held, because it really was late.

Record the Tailscale version and the five results under
[Measurements](#measurements). If Serve holds or changes frames, the matrix must
label that route as measuring Serve, and the `on` default (decided on the
2026-11-01 probe) has a new question to answer.

## Terminal WebSocket compression

In mode `on` the terminal WebSocket deflates messages of 1 KiB or more, with
no context takeover in either direction and zlib's default window
([rules](../architecture/remote-gateway.md#compression-and-terminal-transport)).
Under Bun the backend's `ws` import resolves to Bun's built-in module, not the
pinned `ws` package, so anything here must be measured under Bun.

`remote-bandwidth-baseline.ts`, 2026-12-22, Bun 1.5.0, loopback on one host
(gateway and clients share the process, so CPU is both ends'):

| Workload | Terminals × clients | Transport | KiB/min per client | p50 / p95 ms | CPU ms |
| --- | --- | --- | --- | --- | --- |
| build | 1 × 1 | SSE, `on` | 456 | 0.3 / 0.5 | 204 |
| build | 1 × 1 | WebSocket, uncompressed | 4,241 | 0.2 / 0.3 | 155 |
| build | 1 × 1 | WebSocket, deflate | 768 | 0.3 / 0.4 | 147 |
| interactive | 1 × 1 | WebSocket, uncompressed | 19.6 | 0.1 / 0.2 | 14 |
| interactive | 1 × 1 | WebSocket, deflate | 19.7 | 0.1 / 0.2 | 14 |
| build | 4 × 3 | WebSocket, uncompressed | 14,898 | 0.2 / 0.5 | 157 |
| build | 4 × 3 | WebSocket, deflate | 2,969 | 0.4 / 0.9 | 234 |
| incompressible | 4 × 3 | WebSocket, uncompressed | 19,041 | 0.2 / 0.6 | 175 |
| incompressible | 4 × 3 | WebSocket, deflate | 15,064 | 0.5 / 1.5 | 399 |

- Build output shrinks 5.5 times, to 1.7 times the event stream's bytes. The
  event stream keeps its lead because its compressor remembers earlier output.
- Keystroke-sized output is below the threshold: same bytes, same latency.
- **The window stays at its default.** Under Bun a smaller server window keeps
  about 135 to 150 KiB per socket for the socket's life, and context takeover
  280 to 300 KiB; this setting kept at most 20 KiB
  ([3001](../../plans/network-bytes/3001-terminal-websocket-compression.md),
  Bun 1.4; at most 13 KiB when this setting was measured again on 1.5.0). A client
  that demands a small server window is therefore served
  uncompressed.
- Not measured: a link between two machines, and the live two-client spec.
