---
id: 2002
title: "Startup surface: non-blocking checks and a static frame"
phase: 2
plan: "LA-1, LA-2"
status: not-started
depends_on: [1001, 1003]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
---

# 2002 · Startup surface: non-blocking checks and a static frame

- **Report:** [LA. Launch and first screen](../../docs/reports/2026-12-07-ui-responsiveness.md#la-launch-and-first-screen)
- **Depends on:** [1001](1001-lazy-first-open.md), [1003](1003-launch-polish.md) (shared files)
- **Blocks:** [3003](3003-startup-shape.md)
- **Parallel with:** 2001, 2003, 2005, 2007
- **Size:** M
- **Area:** `apps/web/src/App.tsx`, `apps/web/index.html`, `apps/web/src/lib/desktop-startup.ts`, `apps/desktop/electron` (the permission probe result). Read [`docs/architecture/renderer-security.md`](../../docs/architecture/renderer-security.md) first.

## Goal

At every launch the sidebar is readable and clickable in the first React
frame, and the window shows the app's frame from its first paint. A check
blocks the window only when the user has a decision to make.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| LA-1 | From the first render until `check_docker` answers, a `fixed inset-0` overlay covers the window. `check_docker` runs `docker info` with a 10 s timeout and no cache. On macOS the Docker check waits for the renderer to repeat the file-access probe the main process already ran, behind its own opaque full-screen state. A third overlay can follow for the CLI check. | `apps/web/src/App.tsx:268-273`, `:478-515`, `:530-540`, `:556-563`, `:583`, `:926-929`, `:1000-1026`, `:1192-1205`, `:1208-1215`; `apps/backend/src/core/commands/registry-docker.ts:146-161`, `:195-199`; `apps/desktop/electron/main.ts:409-414`, `:1559-1587`, `:1622`; `apps/desktop/electron/ipc.ts:570`; `apps/web/src/components/layout/WorkspaceContent.tsx:205` | re-checked (overlays, `check_docker`); traced (main-process probe) | High |
| LA-2 | `index.html` is an empty `#root`, so nothing is drawn until JavaScript runs. The desktop then shows a text-only starting screen, twice; the browser client shows nothing between sign-in and the shell. | `apps/web/index.html:11-13`; `apps/web/src/lib/desktop-startup.ts:97-123`, `:132-142`, `:153-172`; `packages/protocol/src/renderer-content-security-policy.ts:19-21` | re-checked (`index.html`); traced (the rest) | Medium |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** With `apps/desktop/scripts/measure-launch.ts` on a throwaway `dev:test` profile, record first window shown, first React render, and the moment the sidebar becomes clickable (the last overlay gone), five warm and five cold.
- [ ] **LA-1, permissions.** Hand the main process's probe result to the renderer so that, when every permission is granted, the renderer does not repeat the walk before starting its other checks. Keep "Check again".
- [ ] **LA-1, Docker.** Replace the "Checking Docker availability…" overlay with a small status in the title bar or sidebar footer. Keep the Docker-not-available dialog for a `false` answer.
- [ ] **LA-1, unknown state.** Make every action that needs Docker treat `null` (not yet known) as "not yet", with a short message, as it already treats `false`: starting a container (`WorkspaceContent.tsx:205`), creating a container environment, and anything else found by searching for `dockerAvailable`.
- [ ] **LA-1, CLI tools.** Replace the "Checking CLI tools installation…" overlay with the same status; keep the not-installed onboarding for a tool that is missing.
- [ ] **LA-1, remote window.** A remote window's "Connecting to …" message uses the same overlay today. Give it the same non-blocking status, with the sidebar showing the snapshot.
- [ ] **LA-2.** Put a static frame in `index.html` with inline CSS only: title bar, sidebar column and main area in the real sizes and colours, with a muted "Starting…" line. React replaces it on mount.
- [ ] **LA-2.** Make the `[DesktopStartup] mounted` marker ignore the static frame, so it still fires only for a mounted app, and make the failure screen replace the frame.
- [ ] Measure again and record all three figures.

## Tests

- [ ] With Docker's answer pending, the sidebar is rendered and receives pointer events; no `fixed inset-0` loading overlay is in the tree.
- [ ] With Docker's answer pending, starting a container is refused with the "not yet" message and starts nothing.
- [ ] A `false` Docker answer still opens the Docker-not-available dialog; a missing CLI still opens its onboarding.
- [ ] A missing macOS permission still blocks the window with the existing panel.
- [ ] With every permission granted, the renderer runs no second probe before its Docker check.
- [ ] The environment sync that follows the Docker answer runs in the same order as today.
- [ ] The built `index.html` contains the frame and no inline script; the `mounted` marker does not fire for the frame alone.
- [ ] A backend that fails to start still shows the failure screen.

## Invariants to keep

- Invariant 16: nothing reports ready before it is. The status says "checking" until the answer arrives; the window never implies Docker is available.
- `isContainerRunning` is still not gated on Docker availability (the comment at `WorkspaceContent.tsx:388-397` explains why); the daemon state gates actions only.
- Invariant 15: the Docker poll and probe keep their explicit stop.
- No inline script in `index.html`; the Content Security Policy is unchanged.
- The permission gate still appears before any step that would trigger a macOS privacy prompt mid-work.
- Visual change: before and after images of launch at each stage (frame, checking status, Docker unavailable, permission missing), desktop and narrow viewport.

## Decisions

1. **What may still block the window at launch.** This needs the maintainer's sign-off because it changes what a user can do before Docker has answered.
   - Only states that need a decision: a missing permission, Docker not installed or not running, a CLI not installed (recommended). Checks in progress show a status and gate the actions that need them.
   - Keep the Docker overlay but make it transparent to the sidebar: smaller change. Con: the main area is still blocked for no decision.
   - As today: every check blocks.
2. **Where the status lives.**
   - The title bar, beside the system usage meters (recommended): always visible, already a status area.
   - The sidebar footer: closer to the environments it affects. Con: hidden when the sidebar is collapsed.
3. **The static frame's content.**
   - Frame and a "Starting…" line (recommended): stable from first paint and cannot go stale.
   - A fuller skeleton with fake rows: looks more complete. Con: it can differ from the snapshot that replaces it, which adds a shift.

## Done when

- [ ] On a profile whose Docker answer is delayed, the sidebar is clickable at the first React frame, recorded before and after.
- [ ] The launch images are in the pull request.
- [ ] `mise run test:agent:electron` passes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck` (web, desktop,
backend if the probe hand-off touches it), the owning tests through
`mise run test:files`, `mise run test:agent:electron`, and
`mise run test:browser`. Follow the frontend-to-browser cycle on an isolated
`dev:test` profile with `--fixture`, including a reload and the browser
client. Review preparation runs `mise run test`.

## Needs live evidence or user approval

- Decision 1 is the maintainer's.
- The macOS file-access prompt path with a permission actually missing, and
  launch on the real install, are the user's to check: macOS privacy prompts
  and the production install are not agent work.

## Notes

None yet.
