# Testing guide

Status: Living — how to choose and run tests.

This is the operating guide for choosing, running, and diagnosing Orkestrator's
automated tests. Use repository-level `mise` tasks for complete workflows and
the repository-pinned Bun runtime for focused tests. For isolated development
profiles, browser automation, Electron automation, and Docker fixtures, continue
with [agent-testing.md](agent-testing.md).

## Choose the smallest useful test

| Goal | Command | When to use it |
| --- | --- | --- |
| Test one file | `mise run test:logged -- --name focused -- bun test ./path/to/file.test.ts --parallel=1 --only-failures` | First feedback while editing one owner |
| Test named files anywhere in the repository | `mise run test:files -- <path>...` | Runs each file from its owning package by explicit path, reports tests run per file, and fails when any file runs none. Use it for focused and review "changed" commands |
| Run named browser specs | `mise run test:browser:files -- e2e/<name>.spec.ts` (`test:browser:public-files` for `e2e/public-site/`) | The fixture server and network isolation of `test:browser`, for the named files only. Playwright options may follow the paths |
| Show that a bug fix's new test catches its bug | `mise run test:prove -- <file> --test "<name>"` | Once per bug fix, when it is finished ([Prove a bug-fix test](#prove-a-bug-fix-test)). Never part of a suite, CI or a validation plan |
| Test root unit tests | `mise run test:logged -- --name root-unit -- mise run test:unit` | Root `tests/unit` only |
| Test changed code | `mise run test:changed` | Fast local feedback across affected packages and files |
| Test the repository | `mise run test` | Authoritative default, non-iOS validation before handoff; excludes the [slow tier](#test-tiers). Only pre-review implementation workers skip it when Multi Review or a build pipeline comes next; review preparation must schedule it when applicable. A build pipeline or Multi Review in its default order runs a checked list instead and never needs this command ([Change test rules](#change-test-rules)) |
| Test the slow tier | `mise run test:slow` | On demand only: tests that wait on real processes, servers, or wall-clock time |
| Test both tiers | `mise run test:full` | What CI runs; default and slow tiers |
| Test everything, including iOS | `mise run test:all` | Release-sensitive or iOS validation on a Mac with Xcode |
| Check format, lint, and types | `mise run test:logged -- --name check -- mise run check` | Static validation; this does not run tests |
| Run browser component tests | `mise run test:logged -- --name browser -- mise run test:browser` | Playwright component/browser coverage. May run for 90 minutes, so give a background command [a limit to match](#watchdogs-and-stuck-processes) |
| Run isolated-stack agent tests | `mise run test:agent:browser:isolated` | Creates disposable profiles, runs the browser tests split between them side by side, and cleans up |
| Run named isolated-stack specs | `mise run test:agent:browser:isolated <name>.spec.ts...` | The same lifecycle for the named specs of that suite only, in as few profiles as they need ([agent-testing.md](agent-testing.md#one-shot-browser-validation)) |
| Run design-only real-stack tests | `mise run test:agent:design:isolated` | Same lifecycle, only `design-canvas.spec.ts` |
| Run Electron agent tests | `mise run test:logged -- --name agent-electron -- mise run test:agent:electron` | Main process, preload, IPC, clipboard, and shutdown. Needs a display; on a shared Linux host use a disposable one ([agent-testing.md](agent-testing.md#electron-specs-and-their-display)) |
| Qualify the shipping package's fuses and dev-mode gate | `mise run test:logged -- --name package-security -- mise run test:package:security` | Unsigned local shipping `--dir` build of this host, fuses read from the binary, hostile-launch smoke ([agent-testing.md](agent-testing.md#packaged-app-electron-spec)) |
| Run the packaged-app Electron test | `mise run package:linux:unpacked` and `mise run package:linux:unpacked:test`, then `mise run test:logged -- --name agent-electron-packaged -- mise run test:agent:electron:packaged` | Shipping security smoke (macOS/Linux) and Linux design journey against the packaged `file://` renderer on disposable profiles ([agent-testing.md](agent-testing.md#packaged-app-electron-spec)) |
| Run Docker agent tests | `mise run test:logged -- --name agent-docker -- mise run test:agent:docker` | Opt-in container ownership and fixture coverage |
| Qualify live paused interactions | `mise run test:logged -- --name paused-interactions-live -- mise run test:agent:paused-interactions` | Opt-in billed turns in a disposable profile; set `ORKESTRATOR_AGENT_TEST_LIVE_PAUSED_INTERACTIONS=1` ([agent-testing.md](agent-testing.md#live-paused-interactions)) |
| Run the live coordinator suite | `mise run test:agent:coordinator --credential-source <platform>` | Manual and opt-in: real provider turns, one disposable profile per platform ([agent-testing.md](agent-testing.md#live-coordinator-suite)) |

Choose the validation scope with
[Choosing validation for a change](#choosing-validation-for-a-change) before
applying this loop.

A normal code implementation loop is:

1. Run the owning test file while iterating.
2. Run `mise run test:changed` after the local behavior is green.
3. Run `mise run check` through `test:logged` and run `mise run test` before
   handoff, except for pre-review implementation workers as described below.
4. Add the relevant browser, agent, Docker, or iOS suite when the changed area
   requires it.

### Choosing validation for a change

Only a pre-review implementation worker whose branch goes to Multi Review or
a build pipeline next runs only focused checks: the tests that own its changes
and static checks on the files it touched. The Test step of a Multi Review or a
build pipeline runs the tests the change needs once after its fixes, so a full
pass just before either repeats the same work. Run `mise run test`
yourself when no review follows, when you are told to, or when the suite's result
is what you are investigating.

**A build pipeline or Multi Review in the default order does not use the plan
below, and nothing in this guide or in `AGENTS.md` asks it for the full suite.**
Its steps hand over the tests the change needs, and
[the change test rules](#change-test-rules) extend that list. The full suite runs
nightly. It belongs on such a list only when the ticket asks for it.

Review preparation of a
project that chose full validation before every review must discover and schedule every applicable validation command below, including
`mise run test` when required, once against the committed branch. The pre-review
implementation-worker exemption does not apply to review preparation; it must
not defer validation to a later review. Scale the plan to what the changed paths
can affect instead of always running every suite:

- Documentation-only changes (prose in files such as `*.md`, `docs/**`, or
  `plans/**`, not content consumed by tests, builds, or tooling) need no test
  suite: `mise run format:check` is enough. This includes merge-conflict
  resolutions confined to such files
  ([below](#documentation-only-merge-conflict-resolution)). File role takes precedence
  over location or extension; source under `docs/` still counts as code.
- Every change to code or configuration runs `mise run format:check`,
  `mise run lint`, and `mise run typecheck`.
- Code changes under `apps/`, `bridges/`, `packages/`, `scripts/`, or `tests/`
  run `mise run test` (the default, deterministic non-iOS suite).
- Treat dependency, lockfile, `mise.toml`, Turbo, test-runner, or
  `packages/protocol` changes as wide-reaching even when the diff is small;
  they always need `mise run test`.
- The slow tier (`scripts/test-tiers.ts`: tests that wait on real Git, tmux,
  Chromium, agent CLIs, servers, or wall-clock time) is on demand. Do not add
  `mise run test:slow` or `mise run test:full` to a review plan unless the
  ticket asks for it or the change edits `scripts/test-tiers.ts` or the
  aggregate runner. When a changed file's owning test is in the slow tier, run
  that one file through `test:logged` instead of the whole tier.
- Add a scenario suite from the
  [Verification by change type](#verification-by-change-type) table only when the change touches that area: browser-visible renderer flows
  (`mise run test:browser`), Electron main/preload/IPC
  (`mise run test:agent:electron`), Docker lifecycle (`mise run test:agent:docker`),
  service preview origins, forwarding and fixtures
  (`mise run test:preview:browser`), the published CLI
  (`mise run test:cli:scenarios`), and iOS (`mise run test:all`, macOS only).
  Omit them otherwise and say so in one limitation.
- Never add `mise run test:prove` to a validation plan. It is not a check that
  passes or fails; the agent named in
  [Prove a bug-fix test](#prove-a-bug-fix-test) runs it once.
- The real-stack agent suites (`mise run test:agent:browser:isolated` and
  `mise run test:agent:design:isolated`) boot a disposable profile and drive
  live agents for many minutes. Never add them by default, including for
  renderer or design-canvas changes. Add one only when the ticket or user asks
  for real-stack qualification, or the change edits the real-stack harness
  itself (`e2e/agent-testing/**` specs or `apps/desktop/scripts/dev-test*`) or
  a file outside that folder that the browser suite loads, such as
  `e2e/transcript-hold.ts`. The browser suite's `onDemand.when` rule covers each
  of those files, and `apps/desktop/scripts/dev/isolated-browser.test.ts` fails
  when it misses one. A rule takes at most 32 patterns, and Orkestrator ignores
  the whole scheduler file when one has more, so some patterns cover a group of
  files and match a few that the suite does not load. That test follows the
  relative imports of the specs, the Playwright config and its global setup,
  teardown and reporter to any depth.
  From a workspace package such as `@orkestrator/protocol` it counts only the
  files that code in the folder imports directly, not what those import in turn,
  so most protocol changes do not start the suite.
  Spec names (`mise run test:agent:browser:isolated <name>.spec.ts`) are for your
  own runs while you work on a spec. A review plan or a pipeline's list still
  takes the whole suite, also when only one spec changed.
- The "Container live qualification" workflow
  (`.github/workflows/container-live-qualification.yml`) runs on pull requests
  that touch its paths but is not a required check, so GitHub merges a PR on
  which it is red. A red run of it on a PR needs a green rerun, or a recorded
  reason in the PR (the failing case, why it is unrelated, and the todo that
  tracks it), before the PR is ready to merge. Review preparation checks the
  PR's latest run of it whenever one exists.

### Change test rules

A build pipeline runs Build, Review, Fix, Test, Verify, PR by default and runs
only the tests its change needs ([the Test step](../architecture/test-step.md)).
`.orkestrator-change-tests.json` holds this repository's rules for that list:

- Every change to code runs `format:check`, `lint`, `typecheck` and `guards`
  once. A documentation-only change runs `format:check`, `guards` and
  `tests/unit/docs/instruction-links.test.ts`, and every test and check its
  ticket or an agent asks for.
- No path adds `mise run test`. A changed dependency adds the nearest tests of
  the packages that use it, and changed test setup adds a sample of each package
  ([how tests are found](../architecture/test-step.md#how-tests-are-found)). The
  tests that check the setup itself (workflows, tasks, versions, test tiers,
  preloads) have `tests` rules.
- **A test that searches source files needs a `tests` rule**, such as
  `tests/unit/dark-mode-theme.test.ts` for the interface's files. It imports none
  of what it checks, so only the rule connects the two. The
  `source-search-rules` guard (`tests/source-guards/source-search-rules.ts`)
  fails for one without a rule and says what to add: the test's path under
  `files`, and under `when` the files it searches. A test that only looks like
  one goes in `NOT_SEARCHING` there, with the reason. The guard follows the test
  helpers a test imports, and also fails when the rule watches no file in the
  folders the test searches.
- **`when` names everything the test reads**, not only the folder it lists: the
  files it opens by a path it builds, the ones it follows from there, and those
  the scan cannot match by name (`docker/Dockerfile`, a name that starts with a
  dot, a `turbo.json` of which there are several). The guard does not check
  this. `tests/unit/change-test-rules.test.ts` does for the CI shard check, which
  follows the imports of every package and so runs for nearly every code change.
- **A fixture project written as text uses made-up packages and paths.** The
  tests that search this repository's sources read that text like code, so a
  real dependency or file name in it counts as one.
- A change to the command contract adds `contract:check` and `contract:ci`. A change
  under `contract/domains/` also adds the tests that check a whole command group
  from outside its folder, such as `apps/web/src/test/environments-results.test.ts`.
  They import the group through its `index.ts`, which the scan does not look
  behind. `tests/unit/change-test-rules.test.ts` fails when one is missing from
  the rule.
- `wrappers` declares `mise run test:logged`, so a suite listed with and without it
  runs once ([One suite in two forms](../architecture/test-step.md#one-suite-in-two-forms)).
  `test:contention` adds load and is not declared: a suite under it is another command.
- The suites with an `onDemand.when` rule in
  `.orkestrator-test-scheduler.json` apply as they do for review. One that the
  ticket or a step lists by name runs whatever its rule says.
- Other `packages/protocol` source is traced like any code.
- Specs that need a running profile (`e2e/agent-testing/*.spec.ts`,
  `e2e/preview/`) are never run by file. The unit tests beside them are.
- Tests that run only when an environment variable turns them on (live
  provider, Docker and benchmark files) are never run by file either, and are
  reported as not covered. Add a new file of this kind to that `runners` entry
  in the commit that adds the file. The entry counts for later changes, once it
  is on the target branch. In the change that adds it the file still runs, and
  when it skips every test the pull request names it as a
  [test gap](../architecture/test-step.md#test-gaps).
- `apps/backend/tests/standalone.test.ts` and `standalone.*.test.ts` start the
  built backend, so their rule runs `mise run build:backend` first:
  `test:files` builds nothing for a backend test.

A Build or Fix step lists the tests that own its change, and the browser specs
of a screen it changed, because those cannot be traced from the code.

After changing `scripts/test-tiers.ts`, run `bun scripts/change-test-rules.ts`:
the file repeats the slow tier so that a listed slow test is not taken for one
`mise run test` covers. `tests/unit/change-test-rules.test.ts` fails when the
two differ.

### Test tiers

The default suite is meant to be deterministic: its outcome should not depend
on how busy the host is. Test files that wait on something outside the test
process — real Git, tmux, Chromium, agent CLIs, servers, sockets, or
wall-clock sleeps and long timeouts — form the slow tier, declared in
`scripts/test-tiers.ts`. `*-live.test.ts`, `*.live.test.ts`, and
`*.integration.test.ts` files are slow by name in the root group and in every
package that has such files (backend, desktop, protocol, and the Claude, Codex
and Pi bridges). A unit test of a `scripts/*-live.ts` benchmark is named
`*-live-script.test.ts` so that it stays in the default tier.

When a file mixes cheap checks with real processes, split it rather than
moving the cheap checks too: for example `firewall-egress-filter-names` and
`workspace-setup-script-contract` stay in the default tier beside their
slow-tier siblings. Before moving a file, consolidate repeated expensive setup
(build a fixture once and copy it per test, or evaluate many cases in one
shell) so the slow tier stays fast as well.

- `mise run test` runs the default tier and prints how to run the rest.
- `mise run test:slow` runs only the slow tier. Run it on demand, for example
  when changing the subsystems those tests drive; for one owning file, run that
  file directly through `test:logged`.
- `mise run test:full` (CI) and `mise run test:all` run both tiers.

Each package's `test:workspace` or `test:bridge` script calls
`scripts/bun-test-tier.ts`, which reads `ORKESTRATOR_TEST_TIER`
(`default`, `slow`, or `all`) and either ignores the package's slow files or
runs only them.

Package scripts start the tier wrapper with `bun --no-env-file`, so the wrapper
does not preload development dotenv values into the test process. Its child
`bun test` loads `.env.test` with the normal test precedence; explicitly inherited
environment variables still take priority.

Prefer making a slow test deterministic (fake clocks, in-process fakes) over
adding it to the slow tier. Add a file to the tier when it genuinely needs real
processes or time; the list started from files whose median duration was 3 s
or more across recent aggregate runs.

### Contention classes

Independently of the tier, every test file is **contention-tolerant** or
**contention-sensitive** (`scripts/test-tiers.ts`). A tolerant file has no
wall-clock budget that a busy host could make it miss: on a congested machine
it only finishes later. A sensitive file can time out or miss a real deadline
when it shares the CPU (a socket idle timer, a subprocess timeout, a poll
bound), so it waits until the host has room. Every slow-tier file is sensitive
by definition; `CONTENTION_SENSITIVE_TESTS` lists the default-tier files that
are too, each with the flake case that showed a load-only failure. Everything
else is tolerant.

Every aggregate run (`test`, `test:slow`, `test:full`, `test:all`,
`test:changed`) is split by class:

- **Tolerant groups** keep the familiar names (`workspace (…)`, `root and
  agent-support tests`, `bridges`, …) and run the tier minus its sensitive
  files. They start at once: they take no complete-run lock and need no free
  CPU slots, so a second worktree's tolerant groups run beside the first
  worktree's whole suite. The host scheduler still counts them, lets them
  oversubscribe the slot budget only up to twice its size, and requires their
  memory to fit (memory is not elastic). While a sensitive job is running,
  tolerant work takes only the slots it left free, so the quiet host it waited
  for stays quiet.
- **Sensitive groups** are named with a ` (contention-sensitive)` suffix (the
  slow tier keeps its plain names, because all of it is sensitive) and run only
  the packages that have sensitive files, with the slow tier's qualified worker
  ceilings. They queue for free slots like any other job, counting tolerant
  work, and only one worktree's sensitive groups hold the host at a time:
  their groups share a host-wide scheduler resource, so another worktree's
  sensitive groups queue until the first finish; overlapping suites made every
  run slower and pushed subprocess tests into timeouts. On hosts of 16 cores
  or more a second run may opt in to overlapping the first
  ([Overlapping complete runs](#overlapping-complete-runs-the-cpu-pressure-gate)). A sensitive job that
  tolerant work keeps overtaking holds its turn after 32 bypasses, so it cannot
  be starved. Within a run, the sensitive workspace group follows the tolerant
  one, and focused CLI builds and tests follow both. Across runs, every group
  that builds or tests against those outputs takes the same checkout-scoped
  resource. A different checkout can still run alongside it.

Package scripts select a class through `ORKESTRATOR_TEST_CONTENTION`
(`tolerant` or `sensitive`; unset runs the whole tier). `test:changed` runs the
branch's changed files by contention class. Focused CLI files have their own
group when needed so workspace builds cannot delay the other focused files.
Both root sweeps exclude files assigned to a focused group.
`ORKESTRATOR_TEST_CONTENTION_SPLIT=0` runs the whole tier as one set of unmarked
groups that all wait. The aggregate runner sets its own package selectors. `test:changed` takes no complete-run lock,
and `ORKESTRATOR_TEST_ALLOW_CONCURRENT=1` opts a run out of it (every group
still queues for host capacity by its class). An experimental, default-off
alternative that admits a second run's sensitive groups when the host is calm
is described under [Host capacity queue](#host-capacity-queue).

To classify a file: when a test fails only on a busy host (aggregate or
overlapped runs, `mise run test:contention`) and passes alone because it waits
on something real against a deadline, first try to remove that dependency
(fake clocks, in-process fakes). If it needs the real wait, add it to the slow
tier when it is also slow, or else to `CONTENTION_SENSITIVE_TESTS` with its
flake case. `tests/unit/test-contention-classes.test.ts` fails when a listed
file is missing or already in the slow tier.

`test:changed` is an optimization, not final proof. It measures changes from
the merge base of `HEAD` and `origin/main` (a local `main` only when there is no
`origin/main`), and:

- runs the branch's own changed or added test files by explicit path
  through `scripts/test-files.ts`, in a group that prints how many tests ran in
  each file and fails when any of them runs none. When it includes a CLI test,
  the group waits for the workspace task before building the CLI artifacts it
  tests;
- runs Turbo's affected packages and Bun's import-graph selection (`--changed`)
  from the same merge base. The import-graph selection may legitimately find
  nothing, so it passes with no tests. If Git fails to enumerate changed
  paths, the run reports an incomplete selection.

Changed slow-tier test files are listed and left out; run them with
`mise run test:files -- <path>`. Configuration files, dynamic coupling, or
generated artifacts can make a change's true impact wider than the selected
set.

Never use a bare `bun test` at the repository root. Without an explicit `./`
path, Bun treats arguments as discovery filters and can collect Playwright
specifications, package tests, and intentionally malformed fixtures. Use
`mise run test` for the default suite or prefix a focused path with `./`.

For a focused web or backend owner, select its package directory, for example
`bun test --cwd apps/backend ./src/core/git/pr-monitor-agent-completion.integration.test.ts --parallel=1`.
The root `bunfig.toml` excludes these package trees, so a root-relative app
filter can match no tests. When one argument matches and another does not,
Bun runs what matched, exits 0 and says nothing about the rest.
`mise run test:files -- <path>...` avoids all of this: it accepts
repository-relative paths (or directories) from anywhere in the repository,
runs each from its owning package with that package's preloads, prints the
tests run in every file, and fails when a file is missing, is not a Bun test,
or runs no tests (`--allow-skipped` accepts a file whose tests are all
skipped). It prints a dot per finished test, so the no-output limit of
`test:logged` does not stop a long file that is still passing tests.
When Bun's report is missing, cut short or does not show what became of a file,
the run fails with `results could not be read` and the reason. A file counts as
without tests only when the report lists it as empty. Bun names files from the
directory its process is in, so the runner also recognises a file whose tests,
or a module they import, called `process.chdir()`. Tests under a name that fits
no single named file are listed as `reported as <name>` and fail the run, even
when every file has counts.
Focused CLI tests build their artifacts before running. Put `--cwd` after `test`: `bun --cwd apps/backend test`
dispatches the package's `test` script instead, broadening discovery to the
package suite. Run focused commands through `test:logged` as above.

Playwright loads every spec under Node, so a spec must not import Bun-only
code. Backend storage needs `bun:sqlite`, and one such import aborts the whole
suite. Reach the backend through a Bun child process instead:
`e2e/design-service-client.ts` hosts a real design service for the component
design specs, and `e2e/agent-testing/backend-store.ts` reads and writes stores
behind a running profile. `tests/unit/playwright-spec-loading.test.ts` lists
every Playwright config under Node in `mise run test`, so such an import fails
there first.

### Documentation-only merge-conflict resolution

Resolving merge conflicts that are only in documentation needs no tests. When
the complete original conflicted-path list shows that every conflict was in
prose documentation or other non-code text not consumed by tests, builds, or
tooling, and the manual resolution changes only those files, confirm no
conflict markers remain and run `mise run format:check`. That is the whole
validation for the step: do not run tests, lint, typechecking, builds, or
scenario suites for it, even when code, configuration, or tests from the target
branch merged cleanly alongside it. This rule takes precedence over the normal
changed-path requirements above and over generic merge-validation guidance.

Capture the complete original unmerged path list before staging any resolution
and retain it with the merge's parent commit IDs in local Git metadata for
resume. A conflict remains in scope even when resolved exactly to one parent's
version. If the original list is unavailable or incomplete, do not infer a
documentation-only scope from remaining unmerged paths, staged diffs, or a merge
commit's combined diff; run relevant validation on the merged result, including
the full suite when impact cannot be scoped.

The exception does not waive outstanding validation required for the feature
work or apply to new code/configuration changes, non-documentation conflict
resolutions, or documentation consumed by tests, builds, or tooling. Those
changes follow the normal validation requirements.

### The fixture server

The component suite's specs open routes of one fixture page, `e2e/fixture`.
By default each run builds that page once (`apps/web/vite.fixture.config.ts`, a few
seconds) into the runner's private `TMPDIR` and serves the build with
`vite preview`. Until 2026-11-23 the suite served the page through Vite's dev
server, unbundled. Every test opens a fresh browser context, so every page load
fetched about 1,940 modules and took about 1.9 s, even for a test that checks
one label. A built page loads about 370 chunks in about 0.5 s. Measured on
Linux host A (16 cores) with 5 workers at `6e072c3cf`, the component suite took
28.7 min and 8,422 test-seconds through the dev server. Through the build, with
the specs converted, it took 13.3 min, at a host load of 15 to 25 from other
worktrees.

The build keeps the dev server's semantics, because those are what the specs
assert: React's development build (`NODE_ENV=development`, set by the config
for ordinary builds and by the workflow for CI prebuilds), no
`rendererSecurityPlugin` (no production
Content-Security-Policy, and the design and static HTML frames keep their
`srcdoc` bootstrap; `e2e/public-site` tests the production policy), and
Tailwind's CSS unoptimized and nothing minified.

- A spec that drives an app module directly in the page takes it from
  `window.__fixtureModules` (`e2e/fixture/fixture-modules.ts`), never from an
  `import("/@fs/…")` path, which only a dev server answers. Add the module to
  that registry. Its entries belong to the page's own module graph, so a spec
  that patches `portalStore` patches the store the page reads.
  `tests/unit/component-fixture-server.test.ts` fails on a `/@fs` path in a
  component spec.
- Fixture entry points mount through `e2e/fixture/render-fixture-root.ts`,
  which starts the renderer's log vocabulary. The same unit test guards
  against a fixture entry mounting a React root directly.
- Mobile shell CI builds once per browser job in a fresh directory under
  `RUNNER_TEMP` and makes the files read-only
  (`scripts/build-component-fixture.sh`, which publishes the directory and
  digest only after the build completes). The step keeps the 120 s budget the
  build had inside Playwright's `webServer`, through
  `ORKESTRATOR_TEST_GROUP_TIMEOUT_MS` on its `test:logged` wrapper. Mobile
  input, overview scroll, graph keys, inspector preservation and interactive
  artifacts run separately with
  `ORKESTRATOR_E2E_FIXTURE_SERVER=prebuilt`. Each starts a fresh preview of
  `ORKESTRATOR_E2E_FIXTURE_OUT_DIR` and checks the served entry page, including
  a job-specific marker and hashed asset URLs, against the build step's SHA-256
  (`ORKESTRATOR_E2E_FIXTURE_DIGEST`). Each job owns its build, and the
  script gives Vite a cache directory of its own
  (`ORKESTRATOR_VITE_CACHE_DIR`): Vite keeps its lock against a second build
  or preview of one project there, so two builds in one checkout can run at
  once. The
  Chromium interaction timing probe keeps its own config and synthetic pages.
- Playwright refuses an occupied preview port at launch.
  Before any spec runs, global setup also checks the preview's per-run
  identity in case another listener took the port during the build. The
  loopback wrapper retries these collisions on fresh ports in review
  validation. A run you start keeps the default port, 1422 (4423 for the
  public site). On Linux the `test:browser*` tasks give each run a private
  network, so two of them do not clash. On macOS, on the host network
  (`ORKESTRATOR_E2E_HOST_NETWORK=1`, or a host that refuses the namespace),
  and when you call Playwright directly, set `ORKESTRATOR_E2E_PORT` (or
  `ORKESTRATOR_PUBLIC_E2E_PORT`) to a free port for a run beside another. Each
  run already writes to a folder of its own
  ([Where a browser run's output goes](#where-a-browser-runs-output-goes)).
- `ORKESTRATOR_E2E_FIXTURE_SERVER=dev` serves the page through the dev server
  instead. Outside CI, runs can reuse a dev server that identifies itself as
  serving this checkout. That suits iterating on a fixture with hot reload.
  It runs about twice as slowly.

### Where a browser run's output goes

Playwright empties its output folder when a run starts. When every run of a
suite shared one folder, a second run started in the same checkout deleted the
traces the first was still writing, and its tests failed on
`browserContext.close: ENOENT`
([flake 10430](../tests/flaky-tests/aggregate-validation-runs/10430-concurrent-playwright-output.md)).
So each run of the component, public-site and preview suites writes to a
folder of its own (`tests/playwright-run-output.ts`), and two runs in one
checkout can go on side by side as long as each has its own port
([The fixture server](#the-fixture-server)). Containers that share the
checkout count too:

| Suite | A person's run folders are in | In review validation they are in |
| --- | --- | --- |
| Component (`e2e/playwright.config.ts`) | `output/playwright/runs/component/` | `output/playwright/review-validation/<run id>/validation-<nn>/`, one per command |
| Public site (`e2e/public-site/playwright.config.ts`) | `output/playwright/runs/public-site/` | `output/playwright/public-site/` |
| Preview (`e2e/preview/playwright.preview.config.ts`) | `output/playwright/runs/preview/` | `output/playwright/preview-results/` |

Each run's folder there is named `<start>-<pid>-<random>`:

- `<start>` is the run's UTC start time (`20261231-204148`) and `<pid>` its
  Playwright runner's process ID, so the newest folder sorts last. `<random>`
  keeps apart two containers whose runners share a process ID. The run
  prints its folder when it starts (`[playwright] this run's traces and
  screenshots: …`) and again at the end when anything was left there. Passing
  tests leave screenshots too, so that line does not mean a test failed;
  Playwright's own report names each failure's files.
- Each run keeps the newest ten run folders in the place it writes to, and
  removes older ones that have not changed for an hour. A running runner refreshes its folder's
  modification time every 15 seconds, so a running run's folder is never that
  old, wherever its runner is. Process IDs play no part.
- `--last-failed` reads the `last-run.json` beside the run folders. A
  run writes its result to a file of its own and moves it there when it exits,
  so the last run to finish wins and overlapping runs never mix theirs.
- The public-site suite also builds its site into a folder of its own per run,
  in the runner's temporary directory (`e2e/public-site/public-site-dist.ts`).
- An explicit `--output <dir>` still wins: that run writes there, and
  Playwright empties that folder at launch as before.
- Review validation keeps the folders it had, and each run writes to a
  subfolder. It runs commands of one suite side by side, and one command can
  start two runs, so a folder per command did not keep every run apart.
- CI uploads `output/playwright/runs/component` when a mobile shell job fails.
- Files a checkout wrote before this layout (directly in
  `output/playwright/test-results`, `output/playwright/public-site` or
  `output/playwright/preview-results`) are not removed for you.

### Component suite workers

The worker measurements below predate the fixture build, when each page load
cost the shared dev server CPU as well as time. They have not been repeated
since.

The component suite (`e2e/playwright.config.ts`) starts a third of the
host's cores as workers, at least one: 5 on a 16-core host, 4 on 12 cores, 2
on 8. Review validation is the exception: it runs the scheduler's grant,
capped at half the cores
([Multi Review validation](#multi-review-validation)). To choose another count
for one run, call Playwright directly with `--workers N`, for example
`bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts --workers 8`.

Half the cores, Playwright's own default, was the default until 2026-11-16.
Each worker is a Chromium renderer plus its browser and GPU processes, and all
of them share one Vite fixture server, so half the cores held a 12-core host
near load 30 (to-do 8201, retired; the run is recorded in
[agent-testing.md](agent-testing.md#loopback-namespace-qualification)). That
run used the old 30 s test budget, and most of its 150 failures were
timeouts. The suite now has a 120 s test budget
([Controlled time](#controlled-time)). The measurements that set the default
were taken on Linux host A (16 cores, 62 GB) at `a0920f1a7`. Each was one whole
run of the component suite in the loopback namespace, sharing the host with
other worktrees' builds. Host load includes the suite's own load. Suite CPU is
the whole run's user and system time.

| Workers | Wall time | Passed / failed / skipped | Suite CPU | Host load, median (p90) |
| --- | --- | --- | --- | --- |
| 8 (old default) | 35.8 min | 1,754 / 4 / 154 | not recorded | 64 (75) |
| 8 (old default) | 26.5 min | 1,748 / 10 / 154 | 154 CPU-min, 5.8 cores | 40 (43) |
| 5 (new default) | 29.1 min | 1,755 / 3 / 154 | 137 CPU-min, 4.7 cores | 31 (57) |
| 4 (12-core default) | 22.8 min | 1,758 / 0 / 154 | 121 CPU-min, 5.3 cores | 22 (24) |

Two of the failures in each of the first three runs were flake
[1012](../tests/flaky-tests/web-ui/1012-live-tool-fold-threshold-gap.md),
which also failed alone with one worker. Eight in the second 8-worker run were
`browserContext.close` `ENOENT` errors. They were caused by a one-case rerun
that shared the run's output directory and cleared it partway through. The
remaining load failures were one or two assertion deadlines per run.
Wall time followed what else the host was doing more than the worker count.
The same work cost more CPU at more workers. A third of the cores kept
coverage and kept the run time within the spread of half's runs.

### Public-site smoke tests

`mise run test:browser` also runs `e2e/public-site/` against a fresh production
build of the public client, served by `e2e/public-site/vercel-static-server.ts`
with `apps/web-public/vercel.json`'s header rules and rewrites applied, so the
browser enforces the Content-Security-Policy a deployment sends. On Linux both suites run in a private loopback-only
network namespace (`scripts/loopback-network.ts`), so other builds' Docker
networks cannot abort their page loads (flake
[2340](../tests/flaky-tests/aggregate-validation-runs/2340-chromium-network-changed-under-docker-churn.md));
set `ORKESTRATOR_E2E_HOST_NETWORK=1` to keep them on the host network. To run only that smoke flow:

```bash
mise run test:logged -- --name public-browser -- \
  bunx playwright test --config e2e/public-site/playwright.config.ts
```

It checks landing-page login, deferred connection-screen loading, direct loads
and reloads of `/connect`, the home link, install-command clipboard feedback,
and that the static HTML frame document starts and renders a report under its
own policy (`static-html-frame.spec.ts`) at desktop and narrow widths. This pre-connection flow needs no backend,
credentials, or isolated application profile. The server is owned and stopped
by Playwright; `ORKESTRATOR_PUBLIC_E2E_PORT` overrides its default port 4423.
Authenticated renderer flows still use isolated profiles as described below.

### Other browser engines

The component suite runs in Chromium. For a qualification run in Safari's engine,
set `ORKESTRATOR_E2E_BROWSER=webkit` (or `firefox`). The `mobile-chromium` and
`desktop-chromium` project names still name the viewport profile:

```bash
ORKESTRATOR_E2E_BROWSER=webkit mise run test:logged -- --name browser-webkit -- \
  bunx playwright test --config e2e/playwright.config.ts \
  e2e/PaneBreakpoint.spec.ts e2e/EnvironmentSettingsDrawer.spec.ts
```

The native datalist popup spec is skipped on alternate engines, as are
CDP touch-input cases. Engine checks use `browserName`, independently of the
viewport project name.

`mise run test:browser:files` needs no library prefix for WebKit. On Linux x64,
outside CI, with `ORKESTRATOR_E2E_BROWSER=webkit` and no `PLAYWRIGHT_BROWSERS_PATH`
set, `scripts/playwright-browsers-env.ts` checks whether the installed WebKit
resolves its libraries. If it does not (Arch and other distributions Playwright
does not support, where every launch says "Host system is missing dependencies"),
it prepares the private copy `scripts/playwright-webkit-host-libs.ts` makes (about
25 MB the first time, nothing system-wide) and the run uses it for that run only.
Chromium, Firefox, macOS, CI, other processors, a machine whose WebKit starts, a
machine without WebKit, and a `PLAYWRIGHT_BROWSERS_PATH` you set all run exactly
as before. When the copy cannot be made the task fails, naming the missing
libraries and `mise run test:preview:webkit-libs`. `test:browser` and
`test:browser:public-files` do not use it; for those, or a direct `bunx playwright`
command, prefix `eval "$(mise run test:preview:webkit-libs)" &&`
(`tests/unit/playwright-browsers-env.test.ts` covers the choice).

Playwright's WebKit has no `moveBefore`, so it exercises the stable-host
`appendChild` fallback natively. It runs on the host, so it does not stand in
for iOS Safari on a device or simulator. Install it with
`mise exec -- bunx playwright install webkit`. Assertions on Electron-only CSS
such as `-webkit-app-region` only run under Chromium.

CI runs `MobileAppShellLayout.spec.ts` in Chromium and WebKit, including native
touch compatibility-event suppression and Chromium's CDP pen input. The same
matrix also runs the overview scroll-preservation cases from `PipelineFlow.spec.ts`
and `GraphRunFlow.spec.ts`, and the cases of `ToolGroupFold.spec.ts` that keep a
reader's place, focus and selection, in both viewport layouts. Other component specs and
alternate-engine qualification remain opt-in. When an engine
run finds a bug, also add a unit test that fails without the fix. Touch handling
is the usual case:
WebKit and iOS Safari never focus a tapped button, so a dismissal that only
works through Chromium's focus blur passes in Chromium and fails there.

### Native browser controls

`e2e/AgentLaunchDialog.spec.ts` covers the branch field's input/datalist in
every engine: the `list` link, the options, and that a chosen suggestion reaches
the confirmed selection. It chooses one with `fill`, since a suggestion taken
from the popup only sets the value and fires `input`.

`e2e/AgentLaunchDialogNativePopup.spec.ts` drives Chromium's own datalist popup
with the keyboard (todo 1171). The popup is browser UI, outside the page, so
three settings matter:

- `channel: "chromium"` runs the full bundled build in Chrome's new headless
  mode. The default headless shell has no autofill popup. A headed window only
  gets one while it has focus, which a locked or unattended macOS desktop never
  gives it: Chrome drops the popup with `kNoFrameHasFocus`.
- `--screen-info={0,0 2000x2000}`. New headless mode's default 800x600 screen
  leaves no room below the field, so Chrome drops the popup with
  `kInsufficientSpace`.
- Keys go through CDP `Input.dispatchKeyEvent` as `rawKeyDown` with the native
  key code on macOS (ArrowDown 125, Enter 36) and Linux (XKB codes 116 and
  36). Omitting Linux native codes also closes the popup with `kViewDestroyed`.
  Playwright's macOS `press` adds editing commands, so the spec sends CDP keys
  without those commands.

On failure the spec appends Chrome's `Autofill.PopupHidingReason.DataList`
histogram, which names why the popup closed. `kAcceptSuggestion` is the
expected one.

The bundled Chromium itself needs no manual step. `test:browser`, the
`test:agent:browser*` tasks, `test:agent:design:isolated` and
`test:agent:docker` depend on `mise run playwright:install`, which downloads the
build the pinned Playwright needs into the shared cache and does nothing when it
is already there. It passes `--no-remove`, so builds that worktrees on another
Playwright version still use are kept.

### What the default Docker suite skips

`test:agent:docker` and `test:agent:docker:isolated` run every `Docker fixture`
spec, but a spec that needs an opt-in skips and the run still passes. For a
container's Claude CLI:

- `container-claude-terminal-signal.spec.ts` (a container's **Claude CLI** tab:
  answered turns, a refused login, the sidebar) is **skipped by default**. Run it
  after a change to the terminal Claude hooks, `claude-terminal-settle.ts` or the
  pinned Claude CLI. It needs a profile started with `--agent-platforms claude`
  and `ORKESTRATOR_AGENT_TEST_FAKE_CLAUDE_API=1`; add
  `ORKESTRATOR_AGENT_TEST_CLAUDE_TERMINAL_FAILED_TURN=1` for the refused turns
  (about four minutes; the CLI retries a refused login). Neither uses a login or
  a paid model. The commands are in
  [container-qualification.md](container-qualification.md).
- `container-claude-signed-out.spec.ts` is its credential-free part and **runs by
  default**: the image's CLI refuses a prompt while signed out, and the environment
  must stop working and ring `agent_failed` within 15 s. It takes about
  seven seconds. It skips when the container has a Claude login, which `dev:test`
  copies from the host unless the profile was started with
  `--no-agent-credentials`; `test:agent:docker:isolated` starts it that way.

### macOS shell-test prerequisites

The default root suite executes Linux container scripts in isolated host
fixtures. These tests require Bash 4 or newer, GNU tar, coreutils, findutils,
grep and sed, plus `flock`. macOS's system Bash and BSD utilities do not satisfy
those requirements. Install the tools with Homebrew:

```bash
brew install bash coreutils findutils gnu-tar grep gnu-sed flock
```

The fixtures that need GNU `tar`, `date`, `rm` or `du` put Homebrew's GNU tool directories
(under `/opt/homebrew/opt` or `/usr/local/opt`) ahead of the inherited PATH
themselves (`tests/unit/gnu-shell-tools.ts`), and skip with the install command
in the test name when those tools are missing. Staged-input relay tests probe
the required flags directly and require them on Linux and CI. macOS also runs
all relay cases using only system tools, with fixture adapters mapping GNU
`rm --one-file-system` to BSD `rm -x` and GNU `du --apparent-size -B1` to BSD
`du -A -B1`, converting its 512-byte output blocks to bytes (rounded up). This
native lane exercises permissions, stale relay removal, revocation, symlinks,
entry limits and apparent-byte limits even without Homebrew coreutils; it does
not qualify GNU flag behavior. For everything else, prefer the tools for the
validation command without changing the global shell
configuration (use `/usr/local` in place of `/opt/homebrew` on Intel Macs):

```bash
PATH="/opt/homebrew/opt/bash/bin:/opt/homebrew/opt/coreutils/libexec/gnubin:/opt/homebrew/opt/findutils/libexec/gnubin:/opt/homebrew/opt/gnu-tar/libexec/gnubin:/opt/homebrew/opt/grep/libexec/gnubin:/opt/homebrew/opt/gnu-sed/libexec/gnubin:/opt/homebrew/bin:$PATH" \
  mise run test:logged -- --name root-suite -- mise run test
```

The fixtures replace privileged commands and root paths; this does not run the
container firewall against the host. Keep Docker archive fixtures free of macOS
AppleDouble metadata with `COPYFILE_DISABLE=1` and an explicit archive format.

### Execution policy qualification

The shared matrix in `tests/conformance/execution-policy/` checks resolver output,
adapter requests, and the policy projected into Agent Info. Container shapes
include optional provider sandboxes under both full and restricted firewalls.

Pi loads a fixture extension through the production SDK resource setup. Claude's
`conformance-execution-policy-live.test.ts` drives the pinned SDK's real CLI with
a scripted local model endpoint, including an unsandboxed control, an explicit
sandbox escape, an unlisted destination, and a failed sandbox launch. These tests
use temporary homes, fake credentials, and no external model service. macOS uses
an enclosing `sandbox-exec` profile to deny only the nested sandbox launch; Linux
removes sandbox dependencies from the child's PATH. Working sandbox dependencies
are required for the escape and network cases.

CI also runs `conformance-apparmor-live.test.ts` twice on the same Ubuntu
runner, before and after its existing AppArmor remediation. The opt-in
`ORKESTRATOR_CLAUDE_APPARMOR_PHASE` must be `restricted`, `stock` or
`remediated`; missing opt-in skips the test, but an unexpected host/probe
result fails it. `stock` is the first phase of the separate
`claude-apparmor-qualification.yml` workflow on `ubuntu-24.04` (weekly, on
demand, and on pull requests that change its inputs): it accepts whichever
namespace answer the probe gives and requires the backend tier and the pinned
CLI to agree with it, failing only on a setup error such as missing programs.
Set `ORKESTRATOR_POLICY_CLAUDE_PATH` to the pinned native executable (its
version is checked and every query uses that path). The restricted phase
requires the real nested namespace refusal, a `provider-configured` backend
tier, the CLI's `apply-seccomp` failure, a required-sandbox read the CLI does
not run (also required for every refused `stock` answer, whatever the cause),
successful hook-only reads, a hook
write refusal, and an HTTP 422 provider-sandbox prompt refusal before dispatch.
The remediated phase requires `enforced`, a successful sandboxed read and
provider write control, and a coordinator sandbox write refusal without the
hook. These use the scripted local endpoint and temporary homes, with no
external model calls. `ORKESTRATOR_CLAUDE_APPARMOR_EVIDENCE` selects the output
directory for `restricted.json` (or `stock.json`) and `remediated.json`; CI uploads both with
OS, kernel, revision, pinned CLI version and assertion outcomes. Each report is
written once the probe has answered and rewritten when the phase ends, with
`outcome` and the `failedStage`, so a failing phase still leaves one. Remediation
belongs only on a disposable runner; the test never changes host policy.

OpenCode and Grok conformance read actual fixture project configuration using
the pinned CLI's `debug config` and `inspect --json`. They discover the managed
binary in the normal toolchain directory, or accept explicit
`ORKESTRATOR_POLICY_OPENCODE_PATH` / `ORKESTRATOR_POLICY_GROK_PATH` paths. Explicit
paths must exist and report the pinned version. When a managed binary is absent,
those adapter cases are visibly skipped with an installation reason; resolver,
protocol and other adapter checks still run. Install both pinned CLIs for full
execution-policy qualification evidence. The fixtures do not read user credentials
or start a production backend.

## What the aggregate runner does

`mise run test` first runs the guard stage (below) and stops, before admitting
any group, if it fails. It then submits four independent groups to the host
capacity queue:

| Group | Contents | Scheduling |
| --- | --- | --- |
| Workspace | Web, backend, desktop, public web, CLI, toolchain, and protocol package tests | Turbo runs at most two package tasks; ordinary packages get up to two Bun workers. The backend gets up to four in the default tier, and retains its two-worker ceiling in slow/all tiers. A run that selects only `workspace` (`ORKESTRATOR_TEST_GROUPS=workspace`, the CI shard) runs one package at a time with the host's cores less one, up to four workers |
| Root | Root renderer and repository-contract tests plus agent artifact and fixture-server support tests | Receives the remaining worker budget: one worker on a large host, up to two on smaller ones |
| Bridges | ACP, Claude, Codex, Cursor, and Pi bridge tests | Turbo runs two bridge tasks, each with one Bun worker |
| Protocol | Regeneration check for the committed Codex protocol lockfile | One independent command |

Those four groups run the tier's contention-tolerant files and start at once.
The workspace, root and bridges groups then each have a contention-sensitive
counterpart, named with a ` (contention-sensitive)` suffix, that runs only that
tier's sensitive files, only in the packages that have some, with the slow
tier's worker ceilings, and waits for free host capacity
([Contention classes](#contention-classes)). The slow tier has only sensitive
groups and keeps the plain names.

All cooperating runs share a host budget: one worker slot per logical core by
default (`ORKESTRATOR_TEST_HOST_WORKERS` may raise it to four per core), plus a
memory admission budget of 65% of physical memory. The ordinary worker plan is
capped at eight slots. The default tier can add up to two backend workers above
that plan; slow/all tiers retain the backend's two-worker ceiling. Host admission
reserves the actual group counts, including those additional workers. The larger host budget
lets other worktrees and review validations run beside it. The protocol check
reserves one slot too. Groups run together when they fit; smaller machines queue
groups instead of spawning extra workers.
The per-suite plan includes the protocol slot in its eight-slot ceiling.
Each ordinary group reserves an estimated 1 GiB per worker (bounded by the host
memory budget). These are admission estimates, not operating-system CPU or
memory limits; measure peak use before increasing concurrency. On Linux each
group's finish line also reports the cores it actually used, so over-reservation
is visible (see [Learned group CPU](#learned-group-cpu-and-adaptive-reservation)).

`ORKESTRATOR_TEST_GROUPS` runs only some groups: a comma-separated list of
`backend`, `workspace`, `root`, `bridges` and `codex-protocol`. `backend` and
`workspace` split the workspace group into the backend package and every other
workspace package; selecting both runs the combined group. An unknown name, or a
selection with no group in the chosen tier, ends the run as incomplete (exit 75)
instead of passing on less. A backend-only run sizes the backend pool for the
whole host (one core left free, within the tier's ceiling). Unset runs every
group.

`ORKESTRATOR_TEST_GROUP_CONTENTION` narrows a run further, to its
contention-`tolerant` or contention-`sensitive` groups. Unset or empty runs
both. An unknown value, a value beside `ORKESTRATOR_TEST_CONTENTION_SPLIT=0`, or
a selection with no such group ends the run as incomplete (exit 75).

CI uses both to run `mise run test:full` as four shards on separate runners:

- `backend` runs the backend's tolerant tests and `backend-sensitive` its
  sensitive ones. The two classes never run together on one host, so one runner
  took both times in turn.
- `workspace` runs the other workspace packages, tolerant then sensitive.
- `root-bridges` runs `root,bridges,codex-protocol`, tolerant then sensitive,
  and carries the paired Claude AppArmor qualification.

The `Unit and integration tests` job needs
every other CI job and passes only when each passed or was skipped by its path
flag (below), so it stays the run's single status; it has no path condition of
its own. `tests/unit/ci-workflows.test.ts` checks that the shards run every
group and both backend classes once and that the gate reports on every pull request.

GitHub Actions runs on the organisation's Free plan: at most 20 jobs at once,
5 of them on macOS (see [macOS checks in CI](#macos-checks-in-ci)). When every merge kept its own full run and the packaged
build validation ran on almost every change, demand passed that cap and jobs
queued for over an hour (2026-11-10: 218 queued, 14 running). So:

- A newer push to a pull request, or a newer commit on `main`, cancels the
  older run of CI. A regression on `main` shows on the next completed run.
- Draft pull requests run no jobs; marking one ready for review starts them.
- A first `changes` job lists what a pull request's merge commit changes and
  `scripts/ci-changes.ts` turns the NUL-delimited paths into flags. The five
  narrow job runs (the preview worker context and its arm64 parity host, the
  mobile shell in two browsers, Claude's Windows hook-only qualification) run
  only when their flag is set, so a documentation-only pull request skips them. Lint,
  typecheck and the `root-bridges` shard always run, and a push to `main` runs every
  job, so a missing pattern costs one pull request's signal at most.
- The backend and workspace shards have flags that work the other way round. A
  shard runs unless every changed path is on its `SHARD_IGNORED_PATHS` list in
  `scripts/ci-changes.ts`, so an unknown path always runs it. A change confined
  to the web app, `e2e/`, `tests/unit/` or documentation skips the backend
  shards; one confined to `tests/unit/` or documentation skips the workspace shard
  too. Its tests import most of the backend, so a backend change runs both.
  When a backend or workspace source starts to import or read a file in an
  ignored tree, `tests/unit/ci-workflows.test.ts` fails and names the file to
  add to that shard's `except` list. That includes the root `AGENTS.md` and
  `README.md`, which web tests read. The check follows relative paths, paths from
  the repository root, and the runtime `@/` imports of web files a backend test
  runs. Name such a file in one relative string literal: the check cannot see a
  path built from parts, or a bare root file name.
- CI jobs that install dependencies share steps in [ci.yml](../../.github/workflows/ci.yml).
  They restore Bun's install cache by lockfile key with a two-minute step limit.
  If the restore fails, the frozen install clears the partial cache and runs
  without it. Successful restores that report a miss can save the installed cache.
  The changed-path and lint jobs skip mise caching. Other cache restores inherit
  a two-minute limit per download segment. The backend
  and workspace shards and the typecheck job restore Turbo's local cache
  (`.turbo/cache`) from an earlier run, keyed on the lockfiles with a per-run
  suffix, and save it when pruning succeeds and keeps at least one entry
  named by that run's Turbo summaries (`scripts/ci-turbo-cache-prune.ts`). A
  failed test can still leave reusable build entries. Test tasks are
  `"cache": false`, so every test still runs.
- A workflow step that installs Ubuntu packages on a hosted runner, `playwright
  install --with-deps` included, first runs `scripts/ci-ubuntu-apt-sources.sh`.
  It limits APT to Ubuntu's own sources, so an outage of a third-party source on
  the runner image cannot stop the job. Put the call on its own line, before the
  first `apt` or `apt-get` command and not inside a branch that command is
  outside of. A job that checks out another ref, as `publish-npm.yml` does with
  a release tag, takes the script from `$GITHUB_SHA` instead, because that ref
  may not contain it. `tests/unit/ci-workflows.test.ts` fails for a step that
  breaks either rule. It skips commands passed to `docker run` and `docker
  exec`, which use the container's sources.
- `validate-bun-runtime.yml` (packaged desktop app and container image, on
  Linux x64 and arm64) runs on pull requests and merges
  only when Bun, dependencies, Docker or packaging inputs change, and nightly
  on `main` for everything else.
- `electron-qualification.yml` runs the whole `mise run test:agent:electron`
  suite under `xvfb-run` on one Linux runner weekly and on demand, not on
  every change ([agent-testing.md](agent-testing.md#electron-specs-and-their-display)).
- No pull request, push or schedule asks for a hosted Mac directly.

The runner reports each group as soon as it finishes, but prints detailed
failure sections in a stable order. It waits for every group, so one failure
does not hide failures in groups that were already running.

After a failed run it reruns each failing test file alone, once, from the
directory and with the preloads of the suite that ran it (one worker, at most
ten files, ten minutes of running in all, five per file, and ten more minutes of
waiting for the machine), and prints a verdict per file:
`PASSED ALONE` (likely a load flake: record it in the flaky-test register, never
skip it) or `FAILED ALONE` (a real failure). The files come from Bun's
`<file>:` header before each `(fail)` line, per Turbo task. An error can quote
such a line, from a nested `bun test` for example, so a header counts only when
the suite has that file, and a stack frame in a file seen earlier decides over a
later header. A quoted `(fail)` line under the name of a real test file adds
that file to the reruns, beside the file that really failed. A group that failed
without one (a crash, a build error) is named as having nothing to rerun. The
exit status stays the failure. `ORKESTRATOR_TEST_RERUN_FAILED=0` turns the
reruns off.

`mise run test:all` runs the same groups first. If they pass and the host is
macOS with Xcode available, it runs the iOS suite last and by itself because the
simulator is a shared machine resource. On other hosts it is equivalent to the
non-iOS suite.

The Playwright component suite and the real-stack agent suites are deliberately
not part of `mise run test`; they require different fixtures and, for agent
testing, an isolated running application profile. Select them using the table
above and [agent-testing.md](agent-testing.md).

### macOS checks in CI

`macos-checks.yml` runs every check that needs a GitHub-hosted Mac, nightly on
`main` and on demand: preview worker staging parity, the bundled Bun and packaged
app on Apple silicon and Intel, the native menu, and the packaged log controls.
A pull request runs only the Linux and Windows sides, so a macOS regression shows
the next night. To check a branch before merging, start "macOS checks" on it from
the Actions page, or run
`gh workflow run macos-checks.yml --ref <branch> -f check=<check or all>`. Do
that for a change to macOS packaging, the native menu or the pinned Bun.

GitHub often has no Mac to give. It then cancels the job after 15 minutes or more
and ends the whole workflow run as failed, whatever `continue-on-error` or a
summary job says. So `macos-checks.yml` is one Linux job
(`scripts/macos-checks.ts`) that starts each check in a run of its own
(`macos-check-leg.yml`) and watches it. It cancels a leg no Mac has taken after
ten minutes, which ends that run as cancelled and not as failed, and tries it up
to four times with ten-minute pauses. Every leg checks out the commit the "macOS
checks" run is for, even when the branch has moved on; GitHub still lists the
leg's run under the branch's newer commit, so its title names the one it checked.

What the "macOS checks" run shows, in its summary table and annotations:

| Result | Meaning | The run |
| --- | --- | --- |
| Passed | The check ran on a Mac and passed | Green |
| Failed | A job failed, was cancelled after it started, or could not be followed. The line names the check, the failing step and the leg's run, which is kept | Red |
| Did not run | No Mac came in any attempt. **Nothing was checked**, so this is no evidence about macOS. A warning says so, and the empty leg run is deleted, because its cancelled job would mark the commit as failed | Green, unless another check failed |

A Mac can take a job in the moment the script cancels it. That leg is reported as
failed ("cancelled after it started"), not tried again, because the cut-short job
may have been failing: start the check again. Rerunning a leg's own run while "macOS
checks" is still watching it also fails that check, because the script judges only
the attempts it follows.

Start a leg only through "macOS checks": one started directly ends red when no Mac
comes. Cancelling a "macOS checks" run leaves its legs unwatched, so cancel their
runs too.

To add a check that needs a Mac, add its job to `macos-check-leg.yml` (checking out
`inputs.sha`), its id to
`MACOS_CHECKS` in the script and to the `check` options of both workflows.
`tests/unit/ci-workflows.test.ts` fails when any other workflow asks for a hosted
Mac, and when a Mac job drifts from the Linux job it shares steps with.

### Guards

The [backend ownership scan](linting.md#backend-ownership-warnings) is advisory. Only the blocking checks below can fail the stage. Its warnings print as `WARN backend-ownership (advisory)` blocks in the guard stage's output, which `mise run test` shows at the start of its detailed section even when the stage passes.

`mise run guards` (`scripts/guards.ts`) runs the repository-wide checks in one
process, in about four seconds: the source-guard ratchet against
`tests/source-guards/baseline.json` and the checks that each production-source
guard still reaches its files, the DOM absence scan, project-class inheritance
chains, test suite ownership, the raw-console directive scan, the retired to-do
citation scan, the instruction file size limits, the
[theme colour names](linting.md#theme-colour-names), the
[rules for tests that search source files](#change-test-rules), the patched-dependency install check, and the flaky-test, to-do
and number-claim register tests
(run alongside the scans in Bun children grouped by preload). The scans
share one `git ls-files -co --exclude-standard` listing, one read per file and,
for the source guards, one parse per file. On failure each guard prints its
problems and what to do, and the command exits non-zero. `--only <id>`
(repeatable) narrows it.

The patched-dependency check (`patched-dependencies`,
`tests/source-guards/patched-dependencies.ts`) is the one guard that reads the
install rather than the sources. `bun.lock` names a patch by its path only, so
a change to a file under `patches/` changes no lockfile line, and a checkout
that installed before merging such a change keeps the old patched copy until
it runs `bun install` again. Its tests of the patched behaviour then fail there
and nowhere else, including when the file runs alone (flake
[10202](../tests/flaky-tests/native-agents-and-transcripts/10202-virtuoso-upward-hold-stale-patched-install.md)).
The check reads linked installs, verifies exact version pins and checks each
patched hunk at its target lines, including surrounding context. It also checks
that files deleted by a patch are absent. The remedy is
`mise exec -- bun install`. In the guard stage it also fails when `bun.lock`
resolves a version of a patched package that no patch covers, such as a newer
copy that only an upgraded library depends on; recreate the patch for that
version or remove it. The focused runner (`mise run test:files`) checks
the selected suites' installs before launching Bun. Refresh dependencies after
a patch change before running other test files directly with Bun.

The guards' fixture tests
stay in the unit suite (`tests/unit/source-guards.test.ts`,
`dom-absence-scan.test.ts`, `inheritance-chains.test.ts`, `raw-console.test.ts`,
`retired-todo-citations.test.ts`, `private-names.test.ts`, `instruction-file-size.test.ts`, `test-suite-ownership.test.ts` and the guard-specific ones), and the root group
leaves the three register test files out once the stage has passed in the same
run. The stage runs whenever the root group is selected, outside the slow tier,
without host admission: it is one short process, like lint, and queueing it
behind another worktree's suite would defeat running it first. Set
`ORKESTRATOR_TEST_SKIP_GUARDS=1` to skip it, for a rerun after it passed or
when only the test groups' result matters. `mise run check` runs it between
lint and typecheck.

## Where tests live

Put a test in the package that owns the code it exercises, so it runs with that
package's preload and is typechecked by that package's configuration:

| Code under test | Test location | Runtime |
| --- | --- | --- |
| `apps/backend/src` | Beside the source, or `apps/backend/tests/` for multi-module integration suites and shared fixtures | Node-only preload |
| `apps/desktop/electron` | `apps/desktop/tests/` (a few older suites sit beside the source) | Node-only preload |
| `packages/*`, `bridges/*` | Beside the source | Node-only preload |
| `apps/web/src` | Beside the source; older renderer suites remain under `tests/unit/` | Happy DOM and renderer mocks |
| Repository scripts, release configuration, documentation and cross-package contracts | `tests/unit/` | Happy DOM and renderer mocks |

The root group runs in two invocations (efficiency item 3004, V-7). The
**node set**, the checked-in list in `scripts/root-node-test-files.ts`, runs
with `ORKESTRATOR_TEST_NODE_ONLY=1`: the root preload (`tests/root-preload.ts`)
then loads only `tests/setup-node.ts`, with no Happy DOM and no renderer mocks.
Every other root file is in the **DOM set** and loads Happy DOM and
`tests/setup.ts`, as the whole tree used to. A file is in the node set only
because it ran green that way (`bun scripts/classify-root-test-files.ts`),
never by reading its source. A new file runs in the DOM set until the
classifier moves it, so it cannot land in the wrong set by default; rerun the
classifier with `--write` now and then to move new node-only files over.

Reading a guarded global such as `document`, `Node`, `localStorage`,
`KeyboardEvent` or `FileReader` in a node-set file raises
`NodeOnlyDomAccessError`. Remove the file from the list or run
`bun scripts/classify-root-test-files.ts --write <test-file>`. Dependency
probes such as `typeof document` inside `node_modules` still read
`undefined`. The aggregate, its documentation register guard stage,
`mise run test:files` and the rerun of a failing file use the same
classification. A plain `bun test <file>` from the repository root loads
the DOM preload. Set `ORKESTRATOR_TEST_NODE_ONLY=1` to select the node
preload. When root has one worker, the aggregate holds one admission
ticket across both invocations.

Happy DOM replaces `fetch`, `Response`, `AbortController` and the timer and
microtask queues, and it reports errors thrown from its queues instead of
letting them become uncaught exceptions. A server-side test in the DOM set is
not exercising the runtime the code ships in.
`tests/unit/test-suite-ownership.test.ts` therefore rejects root tests that
import backend or desktop sources.

The same guard gives every test file exactly one owner. It derives the owners
from what actually runs: the aggregate's groups (`buildConcurrentGroups` in
`scripts/test-all.ts`) and each package's test selectors, not a list kept
beside them. A new test file that no suite selects, or that two suites select,
fails it.

### Controlled time

Wait for an explicit signal, not wall time. A slow host must never be able to
fail a test that is still making progress, so the shared preloads
(`tests/setup.ts`, `tests/setup-node.ts`) raise Bun's default per-test and
hook budget from five seconds to 60 through `tests/default-test-timeout.ts`.
That budget is a hang watchdog, not an assertion: do not add a shorter test,
hook, poll or `waitFor` deadline to a wait that ends on a real signal. Bun
applies a preload's default only to the first file of a non-isolated process,
so pass `--isolate` to an ad hoc multi-file or `--rerun-each` run (every suite
script already runs `--parallel`, which isolates). A file that needs a
different budget sets it with `setDefaultTimeout`; `--timeout` on the command
line is overridden by the preload.

The preloads also set umask 022 (`tests/pin-umask.ts`), so a fixture's file
modes do not depend on the host: a portable worker runs under 077.

Prefer injecting time. A module that arms a debounce, deadline, retry or poll
takes an optional timer seam (`TimeoutTimers`, `IntervalTimers` or `Timers`
from `@orkestrator/protocol/timers`, or its own interface of the same shape)
and uses the runtime's timers when none is given. Tests pass a `ManualClock`
(`@orkestrator/protocol/testing/manual-clock`), which implements all of them:
`advance(ms)` runs every timer due in that span in due order, `advanceAsync(ms)`
yields a bounded 50 microtask turns before the first timer and after each
callback. Pass a custom settle function that awaits an explicit completion
signal when the next timer must wait for asynchronous work.
`pendingCount()` and `pendingDelays()` show what is armed, which is the
evidence a negative assertion needs. Adding the seam never changes a production
default; `startPaneLayoutPersistence({ timers })` and the parent watchdogs are
examples. `FakeIntervals` (`@orkestrator/protocol/testing/fake-intervals`)
predates it and still serves interval-only owners.

When a seam is awkward (a timer armed deep inside a rendered tree), capture the
delay with `installControlledTimeout` (`tests/helpers/controlled-timeout.ts`,
tested by `tests/unit/controlled-timeout.test.ts`). It intercepts only timers
scheduled at one exact delay, leaving Testing Library, promises and unrelated
timers real, and it throws when more timers are pending at that delay than
expected (by default one, which suits a debounce) so a colliding module is not
captured by accident. `advance()` runs the captured timers, `pendingCount()`
says whether one is armed, and `restore()` reports any it drops. The
`GlobalSettings`, `PersistentTerminal`, `AddProjectDialog` and desktop
`BackendProcess` suites use it.

- Never use a fixed date as "the future" or "just now" against the real clock:
  the test fails on every branch once the date passes. Use fixed dates in a known
  order, an injected `now`, or dates made from one base time
  ([case 11051](../tests/flaky-tests/web-ui/11051-fixed-date-used-as-the-future.md)).
- A negative assertion needs evidence that its deadline has passed or cannot
  arrive: advance the captured timer, or show that none is armed. Do not
  shorten a sleep without that.
- Fake time in the parent cannot advance a child process; use an explicit
  completion signal or a controllable fixture boundary instead.
- Avoid global fake time across a real HTTP handshake.
- Never run all timers on loops that re-arm themselves (retries, polling).
- Install controlled time before rendering, advance inside `act`, settle the
  promises the advance triggers, and restore real time even when an assertion
  fails.
- Do not swap a sleep for an async query that waits the same wall time, and
  never change a production debounce or retry constant to make a test cheaper.
- When the signal a test needs does not exist, add it to the product rather
  than guessing with a timer. These exist for that reason (to-do 8302, retired 2026-11-16):
  `DiffStatsService.fileListCurrency(id)` says when an environment's cached
  file list is current, so a read would reuse it; a `--wait` CLI client writes
  an `observing` record on stderr once it holds its receipt
  ([public-cli.md](../architecture/public-cli.md#output-and-exit-codes)); and
  the backend writes one `orkestrator-backend-startup` line per startup phase
  before its ready line, so a boot test can fail on no progress instead of on
  one deadline ([backend-runtime.md](../architecture/backend-runtime.md)).
- A file that exists may still be empty: `writeFileSync` and a shell's `>`
  create it before they write to it. Read a PID that another process publishes
  with `waitForPublishedPid` (`tests/helpers/published-pid.ts`). An empty file
  read as a number is 0, and `process.kill(0, 0)` always succeeds.
- A browser spec that measures a short animation holds it still first
  (`e2e/held-time.ts`). On a busy host the animation is over before the test
  reads it.
- A shared test harness registers its hooks in a function that each suite
  calls, not when it is imported. Bun evaluates an imported module once per
  process, so hooks registered by the import are missing from the later repeats
  of `--rerun-each`.

The `sleep-before-negative-assertion` source guard
(`tests/unit/source-guards.test.ts`) refuses a new fixed sleep followed by a
negative or exact-count assertion; `sleep-before-positive-assertion` refuses
one followed only by checks that something happened, which fail on a loaded
host while the work is still running. Their siblings refuse released ports
and small fake pids. (A `subprocess-without-budget` guard used to require a
per-file budget on tests that start processes; the shared 60 s default
replaced it.) Existing offenders
sit in a baseline that only shrinks; see
[linting.md](linting.md#source-guards).

### Rendering inside a node scope

Components that read per-node state (`useScopedStore`, `useNodeScope`, from
`apps/web/src/lib/node-scope/`) need a `WindowScopeProvider` and a
`NodeScopeProvider` above them; outside one they throw in tests on purpose.
Render them with `renderInNodeScope` (`apps/web/src/test/render-in-node-scope.tsx`):

```tsx
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";

afterEach(cleanupNodeScopes);

const client = new FakeNodeClient({ invoke: { list_environments: [] } });
const { scope } = renderInNodeScope(<EnvironmentList />, { client, role: "leaf" });
client.emit("resource-changed", { kind: "environment" });
expect(client.calls("list_environments")).toHaveLength(2);
```

- Each call creates its own `WindowScope` and node scope, never the app's, so
  tests share no scope state. Options: `nodeId`, `role` (`command` by
  default), `client`, and `windowScope` to render a second node beside the
  first.
- `FakeNodeClient` answers `invokeRaw` from its invoke map (a value or a
  function of the arguments; an unmapped command rejects), records
  `invocations`, delivers `emit(event, payload)` and `emitTerminalOutput`
  synchronously, and exposes `connection` and `domains` as settable signals
  plus `listenerCount()`.
- Call `cleanupNodeScopes()` in `afterEach`. It unmounts what the helper
  rendered and disposes each window scope, which stops every scoped service and
  releases byte-budget reservations (invariant 15). Unmounting alone never
  disposes a scope (invariant 2). A test that opens scopes without the helper
  disposes its own `WindowScope`; one that touches the app's window scope
  calls `resetWindowScopeForTests()`.
- Plain modules take the scope explicitly, so their tests need no React:
  open a scope with `new WindowScope().open({ role, client })` and pass it.
- A per-node store (`scopedStoreHook`) read under `renderInNodeScope` reads
  the rendered scope. Seed it with `scope.store(def).setState(...)`. Its hook
  has no statics, and a component that reads it throws outside a provider in
  tests (plan item 3018). The per-store recipe, including the tests, is
  [node-scopes.md](node-scopes.md#tests).
- A component suite that mocks `@/lib/backend` renders with
  `renderInAppCommandScope(ui, options)` (or `renderHookInAppCommandScope`,
  or wraps a `renderToStaticMarkup` element in `InAppCommandScope`) from the
  same module, and seeds or reads stores with `appCommandStore(def)` from
  `@/test/app-command-store`: the providers are the app's own window and
  command scope, so the component reads a provider as it does in the app
  while the suite's seeds and mocks still apply. It disposes nothing; the
  suite resets the app's scope with `resetWindowScopeForTests()` as before.

### A native agent session as one projection

`useNativeAgentSession` reads a session only through the progressive views
(transcript, session state and discovery, each with its own token); a backend
without them is reported as too old, never read another way. A suite about
the tab's behaviour (composer, approvals, steering, coordinator panes) feeds
it through `createNativeAgentSessionBackend`
(`apps/web/src/test/native-agent-session-backend.ts`): describe the session
as one `NativeAgentSessionProjection` (or `null`), and spread the returned
`api` into the suite's `@/lib/backend` mock. It splits the projection the way
the backend does, answers `unchanged` while a domain's content is the same,
shares one projection read between the requests of one refresh, and pages
the rows `readHistory` returns behind "Load earlier messages". Its `api`
entries are mocks, so a suite can assert on the reads.

- A store write is not a backend update: the next read installs what the fake
  backend holds. To change the session mid-test, change what `readProjection`
  answers (`AgentNativeTab.test.tsx`'s `publishProjection` does both).
- A view whose provider session is not the tab's (`initialProviderSessionId`)
  is ignored, so give a test's projection the session id its tab names.
- Transcript and session state land separately; assert a combined outcome with
  `waitFor`, not right after one of them.
- Poll cadence runs on the read coordinator: install
  `installFakeReadCoordinator()` and `clock.advance(…)` rather than waiting
  for a real 500 ms or 1.5 s poll.
- Bun 1.4's `toMatchObject` writes its asymmetric matchers
  (`expect.objectContaining`, …) into the received object. Never point it at
  live store state the component is still rendering; read the field instead.

### Agent CLIs on `PATH`

Default and slow-tier tests must not reach the network or a provider login. A
backend path that resolves an agent CLI (`resolveCodexBinary` and its siblings
in `commands/agent-support.ts`) checks the managed copies first
(`toolchainBinDir`, `<resourceRoot>/bin`, `<appRoot>/binaries`,
`<appRoot>/bin`) and then falls back to the bare name, so `PATH` decides. CI
puts the pinned Codex on `PATH`, and a developer's `PATH` usually has a
signed-in one. Launching an environment with a prompt runs first-prompt naming
(`codex exec`), so a fixture that can reach it must supply a stub:

- `createPublicApiHarness` (`apps/backend/src/core/public-api/test-support.ts`)
  writes a slug-writing stub at `<root>/bin/codex` and logs each call;
  `harness.namingCalls()` returns them.
- The command fixtures (`apps/backend/tests/command-fixtures.ts`) offer
  `isolateCodexBinaryLookup`, `withFakeCodex` and `codexSlugScript`.

Do not prepend a stub to `PATH` for the whole suite: tests run in parallel
workers and some change `PATH` themselves.

`mise run typecheck` covers every location: package tests through each
package's typecheck script (`tsconfig.test.json` in the backend and desktop),
root tests and `scripts/` through `tests/tsconfig.json`, and the browser and
agent specs through the two `e2e` configurations. Test code uses the same
strict options as the code it tests.

## Backend ownership scenarios

For each Backend ownership migration (01–13), use the
[ownership checklist](../architecture/backend-ownership.md#review-checklist)
and add cases to the domain's owning Bun suite. Record which cases apply and
why any omitted capability, such as stopping an atomic write, does not exist.
Run the reference tests with

```bash
mise run test:files -- apps/backend/src/core/public-api/backend-ownership.test.ts tests/unit/backend-ownership.test.ts tests/unit/backend-ownership-git.test.ts
```

In `apps/backend/src/core/public-api/`, use `setup()` from `test-provider.ts`
for a temporary database, real registry and controlled agent. Register
`afterEach(cleanupSessionHarnesses)`. Stub external effects before dispatch.
Use `ownership-test-support.ts` for independent stateless callers, or pass
your domain's own client factory to `checkColdReaders`. Each reader must
start with only its authority and stable lookup identifiers. Read through
the actual entry points and compare shared facts, allowing different
redaction and available actions by authority. `operator(harness, { authority })`
calls as a Control MCP credential, so a test can show another authority is
refused.

| Scenario | Exercise and required evidence |
| --- | --- |
| Inactive environment | Accept work in A, read B, advance the provider in A without delivering events, then return to A. Verify progress and no abort. |
| Late second client and reload | Use `checkColdReaders(connect, read, expected, previous)` with independent expectations. Pass as `previous` a client that rendered a view (`render`) before the change: the reload phase checks that view is stale, then reloads that client. Recover the stage, prompt identity and revision, failure and allowed actions as applicable. Exercise a recovered control and confirm the next snapshot reflects it. |
| No connected clients | Disconnect all observers, advance the fake dependency, and drive the owner's normal background pass. The renderer sends nothing when a view unmounts, so a torn-down view is a caller that stops calling. For public operations, `reconcileOffline` checks storage before a status read can repair it. |
| Competing writes | Hold one side effect at a deferred boundary while another caller submits different intent under the key. Race two revisioned writes from the same base. Assert conflict, one winner and its stored value. |
| Lost acknowledgement | Use `checkLostAcknowledgement`: the request runs but its reply is lost (`callLosingReply`), so the retry has only the original key and intent. It compares the replayed operation ID with the ledger and counts real provider calls. Withhold outcome evidence separately and assert unknown survives replay. |
| Explicit stop | Disconnect the initiator. Target the accepted run from another caller. Verify one provider abort and a terminal snapshot after acknowledgement. |
| Partial failure | Fail a later step after a confirmed effect. Verify the completed step, error and safe recovery state through a fresh read. Count effects again after replay. |
| Backend restart | Shut down services and use `harness.restart()` over the same directory. Reinstall fakes before reads and clean up the replacement in `finally`. Test both in-flight and settled recovery. |

The reference tests use registry calls without event delivery. They exercise
the CLI-facing public action and renderer-facing commands at the backend
boundary. For a renderer migration also run the [browser cycle](agent-testing.md)
with a genuine switch and reload. Use a credential-free fixture and fake
providers for routine validation.

## Focused test commands

Bun 1.5 returns a promise for `.resolves`, `.rejects` and `.toThrow()` on an
async function. Await the assertion or return it from the test so a failure
is observed before teardown.

The standard focused form uses `test:logged`, which also places the command
under the output bounds and watchdogs described below. Because the wrapper is a
mise task, its nested `bun` uses the repository-pinned version. Pass an explicit
path and a bounded worker count:

```bash
# Root test
mise run test:logged -- --name root-example -- \
  bun test ./tests/unit/example.test.ts \
  --parallel=1 --only-failures

# Web test, using the web package's working directory
mise run test:logged -- --name web-example -- \
  bun test --cwd apps/web ./src/path/example.test.tsx \
  --parallel=2 --only-failures

# Backend test with the Node-only preload used by its package script
mise run test:logged -- --name backend-example -- \
  bun test --cwd apps/backend \
  --preload ../../tests/setup-node.ts ./src/core/example.test.ts \
  --parallel=1 --only-failures

# Desktop test, likewise from its package directory
mise run test:logged -- --name desktop-example -- \
  bun test --cwd apps/desktop \
  --preload ../../tests/setup-node.ts ./tests/example.test.ts \
  --parallel=1 --only-failures

# One bridge test
mise run test:logged -- --name codex-bridge-example -- \
  bun test ./bridges/codex-bridge/src/example.test.ts \
  --parallel=1 --only-failures
```

### Opt-in Pi ChatGPT default-model check

`bridges/pi-bridge/src/agent-session-chatgpt-live.test.ts` sends one real
provider prompt through `createSession`, `ensureSession` and `dispatchPrompt`,
with no saved default, host fallback or model override. It requires a current
`openai` ChatGPT OAuth credential; a legacy `openai-codex` credential cannot
substitute. The test is skipped in normal suites. To opt in:

```bash
ORKESTRATOR_PI_CHATGPT_LIVE=1 \
  mise run test:logged -- --name pi-chatgpt-live -- \
  bun test ./bridges/pi-bridge/src/agent-session-chatgpt-live.test.ts \
  --preload ./tests/setup-node.ts \
  --preload ./bridges/pi-bridge/src/testing/test-isolation.ts \
  --parallel=1 --only-failures
```

By default it reads `~/.pi/agent/auth.json`. Set
`ORKESTRATOR_PI_CHATGPT_AUTH_FILE` to use a disposable login's auth file.
Only the `openai` credential is copied into a temporary agent directory; the
refresh token is replaced so the test cannot rotate the source credential.
The access token must have at least ten minutes remaining. The test checks
the selected model and an error-free provider answer, then removes its
temporary home, settings and sessions. It does not read or change host settings.

### Opt-in preview checks

Service preview checks that need Docker, a pinned framework, or a real
browser are skipped unless their variable is set. They use throwaway data
directories, CAs, and owner labels. Install the Vite fixture into an isolated
copy first (see `test-fixtures/preview-vite/README.md`).

```bash
# Real Docker: same-port containers, host decoy, recreation, docker exec relay.
# The image is required; the relay image defaults to it.
ORKESTRATOR_TEST_DOCKER_PREVIEW_IMAGE=orkestrator-v2:latest \
  mise run test:logged -- --name preview-docker -- mise run test:preview:docker

# Real Chromium, Firefox and WebKit against private preview origins.
# The task installs the pinned engines first. On Linux without apt (Arch), WebKit
# lacks ICU 74, libxml2 2.9 and flite, so it also prepares and uses the private
# directory of mise run test:preview:webkit-libs (checksummed Ubuntu libraries, no
# system change). With PLAYWRIGHT_BROWSERS_PATH set it installs nothing and uses that.
# Add the Vite variable for HMR and the Next.js one for the app-router fixture
# (installed copies of test-fixtures/preview-vite and test-fixtures/preview-next);
# --project=firefox or --grep can narrow the run.
ORKESTRATOR_TEST_PREVIEW_VITE_DIR=/tmp/preview-vite \
ORKESTRATOR_TEST_PREVIEW_NEXT_DIR=/tmp/preview-next \
  mise run test:logged -- --name preview-browser -- mise run test:preview:browser

# Loopback route latency for the evidence log (prints one [preview-bench] line)
mise run test:preview:bench
```

The helper serializes setup and publishes immutable WebKit generations through an
atomic symlink swap. It remembers the source cache, so setup can be rerun after
exporting its output (including with `--force`). `PLAYWRIGHT_BROWSERS_PATH=0`
(package-local browsers) is explicitly unsupported: unset it before setup.

Retired generations stay on disk so an already running browser can finish.
When **all users of this private cache are stopped**, run
`mise run test:preview:webkit-libs -- --prune` to remove superseded revisions,
retired generations and abandoned staging copies. This is also required with
`--force --prune` to migrate an older private cache containing a real WebKit
directory instead of a symlink. Do not prune during browser tests. If a setup
process crashes while holding `.prepare-lock`, confirm that process has stopped
before removing that lock directory and retrying setup. A setup stopped with
SIGTERM or Ctrl-C removes its own lock and partial copy.

The transcript-artifact engine tests (`content-server.engines-webkit-*.test.ts`)
need no variable: when the installed WebKit cannot start for lack of libraries,
they prepare this copy themselves (about 25 MB of downloads the first time) and
run from it. If that fails they fail, naming the missing libraries and the
command above. They are skipped only when WebKit is not installed at all.

The preview suite uses a browser-local loopback proxy, throwaway certificates
and fresh contexts; it changes neither system DNS nor the trust store. Chromium
pins the test leaf. Firefox and WebKit bypass certificate validation only in
those contexts. WebKit engine coverage does **not** qualify shipping Safari or
iOS. The suite covers sibling reads/frames, visible links, hostile workers,
same-service iframe returns through a synthetic external identity provider,
`srcset`, source maps, SPA deep links and history, IndexedDB,
BroadcastChannel, Cache and worker isolation, frame and popup handling,
an IPv6-only (`::1`) service, and upstream connection reuse and its closing on
revocation and endpoint generation change (`upstream-pool.spec.ts`).

With the Vite variable set, `vite-page-load.spec.ts` (Chromium only) also
prints one `[preview-page-load]` line: medians of page-load time, requests,
304s, bytes and upstream connections through the private origin.
`ORKESTRATOR_TEST_PREVIEW_VITE_PAGE` picks the page,
`ORKESTRATOR_TEST_PREVIEW_LOAD_SAMPLES` the samples, and
`ORKESTRATOR_TEST_PREVIEW_POOL_OFF=1` turns connection reuse off for an A/B
comparison.

Live Tailscale Serve header preservation is a separate opt-in transport check:

```bash
ORKESTRATOR_TEST_TAILSCALE_SERVE_METADATA=1 \
  mise run test:logged -- --name tailscale-metadata-live -- \
  bun test --cwd apps/backend ./src/tailscale-serve-metadata.test.ts --parallel=1
```

It requires a signed-in tailnet node with HTTPS enabled and unused HTTPS port
18443 (`ORKESTRATOR_TEST_TAILSCALE_SERVE_PORT` overrides it). It creates a
synthetic loopback metadata receiver and a temporary, tailnet-only Serve root
handler. Existing listeners are refused, teardown removes only that handler,
and no tailnet names or credentials are recorded. It verifies `Sec-Fetch-Site`,
`Sec-Fetch-Mode`, `Sec-Fetch-Dest` and `Sec-Purpose` (including prefetch/prerender)
arrive unchanged, then evaluates the read policy on the received headers.
This is transport evidence; wildcard DNS, preview certificates and a browser
through `publicPort` still need the real deployment qualification in
[the two-machine runbook](preview-two-machine-runbook.md#5-publication-from-the-second-machine).

These opt-in scenarios do not run in `mise run test` or in CI. The preview
spec-loading check runs in the default suite; the live metadata case is
reported as skipped unless its opt-in variable is set.

The real Electron window with the desktop tunnel on needs no variable: it is
`e2e/agent-testing/service-preview-electron.spec.ts`, part of
`mise run test:agent:electron`. It launches Electron on a disposable
agent-test profile with `ORKESTRATOR_PREVIEW_TRANSPORT=1` (agent-test backends
keep that variable and `ORKESTRATOR_PREVIEW_RELAY`) and two preview-app
fixtures. Run it alone with
`bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron.spec.ts`.

Seeded entry-port services in local environments have their own spec in the
same suite, `e2e/agent-testing/service-preview-seeded-electron.spec.ts`. It
gives the fixture project an `entryPort` and a `run` command, creates two local
environments, and checks the wait state, two servers on one port with the
port-move offer, a restart, agent links and framework hints in the real window
([browser-previews.md](../architecture/browser-previews.md#local-environments)).
It also runs headless on Linux through `playwright.electron-headless.config.ts`
with `ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1`. Both specs launch Electron through
`e2e/agent-testing/service-preview-electron-launch.ts`.

Record results in the evidence log of
[0042-service-preview-rollout.md](../todo/previews-and-annotations/0042-service-preview-rollout.md#evidence-log).

### Opt-in annotation checks

A real desktop capture into a container environment is skipped unless its
variable is set. It uses this worktree's development image, creates its own
container environment on the spec's disposable profile and deletes it.

```bash
mise run docker:build:dev --profile <p>
ORKESTRATOR_AGENT_TEST_ELECTRON_CONTAINER=1 \
  mise run test:logged -- --name electron-source-hints -- bunx playwright test \
  --config e2e/agent-testing/playwright.electron.config.ts \
  web-annotations-electron.spec.ts -g "source hints"
```

### Opt-in design checks

Design export from a real running container (the shipped helper over
`docker exec -i`, `/workspace` on a `volume-nocopy` named volume, interrupted
by killing the client, stopping or restarting the container and emptying the
workspace) is skipped unless its image variable is set. The container and
volume carry a throwaway owner label and are removed by id. The Linux Engine
qualification workflow (`container-live-qualification.yml`) runs it on amd64
and arm64 with each job's own image.

```bash
ORKESTRATOR_TEST_DOCKER_DESIGN_IMAGE=orkestrator-v2:latest \
  mise run test:logged -- --name design-export-container -- bun test --cwd apps/backend \
  ./src/core/design/export-container.test.ts
```

The same export into a container Orkestrator created (its network-policy
entrypoint, cloned workspace and lifecycle) is the Docker fixture case
`e2e/agent-testing/design-container-export.spec.ts`: round trip, a container
stopped outside Orkestrator, then an Orkestrator restart and a fingerprinted
replace. It runs with the other Docker fixture specs, or alone:

```bash
mise run dev:test --profile <p> --fixture --fixture-environments local,container
ORKESTRATOR_AGENT_TEST_PROFILE=<p> ORKESTRATOR_AGENT_TEST_DOCKER=1 \
  mise run test:logged -- --name design-container-export -- bunx playwright test \
  --config e2e/agent-testing/playwright.browser.config.ts design-container-export.spec.ts
```

Mixed-version qualification (this checkout against published releases: the
design-canvas, slash-command and per-domain command-node runners, the
older-release launcher and their weekly workflow) was retired on 2026-11-14,
when every machine and client began updating together (to-do 8108). The
remote goal hold, two backends of this checkout, still runs weekly
(`.github/workflows/remote-goal-hold.yml`):

```bash
mise run test:logged -- --name remote-goal-hold -- mise run qa:remote-goal-hold -- \
  --report output/agent-testing/remote-goal-hold/report.json
```

`e2e/DesignCanvas.spec.ts` takes `ORKESTRATOR_E2E_DESIGN_CPU_THROTTLE=<rate>`
(CDP `Emulation.setCPUThrottlingRate`, Chromium only) to slow the page instead
of loading the host when chasing a timing flake.

### CLI scenarios

The published client has targeted scenarios that start isolated backends
through the packaged launcher (disposable data and worktree roots, no Electron
or Vite), drive the packaged `orkestrator` executable with argv only, assert on
JSON envelopes and authoritative state, and clean up what they created. The
package suite already runs a subset (`packages/cli/tests/cli-client.test.ts`);
the full matrix is a separate task:

```bash
# Credential-free: read-only, local-lifecycle, retry-and-retention,
# setup-failure, client-exit, exec, lost-response, wrong-profile, project-cascade,
# project-init (container runs add foreign-owner and drop the local-only ones)
mise run test:logged -- --name cli-scenarios -- mise run test:cli:scenarios

# One scenario, keeping its root for inspection on failure
mise run test:cli:scenarios -- --scenario exec --keep-on-failure

# Opt-in, credentialed, real tokens: one bounded turn plus a follow-up
ORKESTRATOR_SCENARIO_MODEL=gpt-5.6-sol \
  mise run test:cli:scenarios -- --scenario live-session --provider codex

# Container variants against this worktree's own image (never `latest`);
# docker:build:dev prints the tag it built
mise run docker:build:dev
mise run test:cli:scenarios -- --environment-type container \
  --docker-image orkestrator-v2:dev-<worktree hash>

# The same, on a host whose Docker address pools are full (every start fails
# with resource-exhausted): the test-only shim retries only owner-labelled
# network creates on an unrouted /29 in 172.16.240.0/22
ORKESTRATOR_QUALIFICATION_DOCKER="$(command -v docker)" \
PATH="$PWD/apps/desktop/scripts/dev/docker-qualification-bin:$PATH" \
  mise run test:cli:scenarios -- --environment-type container \
  --docker-image orkestrator-v2:dev-<worktree hash>
```

`live-session` installs the selected provider's pinned binary into the
scenario backend's toolchain (`toolchain install --tool`, five-minute timeout)
before `serve`, and never falls back to `PATH` or the host's copy, so every run
uses exactly the pinned version and needs network access for the download
(OpenCode is about 180 MB).

Scenario backends, and the CLI package tests that start a packaged backend,
run with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. That skips the boot
host-reachability check: each backend is a new Docker owner stopped seconds
after `ready`, so its Linux probe network would belong to an owner nothing
reaps. A later on-demand check (a container scenario on a rootless daemon, a
workflow preflight) still runs. A scenario that needs the boot check passes
the variable through its own `env`.

The Electron specs under `e2e/agent-testing/` do the same through
`electronSpecEnvironment` (`e2e/agent-testing/electron-spec-environment.ts`):
every launch, Playwright's `electron.launch` or a bare spawn of the Electron
binary, builds its `env` there (`packagedLaunchEnvironment` calls it), which
sets the variable to `off` unless the spec passes its own value. The runner's
own value is ignored. `ORKESTRATOR_AUTOMATIC_TOOL_INSTALL` is `off` there by the
same rule, so a backend that is not agent-test flavoured does not download the
real agent tools over a spec's fakes. Agent-test backends keep the variable
(`AGENT_TEST_SAFE_ENV_NAMES`). `tests/unit/electron-spec-environment.test.ts`
fails on a launch that builds its `env` any other way, including one with no
`env` at all. Besides the leaked network (todo 7470), the probe's container
can make Chromium abort the window's Vite module loads (flake 2340), and on a
host whose firewall drops Docker traffic the check's result dialog opened
mid-test and took keyboard focus (flakes 0620, 4250). No Electron spec runs
the boot probe now; the dialog itself is covered by
`ContainerHostReachabilityNotice.test.tsx` and the browser specs that close it,
and `dismissStartupDialogs` still closes it for a spec that turns the probe on.

`mise run test:agent:browser:isolated` includes `e2e/agent-testing/cli-ui.spec.ts`
(CLI changes seen by an open and a reloaded renderer). Its live question and
approval tests start their run on `ORKESTRATOR_AGENT_TEST_LIVE_CLI_AGENT`
(default `claude`; `ORKESTRATOR_AGENT_TEST_LIVE_CLI_MODEL` pins a model) and
need a profile started with that provider's credentials. The approval test
sets the environment's execution policy to ask (a host session otherwise
auto-approves):

```bash
mise run dev:test --profile qa-cli-live --fixture --credential-source opencode --agent-platforms opencode
ORKESTRATOR_AGENT_TEST_PROFILE=qa-cli-live ORKESTRATOR_AGENT_TEST_LIVE_CLI=1 \
  ORKESTRATOR_AGENT_TEST_LIVE_CLI_AGENT=opencode \
  mise run test:agent:browser -- e2e/agent-testing/cli-ui.spec.ts
mise run dev:stop --profile qa-cli-live && mise run dev:reset --profile qa-cli-live
```

The run manifest (IDs, exit codes, stages and, for a live turn, the pinned and
reported model; for a live scenario also the token counts and priced spend its
backend recorded, in `results[].usage` — no prompts, credentials or
environment names) is written to `output/cli-scenarios/<run>/manifest.json`.
The backend records a turn's usage when it records how the turn ended and on
every session-state read, so a run whose last turn is a `session start` counts
it too (to-do 7815, retired). Record live results in the
[evidence log](../todo/cli-and-slash-commands/0014-cli-qualification.md#evidence-log), against the coverage
table in [cli-testing.md](cli-testing.md#coverage-by-layer).
See [public-cli.md](../architecture/public-cli.md#targeted-scenarios).

To drive a running `dev:test` profile with the CLI during manual or agent QA,
follow [cli-testing.md](cli-testing.md).

For an intentionally unlogged interactive invocation, use `mise exec -- bun`
rather than an ambient Bun installation. Agent-operated validation should use
the logged form above.

Use `--parallel=1` when reproducing a failure or when the file owns a process,
port, or other shared fixture. Use `--parallel=2` for a small independent set.
The aggregate runner owns larger worker allocations; do not copy its maximum
into every command running alongside it.

A test that needs a port binds port 0 in the component under test and reads the
bound port back, or keeps its own probe server bound until the port's owner
takes over. Binding port 0, closing the server and handing the number on lets
another process take the port first. Where a component must be told its port
before it starts, take the number from `freeLoopbackPort` or `freeLoopbackPorts`
and call `releaseLoopbackPorts` once the server has stopped, in `afterEach` or
in the helper that stops it. They pick from 32000–32767, below the default
ranges Linux and macOS assign ports from and above the blocks reserved for
environments, and claim each port so that no other caller on the machine gets it
until it is released or the process ends. Where the port has to come from the
system's own range, retry on `EADDRINUSE` with `retryOnAddressInUse`. All are in `@orkestrator/protocol/testing/ports`. The
`released-port-rebind` source guard refuses new instances ([linting.md](linting.md#source-guards)).

`--parallel` isolates test files. A test that passes only after a sibling file
has installed a mock or global is not self-contained and should be fixed. Do not
reach for `--no-isolate` to preserve that accidental dependency.

Do not add Bun's `--no-orphans` flag indiscriminately. Some validation tests
intentionally spawn helpers that outlive their immediate parent long enough to
exercise supervision and cleanup. The repository runner instead places each
group in its own process group and terminates that whole tree if a watchdog
fires.

### Recurring-work harness

`apps/backend/scripts/recurring-baseline.ts` counts how often the backend's
recurring owners attempt work and the physical work that implies. Run it when
a change touches a cadence, a cache or join, admission, or a workflow or
observation driver (see [recurring-work.md](../architecture/recurring-work.md)).
It takes about 30 s and needs no Docker, Git remote, GitHub or provider.

```bash
# Print a fresh artifact; --out writes it, --overhead adds a real-time
# recorder cost measurement that comparisons ignore
mise exec -- bun apps/backend/scripts/recurring-baseline.ts \
  --out output/benchmarks/recurring-before.json

# After the change: list every counter that moved, or exit 1 on any difference
# to prove a change is observation-only
mise exec -- bun apps/backend/scripts/recurring-baseline.ts \
  --compare output/benchmarks/recurring-before.json --fail-on-change

# The harness's own determinism test
mise run test:logged -- --name recurring-baseline -- \
  bun test --cwd apps/backend \
  --preload ../../tests/setup-node.ts ./tests/recurring-baseline.test.ts \
  --parallel=1 --only-failures
```

Generate the reference before making the change; no artifact is committed
(`output/benchmarks/` is ignored by Git).

- **Driven owners.** The real `DiffStatsService` (diff scans and Files-panel
  list and tree reads behind the `git-docker-scan` pool), `GitFetchScheduler`,
  `ContainerGitFetchPolicy`, `PrMonitorService` (with a seeded jitter source)
  and `ClaudeStatePollManager` run on a manual monotonic clock with a fresh
  content-free recorder per scenario. Fake Git, `gh` and Docker seams charge
  the work units the production scanners perform per call (`PHYSICAL_COST` in
  `recurring-baseline-harness.ts`; update it alongside a scanner change).
- **Phases.** A 30 s startup phase and a separate 10 min warm-idle phase,
  longer than the 5 min fetch cooldowns. Each client models the Files panel
  open on the first environment, refreshing list and tree every 5 s.
- **Scenarios** (`DEFAULT_SCENARIOS`) vary environment count (1, 10, 50),
  local and container mix, 0 to 2 clients, PR mix (none, or cycled none,
  open, terminal) and 0 or 200 completed workflow records per store; ids such
  as `env10-mixed-c2-pr-wf200` encode those choices.
- **Modelled, not driven.** The activity jobs (native sweep, launch and queue
  scans, Claude state, tmux queues, mail, renames, coordinator repair,
  retention, lease expiry, tab cleanup) are reported under `modelledIdle` as
  nominal attempts from their catalogue cadence, never mixed with driven
  counters.
- **Driven blocks.** `nativeObservation` (`recurring-baseline-native.ts`)
  runs the real native activity sweep and queue scan against fake providers,
  with shared observation (its rollback mode went with
  `ORKESTRATOR_NATIVE_OBSERVATION_SHARING`, todo 0048 task 13). `workflows` (`recurring-baseline-workflows.ts`)
  runs the real feature-planning, build-pipeline and multi-review
  supervisors over a temporary store in keyed mode, and feature planning and
  build pipelines also in rollback mode, on one manual clock. Rollback is what
  `ORKESTRATOR_KEYED_SCHEDULING_ROLLBACK` selects: the whole-store tick. Multi
  review has no rollback mode since its `WorkflowDueScheduler` was removed
  (todo 0048 task 13). Each domain reports `storageReads` (store content
  decoded, cached or not, and uncached row queries) beside `storageStats`
  (reuse of already-decoded records) and `storageBytes` (what those reads
  fetched from SQLite; cache-served reads fetch nothing). The test holds every attempt to a
  per-domain budget (`STORAGE_PER_ATTEMPT` in `recurring-baseline.test.ts`),
  so one extra read per pass fails it. `tmuxTabs`
  (`recurring-baseline-tmux.ts`) runs the real claude-tmux tab loop
  (`TmuxSession`) of one bound idle tab, local and in a container (no
  doorbell, a confirmed doorbell, and a confirmed doorbell on a tmux that
  refuses the `session-closed` ring), with mail presence asking every 2 s,
  and reports spawns per idle minute and presence's answers (efficiency plan
  3003).

It is a call-count model, not a profile. It does not measure durations, CPU,
RSS or I/O bytes; provider, transcript and storage cost behind the modelled
jobs; change-to-visible freshness against the
[latency budgets](../architecture/recurring-work.md#latency-budgets); renderer
polling other than the Files panel; or bridge-side recurrence. Those need the
live isolated profile tracked in
[0048-recurring-work-qualification.md](../todo/transcripts-and-observation/0048-recurring-work-qualification.md).
Live counters for a running backend come from `get_recurring_work_diagnostics`
or the `recurringWork` block of `/__orkestrator/metrics`.

#### Live idle A/B

`scripts/recurring-live-ab.ts` is the committed form of the live idle A/B.
Per arm and repeat it starts a disposable credential-free profile
(`dev:test --fixture --fixture-environments local,container
--no-agent-credentials --headless --no-host-seed`, with `DISPLAY` and
`WAYLAND_DISPLAY` unset and `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`; pass
`--host-seed` to seed toolchains and model caches from the host's
installation instead, or for a `--checkout` whose launcher predates
`--no-host-seed`), waits for `ready`, settles for 60 s, and then samples
`recurringWork` plus the backend and Electron processes' CPU time and RSS
every 30 s over a 6-minute window (longer than the 5-minute container fetch
cooldown). It then times edit-to-detection: it appends to a tracked file in
each fixture environment and waits for the `diff-scan` `changed` counter to
move. Probes start at random offsets across one 15 s container poll period,
so they are not phase-locked to the poll. Last, it counts `Unhandled promise rejection (continuing)` guard lines in
the profile logs, stops the profile with `dev:stop` and resets it with
`dev:reset`. Each invocation adds a unique suffix to its profile names and
checks the owned launcher PID and start identity before sampling, stopping or
resetting. SIGINT and SIGTERM cancel active waits and requests, then wait for
owned-profile cleanup before exiting (130 and 143 respectively). Existing or
unverifiable profiles are refused. `--keep-profiles` retains stopped state.

Freshness probes require a valid pre-write metrics baseline; failed baselines
and counter resets are reported as unusable, outside the latency percentiles.
Kind rates use their first and last observed samples and label shortened
intervals partial; kinds that disappear remain in the report. A reset or
disappearance inside an observed interval invalidates that rate.

Arms are `candidate` (defaults), `rollback`
(`ORKESTRATOR_KEYED_SCHEDULING_ROLLBACK=all`; native queues, backend activity
and Multi Review stay keyed and native observation stays shared in both arms,
since their rollback drivers and the observation-sharing switch were removed)
and `metrics-off`
(`ORKESTRATOR_RECURRING_METRICS=0`, CPU and RSS only). Build the CLI first; the
freshness probes use it.

```bash
mise run build:cli
mise exec -- bun scripts/recurring-live-ab.ts --arms candidate,rollback,metrics-off \
  --repeats 1 --out output/benchmarks/recurring-live-ab.json
```

Each run takes about 10 minutes. The JSON holds kinds, counts, durations and
process totals only. The script reads the gateway token from the profile's
auth file and sends it only as a loopback request header. Stdout is a Markdown
summary. Measured limits: the Electron window is a client (its renderer
polls), bridges and Docker are not in the CPU/RSS totals, and detection is
backend-side, a lower bound on change-to-visible.

`--soak-cycles N` adds a lifecycle soak to every arm, after the window and the
freshness probes. Each cycle creates, starts (to `ready`), stops, restarts and
deletes one environment of each `--soak-environments` kind (`local` by
default, `local,container` for both) through the CLI; a failed step still
deletes its environment. Before and after the soak it reads the live
footprint three times, 5 s apart: scheduler keys per owner and job kind,
admission leases, container fetch and signal records, running recorded jobs,
and event-stream and terminal subscribers. A gauge is a leak when its lowest
reading after the settle is above its highest reading before the cycles. The
run exits 1 when a soak step failed, a gauge leaked or the profile's logs hold
a guard line.

```bash
mise exec -- bun scripts/recurring-live-ab.ts --arms candidate --repeats 1 \
  --window-ms 60000 --freshness-probes 0 --soak-cycles 20 \
  --soak-environments local,container --out output/benchmarks/recurring-soak.json
```

After every cycle the soak also reads one trend sample: the footprint, the
cache gauges from `recurringWork.caches` (row cache, worktree snapshots,
local scan cache, native projection and change tracking; content-free counts)
and backend RSS. The summary prints each cache gauge's first, last, minimum
and maximum, and lists the gauges still rising: the lowest reading of the
last third of the samples is above the highest of the first third and the
middle third's median. A cache that warms up and plateaus, or tracks the
environments a cycle opens and closes, is not rising. Rising gauges are
reported, not failed: each needs reading against its bound (todo
[0048](../todo/transcripts-and-observation/0048-recurring-work-qualification.md)
task 10).

- `--soak-cycle-gap-ms MS` idles between cycles, so a soak can span an hour.
- `--soak-sessions N` (at most 8) keeps real Pi sessions open on a fake model:
  a loopback OpenAI-compatible endpoint the script serves
  (`scripts/recurring-live-ab-fake-model.ts`), named in the new profile's own
  Pi `models.json` under its isolated HOME. N sessions on the fixture's local
  environment stay open for the whole soak and get one prompt per cycle, and
  every cycle's local environment gets its own session before it is deleted.
  No credential, login or provider is involved.
- `--agent-platforms LIST` is passed to `dev:test`. `pi` alone needs no
  toolchain download; a profile whose start-up download fails exits.

```bash
mise exec -- bun scripts/recurring-live-ab.ts --arms candidate --repeats 1 \
  --window-ms 60000 --freshness-probes 0 --fixture-environments local \
  --agent-platforms pi --soak-cycles 60 --soak-environments local \
  --soak-cycle-gap-ms 45000 --soak-sessions 2 \
  --out output/benchmarks/recurring-long-soak.json
```

`--busy-rounds N` adds the busy profile (todo
[0048](../todo/transcripts-and-observation/0048-recurring-work-qualification.md)
task 1, `scripts/recurring-live-ab-busy.ts`), after the window and before any
soak. It needs a local fixture environment and the Pi toolchain, and no
credential, login or provider: every turn goes to the fake model.

- Setup: `--busy-environments` (default 10) local environments, the
  fixture's included. One, `busy-ask`, is created with an `ask` execution
  policy (a registry setting, so through the gateway); a Pi session is opened
  in it and in `busy-1`, and `busy-2` gets a committed fixture file for a
  review to read.
- Rounds: for every count in `--busy-clients` (default `0,1,2`; headless
  Playwright clients from `scripts/recurring-live-ab-busy-clients.ts`, each
  signed in with its own `dev:login` link and showing `busy-ask`'s Pi tab),
  N rounds of: `--busy-burst-files` (default 200) files written into every
  environment at once and removed, the round waiting until the backend's diff
  stats of every environment are back to what they read before the burst
  (the `burst-clear-backend` row: without clients nothing else waited, and a
  removal rescanned only together with the next burst read as unchanged;
  to-do 8171, retired 2026-11-15); a turn in `busy-1` held at the model
  (`[hold:<id>]`) with a prompt queued behind it (`session prompt
  --enqueue`), with `--busy-turn-files` (default 0) files written into
  `busy-1` while that turn is held and removed when the round ends, so the
  turn and thread-segment owners get file lists past the 2,000-row
  measurement cap (todo 4960), after which the round waits until the
  backend's diff stats for `busy-1` no longer show them (the
  `turn-clear-backend` row: the next burst writes as many one-line files into
  `busy-1`, and a removal the backend saw only together with it read as the
  same numbers, so that scan did not count as changed and the burst's
  `diff-scan` wait ran out; to-do 7765, retired 2026-11-11); a `bash` call the model asks for in `busy-ask` (`[tool:<id>]`),
  which Pi parks as an approval, and agent mail to that tab; with two
  clients the second one's link cut (the outage link of
  `client-outage-support.ts`), with one its document hidden; the approval
  answered through the public action, the held turn released and the queued
  prompt sent; a Multi Review on `busy-2` with every slot on the fake model
  (it runs `git rev-parse HEAD` through Pi's `bash` for its validation plan,
  then submits fixed finding-free results) followed to `ready`, watched by
  every client whose link is up from a review view of its own (a second
  signed-in context opened on `busy-2` before the launch, selecting the
  review's tab and recording each phase its header shows), the previous
  round's review cancelled and its tabs closed first (an environment holds at
  most `MAX_TABS_PER_ENVIRONMENT` tabs, so without that every launch past
  that many rounds is refused); and the cut or hidden client restored. A burst's badge is waited
  for only up to the 2,000 untracked files the environment scan counts lines
  for. The driver runs every step through this checkout's CLI, so run
  `mise run build:cli` first.
- Measures: each row of the latency budgets the round reaches, from the
  moment its cause is known (the fake model's arrival times, or the command's
  return) to what each connected client's page showed, plus backend rows
  (the approval in `session.interactions`, the queued prompt reaching the
  model, a Multi Review phase change after its corresponding result submission) and
  the resumed client's convergence. Workflow progress is timed from each
  result's submission (before acceptance) both to the backend's phase change
  (an upper bound) and to the review view showing that phase or a later one;
  a result that reached the backend before the view showed the review is
  reported as not sampled. Every scripted result (the validation plan, the
  reviewer report and the consolidated review; a review sends no preparation
  result) must have exactly one submission and its expected consuming phase. Failed rounds stop their sessions before reuse;
  an uncertain stop aborts the phase. Obligations: each held turn and queued
  prompt reaches the model exactly once, the approval is answered and its
  turn finishes, and every review reaches `ready`. `recurringWork` and
  process totals are sampled at every round boundary for the arm comparison.
  Each burst also records every environment's backend diff stats before it
  and when its wait ended (`burstRescans` in the artifact), and the summary
  names, for the rounds whose `burst-backend` wait ran out, the environments
  whose numbers did not move. On Linux host B (x64, 16 cores) on 2026-11-11 (8
  rounds without clients, 10 environments, 2,500 burst and turn files) the
  driver without the `turn-clear-backend` wait timed out 4 of 8 bursts, each one
  short of +10, every time with `busy-1` reading 2,500 files and 2,000 lines on
  both sides; with it, none, each removal rescanned in 417 to 469 ms.
- A busy phase fails the run (exit 1) on a failed step, a wait that ran out,
  a duplicated dispatch or a guard line.

```bash
env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_HOST_REACHABILITY_CHECK=off \
  mise exec -- bun scripts/recurring-live-ab.ts --arms candidate,rollback --repeats 1 \
  --window-ms 60000 --freshness-probes 0 --fixture-environments local \
  --agent-platforms pi --busy-rounds 3 --out output/benchmarks/recurring-busy.json
```

##### Before and after across commits

`--checkout DIR` runs the profile from another checkout: its launcher,
`dev:status`, `dev:stop`, `dev:reset` and CLI all run there, while the
sampling, freshness probes and summary stay this checkout's. Put a detached
worktree of the older commit under the git-ignored `output/benchmarks/`, run
`bun install --frozen-lockfile` in it (and in its `bridges/claude-bridge`),
and give each side a `--label`. mise is trusted for that checkout in the
child processes only (`MISE_TRUSTED_CONFIG_PATHS`). Remove the worktree with
`git worktree remove` when done: a checkout left under `output/` is collected
by a bare `bun test` path filter.

`--window hidden|visible|launcher-default` decides the Electron window.
`hidden` (the default) passes `--headless`; a launcher older than that flag
(before #1738, 2026-11-04) rejects it and always shows its window, so compare
such a commit with `--window launcher-default` on its side and
`--window visible` (`--no-headless`) on the newer side. Then the renderer is
a visible client on both sides, which matters because a hidden window's
renderer polls less.

A backend older than its `AGENT_TEST_SAFE_ENV_NAMES` entry (2026-11-01, after `0bd214ee`) for
`ORKESTRATOR_HOST_REACHABILITY_CHECK` drops the switch and runs the boot
probe, which creates Docker networks. Add that one entry to the scratch
checkout's `apps/desktop/electron/backend-process.ts` and record it with the
results. 1202 task 1 used this for `0bd214ee` against `main`:

```bash
git worktree add --detach output/benchmarks/task1-checkouts/base-0bd214ee 0bd214ee
mise exec -- bun scripts/recurring-live-ab.ts --arms candidate --repeats 1 \
  --fixture-environments local --agent-platforms codex \
  --checkout "$PWD/output/benchmarks/task1-checkouts/base-0bd214ee" --label base \
  --window launcher-default --profile-prefix t1-base --out output/benchmarks/task1/idle-base-1.json
```

Counters are named by what they count on the commit that ran: a store that
was still a file on an older commit is charged as `storage-stat` there and as
`storage-read` once it moved into SQLite, so compare work units only where
both sides define them the same way.

Comparison columns keep the experiment arm beside the label and commit. Reusing
one label for different commits is rejected. Missing, reset, partial or
unmeasured rates display as unavailable (`—`), rather than zero.

#### Mail into a real claude-tmux tab

`scripts/tmux-mail-inject-live.ts` delivers agent mail to a real claude-tmux
tab on a running, credential-free profile and counts what each delivery
costs (BG-15 in to-do 1202). It serves a loopback Anthropic Messages endpoint
(`e2e/agent-testing/fake-anthropic-model.ts`), points the profile's own
isolated Claude directory (`<dataDir>/agent-credentials/claude`, never a real
home) at it with a fixture token and marks the CLI's first-run screens as
seen there, so the real Claude CLI runs in tmux with no login and no billed
turn. It opens a claude-tmux tab on the fixture's local environment, turns
mail injection on for it, primes the queue and draft stores with one queued
prompt and one saved-then-cleared draft, reads the `mail-injection` counters
over a quiet window, then sends messages one at a time and checks each is
typed once and reaches the model once. Last it checks that mail is held while
a draft has focus and delivered on blur while the draft stays saved. It stops
the tab and restores the two Claude files on the way out. Start a fresh profile for each
pass: what earlier passes left in the stores changes the counts. Missing or
invalid counters, counter resets and an idle window with no observed drain pass
fail the run and produce an error artifact. SIGINT/SIGTERM unwind the run,
stop its owned tab, restore the files and close the fake server before exiting.

The isolated-directory fallback applies to profiles without a host Claude
credential grant. Credentialed profiles retain the existing host tmux environment
and login, unless an added account selects a directory. This avoids changing the
CLI's Keychain namespace without supplying a token. Such profiles retain the
prior mismatch with the backend's isolated transcript directory; use the
credential-free profile above for this benchmark. The benchmark now rejects missing
credential-grant metadata, any host credential grant, and an active added Claude
account before configuring or launching anything. It checks the profile's own
account registry (SQLite or the older JSON layout), without probing host logins.
A failed installation rolls back both files before propagating the error; rollback
failures are included in the error artifact.

```bash
mise run dev:test --profile bg15 --fixture --fixture-environments local \
  --no-agent-credentials --agent-platforms claude --headless
mise exec -- bun scripts/tmux-mail-inject-live.ts --profile bg15 --deliveries 5 \
  --out output/benchmarks/bg15.json
mise run dev:stop --profile bg15 && mise run dev:reset --profile bg15
```

`--checkout DIR` runs `dev:status` in the checkout that started the profile.
Before 2026-11-06 a claude-tmux tab in an agent-test profile with no added
Claude account ran the CLI with the host tmux server's environment, which
reads the host's `~/.claude`; on an older commit, cherry-pick that fix
(`tmuxLocalClaudeConfigDirectory` in `commands/servers.ts`) into the scratch
checkout before running this.

#### Environment activity RPC counts (WEB-3)

`scripts/web3-activity-rpc-live.ts` measures a running credential-free profile
from a gateway browser at 1440 × 1000. It installs loopback Claude settings in
the profile, opens a native Claude tab on its sole local fixture environment,
and sends two held turns. For each idle → working → idle cycle it waits for
the browser's actual environment projection, lets boundary requests settle
for 3 seconds, then reads the gateway's cumulative per-command counters.
It saves command deltas and model-call counts only. Missing or reset counters
fail the run. The browser closes and Claude settings are restored on exit;
the caller must stop/reset the profile to stop its native session.

```bash
ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run dev:test --profile web3 \
  --fixture --fixture-environments local --no-agent-credentials \
  --agent-platforms claude --no-headless
# In another shell, from the checkout containing the measurement script:
mise run test:logged -- --name web3-live -- bun scripts/web3-activity-rpc-live.ts \
  --profile web3 --checkout /absolute/path/to/profile-checkout \
  --out output/benchmarks/web3.json
# Run lifecycle commands from the checkout that owns the profile:
mise run dev:stop --profile web3 && mise run dev:reset --profile web3
```

Repeat with fresh profiles at each pinned commit. Older launchers without
`--no-headless` omit that flag; keep the window visibility alike. The
measurement uses a native tab, so it does not need the later tmux-directory
isolation fix on the before side. Compare `list_prompt_queues` and
`list_multi_review_workflows` separately from other requests: snapshot,
unread-state and transcript requests share the transition windows, and
their timing-dependent totals are not WEB-3's refetch cost. The two list
hydrators are all that remain at the 1202 baseline commit; the original
report's third list had already been removed there.

#### A claude-tmux tab in a container, and per-item counts on a busy profile

Two drivers took 1202 task 1's Linux counts on 2026-11-10; both read a
running credential-free profile and record kinds, counts and durations only.

`scripts/container-tmux-tab-live.ts` opens one claude-tmux tab on the
profile's container fixture environment. Its model is
`e2e/agent-testing/container-fake-claude-api.ts`, run by the container's own
Bun on the container's loopback and named in the container's
`~/.claude/settings.json` (`container-fake-claude-install.ts`), so the image's
real `claude` takes turns with no login. It measures five windows (no tab; the
idle tab before its first prompt, when no transcript exists; three queued
turns; the idle tab with its transcript bound; the container stopped with
`docker stop` behind the app's back) and, for each, both the backend's
`recurringWork` counters and every `docker exec` Docker itself reports for
the container (`docker events --filter event=exec_start`), labelled by
program only. Use Docker's count to compare commits: the claude-tmux tab
loop has its own recurring kind, `tmux-tab-loop` (B30), only from
2026-11-11 (todo 7567, retired that day); on older commits it is uncounted (`tmux-poll` is the
per-container Claude state poll), and an older backend leaves more loops
uncounted. Afterwards it starts the container again, removes the fake model
and stops the tab.

`scripts/busy-item-counts-live.ts` runs on a profile the 0048 busy driver
filled and kept (`recurring-live-ab.ts --busy-rounds 3 --busy-clients 0
--keep-profiles`), restarted with the same `dev:test` flags. It reads two
windows: everything running, then every `busy-*` environment stopped through
the public `environment.stop` action (so the presence pass meets stopped
environments that own mailboxes), and starts them again.

```bash
ORKESTRATOR_QUALIFICATION_DOCKER="$(command -v docker)" \
PATH="$PWD/apps/desktop/scripts/dev/docker-qualification-bin:$PATH" \
ORKESTRATOR_HOST_REACHABILITY_CHECK=off \
  mise run dev:test --profile ctab --fixture --fixture-environments local,container \
  --no-agent-credentials --agent-platforms claude --headless
mise exec -- bun scripts/container-tmux-tab-live.ts --profile ctab \
  --out output/benchmarks/ctab.json
mise run dev:stop --profile ctab && mise run dev:reset --profile ctab

ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise exec -- bun scripts/recurring-live-ab.ts \
  --arms candidate --busy-rounds 3 --busy-clients 0 --busy-environments 10 \
  --fixture-environments local --agent-platforms pi --freshness-probes 0 \
  --keep-profiles --profile-prefix busy --out output/benchmarks/busy.json
mise run dev:test --profile <the kept profile> --fixture --fixture-environments local \
  --no-agent-credentials --agent-platforms pi --headless
mise exec -- bun scripts/busy-item-counts-live.ts --profile <the kept profile> \
  --out output/benchmarks/items.json
```

Set `ORKESTRATOR_QUALIFICATION_DOCKER` before `PATH`: Bash expands these
assignments in order, so with the shim's directory already on `PATH`
`command -v docker` names the shim itself, which then execs itself in a loop
and the profile never leaves `starting` (seen 2026-11-11).

The busy driver needs `packages/cli/dist` (`bun run --cwd packages/cli
build`) in whichever checkout runs the profile; with `--checkout` its busy
phase uses that checkout's CLI, because today's CLI refuses a backend that
publishes no Linux process identity. A launcher older than `--headless`
shows its window on the signed-in desktop. On Linux keep it off with a
two-line `electron` wrapper that `exec`s the checkout's own Electron binary
with the switches in `HEADLESS_ELECTRON_SWITCHES`
(`apps/desktop/electron/runtime-profile.ts`) and no `DISPLAY` or
`WAYLAND_DISPLAY`, named by `ELECTRON_OVERRIDE_DIST_PATH` for that launcher
(`bun install.js` in its `electron` package first if `dist/` is missing).
Run `dev:stop` and `dev:reset` for such a profile from its own checkout.

`container-tmux-tab-live.ts` also records each container change signal's
state and rings (`tmux-hook-signal` is the claude-tmux doorbell) either side
of every window. To see the doorbell confirmed on a Linux host whose own
Docker cannot reach the host, run the same profile on a disposable rootless
daemon with host loopback: its containers reach the backend through
`10.0.2.2`, and the app's on-demand reachability check names that address
on the first container create even with the boot check off.

```bash
mise run docker:build:dev --profile ctab        # with the qualification shim, as above
mise run docker:disposable -- start --name ctab --host-loopback \
  --image orkestrator-v2:dev-<hash>             # the tag docker:build:dev printed
eval "$(mise run docker:disposable -- env --name ctab)"
# then the same dev:test, container-tmux-tab-live.ts, dev:stop and dev:reset
# commands as above, in this shell, so the profile and the driver use that daemon
mise run docker:disposable -- stop --name ctab
```

`scripts/tmux-interactive-orphan-live.ts` measures the interactive
terminal's capture loop (B19) left by a client that vanished without
detaching (to-do 7745, retired 2026-11-11). On the same container profile
and fake model as `container-tmux-tab-live.ts`, it opens one claude-tmux tab,
attaches interactive terminals through the gateway as the renderer does and
never detaches them, and counts Docker's `exec_start` events and the
`tmux-interactive-capture` attempts in four windows: the tab alone, an
unleased terminal (what every client left before the lease), a leased
terminal renewed every 15 s, and a leased terminal nobody renews, measured
from 50 s after it was created. It exits 1 unless the last window counted no
capture at all while the unleased and renewed windows counted some, and the
orphan's late renewal was refused; a refused late renewal alone proves
nothing, because a renewal detaches a lapsed terminal itself. It detaches
every terminal it made and stops the tab afterwards. On a host whose own Docker the session cannot reach, run
the profile on a disposable rootless daemon with the image built inside it:

```bash
mise run docker:disposable -- start --name orphan --host-loopback
eval "$(mise run docker:disposable -- env --name orphan)"
ORKESTRATOR_QUALIFICATION_DOCKER="$(command -v docker)" \
PATH="$PWD/apps/desktop/scripts/dev/docker-qualification-bin:$PATH" \
  mise run docker:build:dev --profile orphan
# the same dev:test command as above with --profile orphan, then:
mise exec -- bun scripts/tmux-interactive-orphan-live.ts --profile orphan \
  --out output/benchmarks/orphan.json
mise run dev:stop --profile orphan && mise run dev:reset --profile orphan
mise run docker:disposable -- stop --name orphan
```

On Linux host B on 2026-11-11 (commit `53fe65bb6`, 120 s windows, rootless
disposable daemon): the tab alone made 33.5 container execs a minute; an
unleased orphan added 57.5 `tmux-interactive-capture` attempts and as many
`docker exec`s a minute (91.5 in all) for as long as it was left; a renewed
leased terminal the same 56.5 (8 renewals, none refused); and a leased
terminal nobody renewed none at all (33 execs a minute, its late renewal
answered `renewed: false`).

`scripts/human-prompt-reads-live.ts` measures BG-9: one native Claude
session started through the profile's CLI (`--checkout` for an older
commit's), the profile's isolated Claude directory pointed at the loopback
fake Anthropic model, no browser, then 60 s idle and 180 s with a turn held
at the model. The human-prompt monitor's bridge reads are the unattributed
`provider-request` counter; the artifact also has each kind's provider
requests a minute.

```bash
ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run dev:test --profile bg9 --fixture \
  --fixture-environments local --no-agent-credentials --agent-platforms claude --headless
mise exec -- bun scripts/human-prompt-reads-live.ts --profile bg9 \
  --out output/benchmarks/bg9.json
```

A launch with a cold toolchain page cache needs no root on Linux: with the
profile stopped, `find <dataDir>/toolchains -type f -exec dd if={} iflag=nocache count=0 status=none \;`
evicts the toolchain's pages, and `fincore -b` on the same files confirms
nothing is resident. Delete `<dataDir>/toolchains/.verified-stamps.json` as
well for a full check. Time the `dev:test` start to its `Live` line (the
launcher runs the toolchain step before Electron) and read Electron's
`[toolchain] prepare.ready durationMs` from the profile's `logs/electron.log`,
which is rewritten on every start.

#### Image and layer sizes

`scripts/docker-image-layers.ts` measures an image on whatever Docker the host
has (1202 task 14, DK-7 to DK-9). `report` prints the uncompressed size, each
layer with the instruction that made it, and `du -sxk` of each `--du` path in
a throwaway `--network none` container; `changed` sums the layers of a probe
image that the base image does not hold, which is what a client holding the
base would pull. Build each side from a detached worktree under the
git-ignored `output/benchmarks/` with a tag of its own, and remove the tags
and worktrees when done:

```bash
git worktree add --detach output/benchmarks/img-before <commit>
(cd output/benchmarks/img-before && \
  docker build $(bun scripts/docker-image-build-args.ts) \
  -t orkestrator-v2:img-before -f docker/Dockerfile .)
mise exec -- bun scripts/docker-image-layers.ts report orkestrator-v2:img-before \
  --du /home/node/.npm --du /usr/local/share/mise/installs/bun
# Re-pull probe: append a line to every bridges/*/src/index.ts in the worktree,
# rebuild as orkestrator-v2:img-before-probe with the same build arguments, then
mise exec -- bun scripts/docker-image-layers.ts changed \
  orkestrator-v2:img-before orkestrator-v2:img-before-probe
docker image rm orkestrator-v2:img-before orkestrator-v2:img-before-probe
git worktree remove --force output/benchmarks/img-before
```

For transcript, projection and storage cost, use the
[efficiency harness](efficiency-harness.md) (`mise run efficiency:baseline`).

## Logged commands and failure artifacts

The aggregate tasks already run through the bounded log infrastructure. Use
the same infrastructure for a focused test, typecheck, build, smoke test, or
Playwright command when persistent failure evidence is useful:

```bash
mise run test:logged -- --name changed-component -- \
  bun --cwd=apps/web test ./src/path/ChangedComponent.test.tsx \
  --parallel=2 --only-failures

mise run test:logged -- --name web-typecheck -- \
  bun run --cwd apps/web typecheck

mise run test:logged -- --name agent-browser -- \
  mise run test:agent:browser:isolated
```

Run checks separately so each exit status and artifact belongs to one command.
The logged wrapper above is for manual evidence capture. Review discovery uses
the registered one-shot command verbatim, without the logging wrapper.
Do not add `tee`: it duplicates potentially large or sensitive output while the
runner is already retaining a bounded copy.

On success, raw logs are deleted and only `summary.json` remains. On failure,
the runner prints a unique `orkestrator-test-run.*` directory below the
platform temporary directory. It compresses each group's log and keeps a small
JSON summary. Each group's `elapsedMs` includes the time it waited for host
admission, recorded on its own as `queuedMs`. The wait ends when the scheduler
grants its ticket. `elapsedMs - queuedMs` includes post-admission repository
checks and command execution. A measured, undisturbed group on Linux also records
`reservedSlots` and `observedCores`. Inspect the printed directory rather than
rerunning merely to recover output:

```bash
ORK_TEST_ARTIFACT_DIR=/path/printed/by/the/runner
jq . "$ORK_TEST_ARTIFACT_DIR/summary.json"
gzip -cd "$ORK_TEST_ARTIFACT_DIR/root-and-agent-support-tests.log.gz" \
  | tail -n 200
```

When a focused test reports a diagnostic on success, pass `--show-output`
after `--name` to print the bounded console copy. Raw passing logs are still
removed. For example, on macOS the socket Type of Service guard probe reports
what happened to the default fetch and verifies the guard against a native
`EINVAL` on a separate reset socket:

```bash
mise run test:logged -- --name tos-guard --show-output -- \
  bun --cwd=apps/desktop test --preload ../../tests/setup-node.ts \
  ./tests/socket-tos-guard.integration.test.ts --parallel=1 --only-failures
```

The limits are:

| Resource | Default behavior |
| --- | --- |
| Persisted output | 64 MiB per command group, then terminate the group |
| Command output printed to the terminal | First 32 KiB and last 256 KiB, with a marker where the middle was left out |
| Failure reports printed after the tail | Every `(fail)` line with up to 40 preceding lines of its own task, at most 25 per group |
| No-output watchdog | 5 minutes |
| Absolute group deadline | 30 minutes of running, 60 minutes for the iOS group, or 90 minutes for each group of `mise run test:slow` and for `mise run test:browser` in `test:logged`. Waiting for the machine is not counted ([below](#waiting-is-not-running)) |
| Waiting for the machine | 2 hours for a group in all; a single queue wait gives up after 30 minutes |
| Permissions | Directory `0700`, files `0600` |
| Retention | Completed run directories expire after 7 days |

A noisy group can push a failure out of the 256 KiB tail. The runner therefore
also keeps Bun's report for every failing test it sees, wherever it appeared.
That report is the `(fail)` line plus the preceding error, expectation and
stack lines. Context comes only from lines with the same Turbo task prefix,
because streamed tasks interleave. These reports print under `--- Failing tests
in <group> ---` after the tail, and every tail line is capped at 2,000
characters: one longer line once cut the GitHub Actions log off before the
reports. On GitHub Actions, `ci.yml` points
`ORKESTRATOR_TEST_LOG_DIR` at the runner's temporary directory and uploads the
compressed logs as the `test-logs-<run>-<attempt>` artifact when the job fails.

The process exit status and `summary.json` status are authoritative. Expected
error text can appear in passing tests that exercise failure handling, so a
text search is only diagnostic.

`ORKESTRATOR_TEST_LOG_DIR` directs artifacts to a specific private directory.
When setting it, the caller owns its cleanup and must not share it between
concurrent commands. `ORKESTRATOR_TEST_MAX_OUTPUT_BYTES` lowers or raises the
per-group output ceiling. Do not raise the limit simply to retain recursive DOM
or object dumps; fix the assertion or logging source instead.

## Watchdogs and stuck processes

Every aggregate group and `test:logged` child has two watchdogs:

- No output for five minutes is treated as a stalled command. This is only a
  meaningful signal because every group streams its child output as it happens.
  Turbo's `--output-logs=errors-only` would buffer a whole run into one silent
  window and get a healthy slow group killed, so the aggregate groups do not
  use it. Turbo's default log order does the same per task in CI, so the groups
  also pin `--log-order=stream`.
- Thirty minutes of total group time is treated as a runaway command even if it
  continues to print output. The iOS group builds and boots a simulator and
  carries its own sixty-minute budget instead. The full browser suite
  (`mise run test:logged -- --name browser -- mise run test:browser`) has ninety
  minutes: on a busy host it is still passing tests after thirty, and the shorter
  deadline cut healthy runs off just before their end. No other wrapped command
  gets more (`loggedCommandGroup` in `scripts/test-all.ts`). Each group of
  `mise run test:slow` also has ninety minutes (`SLOW_TIER_GROUP_TIMEOUT_MS`):
  with about 280 slow backend files on two workers, a busy Mac cut off three of
  three runs that were still passing tests (2026-12-31). Wrapped in
  `test:logged`, the whole run still has thirty minutes unless you set
  `ORKESTRATOR_TEST_GROUP_TIMEOUT_MS`, which then also applies to its groups.

**Give your own background command a limit to match.** An agent's shell tool has
a limit of its own, often 30 minutes, and stops the command whatever this runner
allows. Start the full browser suite in the background with a limit of at least
95 minutes (5,700,000 ms). That leaves room for the browser install and
clean-up. If your tool cannot wait that long, run the specs you need with
`mise run test:browser:files`.

When either fires, the runner sends `SIGTERM` to the command's process group and
then `SIGKILL` after one second. That cleans up Bun workers, Turbo children, and
spawned fixtures rather than leaving them to slow later runs. The failure
summary records `timeoutReason` as `no-progress` or `absolute`.

A process that starts its own process group is out of that signal's reach.
Playwright's `webServer` is one: Playwright launches it detached, and its runner
shuts down (stopping the server) only on `SIGINT`, so a plain `SIGTERM` used to
leave the component suite's Vite fixture server listening after the run had
gone (to-do 8040 (retired), 2026-11-14). Every Playwright config that declares
a `webServer` (`e2e/playwright.config.ts`, `e2e/public-site/playwright.config.ts`)
therefore calls `installPlaywrightRunnerSigterm()` from
`tests/playwright-runner-sigterm.ts`. In the runner only (never in a worker or
the loader, which ignore `SIGTERM` on purpose) it turns `SIGTERM` into
Playwright's own `SIGINT` shutdown, and exits after 500 ms if that has not
finished, so Playwright's `exit` handler SIGKILLs the server's group by the PID
it recorded at spawn, inside the one-second grace. Add the call to any new
config with a `webServer`. `tests/unit/playwright-sigterm-webserver.integration.test.ts`
(slow tier) runs both configs through the real `terminate` and checks that the
server's process group is gone, once through Playwright's `SIGINT` teardown
(runner exit 130) and once with a running worker and a global teardown that
never settles, so only the 500 ms exit (status 143) can stop the server. The
runner records that it sent itself the `SIGINT`, and whether it killed the
server's group before or during its own exit, which names the path without
depending on how fast the machine is. Its server is a grandchild of a shell that
leads the group, as the production `bunx vite` commands are.

Playwright watches a `webServer` only while it starts: once the URL check has
passed, the server's exit goes unnoticed. A component suite run whose Vite
fixture server died partway on 2026-11-15 therefore carried on and failed 371
cases with `net::ERR_CONNECTION_REFUSED` before it was stopped by hand (to-do
8200 (retired)). The component suite's global setup
(`e2e/fixture-server-setup.ts`) now watches the server itself, through
`tests/playwright-fixture-server-watch.ts`, after checking that a reused dev server
(`ORKESTRATOR_E2E_FIXTURE_SERVER=dev`) belongs to this checkout. It asks the fixture URL every ten seconds;
after three refusals in a row it prints one line naming the server ("The
fixture server at … stopped answering"), repeats it above the summary, and
stops the run as Ctrl+C does, with a `SIGINT` to the runner's own PID. The run
then ends about 30 s after the server died with exit status 130, the case in
progress reported as interrupted and the rest as "did not run". Only a refused
or reset connection counts. A probe with no answer within its ten seconds
neither counts nor clears the tally, so a server slowed by a loaded host does
not end a healthy run; any HTTP answer clears it. The watch does not restart
the server: a restarted server would hide why it died, and the cases already
failed against it would still count. `ORKESTRATOR_E2E_FIXTURE_PROBE_MS`
shortens the interval for tests of the watch only.
`tests/unit/playwright-fixture-server-exit.integration.test.ts` (slow tier)
runs the real config and setup through a real Playwright runner whose server
exits after the first case. A manual check on 2026-11-16 (Linux host B,
headless, `--project=desktop-chromium --workers=2`) killed the real Vite server
30 s into the run; the run ended 30 s later with 28 passed, 2 interrupted, 924
did not run and no case failed against the dead port.

Because each group runs in its own process group, the terminal's Ctrl+C reaches
the runner and nothing else. The runner relays it: on `SIGINT`, `SIGTERM`, or
`SIGHUP` it terminates every live group tree, escalates to `SIGKILL` after two
seconds, and cancels queued groups. Reservations remain occupied until their
registered process groups have drained. A second Ctrl+C stops the runner
immediately; the next scheduler participant drains its registered orphan groups
before reclaiming their slots.

For a known, legitimate long-running diagnostic, override only the necessary
limit for that invocation, in milliseconds:

```bash
ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS=900000 \
ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=1200000 \
mise run test:logged -- --name long-diagnostic -- command arg
```

Do not make a larger limit the normal configuration. The deadline exists to
catch a wedged run, not a slow one. The slowest group is the workspace group:
roughly four minutes cold on the 18-core reference host. On GitHub's four-core
runner it grew past 33 minutes in November 2026 (backend 23 minutes on one
worker, then web 7), which is why CI now runs the backend on its own runners
rather than raising the limit. A default `mise run test` that gets anywhere near
thirty minutes needs investigation rather than a raised limit.

If an interrupted manual command leaves a process behind, identify it by its
exact command, working directory, PID, or owned port before stopping it. Never
kill by a broad executable name because other worktrees and agent profiles may
be using the same runtime.

### Waiting is not running

A group's deadline starts when the host scheduler admits it. A command wrapped
in `test:logged` can itself be a run that queues, such as `mise run test`. The
runner gives each command a private file (`ORKESTRATOR_TEST_WAIT_STATE`,
`scripts/test-wait-state.ts`), where the nested run writes how long it has
waited with a heartbeat. The wrapper takes that off before it enforces the
deadline, so a run that queued behind another build still has its whole 30
minutes. A run that hangs or dies stops reporting a wait and is stopped as
before. Waiting has its own limit, `ORKESTRATOR_TEST_GROUP_WAIT_LIMIT_MS`. The
result line says how much of the time was waiting.

## Production Orkestrator shares this host

Orkestrator is developed with Orkestrator. On a development machine, the
installed production app is usually running, and an agent's commands and test
suites are descendants of its backend. That process tree looks like this:

```text
orkestrator-v2 (Electron)
└─ bun …/resources/backend/main.js          production backend
   └─ codex-bridge / claude-bridge
      └─ agent CLI → shell → mise run test  your test run
```

The production backend, bridges, agent CLIs, and OpenCode server processes
have the same executable names and similar command lines to the ones tests
start. Killing any of them stops every local agent session on the host, including
the one running the tests. On 2026-10-26 the production backend received
`SIGKILL` three times while agents were running a full `mise run test`, each
time within a minute of the suite starting. It was not an out-of-memory kill:
Electron, in the same scope and process group, survived. Linux does not record
who sends a signal, so the culprit was not identified from the logs alone. It
happened again on Linux host C (x64, 12 cores) on 2026-11-15, during a
pipeline's validation plan (`test:full` with the Electron and packaged-security
suites); [to-do
8316](../todo/cross-cutting/8316-production-backend-killed-during-validation.md)
tracks naming the sender.

The rules, for test code, fixtures, scripts and commands run by hand alike, are
in the root [`AGENTS.md`](../../AGENTS.md#production-orkestrator-shares-this-host).
Applying them here:

- **Your own process group is the caller's.** A child that was not started
  detached shares it, so never signal `-process.pid`. A test runs under agent
  shells, bridges, and the production backend, so an ancestor is very likely
  production.
- **Fake pids are checked.** Code under test that signals a fake child's process
  group would otherwise reach a real group on the host. The `small-fake-pid`
  source guard refuses new small ones ([linting.md](linting.md#source-guards)).
- **Selecting by name or port includes `ps | grep` loops** and
  `kill $(lsof -t -i :PORT)`. Production listens on fixed ports such as the
  remote gateway and agent tools ports.
- **Confirm a pid by its start time** (`/proc/<pid>/stat` field 22) and the exact
  command line, and do nothing if either is unknown. `host-test-scheduler.ts`
  and `local-server-reaper.ts` show the pattern.
- **Production state includes its instance descriptor.** Code that "reclaims" a
  stale instance from a data directory must never resolve to the real one in a
  test.
- **Never pass your whole environment to a process under test.** An agent's
  shell carries its Orkestrator's variables: `ORKESTRATOR_PORTABLE_WORKER=1`
  points a backend at the worker's own gateway sign-in file. Give the CLI and
  the launcher `childEnvironment()`, and a backend
  `isolatedBackendEnvironment(home)`, both from
  `tests/helpers/child-environment.ts`. The second also turns off the boot
  Docker probe and the automatic download of missing agent tools, and refuses a
  portable worker's environment. Pass one even with nothing to override:
  `Bun.spawn` without `env` hands over everything the test process inherited. `enterPortableWorkerShell()` makes a leak fail in CI too.
- **A fake script never waits without an end.** A test that fails early never
  writes the file its fake waits for, and a fake that the backend started leads
  its own process group, so nothing stops it: one polled for 15 hours. Take the
  wait from `tests/helpers/fake-script-wait.ts`. Each one ends with status 1 once
  the test's folder is gone, or after three minutes:

  | The fake is | Wait |
  | --- | --- |
  | a shell script file, started by its absolute path | `waitForFileScript('"$FAKE_LOG.release"')` |
  | a command for `sh -c`, also in a container | `waitForFileCommand('"$1/release"', '"$1"')` |
  | JavaScript that Bun runs | `waitForFileSource(JSON.stringify(release))` |

  ```ts
  await writeFile(
    path.join(bin, "docker"),
    `#!/bin/sh
  : > ${shellWord(started)}
  ${waitForFileScript(shellWord(release))}
  echo container-1
  `,
    { mode: 0o755 },
  );
  ```

  Give a path to a shell as `shellWord(path)`, never as `JSON.stringify(path)`:
  between double quotes the shell expands a `$` or a backtick in it.

  A test in `packages/protocol` writes the wait out itself, with the same two
  ends, as `essential-log-concurrency.test.ts` does. That package's build type
  checks its tests, also in checkouts that hold no root `tests/` folder, such as
  the one `bridge-turbo-cache.integration.test.ts` makes.

  A fake that is to run until it is killed waits the same way, for a file that
  nothing writes, or counts its rounds. Never write `while :; do sleep 1; done`:
  the kill that the test is about does not come when the test itself is killed.
  The same goes for a fake that listens or idles: start it with
  `setTimeout(() => process.exit(1), 180_000)`. Older fakes that only idle on
  `setInterval(() => {}, 1000)` remain in many tests. They poll nothing, so they
  were left; do not copy them, and bound one when you change its test. A stopped
  process (`SIGSTOP`) counts neither time nor rounds, so its end has to come from
  a process that is not stopped with it, such as `guardFrozen` in
  `validation-worker.silent.test.ts`.

  A wait may do without a limit of its own only when a process that outlives the
  test ends it, as the validation worker does with `timeoutMs`. A fake that reads
  what the released file holds needs the file written under another name and then
  renamed, or it can read it empty.
- **Bound tree walks to the root you own.** Walk descendants from your own child,
  never upwards and never from a shared parent such as `systemd --user`.
  Orphans are re-parented there, not to PID 1, on this host.

If the production backend dies with `signal SIGKILL` while tests run, the
sender can be captured with an audit rule (requires `sudo`; lasts until reboot):

```bash
sudo auditctl -a always,exit -F arch=b64 -S kill -F a1=9 -k ork-sigkill
sudo auditctl -a always,exit -F arch=b64 -S tkill -F a1=9 -k ork-sigkill
sudo auditctl -a always,exit -F arch=b64 -S tgkill -F a2=9 -k ork-sigkill
sudo auditctl -a always,exit -F arch=b64 -S pidfd_send_signal -F a1=9 -k ork-sigkill
# Note the backend PID beforehand: pgrep -f resources/backend/main.js
sudo ausearch -k ork-sigkill -i | grep -B8 'opid=<backend-pid>'
sudo auditctl -D -k ork-sigkill   # remove the rules afterwards
```

## Host capacity queue

`mise run test`, `test:changed`, and `test:all` no longer reject a second suite
because another worktree is testing. They print `QUEUED`, then `RUNNING` when
capacity is granted. Group watchdogs start only after admission. The private
SQLite queue is shared by local worktrees, repositories, agent platforms, and
terminals for the same OS user. Transactions own admission; no UI or central
daemon must remain mounted or connected.

The following limits govern automatic admission. The review table’s Run button
can override them for one queued command as described below.

Aggregate groups reserve a fixed worker count and memory for as long as they
run (unless adaptive reservation is switched on, below). Worktrees
take fair turns, with FIFO ordering within a worktree. When the next eligible
request is too large for the remaining capacity, it holds its place rather
than allowing a stream of smaller jobs to starve it. A bounded exception allows
an already-running resource holder's cohort to finish compatible work in spare
slots (at most 32 admissions past any blocked request, FIFO within each worktree).
Unrelated small jobs cannot bypass the waiter. This can deliberately leave some
slots idle briefly. Repeated instances of the same group in one
worktree also share an exclusive resource; iOS excludes every host job.

Waiting is cheap. A waiting command mostly reads: it takes the queue's write lock
only when it is its turn to look for everyone, which one of them does each second,
or when it sees room to start by itself. A write that finds the lock taken asks
again for a quarter of a second and then reports "busy", which callers treat as one more
reason to wait (`hostTestQueueRetryReason`). The queue does this itself, with
`busy_timeout` at 0: the system's SQLite, which Bun uses on macOS, can hold a
process for many times its `busy_timeout` while others queue for the lock, and a
runner that is held that long looks dead. A command's start and end are
written later instead, in order. After 10 minutes in which nobody could write,
the queue counts as broken and its callers get an error
(`tests/unit/host-test-scheduler-waiting.test.ts`). Opening the queue can meet a
taken lock too, when it has to be brought up to date first. Each try blocks for at
most a second (`openWaitMs`), and the runner or worker keeps both limits, its own
wait budget and the 10 minutes, across all tries.

A long run cannot keep others out. The scheduler applies three rules at every
such look, with the reasons and what a pipeline does with them in
[When the machine is full](../architecture/test-step.md#when-the-machine-is-full):

- **Share.** Once a project or worktree has waited 2 minutes for slots, another
  one may not start work beyond its equal share.
- **Trimming.** A command that has run for 5 minutes keeps only what it uses:
  the busiest of its last five one-minute windows plus a quarter. It can grow
  back to its grant while slots are free. Memory is not returned. Others start in
  the slots it gave back only while measured load and memory have room.
- **Starting by itself.** After 10 minutes the longest waiter starts with its
  smallest size when measured processor load and free memory have room, whatever
  is reserved. Only the memory of that smallest size has to be free
  (`minMemoryMiB`), while its whole estimate stays reserved.

These use the real load on Linux and macOS, and on Linux a container's own CPU
and memory limits. On macOS, free memory is what is unused, plus the larger of what
was not used lately and the copies of files, which the system gives back when asked.
That is less than `memory_pressure` reports, which also counts memory macOS would
have to compress first. Where load cannot be read, nothing starts by itself and slots
given back are not lent. Tests
pass `now`, `readLoad` and `readTreeCpu` to `createHostTestScheduler` and never
wait (`tests/unit/host-test-scheduler-fairness.test.ts`); the ones of the load
reader itself pass `platform` and a `require` with made-up system files.

Queueing is cancellable and bounded: the default wait budget is 30 minutes for a
run a person starts and 12 hours for a validation worker's commands,
separate from execution watchdogs. A wait expiry or unavailable queue yields
`INCOMPLETE`, never a passing result or an assertion-failure claim. Queue-only
failures exit `75`; partial assertion failures remain visible in captured logs.
The queue contains at most 256 reservations; a command or group that finds it
full waits for a place within the same budget. Dead owners are not redispatched;
their registered child groups are drained before capacity is returned. A process
that has ended but was not collected by its parent counts as dead. On macOS a
process's start time is stored as local time, which every version reads. Two that
differ by whole quarters of an hour may be one process seen from two time zones,
so that ticket keeps its place.

Configuration (use the same settings in all participating launchers):

| Environment variable | Purpose |
| --- | --- |
| `ORKESTRATOR_TEST_HOST_WORKERS` | Set the host ceiling in slots. Default: one slot per logical core (at most 256). A positive integer is accepted up to four slots per logical core (at most 256), so values above the core count deliberately oversubscribe; anything else (zero, negative, non-numeric) selects the default |
| `ORKESTRATOR_TEST_HOST_MEMORY_MIB` | Lower the estimated host memory budget (default and ceiling: 65% of physical memory, at least 512 MiB) |
| `ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS` | Wait deadline, from 1 second to 24 hours (default 30 minutes, 12 hours for a validation worker) |
| `ORKESTRATOR_TEST_GROUP_WAIT_LIMIT_MS` | The most a wrapped command may wait in all (default 2 hours, or the wait deadline when that is longer), apart from its running deadline |
| `ORKESTRATOR_TEST_SCHEDULER_DIR` | Private same-user SQLite directory; normally leave unset |
| `ORKESTRATOR_COOPERATIVE_STARTUP_MS` | First-publish allowance before a cooperative runner is treated as stalled |
| `ORKESTRATOR_COOPERATIVE_STALE_MS` | Silence after its last channel read before a cooperative runner is treated as stalled |
| `ORKESTRATOR_TEST_CONTENTION_SPLIT` | `0` runs every aggregate group as contention-sensitive, without the tolerant/sensitive split (default: split; see [Contention classes](#contention-classes)) |
| `ORKESTRATOR_TEST_ADAPTIVE_RESERVATION` | `1` sizes each aggregate group's reservation from its measured CPU use (default off; see below) |
| `ORKESTRATOR_TEST_AGGREGATE_PRESSURE_GATE` | `1` lets a queued complete run start beside another when the host is calm, on hosts with 16 or more logical cores (default off, opt-in per host; see [Overlapping complete runs](#overlapping-complete-runs-the-cpu-pressure-gate)) |
| `ORKESTRATOR_TEST_AGGREGATE_PRESSURE_MAX_PERCENT` | Gate: CPU pressure (`some avg10`) must stay below this percentage (default 20) |
| `ORKESTRATOR_TEST_AGGREGATE_PRESSURE_SETTLE_MS` | Gate: how long calm must hold without one hot or unreadable sample (default 15000; 0 disables the wait) |
| `ORKESTRATOR_TEST_AGGREGATE_PRESSURE_MIN_MEMORY_AVAILABLE_PERCENT` | Gate: `MemAvailable` must be at least this percentage of `MemTotal` (default 25) |

The host ceiling and per-suite ceiling are separate. The ceiling already
defaults to every logical core; slots are admission estimates of average CPU use,
not operating-system limits, so to evaluate more host parallelism than that,
oversubscribe it deliberately (for example `ORKESTRATOR_TEST_HOST_WORKERS` at
1.5 times the core count) consistently in all launchers, keeping the per-suite
layout bounded. Compare cold and warm multi-worktree completion times, memory
pressure/swap, process-tree peak memory, responsiveness, and test failures before
adopting a higher setting. CPU percentage alone does not measure safe available
capacity.

An active queue keeps its original budget; changed settings apply when idle.
The old `ORKESTRATOR_TEST_ALLOW_CONCURRENT` override no longer bypasses admission:
it only drops the complete-run lock, and every group still queues for slots and
memory.

Contention-tolerant jobs ([Contention classes](#contention-classes)) are the
exception to waiting for slots. The scheduler admits one at once while the slots
reserved, its own included, stay within twice the budget, provided its memory
fits and no running job holds one of its exclusive resources. While a
contention-sensitive job runs, tolerant jobs fit within the ordinary budget
instead. Sensitive jobs, and every job from an older launcher or database row,
count tolerant reservations like any other and wait until the budget has room
for them. A queued tolerant job's reason names which limit it is waiting on.
Older worktrees that still use the fail-fast lease must be updated to participate
in the new queue. Direct focused tests and unrelated dev servers do not reserve
capacity automatically. A Docker container is a separate scheduler namespace;
this is not a distributed scheduler or a physical-host container quota manager.

### Learned group CPU and adaptive reservation

A slot reservation is only an estimate, and a group that mostly waits on
processes, ports or timers holds slots it does not use. So on Linux the
aggregate runner now measures each group it admits: while the group runs it
samples `/proc` every half second for every live process of the group's process
group, summing user, system and already-reaped-children CPU. When an undisturbed
group finishes (status 0, no timeout, output limit or infrastructure error, not
cancelled, and sampled for at least one second), or when its time limit ends it, it records the group's average
parallelism (CPU time over the sampled span) in the same host `usage` table that
review validation uses, under an opaque digest of the repository's Git common
directory, tier, group name, directory, command line, extra environment and
planned worker count. A group that something else stopped (no output, too much
output, or the whole run being told to stop) counts once it ran for 30 seconds;
for a stopped run its process tree is read right before the signal. A wait limit
and a reservation that a second group shares teach nothing. A worktree-specific timings path is not part of the digest,
so every worktree of the repository shares the history. The group's finish line
then reads, for example,
`PASS bridges finished (3/4, 41.2s, observed 1.4 cores of 2 slots)`, which is how
to see over- and under-reservation by eye. Groups that were not measured print
the finish line unchanged.

Limits: macOS has no per-process counter for reaped descendants, so only Linux
measures while a group runs (elsewhere only a run that is told to stop records
anything). Processes that
leave the group with `setsid` are not counted, and a process reaped between two
reads can be counted twice in one sample, so a figure errs high rather than low.
Clock ticks are assumed to be 100 per second, as on every mainstream Linux.
Average cores is not peak cores: a group at 0.3 average can still burst.

`ORKESTRATOR_TEST_ADAPTIVE_RESERVATION=1` (default off) uses that history. A
group's reservation becomes the busiest of its last five recorded runs, rounded
up and at least one slot, never above the planned worker count, with an elastic
floor of a quarter of it, so a wait-bound group can start on a busy host with
what is free instead of waiting for its whole plan. The `RUNNING` line says
`adaptive: learned 3 of 6 planned` and shows the slots actually granted. The
group still runs its planned number of Bun workers: only the CPU-slot estimate
shrinks. Its memory reservation stays that of the plan (1 GiB per planned
worker, within the host budget), because memory is not elastic and every
planned worker still starts. Enable it only after reading a few finish lines. Without history, with
the variable unset or set to anything but `1`, and for the exclusive iOS group,
the reservation, its queue request and the `RUNNING` line are exactly the static
plan's. Rationale: the measured per-file data in
measurements of the slowest test files show about half their wall time is idle, so the plan over-reserves
for the backend and bridges groups; the learned figure is what lets a second
worktree's groups run beside them.

### Overlapping complete runs: the CPU-pressure gate

By default one complete run holds a host's contention-sensitive groups at a
time, and a second worktree's sensitive groups queue behind it (the
complete-run lock above). On a large host you can let a second complete run
overlap the first. The maintainer approved this on 2026-12-09, on the
figures of efficiency item 3004's V-1 experiment
(`git show 57152c1e1:plans/efficiency/3004-test-concurrency.md`):
on a 16-core host two overlapped runs finished both validations in about
370 s against 502 s back to back, each run about 42 % slower than alone, with
no crash and memory never short.

**Opting in.** It is off unless you turn it on, per host: set
`ORKESTRATOR_TEST_AGGREGATE_PRESSURE_GATE=1` in the environment of every
launcher that runs validations on that host (the shell profile of the
account the pipelines and `mise run test` run under). Anything other than
`1` leaves it off. The waiting run reads it: a run without it never starts
beside another complete run, and a run with it may start beside the holder
whether or not the holder set it. To turn it off, unset it; the lock is the
default and the fallback.

**What the gate checks.** A complete run that is queued behind another
worktree's complete run is admitted alongside it only when all of these hold:

- The host has at least 16 logical cores. On a smaller host the variable is
  ignored, the run prints a `NOTE` saying so, and it queues exactly as without
  it.
- The run is waiting on the other run's complete-run lock alone. A wait on an
  inherited host resource, a whole-host (`*`) reservation, or the lock
  together with anything else stays queued without reading pressure.
- Fewer than two aggregate cohorts hold the host. Each admitted cohort keeps
  its place until the runner closes, including between sensitive groups. A
  third run prints `two complete runs already hold the host` when its pressure
  check passes and both places are taken. It keeps its original queue ticket
  and can try again when either cohort finishes.
- On Linux, `/proc/pressure/cpu` `some avg10` has stayed below
  `ORKESTRATOR_TEST_AGGREGATE_PRESSURE_MAX_PERCENT` (default 20, the bottom of
  the 19–24 % two overlapped runs averaged, so a host already carrying two
  runs does not look calm) for
  `ORKESTRATOR_TEST_AGGREGATE_PRESSURE_SETTLE_MS` (default 15 s). The settle
  window exists because `avg10` lags the load a second run adds; one hot or
  unreadable sample restarts it.
- Memory `some avg10` is below 5 %, and `MemAvailable` is at least
  `ORKESTRATOR_TEST_AGGREGATE_PRESSURE_MIN_MEMORY_AVAILABLE_PERCENT` (default
  25) of `MemTotal`.

An admitted run logs `ADMITTING <group> alongside another complete run` once
the scheduler grants the group's reservation. A contender waiting for slots,
memory or its fair turn keeps its original ticket and needs a fresh pressure
sample to join an active cohort. Host slots and the memory budget still apply
to every group, and the 8-worker aggregate ceiling stays in effect. The gate
fails closed: if
`/proc/pressure` or `/proc/meminfo` is missing, unreadable or malformed (not
Linux, a kernel without PSI, a container that hides it), the run queues
exactly as without the variable. A run the gate does not admit queues as
today and, if its wait expires (`ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS`, 30
minutes by default for a direct run), ends INCOMPLETE with exit 75, never as a pass. The gate
only decides admission; it signals nothing, and each run signals only the
processes it spawned.

Known limits: the pressure signal is host-wide, so a busy unrelated workload
also keeps the gate shut. Pressure is checked when a new cohort joins. A
cohort already admitted can run later groups within the scheduler budget.
Older checkouts sharing the scheduler defer to the aggregate mutex while
an updated runner holds a cohort place. Three repeats without a crash are
limited evidence against the intermittent UI-worker crash that set the
8-worker ceiling. Two load-only flakes seen in the overlapped
runs (case
[10123](../tests/flaky-tests/previews-annotations-and-gateway/10123-preview-websocket-overlapped-aggregate-runs.md)
and a gateway SSE failure recorded in case
[9931](../tests/flaky-tests/previews-annotations-and-gateway/9931-gzip-sse-reconnect-first-upstream-wait.md))
are contention-sensitive files, which is the class this gate admits; treat a
failure in them during an overlapped run as a flake candidate and rerun the
file alone. The admission tests are in
`tests/unit/test-admission-pressure-gate.test.ts`.

### Multi Review validation

Non-cooperative review commands use their declared absolute timeout by default;
silence alone is not evidence that a compiler, build, or integration stage is
stuck. An exact repository `commandProfiles` entry may opt a lifecycle command
into a `noProgressTimeoutMs` watchdog (bounded from one second to two hours).
`ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS` overrides that value only for commands
that already opted in; it does not add a watchdog to arbitrary discovered
commands. The silence clock starts when the worker observes that the login
shell has reached the command. The absolute timeout still covers shell startup.
If the shell cannot create that signal file, the command does not run and its
result is incomplete with exit 75, also in POSIX mode (`POSIXLY_CORRECT`).
Bytes on either stdout or stderr reset the clock. After the silence limit the
worker checks again on the next tick (at most one second later under normal
scheduling) so pending output can reach a busy worker. A declared stall produces
incomplete evidence, terminates the process group, and records the reason.
`lastOutputAt` is persisted in each command result for status/reconnect readers
without retaining output content in status metadata. Cooperative commands
continue to use their scheduler heartbeat and execution clock instead.

For service-backed browser checks, select the exact one-shot tasks documented
above. `dev:test` stays attached after readiness and is never a sequential setup
step before Playwright. Do not invent foreground lifecycle shell wrappers.

The environment-owned worker persists queued/running command states and separate
queue/execution durations alongside its heartbeat. Switching environments,
closing the validation view, or reconnecting the backend does not start another
command; the UI rehydrates from that state. Cancellation removes pending tickets
and terminates owned processes. A stale worker remains uncertain until explicitly
cancelled, never automatically retried.

A single command can also be stopped from its row in the validation table
(`stop_review_validation_command`). The control writes a per-command tombstone
beside the run's state, so the request survives backend restarts. The worker
terminates that command's process group, keeps its partial output, and records
it as `incomplete` with a user-stop limitation; a command that has not started
yet is recorded as `incomplete` without running. Commands that depend on it are
skipped, and every other command continues, so the run still completes and its
partial evidence is packaged for review.

A command shown as "waiting for capacity" also has a run button in its row
(`run_review_validation_command_now`). Run starts the selected command even
when the review has no free slots, the host worker or memory budget is full,
or another job holds a shared workspace or host resource. Commands that use
the same files, ports or services may then interfere with each other. The
other job keeps running. Both reservations count against later automatic
admissions. Prerequisites still apply.

Run writes a short-lived request beside the command's scheduler channel
(`scheduler-<n>.json.run-now-v2`). A click while the command waits in the
review's own queue is a startup request: it lasts up to a minute, so a
cooperative suite that is still setting up (shell, toolchain, guard stage)
uses it for its first group. A click while the suite is already waiting inside
its own scheduler lasts five seconds and admits one group at that queue wait.
Subsequent groups use normal admission. When Run admits a group past another
complete run's suite lock, only that group overlaps it: the rest of the suite
still waits for the lock (or another Run), even after the forced group
finishes. A refused Run removes its request. A runner
with an older scheduler channel reports that Run is unavailable and continues
waiting on normal admission.

Discovery scopes the plan to the change. It reads `AGENTS.md` (and
`CLAUDE.md` or equivalents) at the root and in changed directories and follows
their guidance on which suites a given kind of change needs, omitting suites for
areas the change cannot affect and naming the omission in one limitation. When
the instructions require a suite for every change, or the change's reach is
uncertain, the full relevant coverage runs.

Ordinary discovered commands are sized in this order: an exact repository
`commandProfiles` entry, then the command's measured CPU use, then discovery's
weight (four slots for `weight: 1`, eight for `weight: 2`). After each
undisturbed run of at least a second, the worker records the command's average
parallelism (CPU time of its reaped descendants over wall time, from bash's
`times`) in the host scheduler database, keyed by repository, directory and
command. A command that reached its time limit, or was stopped after at least 30
seconds, is measured from its live process tree and recorded too. Later requests
reserve the busiest of its last five runs, rounded up,
so every worktree of the repository benefits. A `commandProfiles` entry that
declares `workers` is a range, from its floor (`minWorkers`, or a quarter of
`workers`) up to `workers`: the first run asks for the top, and later ones for
what the command used, inside that range. The validation table shows each
command's average cores and the slots it held, which is how to spot commands
that reserve more than they use.

Under automatic admission, slots are elastic. A request carries a floor (`minWorkers` in a profile, or a
quarter of its size by default) and starts with whatever is free above that
floor instead of waiting for its whole estimate. Memory and exclusive resources
are not elastic and must fit whole. Later jobs may backfill around a blocked
job; a blocked job counts only overtaking that competes with it (for capacity it
is short of, or for one of its resources), and after 32 such bypasses it holds
its turn until it fits. One validation run executes at most two heavy or four
light commands at once; host admission governs everything beyond that.

Exact repository `commandProfiles` can declare `workers`, `minWorkers` and
`memoryMiB` requirements for known commands, and `"contention": "tolerant"` for
a command whose outcome does not depend on how busy the host is (format, lint,
typecheck): it then starts without waiting for free CPU slots, as tolerant
aggregate groups do ([Host capacity queue](#host-capacity-queue)). These are estimates, not OS limits.
A profile describes what a command wants, not what the host has: a requirement
larger than the frozen host budget is clamped down to it rather than refused, so
a lowered ceiling slows a command instead of making it permanently incomplete.

An admitted ordinary command is told its grant in `ORKESTRATOR_VALIDATION_GRANTED_WORKERS`.
A declared command that reserves less than `workers` because it uses less is
still told `workers`, so it does not get slower for having waited a lot; a
partial grant on a busy host lowers the number in proportion. The
per-package `ORKESTRATOR_TEST_WORKERS` setting stays unchanged, and every validation command sees `ORKESTRATOR_REVIEW_VALIDATION=1`. The
component browser suite (`e2e/playwright.config.ts`) runs the smaller of the
grant and Playwright's own default of half the cores, so a busy host runs fewer
browser workers instead of starving them; a person's run, with no grant, starts
a third of the cores ([Component suite workers](#component-suite-workers)). Its profile asks for eight slots with a floor of four, because
measured CPU use undercounts a suite that mostly waits on pages: however little
it used, it never reserves less than those four. Under review
validation that suite also retries a failed test once. A test that passes on
its retry is listed as flaky in the check's output; record it in the flake
registry like any other. Both browser suites then also stream one line per test
and stop themselves before the command's deadline with a margin of up to a
minute. A Playwright global timeout keeps the interruption output and marks
review validation incomplete
([review preparation](../architecture/review-preparation.md#validation-commands)).

Use `workspace:` resource names for workspace-local directories and services, and
`workspace:*` to exclude other commands in the same worktree. Use `host:` names
for shared ports, databases, or simulators; `host:*` excludes the whole host.
Legacy unprefixed names and `*` retain host scope so older discovered plans do
not silently lose exclusions. Repository-owned profiles override discovery's
resource guesses for exact root-directory commands.

This repository declares its aggregate commands in
`.orkestrator-test-scheduler.json`. They reserve their constituent groups and
publish bounded scheduling state through a private per-command channel, avoiding
double reservations. Entries match a command's whole text, so an aggregate run
through `test:logged` needs its own entry and profile for each `--name`. With an
unlisted name the inner runner refuses to start (exit 75) and runs no test.
`cooperativeCommands` lists eligible alternatives, not a checklist.
`commandProfiles[command].covers` explicitly declares overlapping coverage: when
both commands appear, the worker runs the covering command once,
then records the redundant entry as skipped with its covering command ID. Failed
coverage remains incomplete. Coverage is deduplicated only when the covering
command also depends on the required prerequisites and no dependency cycle is
introduced. Dependent checks wait for the actual covering result. The original plan stays immutable.
A repeated identical command (the same command line and directory) is covered
by its first copy the same way, recorded as `(identical command)`, unless the
repeat waits on a prerequisite the first copy did not, which may make the rerun
meaningful. Discovery is also told never to plan a command twice.

`commandProfiles[command].onDemand` keeps a slow suite out of automated review
validation unless the change needs it: `{ "when": [<path globs>], "instead":
<command> }`. When the branch touches none of the `when` paths, the worker runs
`instead` in its place (recorded in that result's limitation) or skips it. This
repository uses it for `test:full`, `test:slow`, `test:all` and the
`test:agent:*:isolated` suites; see
[review preparation](../architecture/review-preparation.md#validation-commands).
Running a suite yourself is unaffected.

A missing `.orkestrator-test-scheduler.json` is normal and silent. One that is
present but unreadable, oversized, or invalid is *ignored* rather than fatal:
the run continues with no cooperative commands and no profiles, and reports the
reason (naming the file) on the run itself. Losing cooperative scheduling is a
degraded run; losing every command's evidence to a config typo is not acceptable.

Command timing counts wall time once: intervals with any executing group count
as execution; intervals with only waiting groups count as queued; setup and idle
gaps count as neither. Each ticket also keeps its own queue deadline. Parallel
work never multiplies command timeouts. Older runner channels without the wall
clock marker are timed from their observed state by the validation worker.

Queue explanations (resource holder, worker slots, estimated memory, or fairness)
are persisted with command results and survive inactive views and reconnects.
Only the environment's name (or a hashed worktree identifier), process IDs,
resource counts and start times appear in them, never command contents or
credentials.

A cooperative runner's startup (shell profile, toolchain resolution, transpilation) is allowed
a generous first-publish window before it is considered stalled; staleness is
then measured from its last successful read, not from spawn. A missing or stale
cooperative heartbeat makes validation incomplete.
Declared exclusive resources also reach those groups: constituents of one
command may share them internally, but another command waits while an owning
group is running unless the user selects Run.

Discovery must use selected entries verbatim as separate commands, choosing the
smallest non-overlapping set that satisfies the repository requirements. An
unconfigured wrapper that launches an aggregate runner while holding its own reservation
stops with an explicit infrastructure limitation (exit 75), instead of waiting
for its own capacity forever. Declare the wrapper's cooperation before using it.

After admission, the worker (and each cooperative group) rechecks HEAD.
Changed snapshots require rediscovery rather than certifying stale code. One
validation run still feeds the round's shared, hashed, immutable review artifacts;
reviewers do not each launch full suites. `incomplete` evidence carries a reason
and any partial logs. Reviewers must report that gap as a limitation, not invent
a failed test or claim full validation passed.

## Caching and duration history

Workspace and bridge package tests run as Turbo tasks, but both are declared
`"cache": false`. A replayed cache entry would let a group report success having
executed nothing, and this repository still tracks live flakes in
`docs/tests/flaky-tests/0000-index.md`, so a green that proves only "the inputs are unchanged" is
not worth the seconds it saves. Every aggregate invocation runs every test.

`build` stays cacheable, and it is the expensive dependency. Only the backend
and CLI `test:workspace` tasks depend on it, through the root `turbo.json`,
because `apps/backend/tests/standalone.test.ts` and
`packages/cli/tests/cli.test.ts` consume `dist`. Web, web-public, desktop and
protocol override `dependsOn` to `[]` in their own `turbo.json`: their tests
consume no build output. The workspace group asks Turbo for `build` and
`test:workspace` in one invocation, so every build still runs while
independent tests overlap it, and a warm run skips the rebuilds. Both test
tasks keep their `inputs` declarations, which name the shared Bun configuration
and preload files alongside the package files, so the wiring is already correct
if caching is ever reconsidered.

Turborepo 2.8 automatically shares its local cache across linked Git worktrees
when no explicit cache directory is configured. Do not add a relative
`--cache-dir .turbo` or `cacheDir` setting: an explicit relative directory
disables that worktree sharing and turns each new agent worktree into a cold
build. A fresh CI checkout has no local cache to share, so CI restores
`.turbo/cache` with `actions/cache` (see the CI notes above); there is no
remote cache.

Bundle-only builds (the backend, the CLI and the bridges) leave test files
out of their Turbo `inputs` (`*.test.ts`, `*.test.tsx`, `__snapshots__/`,
`tests/`, `test-fixtures/`, `tsconfig.test.json`), so a test-only edit leaves
their file inputs unchanged. A clean-to-dirty edit also clears the build
commit stamp, which changes the backend build key and the desktop build that
depends on it. A package whose `build` depends on its own `typecheck` (web,
desktop, web-public, protocol) still rebuilds when its typecheck reruns. The Pi and Cursor bridges vendor their
SDK closure in a separate `vendor` task keyed on their manifest, vendor script
and the lockfile, so a source-only edit re-bundles without re-copying
`dist/node_modules`.

The aggregate groups pass `--output-logs=new-only`, which streams the output of
every executing task and hides only replayed build logs. Streaming is what keeps
the no-progress watchdog meaningful, and it is why a passing group's log still
shows real per-package test counts. They also pass `--log-order=stream`: Turbo's
default `auto` order becomes `grouped` whenever it detects CI, which holds a
task's output until the task exits. On a four-core GitHub runner the backend
package runs on one Bun worker for longer than the five-minute watchdog, so
grouped output got it killed on every CI run.

`--continue=dependencies-successful` keeps a failing package from cancelling
the rest of its group, so one run reports every failing package. A task whose
own dependency failed still does not start.

Turbo runs each package script from that package's directory, and Bun reads
`bunfig.toml` from the invocation directory without walking up to the repository
root. Backend, desktop, package and bridge test scripts therefore name the
Node-only preload explicitly with `--preload ../../tests/setup-node.ts`.
Dropping it is not a silent no-op: it is what sets `CODEX_BRIDGE_NO_SERVER`,
isolates the git configuration and the worktree root, and installs the bounded
diagnostics, so without it the codex bridge suite binds a real port and fails.
`apps/backend/bunfig.toml` names the same preload, so a bare `bun test <file>`
from `apps/backend` is isolated too; Bun loads a preload named in both places
once. Without it a backend test fell back to `ORKESTRATOR_WORKTREE_DIR` from
the shell, or to a non-canonical `os.tmpdir()` such as macOS `/tmp`.

Turbo runs in strict environment mode and passes a task only the variables
`turbo.json` declares. `TMPDIR` is in `globalPassThroughEnv` (not hashed), so
the workspace and bridge groups use the same temporary directory as the root
group and the caller: an operator's choice is honoured, and an aggregate run
with a private `TMPDIR` can be inspected afterwards for leftovers. Before
2026-10-26 Turbo dropped it and those groups fell back to `/tmp`.

Every Bun test process, and the runner of every Playwright suite
(`test:browser`, the real-stack `e2e/agent-testing` configs and
`test:preview:browser`), then moves to a private `TMPDIR` of its own, `ork-test-tmp-<pid>-<random>`
(`tests/private-tmpdir.ts`, loaded by `tests/isolate-tmpdir.ts` after the
other isolation preloads). It is made in the process's temporary directory,
except on macOS, where it goes under `/private/tmp`: inside the 49-character
per-user directory, test Unix sockets passed the 104-byte limit. If the shorter
root denies creation, it retries beneath the existing TMPDIR. If neither root
allows creation, TMPDIR and its ownership variables stay unchanged. Children
inherit the selected TMPDIR, so a Playwright browser profile
(`playwright_chromiumdev_profile-*`, a name with no owner in it) or anything
else a test leaves lands inside a directory a later run can attribute and
remove. The preload removes its directory when its `afterAll` runs unless a
live process still names it; a killed process's directory is removed by the
next test process once the owner has exited and the directory is an hour old
(to-do 0248, retired). A test that needs the shared temporary directory reads
`ORKESTRATOR_TEST_PARENT_TMPDIR`. A process a test starts to outlive it, such
as the `dev:test` launcher a real-stack spec restarts, gets
`outlivingProcessEnv()` from the same module: the private directory is removed
when the runner exits, and only a command line, never an environment, keeps it
(0830). Linux limits a Unix socket path to 108 bytes and Chromium puts its
`SingletonSocket` in `TMPDIR`, so a test that launches full Chrome under a
temporary directory of its own keeps that directory's names short. For a leak
hunt, set `ORKESTRATOR_TEST_KEEP_PRIVATE_TMPDIR=1` so each private directory
is kept for inspection.

This was checked on Linux host A (2026-11-11) and on macOS 27.2
(Mac A, Apple M5 Pro, 18 cores, 2026-11-13; to-do 0248, retired). Each run got a
new empty `TMPDIR`: `mise run test:agent:design:isolated --no-agent-credentials`
and `mise run test:preview:browser` (Chromium and WebKit; the hosts had no
Firefox build). Afterwards the `TMPDIR` held no
`playwright_chromiumdev_profile-*`, `playwright-artifacts-*` or
`ork-test-tmp-*`, only Node's and Playwright's caches (plus, on Linux,
Electron's `scoped_dir*` and the system Chromium's ownerless
`org.chromium.Chromium.*` directories). On macOS the runner's own `/private/tmp/ork-test-tmp-<pid>-*` was gone once it
exited. On a host shared with other builds, `/private/tmp` gains
`ork-test-tmp-*` directories from their runs too. Find this checkout's from
the owner PID's working directory while it is alive. For an exited owner,
compare its `node-compile-cache` entries with your own run's: Node keys them
by script path, so another checkout's directory shares none.

A test that writes hundreds of megabytes or more does not use the temporary
directory. On Linux
`/tmp` is often a tmpfs with a limit per user that `statfs` does not report, and
one test that reaches it fails that user's other tests too (flake 10818), or
fails itself when other work has filled it (flake 10967). Use
`createLargeTempDir` from `tests/large-temp-dir.ts` and tell it how many bytes the
test needs: it makes a PID-named directory in `/var/tmp`, or in the temporary
directory when `/var/tmp` has too little room and the temporary directory is on
disk, and removes what a killed run left there. When no place has the room the
test fails; it must not return early, which would count as a pass. On such a host,
name a directory with room in `ORKESTRATOR_TEST_LARGE_TMPDIR`.

A test removes a temporary directory it made itself, after whatever holds the
directory open has finished, and awaits the removal so the process cannot exit
first. Classes that keep writing after their owner returns expose a `settled()`
that only waits (for example `TerminalHistory`, `McpManagementService`,
`SharedScanQueue` and `DiffStatsTracking`); await it, or the fixture's `stop()`, before the removal.
`tests/temp-sweep.ts` is the fallback for prefixes that cannot be removed at
source: it removes a PID-owned directory only when that PID is dead and the
directory is past its age limit. The test preloads sweep their own leftovers
(Git config, worktree and private `TMPDIR` directories, listed in
`tests/test-temp-sweeps.ts`). The aggregate runner runs those three sweeps once
before the groups start and sets `ORKESTRATOR_TEST_TEMP_SWEPT=1`, so the
preloads skip them instead of repeating them for every test file; a direct
`bun test` still sweeps in each process. Some entries in a shared temporary directory
are not leaks: `orkestrator-test-run.*` (failure logs, kept 7 days by
`scripts/test-all.ts`), `orkestrator-test-scheduler-v1-<uid>`,
`orkestrator-test-timings.*`, `orkestrator-mcp-locks-<uid>`, and other tools'
own caches. The 2026-10-26 to 2026-10-29 leak hunt that set these rules is
to-do 0247 in git history.

The Windows process-marker qualification from retired to-do 0247 is explicitly
deferred under the current [platform support scope](../../README.md#quick-start):
Windows is unsupported and the backend refuses to start on `win32`. This is a
scope disposition, not a Windows pass. If Windows support resumes, reopen the
process-marker regressions and the real-Chromium escaped-browser ownership
check on Windows before claiming cleanup qualification there. The Chromium
check belongs to the transcript-artifacts area suite and requires Chromium to
be available. Linux procps and macOS/Unix `ps` evidence do not establish Windows
execution.

The runner also keeps Bun timing profiles in a private temporary directory
keyed by the Git common directory and worktree path. Bun updates these files after each aggregate
run and uses them to schedule slow files earlier on future runs. The profiles
are reused within a worktree and contain durations, not test output. Separate
worktrees have separate writable profiles so concurrent runs cannot corrupt
each other's timing files. Do not point concurrent worktrees at the same
`ORKESTRATOR_TEST_TIMINGS_DIR` override. Turbo's immutable build cache remains
shared across worktrees.

When comparing performance, record whether the run was cold or warm, the commit,
the host's logical core count, and whether a development profile or another
focused suite was active. These are diagnostic reference points, not fixed
pass criteria:

- **18-core reference machine** (2026-09, before the backend and desktop
  suites moved into their packages): about 188 seconds cold and 75 seconds
  warm.
- **GitHub's `ubuntu-latest` runner** (Ubuntu 26.04, four cores, 16 GB;
  `mise run test:full`, `main` runs of 2026-10-25): workspace group
  1,215–1,296 s, with the backend package 700–755 s and web 377–407 s, which
  run one after the other at one worker each on four cores; root and
  agent-support 199–214 s; bridges 145–191 s, of which ACP is 140–152 s. The
  test job takes about 21 minutes. By `main` run 41549578197 (2026-11-02,
  still one job) the workspace group took 1,998 s, with the backend 1,404 s and
  web 416 s; root 253 s and bridges 178 s. That run was the last measured before
  CI moved to shards, and the shards have no reference timing yet.

## Parallel isolation and Bun module mocks

The suite is dominated by I/O waits (tests that boot real backend processes, bind
ports, drive happy-dom) rather than CPU, so it parallelizes well:

- **Within a group** — `bun test --parallel` spreads test *files* across worker
  processes. This is where nearly all of the win is (the root suite alone goes
  from ~100s to ~30s).
- **Across groups** — `scripts/test-all.ts` runs the workspace, root, bridge and
  protocol groups concurrently, with bounded worker pools (`planWorkers`) so
  the three worker-consuming groups cannot oversubscribe a small CI runner.
  Larger hosts give their extra capacity to the package tasks (two workers
  each, the backend up to four) while keeping at most two active; root keeps
  one worker there, because the workspace group, not root, is the long pole.
  The root
  group's DOM and node invocations share its workers: side by side when it
  has two or more, one after the other in a single lane when it has one (every
  host of eight cores or more), so the split never raises the aggregate
  ceiling. iOS is opt-in through `test:all` and runs
  last and alone because the simulator is a single shared resource.

Group output streams to private bounded files while only the head and tail of
each group's output and the Bun failure reports stay in memory. The detailed
section at the end starts with the guard stage and its output (one line per
guard), then gives every group its banner and a `Tests:` line totalling Bun's
summary counts across its packages; failing groups also print their head and
tail and failure reports, and retain compressed artifacts. **Every** failing group is reported rather than stopping at the first.

Always add `--parallel` when running a suite directly; a sequential run of
`tests/` takes roughly three times as long.

**`--parallel` implies `--isolate`.** Each test file gets a fresh module registry,
so a test that only passed because a *sibling* file had mutated a global will
fail. That is a real bug being exposed, not a parallelism problem: fix the
test to set up what it needs itself. `bridges/claude-bridge/src/routes/events.test.ts`
is the worked example — it guarded its `globalThis.TransformStream` polyfill with
`if (!globalThis.TransformStream)`, so it silently depended on another suite
installing that global first.

Before assuming a parallel-only failure is a race, run the file on its own:

```bash
bun test path/to/one.test.ts   # if this fails alone, it was never self-sufficient
```

### Bun `mock.module()` rules

Bun 1.5 isolates module mocks between test files. Within one file a
`mock.module()` replacement still affects other tests sharing that module
registry, even after `mock.restore()`.

Use this stable pattern:

1. Put truly shared mocks in `tests/setup.ts`.
   - Example: native wrapper mocks from `@/lib/native/*` are registered once there so files do not fight over competing global mocks.
2. If some tests need a mocked module but other tests need the real module, keep the module real in `tests/setup.ts` and put **shared mock functions** in `tests/mocks/*`.
   - Example: `tests/mocks/clipboard-paste.ts` exports reusable mock functions, and `terminal-paste.test.ts` wires them up per-file with `mock.module(...)`.
3. Prefer mocking narrow dependencies, not broad app modules or shared UI components.
   - Avoid top-level mocks for modules like `@/components/chat/NativeMessage` unless the whole suite should use that fake. These are especially likely to pollute unrelated tests.
4. Do not assume `mock.restore()` fixes module-cache pollution.
   - It is useful for resetting function state, but it is not a reliable isolation boundary for `mock.module(...)` in Bun.
5. Before adding a new `mock.module(...)`, search for existing comments/patterns in `tests/setup.ts` and `tests/mocks/`.
   - If the same module is mocked in multiple files, centralize it or convert to shared mock functions.

Practical rule:
- If a mock must be visible to many suites, register it once in `tests/setup.ts`.
- If only one file should use the mock, keep the `mock.module(...)` local and back it with reusable mock fns from `tests/mocks/*` when helpful.
- If another suite imports the real module, do **not** add a competing global mock for that module in a random test file.

### Snapshot-and-restore pattern for unavoidable sibling-component stubs

When a test *must* stub a sibling component that has its own test file (e.g. `ChatTab.test.tsx` stubbing `./ComposeBar`, when `ComposeBar.test.tsx` needs the real module), snapshot the real module before installing the stub and restore it in `afterAll`. Bun caches the first `mock.module` factory result, but a subsequent `mock.module(path, () => snapshot)` call does override the cache for future imports.

```typescript
import { afterAll, mock } from "bun:test";

// 1. Snapshot the real module BEFORE any mock.module call that would replace it.
import * as realComposeBar from "./ComposeBar";
const realComposeBarSnapshot = { ...realComposeBar };

// 2. Install the stub.
mock.module("./ComposeBar", () => ({ ComposeBar: () => <button>Stub</button> }));

// 3. Restore when this file's tests finish so later files see the real module.
afterAll(() => {
  mock.module("./ComposeBar", () => realComposeBarSnapshot);
});
```

Use this only as a last resort — prefer not mocking sibling components at all when feasible (see rule 3 above).

## Diagnose a failure

Use this order:

1. Read the aggregate summary to identify the failing group and whether a
   watchdog or output bound fired.
2. Inspect the compressed failure tail from the printed artifact directory.
3. Rerun the owning file alone with the same relevant environment and
   `--parallel=1`.
4. If it fails alone, diagnose the test or product behavior. If it passes alone
   after failing in the normal aggregate or parallel suite, treat it as a
   credible flake and follow the repository flake workflow.
5. Rerun the affected group or `mise run test:changed`; finish with the full
   suite once the cause is addressed.

Keep [the flake registry](../tests/flaky-tests/0000-index.md) current for
credible flakes. Its top-level index only lists the ten group folders; each
group's own `0000-index.md` table tracks its cases. Search the group indexes
first; open only the matching case file.
Record the exact test and file, original command and worker configuration,
failure message and duration, suite counts, isolated rerun command and result,
observation date, the observing branch's base commit
(`git merge-base HEAD origin/main`), and an evidence-backed hypothesis. Run
`mise run flaky:recurrence -- <case-id> --base <that commit> --registry-ref origin/main`
before calling a failure a recurrence: a base that predates the case's fix is
not one. Before a flake sweep, run `mise run flaky:stale` and close the cases
that are already fixed first. Do not skip, loosen, or delete a test to hide an
intermittent failure. Do not call a test flaky because it failed once: rerun the
owning file alone first and keep both results.

Treat a flake as a possible product race before treating it as a slow test:
ask whether a user on a slow machine would hit the same gap. Four of the 100
flakes resolved on 2026-11-06 were product bugs (an early SIGTERM orphaning a
command, a ready line printed before its handler, a frame listener registered
a render late, a token check accepting four spellings). Raise a test's budget
only for work that is genuinely heavy and has nothing to await, and say so
beside the budget.

Add a new case's row at the end of the group table and change a status in place,
so parallel branches touch different lines. The case takes a reserved number and
a claim file in the same change ([number claims](../number-claims/README.md)).
When fixed, retain the case-file history and mark the
case resolved in the same change, with the Resolution section the registry's
[Recording a case](../tests/flaky-tests/0000-index.md#recording-a-case) rules
describe.

Aggregate runs remove an ambient `ORKESTRATOR_BRIDGE_DEBUG`, the only bridge
debug flag still read, before spawning their groups (the per-bridge spellings
such as `CLAUDE_BRIDGE_DEBUG` are no longer read, so they are left alone). This
prevents a development profile's diagnostics from changing authoritative test
inputs. If a focused reproduction needs the flag, set it explicitly on that
focused command and record it with the result.

### Reproduce before fixing

A fix for a flake is only as good as the evidence that it addresses the
failure that was recorded. A stress run that passes says little when the
unchanged code would have passed it too. Work in this order:

1. **Make it fail on demand.** Recreate the condition the hypothesis names,
   against the unchanged code, until the recorded failure appears:
   - a race between two events: inject a delay (a temporary `await Bun.sleep`
     or a deferred promise) on the side that has to lose;
   - a port or resource collision: hold the port or resource from another
     process or a test fixture while the test runs;
   - a deadline that only load breaks: starve the test of CPU with the
     contention runner. On Linux it pins K busy loops (default 6) and the
     command to one core (default the last), leaving the rest of the host
     alone, and stops only the burners it started:

     ```bash
     mise run test:logged -- --name repro -- \
       bun scripts/test-under-contention.ts --burners 6 -- \
       bun test path/to/owner.test.ts --isolate --rerun-each=5
     ```

     `mise run test:contention -- [--core N] [--burners K] [--duration S] -- <command>`
     is the same runner. One core is too little for a spec that starts the
     whole app; `--cores 8-15 --burners 8` shares a range of cores instead. It propagates the command's exit status and prints
     one summary line (core, burners, elapsed, exit). Without `taskset`
     (macOS) the burners run unpinned and it says the condition is weaker.
2. **Show the fix passes under the same condition.** Rerun the same
   reproduction (the same delay, held port or contention command) with the fix
   in place.
3. **Stress it.** Run the owner repeatedly with `--rerun-each=N`, under
   contention when load was the trigger. `--rerun-each` reruns the file's tests
   in one process, so a file that is not rerun-safe (module-level state, a
   fixture created once, a server bound at import) can fail for that reason
   alone. Keep `--isolate` on such runs: without it Bun resets the per-test
   budget after the first pass, so later passes fall back to five seconds
   (see [Controlled time](#controlled-time)). For a file that is not
   rerun-safe, loop fresh processes instead:

   ```bash
   mise run test:logged -- --name stress -- bash -c \
     'for i in $(seq 20); do bun test path/to/owner.test.ts || exit 1; done'
   ```

Record the result in the case's Resolution section as
`Reproduced: yes — <how>` or `Reproduced: no — <why>`, with the stress command
and its result. A fix that only raises a timeout without a reproduction is
weaker evidence; say so rather than presenting it as proven.

### Prove a bug-fix test

A new test that passes on the fixed code may have passed on the broken code
too, and then it protects nothing. `mise run test:prove` runs the test written
for a bug on the code before the fix and on the fixed code. The test is proven
when it fails its own check before and passes after.

```bash
mise run test:prove -- path/to/owner.test.ts --test "outer > name of the test"
```

**When and who.**

- Only for a bug fix, and only for the test written for that bug. New features
  and existing tests do not need it.
- Once, when the fix is finished: not after each edit or review round.
- In a build pipeline the Verify step runs it, and the earlier steps leave it
  alone. Otherwise the agent that made the fix runs it just before its final
  report.
- Not for browser, Docker, Electron or iOS suites; it runs Bun tests only. A
  test in the [slow tier](#test-tiers) is skipped unless the user or the ticket
  asks for it; `--slow` includes it.

**The result.** Copy the `RESULT:` line, which names both commits, into the
report or the pull request.

| Old code | Fixed code | Result |
| --- | --- | --- |
| Fails its own check | Passes | Proven |
| Passes | Passes | The test does not detect the bug |
| Fails its own check, or passes | Fails | The fix does not work, or the test is wrong |
| Could not run, or stopped on an error | Any | Not proven, with the reason |
| Fails its own check, or passes | Could not run | Not proven, with the reason |

**It never blocks a pull request.** Any result other than proven, a skipped slow
test included, is information for the reviewer: report it with its reason and
open or finish the pull request as usual. The command therefore exits 0 for
every result; exit 2 means it was called wrongly, 1 that it failed itself.

Only a failed expectation counts: `expect`, or an assertion from
`node:assert`. A missing import, a crash, a timeout or a thrown error (also a
Testing Library query that finds nothing) shows that the test could not answer,
not that it saw the bug. To make "not proven" say more:

- When the bug is that something throws, assert it:
  `expect(() => run()).not.toThrow()`.
- When the old code rejects a promise the test expects to resolve, use
  `await expect(async () => run()).not.toThrow()`. `.resolves` reports the
  rejection without its reason, which can be a missing import, so it does not
  count.
- Leave the message out of `expect(value, "message")`. Bun reports its failure
  like any thrown error, so it counts only when the report shows that a matcher
  raised it, which it does not for `() => expect(value, "message").toBe(1)`.
- When the test needs a helper or fixture the branch added, give it to the old
  code with `--with <path>` (repeatable). Never pass the fix itself. The test
  file and its snapshot file are always given.
- When the branch has merged the fix already or has another base, name the
  commit before the fix with `--old <commit>`. The default is where the branch
  left `origin/main`.

The line `failed its own check: …` shows the expectation that failed. Read it: a
check can also fail on the old code for a reason other than the bug.

Both sides run in copies inside one temporary folder, through the test's owning
suite, and only the named test runs. A third copy lists the file's tests first,
so nothing has run in the other two before. A name that Bun's filter cannot tell
from another test's (`group > adds` and `group adds`) is refused with exit 2.
The fixed code is `HEAD` plus uncommitted changes. The copies hold no ignored
files such as build output or `.env`; a CLI test's build is made in each. The
checkout itself is only read, and the folder is removed at the end, also after
an interruption. When the old code has a symbolic link where the test's
directory belongs, the result is not proven. Installed dependencies
are reused when `bun.lock` and the patches are the same on both sides; otherwise
the old code's are installed separately, and the output says so. Each run stops
after 300 seconds, or `--timeout <seconds>`.

## Verification by change type

Use the default suite plus the additional evidence relevant to the change:

| Change | Minimum additional verification |
| --- | --- |
| Test runner, package scripts, Turbo configuration | Focused runner unit tests, then both cold-enough and warm `mise run test` observations |
| Backend, protocol, or bridge | Owning file/package tests; exercise subprocess cleanup when lifecycle code changed |
| A bridge's engine boundary, or an agent SDK/CLI pin | The bridge's provider-replay corpus (`src/conformance-provider-replay.test.ts`, in its default group); read any changed expectation before regenerating it ([provider replay](../../tests/conformance/provider-replay/README.md)) |
| React component or store | Owning component/store tests and `mise run test:browser` when browser behavior matters |
| User-visible or background renderer flow | Isolated-stack browser cycle, including inactive-environment rehydration |
| Electron main/preload/IPC | Focused Electron tests plus `mise run test:agent:electron` |
| Desktop packaging (`build` in `package.json`, `extraResources`) or how main loads the production renderer | `mise run package:linux:unpacked` and `mise run package:linux:unpacked:test`, then `mise run test:agent:electron:packaged` on Linux |
| Electron fuses (`build.electronFuses`), `electron-builder*.ts`, or desktop dev-mode gating (`apps/desktop/electron/dev-mode.ts`, `main.ts`) | `mise run test:package:security` on macOS or Linux: unsigned local shipping `--dir` build, fuse read (`output/package-security/`) and the hostile-launch spec ([agent-testing.md](agent-testing.md#packaged-app-electron-spec)) |
| Docker lifecycle or ownership | Local fixture coverage plus `mise run test:agent:docker` |
| Service previews: private origins, publication, bootstrap, request forwarding, or the preview fixtures | `mise run test:preview:browser` (all three engines); add `mise run test:preview:docker` for target resolution, port publication or the relay, and `mise run test:agent:electron` for the desktop tunnel. See "Opt-in preview checks". |
| iOS | `mise run test:all` on macOS with Xcode, or report that iOS was not run |

For real-stack flows, artifact handling, authentication, and safe profile
cleanup, follow [agent-testing.md](agent-testing.md). Stop and reset profiles
after the run unless their retained state is explicitly part of the evidence.
