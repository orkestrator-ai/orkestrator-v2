# Standalone Backend and Remote Gateway

Status: Living — standalone backend and remote gateway.

The backend in `apps/backend` is the authoritative owner of Docker, terminals,
storage, and agent state. Electron can supervise it, or it can run alone and
serve browsers on the same Tailscale tailnet.

Browser traffic is never relayed through orkestrator.dev or Vercel. Those hosts
only deliver the static client; the browser then talks to the machine that is
running Orkestrator.

## Launch modes

- `mise run dev` starts Electron, which supervises one backend. Electron uses
  an ephemeral loopback control listener. Authenticated browsers use a
  separate browser listener on an OS-assigned free port; the bound URL is
  logged (with a local-only fallback when Tailscale is unavailable).
  Losing Tailscale or a browser-port conflict does not take down the desktop
  control channel.
- `mise run start:web` builds and starts the backend without Electron. The
  backend serves the built React app to authenticated browsers.
- `mise run start:web-public` does the same and also allows the hosted
  Orkestrator origins and publishes the listener through Tailscale Serve.
- `mise run dev:web` runs Vite and the backend together. Open the backend URL
  printed in the logs (normally `http://127.0.0.1:34121/` without Tailscale),
  not the internal Vite URL on port `1420`.

Only one backend can own a data directory. Electron can attach to that
owner in [service mode](#desktop-lifetime). Keep the backend private to
the tailnet and avoid Tailscale Funnel.

The published package runs the same service with `orkestrator serve` (the
bare `orkestrator --host …` forms keep working). Its client commands
(`orkestrator project list`, `environment start`, …) attach to an
already-running backend through `POST /__orkestrator/invoke` with the bearer
token, using one versioned command, `public_action`; they never start a
backend. Once serving, every backend publishes a mode-0600
`<data dir>/backend-instance.json` naming its endpoint, generation and the
path of its auth file (never the token). See
[public-cli.md](public-cli.md).

To keep a standalone backend running and let remote clients update it, install
it as a user service with `orkestrator service install -- <serve args>`, or
run `orkestrator service install` alone in a terminal to choose Tailscale
Serve, the tailnet address or SSH interactively. That
uses launchd on macOS and systemd on Linux. The service runs versioned releases
through a launcher, which goes back to the previous release when a new one
fails to start. See [host-updates.md](host-updates.md#standalone-service).

## Desktop lifetime

**Desktop-managed** is the default. Electron starts a child and waits for its
shutdown on quit. Closing the last main window quits on Linux. On macOS the
app stays open until Quit. A first-run setup window can close between steps
without quitting. Existing standalone installations require explicit opt-in.

**Service-managed** keeps accepted work running across closing all windows,
quitting Electron and disconnecting all clients. The machine must stay awake
and the user service must keep running. A macOS LaunchAgent depends on a
login session. On Linux, enable lingering for unattended work after logout.

1. Let important work settle before changing owners. Quit Electron and stop
   any foreground backend. Use the desktop's data directory on every command.
   Check `orkestrator service status` for the directory, configured desktop
   mode, unit and active backend owner. Check for an overriding
   `ORKESTRATOR_DATA_DIR` or pass the exact path with `--data-dir DIR`.
2. Run `orkestrator service install --desktop`. Choose the remote listener
   during installation. Service arguments govern remote access in this mode.
   The desktop web access switch applies only to desktop-managed publication.
   The service also gets a private loopback control listener and command node
   support. Reinstalling preserves the opt-in. A dry run makes no change.
3. Once both mode and owner show `service`, open Electron normally. A browser
   or mobile client can use its authorized service address independently.
   A status of `unknown` or `unreported` cannot confirm a running owner.
   If Local cannot connect, check the unit and service log, restart the unit
   or reinstall a compatible release with the same options, then reopen the
   app. An older release may lack ownership information. Electron never starts
   a replacement or searches other directories in service mode.
4. To pause without changing modes, stop the named user unit with the service
   manager. To revert, quit the app, run `orkestrator service uninstall`,
   verify shutdown, then reopen the app. Data and installed releases remain.
   Explicit shutdown can interrupt work. After a restart, check the
   [operation snapshot](backend-operations.md) for progress and available
   actions before deciding whether to retry an uncertain result.

The opt-in is the presence of `backend/desktop-service` in that directory.
All backend entry points acquire the same process lock before storage opens
and retain it through drain. Under the lock a backend refuses to start only
when the instance descriptor names a process whose identity still matches;
a descriptor left by a crash whose pid was reused does not block startup.
The private version 1 descriptor adds `owner` (`desktop`, `service` or
`foreground`). When a verified service or foreground backend owns an
unenrolled directory, Electron leaves Local unavailable but still opens saved
remote machines.

`service install --desktop` publishes a new enrollment under that lock after
rechecking the owner, writes it only after the unit, and removes it again when
the install then fails. `service uninstall` stops the unit by name even when
its file is gone, and keeps the enrollment, unit and releases unless the
manager confirms the job is stopped or absent; a timed-out or failed probe is
not proof.

Electron verifies file permissions, process identity, the local control
endpoint and a compatible authenticated hello matching installation and
generation. On disconnect it suspends the route and retries discovery for the
same installation with backoff. Only an open event stream resets the backoff;
after about a minute of failures Local is reported unavailable, and discovery
keeps retrying at the capped interval so the same session recovers when the
service returns. A changed generation discards replay cursors. Discovery never
resends a mutation. The launcher owns toolchains and service updates.

## Connecting `orkestrator.dev`

Both devices must be on the same Tailscale network. The hosted client requires
a tailnet-only HTTPS address; a plain `http://100.x.y.z:34121` URL is blocked
as mixed content.

1. Connect Tailscale on both devices.
2. In Electron, open **Settings > Web client**, enable **Allow web access**,
   and save. The app keeps its existing backend, allows the hosted Orkestrator
   origins, and publishes it through Tailscale Serve.
3. Copy the HTTPS backend address and gateway token from that panel.
4. Open [https://www.orkestrator.dev/connect](https://www.orkestrator.dev/connect)
   on the same tailnet.
5. Enter the HTTPS origin as **Backend address** and the token as **Gateway
   token**, then **Connect directly**. Do not add a path, query string, or
   token to the URL.

For a standalone backend without Electron:

```bash
mise run start:web-public
```

Or, without cloning the repository:

```bash
curl -fsSL https://orkestrator.dev/install.sh | \
  bash -s -- --tailscale-serve \
  --allowed-origins https://orkestrator.dev,https://www.orkestrator.dev
```

If Bun is already installed:

```bash
bunx orkestrator \
  --tailscale-serve \
  --allowed-origins https://orkestrator.dev,https://www.orkestrator.dev
```

On macOS, Orkestrator detects `/Applications/Tailscale.app`. If Tailscale is
elsewhere, set `ORKESTRATOR_TAILSCALE_BIN` to the executable.

Copy these two values from startup output:

- The HTTPS address shown by `[gateway.tailscale] available url=`
- The token in the `gateway-auth.json` file shown by
  `[gateway] auth-token.stored file=`

The [portable Docker worker](portable-worker.md) keeps its token on its own volume, copies it to private tmpfs at each boot, and uses a one-time code for registration. The token cannot be edited, only replaced with `ork-worker reset`.

Default token paths:

- macOS: `~/Library/Application Support/orkestrator-v2/gateway-auth.json`
- Linux: `~/.config/orkestrator-v2/gateway-auth.json`

Keep the token private; it grants access to the local backend.

## Service flags and environment

Flags are parsed in `apps/backend/src/options.ts`. Each flag has an
equivalent environment variable unless noted.

| Flag | Environment | Purpose |
| --- | --- | --- |
| `--host` | | Bind address. Default is the first Tailscale address. |
| `--port` | `ORKESTRATOR_GATEWAY_PORT` | Browser gateway port. Default `34121` for the default data directory's backend, and a free port for any other. See [Default gateway port](#default-gateway-port). |
| `--allow-non-tailscale-bind` | | Permit a non-Tailscale bind (local development). |
| `--allowed-origins` | `ORKESTRATOR_GATEWAY_ALLOWED_ORIGINS` | Comma-separated browser origins. Their hosts are also names the gateway answers to. See [Security notes](#security-notes). |
| `--tailscale-serve` | `ORKESTRATOR_TAILSCALE_SERVE=1` | Publish HTTPS through Tailscale Serve. On Linux, run `sudo tailscale set --operator=$USER` once first; otherwise Tailscale answers `Access denied: serve config denied` and the backend exits. |
| `--tailscale-serve-port` | `ORKESTRATOR_TAILSCALE_SERVE_PORT` | Serve HTTPS port. Default `443`. |
| `--tailscale-bin` | `ORKESTRATOR_TAILSCALE_BIN` | Tailscale CLI path. |
| `--compression` | `ORKESTRATOR_GATEWAY_COMPRESSION` | `off`, `body` or `on` (default; adds SSE gzip). See [Compression and terminal transport](#compression-and-terminal-transport). |
| — | `ORKESTRATOR_PUSH_INLINE_CHANGES` | `off`, `0` or `false` stops the backend sending transcript changes inside the event stream; clients then read them. Default on. See [push-events.md](push-events.md#inline-transcripts). |
| `--data-dir` | `ORKESTRATOR_DATA_DIR` | Application data directory. |
| `--docker-image` | `ORKESTRATOR_DOCKER_IMAGE` | Image tag. Default `orkestrator-v2:latest`. |
| `--control-host` / `--control-port` | | Loopback Control MCP listener. |
| `--loopback-client-port` | `ORKESTRATOR_LOOPBACK_CLIENT_PORT` | Additional `127.0.0.1` client gateway, the SSH forwarding target. `0` picks a free port. |

Local-only development bind:

```bash
bun run --cwd apps/backend start --host 127.0.0.1 --port 34121 --allow-non-tailscale-bind
```

### Default gateway port

Only the backend of the platform default data directory (`isDefaultDataDir`, the
same rule as the [Control MCP port](control-mcp.md)) defaults to `34121`, because
remote machines reach it there. With no `--port` or `ORKESTRATOR_GATEWAY_PORT`,
every other data directory and any `--runtime-flavor agent-test` backend takes a
free port that changes on each start (`implicitGatewayPort` in
`apps/backend/src/options.ts`). `mise run dev` asks for a free port too
(`desktopGatewayPort`). So a second backend cannot move the main install's address
by starting first. An explicit port always wins, on any data directory.

A second backend that remote clients reach needs a stable address, so give it
`--port`. The bound URLs are in `backend-instance.json`, and `orkestrator service
install` prints them. The questions in `service install` offer a port for the
tailnet address.

`service install --data-dir <other> -- --tailscale-serve` without `--port`
writes a free port chosen at install and `--strict-gateway-port`. Reinstalling
keeps a valid nonreserved pin; saved zero, fixed or invalid ports are replaced.
If the pin becomes occupied, startup fails without publishing another target.

Standalone Serve also records ownership atomically in
`<data-dir>/standalone-serve.json` before publishing its root proxy. Older units
and hand-started backends can therefore recover their owned root when a free
port or fallback changes across restarts. On the first update, ownership is
recovered from the last successful `backend-instance.json` (the loopback primary
URL and HTTPS browser URL). Only the matching tailnet-only root is replaced;
other paths survive, and foreign roots and Funnel configurations remain
conflicts. Keep these files when repairing a service. An old service with no
usable ownership evidence needs host-side inspection of its Serve configuration
before removing its stale root; reinstalling with a port alone cannot prove
ownership of an unknown target.

If a non-strict port is taken, the gateway tries the next 20 ports and then a
free one. The walk skips `34121`, `34122`, `ORKESTRATOR_CONTROL_MCP_PORT` and the
loopback client port. Every OS-assigned browser port is also checked against
these reservations and released and retried if reserved. A port asked for by
name is still tried first.

An existing service on a custom data directory that was installed without
`--port` keeps its arguments across a self-update, so after updating to a
release with this rule it takes a free port and a saved direct tailnet address
such as `http://100.x.y.z:34121` stops connecting. Reinstall it from host-side
access (for example SSH) using the exact version the service just updated to,
including its prerelease suffix if present. Use the same data directory and
serve flags plus a port other than 34121 or 34122. Replace
`<installed-version>` with that exact version:

```bash
bunx orkestrator service install --release "<installed-version>" --data-dir /path/to/data --yes -- --host 100.x.y.z --port 45000 --strict-gateway-port
```

Update saved remote connections to the address the installer prints.
Releases carrying the rule shipped without a release note about it; the user
decided on 2026-11-28 not to publish one.

## Compression and terminal transport

`--compression` sets the client listeners' mode
(`GATEWAY_COMPRESSION_MODES` in `apps/backend/src/gateway-support-core.ts`):

- `off`: nothing is compressed.
- `body`: eligible ordinary responses and static assets are
  compressed; event streams are not.
- `on` (default): `body` plus gzip on direct `/__orkestrator/events` streams
  (`GzipEventClientWriter`) and proxied event streams
  (`createSseGzipCompressor`). Each frame, keepalive comment and
  `gateway.keepalive` event is sync-flushed, so delivery stays incremental. A
  client that does not negotiate gzip gets identity. Both kinds of stream send
  `Vary: Accept-Encoding` either way. A proxied upstream that sends
  `Cache-Control: no-transform`, or that already sent a coded body, is forwarded
  as it is.
  A proxied compressible body that declares no length (a chunked HTML or JSON
  answer) is gzip in the same way, sync-flushed per chunk and inside the
  same streaming slots, counted as `unsized-body`; with no free slot, or in
  `body` mode, it streams as identity. A body with a length is buffered and
  compressed whole, as below. Before network-bytes ticket 2019 every response
  without a length streamed as identity; the repository's preview fixture
  sends all 14 of its compressible responses without one, while a Vite 8 dev
  server sends a length on each.

A command node's relay to a leaf (`/__orkestrator/nodes/<id>/…` in
`apps/backend/src/core/nodes/node-relay.ts`, and the multiplexed
`/__orkestrator/nodes/events`) compresses the client hop the same way, through
`apps/backend/src/gateway-relay-encoding.ts`. A compressible body is held up
to the dynamic proxy budget when the leaf declares a length. Declared identity
bodies fill one reserved buffer. Coded bodies grow their reservation in place
and charge both copies before joining decoded chunks. If the budget cannot
cover the join, the chunks stream as identity. The relay keeps its reservation
until the downstream write callbacks retire the buffered bytes. Each write
has 30 seconds to complete before the relay closes the response.

A leaf's coded answer passes through as it is: the relay does not decode it,
and sends the leaf's bytes with the leaf's `content-encoding` and
`content-length`. It does so only for a coding the client accepts. Any other
known coding (gzip, deflate, br, zstd) is decoded first and the body then
follows the rules below, so a client never receives a coding it did not ask
for. Part of a coded body (a `206`) and a coding the relay does not know cannot
be decoded: they pass through to a client that names every coding used, and
any other client gets a 502. A coded stream passes through only in mode `on`,
and holds none of the command node's streaming slots.

A passed-through body with a declared length has the limits of a held one: the
relay drops the connection when the leaf sends nothing for 30 seconds or a
write to the client takes that long. The head is already sent, so the client
sees a short body rather than a 502. Event streams and bodies without a length
have no such limit.

For a body the leaf sent uncoded, a compressible response without a declared
length streams immediately,
gzip-coded per chunk in a free streaming slot (`unsized-body`) and identity
otherwise. An event stream is gzip,
sync-flushed per write, inside the streaming slots. A leaf marks its event
streams `no-transform`. The relay chooses the coding for the leaf gateway's
native `/__orkestrator/events` stream and keeps the directive for downstream
proxies. It honors `no-transform` on loopback application streams and other
responses. When the leaf route is
on a loopback, private, link-local, `.local`, `.lan` or `.home.arpa` address
(`isLocalNetworkHost`), the relay asks the leaf for `identity`: the bytes cost
nothing on that hop, and the command node codes them for the client. A tailnet
address (`100.64.0.0/10`, Tailscale's IPv6 range, `.ts.net`) is not local,
because it is what two machines use when they are not on one LAN (decided
2026-12-22, network-bytes 3002; it had counted as local since 2026-12-06). The
command node's own event subscriptions follow the same rule.

The relay combines the command gateway's CORS variation, the leaf's `Vary`
and `Accept-Encoding` when coding varies. A wildcard takes precedence. A
compressed relayed loopback preview uses the `ork-relay` suffix on its weak
validator. On revalidation the relay removes its own suffix, leaving any
validator from the leaf's proxy intact, and restores its validator on a 304.

A proxied body the gateway compresses, or that the legacy browser preview
route rewrites, no longer matches the upstream `ETag`, so the gateway sends a
weak tag derived from it instead of dropping it:
`W/"<upstream tag>|ork:<w|s>:<coding>[:<rewrite key>]"`
(`apps/backend/src/gateway-proxy-etag.ts`). The rewrite key covers the route's
prefix and port and the rewriter's own code, so a tag never revalidates bytes
rewritten for another route or by another build. On `If-None-Match` the
gateway sends the upstream's own tag, exactly as the application issued it,
and answers the application's `304` with the tag the client holds; a derived
tag for another route is not sent upstream. Reloads of a previewed dev server
then revalidate instead of downloading, rewriting and compressing every
module again.

**Host-generated siblings.** The desktop installer carries the web client without its `.br` and `.gz`
siblings (about 12 MB beside 28 MB of originals): the root `package.json`
filters them out of the `web` resource. The backend's gateway makes them on the
host instead (`apps/backend/src/gateway-precompressed-cache.ts`, turned on by
`precompressedSiblings` in `main.ts`):

- The first request for a coded static asset that has no sibling starts one
  run. It compresses the whole client with the build's own settings
  (`@orkestrator/protocol/node/static-precompress`, brotli 11 and gzip 9), so a
  generated sibling is byte for byte what the build would have shipped.
- Until the run finishes, such a request is compressed on the fly as below. A
  host nobody opens remotely never pays for a run.
- The set lives in `<data dir>/web-client-precompressed/<build key>/`. The key
  is a digest of every source's path, size and modification time, so an update
  makes a new set and the run removes the old one.
- A sibling is served only from a complete set, and only while its source
  still has the size and time it was made from. Files are written into a
  staging directory that is renamed to the key at the end, so an interrupted
  run leaves nothing that can be served.
- zlib works on the libuv pool, one file at a time. On a Core Ultra 9 285H the
  whole client (334 sources, 663 siblings, 11.8 MB) took 23 s with at most
  2 ms of event-loop lag (2026-12-12).
- Bounds: 4,096 sources, 16,384 scanned entries, 256 MiB of sources, and no
  sibling for a single file over 32 MiB. Past a bound nothing is generated and
  assets keep being compressed on the fly.
- A renderer root that already holds siblings (a development build) is left
  as it is, and nothing is ever written under the renderer root.

A static file with no precompressed sibling is compressed on the fly, up to
`MAX_STATIC_FALLBACK_SOURCE_BYTES`. Its tags depend only on the source file and
the coding, so a revalidation is compared with them before anything is
compressed (`heldStaticFallbackEncoding` in `apps/backend/src/gateway-proxy.ts`).
A match answers `304` with the variant the client holds and no coded
`Content-Length`, which only compressing would tell us. `If-None-Match: *` and
`If-Modified-Since` alone name no variant, so they still compress first.

That date-only path is kept as it is on purpose (to-do 6160, retired
2026-11-13): no engine we ship takes it, and the alternatives either name a
coding no 200 would send or omit the tag RFC 9110 requires on a `304`.
`apps/backend/scripts/static-revalidation-probe.ts` drives each Playwright
engine through a first load, a reload, a second navigation and two `fetch()`
modes against the real gateway with `compression: "body"`. Chromium 158 (Linux,
2026-11-11; macOS, 2026-11-13) sent 8 revalidations and WebKit 27.2 (macOS
27.2, 2026-11-13) sent 5, every one with both `If-None-Match` and
`If-Modified-Since`: none by date alone. `apps/backend/tests/gateway-static-revalidation.test.ts`
("revalidating a static file by date alone") pins what such a request gets: a
`304` with the headers a 200 would send now, after one compression. Rerun the
probe if a shipped client changes engine; a date-only revalidation there would
reopen this.

Request bodies can be compressed too. The hello advertises
`coded-invoke-bodies` (`BACKEND_CAPABILITIES.codedInvokeBodies`), and
`/__orkestrator/invoke` then accepts `content-encoding: gzip`. The gateway
decodes it after authentication. The shared cap and each command's limit apply
to the decoded bytes, and a body that decodes to more than
`MAX_CODED_INVOKE_BODY_RATIO` (256) times its coded size is refused with 413.
A truncated, corrupt or trailing-garbage body is a 400, and any other coding is
a 415. A command node's links to its leaves and the browser's node transport
code a body of at least `CODED_INVOKE_BODY_MIN_BYTES` (16 KiB), but only after
a hello that advertises the capability. On a relay base the hello comes from
the leaf, so the browser also requires the command node's
`x-orkestrator-relay-coded-invoke: gzip` response header. They send identity when coding saves
less than a tenth or would pass the ratio. The browser uses `CompressionStream`,
and does not code while the page is hiding. The relay decodes a coded invoke to
apply its allowlist. It forwards the coded bytes to a leaf that advertises the
capability, and the decoded body to any other leaf. `compression.codedRequestBodies`, `codedRequestWireBytes`
and `codedRequestDecodedBytes` in `/__orkestrator/metrics` count them. A
route's request bytes are the bytes on the wire, and a command's are decoded.
Base64 in JSON stays: gzip brings a file chunk of source text to about a third of
what it sent before, and an image's base64 back to about the image's own size
(network-bytes ticket 2017).

Streaming gzip contexts are shared by direct, proxied and relayed streams and
capped at `MAX_CONCURRENT_STREAMING_COMPRESSIONS` (12); a stream that finds the
pool full continues in identity for its whole life and counts as declined,
in total and for its kind (`compression.streamingByKind` in
`/__orkestrator/metrics`: `events`, `terminal`, `proxied`, `relayed`,
`unsized-body`). A browser holds two event streams (the main stream and one
shared terminal stream), so six browsers with no relayed streams fill the pool.

Every streaming compressor is created by `createStreamingGzip`: level 6, an
8 KiB window (`windowBits` 13), memory level 7 and 16 KiB output chunks. On
Bun 1.4 one holds about 244 KiB resident after a build-log burst, against
about 384 KiB at zlib's defaults (32 KiB window, memory level 8) with the
64 KiB chunks used before 2026-12-12, so twelve hold slightly less than the
earlier eight (about 2.9 MiB against 3.0 MiB). The smaller window costs about
1 % of the ratio on build output (7.93 against 8.04) and 4 % on agent events
(8.40 against 8.79). `apps/backend/scripts/streaming-compressor-memory.ts`
measures both; run one setting per process. zlib's own state for the full pool
(window, hash tables and one output chunk each) is held under
`STREAMING_COMPRESSION_STATE_BUDGET_BYTES`, the earlier pool's 2.5 MiB, and a
test fails if a later change raises the ceiling or the window past it. The direct writer counts its compressor backlog in the
slow-consumer limits. The control listener never compresses
(`compressionModeForListener`).

Terminals use HTTP/SSE unless the browser opts into the terminal WebSocket
(`TerminalWebSocketGateway`, `apps/backend/src/terminal-websocket-server.ts`)
through the `terminalTransport` option or the
`orkestrator-terminal-transport` localStorage key set to `websocket`
(`TERMINAL_TRANSPORT_STORAGE_KEY` in `apps/web/src/lib/native/web-gateway.ts`).
Leaf workspace clients always use it: the browser's node client for input and
output, and Electron main for a desktop window's input and the output of the
terminals that window shows ([below](#leaf-terminals-from-the-desktop)).
The socket has process-wide socket and channel limits and a per-socket channel
limit. In compression mode `on` it also negotiates `permessage-deflate` with a
client that offers it: messages of 1 KiB or more are deflated, each on its own
(no context takeover in either direction), and a keystroke's echo goes out as
it is. At most `TERMINAL_WEBSOCKET_MAX_COMPRESSED_SOCKETS` (32) sockets hold
the extension; past that a new socket opens uncompressed and counts in
`terminalWebSocket.compressionDeclined` on the metrics route, where
`compressedOpen` is the gauge. Modes `off` and `body` and the control listener
never negotiate it. Browsers offer it themselves; Electron main's client
offers it through `connectPreviewWebSocket({ inflate: true })` and inflates
under the same payload bound. It allows a deflated message an eighth more bytes
on the wire, because data that does not compress grows slightly. A client or proxy that drops the offer, or an
older peer on either side, keeps uncompressed frames, and a relayed socket
carries the leaf's agreement through untouched. The framed-byte metrics count
messages before compression.
Output ACKs are cumulative and coalesced for 1 s; they are advisory, and flow
control reads the socket's buffer instead.

The one subprotocol is `orkestrator-terminal.v1.input-results`
(`TERMINAL_WEBSOCKET_SUBPROTOCOL`); a client offering anything else, the plain
`orkestrator-terminal.v1` included, is refused with 426. Input that succeeded
is answered by a cumulative `input-results` frame per channel per flush
("everything up to this id"), and a failure or a resize keeps its own
`operation-result`; the renderer treats an `operation-result` for a successful
input as a protocol error. Input on a
channel completes in id order and collected results go out ahead of any other
control frame, so a cumulative frame never covers an input still in flight or
about to fail. Nothing waits for a batch: the frame goes out in the flush a lone
result would have used, so results merge only when they finish together.

`apps/backend/scripts/terminal-input-results-probe.ts` checks this in real
engines: the renderer's own client in a page, typed into by Playwright (52 keys
25 ms apart, 316 with no delay, then a reload), against a leaf gateway with an
echoing fake backend, directly, through a command node's relay, and behind a
proxy that adds 40 ms each way. In WebKit 27.2 and Chromium 158 on macOS
(2026-11-13, three WebKit sets) every route negotiated
`orkestrator-terminal.v1.input-results`, the relay included (that run also
checked that offering only the since-retired v1 gave one result per input). No input failed or fell back, the backend
received and echoed exactly what was typed, and input worked after the reload.
Typing 25 ms apart gave one result per key on every route; the frames are
smaller (3,215 against 4,567 bytes for 52 keys). Keys with no delay merged only
on the latency route (308, 260 and 309 result frames for 316 keys, against
314 to 316 elsewhere). The real-shell run in Chromium found the same (1202
task 11, retired). The frame stays: it is about 30% smaller and adds no delay.
A real remote route and a phone are in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)
(5080 (retired) task 3).

The flush stops moving channel frames to a socket holding 256 KiB and resumes
from the `ws.send` callback, so a backlog stays in its own channel's queue and
the 512 KiB channel limit desyncs only the channel that built it. Control frames
ignore this watermark and have their own hard limit. Several flooding channels
together can still reach the 2 MiB socket limit, which then desyncs whichever
channel has output next, because by then the socket really is behind.

Terminal input and resizes wait on one ordering tail per session, owned by the
gateway rather than the socket, so a plain disconnect still delivers what was
already accepted and a reconnect cannot overtake it. Revocation is the
deliberate exception: credential rotation, gateway stop, and the expiry or
revocation of a socket's own browser session or client grant all refuse
everything still queued, including what a disconnected socket left behind. The
one operation already running in the backend cannot be recalled.

A socket keeps its expiry timer and revocation subscription until its last
queued operation settles, so a queue is still refused if its credential lapses
after the disconnect; each socket kept this way holds an operation, so the
operation limits bound them. A credential still valid at its deadline (renewed
or refreshed) is watched on, open socket or not. `ClientGrantService` tells a
grant's listeners whenever its record goes (one grant, a controller's, all of
them, or found expired), through the `onGrantRevoked` node hook, so a terminal
socket or event stream it authorized closes at once rather than at the grant's
original deadline.

Local desktop windows use the gateway directly, including when a service
owns the backend. The former opt-out is ignored. After the default shipped in
2.37.6-beta and held through 2.41.4-beta, task 3 of 4501 (retired) removed the
local relay. `packaged-security-electron.spec.ts` covers a fresh profile and a
legacy opt-out under the packaged `file://` policy.

- `gateway-sync` hands
  the preload the backend's origin. The preload then exposes
  `orkestratorDesktopHost` instead of `orkestrator`, because a context-bridge
  property cannot be replaced. `installLocalDesktopGateway` composes
  `window.orkestrator` from that host and a gateway client. Most commands
  and events cross no bridge. [Remote access](remote-access.md) calls,
  reads included, go through trusted IPC so main can sign them for its own
  child backend.
  File-draft saves and deletes are also exceptions. They are
  handed immediately to a bounded main-owned IPC queue with per-client CAS
  revision tracking. Queued writes survive renderer reload or close, including
  payloads above fetch keepalive limits; a failed revision fences its successors.
  Native APIs and events main raises itself (menus, connection
  lists, `local-backend-unavailable`) stay on IPC. The window sets no
  `orkestratorGateway`: it is still a local client.
- It talks to the control listener, the origin main already uses, which never
  compresses. Like every web client, it carries all of its terminals on one
  filtered SSE stream; `terminalEventSource` makes that stream an `EventSource`
  even though the window has a `baseUrl`, since main adds the credential below
  the page. The terminal WebSocket stays a separate choice.
- The page never holds the token. `directTransportAuthorization` lets main's
  `webRequest` hook add it for exactly this origin and the `invoke` and `events`
  routes, and the request presents the backend's own origin, which any launch
  answers whatever `--allowed-origins` lists.
- While a service route is suspended (not verified again since a disconnect)
  or after a retarget moved it to another origin, the same hook cancels the
  window's `invoke` and `events` requests to that origin before they are sent
  (`directTransportBlocked`). Withholding only the credential would still send
  a command body to, and accept answers from, whatever now listens on the port.
  This holds even when a node scope of the same window now authorizes that URL
  (a tunnel that took the port): its bearer is never attached to a stale Local
  command. A desktop window's node scopes reach their nodes over main's IPC,
  never through these two routes, so only stale Local requests are refused;
  their other gateway paths (files, previews) are unaffected.
- Main keeps its own stream for host updates, logging policy and profile
  changes. It always excludes terminal output (`excludeEvents=terminal-output-`).
  If the service comes back on another port (a restart, or a same-generation
  route move), main verifies the new route and tells each Local window
  (`local-gateway-moved`, `service-window-refresh.ts`). The page asks its
  preload for the current origin (`resolveBaseUrl`, which reads `gateway-sync`
  again) and moves its gateway transport there in place
  (`NodeTransport.retarget`): later requests use the new origin and every
  stream reopens there from its cursor, as after a restart on the same port.
  The document is not reloaded, so nothing typed into it is lost. The page
  checks once more after it starts listening, so a move between the preload's
  read and that listener is not missed, and reloads only when its transport
  cannot move in place (a terminal WebSocket). The origin the service started
  on is recorded at launch, so the first move counts too.
- Remote connections still use main's event relay, including the filtered
  stream for [watched nodes](command-nodes.md).

Measured on macOS with nothing attached over the DevTools protocol (2026-11-06,
`local-gateway-transport-cpu-electron.spec.ts`), a direct window costs Electron
main less than a relay window: a 1.29 MB terminal burst shown in two windows
cost main 4–7 ms against 46–54 ms. The pages parse their own streams instead,
so the renderers spend more (137–178 ms against 81–85 ms). The `webRequest`
hook adds no measurable JavaScript time: it runs once per request, and a
stream's chunks do not pass through it. A page driven over the DevTools
protocol reverses the result: each load and stream chunk becomes a DevTools
event that main forwards, which the relay's IPC delivery does not produce
([agent-testing.md](../development/agent-testing.md#measuring-electron-mains-cpu)).

The default became `on` on 2026-11-01, after a live probe through Tailscale
Serve showed no held frames and no re-encoding. `--compression body` is the
rollback. The terminal transport stays the shared SSE stream: on the
single-host matrix of 2026-11-11, `on` SSE carried redundant build output in
about a thirteenth of the opt-in WebSocket's bytes and kept a 512 kbit/s link
at its latency. The measurements, the harnesses
(`apps/backend/scripts/sse-route-probe.ts`,
`apps/backend/scripts/remote-bandwidth-baseline.ts` and
`e2e/agent-testing/remote-bandwidth-live.spec.ts`) and the decisions they
settled are in [remote-bandwidth.md](../development/remote-bandwidth.md).

`apps/backend/tests/gateway-sse-gzip-routes.test.ts` and
`e2e/SseGzipStreaming.spec.ts` prove incremental delivery directly, through
HTTP/1.1 and HTTP/2 test proxies, and in real browsers.

### Leaf terminals from the desktop

A desktop window shows a leaf workspace's terminals through Electron main, which
holds the workspace grant: the page never sees it
([renderer-security.md](renderer-security.md)). Main's workspace client
(`BackendHttpClient` with `terminalWebSocket`, set for every leaf workspace by
`ConnectionManager.installWorkspace`) sends that terminal input over the leaf's
terminal WebSocket (`apps/desktop/electron/terminal-input-socket.ts`), so a key
no longer waits for the previous batch's POST to come back, and receives on the
same socket the output of the terminals the window shows. The workspace's main
event stream asks for `excludeEvents=terminal-output-`, so output of terminals
and agent panes nobody shows never leaves the leaf (nor, for a relayed
workspace, the command node). The local backend keeps HTTP and its own stream:
its round trip is a loopback one.

- **Same protocol, one channel per terminal.** One socket per workspace
  connection, one channel per terminal, opened when the terminal reads its
  snapshot, resizes or starts, or when the window shows it. A channel for a
  terminal the window does not show carries `output: false`, so the server
  sends no output, replay or desync on it; an older server ignores the field
  and streams output, which main discards. Input frames carry the generation
  of the `subscribed` frame, which the server pins to the channel. Container
  and worktree terminals share the leaf's terminal registry and wire input.
- **Shown terminals.** The renderer listens to `terminal-output-<id>` while
  both the pane and its environment are visible. The preload reports node
  listens to main ([federation.md](federation.md#events)), and
  `DesktopWindowContexts` tells the workspace connection which terminals they
  are (`setTerminalOutputSessions`). `TerminalOutputRouter`
  (`terminal-output-router.ts`) gives each one an output channel (an existing
  input-only channel is replaced once its writes are answered) and hands its
  frames to the window as `{ text, generation, revision }`, the event stream's
  shape. A terminal no longer shown is unsubscribed, so its output stops at
  the leaf. Its session stays attached and reads a snapshot when shown again.
- **Recovery.** Output is a hint over the leaf's snapshot, never replayed by
  main. The renderer's `outputReady` waits for the terminal's first path
  (`orkestrator:nodes:listen-ready`) and then reads its snapshot. The first path
  also sends a reconcile notice in case readiness timed out before it opened.
  A closed socket or restarted channel resubscribes with the cursor of the last
  frame delivered. A server desync clears that cursor so an oversized replay
  cannot repeat. A `delta` or `current` answer is
  continuous, and anything else, including any change of path, sends the
  renderer `{ desynced: true }` so it reads its snapshot again. A closed socket
  is reopened for shown terminals without waiting for a keystroke.
- **Output fallback.** A terminal the socket cannot carry (the upgrade refused
  by an older leaf or relay, the channel refused, or the channel not back
  within 2 s) moves to one filtered event stream
  (`excludeEvents=terminal-output-&includeEvents=terminal-output-<id>,…&includeEventsExact=1`).
  It uses the terminal-only handshake without a push connection or an
  authoritative replay cursor. Older leaves ignore `includeEventsExact`
  and keep their existing prefix filter. Each open of the stream asks its terminals
  to reconcile, because terminal output is never replayed. The terminal moves
  back to its channel when the socket offers one. Once the leaf has named the
  stream (its first frame, `gateway.terminal-stream`), a terminal joining or
  leaving it changes its filter in place (`set_terminal_stream_events`, sent
  by `BackendHttpClient` with the credential that opened the stream; efficiency
  item 2011). Once the leaf applies the change, any terminal entering or
  returning to SSE reconciles, including a terminal still in the filter after
  a socket outage. Terminals that stayed on SSE continue without a snapshot
  read. One change is in
  flight at a time, with a 4 s deadline; a change within 1 s of the open waits
  for the id. A leaf that names no stream (one before the command), or a
  change that is refused, stale, failed or unanswered, reopens the stream with
  the new filter, as before.
- **Routes.** Direct and SSH-loopback routes authenticate the grant in band
  (the leaf refuses an origin-less upgrade authenticated by header). The relay
  route (`/__orkestrator/nodes/<id>/__orkestrator/terminal/workspace`) sends the
  command-node credential to authorize the upgrade at the relay and a separate
  leaf grant. The relay authenticates to the leaf with that grant, which keeps
  the socket subject to its workspace's renewal and revocation. An older relay
  cannot serve this route. Sockets are
  `connectPreviewWebSocket` over `node:net`/`node:tls` with Nagle off.
- **Fallback.** Until the channel is ready, and for five minutes after a route
  refuses the upgrade (400, 403, 404, 405, 426 or 501; an older leaf or command
  node), `send` declines and the write goes over HTTP. The shared sequencer
  waits for earlier socket results before entering HTTP and batches input
  while the channel is unavailable. A recovered channel waits for the HTTP
  queue to drain. Resize, detach and explicit resume wait
  for outstanding acknowledgements even after the callers have been cancelled.
  After a disconnected socket, the leaf also drains previously accepted
  operations before invoking HTTP input, resize or detach. Older leaves that
  omit `input-preserves-bom` receive frame-leading U+FEFF over HTTP.
- **Grants.** A renewal keeps the same token, so the socket carries on. A new
  route or credential retires the socket: it takes nothing new and closes once
  its writes are answered, and that terminal's next writes use HTTP until
  then. A revoked or expired grant closes the socket with 4003; the leaf
  refuses what it had queued, main fails those writes (fencing the terminal,
  since one may already have run) and reopens the grant, as a refused HTTP
  request does. Suspending the client (no verified route) retires the socket.
- **Liveness and bounds.** A write unanswered for 30 s closes the socket and
  fails what it held. A quiet socket is pinged every 10 s (the `ping` feature)
  and replaced after two unanswered pings. A missing ready or subscribe reply
  also retires the link. Pending input is capped at 256 frames and 1 MiB per
  terminal, and 1,024 frames and 2 MiB per socket. Overflow goes through the
  ordered HTTP batcher. Idle channels are released on detach or eviction, and
  timers stop when the socket closes.

`apps/backend/scripts/terminal-input-desktop-probe.ts` types into the same fake
leaf, relay and 40 ms-each-way proxy as the browser probe, with main's client
before (`http`) and after (`websocket`), one key per turn as IPC delivers them.
On macOS (2026-11-30, Bun 1.4.4, Apple Silicon) every run delivered exactly the
typed bytes in order. On the latency route, 52 keys 25 ms apart took 17
serialized POSTs over HTTP (key to result median 123 ms, p95 161 ms, about two
round trips at worst) and 52 socket frames over the WebSocket (median 82 ms,
p95 82 ms: one round trip). 316 keys with no delay took 6 POSTs (median
127 ms, p95 160 ms) against 316 frames answered by 307 result frames (median
81 ms, p95 84 ms). Direct and relayed loopback routes answered within 3 ms
either way.

### Terminal size ownership

One terminal can be open on several clients at once (a desktop window, a
browser, a phone), and each fits it to its own pane. The PTY has one size, so
the backend keeps one size owner per session
(`apps/backend/src/core/terminals/size-ownership.ts`; the rule is described in
`packages/protocol/src/terminal-size-ownership.ts`):

- **Claim.** A click, tap, or keyboard or paste input sends `claim_terminal_size`, which
  makes the window the owner and applies its geometry. Keyboard and paste
  input claims are throttled to once per 5 s. It is not a resize
  lifecycle command, so it is never queued behind or ahead of the terminal's
  input and claiming while typing does not delay keystrokes.
- **Update.** Layout changes (a window resize, a phone rotating, a pane
  opening) send the ordinary resize (`terminal_resize`, `local_terminal_resize`
  or the socket's `resize` frame) with the window's `clientId`. It applies only
  when that window owns the size or nobody does, in which case the window
  becomes the owner. A refused update answers `{ delivered: true, applied:
  false }`: the PTY is there, so it is not a failure.

A window sends its real size as soon as it has the session, often before the
shell runs. That size follows the same rule and is kept: the shell starts with the
last size the rule let through, not the one the session was created with, and
its sender owns the size from then on. This holds for local, container and setup
terminals, whose start reads it in `spawnTerminalProcess`, and for a legacy
container terminal addressed by only the id of an environment's container. A
session that is gone or unknown answers `{ delivered: false }`.

Setup attempts of one environment share a session id. A new attempt starts with
no size owner, so the window showing it can size it even when the last attempt
failed before its shell ran. The size that attempt kept stays until a window
sends another.

Every client keeps receiving output; only the geometry is owned. The window's
id is kept in `sessionStorage` (`apps/web/src/lib/terminal-size-client.ts`), so a
reload is still the same client. Fresh navigations mint an id even when a
duplicated tab inherits the original tab’s storage. Ownership ends when the
last view in the window stops showing the session and pending size requests
settle (`release_terminal_size`), 30 s after its terminal socket closes (the
socket remembers ids from subscriptions and resizes), after 10 minutes with
no resize or claim from the owner, or with the PTY. A resize without a client
id comes from an older client: it applies only while nobody owns the size and
never takes ownership, which is what every resize did before. An older backend
ignores the id and answers `claim_terminal_size` with `unknown-command`, and the
renderer then sends an ordinary resize.

### Through Tailscale Serve

Serve is the reference route for remote measurements, with the direct tailnet
listener as the control. Read from Tailscale's source at v1.102.4 and Go's
`httputil`, not yet measured on a tailnet: Serve is a plain Go reverse proxy,
which flushes `text/event-stream` immediately and does not encode bodies, and it
sets no server write or idle timeout that would end a quiet stream.

One thing does change on that path. Serve leaves Go's automatic transport
compression on, so a client that sends **no** `Accept-Encoding` still costs a
streaming gzip context: the gateway sees Go's `gzip`, and Go decodes it again for
the client. Browsers always send the header, and an explicit `identity` is not
overridden, so only non-browser clients that omit it are affected.

The gateway's keep-alive timeout (`GATEWAY_KEEP_ALIVE_TIMEOUT_MS`, 120 s) must
outlast Serve's 90 s idle timeout for upstream connections, so that Serve is
always the side that closes. When the gateway closed first (Bun's default closes
at about 6 s), a POST that Serve had just put on that connection could fail, and
Go does not replay a POST. Serve then answers with an empty-bodied 502, which the
desktop client reports as `Backend request failed with HTTP 502`, and its log
shows `http: proxy error` with a connection reset, `EOF` or a closed connection.
CPU load widens that race but does not create it. Invoke is not retried to hide
this, because terminal input sent twice would type twice. The evidence, and the
live runs still to do, are in
[4400-gateway-502-under-load-live-evidence.md](../todo/cross-cutting/4400-gateway-502-under-load-live-evidence.md).

Electron main's own requests to remote gateways (remote connections and leaf
workspaces) use a keep-alive pool that keeps an idle connection for 60 s
(`apps/desktop/electron/remote-gateway-dispatcher.ts`), below the gateway's
120 s and the at least 70 s Serve kept an idle client connection for in a probe,
so the client still closes first. Node's `fetch` drops an idle connection after
undici's 4 s default when the server sends no `Keep-Alive: timeout` hint (Serve
sends none), so a command after a short pause paid a new TCP and TLS handshake:
about 300 ms against about 7 ms reused, from a Mac on Wi-Fi (2026-11-30). The pool
is an `Agent` of the undici Node's `fetch` runs on (taken from its global
dispatcher), passed per request; the global dispatcher and main's other traffic
are unchanged. `apps/desktop/scripts/remote-gateway-keepalive-probe.ts` runs in
Electron's own Node against a server that sends no hint: with a 10 s pause the
default opened 2 connections and the pool 1 (Electron 45.4.1, Node 24.22.3,
undici 7.30.2, 2026-11-30).

`apps/backend/scripts/sse-route-probe.ts` measures whether a route holds or
changes a gzip stream; the steps for a real tailnet, and the 2026-11-01 results,
are in [remote-bandwidth.md](../development/remote-bandwidth.md#running-the-probe-through-tailscale-serve).

A second cause gives the same empty 502: more new connections than the accept
queue holds (`kern.ipc.somaxconn`, 128 on macOS) arriving during even a 10 ms
event-loop stall. The kernel resets the rest, and Serve logs `dial tcp ...
connect: connection reset by peer`. To name the sender, the gateway counts new
connections and requests per second (`apps/backend/src/gateway-traffic-summary.ts`).
When a second holds 100 or more of either, it writes one `[gateway]
traffic.burst` warning per burst, at most one every 30 s, with the top sources,
route classes, client families, listeners and invoke command names. It also
counts how the burst's sockets closed: `closedByPeer` (the client sent FIN
first), `closedByServer` (the gateway ended it: keep-alive timeout,
`connection: close`, shutdown), `closedOnError` (a reset or failed write), and
`singleRequestSockets`, the closed sockets that carried one request. A burst
with many new connections and many single-request sockets is churn; the close
counts say which side causes it. The source
is `X-Forwarded-For`, which Serve sets to the sending device's tailnet address,
believed only on a loopback connection and only as an IP literal; map it to a
device with `tailscale status`. Connections the kernel reset never reach the
gateway, so the counts cover what got through.

## Loopback client gateway (SSH forwarding target)

A desktop client can reach a backend on another machine through a managed SSH
local forward. That forward needs a listener on the remote machine's loopback
that serves the ordinary client API and nothing more.
`--loopback-client-port <port>` (or `ORKESTRATOR_LOOPBACK_CLIENT_PORT`) starts
one. It is an **additional** listener bound to `127.0.0.1` only. It does not
change where the Tailscale or browser listener binds, so an installation that
binds only to its tailnet address keeps doing so.

- It routes like the browser listener: the same gateway token, the same CORS
  rules, and the same terminal WebSocket and preview tunnel upgrades.
  Control-only routes (`/__orkestrator/host-updater`,
  `/__orkestrator/web-client-access`) answer `404` there.
- SSH login never replaces gateway authentication. A request without the
  gateway token gets `401` on this listener too.
- If the port is busy, only this listener fails. The backend logs
  `[gateway] loopback.unavailable …` and keeps serving.
- Its URL appears as `loopbackClientUrl` in the `orkestrator-backend-ready`
  line, and as a `client` entry in the instance descriptor's `endpoints`
  array. A browser listener bound to loopback is listed there as a `client`
  too. The control listener is listed as `control`.
- While it is serving, the authenticated hello
  (`GET /__orkestrator/hello`) advertises the `loopback-client-gateway`
  capability. The hello's `endpointRole` is `client` on this listener and on
  the browser listener, and `control` on the control listener.

**Never tunnel the control listener.** The descriptor's primary `url` is often
the loopback control listener. It also serves the host updater channel and
Electron's web-access control, which are not part of the client API. A managed
SSH route must target a `client` endpoint and must refuse to keep a forward
whose hello reports `endpointRole: "control"`.

Example remote service and forward:

```bash
orkestrator serve --loopback-client-port 34125
ssh -N -L 127.0.0.1:44001:127.0.0.1:34125 build-machine
```

## Machine profile and hello

Each backend owns a small machine profile: a display name, a palette colour
token (never CSS) and a compare-and-swap `revision`. It lives in the
`backend-profile` store. The first read creates it once, named after the host
(`.local` removed, `Orkestrator` if that is blank), with a colour derived from
the installation identity.

- `get_backend_profile` (no arguments) returns it.
- `update_backend_profile` takes `{ expectedRevision, displayName?,
  colorToken? }`. A stale revision fails with a message starting with
  `backend-profile-conflict:` and writes nothing. On success the revision goes
  up by one and the backend emits `backend-profile-changed` with the new
  profile.

`GET /__orkestrator/hello` is the authenticated handshake on every listener
(contract: `packages/protocol/src/backend-profile.ts`). It returns the
installation identity, the generation, the app version, the build commit when
the build has one, the client API range, capabilities, the profile and
`endpointRole`. It never includes data paths,
the auth file, the token or the process ID.

`POST /__orkestrator/transfer/v1/…` is the one route another machine may use
without a login: it carries file data between two machines of one transfer, and
takes only requests signed with that transfer's keys and carrying its pass. It
answers `404` to a browser and for any transfer that is not open here
([file-transfers.md](file-transfers.md#the-data-route)).

## Batched invokes

The gateway speaks plain HTTP/1.1, so every command is its own
`POST /__orkestrator/invoke` with a full set of request headers (cookie,
origin, user agent, fetch metadata): about 660 bytes for a body that is often
under 100. A renderer issues reads in bursts: on load, when a project opens
and when the event stream reconciles after an outage. A backend whose hello
carries the `invoke-batches` capability lets those bursts share one request
(network-bytes 2037; contract `packages/protocol/src/invoke-batch.ts`,
backend `apps/backend/src/gateway-invoke-batch.ts`, client
`apps/web/src/lib/native/invoke-batcher.ts`).

- **Same route, another body.** A batch is `{ "batch": [entry, …] }` posted to
  `/__orkestrator/invoke`, where each entry is the ordinary single body
  (`command`, `args`, `domain`, `version`, `critical`). A body with both
  `batch` and `command` is refused. The existing
  `get_scoped_resource_snapshots` command stays the way the reconnect path
  fetches resource snapshots and can share a batch with other local reads.
- **One answer per entry, in order.** The answer is
  `{ "results": [ … ] }` with exactly one element per entry: the single
  answer (`{ result }`), the single error body with its HTTP `status` added
  (`{ status, error, code?, … }`), or `{ "single": true }`, which tells the
  client to send that entry again on its own. A failing entry never fails the
  others, and the response status is 200 whenever the batch itself parsed.
- **Selected local reads.** The protocol allow-list covers local project,
  configuration and snapshot reads. Capability version 2 adds the small
  per-environment reads that opening an environment asks for
  (`BATCHABLE_SMALL_READS`); a backend that advertises version 1 is sent those
  alone. A read that brings a question to the user (`list_human_prompts`,
  `list_node_ssh_prompts`, `list_node_action_requests`) is never batched: it
  goes at once and waits for no other read. GitHub, Docker and file-content
  reads use single invokes so their latency stays independent. An eligible
  call must be a `read`, exclude `hotPath` and `encoded`, carry no `critical` envelope, and
  has no argument named like an idempotency or request key
  (`isBatchableInvocation`). The backend re-checks every entry against the
  registered contract (`commandBatchable`) and answers `single` for anything
  else, as well as for `set_terminal_stream_events`, `push_set_subscriptions`,
  `public_action`, terminal input and terminal lifecycle commands, without
  running it. A mutation is therefore never executed as part of a batch, even
  when a client sends one.
- **Same checks per entry.** Each entry goes through the envelope check
  (domain and version negotiation, 400), the workspace grant's command
  refusal (403), the per-command body limit (413), the traffic monitor and
  the per-command invoke metrics, exactly as it would alone. The gateway's
  `invokeBatches` metrics count batch requests, entries carried and entries
  answered `single`.
- **Bounds.** At most 16 entries and 64 KiB per batch body; an entry larger
  than 16 KiB is sent alone. The client starts another batch rather than
  exceed a bound. The backend runs entries in order and reserves space for
  fallback markers within the 8 MiB response cap. When less than 512 KiB
  of additional space remains, it sends the remaining reads as `single`
  without invoking them. A read whose actual answer exceeds the remaining
  budget also gets a `single` marker and ends batch execution. That read
  may run again on fallback because its size is known only after execution.
  A version 2 read that takes longer than 250 ms is answered `single` too, so
  one slow read never holds up its neighbours; after two of them the rest of
  the batch is `single`. The abandoned run's own signal is aborted, so a handler
  that honours it stops; `changes_get_view` does between its steps, but leaves a
  Git scan already running to finish, because the resent read shares it.
- **A short window.** The client collects batchable calls for 8 ms (half a
  frame, which covers the renders one action sets off) and for 25 ms on a
  [slow link](../development/remote-bandwidth.md#slow-link-behaviour), then
  posts them; a lone read is posted as an ordinary single invoke. Nothing but
  batchable reads waits. An aborted call leaves the queue at once. During page hide the client sends singles, so the
  keepalive path is unchanged.
- **One read for one question.** Identical calls (same command, arguments and
  envelope) share one entry, and each caller gets its own copy of the answer.
  A call also joins an identical read already on its way, if it was sent
  less than 2 s ago and nothing has happened since that could make its answer
  too old: a command of this client completing, any event other than terminal
  output, a push frame about this node on its command node's stream, or a
  reconnect of the stream ends joining (`InvokeBatcher.fence`).
- **Fallback.** A client that sees no capability (an older backend), a 404 or
  a refused or unparseable batch answer sends singles, and after a refused
  batch it stops batching until the next hello. An older client never sends a
  batch body. A 401 on a batch rejects every call in it and reports the lapsed
  credential once, as a single invoke would.
- **Relayed nodes.** A command node relays a batch only when every entry
  passes the relay's admission list; otherwise it refuses the whole request
  with 403 before reaching the leaf. Its relayed hello adds
  `x-orkestrator-relay-invoke-batch: 1`, and a client reaching a leaf through
  a relay batches only when that header is present, so an older command node
  that would check only one command never sees a batch.
- **Rollback.** `ORKESTRATOR_INVOKE_BATCH=off` in the backend's environment
  removes the capability from the hello, so every client sends singles.
  `dev:test` profiles pass the variable through, which is how
  `scripts/invoke-batch-live.ts` measures the same profile with and without
  batching.

## Vercel-hosted public client

`apps/web-public` is a static frontend. Vercel only delivers the asset bundle.
The browser connects directly to the selected HTTPS backend on the user's
tailnet. Backend traffic is never routed through Vercel.

The hosted origins that must be allowed are `https://orkestrator.dev` and
`https://www.orkestrator.dev`. Electron **Allow web access** and
`mise run start:web-public` both add them.

## Version reminders

The hosted client tracks `main`, the desktop app can connect to another
machine's backend, and a browser tab can outlive a backend upgrade, so a
renderer and its backend can run different Orkestrator versions. Nothing
blocks that, but the renderer compares its bundled version with the backend's
`get_app_version` on load and after every event-stream reconnect
(`apps/web/src/components/BackendVersionReminder.tsx`). On a mismatch it shows
a warning toast saying which side is older and how to update: reload a page
the backend served, update the desktop app (**Check for Updates…**), or update
Orkestrator on the backend's machine. When the server is older than a page it
served, the warning says so ("This server runs an older Orkestrator"; some
features are unavailable until it is updated) rather than calling the server
updated. A reload is offered once per pair of versions: if the page comes
back with the same pair (a renderer the server does not bundle, such as a
development or hosted one), the warning drops the reload. Dismissing it hides
it for the session until either version changes. The Settings **Debug** section shows the same
note. The public CLI has its own schema handshake instead
([public-cli.md](public-cli.md)).

How long each side must cope with an older other side is the support window
in [version-compatibility.md](version-compatibility.md). Within it, transcript
views check each entry's shape at the transcript adapter
(`toPipelineTranscript`, `apps/web/src/lib/chat/transcript-skew.ts`): each run
of entries with no field of a display row (most likely a newer backend's
shape) becomes one muted notice saying how many were not shown and what to
update. Detection is by shape, so it needs no version handshake and never
fires on what a current backend sends. The OpenCode-specific notice for
backends older than 2.19.17 (raw `{ info, parts }` envelopes) was retired on
2026-10-24, because those backends are outside the window.

## Browser connection capacity

A tab watching federated nodes also opens one filtered relayed-event stream.
Together with the main stream this uses two persistent connections per tab,
and terminals can add a third. Plain HTTP/1.1 browsers commonly allow only six
connections per origin: three watching tabs can exhaust that budget and delay
commands. Environment deletions on other machines hold at most two more per tab
(`MAX_CONNECTIONS`, `apps/web/src/lib/portal/deletion-slots.ts`): approvals, each
for a few seconds, and the short reads that follow a longer deletion
([node approvals](command-nodes.md#projects-on-leaf-nodes)). The command that
sends a deletion from the sidebar, one for each machine, is not counted. Use an HTTP/2 frontend (for example the supported Tailscale Serve
frontend) for multiple watching tabs. HTTPS alone does not imply HTTP/2.
Cross-tab stream sharing is not implemented; a multi-tab plain-HTTP qualification
is still required before claiming that configuration avoids starvation.

## Slow clients

A client that reads more slowly than the gateway writes builds a queue in the
gateway. What happens to each kind of event:

| Event | Past which queue | What the gateway does |
| --- | --- | --- |
| Push frames ([push-events.md](push-events.md)) | About a second of what this client drains: 16 KiB to 1 MiB | Holds the changes, merged per key, and tries again after 250 ms. Nothing is dropped. |
| Terminal output on an event stream | 1 MiB (`SSE_CLIENT_SOFT_BUFFER_BYTES`) | Drops it, tells the terminal it is out of step, and the terminal reloads its snapshot. |
| Every other event | 8 MiB (`SSE_CLIENT_HARD_BUFFER_BYTES`) | Closes the stream. The client reconnects and resumes from its cursor. |

**The drain rate** (`apps/backend/src/gateway-drain-rate.ts`) is measured per
stream from bytes on the wire, only over spans of 200 ms or more in which
something stayed queued: a client that keeps up says nothing about its link.
A slower measurement replaces the estimate at once; a faster one is averaged
in. Until the current backlog has a measurement the limit is at most 64 KiB,
whatever was measured before it, because the link may have slowed while the
queue was empty. The figures are in
[push-events.md](push-events.md#bytes-per-streamed-update).

**What it cannot see.** Bytes the kernel, a proxy or a tunnel has taken count
as drained, so a backlog shows only once those are full. A client on loopback
that stopped reading altogether took 4.1 MiB before the gateway's own queue
grew (Linux, default buffer sizes, 2026-12-26). That is the worst case: the
kernel grows a connection's send buffer with what the link has proved to carry,
so a slow link should hold much less, but that was not measured. The time limit
is therefore a limit on the gateway's own queue. A client acknowledgement would
close the gap and was not added
([D6.1](push-events.md#d61-a-frame-waits-by-time-not-by-size)).

**Why terminals keep 1 MiB.** Dropping terminal output saves time only if the
reload is smaller than what was dropped. A terminal snapshot holds up to 500 Ki
characters, so a limit of one second on a 400 kbit/s link (50 KB) could throw
away 50 KB to send ten times that (both before compression), during which more
output arrives and is dropped again. A 1 MiB queue is about twice a full
snapshot of plain text, so dropping it is worth the reload. This is worked out
from the sizes, not measured on a slow link. The size of the queue does not delay push frames: web and desktop
clients receive terminal output on a stream of its own.

## Event stream reconnects

A web client holds one authoritative event stream and its terminal output
streams. Every client carries all its terminals on one filtered stream
(`includeEvents=a,b,c`): a same-origin browser reads it with an `EventSource`,
and a direct (bearer) or cross-origin client with `fetch`, because an
`EventSource` cannot send a bearer token. One stream per terminal would leave
commands queued behind them on HTTP/1.1, which allows about six connections per
host, and would hold one of the gateway's streaming-gzip slots per
terminal. The stream's names are exact (`includeEventsExact=1`), so the gateway
matches each terminal event with a set lookup.

The filter changes on the open stream. A terminal-only stream's first frame is
`gateway.terminal-stream` with its `streamId`, and the renderer sends the
stream's whole new list with `set_terminal_stream_events` (`streamId`, a
`revision` that orders the calls, `events`). Like `push_set_subscriptions`, the
gateway that holds the stream answers it, only for the credential that opened
the stream, and refuses a list that is empty or leaves the
`terminal-output-` namespace. The change takes effect before the answer, and
an added terminal reads its snapshot only after the answer, so it misses
nothing. The terminals already on the stream keep their connection and read
nothing (efficiency finding G-2). If a filter change arrives before the id,
it waits only until one second after the stream opened. Only a change that
needs to wait arms the timer. With no id after that deadline, a filter change
reopens the stream immediately. A failed, refused, or unanswered filter update
also triggers a reopen, with a four-second timeout for the answer. The
replacement uses the current subscriptions and tells previously connected
terminals to re-read their snapshots (version-compatibility.md, Register).

A real headless Chromium showed this on 2026-11-13 (`17d28238c`,
`bearer-terminal-stream-live.spec.ts`,
[how to run it](../development/agent-testing.md#live-bearer-terminal-stream)):
a bearer client over plain HTTP/1.1 held one terminal stream and one main
stream while seven terminals printed, every terminal's output arrived on it,
and `/invoke` answered in p90 25 ms one at a time (max 45 ms) and p90 35 ms in
bursts of five, against p90 25 ms before the output started. An eighth
terminal rebuilt the stream once (the new one opens before the old one closes,
so two were open for about a second) and sent all seven earlier terminals a
re-read. Six per-terminal bearer streams opened by hand, as clients did
before, held an `/invoke` unanswered for the whole 4 s the control waited.
On 2026-12-06, the same live test confirmed the 2008 filter update. The
eighth terminal delivered output while exactly one terminal stream stayed
open and none of the seven earlier terminals received a desync.
Which protocol real Tailscale Serve and hosted routes negotiate is an item on
the [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).

A backend restart drops these streams in every open tab at once, so each stream
reconnects on its own capped, jittered ladder (`ReconnectBackoff` from
`packages/protocol/src/reconnect-backoff.ts`, wired in
`apps/web/src/lib/native/web-gateway.ts`):

- The first retry waits at most 2 s. Consecutive failures double the delay up
  to 16 s, and each delay is drawn from the upper half of its step, so tabs
  drift apart instead of retrying in lock-step.
- A stream must stay open for 30 s, longer than the gateway's 25 s keepalive,
  before losing it counts as a first failure again. A server that accepts
  connections and drops them at once keeps backing off.
- The main stream resumes from its cursor. The gateway's 25 s keepalive also
  advances the cursor: before each keepalive it flushes a cursor frame
  past any events a scoped stream filtered out, so a quiet stream reconnects
  from a current position instead of replaying the filtered range. Terminal
  output has no replay, so
  every terminal stream reopen makes that terminal reload its snapshot. This
  is why terminal retries back off too.
- When the main stream reconnects, terminal streams that are waiting out a
  delay retry at once, so terminals recover with the rest of the UI. A newly
  mounted terminal, or one the user reconnects, also connects at once.
- When the tab becomes visible or the browser fires `online`, the main stream
  and every terminal stream that is waiting out a delay retry at once. A
  hidden tab's timers are throttled, and the outage may have ended
  mid-wait. Nothing happens when no stream is waiting.
- None of these early retries resets the ladder. One that fails waits for
  the next step.
- A same-origin `EventSource` is closed on its first error and rebuilt on the
  ladder from the current cursor. Left alone, a browser retries it by itself on
  a fixed 3 s timer for the whole outage, in step with every other tab the same
  outage dropped. The gateway still accepts `Last-Event-ID`.
- A scoped stream's replay advances through revisions its filter omits with one
  `gateway.cursor` frame per run of them, before the next matching frame or at
  the end of the window. An event larger than the replay ring's byte bound empties
  the window, so reconnecting clients reconcile, and it is counted in
  `replay.ring.oversizedAppends` on `/__orkestrator/metrics`. A scoped client's
  replay is charged against its buffer for what it will be written: matching
  frames and one cursor per run of skips, so a burst of unrelated events no
  longer tells it `replay-too-large`.
- Relayed node events are outside that window. They have a second ring
  (`replay.relayedRing` in the metrics) and, in a renderer, a stream of their own
  with its own cursor, so a busy leaf cannot make a client reconcile
  ([command nodes](command-nodes.md)).
- A link can drop with no answer at all (a tailnet peer that vanished), and then
  an open stream never errors: its socket waits on TCP for many minutes. So
  every client watches for silence. A main stream that shows no sign of life for
  60 s (`GATEWAY_STREAM_SILENCE_LIMIT_MS`, two 25 s keepalives and some slack)
  counts as lost, and an attempt with no answer after 20 s
  (`GATEWAY_STREAM_CONNECT_TIMEOUT_MS`) counts as failed. Fetch-based clients
  (direct browser, Electron) read the keepalive comments. An `EventSource` cannot
  see a comment, so it asks with `keepaliveEvents=1` for a named
  `gateway.keepalive` event, sent once at connect and then on each tick. A
  gateway that ignores the parameter sends none, and the client then does not
  watch that open stream, so an older backend is not taken for a dead link. The
  main stream's watchdog also drops the terminal streams and terminal
  WebSocket that share the link. When the main stream reopens, it retries
  any terminal connection attempts that still have no answer.
- A terminal can miss output even while the connection stays open. After a
  successful write, if no new output arrives for 750 ms, `useTerminal` checks
  the shell's output from its last applied revision. Only a frame that
  advances the stream cancels the check: a duplicate does not, and output that
  arrived while the write awaited its acknowledgement may be an earlier
  keystroke's echo. Further keystrokes share the pending check, and a write
  delivered after it was armed gets a trailing check of its own. If the
  backend has advanced and nothing arrived meanwhile, the renderer applies the
  missed output and asks the transport to replace the output's carrier
  (`recoverTerminalOutput`, `NodeTerminalTransport.recoverOutput`); its
  listeners stay registered. A shared terminal stream is closed and reopened
  even though other terminals ride it, since an in-place filter change would
  keep the stalled connection, and each terminal on it reconciles from the
  reopen's desync. A WebSocket channel stops taking new input (the sequencer
  sends it over HTTP behind the outstanding acknowledgements) and is
  resubscribed from its applied cursor only once every operation on it has
  settled, so no pending keystroke is rejected. A transport that cannot replace
  the carrier (main owns the stream in an Electron IPC window) keeps the
  terminal current through these snapshots. A program with echo disabled can
  legitimately stay quiet; an unchanged revision replaces nothing. Recovery
  never displays input locally or resends it.
- A stream refused with `401` is no outage, because the link is up and no retry
  will help. The state goes back to `connecting` while retries continue, so reads
  run again and show the failure, and a tab signed in with a cookie session
  goes to its login page. An `EventSource` cannot read the status that closed
  it, so an HTTP failure on one asks the same gate with
  `GET /__orkestrator/status`.
- Going offline in the browser pauses and resets nothing, because a local
  backend stays reachable without internet.
- The opt-in terminal WebSocket has its own reconnect owner
  (`terminal-websocket-client.ts`) on the same policy: the socket's first
  retry waits at most 500 ms, consecutive failures double it to 10 s with
  equal jitter, and only a socket that stayed ready for 30 s resets it. A
  denied subscription backs off per terminal on the same jittered ladder and
  resets once the server accepts it. The socket shares the gateway's jitter
  source and clock (`eventReconnectRandom`, `eventReconnectNow`). When it asks
  again for the HTTP fallback, that request waits for the fallback's pending
  retry.
- The main stream's watchdog cannot see a terminal WebSocket that stalls on
  its own, so on each return to the page the client asks the socket itself:
  the server answers `{ type: "ping", nonce }` with a matching `pong`, and the
  socket is kept when that arrives within 2.5 s. Otherwise, or when the socket
  is not yet ready, it is replaced and every terminal reconciles from a
  snapshot. Hiding the page never touches the socket.
- While the page stays visible, the same server is pinged once the socket has
  been quiet for 10 s (`DEFAULT_TERMINAL_HEARTBEAT_INTERVAL_MS`), and a socket
  that leaves two such pings unanswered is replaced the same way, so a stall
  is noticed 20 to 30 s after its last frame rather than when the user next
  types. Any inbound frame counts as an answer, so a busy terminal sends no
  pings; a hidden page gets none.
- The main stream reports its state (`eventStreamConnection`: `idle`,
  `connecting`, `connected`, `disconnected`). It stays `disconnected` through
  backed-off retries until a stream opens. The renderer uses it
  to pause presentation reads and warn about delayed live updates on the shown
  machine. Host meters can resume on successful reads (see
  [event-snapshot-recovery.md](event-snapshot-recovery.md#freshness-in-the-ui)).

## Security notes

- The gateway requires a credential before serving the app, backend API, event
  stream, or loopback proxy routes: the gateway token as a bearer header, a
  client grant, or a browser session cookie.
- Signing in with the login form (or a `dev:login` link) sets the gateway
  cookie to an opaque session id, never the gateway token.
  Cookies are scoped by host, not port, so every other service on the same
  host (a container dev server on a published loopback port, any HTTP service
  on the Tailscale address) receives the cookie; the session limits what that
  exposes. A session that leaks this way still acts as the user until it ends,
  including opening host terminals, but it cannot read or rotate the token.
  This remains accepted on the strength of the observed restricted-container
  firewall refusals, within the qualification limits linked below. Peer binding
  could distinguish a rootful Linux container's own address from a browser
  signed in from loopback or LAN on a direct gateway bind. It does not provide
  consistent coverage: Tailscale Serve and Docker Desktop expose clients as
  loopback, and rootless Linux exposes the host's own address. A `full` mode
  container can reach a gateway the host's firewall lets it reach, so `full`
  mode gives up this protection: on Docker Desktop even at a loopback bind,
  on the tested rootless Linux daemon (host loopback off) at a non-loopback bind
  and at Tailscale Serve's port, and on rootful Linux as far as a host firewall
  such as ufw allows. With rootless host loopback enabled, a `full` container
  reaches every loopback-bound host service, the gateway included, and arrives
  as `127.0.0.1`; restricted runtimes, including ones from images built before
  the egress gateway, were still held to the named service port
  ([record](../development/container-qualification.md#host-loopback-rootful-reach-and-workload-firewalls-on-linux-engine-2026-11-09),
  [pre-gateway images](../development/container-qualification.md#pre-gateway-images-under-the-current-backend-on-rootless-linux-engine-2026-11-11)).
  The remaining Linux checks (a real gateway on a Tailscale address, a
  bare-metal rootful host without a firewall, arm64) are in the
  [manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).
  Observed on Docker Desktop
  ([record](../development/container-qualification.md#project-seed-files-and-gateway-reach-on-docker-desktop-2026-11-04))
  and on Linux Engine
  ([record](../development/container-qualification.md#gateway-reach-and-project-seed-files-on-linux-engine-2026-11-05));
  if a restricted container reaches the gateway elsewhere, revisit this.
- The cookie is `HttpOnly; SameSite=Strict; Path=/` with no `Domain`. When the
  browser reached the gateway over HTTPS (TLS, `X-Forwarded-Proto: https`, or
  a same-host `https:` `Origin`) it is `__Host-orkestrator_gateway_auth` and
  also `Secure`, so no sibling host under the same registrable domain (another
  machine on the tailnet) and no plain-HTTP page can set or overwrite it. Over
  HTTPS the gateway reads only that name, so a plain-name cookie tossed in by
  such a page cannot sign a browser in to a session the attacker chose. Over
  plain HTTP, where a `__Host-` cookie cannot be set, the gateway issues
  `orkestrator_gateway_auth` and reads the `__Host-` name first, then the
  plain one (a TLS proxy that sends no `X-Forwarded-Proto` makes a request
  without an `Origin` look like HTTP). Logout expires both names. A proxy in
  front of the gateway must pass `X-Forwarded-Proto: https`, as Tailscale
  Serve does: without it, a sign-in with no `Origin` (such as a
  `dev:login` link) gets the plain, non-`Secure` cookie, which later
  `Origin`-bearing requests over HTTPS do not read. The iOS app supplies its
  connection's HTTPS origin on native login requests, so that exchange does
  not depend on the proxy header. It connects only over HTTPS and accepts
  only the `__Host-` name.
- `e2e/preview/gateway-browser-security.spec.ts` (part of
  `mise run test:preview:browser`, served by
  `apps/backend/src/gateway-browser-harness.ts`) checks the parts of these rules
  that depend on the browser: cookie scope across ports and `SameSite=Strict`
  on typed and cross-site navigations (security report case H1; its M1 and M2
  cases covered the legacy preview route and went with it). It runs in
  Playwright's Chromium, Firefox and WebKit.
  Playwright's WebKit is not shipping Safari, whose own cookie policy sits on
  top of the engine; no harness here drives Safari (`safaridriver` needs
  **Allow Remote Automation** turned on), so Safari is checked by hand.
- Sessions live only in the backend's memory (`gateway-sessions.ts`). A session
  expires after 12 hours without explicit keyboard or pointer activity (the
  client renews through `POST /__orkestrator/session` at most once a minute;
  API polling does not count) and after 7 days whatever the activity; an
  agent-test profile uses 30 minutes and 12 hours. Logout revokes the session,
  token rotation revokes every session, and a backend restart ends them all.
  At most 64 are held; the one closest to expiry is evicted first.
- A cookie never authenticates with the gateway token itself. A browser still
  holding a cookie from a gateway that stored the token there gets the login
  page with "Your browser session has ended", and that cookie is expired in the
  same response. A tab whose session lapses is sent to the login page too.
- `GET` and `PUT /__orkestrator/gateway-settings` (reading or rotating the
  token) need the gateway token as a bearer header. A cookie session, a
  session id sent as a bearer, or a client grant gets `403`, so a browser
  signed in through the login form cannot show the token in Settings → Web
  client; Electron, the hosted client and the CLI send the bearer.
- The gateway answers `421` on every listener, WebSocket upgrades included, to a
  `Host` an attacker could rebind to it with DNS (`gateway-host-policy.ts`). It
  accepts IP literals, single-label names, `*.localhost`, `*.ts.net`, this
  machine's host name and its `.local` form, and the hosts of
  `--allowed-origins`. **Reaching the gateway through a name of your own, such as
  a reverse proxy that keeps `Host`, needs that origin in `--allowed-origins`.**
  This stops a browser, not a client that writes its own headers, which still
  needs a credential.
- Wrong gateway tokens slow down (`gateway-credential-throttle.ts`). A listener
  answers 10 different wrong values, then pauses for 1 s, doubling with each
  further wrong value up to 60 s, and forgets after 15 minutes without a new one.
  During a pause a new value gets `429` with `Retry-After` and is not compared,
  so **the correct token is refused too**; otherwise the one success would give
  a guesser the answer. A guesser can therefore hold off a real sign-in. Still
  exempt are browser sessions, client grants, a connection that has already
  shown the token, and a non-loopback address that has. Repeating a known wrong
  value gets the usual `401` and does not count, so a client left with an old
  token cannot start a pause. Each listener counts alone, so guessing through
  the browser listener leaves the desktop app's control listener alone. Rotating
  the token clears everything. The count lives in memory only, and holds keyed
  digests rather than the values.
- Default bind is Tailscale-only. `--allow-non-tailscale-bind` is for local
  development.
- Do not use Tailscale Funnel.
- Do not put the gateway token in a URL, screenshot, log, or chat.
- The token lasts for the current browser tab unless **Remember token** is
  enabled.

## Live artifacts in remote browsers

Interactive HTML artifacts run on a separate **content origin** served by the
backend's artifact content listener, never on the application origin (see
[transcript-artifacts-runtime.md](transcript-artifacts-runtime.md#content-serving)).
Locally that is the other loopback host name. A remote browser cannot reach
the backend's loopback, so until a content origin is configured, **Run
interactive** is disabled there with the backend's reason; saved previews,
PDF downloads and source stay available.

The content origin must be a **different site** from every application
origin (the backend refuses a same-site origin and reports why in
`transcript_artifact_capabilities().liveInteractiveReason`). Every
`*.<tailnet>.ts.net` name of one tailnet (machine names, Tailscale Services,
other ports of the same name) is one site, so when browsers reach the app
through Tailscale Serve (`https://<machine>.<tailnet>.ts.net`), the content
origin needs a host name in a registrable domain you control. Either side may
use the `ts.net` name, never both.

| Variable | Purpose |
| --- | --- |
| `ORKESTRATOR_ARTIFACT_CONTENT_ORIGIN` | Bare `https://host[:port]` origin browsers load artifact documents from. Must be a different site from the application. |
| `ORKESTRATOR_ARTIFACT_CONTENT_PORT` | Fixed listener port for the TLS terminator to forward to (otherwise it changes every start; a warning says so). |
| `ORKESTRATOR_ARTIFACT_CONTENT_BIND` | Interface the listener binds. Honoured **only** together with `…_CONTENT_ORIGIN`, and only for a loopback or Tailscale address (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`). Wildcard, LAN or public addresses are refused with a warning and the listener stays on `127.0.0.1` (the default). |

Setup with a reverse proxy on the same machine (the listener stays on
loopback):

1. Pick a name in your own domain, for example
   `artifacts.example-private.net`, and resolve it to the backend's Tailscale
   address with split DNS or a private zone. Never use Tailscale Funnel or a
   public address.
2. Terminate HTTPS for that name with a certificate that covers it (the
   hosted client is HTTPS, so an `http:` content origin is blocked as mixed
   content), for example a reverse proxy bound to the Tailscale address that
   forwards to `http://127.0.0.1:34122`. Forward the original `Host` header:
   the listener answers `421` to any host other than the configured origin.
   Pass the response headers through unchanged. Without `Connection-Allowlist`
   every browser asks the reader before it runs a page
   ([The network block](transcript-artifacts-runtime.md#the-network-block)).
3. Start the backend with:

   ```bash
   ORKESTRATOR_ARTIFACT_CONTENT_ORIGIN=https://artifacts.example-private.net \
   ORKESTRATOR_ARTIFACT_CONTENT_PORT=34122 \
   orkestrator serve --tailscale-serve --allowed-origins https://orkestrator.dev,https://www.orkestrator.dev
   ```

4. Check `transcript_artifact_capabilities`: `contentOrigin` is the configured
   origin and `liveInteractive` is `true`.

If the TLS terminator runs on another tailnet device, also set
`ORKESTRATOR_ARTIFACT_CONTENT_BIND=<this machine's Tailscale IPv4>` so the
listener accepts its connections on the tailnet interface only.

With Tailscale Serve as the terminator for the content origin (for example
`tailscale serve --bg --https=8443 http://127.0.0.1:34122`, origin
`https://<machine>.<tailnet>.ts.net:8443`), the application must then be
reached under a different site (your own domain); a Serve port on the same
`ts.net` name as the application is refused as same-site. The default
`frame-ancestors` are the gateway's real origins (including the Tailscale
Serve URL and allowed web origins) plus the desktop shell;
`ORKESTRATOR_ARTIFACT_FRAME_ANCESTORS` replaces them. The listener has no
application routes and accepts no gateway token or cookies; documents are
reachable only through short-lived capability URLs minted after an ownership
check.

## File and folder pickers

Every place the app asks for a path on the host (project folder, repository
directory, files to copy, SSH agent socket) opens Orkestrator's own picker,
`HostPathPickerDialog`, through `pickHostPath()` in
`apps/web/src/lib/host-path-picker.ts`. The operating system's dialog is never
used: it would browse the client's disk, which is the wrong machine when the
client is connected to a remote backend.

The picker is rendered by the client but lists directories with the
`list_host_directory` backend command (`commands/host-files.ts`), so it browses
the machine the connected backend runs on, whether that is local, a remote
desktop connection, or a browser over the gateway. Listings are capped at
`MAX_HOST_DIRECTORY_ENTRIES`; hidden entries are omitted unless requested; a
stale path falls back to its nearest existing ancestor. Broken links are never
listed, and a link to a folder is listed as a folder, so an empty `entries`
does not mean an empty folder: `emptyDirectory` says whether the listed path is
a real folder that holds nothing (absent from older backends). New path fields should
call `pickHostPath()`, not add a native dialog. A view that can go away while
the picker is open passes a `signal`, which cancels its own request
only, and can name the control focus returns to (`returnFocus`).

The picker's **New folder** button creates one folder inside the folder being
browsed with the `create_host_directory` command, then opens it. The name must
be a single path component (no separators, `.` or `..`); missing parents are
never created and an existing entry is reported rather than reused.

The project icon setting uses the picker in file mode, starting in the
project's local path, and reads the chosen image with `read_host_image_file`
(image extensions only, at most 5 MB). Before browsing, when no icon is set,
`find_project_icons` checks the usual favicon, app icon and logo locations in
the project root, common app subfolders, and `apps/*` / `packages/*`.

Out of scope: pickers whose target is not a host path (for example, MCP server
working directories, which can resolve inside a container) and file uploads from
the client's own disk.

### Uploading a file to an agent conversation

**+ → Upload local file** opens the client device's file picker. Each
selection sends one file of up to 8 MiB through the conversation's node
connection. The owning backend handles `upload_prompt_file` even when the
command node relays the request. An older node without the command must be
updated before it can receive an upload.

The backend checks that Git ignores the destination before it writes under
`.orkestrator/prompt-attachments/<unique directory>/` in the worktree or
container. Removing a reference from a draft leaves the copy in place for
other prompts. [Coordinator conversations](coordinator.md#attachments) use
their private attachment directory outside the checkout.

The composer adds the saved file as an attachment when the agent and model
accept that type. Otherwise it inserts an `@` mention that sends the path
as prompt text. It decides when the write finishes, so a model or agent
changed during the upload is respected. Grok and Antigravity embed a file's
contents as text, so a PDF or a file containing a NUL byte becomes a mention
for them. Drafts store the reference without the file contents. Send, Retry,
rewind and loading a queued prompt into the composer wait while an upload is
in flight. Bug-report conversations do not offer the upload.

A coordinator upload is stored under a name of at most 128 characters, the
limit coordinator mail forwards, and is refused (and removed) when the
conversation is closed or deleted while it is written. A container write that
the pinned writer refuses is reported in plain language.

## Service previews

Browser tabs can preview registered services through a scoped desktop tunnel
(`/__orkestrator/preview/tunnel` on this gateway) or through private HTTPS
preview origins served by a separate listener. The tunnel is on by default;
private origins need an operator's domain and certificate, so they stay off. See
[browser-previews.md](browser-previews.md) for setup, limits, and the rollback
procedure.

- Preview credentials authenticate only their one service. They never
  authenticate the app, the backend API, the event stream, or the loopback
  proxy.
- Rotating the gateway token revokes all active preview access.
- The legacy browser-preview route (`/__orkestrator/browser/loopback/<port>/`),
  which rewrote pages onto the gateway origin under a sandbox policy, was
  removed (2026-11-15, 8108 (retired)
  task 3). The gateway no longer treats that path specially: it falls through
  to the renderer like any other unknown path, and nothing behind it is
  proxied. Previews use the tunnel or a private origin.
- `ORKESTRATOR_PREVIEW_TRANSPORT` and `ORKESTRATOR_PREVIEW_RELAY` (`0`/`1`)
  override the stored preview settings.

## Troubleshooting

- **Could not reach the backend:** The backend process must still be running,
  both devices must be on the same tailnet, and the address must start with
  `https://` for the hosted client.
- **Site is not in the backend's allowed origins:** Enable web access in
  Electron settings, or start with `mise run start:web-public`.
- **Gateway token was rejected:** Re-read the current `gateway-auth.json`
  `token` value with no quotes or whitespace.
- **`Executable not found in $PATH: "tailscale"`:** Install Tailscale CLI
  integration or set `ORKESTRATOR_TAILSCALE_BIN`.
- **Tailscale Serve fails to start:** Confirm the Tailscale app is connected
  and that HTTPS/Serve is enabled for the tailnet. First-time Serve setup may
  need a tailnet administrator.
