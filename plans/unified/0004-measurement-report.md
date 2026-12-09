---
id: 0004
title: "Measure what the budgets and transport choices need"
phase: 0
plan: "§8.2, §12 Phase 0.4 and §15"
status: done
depends_on: []
blocked_by: ""
owner: claude-worker
branch: unified-federation-b4c9ee65814d
pr: ""
updated: 2026-12-09
---

# 0004 · Measure what the budgets and transport choices need

- **Report:** [§8.2 Budgets per host](../../docs/reports/unified-federation.md#82-budgets-per-host), [§15](../../docs/reports/unified-federation.md#15-not-done--needs-live-evidence)
- **Depends on:** none
- **Blocks:** [4002](4002-hydration-tiers-and-budgets.md) (budget defaults) and [5005](5005-multiplexed-relay-stream.md) (whether it is needed at all)
- **Parallel with:** everything
- **Size:** S–M (mostly live work)
- **Track:** F (fixes now)

## Goal

Replace the placeholder numbers in §8.2 and the "inferred" claims in §15 with observed values. The result is a dated report under `docs/reports/`.

## Current state (verified 2026-11-07)

- Desktop has no memory instrumentation. There is no `app.getAppMetrics`, `getProcessMemoryInfo` or `process.memoryUsage` anywhere in `apps/desktop`.
- The web app has no `performance.measureUserAgentSpecificMemory`.
- Boot metrics already report `nextHopProtocol` (`web-gateway.ts:602-663` → `/__orkestrator/client-metrics`, `apps/backend/src/gateway-support-core.ts:866`).
- Realm cold-open timing already exists:
  - `packages/protocol/src/realm-boot-timing.ts`
  - `apps/web/src/lib/realm-boot-timing.ts`
  - logged by main in `apps/desktop/electron/workspace-realm-messages.ts` with `sinceOpenMs`
  - This is desktop only; a browser frame logs to the console.
  - *(2026-12-09: these three files went with the realm code in 6002 and 6003. Cold open is now timed as 4006's first open of a node's environment; see the Linux box below.)*
- iOS handles only `webViewWebContentProcessDidTerminate` (`apps/ios/OrkestratorMobile/Views/RemoteWebView.swift:432-435`).
- Todo 5380 (retired) task 2, now an item on the manual-test checklist (`docs/todo/manual-test/7568-manual-test-checklist.md`), already asks which routes use HTTP/1.1.

## Work

- [x] Add a development-only diagnostic command or log line in desktop main that samples `app.getAppMetrics()` per process type, and labels each realm view by node id hash (never a token). Keep it out of production builds, or behind a debug setting.
- [x] Desktop, with leaves attached: record per-realm process memory idle, with a terminal open and with an (empty) agent tab open, for 1, 3 (renderer cap) and 4 (main cap) realms.
- [ ] ~~Desktop: per-realm memory with a non-empty transcript open (needs a provider turn or a seeded transcript), and on a packaged build rather than the development renderer.~~ Struck 2026-12-09 as obsolete: 6002 and 6003 deleted the realms, so there is no per-realm renderer process left to measure, on a packaged build or a development one. [4006](4006-multi-node-qualification.md) measured per-scope heap in the window instead ([measurements report, 4006 section](../../docs/reports/unified-federation-measurements.md#4006-six-in-tree-leaves-in-one-window-switching-and-budgets)).
- [x] Browser, Chromium: heap and renderer RSS per iframe realm with 1, 2 and 3 realms and 6 nodes attached (`measureUserAgentSpecificMemory` unavailable: not cross-origin isolated; CDP heap usage after GC instead). Playwright WebKit measured as a proxy.
- [ ] ~~Browser, Safari itself (only Playwright WebKit was available here).~~ Struck 2026-12-09, moved: it needs Safari's remote automation turned on on a Mac, which is the user's setting. Now the checklist item "0004 (unified federation plan): the multi-node window in Safari itself" in the [manual-test checklist, Cross-cutting](../../docs/todo/manual-test/7568-manual-test-checklist.md#cross-cutting).
- [ ] ~~iPad: WebContent process memory with 1, 3 and 6 realms, and the point where jetsam kills it (Xcode memory gauge or Instruments). Not done: no iPad reachable from this host.~~ Struck 2026-12-09, moved: it needs a physical iPad and Xcode. With realms deleted it counts warm in-tree leaves (1, 3 and 6). Now the checklist item "0004 (unified federation plan): iPad cold open, WebContent memory and the jetsam point" in the [manual-test checklist, Cross-cutting](../../docs/todo/manual-test/7568-manual-test-checklist.md#cross-cutting).
- [x] Request rate from a hidden browser realm, before and after [0003](0003-hidden-realm-visibility.md).
- [x] Whether a hidden desktop `WebContentsView` reports `visibilityState: hidden` and throttles timers.
- [x] `nextHopProtocol` on direct loopback and the relay (both `http/1.1`).
- [ ] ~~`nextHopProtocol` on direct LAN and Tailscale Serve; then close the checklist's 5380 (retired) task 2 item with the answer.~~ Struck 2026-12-09, moved: it needs a second machine and a real Tailscale Serve route. It is the existing checklist item "5380 (retired) task 2: which real routes still use HTTP/1.1" in the [manual-test checklist, Transcripts, observation and bandwidth](../../docs/todo/manual-test/7568-manual-test-checklist.md#transcripts-observation-and-bandwidth), left as it was; the LAN and tailnet cold-open item below is batched with it.
- [x] Count long-lived requests per origin with a window plus three relayed realms, to confirm or refute P5 (connection exhaustion).
- [x] Cold-open time to first paint on this Mac (desktop development build, Chromium, WebKit), from the existing boot timing.
- [x] Cold-open time on Linux, in the browser and on the desktop. *(2026-12-09, beelink, `main` at `c99e02ba0`: 4006's multi-node spec, one run per client, headless Chromium and Electron under `xvfb-run`. First open of a leaf 316–424 ms in Chromium and 208–318 ms in Electron, 6 samples each; the command node's own environment 298 ms and 219 ms. [Measurements report, Linux cold open](../../docs/reports/unified-federation-measurements.md#linux-cold-open-2026-12-09).)*
- [ ] ~~Cold-open time on an iPad and over real LAN or tailnet latency.~~ Struck 2026-12-09, moved: both need hardware this host cannot reach (an iPad; a second machine). The iPad's cold open is part of the iPad checklist item above; the LAN and tailnet one is the checklist item "0004 (unified federation plan): cold open over a real LAN and over the tailnet" in the [manual-test checklist, Cross-cutting](../../docs/todo/manual-test/7568-manual-test-checklist.md#cross-cutting).
- [x] Write `docs/reports/unified-federation-measurements.md` with the date, commit, hosts, method and numbers. Link it from the report and from this item.

## Done when

- [x] The report exists. §8.2's table is either replaced with measured defaults or marked "kept as placeholder" with the reason. (Marked kept as placeholder in the report's §8.2 on 2026-11-07.)
- [x] A recommendation on [5005](5005-multiplexed-relay-stream.md) (needed or not) is recorded.

## Notes

- Measurements must not include prompts, transcript or terminal contents, or tokens (invariant 12). Screenshots of DevTools should crop to the numbers.
- Report: [unified-federation-measurements.md](../../docs/reports/unified-federation-measurements.md) (2026-11-07, one Mac, loopback). One link line was added to the design report's §15.
- Not done: no iPad reachable from this host, so the iPad box stays open and §8.2 cannot get iOS numbers. The Done-when's §8.2 change is the orchestrator's (the report is owned there); the measurements report recommends marking §8.2 "kept as placeholder" (desktop numbers are from a development renderer, no iPad, per-realm cost is not per-scope cost), so that box stays open. *(2026-11-07, orchestrator, completeness check: stale. The orchestrator marked §8.2 "kept as placeholder" in the report the same day and the Done-when box is ticked; only the measurement boxes (packaged/transcript desktop, Safari, iPad, LAN/Tailscale `nextHopProtocol`, other hosts' cold open) stay open.)* *(2026-12-09: none stay open. Linux cold open was measured; the desktop per-realm box is struck as obsolete; Safari, the iPad, LAN/Tailscale `nextHopProtocol` and LAN/tailnet cold open are struck as moved to the manual-test checklist; see Work and the work log.)*
- Diagnostic: `apps/desktop/electron/process-memory-diagnostic.ts`, wired in `main.ts`; `WorkspaceViews.realmProcesses()` exposes each realm's node, visibility and renderer pid. Gate: `processMemoryDiagnosticInterval(isDev, env)` returns null unless development mode and `ORKESTRATOR_DEV_PROCESS_MEMORY_MS` is a whole number (clamped to 1 s–10 min). Log events `desktop` `process-memory`, `process-memory.realm` (node = `connectionPartitionKey(nodeId)`, the partition hash), `process-memory.failed`, added to the log vocabulary. Options considered: an IPC command the renderer can call (rejected: a new IPC surface for a dev tool, and a renderer would have to be trusted to ask), a debug setting in the UI (rejected: reaches production builds), an env-gated dev-only interval log (chosen: no production code path, no new surface, works headless). Effect not used: an unref'd interval and a pure summariser; nothing here is an effect pipeline.
- Key findings: P5 confirmed and worse than estimated (two relayed realms exhaust Chromium's six HTTP/1.1 connections on the command node's origin; the window's own requests then wait); 5005 recommended as needed for HTTP/1.1 relays. A hidden desktop `WebContentsView` reports visible and is not throttled. A desktop realm (development build) is 340-410 MB; a Chromium iframe realm 22-33 MB JS heap, 60-90 MB RSS; WebKit keeps all realms in one WebContent process.

## Work log

- 2026-11-07 (claude-worker): added the development-only process memory diagnostic (`112938cd5`, 10 unit tests). Live: two `dev:test` profiles plus five extra leaves (browser), a Playwright-launched Electron command node with four leaves (desktop), Chromium over CDP and Playwright WebKit. Measured desktop and browser memory per realm, hidden-realm request rate before/after 0003, WebContentsView visibility and timers, `nextHopProtocol` on loopback direct and relay, long-lived requests per origin with 1-3 relayed realms, cold-open times. Wrote the measurements report. Left open: iPad, Safari proper, LAN/Tailscale Serve protocol, non-empty transcript and packaged-build desktop memory, other hosts, and the §8.2 edit (orchestrator).
- 2026-11-07 (orchestrator): marked §8.2 "kept as placeholder" in the design report with the reason (per-realm costs measured, not per-scope; iPad and packaged numbers missing), and recorded the observed results in §15 and P5. The iPad and Safari boxes stay open: no iPad or Safari is reachable from this host.
- 2026-11-07 (orchestrator, completeness check): marked the Notes' "so that box stays open" (§8.2) stale: §8.2 is marked kept as placeholder and the Done-when box is ticked. Measurement boxes stay open for the hosts this machine cannot reach.
- 2026-12-09 (claude-worker): measured Linux cold open on beelink at `c99e02ba0` with 4006's multi-node spec, against two isolated `dev:test` profiles (`uf-linux-cmd`, `uf-linux-leaf`, no agent credentials and no provider turn, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`) and five standalone leaves: headless Chromium 7 passed, 2 skipped (desktop-only); Electron under `xvfb-run` 9 passed. Added the "Linux cold open (2026-12-09)" section to the measurements report. Split the "other hosts" cold-open box: Linux ticked, iPad and LAN/tailnet moved. Struck the desktop per-realm memory box as obsolete (realms deleted by 6002 and 6003). Moved Safari itself, LAN/tailnet cold open and the iPad (memory, jetsam, cold open) to the manual-test checklist as three Cross-cutting items naming 0004; the `nextHopProtocol` box points at the existing 5380 (retired) task 2 item. Set the status to `done`. Profiles stopped and reset.
