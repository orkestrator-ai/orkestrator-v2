# Formatting and linting

Status: Living — formatter, linter and type checker configuration and rationale.

This guide holds the rules and their reasons; the root `AGENTS.md` names the
commands and points here.

Formatting is [`bun fmt`](https://bun.com/docs/format), built into the pinned
Bun runtime, and linting is [oxlint](https://oxc.rs) (`.oxlintrc.json`). Both
run over the whole repo in well under a second, so there is no turbo task and no
per-package config — always run them from the repo root. `mise run lint` then
makes a second, slower pass for the [rules that need types](#type-aware-rules).

`bun fmt` is configured by the `[fmt]` section of the root `bunfig.toml`,
which applies Prettier's defaults plus `printWidth = 100` and the ignore
patterns below. The repo used to keep an `.oxfmtrc.json`, which `bun fmt` read
in oxfmt-compatible mode; that file was removed on 2026-10-27 and the code
reformatted once in Prettier style (mostly union types that now fit on one
line). Do not reintroduce an `.oxfmtrc.json` or `.prettierrc`: either would
take precedence over `bunfig.toml` and change the output. `bun fmt --doctor`
shows which config it picked up.

Typechecking is [`bun check`](https://bun.com/docs/runtime/check), which reports
the same errors as `tsc` from TypeScript 7 and uses every core. Each package's
`typecheck` script runs `bun check -p <tsconfig>` per project, and `mise run
typecheck` runs those through turbo together with the root `tests/` and `e2e/`
projects (the `//#typecheck:root` task, the root manifest's only script), so
every check is cached. A package `build` that needs its types checked depends
on that package's cached `typecheck` task rather than running `bun check`
itself.
`bun check` never emits, so the `typescript` dev dependency stays only so editors
use the same TypeScript version (`bun -p process.versions.typescript`). A
`package.json` `check` script would shadow the type checker (`bun check` runs
the script), so packages name theirs `typecheck`.

```bash
mise run format         # rewrite files in place
mise run format:check   # verify only; what CI runs
mise run lint           # report; fails on errors, not warnings
mise run lint:fix       # apply the auto-fixable subset
mise run guards         # repository-wide guards, a few seconds
mise run check          # format:check && lint && guards && typecheck
```

The `CI` workflow (`.github/workflows/ci.yml`) runs `format:check` and `lint`
on every pull request, alongside the typecheck and test jobs. The lint step
uses `if: ${{ !cancelled() }}` so a formatting failure does not hide lint
output — one push reports both.

The repository-wide guards that need no build run in one fast stage,
`mise run guards` (`scripts/guards.ts`; testing guide, "Guards"): the source
guards below, the DOM absence scan, inheritance chains, test suite ownership,
the raw-console directive scan, the [retired to-do citation](#retired-to-do-citations)
scan, the [instruction file sizes](#instruction-file-sizes), the
[private machine names](machine-names.md#the-check), the
[theme colour names](#theme-colour-names), the
[rules for tests that search source files](testing-guide.md#change-test-rules), the patched-dependency
install check, and the flaky-test index, to-do index and
number-claim checks (`tests/unit/flaky-tests-index.test.ts`,
`tests/unit/todo-index.test.ts`, `tests/unit/number-claims.test.ts`). `mise run
test` runs that stage first, so review preparation hears about a broken guard
within seconds rather than after the long groups.
The DOM scan used to be in the slow tier, which no review runs, and seven
offenders merged on 2026-11-05 (to-do 7142, retired 2026-11-10). A scan
failure is fixed with `bun scripts/rewrite-bounded-dom-assertions.ts`.

The DOM scan is separate from the subprocess diagnostic canaries, which remain
in the slow tier. It reads the guard stage's listing, skips `node_modules`,
`dist` and `.git` directories and symbolic links, and parses only files that
contain `toBeNull` (about a third), since only those can offend. The original
aggregate timeout history remains open in flake case
[0043](../tests/flaky-tests/aggregate-validation-runs/0043-root-suite-5000-ms-timeout-cluster.md);
focused passes do not establish that the loaded-host flake is resolved.

## Backend ownership warnings

`mise run guards -- --only backend-ownership` prints advisory findings with a
path, line, category and review question. The normal guard stage includes this
scan. Warnings leave the exit status successful and need no baseline or waiver.
`mise run test` prints the guard stage's output, warnings included, at the
start of its detailed section even when the stage passes, and the CI lint job
prints them in its `Repository guards` step. Apply the
[review checklist](../architecture/backend-ownership.md#review-checklist)
to decide whether a match needs a change.

The scan parses production renderer modules and reports added lines since
the merge base with the pull request's target branch (`origin/$GITHUB_BASE_REF`,
when GitHub names one and it was fetched) or with `origin/main`, including
staged and working changes and new files. Without that history it compares
with the first parent: a pull request's CI checkout is its merge commit, whose
first parent is the target branch, so the lint job checks out two commits.
With no parent either, it reviews working changes alone and says so in a
warning, so an empty result is never mistaken for a clean review.

It looks for multiple writes in one function, callbacks that advance work on
timers (reported where a new timer starts, or on the added line of a workflow
call inside an existing timer), local operation locks, persistence of shared
state and locally computed domain policy. A write beside an existing one can
trigger a finding. A bare reducer or controller `dispatch` is presentation
state; a `dispatch` on a target that names a backend domain is not. Names are
clues only. Branches may be exclusive and indirect calls or renamed helpers may
escape detection. Keep presentation-only logic local. The parser and runner
cases are in `tests/unit/backend-ownership.test.ts`; the base selection and Git
diff handling run against real repositories in the slow-tier
`tests/unit/backend-ownership-git.test.ts`.

## Source guards

The source guards (`tests/source-guards/`, checked by the guard stage; their
fixtures are `tests/unit/source-guards.test.ts`) refuse new instances of the
causes behind most of the flakes fixed on 2026-11-06. The scan reads the test
sources under `tests/`, `apps/`, `bridges/`, `packages/`, `scripts/` and `e2e/`
that `git ls-files -co --exclude-standard` lists, once (test and spec files plus test-support
modules: files under `tests/` or `testing/` directories and names containing
`test-harness`, `test-support` or `fixture`), with the DOM scan's exclusions. A
cheap text prefilter decides which files oxc-parser parses, and each parsed file
is walked once for every guard that applies. The test-source guards are:

- **`sleep-before-negative-assertion`**: an awaited fixed sleep with a literal
  delay (`Bun.sleep(50)`, `sleep`, `delay`, `wait`, `pause`, a Promise-wrapped
  `setTimeout`, `page.waitForTimeout`, `act` around a sleep, or a helper whose
  body is one, defined locally or imported from a relative test-support module
  such as `*-test-support.ts`) followed in the same block, before any other await, by a
  negative or exact-count assertion (`.not.*`, `toBe(0)`, `toBe(false)`,
  `toHaveLength(0)`, `toEqual([])`, `toHaveBeenCalledTimes`, `toBeNull`,
  `toBeUndefined`, `toBeFalsy`). Use `installControlledTimeout` or await the
  event (testing guide, "Controlled time").
- **`sleep-before-positive-assertion`**: the same sleep followed, before any
  other await, only by synchronous assertions that something happened (any
  other `expect(...)` matcher). Such a test fails on a loaded host while the
  work is still running. A sleep that a negative assertion also follows is the
  negative guard's finding, so no sleep is counted twice; awaited assertions
  (Playwright's retrying `await expect(...)`, `.resolves`, `.rejects`) and
  assertions on an awaited read (`expect(await read())`) are not flagged,
  because they wait on something real. Drive the delay with `ManualClock`
  (`@orkestrator/protocol/testing/manual-clock`) or `installControlledTimeout`,
  or await the event.
- **`released-port-rebind`**: a helper that binds port 0, reads the port and
  closes the server before the port is used or returned, and any call to a
  free-port helper by name (`getFreePort`, `reserveFreePort`,
  `reserveLoopbackPorts`, the `get-port` package and the like). Bind port 0 in
  the component itself and read the bound port back, keep the server bound, take
  a claimed port from `freeLoopbackPort`, or retry with `retryOnAddressInUse`
  (both in `@orkestrator/protocol/testing/ports`).
- **`small-fake-pid`**: a pid below Linux's `pid_max` (4 194 304, 0 and 1
  included) given to a fake child process: a `*Child*`/`*Process*` constructor,
  a `pid` field in a `*Child*`/`*Process*`/`Fake*` class, or an object with
  child-process members (`kill`, `stdin`, `stdout`, `on`, `exitCode`, …). Use
  `fakePid(n)` from `@orkestrator/protocol/testing/fake-pids`. Pids that are
  only data (process tables, log fields, arguments to injected functions) are
  not flagged.

Some guards read production sources instead of tests (`SourceGuard.productionRoots`;
the walk is `listProductionSources`, which skips test files and test-support
modules). They hold the node-scope boundaries of the unified federation work and
are described in [Transports only through a scope](#transports-only-through-a-scope):
`window-orkestrator-direct`, `direct-transport-import`,
`lib-backend-command-default` and `workspace-command-bound-call`. Other
production guards cover renderer subscriptions and Electron listeners:

- **`whole-portal-state`**: runtime imports of `useFederation` and imports
  or re-exports of the entire `FederationProvider` module. Use
  `useFederationScope` and read the needed portal slice through a selector
  (`usePortalSelfId`, `usePortalNode`, `usePortalNodes`, `usePortalState`).
  The baseline is zero: item 2010 moved the last consumers and removed the
  whole-state `useFederation()` hook.

- **`raw-webrequest-listener`**: a `webRequest.on*(...)` call in
  `apps/desktop/electron` whose listener is not wrapped in `answering` or
  `observing` (`apps/desktop/electron/webrequest-listener.ts`), or `null`. A
  listener that throws before calling Electron's callback leaves its request
  unanswered and gives main an uncaught exception (flake 0622); the wrappers
  always answer, with the listener's fail-closed response
  ([renderer-security.md](../architecture/renderer-security.md#webrequest-listeners)).
  The baseline is zero.

Existing offenders are tolerated by a ratchet, not fixed in bulk:
`tests/source-guards/baseline.json` holds a count per guard and file. The guard stage
fails on a file absent from the baseline that has findings and on a file whose
count rises, printing each finding's `file:line` and the guard's advice. It also
fails when an entry is above the file's real count (or names a file that no
longer offends), so a baseline entry only ever goes down. Regenerate it with
`bun tests/source-guards/update-baseline.ts`, whose output is sorted and stable,
after fixing offenders, and never to admit a new one; a rewrite that only moves
an existing offender between files is the one reason an entry may appear. The
whole check takes about two seconds on an idle host.

When you change one guard's findings, regenerate only that guard:
`bun tests/source-guards/update-baseline.ts --guard <id>` (repeatable). It
rescans the named guards and keeps every other guard's committed entries byte
for byte, so it cannot also absorb another guard's new findings elsewhere in
the tree. Check the diff of `baseline.json` touches only that guard's section.

## What is excluded, and why

`bridges/codex-bridge/src/app-server/generated/**` is excluded from both the
formatter and the linter. It is a lockfile: `mise run verify:codex:protocol`
regenerates it and compares byte-for-byte, so reformatting it would fail that
check against a generator this repo does not control. `test-fixtures/**` is excluded from linting because those
files deliberately contain failing and malformed code.

Markdown and `docs/**` are excluded from `bun fmt`. The prose in this repo is
hand-wrapped and several documents are read as much as they are rendered;
reflowing them would produce churn with no reader benefit.

## Severity policy

`correctness` is the only enabled category, and it is an error — a failing lint
is a real defect, not a style opinion. The one exception is `no-unused-vars`,
which is a **warning**: the repo carries ~3,150 pre-existing unused imports and
declarations, and removing them is judgement work rather than a mechanical fix.
Clean them up opportunistically in files you are already touching. Do not
silence the rule, and do not raise it to `error` until the backlog is actually
gone.

The React Compiler rules oxlint 1.79 moved into `correctness` are errors like
the rest of the category: `react/refs`, `react/set-state-in-effect`,
`react/immutability`, `react/preserve-manual-memoization`, `react/globals`,
`react/purity` and `react/use-memo`. They were warnings from the oxlint 1.88
adoption (2026-10-13, 337 findings in 129 files, almost all `apps/web`) until
the backlog reached zero on 2026-10-25 (317 findings in 114 files at the
time), when all seven went back to `error`. The usual fixes:

- Reset state on a prop or key change during render (keep the previous key in
  state and compare), not in an effect.
- Write "latest value" refs in `useLayoutEffect`, or use `useEffectEvent`;
  never read or write `ref.current` during render.
- Read clocks through `useSyncExternalStore` or a `useState` initialiser, not
  `Date.now()` in render.
- In a loader an effect calls, set state only after the request settles; a
  click handler that wants an immediate loading state sets it itself.

Thirteen sites (2026-10-25) keep a disable directive for these rules, each
with its reason above it. Twelve are `react/set-state-in-effect` where the
state change has to happen in the same effect as a side effect (a native
cancel, a flush before unmount, a tab opened in the parent) or must follow a
commit (the design canvas restores its saved view only after the first
default-view commit has marked the visible frames live, and a native tab
starts restoring a reader's place only once a commit shows their part
dropped, `useRestorePlaceAfterHistoryDrop`).

These seven rules are **lint-only**. The linter enforces them as errors, and
the default web build uses `react()`, `tailwindcss()` and the renderer
security plugin with React Compiler off for Orkestrator's application sources.
The maintainer decided on 2026-12-07 to keep this setup because the rules catch
refs read or written during render, state set in effects, impure renders and
mutated props. The measurement behind the decision is in
efficiency item 3002's Notes
(`git show 57152c1e1:plans/efficiency/3002-react-compiler-decision.md`): in annotation mode on the native chat shell and compose bar the
compiler reduced component renders on the transcript paths by 3–4% with the
same commit count. Production builds took 20% longer, hot updates to
`NativeComposeBar.tsx` took 66% longer, and the first transform of the three
target modules (`AgentNativeTab.controller.tsx`, `NativeChatShell.tsx` and
`NativeComposeBar.tsx`) took 81% longer. The controller hit constructs
unsupported by React Compiler 1.0 and was skipped.

The experiment stays in the tree, off by default. Setting
`ORKESTRATOR_REACT_COMPILER=annotation` makes `apps/web`'s Vite configs add
the compiler for the measured components; the item's "How to repeat" section
lists the packages to install outside the workspace, the web-test preload and
the driver (`bun scripts/react-compiler-experiment/run.ts all --repeat 3`,
from `apps/web`). Revisit the decision after the native agent controller is split into smaller components,
since it is the component that would gain most and the compiler cannot
compile it as written; repeat the measurement then rather than reusing these
figures.

The `jsx-a11y` plugin is not enabled. Its interaction rules reported 58
findings that are real accessibility gaps, but fixing them means adding keyboard
handlers, roles and focus targets to live UI — behaviour changes that belong in
their own reviewed change, not in a lint rollout. Turning the plugin back on is
a deliberate decision with that work attached, not a config tidy-up.

`no-control-regex` is off. Orkestrator strips ANSI escapes and control
characters as a matter of course — terminal output, tmux capture, transcript
sanitising — so a control character in a regex here is the intent rather than
the typo the rule is looking for.

Warnings never fail the build, so `mise run lint` exiting `0` means zero errors,
not zero findings. Read the output.

## Type-aware rules

`mise run lint` runs oxlint a second time with `.oxlintrc.types.json`, which
turns on `options.typeAware`. That pass loads the TypeScript projects through
`oxlint-tsgolint` (about 20 seconds on a busy host), so the fast syntax pass
stays in `.oxlintrc.json`; the raw-console and module-boundary tests also copy
that file and must not need types. Two rules are on, both errors, over
production code only (tests, fixtures, scripts and live probes are ignored):

- `typescript/no-floating-promises`: a promise nobody awaits or catches. An
  unhandled rejection ends the backend or a bridge, so each one is a decision:
  `await` it, `return` it, add `.catch`, or write `void` when the function
  handles its own errors. Read the function before writing `void`.
- `typescript/no-misused-promises` with `checksVoidReturn: false`: a promise
  used as a condition, which is always true. Compare with `null` or
  `undefined` when the question is whether the promise exists.
  `checksVoidReturn` is off because async event handlers are normal in React.

Tried on 2026-12-22 and left off: `typescript/await-thenable` (20 findings,
almost all `Promise.all` over a mix of promises and values) and
`typescript/switch-exhaustiveness-check` (6 findings, every one a deliberate
fall-through).

Keep `oxlint-tsgolint` inside the peer range of the pinned `oxlint`.

## Raw `console`

`no-restricted-globals` refuses `console`, used directly or passed as a value, so
new code goes through the [shared logger](../architecture/logging.md). The
migration is finished: every application path is covered, and one permanent
override in `.oxlintrc.json` turns the rule off only for code whose console is its
product or which wraps the console. That is tests, scripts (including a bridge's
`scripts/` and `*.live-probe.ts` files, and the backend's, desktop's and renderer's
`scripts/`), the CLI, `docker/`, the logger itself, the application log writer, the
fatal rejection guard (serialized into workers, so it imports nothing), the
backend's `bounded-console.ts`, the renderer's bug-report recorder, which wraps
`console.error`, and `desktop-startup-marker.ts`, which writes the startup markers
the desktop matches exactly. `tests/unit/raw-console.test.ts` pins that list and
the lint ignore patterns, and checks that lint refuses console in each
application tree. Lint itself catches every console call; the guard stage adds
only what lint cannot see, a directive disabling `no-restricted-globals`
(including blanket disables), and checks that the rule still reaches every
application tree.
Adding to the list needs the same case as these.

## Retired to-do citations

A to-do file is deleted when its last task is done
([Maintaining the folders](../README.md#maintaining-the-folders)), so a code
comment that still cites `to-do NNNN` sends the reader to nothing. The guard
stage's `retired-todo-citations` check (`tests/source-guards/retired-todo-citations.ts`,
fixtures in `tests/unit/retired-todo-citations.test.ts`) scans TypeScript,
JavaScript, Swift, shell (including Zsh), YAML, TOML, Perl, Python, CSS, HTML,
SVG and Dockerfiles outside `docs/` and `plans/`, excluding generated code,
fixtures and build output listed in the module. It refuses a
`to-do NNNN`, `todo NNNN` or `to-dos NNNN` citation (any case) whose number has
no file under `docs/todo/`, unless the word `retired` sits right beside it.
Deleted files still listed by Git do not count as live to-dos. In plural lists
such as `to-dos 1234, 2345 and 3456`, each number is checked; commas, `and` and
`or` separate numbers, and a nearby retirement marker applies to the whole list.
When a change retires a to-do, repoint its citations in the same change: name
the pull request that did the work (`#2149`; `git log -S '<citation>'` over the
source trees finds the commit that wrote it), or mark it
`to-do NNNN (retired)` when no pull request fits, such as when only a docs
change ever cited it. Numbers that are data rather than citations (a fixture's
sample text) go in the module's `DATA_FILES` list with their reason. The check
reads only the `to-do` forms: a bare `(NNNN)` or `NNNN task N` cannot be told
apart from a flaky-test case or a report part number, so those are repointed by
hand.

## Instruction file sizes

The `instruction-file-size` guard (`tests/source-guards/instruction-file-size.ts`)
fails when an `AGENTS.md` or `CLAUDE.md` is larger than its limit, and names the
file, its size and its limit:

| File | Limit |
| --- | --- |
| Root `AGENTS.md` | 32 KiB (32,768 bytes), fixed. Codex reads no more than that by default. |
| An area file listed in `tests/source-guards/instruction-file-limits.json` | Its recorded ceiling, which only goes down |
| Any other instruction file | 32 KiB |

An instruction file must be a regular file. The guard does not follow symbolic
links, so it reports one instead of leaving it unchecked; to share another
file's rules, write a file that imports it (`@AGENTS.md`), as each `CLAUDE.md`
does.

The root file was split into area files once and grew back to 142 KB in three
months, mostly as second copies of area rules that then went out of date. So a
rule goes where the root table points, in one copy, and the root holds only what
applies everywhere.

When a listed file is full, shorten it, move detail to a guide under `docs/`, or
split the area. After it shrinks, the guard also fails until its ceiling
follows: run `bun tests/source-guards/instruction-file-size.ts`, which lowers
ceilings and never raises one. Raising a ceiling takes a hand edit of the JSON
file; say why in the pull request. After merging a branch that changed the same
file, rerun the guard: both sides' rules must fit.

## Theme colour names

Tailwind writes no CSS for a class it does not know and reports nothing, so
`text-warning` without a `--color-warning` in the theme leaves the text in its
ordinary colour. The guard stage's `theme-color-names` check
(`tests/source-guards/theme-color-names.ts`, fixtures in
`tests/unit/theme-color-names.test.ts`) loads `apps/web/src/index.css` into the
Tailwind version `apps/web` installs and asks it about every string in the
production sources of `apps/web` and `apps/web-public` that has the form of a
colour class (`text-`, `bg-`, `border-`, `ring-`, `fill-` and the like). It also
refuses `var(--color-x)` and `text-(--color-x)` when nothing declares
`--color-x`. There is no baseline.

- A word that only looks like a class, such as the state name `text-range`, goes
  in the module's `NOT_CLASSES`.
- `from-`, `via-` and `to-` start ordinary words too. A gradient stop is checked
  beside a gradient class, and in any string without prose, so
  `wash: "from-sky-500/10"` is checked and "start from-scratch" is not.
- A name built from parts (`` `text-${tone}` ``) is not checked. Tailwind cannot
  generate it either, so write class names whole.
- The check uses `__unstable__loadDesignSystem`, which Tailwind may change in any
  release. It fails, rather than passing everything, when that stops working.

## Module boundaries

Three rules outside `correctness` are errors because they hold an
architectural line the type checker cannot see. Each was at zero, or had an
explicit allowlist, when it was turned on (2026-10-14), so a finding is always
new.

- **`import/no-cycle`.** No runtime import cycles anywhere. Type-only imports
  are exempt (the rule's `ignoreTypes` default), because they are erased before
  anything runs. A cycle through value imports makes module evaluation order
  load-bearing: a binding read during initialisation can still be in its
  temporal dead zone. Break one by moving the shared piece into a module both
  sides import. Two components that render each other belong in one module.
- **`no-restricted-imports`.** It enforces where code may run:
  - The renderer (`apps/web/src`, `apps/web-public/src`) runs in a browser. It
    may not import `node:*` or `bun:*`, or import values from
    `@orkestrator/protocol/node/*`. Types from those modules are fine.
  - Components reach the backend through the typed clients in `lib/`
    (`lib/backend`, `lib/design-client`, …), never through the raw
    `@/lib/native/backend` command transport.
  - Top-level `packages/protocol/src/*.ts` modules are shared with the
    renderer. Code that needs Node or Bun lives in `src/node/` and is exported
    as `@orkestrator/protocol/node/*`. A top-level module may import only types
    from there. Fixtures and fakes live in `src/testing/`
    (`@orkestrator/protocol/testing/*`), and only tests may import them, with
    `scripts/loopback-network.ts`, which exists to run test suites.
  - Backend domain folders under `apps/backend/src/core/` (`design/`,
    `nodes/`, `file-transfers/`, `change-tracking/`, `transcript-artifacts/`, `scheduled-jobs/`,
    `mcp-management/`, `public-api/`, `http-bridge/`, `web-annotations/`,
    `permission-rules/`, `self-improvement/`, `opencode2/`, `control-mcp/`,
    `plan-usage/`, `features/`, `previews/`, `worktrees/`, `git/`, `coordinator/`,
    `agent-accounts/`, `workflows/`, `review/`, `build-pipeline/`,
    `native-agent/`, `recurring/`, `tmux/`, `terminals/`, `containers/`,
    `environments/`, `storage/`, `commands/`, `capabilities/`, `credentials/`,
    `push/`, `rich-interactions/`, `graph/`, `linear/`,
    `host-model-catalog/`) are
    reached only
    through their
    `index.ts`, which re-exports by name (never `export *`); how a folder is laid out and how its exceptions are found is in [`backend-domain-folders.md`](backend-domain-folders.md). A new domain folder starts with an `index.ts`
    and a pattern in both the `apps/backend/src/**` and the `tests/unit/**`
    overrides. Where routing a leaf module through `index.ts` would close a
    runtime import cycle (the storage layer importing a domain's store layout,
    for example, `web-annotations/store-layout.ts`, or `workflows/result-final-text.ts`,
    whose one importer the result contracts reach, or
    `recurring/work-metrics.ts`, which `native-session-invalidation-metrics.ts`
    imports and `recurring/diagnostics.ts` reaches, or
    `review/validation-prompts.ts` and `review/consolidation-scope.ts`, which
    `build-pipeline/prompts.ts` imports and `review/multi-review-prompts.ts`
    reaches), or would pull in the graph that the leaf module exists to keep
    out (`plan-usage/cache.ts`, which the bridge provider imports without the
    plan reader's credential modules), name that file as an exception in the
    `apps/backend/src/**` pattern and say so in the `index.ts` header. Where
    re-exporting a module from `index.ts` would itself close a cycle for the
    folder's other importers (`opencode2/container-server-lifecycle.ts`,
    `host-database-server.ts` and `provider-login.ts`, which reach the command
    layer, `worktrees/removal-reads.ts`, which reaches change tracking,
    seven `git/` modules such as `git/pr-monitor-runtime.ts`, which reaches
    the PR monitor commands, and eleven `coordinator/` modules such as
    `coordinator/fork-worker.ts`, the command handlers the command registry
    installs, four `agent-accounts/` modules such as
    `agent-accounts/accounts.ts`, which reaches the command layer, and six
    `review/` modules such as `review/service.ts` and `review/fanout.ts`,
    which reach the graph runtime and the workflow result contracts, and
    seven `build-pipeline/` modules such as `build-pipeline/service.ts` and
    `build-pipeline/provider.ts`, which reach the storage layer, the agent
    tools and the review prompts that import the modules re-exported there),
    leave it out of `index.ts` and name it as an exception.

    The `native-agent/` boundary has eight exceptions for runtime cycles.
    All eight reach the storage layer, the HTTP bridge provider, OpenCode 2's
    coordinator and transcript snapshot, graph run launch, or workflow
    transcript artifacts. Those callers use modules re-exported by
    `native-agent/index.ts`.

    - `native-agent/service.ts`, `native-agent/service-shared.ts`,
      `native-agent/provider.ts`, `native-agent/suborks.ts` and
      `native-agent/goal-verifier.ts` would close cycles through those callers.
    - `native-agent/goal-check.ts`, `native-agent/job-pipeline-resolve.ts` and
      `native-agent/job-tab-reuse.ts` would also close a cycle through the
      public API's session goal actions, which import `goal-service.ts` through
      `native-agent/index.ts`.

    The `tmux/` boundary has no exception in either override.
    `tmux/index.ts` re-exports every module its production importers use,
    `tmux/runtime.ts` for `backend-runtime.ts` and `tmux/commands.ts` for the
    command registry included, and no cycle results. The tests and scripts
    that use other tmux internals are outside both overrides, and no
    `tests/unit` test imports the domain.

    The `nodes/` boundary has no exception in either override. Its
    `apps/backend/src/**` pattern skips
    `@orkestrator/protocol/contract/domains/nodes/*`, the protocol's nodes
    contract folder, which is not the backend domain: the backend imports
    `diagnostics-bounds.ts` from there by path, because the contract's
    `index.ts`, which the renderer loads at startup, leaves it out.

    `capabilities/` (whose pattern covers `provider-adapters/` too) and
    `linear/` have two exceptions each, for one importer whose route
    through `index.ts` would close a runtime cycle: `portable-inputs.ts`
    imports `capabilities/native-ownership.ts` and `capabilities/security.ts`,
    and `capabilities/index.ts` reaches `portable-inputs.ts` again at runtime;
    `agent-tools.ts` imports `linear/files-tool.ts` and
    `linear/files-authorization.ts`, because the Linear file service reaches
    the agent tools server again. `credentials/`, `push/` and
    `rich-interactions/` have none.

    The `graph/` boundary has six exceptions, for eight importers that the
    graph runtime reaches again at runtime (through the storage layer, the
    coordinator, the capability registry and the Multi Review graph
    projection), so routing them through `graph/index.ts` would close a
    cycle: `storage/graph-runs.ts` imports `graph/run-errors.ts`,
    `storage/graph-vocabulary-upgrade.ts` imports `graph/agent-state.ts`,
    `coordinator/status-wakes.ts` imports `graph/run-coordinator-status.ts`,
    `coordinator/graph-actions.ts` imports `graph/run-launch.ts`,
    `capabilities/index.ts`, `capabilities/manifest-signing.ts` and
    `capabilities/registry.ts` import `graph/template-signing.ts`, and
    `review/graph-projection.ts` imports `graph/agent-builtins.ts` and
    `graph/agent-state.ts`. `run-errors.ts` and `run-launch.ts` are still
    re-exported from `graph/index.ts` for their other importers. Its
    `tests/unit/**` pattern has no exception.

    The `host-model-catalog/` boundary has two exceptions, both for
    `local-server-runtime.ts`, which imports `host-model-catalog/seeds.ts` and
    `host-model-catalog/pi-probes.ts` directly: `host-model-catalog/index.ts`
    reaches the bridge launchers (`commands/servers.ts`), which import
    `local-server-runtime.ts` again at runtime. Both are leaves with no
    backend imports and have no other importer outside the folder, so
    `index.ts` does not re-export them. Its `tests/unit/**` pattern has no
    exception.

    The `terminals/` boundary has no exception in either override either.
    `terminals/index.ts` re-exports every module its production importers
    use, `terminals/runtime.ts` for `backend-runtime.ts` and
    `terminals/history.ts` for the terminal command registry included, and no
    cycle results. The tests, `apps/backend/tests` files and scripts that use
    other terminal internals are outside both overrides, and no `tests/unit`
    test imports the domain. Its `apps/backend/src/**` pattern also skips
    `@orkestrator/protocol/contract/domains/terminals/*`, the protocol's
    terminals contract folder, which is not the backend domain. The
    progress-sampling and transcript media-pin modules that shared its old
    `transcript-*` prefix moved into `native-agent/` instead and are
    re-exported from `native-agent/index.ts`, with no new exception.

    The `containers/` boundary has seventeen exceptions for runtime cycles,
    none of them re-exported by `containers/index.ts`. The domain depends on
    root files that import `containers/index.ts` for its other modules, so
    each of the seventeen reaches one of them at runtime:
    `egress-gateway.ts` (`containers/lifecycle-service.ts`,
    `replacement.ts` and `cleanup-inventory.ts`, and through them
    `network.ts`, `resources.ts` and `cleanup-preview.ts`), the command layer
    (`bridge-credential.ts` and `apt-packages.ts` through
    `commands/container-exec.ts`, `claude-login-keeper.ts` and
    `github-credential.ts` through `commands/files.ts`,
    `lifecycle-events.ts` through `commands/environment.ts`,
    `project-seed-files.ts` through `commands/project-files.ts`),
    `claude-state-signal.ts` (`credential-mode.ts`,
    `worktree-signal-install.ts`), `portable-input-status.ts`
    (`login-file-watcher.ts`, `sign-in-guidance.ts`), and `git/`
    (`git-fetch.ts`, through `worktrees/index.ts`). Keeping those root files
    deep instead does not shrink the set, because each imports several other
    container modules. The files outside the folder that re-export container symbols
    (`egress-gateway.ts`, `commands/servers.ts`, and `commands/helpers.ts`,
    which lists `containers/scripts.ts`'s exports by name rather than with
    `export *`) do it through `containers/index.ts`. Its `tests/unit/**`
    pattern has two exceptions, `containers/network.ts` (for
    `firewall-refresh.test.ts`) and `containers/replacement.ts` (for the two
    `migrate-copy*.test.ts` files).

    The `environments/` boundary has five exceptions for runtime cycles, none
    of them re-exported by `environments/index.ts`. `environments/cleanup.ts`,
    `cleanup-reconciler.ts`, `delete.ts` and `move.ts` import
    `commands/environment.ts`, which takes `environments/isolation.ts` and
    `start-remedy.ts` from `environments/index.ts`, and
    `environments/process-usage.ts` imports `local-server-reaper.ts`, which
    reaches `tmux/session-manager.ts` (an `environments/index.ts` importer)
    through `tmux/index.ts`. Their importers (`index.ts`, `disk-usage.ts`,
    `commands/servers.ts`, `commands/registry-environments.ts`,
    `commands/registry-system.ts` and `containers/cleanup-legacy-runtimes.ts`)
    import them directly. `commands/helpers.ts` re-exports
    `environments/operations.ts`'s exports by name through
    `environments/index.ts` rather than with `export *`. Its `tests/unit/**`
    pattern has no exceptions, and its `apps/backend/src/**` pattern also
    skips `@orkestrator/protocol/contract/domains/environments/*`, the
    protocol's environments contract folder, which is not the backend domain.

    The `storage/` boundary has three exceptions for runtime cycles.
    `storage/service.ts` (the `StorageService` facade) reaches every
    repository, `storage/stores.ts` (`openBackendDatabase`) imports each
    domain's store layout and migration, and `storage/coordinators.ts`
    (`coordinatorAttachmentsRoot`) imports `coordinator/index.ts`; each
    reaches modules that import `storage/index.ts`. Unlike the other
    boundaries, `storage/index.ts` still re-exports their types with
    `export type`, which adds no runtime edge, so the many type-only
    importers of `StorageService` go through `index.ts` and only the code
    that constructs a `StorageService` (`index.ts`, `control-mcp/server.ts`)
    or calls the other two values imports the module directly. Because
    `storage/index.ts` does not reach the repositories, three repositories
    take a domain's module through its `index.ts` without a cycle:
    `storage/nodes.ts` (`nodes/index.ts`), `storage/scheduled-jobs.ts`
    (`scheduled-jobs/index.ts`) and `storage/public-operations.ts`
    (`public-api/index.ts`). The store registry's imports of
    `change-tracking/ledger-schema.ts`, `transcript-artifacts/store-layout.ts`,
    `web-annotations/store-layout.ts` and `scheduled-jobs/layout.ts`, and
    `storage/public-operation-rows.ts`'s import of
    `public-api/operation-ledger.ts`, still close cycles and stay
    exceptions of those domains. Its `tests/unit/**` pattern has three
    exceptions: `storage/service.ts`, `storage/stores.ts` and
    `storage/test-support.ts`.

    The `commands/` boundary has twenty-one exceptions for runtime cycles. Most
    domains import `commands/index.ts` for a leaf (`dockerExec`,
    `conciseError`, the `CommandContext` type, …), so `index.ts` re-exports
    only modules that reach none of its importers: it does not re-export the
    registry (`commands/registry.ts`, which the composition root imports
    directly), the seven registry files whose helpers other domains call
    (`registry-coordinator.ts`, `registry-coordinator-nodes.ts`,
    `registry-docker.ts`, `registry-mcp.ts`, `registry-projects.ts`,
    `registry-self-improvement.ts`, `registry-user-commands.ts`), the two
    modules the composition root starts (`project-move-journal.ts`,
    `home-status-sender.ts`), or the twelve handler modules that reach the container, environment, server and
    review layers (`agent-support.ts`, `containers.ts`, `environment.ts`,
    `environment-fork.ts`, `files.ts`, `local-server-lifecycle.ts`, `merge-checks.ts`,
    `pr-monitor.ts`, `pr-monitor-batch.ts`, `projects.ts`, `review.ts`,
    `servers.ts`). Like `storage/index.ts`, it still re-exports their types
    with `export type`. `commands/helpers.ts`, the re-export list the handler
    modules share, is internal: callers outside the folder import a symbol
    from `commands/index.ts` or from the domain that defines it. Its
    `tests/unit/**` pattern has two exceptions: `commands/registry.ts` and
    `commands/testing.ts`. Its `apps/backend/src/**` pattern
    `**/commands/*` matches no other import path: `tmux/commands.ts` and the
    protocol's `contract/domains/*/commands.ts` are files, not folders.

    Name an exception for a domain's test support when an entrypoint outside
    the test globs imports it. The `preview-*-harness.ts` entrypoints import
    `previews/test-support.ts`, `public-api/test-provider.ts` imports
    `native-agent/service-test-collaborators.ts`, and
    `review/fanout-interleaving-support.ts` (test support whose name the
    `*test-support*` glob does not match) imports `recurring/test-support.ts`.

    The `tests/unit/**` patterns admit only `index.ts` and named exceptions.
    Add an internal module as an exception in that override when a `tests/unit`
    test needs it and no production importer outside the folder uses it.
    The exceptions include `review/validation-prompts.ts`,
    `build-pipeline/handoff.ts` and `build-pipeline/service-helpers.ts` (for
    `user-prompt-display-contract.test.ts`),
    `native-agent/service-projection-test-support.ts` (for
    `native-agent-deferred-normalization.test.ts` and
    `components/UsageLimitResumeIntegration.test.tsx`), and
    `containers/network.ts` and `containers/replacement.ts` (for
    `firewall-refresh.test.ts` and the `migrate-copy*.test.ts` files, whose
    modules `containers/index.ts` cannot re-export), and
    `storage/service.ts`, `storage/stores.ts` and `storage/test-support.ts`
    (for the tests that construct a `StorageService`, open the database or
    seed stores), and `commands/registry.ts` and `commands/testing.ts` (for
    the tests that build a command registry or read `__testing`). Write those specifiers
    with the `.js` extension: the exceptions name `.js` paths, so an
    extensionless specifier is reported.

  Test files, harnesses and fixtures are exempt from this rule (see the test
  globs in `.oxlintrc.json`).
- **`import/no-mutable-exports`.** No new `export let`. An exported mutable
  binding is shared state that any importer can observe changing, and it is
  usually paired with a setter that exists only for tests. Prefer state owned
  by an object or closure, with an explicit accessor. The modules that already
  export mutable bindings are listed in the last `.oxlintrc.json` override. That
  list is a burn-down list, so remove a file from it once it no longer needs
  the exemption, and never add one.

The overrides for `no-restricted-imports` replace one another rather than
merging, so the components override repeats the renderer patterns. Keep the two
in step when you edit either.

## Transports only through a scope

Renderer code reaches a backend through a node scope (report §7.6, plan items
2010 and 2012): `useNodeScope()` and `scope.client.invokeRaw`/`listenRaw` in a
component, a scoped store or service that holds its scope, a `NodeScope` or
`NodeClient` parameter in plain code, or a typed client in `lib/backend`
(which runs on the command scope until plan item 3002 gives it a client
parameter). Only `lib/node-scope/**`, which builds the clients, may hold a
transport directly. Three checks hold the line; oxlint's built-in rules cannot
count per file, so two of them are source guards (above) with a shrink-only
baseline:

- **`window-orkestrator-direct`** (source guard). Every read of the host global
  (`window.orkestrator`, also through `globalThis`/`self`, computed or
  destructured) in `apps/web/src` outside `lib/node-scope/**` and `src/test/**`.
  The baseline lists what is left: window-shell calls (clipboard, window,
  process, shell) and desktop-only APIs. Its transport members (`invoke`,
  `listen`, `eventStreamReady`, `eventStreamConnection`, `node`, `nodes`) have
  no baseline at all: `tests/unit/source-guards.test.ts` asserts no renderer
  file reads one.
- **`direct-transport-import`** (source guard). Each value import, re-export
  or `import()` of a transport module in `apps/web/src`, counted per file:
  `@/lib/native/backend` (`invoke`), `@/lib/native/events` (`listen`),
  `@/lib/native/authoritative-events` (`listenAuthoritative`) and
  `@/lib/native/node-transport` (`createNodeTransport`). The guard resolves
  the `@/` alias and relative paths, so `../native/events` counts too.
  Type-only imports reach nothing and are not counted. Exempt: `lib/node-scope/**`
  (the scopes and their clients), `lib/backend/**` (the typed command clients),
  `lib/native/**` (the adapter layer that defines the transports and builds them
  on one another) and `src/test/**`. The 2026-11-07 baseline is 45 imports in
  40 files.
- **Whole-directory bans** (`no-restricted-imports`). Directories with no
  importer at all may not gain one: `components/chat`, `components/native-agent`,
  `components/pane-layout`, `components/projects`, `components/sidebar` and
  `contexts`, besides the federation directories' older and wider ban
  (`lib/federation`, `components/federation`). The override repeats the
  renderer's base patterns, because overrides replace one another. Add a
  directory to it once its last importer is gone; type-only imports stay
  allowed (`allowTypeImports`), as in the guard.

- **Per-node stores have no statics** (plan item 3018, which retired plan item
  3001's `scoped-store-shim` source guard). A per-node store's hook
  (`scopedStoreHook(def)`) carries no `getState`/`setState`/`subscribe`, so
  the types forbid a call that does not name its node, and the hook throws
  outside a `NodeScopeProvider` in development and tests. The store registry
  test (`tests/unit/source-guards.test.ts`, `tests/source-guards/window-stores.ts`)
  fails on a module in `apps/web/src/stores` that is neither a scoped store
  nor a listed window store. The recipe is [node-scopes.md](node-scopes.md).

- **`lib-backend-command-default`** (source guard, plan item 3002). Uses of a
  `lib/backend` named export in an `apps/web/src` production module that
  defines a scoped store, service or slot (`defineScopedStore`,
  `defineScopedService`, `defineScopedSlot`). Every `lib/backend/<x>.ts`
  exports `createXApi(client)`, and its named exports are that factory over
  the window's command scope, so a named export in per-node code reaches the
  command node whichever node the code serves. The guard counts per
  `lib/backend` file and per module (`[file] module`), reads the shim names
  from the `lib/backend` sources, and follows imports through `@/lib/backend`
  and other re-exports. Regenerate with `--guard lib-backend-command-default`.

- **`workspace-command-bound-call`** (source guard, plan item 4007). Uses of
  a command-bound export in a module of a node's workspace: the value-import
  graph from `WorkspaceContent`, `NodeWorkspaceLayout` and `OpenFileDialog`
  (static imports, re-exports and `import()`; type-only
  imports are not followed). An in-tree leaf renders these modules under its
  own node scope, so a `lib/backend` named export there, or another module's
  export bound to `commandBackendClient`/`portalBackendClient` (the Claude
  tmux client's shim), sends the leaf's command to the command node. Counted
  per subject and module (`[subject] file`). Not followed: `lib/backend/**`,
  `lib/node-scope/**`, `src/test/**`, test sources and the window-level
  modules in `WORKSPACE_EXEMPT_MODULES`; `WORKSPACE_WINDOW_LEVEL_EXPORTS`
  lists the exports that are the window's wherever they are called
  (`openInBrowser`), each with its reason. The baseline is zero. Fix a
  finding with `useScopeBackend()` or the node's backend passed in
  ([node-scopes.md](node-scopes.md#a-nodes-workspace-in-the-windows-tree));
  regenerate with `--guard workspace-command-bound-call`.

To retire an importer, route it through a scope, then regenerate only this
guard's entries with
`bun tests/source-guards/update-baseline.ts --guard direct-transport-import`
and commit the smaller baseline. A new importer is never admitted to the
baseline.

## Disable directives

Reach for a disable directive only when the rule is wrong about that specific
site, and always with the reason immediately above it. Placement is fiddly:

- `// oxlint-disable-next-line <rule>` must sit above the **reported** line,
  which is not always the line you expect. For `react/no-did-update-set-state`
  it is the `setState` call, not the method declaration.
- `react-hooks/exhaustive-deps` does not honour the next-line form at all.
  Wrap the whole hook in `/* oxlint-disable react-hooks/exhaustive-deps */` and
  `/* oxlint-enable react-hooks/exhaustive-deps */` instead.

Before suppressing an `exhaustive-deps` finding, check whether the dependency is
genuinely missing. Most of them were. The ones that are not share a shape: the
value has a new identity every render (a memo keyed on something coarser, an
object rebuilt per poll), so adding it re-runs the hook far more often than the
author intended — refetching, re-arming a debounce, or resetting a tab the user
is looking at.

## Iterating a collection you are about to mutate

Write `for (const x of Array.from(collection))`, not `for (const x of [...collection])`.

Both materialise a snapshot, and the snapshot is load-bearing wherever the loop
body deletes from the collection it is walking — `destroy`, `retire`,
`untrack`, `respond` and friends all do. Map and Set iterators are live, so
dropping the copy makes the loop skip entries.

`unicorn/no-useless-spread` cannot see that mutation and flags the spread form
as redundant; its suggested fix silently introduces the skip. `Array.from`
is exactly equivalent, says "materialise this" out loud, and is not flagged.

## The formatting baseline commit

The original oxfmt baseline (`0b5cbd4a5`) and the 2026-10-27 bunfig migration
(`c5e244012`) are listed in `.git-blame-ignore-revs`. The migration is an
explicit exception to the mechanical-only policy: it also changed formatter
configuration, documentation and test-fixture config wiring. Inspect it with
`git show c5e244012` when tracing those changes; future reformats should be
separate from configuration and documentation edits. To keep `git blame`
readable locally:

```bash
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

GitHub applies that file automatically.
