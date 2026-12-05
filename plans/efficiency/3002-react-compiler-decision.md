---
id: 3002
title: "React Compiler: apply it or document the rules as lint-only"
phase: 3
plan: "U-3"
status: not-started
depends_on: [2004]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
---

# 3002 · React Compiler: apply it or document the rules as lint-only

- **Report:** [U. Renderer rendering and bundle](../../docs/reports/2026-12-05-efficiency.md#u-renderer-rendering-and-bundle) (U-3)
- **Depends on:** [2004](2004-transcript-row-identity.md), so the measurement runs against fixed row identity and does not credit the compiler with what a stable object reference already fixed
- **Blocks:** nothing
- **Parallel with:** everything outside `apps/web` build configuration
- **Size:** M (the experiment); the roll-out, if chosen, is its own item
- **Area:** `apps/web` build, `.oxlintrc.json`, `docs/development/linting.md`

## Goal

The repository either gets the automatic memoisation its lint rules are
written for, or says plainly that the rules are lint-only. Today it pays the
authoring cost of seven compiler rules as errors with no compiler in the
build.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| U-3 | The seven React Compiler lint rules are enforced as errors, but the compiler is not applied: the Vite plugins are `[react(), tailwindcss(), rendererSecurityPlugin()]` and no `package.json` depends on `babel-plugin-react-compiler`. Memoisation exists only where written by hand. | `apps/web/vite.config.ts:19`; `.oxlintrc.json:26-32`; `docs/development/linting.md:166-172` | re-checked | Medium; the runtime gain from enabling it is unmeasured |

## Work

- [ ] Re-open the cited sites and record drift in Notes.
- [ ] Look up the current way to enable the compiler with the pinned `@vitejs/plugin-react` and Vite versions (the plugin's own current documentation); do not rely on memory, because the Vite 8 / Rolldown toolchain is recent.
- [ ] **Baseline.** With the Profiler fixture [2004](2004-transcript-row-identity.md) recorded, capture commits and rendered-component counts for: a streaming turn, one environment field change with ten environments, and opening the sidebar's largest project.
- [ ] **Experiment, annotation mode.** Enable the compiler in annotation mode (`"use memo"`) on the transcript components only: `AgentNativeTab.controller.tsx`, `NativeChatShell`, the compose bar. Repeat the three captures.
- [ ] Measure the cost: dev-server cold start and hot-update time, production build time, and the startup closure's size (with [2003](2003-startup-bundle-and-cli-load.md)'s guard if it has merged).
- [ ] Run the web test suite and `mise run test:browser` with the experiment on, and list every behaviour difference.
- [ ] Write the result into Notes and take the decision below to the maintainer with the figures.
- [ ] **If enabled:** land annotation mode for the measured components here, and open a follow-on item for widening it.
- [ ] **If not enabled:** state in `docs/development/linting.md` that the rules are lint-only and why they are kept, and leave the build as it is.

## Tests

- [ ] With the compiler on, the web suite and the browser suite pass with no test loosened.
- [ ] A component compiled in annotation mode keeps the behaviour its owning test pins, including effects that depend on reference identity.
- [ ] If not enabled: `tests/unit/docs/instruction-links.test.ts` passes after the documentation change.

## Invariants to keep

- No lint rule is disabled or downgraded to get the experiment through. A disable directive is used only where the rule is wrong about that site, with the reason above it.
- The renderer's Content Security Policy is unchanged; the compiler's runtime must not need `eval` or a new source.
- Format with `bun fmt` only; do not add a Babel configuration file that another tool would pick up as a formatter or transpiler for the rest of the repository.
- The dev server must stay usable: a hot update that is noticeably slower is a reason to stop.

## Decisions

1. **Apply the compiler or keep the rules lint-only.** The maintainer decides, with the figures from this item.
   - Enable in annotation mode on the transcript components, then widen (recommended if the captures show fewer commits or renders at an acceptable build cost): the rules start paying for themselves, and hand-written memo boundaries stop being the only defence.
     - Cons: a Babel pass in a Rolldown build, more generated code in the bundle, and a class of bugs where compiled memoisation hides a missing dependency.
   - Keep lint-only and document it: no build change. The rules still catch real mistakes (refs read during render, state set in effects).
     - Cons: every re-render fix stays a hand fix, as in [1004](1004-shell-rerenders-and-polls.md) and [2004](2004-transcript-row-identity.md).
   - Enable everywhere at once: the largest gain.
     - Cons: the largest risk, with no way to tell which component a regression came from.
2. **What the compiler does not fix.** A store subscription that returns a new array or object re-renders its subscriber whether or not the component is compiled. Items 1004 and 2004 are needed either way; do not drop their boxes on the strength of this one.

## Done when

- [ ] The three captures exist with the compiler off and on, with build and dev-server costs beside them.
- [ ] The decision is recorded in Notes with who made it and when.
- [ ] Either annotation mode is in the build for the measured components, or `linting.md` says the rules are lint-only.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the web suite,
`mise run test:browser`, and `mise run build`. This is a build-configuration
change, so it is wide-reaching: review preparation runs `mise run test`. Follow
the frontend-to-browser cycle on a `dev:test` profile.

## Needs live evidence or user approval

- Decision 1 is the maintainer's.

## Notes

## Work log
