---
id: 3002
title: "React Compiler: apply it or document the rules as lint-only"
phase: 3
plan: "U-3"
status: done
depends_on: [2004]
blocked_by: ""
owner: "build pipeline (efficiency 3002)"
branch: "lint-decision-106d4374a6b0-r1"
pr: "https://github.com/orkestrator-ai/orkestrator-v2/pulls?q=is%3Apr+base%3Amain+head%3Alint-decision-106d4374a6b0-r1"
updated: 2026-12-07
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

- [x] Re-open the cited sites and record drift in Notes.
- [x] Look up the current way to enable the compiler with the pinned `@vitejs/plugin-react` and Vite versions (the plugin's own current documentation); do not rely on memory, because the Vite 8 / Rolldown toolchain is recent.
- [x] **Baseline.** With the Profiler fixture [2004](2004-transcript-row-identity.md) recorded, capture commits and rendered-component counts for: a streaming turn, one environment field change with ten environments, and opening the sidebar's largest project.
- [x] **Experiment, annotation mode.** Enable the compiler in annotation mode (`"use memo"`) on the transcript components only: `AgentNativeTab.controller.tsx`, `NativeChatShell`, the compose bar. Repeat the three captures.
- [x] Measure the cost: dev-server cold start and hot-update time, production build time, and the startup closure's size (with [2003](2003-startup-bundle-and-cli-load.md)'s guard if it has merged).
- [x] Run the web test suite and `mise run test:browser` with the experiment on, and list every behaviour difference.
- [x] Write the result into Notes and take the decision below to the maintainer with the figures.
- ~~**If enabled:** land annotation mode for the measured components here, and open a follow-on item for widening it.~~ Inapplicable since 2026-12-07. The maintainer chose to keep the rules lint-only (Decision 1), with the opt-in experiment off by default.
- [x] **If not enabled:** state in `docs/development/linting.md` that the rules are lint-only and why they are kept, and leave the build as it is. Done 2026-12-07: `linting.md`'s "Severity policy" says the seven rules are lint-only, why they are kept, where these figures are, how to repeat them with `ORKESTRATOR_REACT_COMPILER=annotation`, and that the decision is revisited after the native agent controller is split. No build, configuration or code file changed.

## Tests

- ~~With the compiler on, the web suite and the browser suite pass with no test loosened.~~ Not applicable since 2026-12-07: the compiler is not enabled (Decision 1). Measured 2026-12-06: with the compiler on, one web test fails, `NativeChatShell.test.tsx` "keeps the list's inputs across a render that changes nothing they show": the compiled shell skips re-rendering the list, which the test's precondition expects. No test was changed or loosened; enabling the compiler would need that test updated (see Notes, "Behaviour differences").
- ~~A component compiled in annotation mode keeps the behaviour its owning test pins, including effects that depend on reference identity.~~ Not applicable since 2026-12-07: the compiler is not enabled (Decision 1). Measured 2026-12-06: `NativeComposeBar` keeps every pinned behaviour, and so does `NativeChatShell` except the one test above, whose pinned behaviour (the list re-renders with stable inputs) the compiler replaces with no list render at all. `SharedNativeAgentController` is not compiled (see Notes).
- [x] If not enabled: `tests/unit/docs/instruction-links.test.ts` passes after the documentation change. Passed 2026-12-07 on this branch, with the new link from `linting.md` to this item.

## Invariants to keep

- No lint rule is disabled or downgraded to get the experiment through. A disable directive is used only where the rule is wrong about that site, with the reason above it.
- The renderer's Content Security Policy is unchanged; the compiler's runtime must not need `eval` or a new source.
- Format with `bun fmt` only; do not add a Babel configuration file that another tool would pick up as a formatter or transpiler for the rest of the repository.
- The dev server must stay usable: a hot update that is noticeably slower is a reason to stop.

## Decisions

1. **Apply the compiler or keep the rules lint-only.** **Decided by the maintainer on 2026-12-07: keep lint-only, and revisit after the native agent controller is split** (see Notes).
   - Enable in annotation mode on the transcript components, then widen (recommended if the captures show fewer commits or renders at an acceptable build cost): the rules start paying for themselves, and hand-written memo boundaries stop being the only defence.
     - Cons: a Babel pass in a Rolldown build, more generated code in the bundle, and a class of bugs where compiled memoisation hides a missing dependency.
   - Keep lint-only and document it (**chosen, maintainer, 2026-12-07**): no build change. The rules still catch real mistakes (refs read during render, state set in effects).
     - Cons: every re-render fix stays a hand fix, as in [1004](1004-shell-rerenders-and-polls.md) and [2004](2004-transcript-row-identity.md).
   - Enable everywhere at once: the largest gain.
     - Cons: the largest risk, with no way to tell which component a regression came from.
2. **What the compiler does not fix.** A store subscription that returns a new array or object re-renders its subscriber whether or not the component is compiled. Items 1004 and 2004 are needed either way; do not drop their boxes on the strength of this one.

## Done when

- [x] The three captures exist with the compiler off and on, with build and dev-server costs beside them.
- [x] The decision is recorded in Notes with who made it and when: the maintainer, 2026-12-07 (Notes, "Decision 1: decided by the maintainer, 2026-12-07").
- [x] Either annotation mode is in the build for the measured components, or `linting.md` says the rules are lint-only: `linting.md` says they are lint-only (2026-12-07).

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the web suite,
`mise run test:browser`, and `mise run build`. This is a build-configuration
change, so it is wide-reaching: review preparation runs `mise run test`. Follow
the frontend-to-browser cycle on a `dev:test` profile.

## Needs live evidence or user approval

- None. Decision 1 was the maintainer's and was taken on 2026-12-07.

## Notes

Measured 2026-12-06 on beelink (Linux x64), base `5124c9a58` (2004 and 2003
merged). The build configuration is unchanged by default; the experiment is
behind `ORKESTRATOR_REACT_COMPILER=annotation` (see "How to repeat").
The experiment and figures landed in [#2669](https://github.com/orkestrator-ai/orkestrator-v2/pull/2669).

### Decision 1: decided by the maintainer, 2026-12-07

The maintainer decided Decision 1 on 2026-12-07: **keep the seven React
Compiler rules lint-only for now, and revisit after the native agent
controller (`SharedNativeAgentController`, `AgentNativeTab.controller.tsx`) is
split**. This is the recommendation below. What follows from it:

- The build stays as on `main`: no compiler in the Vite plugins, no
  `babel-plugin-react-compiler` dependency. The opt-in experiment
  (`ORKESTRATOR_REACT_COMPILER=annotation`, "How to repeat") stays in the
  tree, off by default, so the measurement can be repeated.
- `docs/development/linting.md` ("Severity policy") says the rules are
  lint-only, why they are kept, where these figures are, how to repeat them
  and when to revisit.
- Revisiting means repeating the captures and costs once the controller is
  split into components the compiler can compile, not reusing these figures.
  Hand-written memoisation remains the only defence against re-renders until
  then, so 1004- and 2004-style fixes stay hand fixes (Decision 2).

### Recommendation (taken by the maintainer on 2026-12-07)

**Keep the rules lint-only for now, and revisit after the native controller
is split.** In annotation mode on the three named components the compiler
removes 3–4% of component renders on the transcript paths, changes no commit
count, and leaves the sidebar captures exactly as they were. In the corrected
comparison, production builds took 20% longer, compose-bar hot updates took
66% longer, and the first transform of the native tab's modules took 81%
longer. The experiment also needs Babel 7 beside the
Babel 8 the desktop package already uses. The component that would gain most,
`SharedNativeAgentController`, is not compiled at all: the compiler 1.0 bails
out of it on 16 constructs it does not support (below), so enabling it there
needs a refactor of a 5,304-line component first. With the compiler on, the
browser suite passes and one web test fails (its precondition expects a list
render the compiled shell no longer makes; see "Behaviour differences"). If
the maintainer chooses to enable it anyway, the change is the opt-in made
default, `"use memo"` in the two components that compile, that test's
precondition updated, and a follow-on item for the controller.

| Figure | Off | On (annotation) | Change |
| --- | --- | --- | --- |
| Streaming turn, 10 batches: commits | 22 | 22 | 0 |
| Streaming turn: component renders | 2,994 | 2,884 | −110 (−3.7%) |
| Environment field, native tab, 10 environments: commits | 1 | 1 | 0 |
| Environment field, native tab: component renders | 130 | 126 | −4 (−3.1%) |
| Environment field, sidebar, 10 environments (project / activity sort): commits | 1 / 1 | 1 / 1 | 0 |
| Environment field, sidebar: component renders (project / activity) | 220 / 199 | 220 / 199 | 0 |
| Opening the largest project (40 environments): commits | 3 | 3 | 0 |
| Opening the largest project: component renders | 2,017 | 2,017 | 0 |
| Dev server, `createServer` to listening (median of 3) | 93.9 ms | 90.2 ms | −3.7 ms |
| Dev server, first transform of the three target modules (median of 3) | 949.8 ms | 1,719.8 ms | +770.0 ms (+81%) |
| Hot update of `NativeComposeBar.tsx`, edit to update sent and module re-transformed (median of 15) | 112.6 ms | 187.4 ms | +74.8 ms (+66%) |
| Production `vite build` of `apps/web` (median of 3) | 3,486 ms | 4,183 ms | +697 ms (+20%) |
| Startup closure (`scripts/startup-closure.ts`) | 125 chunks, 3,066,306 B, 962,865 B gzip | 125 chunks, 3,066,306 B, 963,029 B gzip | +164 B gzip (chunk-name hashes only) |
| Native tab chunks (`native-agent/index.ts` and shared `_native-agent`) | 364,696 B, 114,985 B gzip | 369,376 B, 117,651 B gzip | +4,680 B (+1.3%), +2,666 B gzip (+2.3%) |
| All JavaScript in the build | 13,765,379 B | 13,772,289 B | +6,910 B |
| `eval(` or `new Function(` in the build | 0 | 0 | 0 |

### Re-open (2026-12-06)

- `apps/web/vite.config.ts:19` still reads
  `plugins: [react(), tailwindcss(), rendererSecurityPlugin()]`.
- `.oxlintrc.json:26-32` still holds the seven React Compiler rules as errors.
- Drift: the `linting.md` paragraph the report cites at 166-172 is now at
  `docs/development/linting.md:175-181`, unchanged in content.
- Drift: no `package.json` depends on `babel-plugin-react-compiler`, as the
  report says, but compiled code is already in the bundle: `@xyflow/react`
  13.0.2 ships compiler output and depends on `react-compiler-runtime` 1.0.0
  (the 32 runtime references in the "off" build). `apps/desktop` already has
  `@babel/core` 8.1.3 and `@rolldown/plugin-babel` 0.3.1 as dev dependencies,
  for its source-hint emitter tests.

### Documentation lookup (2026-12-06)

The pinned versions are `@vitejs/plugin-react` 6.3.0 and `vite` 8.3.8. The
plugin's own README (in `apps/web/node_modules/@vitejs/plugin-react`, and the
same text from the plugin's repository through Context7) documents two routes:

- **Rust React Compiler**, `react({ compiler: { compilationMode: "annotation" } })`,
  through the optional peer `oxc-transform-react` (`>=0.152.0 <0.157.0`). The
  README marks it experimental; plugin-react turns Fast Refresh off for it
  (`refresh = command === "serve" && !opts.compiler` in its `dist/index.js`).
  Not measured here.
- **Babel React Compiler**, `babel({ presets: [reactCompilerPreset({ compilationMode: "annotation" })] })`
  from `@rolldown/plugin-babel`, with `babel-plugin-react-compiler` and
  `@babel/core` as peers. This is the stable compiler (1.0.0) and is what the
  experiment uses. `reactCompilerPreset` resolves the compiler from
  plugin-react's own directory, so with the packages outside the workspace the
  experiment builds the equivalent plugin list itself, including the
  `optimizeDeps.include: ["react/compiler-runtime"]` the preset adds.

### What the experiment compiles

`"use memo"` is added at transform time to `SharedNativeAgentController`
(`AgentNativeTab.controller.tsx`), `NativeChatShell` and `NativeComposeBar`;
the shipped sources carry no directive. The compiler's own log (recorded with
`ORKESTRATOR_REACT_COMPILER_EVENTS`):

- `NativeChatShell`: compiled, 183 memo slots in 48 blocks.
- `NativeComposeBar`: compiled, 73 memo slots in 18 blocks.
- `SharedNativeAgentController`: **not compiled**; the compiler leaves it as
  written (`panicThreshold: "none"`, the default) after 16 bail-outs:
  `try` with a `finally` clause at lines 2224, 2338, 2418, 2486, 2612, 2747,
  3202 and 3354; `throw` inside `try`/`catch` at 1421, 1537, 3205 and 3365;
  `try` without a `catch` at 1263, 1276 and 4420; and an update expression on
  a variable captured by a closure at 1443. These are compiler 1.0
  limitations, not rule violations: the lint rules pass on the file.
- Under `@babel/core` 8.1.3 (the version `apps/desktop` already has) the
  compiler 1.0.0 compiles nothing: every component whose props destructure
  with a default fails with "Expected object property value to be an LVal,
  got: AssignmentPattern". The experiment uses `@babel/core` 7.29.17.

So the "on" figures are what annotation mode buys on `NativeChatShell` and
`NativeComposeBar` alone. The sidebar captures are controls: none of the
three components is in the sidebar, and they are unchanged, which matches
Decision 2.

### Captures

The Profiler fixtures are the web suite's own, each reporting a
`[3002 capture]` line when the render probe is loaded:

1. **Streaming turn**: 2004's fixture
   (`AgentNativeTab.row-identity.test.tsx`, "a streaming turn keeps every
   settled derived row's object"): a Claude tab with nine settled rows and ten
   token batches on the live row. Commits are its `Profiler` around the tab.
2. **One environment field change with ten environments**: 1004's sidebar
   fixture (`HierarchicalSidebar.render-count.test.tsx`, `prState` of one of
   ten environments, in both sort modes), and, because none of the three
   components is in the sidebar, a native tab case added beside 1004's
   (`AgentNativeTab.render-count.test.tsx`, "a field the tab reads, among ten
   environments, renders the tab once": the tab's own `worktreePath`, with
   nine other environments in its project).
3. **Opening the sidebar's largest project**: new,
   `HierarchicalSidebar.render-count.test.tsx` "opening the largest project
   renders each of its rows once": a 40-environment project collapsed beside
   a 3-environment one, then expanded.

Component renders come from `scripts/react-compiler-experiment/render-probe-preload.ts`,
which installs the hook React DOM reports commits to (the one the DevTools
use) and counts every function, class, `forwardRef` and simple-memo
component whose render ran in the window, following only the subtrees React
reconciled. Under the compiler a compiled component still counts when it
runs; the children whose elements it kept do not. The figures above are from
the corrected comparison. The earlier streaming capture had one fewer commit
in each mode and showed the same savings of 110 component renders.

### Costs, method

The figures come from the corrected `run.ts --repeat 3` run on 2026-12-06,
while the host was also running aggregate validation. The harness alternates
mode order and always measures all three targets, even if a
bisect selector is set in the parent shell. Each dev sample starts a fresh
Vite process with a fresh dependency cache. Vite attempts a strict loopback
bind and retries collisions on a new port. Only the successful listen attempt
contributes to the median.

After the first transform of the three targets, the dev sample makes five
in-memory comment edits to the compose-bar source. The timer waits for the
compose-bar notification at the timestamp of that change and for Vite to
re-transform the requested module. Vite full reloads triggered by the
compose-bar edit have their own metric, which had zero samples in both modes
in this run. The measurement ends at the server transform and excludes
browser work.

Timed dev and production samples run with event logging disabled. The runner
does an untimed diagnostic build afterward and requires a compiler event for
each of the three targets. The build samples require a successful startup
closure measurement and sum gzip sizes for individually compressed chunks.
The startup closure stays the same size because the three components load on
demand. Its gzip size shifts with the chunk-name hashes.

### Behaviour and security

- With the opt-in unset, `vite build` with this branch's `vite.config.ts`
  produced output byte-identical to a build with `main`'s config (402 files,
  `diff -r`).
- The compiler's runtime is `react/compiler-runtime`, part of `react` and
  bundled like the rest of it: no `eval`, no `new Function`, no new source, so
  the renderer's Content Security Policy is unchanged.

### Behaviour differences (web and browser suites)

| Suite | Off (as committed) | On (annotation) |
| --- | --- | --- |
| Web suite (`apps/web` `test:workspace`, 4 workers) | passed (exit 0) | 16,430 passed, 10 skipped, 1 failed (16,441 tests in 1,175 files) |
| `mise run test:browser`, component suite | 2,051 passed, 166 skipped, 1 failed (flake 10016, passed alone) | 2,052 passed, 166 skipped |
| `mise run test:browser`, public-site suite | 20 passed (run on its own after the component suite's flake) | 20 passed |

The compiler's log confirms it ran in each "on" suite: `NativeChatShell` and
`NativeComposeBar` compiled and `SharedNativeAgentController` bailed out, in
every test worker and in the browser fixture's build.

Every behaviour difference found:

1. **`NativeChatShell.test.tsx`, "keeps the list's inputs across a render
   that changes nothing they show": fails with the compiler on**, on every
   run, in the whole suite and alone (85 passed, 1 failed for the shell and
   compose bar files). The test re-renders the shell with a new `composer` and
   `isAtBottom`, then requires `VirtualizedMessageList` to have received a new
   props object while `computeItemKey`, `renderMessage`, `emptyState` and
   `footer` keep their identity. Compiled, the shell's cached list element
   depends on none of the changed props, so the list does not render at all
   and the "new props object" precondition fails. The outcome the test exists
   for (no list work on such a render) is reached more strongly; the test
   would need its precondition changed if the compiler were enabled. It was
   not changed or loosened here.
2. No other test changes outcome. The browser component suite's one "off"
   failure is a recurrence of flake 10016 (`CompactRepositoryPopover.spec.ts:102`),
   recorded in that case file; it passed alone three times and passed in the
   "on" run.

Harness note: the first "on" web run used `retainLines` in the test preload
and failed three tests. One was diagnosed: Babel's `retainLines` moved
regenerated JSX onto other lines, so "Completed in 45s" rendered as
"Completed in45s" in `AgentNativeTab.parity.test.tsx`. The Vite build path
keeps the space (checked in the built chunk). The preload now uses inline
source maps instead; with it, two consecutive full runs failed only the
`NativeChatShell` test above. The third failure of that first run was not
identified, because its log is in the runner's private artifact directory,
which this item's ticket did not allow reading; it did not recur.

### How to repeat

The packages are deliberately not in the workspace or the lockfile:

```bash
mkdir -p output/react-compiler-experiment/deps && cd output/react-compiler-experiment/deps
echo '{"private":true}' > package.json
bun add babel-plugin-react-compiler@1.0.0 @babel/core@7.29.17 @rolldown/plugin-babel@0.3.1
cd ../../../apps/web
bun scripts/react-compiler-experiment/run.ts all --repeat 3   # captures and costs
```

- Dev server, build or the browser suite with the compiler:
  `ORKESTRATOR_REACT_COMPILER=annotation` in the environment
  (`apps/web/vite.config.ts` and `vite.fixture.config.ts` add the plugins only
  then; `ORKESTRATOR_REACT_COMPILER_DEPS` points at another install).
- Web tests with the compiler:
  `ORKESTRATOR_REACT_COMPILER=annotation bun test --preload ./scripts/react-compiler-experiment/compiler-preload.ts src`
  from `apps/web`; Bun does not run Vite plugins, so the preload applies the
  same Babel plugins to the three files.
- `ORKESTRATOR_REACT_COMPILER_ONLY=NativeChatShell` (comma-separated
  function names) compiles only some of the targets, to bisect a difference.
- `ORKESTRATOR_REACT_COMPILER_EVENTS=<file>` appends the compiler's
  success and bail-out events, with lines, as JSON.
- Landing it would instead be `bun add -d --cwd apps/web babel-plugin-react-compiler@1.0.0 @babel/core@^7.29.0 @rolldown/plugin-babel@0.3.1`,
  `"use memo"` in the source of the compiled components, and the plugin made
  unconditional.

## Work log

- 2026-12-06: Re-opened the sites, looked up the plugin's documented routes,
  added the opt-in experiment (off by default), the render probe, the capture
  reports in the three fixtures and the measurement driver. Recorded the
  captures and costs above. Decision 1 is left to the maintainer.
- 2026-12-07: The maintainer decided Decision 1 (keep lint-only, revisit
  after the native agent controller is split). Recorded it in Notes and
  Decisions, stated the rules as lint-only in `docs/development/linting.md`,
  closed the remaining boxes and set the item to done. No build, configuration
  or code file changed.
