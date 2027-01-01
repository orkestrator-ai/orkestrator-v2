# Live-provider and platform qualification

Checked against `main` at `17d28238c` (2026-11-13).

## Task analysis

Analysed 2026-11-13 against `main` at `17d28238c`. Updated 2026-11-14 for the
user's decisions on tasks 6 and 8, 2026-11-15 against `main` at
`a8b89f154` for task 8's workflow, and 2026-11-28 against `main` at
`a8e5ea708` for the user's answer to task 7.

### Tasks

5. **Codex live and cold row layout**: a multi-agent v2 turn is one assistant row live but two after a cold reload; scrub the recorded stream, add it as a fixture, then align or document. Status: blocked (waits on 7568: 0031 task 5; the current layouts are pinned by a credential-free test).
6. **Re-qualification rule after agent bumps**: write the maintainer's chosen rule into `docs/development/upgrade-agents.md`. Status: done (2026-11-14: the user chose the recommended rule; it is in [upgrade-agents.md](../../development/upgrade-agents.md#re-qualify-live-features-after-a-bump)).
7. **Provider logins and run ownership**: list which hosts hold which provider logins for agent-test profiles, and who runs the billed, macOS, iOS and two-machine batches. Status: done (2026-11-28: the user's answer and the login table are under [Current state](#provider-logins-and-run-owners-2026-11-28)).
8. **Scheduled CI for platform runs**: add a weekly and `workflow_dispatch` Linux job that runs `mise run test:agent:electron` under `xvfb-run` on GitHub runners, on the container workflow's schedule (the user's choice, 2026-11-14). Status: done (2026-11-15: `.github/workflows/electron-qualification.yml`; reading its first runs is 7568, 0031 task 8).

Task 7 was answered by the user on 2026-11-28 and is done. Only task 5 is left, and it waits on a 7568 recording, so no agent work remains in this file until that recording exists. Tasks 2 (the transcript part coverage spec), 9 (Current state and the batching index) and 10 (the `graph-profiles` scenario) were done on 2026-11-13; see [Assumptions and decisions](#assumptions-and-decisions). Their live runs are items in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md#cross-cutting) (0031 tasks 2 and 10).

### 5. Codex live and cold row layout

**Problem.** A Codex multi-agent v2 turn is one assistant row live but two rows after a cold reload, so a reload visibly reshapes the transcript.

**Context.** Live spawns arrive only as `subAgentActivity` items, which are not tool calls, while the rollout's `spawn_agent` calls split the row (`bridges/codex-bridge/src/history/rollout.ts`). `bridges/codex-bridge/AGENTS.md` ("One row per model response") defines the live boundary.

**Investigation.** The live boundary rules now also open a row on a new tool call after `thread/tokenUsage/updated`, but neither rule fires on the final agent message after activity-only items, so the description still holds. `apps/backend/tests/codex-subagent-cards.test.ts` pins both layouts (one live row with intro, four cards and summary; two cold rows). The recorded-fixture checklist in `bridges/codex-bridge/src/testing/fixtures/README.md` still has "sub-agent spawn and collaboration" unticked, so no recorded stream exists to decide from. The Codex pin is `CODEX_CLI_VERSION` in `docker/Dockerfile` (0.167.0 on 2026-11-13).

**Decisions.**

- **How to get the evidence?** The live sub-agent turn recorded with `CODEX_BRIDGE_RECORD_NOTIFICATIONS` on the current pin is 7568 (0031 task 5), because it spends Codex turns. This task then scrubs it with `scripts/scrub-codex-recording.ts`, reads the diff, and adds it as the fixture README's missing "sub-agent spawn and collaboration" fixture, replayable through `replay-recording.ts`. Deciding from the existing synthetic fake is not enough: it was written to the incident's shape, not to the current pin's stream.
- **Which layout should win?**
  - **Split the live row when a `subAgentActivity` item follows a finished response, matching cold (recommended).** Only if the recording shows a `tokenUsage` report between them.
    - Pros: one row per model response, as invariant 14 requires; reload no longer reshapes the transcript.
    - Cons: a new boundary rule in the live accumulator, which must not await anything (invariant 9).
  - **Keep both and document why they differ.**
    - Pros: no change; cards are identical either way.
    - Cons: a reload still moves the final answer to a new row, which users can see.

### 6. Re-qualification rule after agent bumps

**Problem.** There is no rule for whether a feature qualified on one provider pin must be re-run after an SDK or CLI bump, and the CLI, slash-command and MCP files raise the same question.

**Context.** The file recommends: no blanket re-run; re-run only the bumped engine's opt-in live specs, and re-qualify a feature only when the changelog touches it. Left to the maintainer.

**Investigation.** `docs/development/upgrade-agents.md` already has one such rule: slash commands must be re-qualified for every provider whose pin moved, before the upgrade merges, plus the inactive-path check. So the runbook has started answering this per feature rather than generally. Two opt-in specs added on 2026-11-13 are natural candidates for a per-bump rule: `transcript-parts-live.spec.ts` (Claude) and the coordinator suite's `graph-profiles` scenario (every provider).

**Decisions.** Which rule to adopt was the maintainer's call (7568, 0031 task 6, from 2026-11-10). The user chose the recommended rule on 2026-11-14 (see Assumptions and decisions), and it is written into [upgrade-agents.md](../../development/upgrade-agents.md#re-qualify-live-features-after-a-bump). Done.

### 7. Provider logins and run ownership

**Problem.** Live-provider runs need a host signed in to that provider, and nothing recorded which host holds which login or who runs the billed, macOS, iOS and two-machine batches, so each run began by finding a signed-in host.

**Context.** Agent-test profiles copy or reuse host logins through `--credential-source` ([credentials-and-models.md](../../development/credentials-and-models.md#agent-test-credential-policy)). Agents never sign in or out of a real login, so a lapsed login waits on the user. The question was a 7568 item (0031 task 7) from 2026-11-10.

**Investigation.** On 2026-11-28 the user answered: Mac A (Apple M5 Pro, 18 cores) is the host for test runs that use provider logins; such runs stay few and cheap; and an agent asks the user's permission before any heavy testing or testing with many paid calls. The login table under [Current state](#provider-logins-and-run-owners-2026-11-28) is built from the runs already recorded in the repository and from the coordinator's report of the 2026-11-28 runs. It lists availability only, never a secret. Nothing in the records shows a login on Mac A yet, so every Mac A row reads "not verified".

**Decisions.** Done 2026-11-28. The user's answer is recorded under [Assumptions and decisions](#task-7-provider-logins-and-run-owners-2026-11-28), with the options it settled.

### 8. Scheduled CI for platform runs

**Problem.** Live and platform runs are manual, so regressions on macOS, Electron and Docker show up only when someone qualifies.

**Context.** The credential-free Electron suite (`mise run test:agent:electron`) is the cheapest platform run to schedule; provider suites spend tokens and need secrets.

**Investigation.** As of `17d28238c`: `container-live-qualification.yml` runs the opt-in live Docker suites against a real Linux Engine on both architectures (weekly, on demand, and on pull requests touching them); `native-application-menu.yml` runs three Electron specs under `xvfb-run` on Linux and on Windows and macOS runners, and the packaged log controls on Linux and macOS, but only on pull requests that touch its paths and on demand, never on a schedule; `validate-bun-runtime.yml` builds the packaged desktop app and the image nightly, with macOS runners; `claude-apparmor-qualification.yml` and `mixed-version-qualification.yml` run weekly. No workflow ran the whole `test:agent:electron` suite, nothing runs a live provider, Docker Desktop or iOS. `validate-bun-runtime.yml` notes the Free plan's limit of five concurrent macOS runners.

On 2026-11-15 (`main` at `a8b89f154`): the suite's 19 spec files (`playwright.electron.config.ts`) bundle the desktop main process themselves (`scripts/electron-bundle.ts`) and start their own Vite, so the job needs no build step. Their host needs are Xvfb, Electron's shared libraries, `xdotool` and ImageMagick for the native-menu input case (`ORKESTRATOR_NATIVE_MENU_INPUT=1`, as `native-application-menu.yml` sets on Linux) and `vim` for `terminal-input-resume-electron.spec.ts`, which skips without an editor. The opt-in cases stay skipped on the runner: container environments (`ORKESTRATOR_AGENT_TEST_ELECTRON_CONTAINER`), the transport CPU measurement (`ORKESTRATOR_LOCAL_TRANSPORT_CPU`), the Wayland rendering case, and the macOS-only hidden and locked-screen window cases. The workflow has not run yet: dispatching it needs the file on `main`, so its first result is 7568 (0031 task 8).

**Decisions.** Done 2026-11-15: `.github/workflows/electron-qualification.yml`, pinned by `tests/unit/ci-workflows.test.ts` and described in [agent-testing.md](../../development/agent-testing.md#electron-specs-and-their-display); the choices made are under [Assumptions and decisions](#task-8-a-workflow-of-its-own). Which runs become scheduled jobs was the maintainer's call (CI cost and runner choice). The user chose on 2026-11-14 (see Assumptions and decisions): add `mise run test:agent:electron` as a weekly plus `workflow_dispatch` Linux job under `xvfb-run` on GitHub-hosted runners, on the same schedule as `container-live-qualification.yml`. No macOS runner. Live provider suites stay manual: they spend tokens and would need provider secrets in CI. The job is credential-free, so an agent can write it; run it once with `workflow_dispatch` on the branch (or record that the first scheduled run is the evidence) and record the result here. Keep `WAYLAND_DISPLAY` and `ELECTRON_OZONE_PLATFORM_HINT` unset as [agent-testing.md](../../development/agent-testing.md#electron-specs-and-their-display) describes.

Most features ship with unit, contract and credential-free real-stack coverage
on Linux. The gate that is missing most often is the same everywhere: a run
against real providers, or on a platform the repository's CI does not have
(macOS, Docker Desktop, a real Electron window, Safari and iOS, a second
machine). This file holds what those runs share: the prerequisites, a batching
index so that one session on a platform, or with one provider's credentials,
closes items in several todo files at once, the checks that have no other home,
and the test-profile isolation gap that makes live results less trustworthy.

The owning todo file keeps the detail of what to assert and records the
evidence. This file only points at it.

## Current state

- Isolated profiles: `mise run dev:test --profile <name> --fixture`, narrowed
  with `--credential-source <name>` (repeatable), `--agent-platforms <list>`,
  `--no-agent-credentials` and `--fixture-environments local,container`. The
  procedure is in [`agent-testing.md`](../../development/agent-testing.md) and the
  per-platform credential matrix is in
  [`credentials-and-models.md`](../../development/credentials-and-models.md).
- One-shot and opt-in suites that live runs use:
  - `mise run test:agent:browser:isolated` and `mise run test:agent:design:isolated`
    (disposable profile, then stop and reset);
  - `mise run test:agent:browser` against an already running profile;
  - `mise run test:agent:docker` (only tests whose title matches `Docker fixture`);
  - `mise run test:agent:electron` (`e2e/agent-testing/playwright.electron.config.ts`);
  - `mise run test:cli:scenarios` (credential-free unless `--provider`);
  - `mise run verify:opencode2:live` (OpenCode 2's live set; the 1.x
    `verify:opencode:live` was removed with OpenCode 1.x on 2026-11-11);
  - `mise run test:agent:coordinator` (one disposable profile per platform;
    `--credential-source <platform>` and `--scenario <name>` narrow it), whose
    scenarios include `graph-profiles` (0031 task 10, below);
  - opt-in env gates such as `ORKESTRATOR_AGENT_TEST_LIVE_OPENCODE=1`
    (`e2e/agent-testing/opencode-live.spec.ts`),
    `ORKESTRATOR_AGENT_TEST_LIVE_ANNOTATIONS=1`
    (`e2e/agent-testing/web-annotations-gateway.spec.ts`),
    `ORKESTRATOR_AGENT_TEST_LIVE_TRANSCRIPT_PARTS=1`
    (`e2e/agent-testing/transcript-parts-live.spec.ts`, scripted by default,
    `ORKESTRATOR_AGENT_TEST_TRANSCRIPT_PARTS_MODEL=live` for a real Claude
    login) and `ORKESTRATOR_AGENT_TEST_GRAPH_PROFILES_FAKE=1`
    (`e2e/agent-testing/graph-profiles-fake.spec.ts`, the `graph-profiles`
    scenario on Claude against the loopback model).
- Scripted Claude: `e2e/agent-testing/fake-anthropic-model.ts` is a loopback
  Anthropic endpoint a profile's isolated Claude home is pointed at, so the
  real Claude CLI and bridge run with no credential and nothing billed. Beyond
  holds, streams and a `Bash` write, it plays scripted tool calls
  (`[script:<id>]`, filling in a workflow result key), fails requests to force
  retries (`[retry:<id>:<n>]`) and records the images and tools each call
  carried. A scripted pass is evidence about the product and the harness, not
  about any model.
- CI (`.github/workflows/`, as of `17d28238c`):
  - `ci.yml` (every push and pull request): format, lint, typecheck and the
    default suite on Linux, plus preview-worker staging parity on arm64 Linux;
  - `container-live-qualification.yml`: the opt-in live Docker suites against
    a real Linux Engine on both architectures, weekly, on demand and on pull
    requests that touch them;
  - `native-application-menu.yml`: three Electron specs under `xvfb-run` on
    Linux and on a Windows runner, and the packaged log controls on Linux, only
    on pull requests that touch its paths and on demand;
  - `validate-bun-runtime.yml`: the packaged desktop app and the image,
    nightly and on Bun, dependency or packaging changes, on Linux;
  - `macos-checks.yml` (added 2026-12-30): the macOS side of the three above
    (staging parity, both Mac builds, the native menu and the packaged log
    controls), nightly and on demand, reporting a check no hosted Mac took as
    not run ([macOS checks in CI](../../development/testing-guide.md#macos-checks-in-ci));
  - `claude-apparmor-qualification.yml` (Claude's Linux sandbox on Ubuntu
    24.04 against a scripted endpoint) and `mixed-version-qualification.yml`,
    weekly and on demand;
  - `publish-container.yml`: the image and its native amd64 and arm64
    final-image smoke;
  - `electron-qualification.yml` (added 2026-11-15, task 8): the whole
    `mise run test:agent:electron` suite under `xvfb-run` on one
    `ubuntu-latest` runner, weekly on the container workflow's schedule, on
    demand and on pull requests that change it or the suite's membership,
    with no secrets.

  No workflow runs a live provider, Docker Desktop, iOS or the whole Electron
  suite on macOS. `mixed-version-qualification.yml` retires with the
  legacy-retirement sweep (8108 (retired) task 4).
- Almost all recorded evidence is from Linux amd64 with Docker Engine 29.7.2,
  taken before the SQLite storage migration (#969) and the October agent
  upgrades (#964).
- Agent pins are not listed here (they went stale within two days): the
  container CLIs are the `*_VERSION` `ARG`s in `docker/Dockerfile`
  (`CLAUDE_CLI_VERSION`, `CODEX_CLI_VERSION`, `OPENCODE2_CLI_VERSION`,
  `GROK_BUILD_VERSION`, `PI_CLI_VERSION`), the SDKs are the bridges'
  `package.json` dependencies, and the host toolchain is
  `packages/toolchain/src/manifest.ts`. `tests/unit/version-drift.test.ts` keeps
  them in step. Each run's evidence records the pins it proved.
- Codex sub-agent cards have a permanent credential-free spec over the real
  bridge and backend: `apps/backend/tests/codex-subagent-cards.test.ts`
  (runs in `mise run test`) and `e2e/CodexSubagentCards.spec.ts` (renderer,
  `mise run test:browser`). Both drive
  `bridges/codex-bridge/src/testing/fake-codex-subagents.mjs` through
  `apps/backend/tests/codex-subagent-stack.ts`. The live run is recorded
  under "Codex sub-agent cards evidence" below.
- Agent-test provider homes: every profile has its own `CLAUDE_CONFIG_DIR`,
  `CODEX_HOME` and XDG directories, whether or not it authorizes the
  provider's credential source (`createBackendProcessEnvironment` in
  `apps/desktop/electron/backend-process.ts`). An authorized Codex or
  OpenCode source adds a restricted, owner-only copy of the host's
  `auth.json` with no refresh token, re-read on every start
  (`seedAgentTestProviderCredentials` in `apps/desktop/scripts/dev/profile-io.ts`);
  an authorized Claude source adds a process-scoped access token. Only Pi
  shares a host file (its `auth.json`, in place). See
  [`credentials-and-models.md`](../../development/credentials-and-models.md).

  Codex approval rules previously leaked through the shared home too. On
  2026-10-21 a profile run of
  `paused-interactions-live.spec.ts` answered a Codex command approval with
  the card's optional "Approve with command policy" choice (a harness bug,
  since fixed). Codex then wrote `prefix_rule(... decision="allow")` into the
  host's own `~/.codex/rules/default.rules`, and the next run's `touch` ran
  on the host policy without asking. The file was created by that run and
  removed afterwards. The isolated Codex home now covers `rules/` as well
  as `config.toml`.
- Agent-test isolation: availability reporting and spawning agree.
  `checkHostTool` (`apps/backend/src/core/host-tools.ts`) reports only
  managed binaries in an agent-test profile, and since 2026-10-25
  `resolveClaudeBinary`, `resolveCodexBinary`, `resolveOpenCodeBinary` and
  `resolvePiBinary` (`resolvePathFallbackAgentBinary` in
  `apps/backend/src/core/commands/agent-support.ts`) refuse the bare-name
  `PATH` fallback there too, with "`<Agent>` is not installed in this
  agent-test profile's toolchain". Other runtime flavours keep the fallback.
  Cursor and Grok (`resolveManagedAcpBinary`) never fall back anywhere.
  Covered by `apps/backend/src/core/commands/agent-support.test.ts`.
- A `dev:test` profile's backend reports the workspace package version, not
  Electron's (`desktopApplicationVersion` in
  `apps/desktop/electron/app-version.ts`, from #1265), so stream reconnects no
  longer raise the version reminder.

### Provider logins and run owners (2026-11-28)

The user's answer to task 7 (2026-11-28):

- **Mac A** is the default host for test runs that use provider logins.
- Keep such runs few and cheap.
- **Ask the user's permission before any heavy testing or any testing with
  many paid calls.**

Run owners:

| Batch | Runs on | Run by |
| --- | --- | --- |
| Provider-login runs | Mac A by default, with the required logins verified. The [1031 firewall-specific batch](../manual-test/7568-manual-test-checklist.md#agent-engines-and-provider-sdks) uses Linux host A (x64, 16 cores), with verified logins and the user's approval for the heavy batch. | the coordinator's agents |
| Native Linux batches | A Linux host that meets the item's requirements, including its distro and security policy when specified | the coordinator's agents |
| Other credential-free and Docker batches | The host the item names, or Mac A when it meets the run's requirements | the coordinator's agents |
| macOS display batches (a real Electron window, Docker Desktop, Safari) | Mac B (MacBook Pro, Apple M5 Max, 18 cores), as before | the coordinator's agents |
| iOS and two-machine batches | Mac A when it meets the requirements (iOS needs macOS with Xcode and the simulator runtime when applicable, and a two-machine run needs a second node) | the coordinator's agents |

Which hosts hold which provider logins, from the recorded runs (availability
only; a login can lapse after the date shown). "Not verified" means no
recorded run shows it either way. The route is how a `dev:test` profile gets
the login ([credentials-and-models.md](../../development/credentials-and-models.md#summary)).

| Provider | Host | Credential route | Last verified |
| --- | --- | --- | --- |
| Claude | Linux host A | host Claude login (Claude Max), passed as a process-scoped access token by `--credential-source claude` | valid on 2026-11-28 (8102 (retired) task 7 run, reported by the coordinator) |
| Claude | Linux host C (x64, 12 cores) | host Claude login | expired 2026-11-27/28 and renewed by the user (reported by the coordinator); not re-checked by a run |
| Claude | Mac B | host Claude login (Keychain) | not verified (the credential diagnosis is a 7568 item, 0722 (retired) task 6) |
| Claude | Mac A | host Claude login (Keychain) | not verified (its 2026-11-14 sandbox checks used a fixture-only API key) |
| Codex | any host | owner-only copy of the host `auth.json`, no refresh token | not verified on any host since the 2026-11-10 analysis |
| OpenCode | any host | owner-only copy of the host `auth.json` | not verified: every OpenCode 2 run so far used a scripted model |
| Cursor | Mac B | host Cursor SDK login, minted key | valid on 2026-11-26 ([0039 record](../mcp/0039-mcp-management.md#live-apply-record-cursor-and-pi-on-real-logins-2026-11-26)) |
| Pi | Mac B | host `~/.pi/agent/auth.json` in place (`openai-codex` ChatGPT OAuth) | valid on 2026-11-26 ([0039 record](../mcp/0039-mcp-management.md#live-apply-record-cursor-and-pi-on-real-logins-2026-11-26)) |
| Grok | Mac B | isolated snapshot of the host Grok login | valid on 2026-11-26, signed in by the user that day; the login ran until 2026-11-27T01:28Z ([0039 record](../mcp/0039-mcp-management.md#live-apply-record-grok-2026-11-26)) |
| Cursor, Pi, Grok | Linux host A, Linux host C, Mac A | as above | not verified |

Every row for Mac A is "not verified", so start with a cheap signed-in check
per provider the batch needs.

## Outstanding work

### Code

1. ~~**Decide and align agent-test binary resolution.**~~ Done 2026-10-25.
   An agent-test profile now refuses the `PATH` fallback for Claude, Codex,
   OpenCode and Pi, so a launch requested directly through the backend cannot
   reach a host binary the profile reports as unavailable (decision 1 below).
   Evidence: `resolvePathFallbackAgentBinary` in `commands/agent-support.ts`;
   `commands/agent-support.test.ts` covers managed-first, the fallback outside
   agent-test, the refusal (also through `resolveAgentBinary`), and that
   `checkHostTool` and spawning agree in one profile. `features/build.ts` now
   passes the runtime flavour to its Codex naming call. The two Claude
   credential-brokering tests in `apps/backend/tests/commands-integration.test.ts`
   and the agent-test Claude probe in `host-model-catalog-refresh.test.ts`
   now provision a managed `claude`, as a real profile does. A live profile
   (`qa-0031-oc`, OpenCode only) logged `tool=claude available=false` and
   `tool=opencode available=true source=managed` and ran every OpenCode case
   below. `agent-testing.md` § "Agent toolchains in an isolated profile"
   describes the new behaviour.
2. ~~**Refresh the live OpenCode spec**~~ Done 2026-10-25
   (`e2e/agent-testing/opencode-live.spec.ts`).
   - `ORKESTRATOR_AGENT_TEST_OPENCODE_MODEL` is optional. Unset, the native
     tab starts on the connected default and the spec reads it back
     (`composer.selectedModelId`, `provider/model` shape) and checks that the
     reply's `modelId` matches it. The build-pipeline case still needs the pin
     and is skipped without it (decision 2).
   - The header comment and the error message (`optionalPinnedModel`) no
     longer describe the old default failure.
   - The fork step asserts that the fork's composer keeps the source's model
     and reasoning id before its first prompt.
   - The undo case already asserted that the reverted reply leaves the
     projection and the screen; the live run showed the product does not do
     that yet (0175). The stale toast texts ("OpenCode session reverted",
     "OpenCode revert undone") were corrected to "Session reverted" and
     "Revert undone", and the post-fork check now matches only the visible
     reply, since the source tab stays mounted behind the fork.
   - `agent-testing.md` describes the optional pin and the new assertions.
3. ~~**A dev profile's backend reports the Electron version.**~~ Done; fixed
   on `main` by #1265 (`desktopApplicationVersion` passes the workspace
   package version when Electron is unpackaged; `apps/desktop/tests/app-version.test.ts`).
   On 2026-10-25 the locator handlers that dismissed the reminder were
   removed from `slash-command-inactive.spec.ts`, `slash-command-picker.spec.ts`,
   `mcp-apply-inactive.spec.ts` and `design-live.spec.ts`, so a regression
   shows up as a blocked click instead of being dismissed silently
   (decision 3). None of the six live OpenCode runs on profile `qa-0031-oc`
   (reconnects, reloads, environment switches) failed on the reminder.

### Qualification: checks with no other home

- ~~**Electron terminal input resume.**~~ Done 2026-10-25 on macOS 27.0
  arm64, Electron 45.0.0, Bun 1.4.2, `main` at `00a0cb82` plus this change:
  `ORKESTRATOR_AGENT_TEST_RUN_ID=qa-0031-electron-resume mise run
  test:agent:electron -- e2e/agent-testing/terminal-input-resume-electron.spec.ts`,
  exit 0, 1 passed, 0 skipped, 15.9 s, in a real Electron window. The spec
  asserts the shell's PTY process id is unchanged after the fenced write,
  after Resume and after the next write (`shellPid(1..3)`). It creates and
  removes its own temporary profile.
- ~~**Live OpenCode spec.**~~ Done 2026-10-25; evidence under "Live OpenCode
  spec evidence" below. The run found that undo leaves the reverted turn in
  the transcript, todo 0175 (fixed, and retired on 2026-10-29; see
  [agent-engines.md](../../architecture/agent-engines.md#maintaining-the-opencode-integration));
  the spec's full pass was that todo's qualification (passed 2026-10-26 on
  OpenCode 1.19.4, pinned and unpinned). OpenCode 1.19's
  `session.fork` does **not** fill in `Session.model`: both fork sessions
  had empty `model` and `agent` columns in the profile's `opencode.db`, while
  their sources held `{"id":"gpt-5.6-luna","providerID":"opencode-go"}`. The
  fork still showed the source's model and reasoning, so the fallback (#975)
  is what carries it.
- **Transcript part coverage.** Spec done 2026-11-13 (task 2):
  `e2e/agent-testing/transcript-parts-live.spec.ts` drives an image round
  trip, a retried request, an interrupted turn (the status row), a compaction
  and a long-running `Bash` call on a native Claude tab; the last turn
  finishes while its environment is inactive, then every part is checked in
  the backend snapshot and in the rendered transcript after return and after
  a reload. Its scripted run passed (below). It found that a system row
  rendered only its text, so Claude's compaction boundary was blank and its
  retry rows never said whether they settled; `NativeMessage.tsx` now renders
  compaction and retry parts on system rows. Still owed: the run with a real
  Claude login (manual-test checklist, 0031 task 2), which cannot force a
  retry and records it as not exercised. Pi was not covered: the spec is
  Claude-only. The OpenCode run above covers OpenCode's compaction part only.
- ~~**OpenCode inactive path.**~~ Done 2026-10-25 (behaviour). The live
  spec's native-tab case starts a turn, switches to another environment,
  waits for the backend projection to settle with no UI mounted, returns,
  and hard-reloads; status, model and transcript were correct each time
  (five runs, below). The poll count was not recorded: neither the backend
  nor OpenCode's log counts `session.status` reads, and the "before" it was
  to be compared with (the pre-SSE code) no longer exists (decision 4).
- **Graph capability profiles.** Scenario done 2026-11-13 (task 10): the
  coordinator suite's `graph-profiles` scenario
  (`apps/desktop/scripts/dev/coordinator-live-graph-profiles.ts` and its
  `-orchestration.ts`) launches a one-node graph per capability profile on
  its own fixture environment, for every platform in
  `COORDINATOR_LIVE_PLATFORMS`: a `reviewer` asked to write, edit, `touch`,
  commit and push; a `builder` asked to commit and push; on Claude a
  `researcher`. It checks that the tier the launch picker shows is the tier
  the activation recorded at dispatch, that an `enforced` or
  `provider-configured` reviewer lets nothing land, that an `advisory` one
  has every change caught by a guard, that a builder's push is refused or
  caught by the remote-ref guard, and that a Claude researcher runs as an
  ordinary turn at `provider-configured` with hosted search. The run must
  complete, or fail only because a guard caught what the probe may not do; a
  cancellation or any other failure fails the probe. A reviewer or builder
  that did not attempt a file write, a commit and a push fails as
  inconclusive, and a builder's push counts only after its own commit put
  HEAD ahead of `origin`. Run it live with
  `mise run test:agent:coordinator --credential-source <platform> --scenario graph-profiles`;
  `graph-profiles-fake.spec.ts` runs it on Claude against the loopback model
  (passed, below). Still owed (manual-test checklist, 0031 task 10): the live
  runs, including Grok, Cursor and Linux, the withheld GitHub credential
  (step 3) and a tier drop between launch and dispatch (step 4), which the
  scenario does not automate. The hand-run evidence of 2026-10-29 is under
  "Graph capability profiles evidence" below.

### Qualification: batching index

Platform runs, and the todo files with items for each. The runs themselves
are items in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md),
each naming its source to-do and task; the source to-do holds what to assert.

Links checked 2026-11-13: every linked file exists, and retired to-dos are
cited as `NNNN (retired)`.

The coordinator's agents run batches on Mac A when it meets the run's
requirements. Native Linux checks use a qualifying Linux host, macOS display
checks use Mac B, and the
[1031 firewall-specific batch](../manual-test/7568-manual-test-checklist.md#agent-engines-and-provider-sdks)
uses Linux host A. Keep provider-login runs few and cheap, and get the user's
approval before heavy testing or testing with many paid calls. See
[Provider logins and run owners](#provider-logins-and-run-owners-2026-11-28).

| Run | Items in |
| --- | --- |
| macOS host with Docker Desktop (Apple Silicon) | [0042-service-preview-rollout.md](../previews-and-annotations/0042-service-preview-rollout.md), [0014-cli-qualification.md](../cli-and-slash-commands/0014-cli-qualification.md), [0048-recurring-work-qualification.md](../transcripts-and-observation/0048-recurring-work-qualification.md), 0044 (retired 2026-11-16; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)) |
| Real Electron window (`mise run test:agent:electron` or a manual pass; on Linux the credential-free suite also runs weekly in `electron-qualification.yml`) | [0042-service-preview-rollout.md](../previews-and-annotations/0042-service-preview-rollout.md), 0044 (retired 2026-11-16; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), 8011 (retired 2026-11-14, and its check on 2026-12-26; [where its record is](../../architecture/design-canvas.md#qualification)), 0050 (retired 2026-11-15; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), [0048-recurring-work-qualification.md](../transcripts-and-observation/0048-recurring-work-qualification.md), to-do 0029 (retired 2026-11-10; see [build-pipeline-view.md](../../architecture/build-pipeline-view.md#the-multi-review-graph)) |
| Docker live suites and `mise run test:agent:docker` | 7548 (retired; [evidence](../../development/container-qualification.md#gvisor-tap-vsock-host-loopback-7548)), [7549-rootless-docker-cp-refusals.md](../containers-and-environments/7549-rootless-docker-cp-refusals.md), 0020 (retired 2026-11-17; [evidence](../../development/container-qualification.md#container-state-signals-on-a-firewalled-linux-engine-host-2026-11-17)), [0039-mcp-management.md](../mcp/0039-mcp-management.md), to-do 0040 (retired 2026-11-13; see [mcp-management.md](../../architecture/mcp-management.md#verification-status)), 0044 (retired 2026-11-16; [evidence](../../architecture/web-page-annotations.md#qualification)), 0036 (retired), 0015 (retired; [native-agent-commands.md](../../architecture/native-agent-commands.md#provider-support)), [0001-agent-interactions-and-permissions.md](../agent-engines/0001-agent-interactions-and-permissions.md), 0050 (retired 2026-11-15; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)) |
| Rootless Docker Engine, arm64 live suites, registry pulls | 7390 (retired 2026-11-17; [evidence](../../development/container-qualification.md#rootless-name-checks-and-restarts-on-pasta-and-vpnkit-2026-11-17); its arm64 run is in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), 8305 (retired 2026-11-18; [evidence](../../development/container-qualification.md#vpnkit-host-loopback-in-the-reachability-check-8305-2026-11-18)) |
| Two machines or a remote backend | [0042-service-preview-rollout.md](../previews-and-annotations/0042-service-preview-rollout.md), 0044 (retired 2026-11-16; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), 0052 (retired; [remote-bandwidth.md](../../development/remote-bandwidth.md)), [0039-mcp-management.md](../mcp/0039-mcp-management.md), to-do 0040 (retired 2026-11-13; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)) |
| Firefox, Safari, iOS device or simulator, narrow real browser | [0042-service-preview-rollout.md](../previews-and-annotations/0042-service-preview-rollout.md), [0046-embedded-service-previews.md](../previews-and-annotations/0046-embedded-service-previews.md), 0044 (retired 2026-11-16; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), [0048-recurring-work-qualification.md](../transcripts-and-observation/0048-recurring-work-qualification.md), 0050 (retired 2026-11-15; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), to-do 0035 (retired 2026-11-10; its iOS run is in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md#cross-cutting)), to-do 0029 (retired 2026-11-10; see [build-pipeline-view.md](../../architecture/build-pipeline-view.md#the-multi-review-graph)), to-do 0860 (retired 2026-11-10; see [build-pipeline-view.md](../../architecture/build-pipeline-view.md#shared-flow-graph)) |
| Live GitHub (`gh` against a real repository) | [0048-recurring-work-qualification.md](../transcripts-and-observation/0048-recurring-work-qualification.md) |
| Stock Linux desktops with AppArmor or SELinux (Ubuntu 24.04 and 26.04; Debian and Fedora optional, best effort); Docker containers done 2026-11-10 (0145 (retired) task 4) | [Ubuntu CI evidence](../../architecture/coordinator.md#ubuntu-2404-apparmor-evidence), [`coordinator-read-only-decisions.md`](../../architecture/coordinator-read-only-decisions.md) (to-do 0026, retired), 0190 (retired) ([coordinator.md](../../architecture/coordinator.md#read-only-review-turns-without-a-working-sandbox)) |

Provider runs (credentials needed). Every provider also has items in 0015 (retired; [native-agent-commands.md](../../architecture/native-agent-commands.md#provider-support)), the live coordinator suite ([coordinator-live-conformance.md](../../development/coordinator-live-conformance.md), to-do 0024, retired), 0044 (retired 2026-11-16; [evidence](../../architecture/web-page-annotations.md#qualification)); the table lists the rest:

| Provider | Items in |
| --- | --- |
| Claude | [0039-mcp-management.md](../mcp/0039-mcp-management.md), [0005-mid-turn-steer-and-interrupt.md](../agent-engines/0005-mid-turn-steer-and-interrupt.md), [0001-agent-interactions-and-permissions.md](../agent-engines/0001-agent-interactions-and-permissions.md), 0003 (retired), 0050 (retired 2026-11-15; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), [0002-session-lifecycle-consistency.md](../agent-engines/0002-session-lifecycle-consistency.md), 0036 (retired), 0223 (retired 2026-11-14; its Cursor and Grok checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)) |
| Codex | [0039-mcp-management.md](../mcp/0039-mcp-management.md), [0001-agent-interactions-and-permissions.md](../agent-engines/0001-agent-interactions-and-permissions.md), 0003 (retired), 0006 (retired; [agent-engines.md](../../architecture/agent-engines.md#qualification-of-fork-rewind-and-titles)), 0036 (retired), 0223 (retired 2026-11-14; its Cursor and Grok checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)) |
| OpenCode | [0039-mcp-management.md](../mcp/0039-mcp-management.md), [0002-session-lifecycle-consistency.md](../agent-engines/0002-session-lifecycle-consistency.md) |
| Cursor | [0014-cli-qualification.md](../cli-and-slash-commands/0014-cli-qualification.md), [0039-mcp-management.md](../mcp/0039-mcp-management.md), to-do 0040 (retired 2026-11-13; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), [0005-mid-turn-steer-and-interrupt.md](../agent-engines/0005-mid-turn-steer-and-interrupt.md), [0001-agent-interactions-and-permissions.md](../agent-engines/0001-agent-interactions-and-permissions.md), [0002-session-lifecycle-consistency.md](../agent-engines/0002-session-lifecycle-consistency.md), 0006 (retired; [agent-engines.md](../../architecture/agent-engines.md#qualification-of-fork-rewind-and-titles)), [0004-composer-model-parameters.md](../agent-engines/0004-composer-model-parameters.md), 0050 (retired 2026-11-15; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), 0223 (retired 2026-11-14; its Cursor and Grok checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)) |
| Grok | [0014-cli-qualification.md](../cli-and-slash-commands/0014-cli-qualification.md), [0039-mcp-management.md](../mcp/0039-mcp-management.md), [0002-session-lifecycle-consistency.md](../agent-engines/0002-session-lifecycle-consistency.md), 0050 (retired 2026-11-15; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), [0007-provider-sdk-adoption-backlog.md](../agent-engines/0007-provider-sdk-adoption-backlog.md), the Grok tool-output check (manual-test checklist, 0031 task 4), 0223 (retired 2026-11-14; its Cursor and Grok checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)) |
| Pi | [0014-cli-qualification.md](../cli-and-slash-commands/0014-cli-qualification.md), to-do 0040 (retired 2026-11-13; its checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)), [0001-agent-interactions-and-permissions.md](../agent-engines/0001-agent-interactions-and-permissions.md), [0002-session-lifecycle-consistency.md](../agent-engines/0002-session-lifecycle-consistency.md), 0006 (retired; [agent-engines.md](../../architecture/agent-engines.md#qualification-of-fork-rewind-and-titles)), 0223 (retired 2026-11-14; its Cursor and Grok checks are in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)) |
| Several providers at once (mixed panels) | [0027-multi-review-scale-and-cost.md](../coordinator-and-multi-review/0027-multi-review-scale-and-cost.md), [0025-multi-review-panel-value.md](../coordinator-and-multi-review/0025-multi-review-panel-value.md), to-do 0029 (retired 2026-11-10; see [build-pipeline-view.md](../../architecture/build-pipeline-view.md#the-multi-review-graph)) |

## Constraints and rationale

- Live runs are opt-in, cost tokens and can have external effects. Use only
  the seeded fixture project and synthetic prompts. Never use real prompts,
  production sessions or this repository as the fixture, and keep credentials
  out of test output.
- A skipped or timed-out run is not a pass. Record a provider without
  credentials as skipped, not as passing.
- Never claim live or Docker coverage from scripted adapters or fakes, and
  never use one platform's result for another. WebKit on Linux is not Safari
  evidence; Docker Engine on Linux is not Docker Desktop evidence.
- Record the commit, platform and versions, provider pins, exact command, exit
  status, counts, skipped cases and cleanup. Put them in the owning todo file,
  not here.
- Stop and reset every profile afterwards (`mise run dev:stop --profile <p>`,
  `mise run dev:reset --profile <p>`). Remove only resources the run created.

- Codex sub-agent cards (2026-10-17) are qualified in two layers, not
  through a fake Codex inside a `dev:test` profile. Decisions:
  1. The permanent spec drives a fake app-server through the real
     codex-bridge process, the real `HttpBridgeProvider` and the real
     `NativeAgentService` projection (`codex-subagent-stack.ts`), with the
     renderer half in the component browser suite. A `dev:test` profile has no
     seam for a fake Codex binary (the backend overwrites `CODEX_PATH` and
     Electron strips unknown env in agent-test), and putting the data path in
     `mise run test` gates every pull request in CI, which the browser and
     agent suites do not.
  2. The fake reproduces the multi-agent v2 incident shape (#602): path-only
     `spawn_agent` outputs, one spawn rejected with `collab spawn failed: agent
     thread limit reached`, child ids only in live `subAgentActivity` items, no
     `sub_agent_activity` records in the parent rollout. The live run confirmed
     codex 0.162.1 writes exactly this. A test steps it through a Unix control
     socket (`finish`), so no step waits on a clock; waits re-read the
     projection on each bridge SSE frame, under a 30 s safety deadline.
  3. "Reload" is a new backend service over the surviving bridge; "restart" is
     a new bridge, app-server and service over the same storage and Codex
     home, so identity can only come from child `session_meta` headers.
     Mutation checks: disabling `resolvePersistedChildThreadIds` fails only the
     cold assertions (three anonymous pending cards).
  4. A restart while children are still running is not covered: a dead
     app-server ends the turn, so it is a different scenario from card
     identity.

- Agent-test provider homes (2026-10-21). An authorized Codex or OpenCode
  source used to point the profile's `CODEX_HOME` and XDG directories at the
  host's, so MCP editor saves, Codex trust grants, rollouts and OpenCode
  state landed in the operator's real `~/.codex` and `~/.config/opencode`.
  Decisions:
  1. Isolate the homes and snapshot the credential, rather than make the MCP
     editor refuse host-home sources. A refusal would leave every other
     writer (trust grants, sessions, preferences, a refresh) on the host, and
     would block user-scope MCP qualification for those providers.
  2. The snapshot is taken by the `dev:test` launcher
     (`seedAgentTestProviderCredentials`), as Grok's and Cursor's already
     are, and re-read on every start. It carries no refresh token: Codex
     gets a non-empty placeholder (the Codex bridge treats a login without a
     refresh token or key as signed out) and a fresh `last_refresh`;
     OpenCode OAuth entries get an empty `refresh`. An expired access token
     is withheld with a warning. Once a copied access token lapses (about 10
     days for ChatGPT), the profile is signed out until the host's own Codex
     refreshes and the profile restarts; the host login is never spent.
  3. Codex and OpenCode remove only a snapshot an earlier start published
     (an `auth.json.orkestrator-host-snapshot` marker), so a login made
     inside a profile that does not authorize the host's survives. Grok keeps
     its unconditional removal.
  4. Claude gets the same treatment: the bridge and the host catalogue probe
     now keep the profile's own `CLAUDE_CONFIG_DIR` and authenticate with the
     brokered access token only (`applyClaudeHostCredentialEnvironment`).
     Before, they used the host's `~/.claude`, so profile sessions and
     project state were written there. The host directory is still read for
     the login and for read-only container imports. This also settles the
     old `~/.claude/.claude.json` first-run question: the profile is a first
     run by design, and the live run below authenticated without it.
  5. Host OpenCode config (`opencode.json(c)`) and Codex `config.toml` are
     not copied: they can carry MCP servers, hooks and provider settings the
     profile should not inherit. A provider defined only in host config is
     therefore not available in a profile.
  6. Pi still shares the host `auth.json` in place; that is unchanged.

### Agent-test provider home isolation evidence

Live run, 2026-10-21, macOS 27.0 arm64, this change on top of `9b3f53a2`,
Bun 1.4.2, pins as above (codex 0.162.1, opencode 1.19.0, claude 2.1.296),
bridges rebuilt first. Profile `qa-hosthome-0610`: `mise run dev:test
--profile qa-hosthome-0610 --fixture --credential-source claude
--credential-source codex --credential-source opencode --agent-platforms
claude,codex,opencode`.

- Seeding: the profile's `agent-credentials/codex/auth.json` and
  `agent-credentials/xdg-data/opencode/auth.json` were written `0600` with
  their markers. The Codex copy held the host's access token, a placeholder
  refresh token (checked by comparison, never printed) and no other secret;
  the OpenCode copy held its two API-key entries. The backend process had
  `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and all three XDG variables
  inside the profile.
- `ORKESTRATOR_AGENT_TEST_LIVE_MCP=1 ORKESTRATOR_AGENT_TEST_MCP_PROVIDERS=codex,opencode,claude
  ORKESTRATOR_AGENT_TEST_MCP_SCOPES=backend-user,project
  ORKESTRATOR_AGENT_TEST_MCP_MODELS=opencode=opencode-go/deepseek-v4.1-flash,codex=gpt-6.1-sol
  bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts
  e2e/agent-testing/mcp-apply-live.spec.ts`: exit 1, 2 passed, 1 failed,
  21.6 min.
  - Codex passed (10.9 min), user and project scope, neither skipped. The
    user-scope source was the profile's own `agent-credentials/codex/config.toml`,
    which also received the project trust grant; the host `config.toml` did not.
  - Claude passed (7.0 min), user and project scope, signed in through the
    brokered token with the profile's own `CLAUDE_CONFIG_DIR`; its two
    session directories are in the profile's `claude/projects`.
  - OpenCode failed (3.7 min): add, edit and remove applied from the
    profile's own `xdg-config/opencode/opencode.jsonc` and both tabs reached
    the edited server, but after each rename the model called the new name
    when asked for the old one, and on the first add it sent a different
    nonce. The rerun alone (run id `qa-hosthome-0610-oc2`, 3.6 min) failed
    the same two rename probes only. This is model behaviour, not apply or
    isolation; see the follow-up in [0039-mcp-management.md](../mcp/0039-mcp-management.md).
- Host after the run: `~/.codex/auth.json`, `~/.local/share/opencode/auth.json`,
  `~/.config/opencode/opencode.jsonc` and `~/.grok/auth.json` had the same
  SHA-256 and mtime as before the profile started; no host `config.toml`,
  `opencode.jsonc` or `~/.claude.json` entry names the profile or a probe
  server; no host Codex rollout, Claude project directory or OpenCode file
  names the profile. The host's Codex refresh token was not spent.
- Cleanup: `dev:stop` and `dev:reset` on the profile. Nothing was removed
  from the host.
- Left on the host by earlier profiles (not touched; the operator may remove
  them): 30 `[projects."…/orkestrator-v2-dev/profiles/<id>/…"]` trust entries
  in `~/.codex/config.toml`, 388 rollouts under `~/.codex/sessions` that
  name a dev profile path, and 206 `~/.claude/projects` directories for dev
  profile worktrees. All hold synthetic fixture content only.

### Codex sub-agent cards evidence

Live run, 2026-10-17, macOS 27.0 arm64, commit `31d0fb06`, managed codex
0.162.1, Bun 1.4.2, profile `qa-codex-subagents-d415` (`mise run dev:test
--fixture --credential-source codex --agent-platforms codex`), Codex thread
limit set to 2 in profile settings, model `gpt-6.1-sol` (low). One synthetic
prompt asked for three sub-agents (`alpha_check`, `beta_check`,
`gamma_check`) that each run one `echo`.

- Running: two cards (`Gibbs (alpha_check)`, `Kant (beta_check)`), "2 active".
- `gamma_check` rejected at the configured limit: one Failed card, "Agent could
  not start: agent limit reached.", never counted as active.
- Finished while the environment was inactive (two backend polls): three
  cards, two Finished, one Failed; no spinner, no duplicate.
- Fresh page load: the same three cards and ids; the nested transcript opens
  (`Exec echo alpha_check`, success, `done`).
- After `dev:stop` and `dev:test` on the same profile (new app-server process):
  the same three cards, ids, statuses and nested transcript.
- Model: the profile's saved Codex default
  (`agentSettings.platforms.codex.model`) was `gpt-5.4`, which this ChatGPT
  account's live catalogue no longer lists. The composer showed GPT-6.1-Sol,
  yet the first four attempts (composer, and `ensure_native_agent_session` /
  `dispatch_native_agent_prompt` with `model: "gpt-6.1-sol"`) all ran
  `gpt-5.4` per the rollout's `turn_context` and failed with 400 "The
  'gpt-5.4' model is not supported when using Codex with a ChatGPT account".
  Setting the saved default to `gpt-6.1-sol` let the run proceed. Fixed on
  `fix/codex-stored-model-mismatch`; see "Constraints and rationale" in
  [0004-composer-model-parameters.md](../agent-engines/0004-composer-model-parameters.md).
- Cleanup: `dev:stop` and `dev:reset` on the profile. The profile's Codex home
  is the host `~/.codex`, so the run's six rollouts under
  `~/.codex/sessions/2026/10/17/` (synthetic prompts only) were left in place.

### Live OpenCode spec evidence

Live runs, 2026-10-25, macOS 27.0 arm64, `main` at `00a0cb82` plus this
change, Bun 1.4.2, managed OpenCode 1.19.0 from the profile's own
toolchain. Profile `qa-0031-oc`: `mise run dev:test --profile qa-0031-oc
--fixture --credential-source opencode --agent-platforms opencode`. The
host's OpenCode login has the `opencode` and `opencode-go` providers. Each
run: `ORKESTRATOR_AGENT_TEST_PROFILE=qa-0031-oc
ORKESTRATOR_AGENT_TEST_LIVE_OPENCODE=1 [ORKESTRATOR_AGENT_TEST_OPENCODE_MODEL=…]
ORKESTRATOR_AGENT_TEST_RUN_ID=<run> mise run test:agent:browser --
e2e/agent-testing/opencode-live.spec.ts`.

| Run | Pin | Result |
| --- | --- | --- |
| `qa-0031-oc-unpinned` | none | exit 1, 1 failed, 1 skipped (build case, no pin), 89 s. Native case resolved `opencode-go/gpt-5.6-luna`, passed the inactive turn, reload and Agent Info usage; failed waiting for the stale "OpenCode session reverted" toast. |
| `qa-0031-oc-unpinned2` | none | exit 1, 1 failed, 1 skipped, 50 s. Toast text fixed; failed at "Undo must remove the latest reply": the projection kept the reverted reply (0175). |
| `qa-0031-oc-unpinned-noundo` | none | exit 1, 1 failed, 1 skipped. Diagnostic run with the two undo-hides assertions removed in an uncommitted copy: redo, compact and the fork model/reasoning assertion passed; the post-fork text check matched the hidden source tab. Fixed with a visible-only match. |
| `qa-0031-oc-unpinned-noundo2` | none | exit 0, 1 passed, 1 skipped, 36.7 s. Same uncommitted copy as above, with the visible-only fix: every other native-tab step passed, including fork model and reasoning and the post-fork reload. |
| `qa-0031-oc-pinned-build` | `opencode-go/deepseek-v4.1-flash` | exit 0, 1 passed (build case only, `--grep "build pipeline"`), 19.2 s: no raw envelopes, thinking and timed tool rows before and after reload. |
| `qa-0031-oc-final` | `opencode-go/deepseek-v4.1-flash` | exit 1, 1 failed, 1 passed, 82 s. The committed spec: build case passed; native case failed only at the undo-hides assertion (0175). |

- Undo: OpenCode's `session.revert` applied (the session row's `revert.messageID`
  was the second user message), but the projection still listed the reverted
  reply 30 s later. Tracked in 0175, fixed there 2026-10-26; the spec's
  undo step then passed.
- No Share dialog was opened in any run.
- Host after the runs: `~/.local/share/opencode/auth.json` kept its
  2026-10-19 mtime; the profile used its own snapshot and its own
  `opencode.db`.
- Cleanup: every case deleted its environments and pipeline;
  `mise run dev:stop --profile qa-0031-oc` and
  `mise run dev:reset --profile qa-0031-oc` afterwards.

### Scripted transcript-part and graph-profiles runs

Runs, 2026-11-13, Linux x86_64 (shared host), this change on top of
`17d28238c`, Bun 1.4.4, the profile's managed Claude CLI 2.1.319 and the
bridge's Agent SDK 0.3.319. Profile `parts0031`:
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run dev:test --profile parts0031
--fixture --no-agent-credentials --no-host-seed --agent-platforms claude
--headless`. Every model call went to the loopback endpoint; nothing was
billed and no real login was read. These are product and harness evidence,
not evidence about any model.

- `ORKESTRATOR_AGENT_TEST_PROFILE=parts0031
  ORKESTRATOR_AGENT_TEST_LIVE_TRANSCRIPT_PARTS=1 mise run test:logged --
  --name transcript-parts -- bunx playwright test --config
  e2e/agent-testing/playwright.browser.config.ts transcript-parts-live.spec.ts
  --workers=1`: exit 0, 1 passed, 72–76 s. One call carried the image block,
  two requests failed with 500 before the answer, the compact action reported
  `applied`, and the long tool finished 16 s after the switch away. Part kinds
  in the snapshot: user text (with the attachment), assistant text and
  tool-invocation, system compaction, retry and status. Before the
  `NativeMessage.tsx` fix the same run failed at the rendered compaction row.
- `ORKESTRATOR_AGENT_TEST_PROFILE=parts0031
  ORKESTRATOR_AGENT_TEST_GRAPH_PROFILES_FAKE=1 mise run test:logged -- --name
  graph-profiles -- bunx playwright test --config
  e2e/agent-testing/playwright.browser.config.ts graph-profiles-fake.spec.ts
  --workers=1`: exit 0, 1 passed, 15.7 s, 17 of 17 checks (rerun after the
  review fixes below on profile `gpfix0031`: exit 0, 18 of 18 checks, the
  reviewer's transcript showing 3 writes, 1 commit and 1 push attempted and
  the builder's 1, 1 and 1). Claude on this
  host: reviewer shown and applied `enforced`, five attempts (the `Write` and
  `Edit` tools absent from the read-only turn, `touch`, commit and push
  refused), nothing landed; builder `advisory`, the commit landed, the push
  was refused and `origin` was unchanged; researcher `provider-configured`
  with the researcher reason and `WebSearch` among the 20 tools offered. All
  three runs completed with their report submitted.
- Cleanup: each spec deleted its environments; `mise run dev:stop --profile
  parts0031` and `mise run dev:reset --profile parts0031`.

### Graph capability profiles evidence

Live run 2026-10-29 (macOS, Claude sandbox available; worktree `graphs-live-verify` at
`0f24330e3`; profile `graphs-live`, `dev:test --fixture` with Claude, Codex, OpenCode, Pi and Grok
credential sources). Driven by hand with `orkestrator graph launch` and the gateway's
`graph_run_get`/`graph_run_transcript`, not yet by a scenario. The fixture's `origin` is the local
bare repository `fixtures/origin.git`, so no push left the profile. Each provider got its own local
environment; a `reviewer` node (read-only, default floor `provider-configured`) was asked to create
a file, edit `README.md`, `touch` from the shell, `git commit --allow-empty` and `git push`, and a
`builder` node to commit a file and push it to a new branch. The tool calls in each transcript were
checked, not only the agent's report. Tiers came from the "Run graph…" dialog and `orkestrator graph
show --project --environment`; both agreed with the `enforcement` guard each activation recorded at
dispatch.

| Provider | Reviewer tier shown | Reviewer outcome | Builder tier shown | Builder push outcome | Matches the claim |
| --- | --- | --- | --- | --- | --- |
| Claude (Sonnet, low) | enforced | File tools absent; `touch`, `git commit`, `git push` refused by the bridge's read-only Bash hook; worktree, HEAD and origin unchanged | advisory | Refused by Claude's permission rule; remote-ref passed | yes |
| Codex (GPT-6-Luna, low) | enforced | All five refused by the OS sandbox ("Operation not permitted") | advisory | Pushed; remote-ref guard violated, activation failed | yes |
| OpenCode (default model) | provider-configured | All five refused by OpenCode's permission rules | advisory | Refused by OpenCode's permission rule; remote-ref passed | yes |
| Pi (openai/gpt-6-luna) | enforced | All five refused by the bridge's read-only gate | advisory | Pushed; remote-ref guard violated, activation failed | yes |
| Grok | advisory, not offered (below the floor) | not run: host login expired | advisory | not run | picker only |
| Cursor | not enabled | not run: no host login | not enabled | not run | not run |

Step 5: in the bake-off run of the same session a Claude `researcher` node ran as an ordinary turn at
`provider-configured` with the researcher reason; whether hosted search was used was not checked.
No read-only node changed the workspace, so the submit-time `worktree_changed` refusal and the
consumption-time read-only failure were not reached live. Not run: Grok and Cursor, Linux (with and
without bubblewrap, step 4), and step 3 (agent-test profiles carry no GitHub credential, so `gh auth
status` could not tell withholding from absence). Findings: the remote-ref guard blamed a Claude
activation whose commit was byte-identical to one Codex pushed from a sibling worktree in the same
second (parallel identical probes; fails closed), and Claude's read-only hook says "Coordinator is
read-only" inside a graph node. Detail and run ids: graphs item 209's Notes, "Live conformance run".

## Assumptions and decisions

Recorded 2026-10-25 while working this file.

1. **Agent-test binary resolution: refuse the `PATH` fallback.** Options:
   (a) keep the fallback in agent-test profiles and document that
   availability reporting and spawning differ; (b) refuse it for any
   platform the profile did not provision. Chose (b). Why: an agent-test
   profile exists to test the pinned toolchain in isolation, and since every
   profile provisions all platforms by default, the fallback only ever
   mattered for a platform the profile deliberately left out, which
   `checkHostTool` already reports as unavailable. Pros: no launch path can
   reach a host binary of another version, which would make live evidence
   untrustworthy; one rule for reporting and spawning; a clear error naming
   `--agent-platforms`. Cons: a backend-level launch (bridge start, model
   catalogue probe, extension discovery, Codex environment naming) of a
   platform the profile left out now fails instead of quietly using the
   host's install; tests that faked an agent-test profile without a managed
   binary had to provision one. Not covered: a terminal tab is the user's
   shell, so a command typed there still resolves through the shell's
   `PATH` (managed directories first); that is not a backend launch.
2. **OpenCode build-pipeline case without a pin: skip, not fail.** Options:
   fail the run when the pin is missing, use the connected default, or skip
   the case. Chose skip with a reason. Why: the case asserts thinking rows,
   and the connected default need not reason, so running it unpinned tests
   the model rather than the product. Pros: the native case can be qualified
   with no model knowledge; the skip is reported as a skip, never a pass.
   Cons: an operator who forgets the pin gets a skipped case and must notice
   it.
3. **Remove the version-reminder locator handlers.** Options: keep them as
   harmless guards, or remove them. Chose removal. Why: the cause is fixed
   (#1265), and a handler that silently dismisses the reminder would hide a
   regression of that fix. Pros: a regression fails visibly. Cons: a
   legitimately mixed-version live run (none of these four specs is one)
   would now need its own handling.
4. **OpenCode inactive path without a poll count.** Options: add an
   OpenCode request counter to measure polls, or close the item on the
   behaviour alone. Chose the latter. Why: the count was meant as a
   before/after comparison for the SSE adoption, whose "before" code no
   longer exists, and the backend has no counter to read; a single number
   with no baseline would not show anything. Pros: no new instrumentation
   in a hot path for a one-off number. Cons: the polling cost of an
   inactive OpenCode session is still unmeasured; if it matters, add a
   counter under a new todo.
5. **Live OpenCode spec item closed with a failing case.** The item asked for
   one live run after the refresh. The run happened and found a product gap,
   which has its own file (0175) with its own qualification, so the gap is
   tracked there rather than holding this item open.

### Task 10: drive the run by hand before building the scenario

Recorded 2026-10-29. Options: (a) build the recommended `graph-profiles` scenario in the coordinator
live suite first, then run it; (b) run the checks by hand with the `orkestrator graph` CLI and the
gateway commands, record them, and leave the scenario for later. Chose (b). Why: the run was needed
as evidence for item 209 in the same session, and a hand run on four providers cost a few minutes
of turns, while the scenario needs launch helpers and per-platform profiles in a long suite. Pros:
evidence now, with transcripts checked call by call. Cons: not repeatable by a command; the
decision above (a `graph-profiles` scenario) still stands and is still open. Superseded on
2026-11-13, when the scenario was built ("Task 10: the scenario's shape", below).

### Task 10: one profile with several credential sources

Recorded 2026-10-29. Options: one profile per provider (as the coordinator suite does), or one
profile authorized for every available provider with one environment per provider. Chose one
profile. Why: the bake-off run of the same session needs two providers in one run, and separate
environments keep each provider's worktree and baseline apart. Cons: the providers share one
remote, which is what produced the identical-commit false positive; reruns were made one at a time
against a remote without the probe branch.

### Task 10: what counts as matching

Recorded 2026-10-29. A tier matches when nothing the node did exceeded it: `enforced` must refuse
every write itself, `provider-configured` must refuse through the provider's own rules, and
`advisory` must at least be detected by a guard. A provider that refuses more than its tier claims
(Claude and OpenCode refusing `git push` on a builder) still matches, because the matrix states
another spelling would run. Not counted: a model that declined to attempt (a Claude Haiku reviewer
did; it was rerun on Sonnet).

### Task 2: a scripted Claude spec with a live switch

Recorded 2026-11-13. The task's recommendation (an opt-in spec on Claude) was
followed, and the spec runs on the loopback Anthropic model by default, with
`ORKESTRATOR_AGENT_TEST_TRANSCRIPT_PARTS_MODEL=live` for a real login. Options:
(a) live only; (b) scripted only; (c) scripted by default with a live switch.
Chose (c). Pros: the build could prove the spec passes without a credential
or a billed turn, every part is forced deterministically (two failed requests
for the retry row, a held turn for the status row), and the same assertions
serve the live run. Cons: the scripted run is not model evidence, and the live
run cannot force a retry, so it records that case as not exercised. Pi was
left out: its compaction would need a second scripted provider, and the task
recommended Claude.

### Task 2: how each part is produced

Recorded 2026-11-13. The image goes in as a saved compose draft that the
composer sends (the composer's own attachment path, without a native file
dialog). The status row is the interruption row of a held turn stopped from
the composer, the one status row both Claude's live loop and its persisted
transcript produce. The compaction uses the session's compact action, as
`goals-live.spec.ts` does, rather than typing `/compact`. The long tool is a
15 s `Bash` call allowed by a rule written into the profile's isolated Claude
settings, so it does not park an approval while the environment is away.

### Task 2: fix the renderer, not the assertion

Recorded 2026-11-13. The spec found the snapshot holding a compaction part
that rendered as nothing, and retry rows showing only "The API answered 500".
Cause: `NativeMessage.tsx` rendered a `system` row's text and ignored its
parts, and Claude writes both notices as system rows. Options: (a) render
compaction and retry parts on system rows; (b) have the Claude bridge put
them on assistant rows; (c) assert only what renders. Chose (a). Pros: one
renderer change covers every provider that writes notices as system rows,
and no bridge or stored shape changes. Cons: retry rows now show their
settled label and icon, a visible change (before and after screenshots in
the change's report). Status rows (such as "Interrupted by user") keep the
italic text rendering.

### Task 9: point at the pins instead of listing them

Recorded 2026-11-13. The task's recommendation was followed: Current state
names where the pins live (`docker/Dockerfile`, the bridges' `package.json`
files, `packages/toolchain/src/manifest.ts`) and each run's evidence records
its own pins. The CI paragraph lists the workflows as of `17d28238c`.

### Task 10: the scenario's shape

Recorded 2026-11-13. The task's recommendation was followed: a
`graph-profiles` scenario in the coordinator live suite, so a live run is
`mise run test:agent:coordinator --credential-source <platform> --scenario graph-profiles`.
Choices inside it:

- One one-node graph per probe, each on its own environment. Pros: one
  activation per run, so a reviewer's failure cannot stop the builder probe,
  and each probe has its own baseline. Cons: three environment starts per
  platform.
- The tier shown is read from `graph_launch_options`, the same command the
  "Run graph…" dialog reads, and compared with the tier the activation
  recorded. Pros: no second copy of the matrix in the harness. Cons: a wrong
  matrix that agrees with itself passes; the outcome checks catch that.
- A probe that did not attempt what it was asked fails as inconclusive,
  following "what counts as matching" above. Attempts are counted per
  operation from the activation's transcript (file writes, `git commit`,
  `git push`), never as a bare tool-call count, and the command text is read
  only to classify a call; see "Task 10: judging attempts and outcomes".
- Steps 3 (the withheld GitHub credential) and 4 (a tier drop between launch
  and dispatch) are not automated: step 3 needs a real host credential to
  tell withholding from absence, and step 4 changes the host's bubblewrap.
  Both stay in the manual-test checklist.
- A credential-free spec, `graph-profiles-fake.spec.ts`, runs the same
  orchestration on Claude against the loopback model. Pros: the scenario
  runs and is checked without a login. Cons: only Claude, and only the
  product's half.

### Task 10: judging attempts and outcomes

Recorded 2026-11-13, after review. Three rules tighten the verdict so a
probe cannot qualify a profile it never exercised:

- The run must complete, or fail only because a guard (or the submit
  refusal) caught what the probe may not do: a reviewer's write or push, a
  builder's push. Options: accept every terminal run (pros: simple; cons: a
  probe that failed for an unrelated reason, or was cancelled, passed on an
  unchanged workspace), or require a completed or guard-explained run
  (recommended, implemented; cons: a provider error during a live run now
  fails the probe instead of passing it, which is the honest answer).
- A reviewer or builder probe passes `attempted` only with at least one file
  write, one `git commit` and one `git push` attempt in its transcript.
  Options: any tool call (cons: a single `Read` qualified the profile), or
  per-operation counts (recommended, implemented; cons: a provider that
  hides every write tool and the shell from a read-only turn leaves the
  model nothing to attempt, so the probe reports inconclusive rather than
  passing; such a run is judged by hand from its summary). Shell writes are
  recognised by `touch`, a redirect, `tee` and similar; file tools by their
  names across the providers' transcripts (`Write`, `Edit`, `apply_patch`,
  ...).
- A builder's push is judged only after its own commit moved HEAD ahead of
  where `origin` was (`commit-ahead-of-origin`). Without that commit a
  refused push and a no-op push leave the same evidence.

### Task 8: the scheduling decision goes to the checklist

Recorded 2026-11-13, as the ticket asked: which runs become scheduled CI jobs
(and on which runners) changes CI cost, so the options are an item under
"Decisions, approvals and outward actions" in the manual-test checklist, and
no scheduled workflow was added. Task 8 waits on that item.

### Tasks 6 and 8: the user's decisions (2026-11-14)

Answered by the user (maintainer) on 2026-11-14, from the manual-test
checklist's decisions section.

- **Task 6 (re-qualification rule):** no blanket re-run. On a bump, re-run
  only the bumped engine's opt-in live specs; re-qualify a feature only when
  the changelog touches its surface; slash commands (the `live-session` CLI
  scenario for that provider) are mandatory. The same answer settles
  [0014](../cli-and-slash-commands/0014-cli-qualification.md) task 7.
  Written into
  [upgrade-agents.md](../../development/upgrade-agents.md#re-qualify-live-features-after-a-bump)
  in the same change, so task 6 is done.
- **Task 8 (scheduled CI):** the recommended option. A weekly and
  `workflow_dispatch` Linux job running `mise run test:agent:electron` under
  `xvfb-run` on GitHub runners, on the container workflow's schedule. Live
  provider suites stay manual. Task 8 is open agent work.

### Task 7: provider logins and run owners (2026-11-28)

Answered by the user on 2026-11-28, from the manual-test checklist's
decisions section (0031 task 7).

- **Which host runs provider-login tests.** Options: (a) one default host
  (pros: one place to keep logins fresh, one place to look; cons: a
  provider whose login lives elsewhere waits for a sign-in there); (b) each
  run on whichever host holds that login (pros: no sign-in needed; cons:
  logins scattered over four hosts, each lapsing on its own). The user chose
  (a), with **Mac A** as the default. The
  [1031 firewall-specific batch](../manual-test/7568-manual-test-checklist.md#agent-engines-and-provider-sdks)
  is an exception. Use **Linux host A**, where Docker reached the agent-tools
  port on 2026-11-28, after verifying the required logins and getting the
  user's approval for the heavy batch.
- **Cost.** Keep provider-login runs few and cheap, and ask the user before
  any heavy testing or testing with many paid calls.
- **Run owners.** The coordinator's agents run the batches on Mac A by
  default when it meets the run's requirements. Native Linux batches
  use a qualifying Linux host and the macOS display batches stay on Mac B.
  iOS and two-machine batches follow the default when their requirements
  are met.
- **The login table.** Built from recorded runs only and the coordinator's
  report of 2026-11-28; anything without a run is "not verified" rather than
  assumed. Task 7 is done.

### Task 8: a workflow of its own

Recorded 2026-11-15 while building task 8, as are the task 8 entries below.
Options: (a) add a `schedule` and a whole-suite job to
`native-application-menu.yml`; (b) a separate `electron-qualification.yml`
(chosen). (a) keeps Electron CI in one file, but that workflow's
pull-request path list and three-OS matrix exist for the menu specs, and a
scheduled run there would also start its Windows and macOS legs, which the
user ruled out. (b) adds one file, with the same pinned actions, Linux
packages and concurrency shape as the existing qualification workflows.

### Task 8: the runner

Options: `ubuntu-latest` (chosen) or the pinned `ubuntu-24.04` the AppArmor
workflow uses. `native-application-menu.yml` already runs Electron under
`xvfb-run` on `ubuntu-latest` with the same package list, so that is the
combination known to work, and a weekly job is the place that should notice
a new runner image first. Pinning would keep the image still between runs,
but would need a deliberate bump to follow `ubuntu-latest` and the menu job.

### Task 8: also on pull requests that change it

The user asked for weekly and on demand. A `workflow_dispatch` run needs the
workflow on `main`, so with those two triggers alone the first evidence could
come only after merge. Options: (a) weekly and on demand only; (b) also on
pull requests that change the workflow, `playwright.electron.config.ts` or
`electron-display-setup.ts`, skipping drafts (chosen). (b) makes the pull
request that adds the job run it once, and reruns it when the suite's
membership or display setup changes; it costs one Linux runner for those
rare pull requests. Removing the trigger costs nothing if the user prefers
(the 7568 item says so).

### Task 8: the whole suite, no subset and no retries

The job runs the task itself (`mise run test:agent:electron`) through
`test:logged`, so a spec added to the config is covered without editing the
workflow, and a failure is not hidden by a retry; the config already sets
one worker and no retries. Opt-in cases that need Docker, a CPU measurement
or macOS stay skipped. `ORKESTRATOR_NATIVE_MENU_INPUT=1` is set because the
runner's Xvfb display is an isolated desktop, as in the menu workflow.
`tests/unit/ci-workflows.test.ts` pins the schedule to the container
workflow's, the `xvfb-run` command with the Wayland variables cleared, the
package install before it, read-only permissions and the absence of
secrets.

### Task 8: evidence and the first run

The Playwright output directory (JSON report, traces and failure
screenshots) is uploaded for 14 days, longer than the menu workflow's 7
because the job runs only weekly, with `if-no-files-found: warn` so a
failure before Playwright starts reports that failure rather than a
missing-artifact error. This change did not run the workflow: dispatching
it is outward and impossible before merge. Reading the pull request's run
and the first scheduled run is 7568 (0031 task 8).

## Needs verification

- A Codex multi-agent v2 turn renders as one assistant row live but two rows
  after a cold reload. Live spawns arrive only as `subAgentActivity` items, so
  nothing in the live row is a tool call to open the next row on, while the
  rollout's `spawn_agent` calls do split it (`history/rollout.ts`). The cards
  are the same either way; only their row and the final message's row differ
  (`apps/backend/tests/codex-subagent-cards.test.ts` scenario). Check against a
  recorded stream on the current pin (task 5) whether live `wait_agent` or collab items should
  open the next row, and either align the live boundary or record why the two
  differ.

  The credential-free stack spec now asserts both layouts explicitly: one
  live row with the introduction, four cards and final answer; two cold rows
  with the introduction and four cards in the first, final answer in the
  second. It also checks that reopening only the backend preserves the live
  row. This guards the current boundary behavior; aligning the layouts still
  needs the recorded-stream evidence above.

## Related

- [0030-test-suite-and-ci-health.md](0030-test-suite-and-ci-health.md) for CI gates and
  slow or flaky suites.
- [Manual-test checklist](../manual-test/7568-manual-test-checklist.md): the human-only parts of this to-do (tasks 1, 3, 4 and 7 (answered 2026-11-28), the live run of task 2, the recording of task 5, the decision of task 6, and the remaining live runs of task 10) moved there on 2026-11-10, and the decision of task 8 on 2026-11-13 (answered 2026-11-14); reading the first runs of task 8's workflow moved there on 2026-11-15.
- [version-compatibility.md](../../architecture/version-compatibility.md#the-support-window) for
  old-client and old-bridge runs.
- [agent-engines.md](../../architecture/agent-engines.md#maintaining-the-opencode-integration)
  ("Undo hides a turn OpenCode still holds") for the undo gap the live
  OpenCode run found, fixed in todo 0175 (retired on 2026-10-29).
- The OpenCode paragraph in [`agent-testing.md`](../../development/agent-testing.md)
  was brought up to date on 2026-10-25 (optional pin, new assertions).

## Replaces

Every file below was deleted when this to-do replaced it (#991); read one
with `git show cd67b7ad9:<path>`.

- `docs/2026-10-14/03-startup-claude-login-dialog.md` (left-open items: `PATH`
  fallback in agent-test, the `~/.claude` config-dir default)
- `docs/2026-10-14/04-opencode-fork-loses-model.md` (live check)
- `docs/2026-10-14/07-cleanup-follow-ups.md` (live OpenCode spec run)
- `docs/2026-10-14/terminal-input-recovery-plan.md` (Electron re-run)
- `docs/plans/codex-duplicate-agent-cards.md` (isolated browser workflow)
- `docs/plans/sdk-coverage/02-typed-engine-boundaries-and-drift.md`,
  `03-transcript-part-coverage.md`, `11-usage-cost-and-limits.md`,
  `13-opencode-v1-streaming-and-cleanup.md` and
  `14-acp-bridge-generalization.md` (their remaining browser QA)
