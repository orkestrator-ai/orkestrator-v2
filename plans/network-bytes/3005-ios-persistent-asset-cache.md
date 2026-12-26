---
id: 3005
title: "iOS: keep static assets between launches"
phase: 3
plan: "A-1"
status: in-progress
depends_on: []
blocked_by: ""
owner: "pipeline environment d650b666 (slow links: iOS files and startup split)"
branch: "ios-download-optimization-d650b66642bc-r1"
pr: "iOS kept files and startup split (opened by its pipeline)"
updated: 2026-12-26
---

# 3005 · iOS: keep static assets between launches

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-1)
- **Depends on:** none
- **Batch:** iOS asset cache (on its own). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/ios/OrkestratorMobile/Views/RemoteWebView.swift`, `apps/web/src/lib/idle-preload.ts`. Read first: [apps/ios/README.md](../../apps/ios/README.md), [renderer-security.md](../../docs/architecture/renderer-security.md).

## Goal

A second cold launch of the iOS app does not download the renderer again.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| A-1 | The web view uses `websiteDataStore = .nonPersistent()`, so there is no disk cache and the `immutable` headers do nothing between launches. WebKit also has no `navigator.connection`, so the idle preloads run on cellular. | `apps/ios/OrkestratorMobile/Views/RemoteWebView.swift:19`; `apps/web/src/lib/idle-preload.ts:63-72` | About 3.8 MB per cold launch (computed from one build) | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Read the current WebKit documentation for whether one data store can persist the HTTP cache while cookies and storage stay ephemeral. This was not verified.
- [x] If it can, keep the cache and clear every other data type at launch and at sign-out.
- [x] If it cannot, weigh a native asset cache served through a URL scheme handler against leaving it, and record the choice.
- [x] Have the native shell tell the page when the path is cellular or constrained, and skip idle preloads then.

## Tests

- [ ] A second launch issues no request for an unchanged hashed asset. Holds once WebKit has written the files, about a second after they load; not when the app is ended before that (Notes, *Quick close*).
- [x] No cookie, token or storage entry survives a relaunch.
- [x] Idle preloads do not run when the shell reports a constrained path.

## Invariants to keep

- No credential, cookie or gateway token is persisted by this change.
- Cached assets are keyed by origin and content hash and bounded in size.

## Decisions

1. **How assets persist.**
   - **A persistent store with every non-cache data type cleared (recommended)**. Pros: small change, uses WebKit's own cache. Cons: depends on WebKit keeping the two apart, and the cache holds pages from the user's gateway on disk.
   - A native cache behind a scheme handler. Pros: full control of what is kept. Cons: a second asset path to keep correct.
   - Leave the session ephemeral. Pros: the recorded decision stands. Cons: about 3.8 MB on every cold launch, often on cellular.

## Done when

- [x] A relaunch on the simulator transfers under 200 KB of static assets, and `apps/ios/README.md` states the new rule.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:all` on macOS (iOS). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- The ephemeral session was a recorded security decision. The user approved
  the change on 2026-12-24, for the app's own static files only.
- A physical device on cellular is a manual check. It has not been run; it is an
  item in the [manual-test checklist](../../docs/todo/manual-test/7568-manual-test-checklist.md).

## Notes

### 2026-12-26

The rules, the reasons and the options that failed are in
[renderer security](../../docs/architecture/renderer-security.md#what-the-ios-app-keeps-between-launches);
what is kept is in [apps/ios/README.md](../../apps/ios/README.md#what-stays-on-the-device).

**Drift.** Both cited mechanisms held on `0a2ffb764`: the store was
`.nonPersistent()` and `prefersReducedDataUse` read only
`navigator.connection`.

**Decision 1: option 1, with additions.** Alone it failed: after clearing every
other data type, a service preview page and a cacheable API answer were still
served from disk. It is used with rules that keep everything but the hashed
files out of the HTTP cache, a cleaning of the store at each launch, and the
ephemeral store whenever either cannot be confirmed. The scheme handler
(option 2) cannot work: WebKit blocks a custom scheme's scripts and styles on an
HTTPS page.

**Evidence.** The real app on simulators with iOS 27.0 and 26.5, through a local
TLS proxy to an isolated profile. The proxy served the built files with the
gateway's `immutable` header, because a test profile sends `no-cache`.

| Step | Result on both |
| --- | --- |
| First launch | 55 asset requests, 4,731,535 bytes uncompressed |
| Relaunch after a 10-second session | 0 asset requests |
| Cookie, local storage, IndexedDB and Cache Storage set in session 1 | none present in session 2 |
| Interface update, then relaunch | the new version loaded with 47 requests; 0 on the next launch |
| Forget the server | no file of it left about 20 seconds later |

These runs used a build made before the last six on-demand chunks were merged, so
a first launch now makes slightly fewer requests.

They also predate the review fixes below; those were tested in
`InterfaceCacheTests` on both versions, not again through the real app.

A service preview was not opened in the real app; `InterfaceCacheTests` does
that against local HTTPS servers in a real WebKit session.

**Quick close: not fully met.** The update refetched two unchanged fonts that
WebKit had not yet written when the session before it closed. On both simulators
WebKit began writing 55 files about 0.8 seconds after the page finished and was
done within 0.2 seconds more. WebKit has no public way to write sooner, and the
fallback this ticket names, a scheme handler, cannot serve the page. So the app
asks iOS for five more seconds when it leaves the screen
(`InterfaceCache.appMoved`). An app ended within a second or two of loading
still requests the missing files again. The ticket stays `in-progress` until the
[manual-test checklist](../../docs/todo/manual-test/7568-manual-test-checklist.md)
item shows on a device that a quick close keeps the files; the user may then
accept the rest as a known limit.

**Review fixes.** Only the server being opened may add files, not every saved
one. Forgetting a server withdraws its rules and replaces its web view. A store
that cannot be marked as left out of backups is not used. Above 96 MB the least
recently used files go, also while the app runs. An unreadable server list keeps
the store closed. The rules get five seconds in all, before the login. The
marker that could switch the cache off for good is gone.

**Limited connections.** The app sets `window.__orkestratorReducedDataUse` when
the network path is expensive or constrained, and the idle list checks it before
each step. In Chromium and WebKit at 390 px, no workspace file was requested on
such a connection.

**Added scope: the startup split.** The pipeline ticket also asked for a smaller
first download. The toolbar and the environment workspace left startup on
phones: 681,606 to 617,095 bytes with brotli (9.5% less). A wide window still
starts with seven files. The table and what
moved are in
[narrow-layout.md](../../docs/architecture/narrow-layout.md#what-a-phone-loads-first).
