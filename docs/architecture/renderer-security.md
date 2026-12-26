# Renderer security

Status: Living.

The renderer shows attacker-influenced Markdown, Mermaid, SVG and transcripts,
and script running in it reaches the host through `window.orkestrator`. Three
layers sit behind the sanitisers: a Content Security Policy, an OS sandbox and a
default-deny permission policy. Each one must hold on its own.

## Content Security Policy

The text lives in `packages/protocol/src/renderer-content-security-policy.ts`.
`script-src 'self'` is the part that matters: no source in it may ever allow
inline script or eval.

| Surface | Delivery | Policy |
| --- | --- | --- |
| Electron `file://` renderer | `<meta>` written by `apps/web/vite-plugin-renderer-security.ts` | `RENDERER_CONTENT_SECURITY_POLICY` |
| Gateway-served renderer | The same `<meta>`, plus a header from `serveStatic` that adds `frame-ancestors 'self'` | `GATEWAY_RENDERER_CONTENT_SECURITY_POLICY` |
| Gateway login page | Header (`loginPageResponse`) | `GATEWAY_LOGIN_CONTENT_SECURITY_POLICY` |
| Design frame document | Its own `<meta>`, pinned to the script's hash, plus a `sandbox allow-scripts` header on the gateway | `designFrameDocument` |
| Static HTML frame document | The same form as the design frame document | `staticHtmlFrameDocument` |
| Renderer dev server | None | Vite's React preamble is an inline script |
| Hosted client | `apps/web-public/vercel.json` | Separate and stricter |

What to keep in mind when changing it:

- **A `<meta>` policy only reaches a production build.** Dev profiles and the
  `dev:test` browser suites never enforce it. To check a change, serve the
  output of `vite build`, or run `mise run test:package:security`, whose spec
  asserts the policy on the packaged `file://` renderer.
- **A document with both a `<meta>` and a header obeys both**, so widening the
  header alone changes nothing.
- **`frame-ancestors` is `'self'`, not `'none'`.** It was chosen for the
  browser client's workspace realms, same-origin iframes of the app that the
  renderer framed. Realms are deleted (plan item 6002), and no client frames
  the renderer document now; `'self'` still admits only the gateway's own
  origin, so no other site can embed it. Tightening it to `'none'` is a
  separate policy change, not made here. The design and static HTML frame
  documents keep `frame-ancestors 'self'` for their own reason: the renderer
  frames them.
- **A CSP source cannot name an IPv6 host.** Chromium reports `http://[::1]:*` as
  invalid and ignores it. A plain-HTTP `[::1]` backend is allowed by the desktop
  app, so `connect-src` opens the `http:` and `ws:` schemes. `https:` already lets
  a script that does run send data anywhere, so this adds no new channel.
- **Packaged file requests are confined to the real renderer web root.**
  `installRendererFilePolicy` runs on renderer sessions before load,
  resolves symlinks and refuses paths outside that root. CSP file-origin
  `self` alone is not a directory boundary.
- **`index.html` preloads the renderer entry, it does not run it.** A
  production build adds a `<link rel="modulepreload">` for every chunk the
  renderer entry imports statically (`apps/web/vite-plugin-renderer-preload.ts`,
  UI-performance item 1003), so the startup round trips overlap the download
  and compile. They are links to `'self'` files governed by `script-src`, not
  scripts: the document still has no inline script, and nothing in the entry
  runs before `main.tsx` imports it once the preload is ready. The links for
  the toolbar and workspace carry a `media` query, so a phone skips them
  ([narrow-layout.md](narrow-layout.md#what-a-phone-loads-first)).
- **`index.html` paints a static startup frame with CSS only.** The title
  bar, sidebar column and main area, with a muted "Starting…", are markup
  and one `<style>` element in `#root` (UI-performance item 2002). The policy
  already allows inline styles (`style-src 'unsafe-inline'`) and nothing in
  the frame is script, so the policy is unchanged. React's first commit
  clears `#root`; the desktop failure screen replaces the frame.
- **Main hands its launch permission result to the first Local workspace.**
  When the launch probe found every macOS permission granted within ten minutes,
  the read-only `orkestrator:permissions:macos-handoff` route gives that result
  to the startup workspace once. Later Local windows and "Check again" run a fresh
  walk. Any missing permission or probe error requires a fresh walk
  (`createMacOsPermissionSource`).
- **Only `index.html` and the two frame documents get a policy.** Worker
  scripts have none, so the highlighter's Oniguruma WebAssembly needs no
  `'wasm-unsafe-eval'` in the document's `script-src`.

### Design frames

A `srcdoc` iframe inherits its parent's policy, including through
`sandbox="allow-scripts"`, so `script-src 'self'` refuses the design runtime's
inline bootstrap. A production build therefore emits the bootstrap as
`design-frame.html`, and `designFrameSource` loads that instead, resolving it
from the gateway root on nested SPA routes and beside the packaged index. A file cannot
carry a fresh nonce, so its policy pins the script's SHA-256; authored code still
cannot execute. A dev server and the hosted client keep the nonce-bearing `srcdoc`
for design frames.

### Static HTML frames

The transcript's static document presentation loads the same way
(`static-html-frame.html`, `staticHtmlFrameSource`), and adds `media-src 'none'`.
A file has no per-mount nonce to carry, so the host appends one as the URL
fragment; no server sees it, and it confers no authority beyond matching the
frame's `ready` to this mount. The frame is always opaque, so the host checks the
sender window and that identity rather than `event.origin`. Adding another frame
document means updating `vite-plugin-renderer-security.ts`,
`staticDocumentContentSecurityPolicy` in `gateway-proxy.ts` and the probes in
`packaged-security-electron.spec.ts`.

The hosted client (`apps/web-public`) gets no `<meta>` policy from this build;
Vercel sends its policy as a header from `vercel.json`. Its build emits only
`static-html-frame.html` (`staticHtmlFramePlugin`), and `vercel.json` gives that
one path its own rule, the gateway's frame policy
(`sandbox allow-scripts; frame-ancestors 'self'`). The general rule's source,
`/((?!static-html-frame\.html$).*)`, excludes exactly that path: two matching
policies would both be enforced, and the general one's `script-src 'self'`
refuses the frame's hash-pinned bootstrap. Every other path, the frame path
with a trailing segment included, keeps the strict policy with
`frame-ancestors 'none'`. `apps/web-public/src/config.test.ts` checks which
policy each path matches (`apps/web-public/vercel-routing.ts` models Vercel's
matching), and the public-site browser suite serves the built client with
those rules (`e2e/public-site/vercel-static-server.ts`):
`static-html-frame.spec.ts` checks that a page under the strict policy renders
a report in the frame. Whether a real Vercel deployment applies the rules
that way is on the manual-test checklist (7568, 4650 (retired) task 1). A build whose host
policy cannot run the frame declares the view unavailable
(`ORKESTRATOR_STATIC_HTML_PRESENTATION=unavailable`,
`staticHtmlPresentationSupported`) and shows saved previews; no build does now.
The hosted client emits no design frame document.

## OS sandbox

Every window and view with a preload runs `sandbox: true`: the main window
and the two toolchain bootstrap windows.

Sandboxed Chromium evaluates a preload as a CommonJS function body. Since
Electron 45 its `require` loads only `electron`, and `Buffer`, `setImmediate` and
`clearImmediate` are not in scope. `bundleElectron` therefore builds preloads
separately from the ESM main process, with `format: "cjs"` and everything but
`electron` inlined. `electron-bundle.test.ts` fails if a preload gains another
import or one of those globals, so a new dependency in `preload-api.ts` must work
in a browser context.

## Permissions

`installRendererPermissionPolicy` replaces Electron's default handlers, which
grant everything, on renderer sessions. It runs before the document
loads. Only the renderer's own main frame gets anything, and only:

- `clipboard-sanitized-write`, for `navigator.clipboard.writeText`
- `fullscreen`, for the `<video controls>` button
- `notifications`, for the desktop notification raised when an agent asks a
  question, fails or finishes (the user's settings decide whether one is shown)

Clipboard reads and images go through IPC. A refused permission fails silently in
the page, so the first refusal of each kind on a session logs
`desktop.permissions denied` with the permission's name. Look there first when a
browser feature stops working in the desktop app. Previews and the artifact host
have their own, stricter handlers.

## Artifact pages in the main window

An interactive transcript artifact runs in its row, in the main window: an iframe
on the backend's separate content origin, whose viewer shell frames the authored
page in an opaque sandbox
([Displaying live artifacts](transcript-artifacts-runtime.md#displaying-live-artifacts)).

The page's CSP refuses every connection a CSP can name. It cannot name a peer
connection, so the page's own response also carries `Connection-Allowlist: ()`,
which the app's Chromium enforces for the page and the frames it creates
([The network block](transcript-artifacts-runtime.md#the-network-block)). It is
a header on the page, not a setting of the window or its session, so remote images in
replies, remote terminals and browser tabs are unaffected.

As a second layer main sets every main window's WebRTC policy to
`disable_non_proxied_udp` (`restrictRendererWebRtc`,
`apps/desktop/electron/window.ts`). On its own that is not enough: it stops UDP, and a
page could still reach a TURN server over TCP or TLS. The renderer itself uses no
WebRTC.

An Electron upgrade must keep `mise run test:package:security` green: it proves the
block in the packaged window, with a control that does get out.

## webRequest listeners

Main installs its network policy as session `webRequest` listeners: the
renderer's file boundary (`renderer-file-policy.ts`), the gateway credential
hooks (`remote-gateway-request-auth.ts`), the artifact host's admission policy
and redirect observer (`artifact-host-session.ts`) and the service-preview
partition hooks (`preview-transport-manager.ts`). Electron keeps one listener
per event per session, and a session outlives its window, so a listener can run
after whatever it looks up for that window is gone: a destroyed
`WebContents`'s getters throw, as can an option callback.

A listener that throws before it calls Electron's callback leaves the request
unanswered and gives main an uncaught exception. On 2026-10-21 that opened a
blocking error box that stopped main before a closed window released its
preview attachments (flake 0622). So every listener is installed through
`answering(name, decide, failClosed)` or, for an event with no callback,
`observing(name, observe, onFailure)` (`webrequest-listener.ts`):

- `decide` returns the response, or a promise of one. If it throws or rejects,
  the listener answers `failClosed(details)`; if that throws too, it cancels.
  The callback is called exactly once.
- Each listener chooses what failing closed means for it: the renderer file
  policy and the artifact host cancel; the gateway hook sends the request
  without any ambient credential; the preview header hook strips the ingress
  credential, and its request hook cancels a request whose local-network check
  could not run. A redirect observer that throws still makes the redirect fatal
  to the artifact host.
- A failure logs `desktop.webrequest listener.failed-closed` (or
  `observer.failed`, `callback.failed`), throttled, scoped by the listener's
  static name. The error's message is never logged: it may hold a URL or a
  credential.

The first window is created while the Local backend starts (efficiency plan
item 3005). Its
permission policy and file boundary are installed before its first document
loads, like every window's; its gateway credential hooks, previews and
artifact host are installed when main binds it to its connection, before it
loads the workspace document. The startup document before that has no gateway,
no window context and no identity, and main refuses to let it mount
(`startup-connection-gate.ts`), so it can send no request those hooks would
have answered.

The `raw-webrequest-listener` source guard
([linting.md](../development/linting.md#source-guards)) fails on a
`webRequest.on*(...)` call in `apps/desktop/electron` whose listener is not
wrapped in one of the two (or `null`, which removes a listener).

## Node scopes

One renderer per window shows every node the window works with: the command
node's workspace and any other node's, each on its own node scope in the
same React tree ([federation.md](federation.md#node-scopes-one-scope-per-node-in-the-windows-tree)).
The separate per-node documents of earlier releases (workspace realms: a
`WebContentsView` per node on the desktop, a same-origin iframe in a browser
or the iOS app) are deleted (plan items 6002 and 6003). What that changes:

| Property | Realms (earlier releases) | Node scopes |
| --- | --- | --- |
| Who can reach which node | A realm's `window.orkestrator` reached only its node, but its portal channel had unrestricted command-node invoke, which reaches every node | The renderer can name any node its command node knows; main (desktop) or the node's client (browser and iOS) routes the call |
| Credentials in the renderer | Desktop: none. Browser: each realm's grant in the tab's `sessionStorage` | Desktop: none; main holds every grant and attaches the bearer at the network layer per scope (`window-request-authorization.ts`). Browser and iOS: each grant in memory only, in the node-client registry's closures (`lib/node-scope/node-clients.ts`), never in storage or a URL |
| Process isolation | Desktop: a renderer per realm. Browser and iOS: none | None on any host |
| Storage isolation | Desktop: a partition per realm. Browser: namespaced keys | Namespaced keys everywhere (`nodeStorageKey`); the desktop realm partitions are removed at startup |
| Correctness isolation | Separate heaps | Per-node store instances reached only through a provider or a named scope (no store statics, plan item 3018), node-tagged events and the shrink-only source guards |

**The net change in authority is nil.** The window renderer already held
full command-node authority and showed the same untrusted transcripts, and
realms could already reach every node through their portal channel. Script
injected into the window can name a leaf directly now, but it could reach
the same leaf through the command node before. The boundary that matters is
server-side and stays:

- Workspace grants are bound to the controller that asked for them, last at
  most 15 minutes per issue or renewal, are kept as hashes in memory, are
  revoked with their controller, and revoking one closes the sockets it
  authorised (`apps/backend/src/core/nodes/client-grants.ts`).
- A grant or the relay admits only commands defined with
  `access: "workspace"`, failing closed (below).
- On the desktop main refuses machine administration for a leaf scope
  (`node-admin-refused`, `DesktopNodeIpc.adminScope`), keyed by the node id
  the renderer names.

What gets worse is failure isolation, not authority: one renderer means one
out-of-memory takes the whole window, which the window's tier budgets bound
([federation.md, Budgets](federation.md#budgets)).

## iOS app

The iOS app (`apps/ios/`, usage in its `README.md`) wraps the web client the
backend serves in a `WKWebView`. What it guarantees, and must keep:

- **Saved tokens.** Each is stored in the Keychain with
  `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` and without
  `kSecAttrSynchronizable` (`KeychainCredentialStore.swift`), so it is
  unreadable while the device is locked and is not carried by backups. A saved
  token never reaches JavaScript and is only ever sent to its own saved
  address, where the app exchanges it for the gateway's session cookie. That
  cookie keeps `HttpOnly`, `Secure` and `SameSite=Strict` in
  `WKHTTPCookieStore` and stays out of `document.cookie` (a test pins this).
- **Connection bridge.** `RemoteWebView.Coordinator.handleBridgeRequest`
  answers only the main frame at the saved origin (`isTrustedBridgeOrigin`):
  subframes, including an `allow-same-origin` frame at that origin, and a
  CSP-sandboxed main frame (empty origin) are refused. No bridge action
  returns a token. A main-frame navigation to another origin opens in Safari
  (`navigationDisposition`).
- **Changes to saved servers ask natively.** A page's `connect`, `use` of a
  server other than the one open, and `forget` wait for a native alert
  (`BridgeConsentGate`, `BridgeConsent.swift`) before anything is saved,
  switched, removed or contacted. The alert shows only native data: the saved
  server's address, or the normalised address `connect` would save; the page's
  own wording never appears. Input `connect` would refuse is refused before
  asking. One question is shown at a time and a second is refused, not queued,
  so a page cannot stack alerts. Cancel, no answer within 60 seconds, a
  committed navigation, the web view's teardown and an alert that cannot be
  shown all refuse; nothing approves by default. `list`, `probe`, `rename`,
  `open-editor`, `connect-in-editor` and `set-inspectable` do not ask; the two
  editor actions leave the save to the user in the native editor. `rename` is
  kept for pages from older backends: it changes nothing and answers with the
  saved list.
- **Tokens for another server are typed natively.** The mobile sidebar's
  New connection calls the bridge's `addInNativeEditor` (action
  `open-editor`), which opens the app's own editor; the app saves and opens
  the server itself, and the page sees no address or token. The Settings →
  Machines forms whose token is for this device alone (Add machine saved on
  this device only over HTTPS, Save on this device, Add an HTTPS address and
  the saved server's Replace token) call `connectInNativeEditor` (action
  `connect-in-editor`) instead of showing a token field. The page sends
  only an address (the app ignores a nickname sent by older pages). It opens
  the editor with that address and an empty token, names the server whose page
  asked, and saves without leaving the current server
  (`ConnectionModel.requestConnectionInEditor`). It answers
  the page once: with the saved list when the user saves, and with a refusal
  when the editor is cancelled or swiped away, when it is already open (for
  the user or another request), when a consent alert is up, or when the page
  that asked commits a navigation or is torn down. A withdrawn request whose
  check is still running closes when it finishes rather than staying open
  as the user's own editor. Add machine registered with the command node
  still takes the token in the page, because the command node keeps that
  token. An older app has neither action: the sidebar and the forms then
  fall back to their own fields, whose `connect` still asks natively.
- **Privacy cover.** `PrivacyCover` (`RootView.swift`) covers the root view
  and the connection editor whenever `scenePhase` is not `.active`, so the
  app-switcher snapshot does not show the screen. Views WebKit presents itself
  (a file picker, a link preview) and the keyboard are outside it.
- **Release settings.** No entitlements file, no URL types and
  `NSAllowsArbitraryLoads` false; a signed archive must keep `get-task-allow`
  false. `isInspectable` is set only while the page's renderer debug logging
  is on, and every committed navigation clears it
  ([logging, the renderer](logging.md#the-renderer)).
- **Checks.** Device and release checks run the gateway side on an isolated
  `dev:test` profile, never a production instance, and their screenshots and
  notes must not contain the gateway token.

### What the iOS app keeps between launches

Only the interface's own hashed files stay on the device
(`apps/ios/OrkestratorMobile/Storage/`). No cookie, token, page storage, API
answer or service preview content may survive a relaunch. The user approved
keeping the static files, and nothing else, on 2026-12-24.

The web view uses a persistent `WKWebsiteDataStore`, and four things together
keep it to that promise:

- **Only those files enter the HTTP cache.** WebKit does not store the answer
  to a request that carries `Cache-Control: no-store`. `InterfaceCacheRules`
  loads declarative rules, as a `WKWebExtension` the app writes itself and that
  has no script, which set that header on every request except a
  `/assets/<name>-<hash>.<ext>` file of the one HTTPS server being opened. That
  covers documents, preview frames, redirects, API calls, media and dedicated
  workers. Other saved servers get no exception, because a service preview may
  answer at their address by now. Opening another server replaces the rules, and
  forgetting this one withdraws them.
  Shared workers bypass the rules, so a user script removes `SharedWorker` in
  every frame.
- **Nothing loads before the rules apply.** WebKit compiles them after `load`
  returns and does not say when it is done, so the app asks for a `.invalid`
  address they block and waits for that refusal, at most five seconds in all.
  This comes before the login, so a page that falls back to the ephemeral store
  signs in once.
- **Every launch cleans the store before WebKit opens it.**
  `InterfaceStoreFiles` works from an allowlist: it deletes everything outside
  the HTTP cache, and in it every record that is not a hashed file of a saved
  server. If the saved servers cannot be read, the store stays closed until they
  can be and it has been cleaned with them. A new web view in the same process
  waits for the one before it to be gone and clears every other data type first.
- **It fails closed.** WebKit does not document the store's layout. A store
  that cannot be found, cleaned or marked as left out of backups (the mark is
  read back), or rules that cannot be confirmed, give the ephemeral store for
  that process. The next launch tries again. iOS before 18.4 has no extension
  API and always uses the ephemeral store.

The files take at most 96 MB. At each launch and every minute while the app
runs, the least recently used ones above that are deleted.

Forgetting a server removes its files at once and six more times, three seconds
apart: WebKit writes what the closing page loaded some seconds late. The next
launch removes anything still left. If the server is open, its web view is
replaced, which ends the page and clears its page storage. If another server's
page is open, that page stays, and the web view is replaced only if the
forgotten server is opened again.

**Known limits.** WebKit writes a file about a second after loading it
(measured on simulators), and offers no way to hurry it. The app asks iOS for
five more seconds when it leaves the screen, so a short visit normally keeps its
files; that has not been checked on a device. An app that is ended within a
second or two of loading them, by a crash or a force quit, requests the missing
ones again at the next launch. A cache the app writes itself would avoid that
but cannot serve the page (scheme handler, below).

Between closing the app and its next launch, the last
session's page storage is still in the app's private container; the launch
deletes it before any page can read it. The gateway's cookie is a session
cookie, which WebKit never writes to disk.

Other ways to keep the files were tried on iOS 27.0 and 26.5 simulators and
did not meet the rules:

| Option | Result |
| --- | --- |
| Persistent store, clear every other data type | A service preview page and a cacheable API answer came back from disk. WebKit's own removal works per registrable domain, so it cannot tell a preview from the interface. |
| Native cache behind `WKURLSchemeHandler` | WebKit blocks scripts and styles from a custom scheme on an HTTPS page. |
| Loading the page as a web archive with its files | WebKit withholds all cookies from it, so the page cannot sign in to the gateway. |
| Filling the memory cache from an archive first | The real page requested every file again. |

## Decisions

- **Trusted Types: not adopted.** A report-only run over login, an environment,
  a terminal, the design canvas, Monaco and Mermaid flagged six sinks, including
  React's `innerHTML` setter, Radix and ProseMirror style injection, Mermaid's
  SVG and Monaco's worker construction. Enforcing it would need a default policy
  that passes those through, which adds little to `script-src 'self'`.
- **A local window's gateway credential stays in main.** On the direct transport
  ([remote-gateway.md](remote-gateway.md)) main adds the bearer at the network
  layer, for that backend's origin and its `invoke` and `events` routes only. This
  grants nothing `orkestrator:invoke` did not, and the page cannot read the token.
- **No allowlist on `orkestrator:invoke`.** The renderer is the application's main
  client and legitimately uses most of the registry, terminals included, so a
  second list per command would remove little of what injected script could do.
- **A leaf scope's commands are allow-listed by the leaf.** What a window sends
  to another machine through a workspace grant, or through the relay, runs only
  if its definition declares `access: "workspace"`; everything else is refused
  server-side, failing closed (plan item 7012,
  [command-nodes.md](command-nodes.md#security)). This bounds injected script in
  a leaf's node scope to that leaf's workspace: never its settings,
  credentials, host updates, node registry or link plumbing. The window's own
  backend still answers its renderer's full command set.
