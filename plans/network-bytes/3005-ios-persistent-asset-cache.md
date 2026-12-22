---
id: 3005
title: "iOS: keep static assets between launches"
phase: 3
plan: "A-1"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Read the current WebKit documentation for whether one data store can persist the HTTP cache while cookies and storage stay ephemeral. This was not verified.
- [ ] If it can, keep the cache and clear every other data type at launch and at sign-out.
- [ ] If it cannot, weigh a native asset cache served through a URL scheme handler against leaving it, and record the choice.
- [ ] Have the native shell tell the page when the path is cellular or constrained, and skip idle preloads then.

## Tests

- [ ] A second launch issues no request for an unchanged hashed asset.
- [ ] No cookie, token or storage entry survives a relaunch.
- [ ] Idle preloads do not run when the shell reports a constrained path.

## Invariants to keep

- No credential, cookie or gateway token is persisted by this change.
- Cached assets are keyed by origin and content hash and bounded in size.

## Decisions

1. **How assets persist.**
   - **A persistent store with every non-cache data type cleared (recommended)**. Pros: small change, uses WebKit's own cache. Cons: depends on WebKit keeping the two apart, and the cache holds pages from the user's gateway on disk.
   - A native cache behind a scheme handler. Pros: full control of what is kept. Cons: a second asset path to keep correct.
   - Leave the session ephemeral. Pros: the recorded decision stands. Cons: about 3.8 MB on every cold launch, often on cellular.

## Done when

- [ ] A relaunch on the simulator transfers under 200 KB of static assets, and `apps/ios/README.md` states the new rule.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:all` on macOS (iOS). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- The ephemeral session is a recorded security decision: the user approves the change before it ships.
- A physical device on cellular is a manual check.

## Notes

None yet.
