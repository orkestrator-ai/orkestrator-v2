# CLI qualification

Checked against `main` at `00a0cb82` (2026-10-25).

## Task analysis

Analysed 2026-10-27 against `main` at `863b5782`.

Rechecked 2026-11-01 against `main` at `93b99bfb`: tasks 2 and 3 are done
(see their outcomes), task 6 was settled by #1491, and task 7 is unchanged.

Rechecked 2026-11-06 against `main` at `c1724ab74`: task 5 is done (see its
outcome); tasks 1, 4 and 7 are unchanged.

Rechecked 2026-11-14: the user settled task 7 (see Assumptions and
decisions); task 1 is unchanged.

Rechecked 2026-11-11 against `main` at `14df96544` on Linux host B (x64, 16
cores; Linux): task 4 is done (see its outcome). Task 1 is unchanged and still
waits on the credentialed runs in 7568; task 7 had already moved to the
checklist on 2026-11-10 (7568: 0014 task 7; answered 2026-11-14). Nothing an
agent can do alone is left here.

Code items 1 to 4 and qualification items 2 to 4 are done and on `main`
(`c23f6be9` #1274, with the harness toolchain install from `a51045a4` #1287).
The open work is the live run for three providers, two measurements or
re-runs, one CLI gap the file mentions in passing, and two open questions.

### Tasks

1. **Completion flip for Pi, Cursor and Grok** (qualification item 1; the live `live-session` runs moved to the manual-test checklist). Status: blocked (waits on 7568: 0014 task 1).
2. **Re-run the slow-admission `--wait` recovery under load** (code item 4, flake 0440). Status: done (2026-11-01, credential-free; flake 0440 resolved).
3. **Lost-response recovery for `environment exec --wait` and `environment start --wait`**. Status: done (2026-11-01; `stop`, `recreate` and `delete --wait` share it).
4. **Token cost of a live run: record usage in the manifest** (qualification item 5; the paid measurement run moved to the manual-test checklist). Status: done (2026-11-11; a live scenario's result carries `usage`, proved credential-free with fake-model Pi turns).
5. **Fresh Linux evidence**: the latest Linux CLI run was 2026-09-26. Status: done (2026-11-06, credential-free; Cursor's task 1 run left to task 1).
6. **Ship the Pi, ACP and Cursor bridges in the published package?** (open question 1). Status: done (settled by #1491 on 2026-10-31).
7. **Re-run qualified providers after an agent upgrade?** (shared with 0031 task 6). Status: done (2026-11-14, the user's rule, written into `docs/development/upgrade-agents.md`).

### 1. Completion flip for Pi, Cursor and Grok

**Problem.** `PROVIDER_COMPLETION` marks Pi, Cursor and Grok `unqualified` (`apps/backend/src/core/public-api/providers.ts:46-57`), so `run wait` on those providers cannot report completion and scripts cannot use it as a success signal.

**Context.** The scenario can drive all three since code item 1. The live local and container `live-session` runs need API-key credentials and live tokens, so they moved to the manual-test checklist (7568: 0014 task 1). This task is what follows a passing run: flip that provider's entry, commit the flip only with the run's manifest as evidence, and update the provider matrix in `public-cli.md` "Request-specific completion". Flip per provider; a provider whose run fails stays `unqualified`.

**Investigation.** Still accurate on `main`. Since 0166 the harness installs each provider's pinned binary (`packages/cli/scenarios/harness.ts:147-168`; Grok pin `1.0.67` in `packages/toolchain/src/manifest.ts:9`). The scenario's selected-command step is Claude-only (`packages/cli/scenarios/cases.ts:1089`); the other new steps (refusals, `--literal`, `--attach`, `--enqueue`) run on every provider, so these runs also close 0017's per-provider gap.

**Decisions.**

- **What counts as a pass for the flip?**
  - **Local and container both pass every `live-session` stage, with no OpenCode-style false idle in the manifest and host provider state untouched (recommended).**
    - Pros: matches the qualification rule in "Constraints and rationale"; container proves the staging path never exercised before.
    - Cons: the container run needs a dev image (`mise run docker:build:dev`) and `--network full`.
  - **Local only, container as a follow-up.**
    - Pros: faster first flip.
    - Cons: `qualified` is provider-wide, so a container-only failure would ship as qualified.

### 2. Re-run the slow-admission `--wait` recovery under load

**Problem.** `submitForWait` (`packages/cli/src/client/commands/common.ts:101`) recovers a `transport-uncertain` admission by request key, but it has never been exercised live under the load that produced flake 0440.

**Context.** Flake 0440 (`docs/tests/flaky-tests/backend-services-and-tooling/0000-index.md:57`) stays open until this re-run.

**Investigation.** Unit coverage is in `client-waits.test.ts`; the flake row still reads "not re-run under load". Reproducing needs several concurrent live container runs (load average about 38 originally).

**Decisions.**

- **How to prove it?**
  - **Run three concurrent `live-session` container scenarios (OpenCode, plus Claude and Codex) and record whether any `--wait` printed the recovery warning and then settled (recommended).**
    - Pros: reproduces the original conditions; closes the flake with evidence.
    - Cons: three live container runs at once; the recovery path may simply not trigger, giving a pass that proves nothing.
  - **Add a deterministic scenario that delays admission past the client timeout with a test hook.**
    - Pros: always exercises the path through the packaged CLI and real backend.
    - Cons: a test-only delay hook in the backend; not a live-provider proof.

**Outcome (2026-11-01).** Done with the second option, without a backend hook:
the credential-free `lost-response` scenario puts a loopback proxy
(`packages/cli/scenarios/lossy-proxy.ts`) between the packaged CLI and the
real backend. The proxy answers `environment start` with a 504 at once and
delivers it only after the client's first key lookup came back `not-found`
(0440's ordering), and loses an `exec` answer after admission. Run under load
beside the full matrices: local 4/4 and 10/10 (load 42.8 to 49.3), container
4/4 and 8/8 (load 44.2 to 104.8); see "Evidence log". The first option was not
run: it costs live provider turns, which this run excluded, and it cannot
force the path. Flake 0440 is resolved. See "Assumptions and decisions".

### 3. Lost-response recovery for `environment exec --wait` and `environment start --wait`

**Problem.** Code item 4 says these "still exit 4 on a lost response". A script that waits on a slow container start gets exit 4 although the operation may be running.

**Context.** Mentioned in passing in a done item; no todo owns it. Per the folder rules new work goes in a new file.

**Investigation.** Confirmed: `submitForWait` is used only by `packages/cli/src/client/commands/session.ts:136`; the environment commands do not call it. The request key is already saved before sending, so the same lookup would apply.

**Decisions.**

- **Close the gap, and where?**
  - **File a new todo to route every `--wait` mutation through `submitForWait` (recommended).**
    - Pros: one recovery rule for every waiting command; container start is the command most likely to outlast the 60 s request timeout.
    - Cons: `environment exec` has its own worker-claim semantics (code item 3), so the lookup must not mistake an unclaimed exec for a lost one.
  - **Document exit 4 as "check with `run get --request-id`" and leave it.**
    - Pros: no code.
    - Cons: every script must implement the recovery the session commands already do.

**Outcome (2026-11-01).** Fixed here rather than filed (this to-do's ticket
asked for the fix). `environment start|stop|recreate|delete --wait` (the
shared `lifecycle` helper) and `environment exec --wait` now submit through
`submitForWait` (`packages/cli/src/client/commands/environment.ts`), and
observe within the same `--timeout` deadline. The exec concern does not
apply: the lookup only finds the admitted operation, and a found exec that
its worker has not claimed (`execution: pending`, `launch: "unconfirmed"`)
is observed like any pending exec; the backend's reconciliation still decides
it and never starts a second worker. Covered by `client-waits.test.ts`
(recovery for start, a recovered setup failure, stop, unclaimed exec, exit-code
passthrough, key never appearing, no lookup without `--wait`, shared
deadline) and the `lost-response` scenario. `environment launch --wait ready`,
`project remove --wait` and the `host` commands still exit 4 on a lost
response; see "Assumptions and decisions".

### 4. Token cost of a live run: record usage in the manifest

**Problem.** Manifests record no usage, so the cost of a qualification run is unknown.

**Context.** Optional; does not affect `mise run test`. This task is the harness change; running a paid live scenario to read the cost moved to the manual-test checklist (7568: 0014 task 4).

**Investigation.** There is no public usage action (no usage field in `packages/protocol/src/public-api.ts`, no CLI command); usage lives in the backend's usage store (`apps/backend/src/core/commands/registry-usage.ts`). Reading it would need either a registry call outside `public_action` or a new public read.

**Decisions.**

- **How to collect it?**
  - **Read the scenario data directory's usage store directly in the harness after the run, before cleanup, and write it to the manifest (recommended).**
    - Pros: no public API change; the harness already owns the data directory.
    - Cons: couples the harness to a storage layout; counts only what each provider reports.
  - **Add a content-free usage summary to a public read.**
    - Pros: scripts get it too.
    - Cons: a public-contract change for an optional measurement.
  - **Drop the measurement.**
    - Pros: closes the item.
    - Cons: no basis for budgeting live runs (0031 batches many).

**Outcome (2026-11-11).** Done with a variant of the recommended option: the
harness reads the scenario backend's usage report rather than its SQLite
file. Before a live scenario's cleanup (pass or fail) and while its backend
still runs, `readRunUsage` (`packages/cli/scenarios/usage.ts`) calls the
backend's own `get_usage_history` command over the gateway with the
backend's token, and the runner writes the content-free summary to that
scenario's `results[].usage` in the manifest and prints one line: turns,
input, output, cache-read, cache-write and total tokens, priced `costUsd`,
`unpricedTokens`, and per platform and model the same counts. Every row in
the scenario's private data directory is that scenario's, so no filter is
needed. A failed read is recorded as `readError` and never fails the run.
Credential-free scenarios make no turns and get no `usage` field. Covered by
`packages/cli/tests/scenario-usage.test.ts`. Evidence (see "Evidence log",
2026-11-11): a packaged backend answered the read (0 turns, and 401 for a wrong
token), and two fake-model Pi turns through the packaged CLI recorded 2 turns,
246 input and 90 output tokens, exactly what the fake model reported. One
limit found on the way: the backend records usage only when it refreshes a
session's projection, which a later prompt dispatch does but `session start`'s
own completion and every public read do not, so a run whose last turn is a
`session start` records nothing for it; `live-session` ends with prompts, so
its count is whole. That backend gap was to-do 7815 (retired), fixed on
2026-11-11: the backend now records a turn's usage when it records the turn's
outcome and on every session-state read. `live-session` now also reads the
usage report straight after `session start --wait`, before any other read of
the session, records the count on that stage's manifest entry
(`settledUsage`) and fails when it is 0. The paid run that reads a
real provider's cost stays on the checklist (7568: 0014 task 4).

### 5. Fresh Linux evidence

**Problem.** The CLI matrix on Linux was last run on 2026-09-26, before SQLite storage, the bridge splits, #1270's no-`PATH` rule and the 0166 harness change.

**Context.** The file records it under "Not run" but lists no item for it.

**Investigation.** This analysis ran on a Linux host, so the credential-free matrix (`mise run test:cli:scenarios`) and `mise run smoke:cli` can run here without credentials; the container matrix needs `mise run docker:build:dev`.

**Decisions.**

- **Add a Linux re-run?**
  - **Yes, credential-free local and container matrices plus `smoke:cli`, batched with the Cursor run in task 1 (recommended).**
    - Pros: cheap; covers a month of changes on the second platform.
    - Cons: Docker on this host must not collide with production containers (the harness owner labels guard this).
  - **No; rely on CI.**
    - Pros: no manual run.
    - Cons: no workflow under `.github/workflows/` runs `test:cli:scenarios` or `smoke:cli`, so CI gives no Linux CLI evidence.

**Outcome (2026-11-06).** Done with the recommended option on Linux host A (x64,
16 cores; Linux x86_64) at `c1724ab74`, without the batched Cursor run: that run
needs credentials, which this run excluded, so it stays with task 1. Local
matrix 10/10, container matrix 8/8 and `mise run smoke:cli` passed; no defect
was found. The container matrix first failed 5 of 8 scenarios at environment
start because Docker's default address pools were full (29 unattached
reach-probe networks, to-do [7041](../../development/container-qualification.md#exhausted-docker-pools-and-historical-probe-network-trace-2026-11-06)
task 2), and passed 8/8 with the test-only Docker shim on `PATH`. See
"Evidence log" and "Assumptions and decisions".

### 6. Ship the Pi, ACP and Cursor bridges in the published package?

**Problem.** `packages/cli/scripts/build.ts:15-44` bundles only the Claude and Codex bridges, so a standalone `orkestrator serve` cannot run Pi, Cursor or Grok in local environments.

**Context.** Pi's vendored SDK is about 174 MB and Cursor's about 45 MB. The published 2.22.3 package is about 10 MB unpacked.

**Investigation.** Unchanged since 2026-10-22. The desktop app ships all bridges through `build.extraResources`; containers use `/opt/*-bridge`.

**Decisions.**

- **What should the npm package carry?**
  - **Keep it to Claude and Codex, and download other bridges on demand through `toolchain install` (recommended).**
    - Pros: small package; same hash-verified path as the agent binaries.
    - Cons: needs bridge artifacts published per release and a new toolchain kind.
  - **Bundle all five.**
    - Pros: standalone serve works for every provider immediately.
    - Cons: a package roughly twenty times larger for users who never use Pi or Cursor.
  - **Leave it and document the limitation.**
    - Pros: no work.
    - Cons: standalone serve (0033's remote hosts) keeps lacking three providers.

**Outcome (rechecked 2026-11-01).** Settled on `main` by #1491 (`d9b260fb`,
2026-10-31), close to the recommended option: `packages/cli/scripts/bridges.ts`
bundles `claude-bridge`, `codex-bridge` and `acp-bridge` (Grok), and ships
`cursor-bridge` and `pi-bridge` as bundled code plus a pinned manifest and
lockfile under `resources/<bridge>/runtime/`. The backend installs their SDKs
into its data directory the first time the bridge starts
(`apps/backend/src/core/bridge-runtime-install.ts`), not through `toolchain
install`. `tests/cli.test.ts` checks the table against every buildable
bridge. Nothing is left to decide here. The scenario harness still overlays
the worktree-built bridge with its SDKs vendored
(`scenarios/provider-runtime.ts`) so a live run does not depend on the
registry.

Most shipped CLI behaviour has evidence at every layer: unit and contract
tests, real-backend tests, packaged scenarios on Linux and macOS (local and
container), live Claude, Codex and OpenCode runs, and a real browser. On
2026-10-25 the macOS packaging and profile checks, the foreign-owner Docker
decoy, the per-run model record, other-provider browser cards (OpenCode) and
the scenario measurements were done (see "Evidence log"); on 2026-11-11 the
manifest started recording each live run's token usage. What is still
missing is the live qualification run for Pi, Cursor and Grok (the scenario
can drive them; the run is on the manual-test checklist) and a paid live run
that reads the token cost (also on the checklist). Until Pi, Cursor
and Grok are qualified, scripts on those providers cannot use `run wait` as
a success signal.

## Current state

- `PROVIDER_COMPLETION` in `apps/backend/src/core/public-api/providers.ts`
  marks Claude, Codex and OpenCode `qualified` and Pi, Cursor and Grok
  `unqualified`, so runs on the last three end `unknown` or `unsupported`.
  `public-cli.md` "Request-specific completion" holds the provider matrix.
- The scenario harness (`packages/cli/scenarios/harness.ts`) starts each
  scenario's backend through the packaged launcher (`serve --runtime-flavor
  agent-test`). `packages/cli/scripts/run-scenarios.ts` accepts `--scenario`,
  `--provider`, `--environment-type`, `--docker-image`, `--keep-on-failure`
  and `--list`. There is no option to target an already running profile.
- Since #1491 the package bundles `claude-bridge`, `codex-bridge` and
  `acp-bridge`, and installs the Cursor and Pi bridge SDKs on first use from a
  pinned lockfile (`packages/cli/scripts/bridges.ts`); OpenCode runs its own
  server. For a live Pi, Cursor or Grok run the harness gives the scenario
  backend its own resource root (`prepareProviderRuntime` in
  `packages/cli/scenarios/provider-runtime.ts`): the packaged Claude and
  Codex bridges plus the provider's bridge as this worktree built it
  (`bridges/<bridge>/dist` and `package.json`, the desktop layout). It also
  enables the provider in the fresh data directory (`agent-platforms.json`)
  and, for Grok, installs the pinned binary with `orkestrator toolchain
  install --tool grok` (Grok never falls back to `PATH`). The CLI, backend
  and Claude/Codex bridges under test stay the packaged ones.
- Scenarios in `packages/cli/scenarios/cases.ts`: `read-only`,
  `local-lifecycle`, `retry-and-retention`, `setup-failure`, `client-exit`,
  `exec`, `lost-response`, `wrong-profile`, `project-cascade`, `project-init`
  and (container only) `foreign-owner` (credential-free), plus `live-session`
  (opt-in). `setup-failure`, `client-exit` and `project-init` are local only,
  so the local matrix has ten cases and the container matrix eight.
- `lost-response` connects a second time through a loopback proxy
  (`scenarios/lossy-proxy.ts`) that delivers `environment start` only after
  the client's first key lookup came back `not-found`, and loses the first
  `exec` answer after admission. `start --wait ready` and `exec --wait
  --exit-code` must report the recovery, pass the child's exit code through,
  submit once each and run the command once.
- `wrong-profile` covers a missing explicit profile. `foreign-owner` puts a
  container and two volumes (one mounted, one unmounted) carrying every label
  of the scenario's environment except the owner beside it, and checks that
  `environment start`, `exec`, `list`, `stop` and `delete` leave all three
  exactly as created and that exec runs in the owned container.
- The run manifest records, per result, `backendReadyMs` (launch to the
  backend's readiness line), and on a live run's `session start --wait`
  entry `model: { requested, resolved }`: the pin (or `null`) and the model
  the session reports in force through `session config get`
  (`recordResolvedModel` in `cases.ts`, `RunManifest.annotate` in
  `harness.ts`).
- Since 2026-11-11 a live scenario's manifest result also carries `usage`:
  the token counts and priced spend the scenario backend recorded, read
  through its `get_usage_history` command before cleanup
  (`readRunUsage` in `packages/cli/scenarios/usage.ts`), or `readError`.
- `e2e/agent-testing/cli-ui.spec.ts` checks CLI-made changes in an open and a
  reloaded renderer. Its live question and approval tests are gated on
  `ORKESTRATOR_AGENT_TEST_LIVE_CLI=1` and run on
  `ORKESTRATOR_AGENT_TEST_LIVE_CLI_AGENT` (default `claude`; optional
  `ORKESTRATOR_AGENT_TEST_LIVE_CLI_MODEL`). The approval test sets the
  environment's execution policy to `approvals: "ask"`.
- `mise run smoke:cli` checks the packed install's platform default config
  directory (macOS `~/Library/Application Support/orkestrator-cli` under a
  disposable `HOME`): 0700 directory, 0600 file, group-writable file refused.
- Recorded runs: Linux on 2026-09-26 and 2026-11-06 (credential-free local
  and container matrices and `smoke:cli`), macOS with Docker Desktop on
  2026-10-18 and 2026-10-25, the 2026-10-18 one after SQLite storage (#969), native-agent provider and
  transcript unification (#970, #971), the Claude bridge `sendPrompt` split
  (#984) and agent SDK upgrades (#935, #964). See "Evidence log".
- Every isolated scenario backend runs with disposable provider homes
  (`isolateProviderHomes` in `packages/cli/scenarios/provider-homes.ts`). Before
  2026-10-18 the harness inherited the operator's `HOME` and provider
  variables, so live runs wrote sessions into the host's `~/.claude`,
  `~/.codex` and OpenCode directories. Since 2026-10-22 it also points
  `PI_CODING_AGENT_DIR` and `GROK_HOME` into the disposable home on every
  run, and stages credentials for a live Pi, Cursor or Grok run: Pi's
  `api_key` entries only (OAuth entries are dropped; a file with none is
  refused), the host's `CURSOR_API_KEY`, and `XAI_API_KEY` or Grok's
  `auth.json` through `restrictGrokAuthSnapshot` (refresh token blanked,
  expired logins refused). Pi and Grok runs also set
  `ORKESTRATOR_AGENT_TEST_HOST_HOME` to the disposable home so container
  input staging reads the staged files, not the host's (not yet exercised by
  a container run). `CURSOR_API_KEY`,
  `XAI_API_KEY` and the `GROK_AUTH_*` overrides are cleared for every other
  run. Since 2026-11-11 `HOME` itself is the disposable home, so readers
  of other `~/.<tool>` paths (the shared `~/.agents/skills` first of all)
  find nothing of the operator's; Git, gh, mise, Docker, GnuPG, Bun and
  `XDG_CACHE_HOME` keep the operator's settings through explicit overrides
  (7816, retired).
- Each isolated backend also starts with a decoy parent agent tool connection
  (`INHERITED_AGENT_TOOL_ENV`). The startup regression checks both the login
  shell and a catalogue probe cannot see it. The backend drops any inherited `ORKESTRATOR_AGENT_MCP_URL`
  and `ORKESTRATOR_AGENT_MCP_TOKEN` at startup
  (`dropInheritedAgentToolConnection`, `apps/backend/src/main.ts`).

## Outstanding work

### Code

1. **Done (2026-10-22): make Pi, Cursor and Grok runnable in
   `live-session`.** Scenario-only bridge overlay, platform enablement,
   pinned Grok binary and credential staging, as described in "Current
   state". Covered by `packages/cli/tests/scenario-provider-homes.test.ts`;
   a credential-free packaged run reached each bridge (see "Evidence log").
   Flipping `PROVIDER_COMPLETION` and the `public-cli.md` matrix waits on
   Qualification item 1.
2. **Done (2026-10-25): record the resolved model per live run.** After
   `session start --wait`, `live-session` reads `session config get` and adds
   `model: { requested, resolved }` to that manifest entry, also for a failed
   turn; a failed read is recorded as `readError`, not fatal. Covered by
   `packages/cli/tests/scenario-manifest.test.ts`. Live: an unpinned OpenCode
   run recorded `opencode-go/gpt-5.6-luna`; Claude records its composer alias
   `default` (see "Assumptions and decisions").
3. **Done (2026-10-22): settle a provably unstarted local exec.** A local
   controller that exits before claiming `state.json` can settle `failed`
   (`exec-failed`, evidence `none`, "worker never started"). A timeout or
   Docker client failure cannot prove controller exit. Those unconfirmed
   launches remain pending even when status finds no state yet; reconciliation
   accepts a late claim and never starts a second worker. Failed status reads
   do not prove non-execution. Covered by local launcher tests, unreadable
   claims and stubbed Docker transport/timeout/missing-state/late-claim paths
   in `public-api-exec.test.ts`.
4. **Done (2026-10-22): `session start --wait` and `session prompt --wait`
   survive a slow admission.** A `transport-uncertain` submission under
   `--wait` is now looked up by its saved request key and namespace, with
   server validation of the submitted scope and canonical intent
   (`submitForWait` in `packages/cli/src/client/commands/common.ts`),
   repeating while the key is `not-found` or reads fail with
   `connection-failed`, then observed to the end in the same `--timeout`
   deadline measured before submission, with a warning naming the recovery.
   Ordinary successful admission retains the full observation duration;
   definitive lookup errors and interruption retain recovery-key details.
   Nothing is resubmitted; if the key never appears in the budget the original
   exit 4 stands. Without
   `--wait` the behaviour is unchanged. Covered by `client-waits.test.ts`.
   Not re-run live under load; flake
   [0440](../../tests/flaky-tests/backend-services-and-tooling/0440-cli-live-opencode-container-start-transport-timeout.md)
   stayed open until it was. Re-run under load on 2026-11-01 (task 2) and
   resolved. Since 2026-11-01 `environment start|stop|recreate|delete --wait`
   and `environment exec --wait` recover the same way (task 3);
   `environment launch --wait`, `project remove --wait` and `host` commands
   still exit 4 on a lost response.

### Qualification

1. **Moved (2026-11-10): live `live-session` for Pi, Cursor and Grok.** The
   credentialed local and container runs are on the manual-test checklist
   (7568: 0014 task 1); committing the `PROVIDER_COMPLETION` flip for each
   provider that passes is task 1 here.
2. **Done (2026-10-25): macOS.** The credential-free matrix and the container
   matrix on Docker Desktop passed on 2026-10-18 and again on 2026-10-25.
   - Packed install: `mise run smoke:cli` passed on macOS.
   - The config directory: `smoke-packed.ts` now runs the installed client
     with a disposable `HOME` and no override and checks
     `~/Library/Application Support/orkestrator-cli` is created 0700 with
     `connections.json` 0600, that a group-writable file is refused (exit 4,
     `connection-not-configured`), and that restoring 0600 works again.
   - `--profile` discovery: every `cli-ui.spec.ts` call uses `--profile`
     against a running `dev:test` profile; the spec passed on three macOS
     profiles (`qa-0014`, `qa-0014-claude`, `qa-0014-codex`).
3. **Done (2026-10-25): browser.** `cli-ui.spec.ts` runs its live tests on
   any provider and gained an approval test. Both passed live on OpenCode
   and on Claude. Codex raised neither a question nor an approval in build
   mode on a host environment (both turns just completed), so there is no
   Codex card to check that way; Pi, Cursor and Grok wait on the
   credentials of item 1.
4. **Done (2026-10-25): foreign-owner Docker decoy through the CLI.** The
   `foreign-owner` container scenario (see "Current state"). A deliberate
   `docker start` of the decoy made it fail at the next check, and its
   cleanup removed the decoy.
5. **Optional measurement.** Done for start-up time, time to failure
   evidence, flake rate and cleanup failures (2026-10-25, "Evidence log").
   Since 2026-11-11 (task 4) a live run's manifest records the usage its
   backend recorded; the paid run that reads a real provider's cost is on the
   manual-test checklist (7568: 0014 task 4). None of this shortens
   `mise run test`.

Run prerequisites specific to the CLI scenarios (shared profile and
credential setup is in
[0031-live-provider-and-platform-qualification.md](../cross-cutting/0031-live-provider-and-platform-qualification.md)):

- Container runs need this worktree's own image. Build it with
  `mise run docker:build:dev` and pass the printed tag to `--docker-image`;
  `run-scenarios.ts` refuses a `:latest` tag.
- Non-Claude container runs need `--network full`, because the default
  restricted allowlist reaches only Anthropic's API. The `live-session` case
  adds it itself for non-Claude providers; any new live container scenario
  must do the same.
- Codex and OpenCode live scenarios now require API-key credentials. The
  harness refuses OAuth `auth.json` files before starting a backend: a 401 can
  trigger refresh even for a fresh login, and cleanup must never discard the
  only valid rotated refresh token. Codex accepts `CODEX_API_KEY`,
  `OPENAI_API_KEY`, or an API-key-only `auth.json` from the original `CODEX_HOME`;
  OpenCode accepts only `type: "api"` entries from the original XDG data home.
  Writable provider homes and container inputs stay disposable. Earlier
  evidence below used copied OAuth credentials; those passes remain historical
  evidence, not qualification of the new API-key-only setup. Claude resolves
  custom host config directories before isolation and stages only its access
  token. Credential-free runs clear inherited credential-source and host-home
  controls. Regression coverage includes fresh/stale OAuth refusal and host
  credential survival after scenario cleanup.
- Browser card runs use a `dev:test` profile with the provider's
  credentials (`--credential-source <agent>`); a profile stages the host
  login without its refresh token, so OAuth logins are fine there.
- Pi, Cursor and Grok: build the provider's bridge first (`mise run
  build:pi-bridge`, `build:cursor-bridge` or `build:acp-bridge`); the
  harness refuses an unbuilt one. Pi needs an `api_key` entry in its
  `auth.json` (`PI_CODING_AGENT_DIR` or `~/.pi/agent`); Cursor needs
  `CURSOR_API_KEY` in the environment; Grok takes `XAI_API_KEY` or a host
  login with at least a minute of validity left, and downloads its pinned
  binary into the scenario data directory on every run.
- Pin the model with `ORKESTRATOR_SCENARIO_MODEL`. Codex's default model was
  unsupported on the test account, and the disposable Codex home carries no
  `config.toml`, so the host's configured model is not inherited. The case
  validates the pinned model against a refreshed catalogue (`agent options
  --refresh`) before using it.
- Since #1270 an agent-test backend never falls back to `PATH`, so the
  harness installs the selected provider's pinned binary (Claude, Codex,
  OpenCode, Pi or Grok) into the scenario data directory before `serve`, on
  every live run (changed 2026-10-26 by todo 0166; before that only Grok's
  was installed and a host provider's session could not start).
- Live runs use host credentials (`--credential-source`) and cost real tokens.

### Evidence log

Record each run with its date, commit, platform and versions, provider pins,
command, result and limitations. Run artifacts are
`output/cli-scenarios/<run>/manifest.json` (git-ignored; IDs, stages, exit
codes, backend start-up time and, for live turns, the pinned and reported
model).

- **2026-11-11, Linux (Arch, kernel 7.2.15, x86_64, Linux host B), task 4.**
  Branch `20261111-141353-024da345b17c` on `14df96544` plus this change; Bun
  1.4.4, CLI 2.37.6-beta, packaged with `mise run build:cli:test`, Pi bridge
  from `mise run build:pi-bridge`. No real login and no billed turn:
  `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`, provider homes disposable, and
  the only credential was a placeholder Pi `api_key` for a loopback
  chat-completions fake (`piProviderConfig` from
  `scripts/pi-fake-model-shared.ts`) answering every request with 123 prompt
  and 45 completion tokens. Ad hoc probes over `startIsolatedBackend` and
  `CliDriver`, not committed.
  - Credential-free backend, no session: `readRunUsage` answered 0 turns and
    an empty model list; the same read with a wrong token was a `readError`
    (`usage read answered HTTP 401`). Backend exit 0.
  - Pi with the fake model (`--credential-source pi`, `PI_CODING_AGENT_DIR`
    pointed at a private directory holding only the placeholder key, never
    `~/.pi`): `session start --wait` and a follow-up `session prompt --wait`
    each reached the fake once and ended `unknown` (exit 7, `run-unknown`:
    Pi is still unqualified, task 1). After the first turn, a transcript read,
    `session config get`, `session get` and `session commands` the report still
    counted 0 turns; after the follow-up it counted 2 turns, 246 input, 90
    output, 336 total, all unpriced (`costUsd` 0), one session, model
    `pi/orkfake/fake-1`. Filed as 7815 (retired; fixed 2026-11-11).
  - Not run: a paid live run (7568: 0014 task 4) and Pi, Cursor or Grok
    qualification (task 1).

- **2026-11-06, Linux (Arch, kernel 7.1.8, x86_64, Linux host A), task 5.**
  Branch `linux-cli-evidence-517ed3f70513-r1` on `c1724ab74` (no code
  change); Bun 1.4.4, Docker Engine 29.9.2, CLI 2.36.5-beta, image
  `orkestrator-v2:dev-0417a01b03be` (`mise run docker:build:dev`, all layers
  cached). Image pins: Claude Code 2.1.314, Codex 0.166.0, OpenCode 1.19.5,
  Grok Build 1.0.70, Pi 1.4.0 (none exercised: no provider turns). Load
  average 17.6 to 35.0 from other builds. Credential-free;
  `ORKESTRATOR_HOST_REACHABILITY_CHECK=off` throughout.
  - Local (`mise run test:cli:scenarios`): 10/10 pass, 37.2 s including the
    CLI build. Scenario durations 1.0 to 8.2 s, backend start-up 0.8 to 1.5 s,
    no cleanup errors. Manifest `2026-11-06T04-13-17-355Z-90d4f0a4`.
  - Container (`--environment-type container --docker-image
    orkestrator-v2:dev-0417a01b03be`), first attempt: 3/8 pass. `read-only`,
    `retry-and-retention` and `wrong-profile` passed, and every scenario that
    starts an environment (`local-lifecycle`, `exec`, `lost-response`,
    `foreign-owner`, `project-cascade`) failed at its first start with exit 1,
    `ContainerLifecycleError:resource-exhausted: Docker has no free address
    range for another environment network`. Docker's default pools
    (172.18-31/16, 192.168.0.0/16 in /20s) were held by 29 unattached
    `ork-*-reach-probe-net` networks created 2026-10-31 to 2026-11-02 (13, 9
    and 7 per day; none newer), not by this run. They were left in place:
    removing them is the user's call (to-do 7041 task 2). Manifest
    `2026-11-06T04-14-18-386Z-899a4906`.
  - Container, rerun with the test-only shim
    (`ORKESTRATOR_QUALIFICATION_DOCKER="$(command -v docker)"
    PATH="$PWD/apps/desktop/scripts/dev/docker-qualification-bin:$PATH"`,
    which retries only owner-labelled `network create` calls on an unrouted
    /29 in 172.16.240.0/22): 8/8 pass, `foreign-owner` included, 82.2 s.
    Scenario durations 1.4 to 20.2 s, backend start-up 0.8 to 1.2 s, no
    cleanup errors. Manifest `2026-11-06T04-15-05-906Z-ac80d366`.
  - Both container attempts left no container, volume or network behind
    (Docker listings diffed against a snapshot taken before them).
  - `mise run smoke:cli`: pass (9.4 s), including the Cursor and Pi packed
    runtime launches, help/version/errors without a backend, the Linux
    platform config directory (`<tmp>/home/.config/orkestrator-cli`, private
    and enforced) and an installed-service fixture lifecycle. Its temporary
    root was removed.
  - Not run: live `live-session` for any provider and task 1's Cursor run
    (no credentials or billed turns in this run); `cli-ui.spec.ts`.

- **2026-11-01, macOS (Darwin 27.0.0, arm64), tasks 2 and 3.** Branch
  `cli-wait-recovery-0e4046a8eef3-r1` on `93b99bfb` plus this change; Bun
  1.4.4, Docker Desktop Engine 29.9.2, image `orkestrator-v2:dev-cc80206a42eb`
  (`mise run docker:build:dev`). About a dozen other builds ran on the host
  throughout. Credential-free; no provider turns.
  - Local, three concurrent `--scenario lost-response` runs beside `mise run
    test:cli:scenarios`, load average 42.8 to 49.3: 4/4 `lost-response` and
    10/10 matrix pass. The recovered `start --wait ready` took 1.3 to 2.4 s.
    Manifests `2026-11-01T03-03-37-119Z-cd5e036c`, `-20c8787b`, `-4130364d`
    and `2026-11-01T03-03-37-120Z-47d9cac8` (matrix).
  - Container, the same shape with `--environment-type container
    --docker-image orkestrator-v2:dev-cc80206a42eb`, load average 44.2 to
    104.8: 4/4 `lost-response` and 8/8 matrix pass (`foreign-owner` included).
    The recovered `start --wait ready` took 12.4 to 16.6 s and the recovered
    `exec --wait --exit-code` returned the child's 3 in 0.4 to 0.6 s.
    Manifests `2026-11-01T03-05-49-828Z-cfb485b3`, `-97f8c19d`,
    `2026-11-01T03-05-49-940Z-72746bc7` and `-943Z-ce2414bd` (matrix). No
    cleanup errors, no containers left.
  - An earlier pass with the proxy losing only answers after admission (no
    `not-found` lookup) also passed: local 3/3 plus 10/10 at load 33 to 38,
    container 3/3 plus 8/8 at load 39.8 to 54.2.
  - Negative control: with `environment.ts` from before this change, the
    packaged scenario failed at `[start, response lost] expected exit 0, got 4
    (transport-uncertain)`. The six new recovery tests in
    `client-waits.test.ts` failed the same way; the four that check
    unchanged behaviour passed both ways.
  - Not run: live `live-session` (no billed turns in this run); Pi, Cursor and
    Grok (task 1); Linux (task 5).

- **2026-10-26, macOS (Darwin 27.0.0, arm64), todo 0166.** Branch
  `todo-0166-opencode-attach-prompt-0d17ce147985` on `93018933` plus the
  0166 fix; Bun 1.4.4, Docker 29.9.2, image
  `orkestrator-v2:dev-742a66a47e71`, OpenCode 1.19.4 (pinned, installed by
  the harness), model `opencode-go/gpt-5.6-luna` (provider default),
  API-key credentials.
  - Before the harness change the run failed at once: "OpenCode is not
    installed in this agent-test profile's toolchain" (the #1270 PATH
    refusal), manifest `2026-10-26T00-35-10-927Z-be855dae`.
  - `live-session --provider opencode`, local: pass (51.8 s), every stage
    including `prompt --attach --wait` (exit 0, 4.2 s) and the transcript
    check; manifest `2026-10-26T00-36-39-580Z-6b222f87`.
  - Same, container: pass (88.0 s), `prompt --attach --wait` exit 0 (8.3 s);
    manifest `2026-10-26T00-38-15-570Z-fa598ef6`. No cleanup errors.
- **2026-10-25, macOS arm64, review follow-up on `bab01b13`.** Bun 1.4.4,
  worktree image `orkestrator-v2:dev-1af641a7170c` rebuilt with
  `mise run docker:build:dev`.
  - `mise run test:cli:scenarios`: local 9/9 pass (47 s including build),
    manifest `2026-10-25T18-36-53-741Z-be5e1a2e`.
  - `bun packages/cli/scripts/run-scenarios.ts --environment-type container
    --docker-image orkestrator-v2:dev-1af641a7170c`: container 7/7 pass
    (169 s), including the added unmounted foreign volume; manifest
    `2026-10-25T18-39-29-682Z-8f32d1f8`. Both matrices record non-null
    `backendReadyMs` for every case and no cleanup errors.
  - Real Docker negative control: deleting the unmounted foreign volume
    made `assertUnchanged` fail; all three decoy resources were then
    verified absent, including idempotent cleanup of the removed volume.
  - Deterministic tests cover container and volume removal errors/timeouts,
    verified and already-absent cleanup, cleanup-only failure retention,
    readiness measurement and manifest output, and answered-card polling
    retries, deadline and empty/new pending interactions. These tests use
    controlled Docker/backend responses and do not qualify live providers.
  - Static checks, focused regressions and test ownership checks passed.
    The repository suite exited 1 on the existing terminal-history pagination
    timeout (5001.99 ms); its unchanged complete owner passed alone in 7.0 s.
    The backend reported 11433 passed, 89 skipped, one failed and one error;
    all other packages and groups passed. Recurrence and artifacts are in
    [flake 0213](../../tests/flaky-tests/backend-services-and-tooling/0213-terminal-history-aggregate-timeout.md#cli-qualification-review-validation--2026-10-25).
  - No provider turns or browser card checks were repeated for these
    harness and documentation fixes.

- **2026-10-25, macOS (Darwin 27.0.0, arm64), this file.** Branch
  `todo-0014-cli-qualification-060fd6539163` on `00a0cb82`; Bun 1.4.4,
  Docker Desktop Engine 29.9.2, image `orkestrator-v2:dev-1af641a7170c`,
  Claude Code 2.1.304, OpenCode 1.19.0 (scenario, managed binary on `PATH`)
  and 1.19.4 (profile toolchain). Host load average 24 to 64 throughout.
  - Credential-free, local (`mise run test:cli:scenarios`): 9/9 pass, then
    three more back-to-back runs, 27/27 pass (matrix 64 to 80 s). Container
    (`--environment-type container --docker-image
    orkestrator-v2:dev-1af641a7170c`): 7/7 pass including `foreign-owner`
    (48.6 s), 191 s total. No cleanup errors, no decoys left.
  - Measurements from the three repeated local runs (27 scenario runs):
    backend start-up 1.4 to 4.4 s; time to setup-failure evidence 13 to
    15 s; scenario durations 2 to 15 s; flake rate 0/27 (plus 0/16 in the
    first local and container passes); cleanup failures 0. Token cost not
    measured (item 5).
  - `foreign-owner` alone: pass (19.8 s). With a `docker start` of the decoy
    inserted, it failed at `[start] the foreign-owner decoy changed`, and
    cleanup removed the decoy and its volume.
  - Live `live-session`, local, unpinned: Claude pass (58.7 s; manifest
    `model: { requested: null, resolved: "default" }`). OpenCode recorded
    `resolved: "opencode-go/gpt-5.6-luna"`; start, file assertion,
    follow-up, command listing, refusals and `--literal` passed, then the
    `--attach` prompt settled `unknown` (exit 7) on both runs because it
    never reached OpenCode. Filed as todo 0166 (fixed on 2026-10-26 and
    retired on 2026-10-29; see
    [agent-engines.md](../../architecture/agent-engines.md#opencode)).
  - `mise run smoke:cli`: pass, including the new platform config directory
    check (`<tmp>/home/Library/Application Support/orkestrator-cli`).
  - `cli-ui.spec.ts` on `dev:test` profiles (all calls through
    `--profile`): `qa-0014` (`--credential-source opencode`): the two
    credential-free tests passed; the live question and approval tests
    first failed on the asynchronous-submit race (see "Assumptions and
    decisions"), then both passed after the fix (1.6 min).
    `qa-0014-claude`: 4 passed, 1 skipped (the Codex move test's own gate),
    1.5 min. `qa-0014-codex` (`gpt-6-sol`): both live tests failed their
    exit-6 precondition because Codex completed without asking. All three
    profiles were stopped and reset.
  - Host homes: the scenario runs use disposable provider homes; the
    profiles stage host logins without refresh tokens.
  - Checks: `mise run format:check`, `mise run lint` (exit 0; existing
    warnings only) and `mise run typecheck` pass; `packages/cli` suite
    259/259. Complete `mise run test`: exit 1 after about 27 minutes, solely on
    `commands/file-copy.test.ts` (EPIPE in a container helper case this
    branch does not touch); that file passed alone three times. Registered
    as flake
    [0910](../../tests/flaky-tests/environments-and-containers/0910-file-copy-container-helper-stdin-epipe.md).
    Root/agent-support, bridges, the protocol lockfile and every other
    workspace package passed. The aggregate remains failed.
  - Not run: Pi, Cursor, Grok (no credentials, item 1); container
    `live-session`; Linux (the 2026-09-26 run is still the latest Linux
    evidence).

- **2026-10-25, macOS (Darwin 27, arm64), 0017 command surface.** Branch
  `todo-0017-cli-command-surface-b2ac5c7a331e` on `ba7cc8d4`; Bun 1.4.4,
  Claude Code 2.1.304, Agent SDK 0.3.309.
  - `mise run test:cli:scenarios -- --scenario project-cascade --scenario
    project-init`: both passed locally (3.3 s, 2.3 s) after one fix to the
    scenario itself (`environment create` takes base branch and commit
    together). Container variants were not run (no worktree-owned image built).
  - `mise run test:cli:scenarios -- --scenario live-session --provider claude`:
    passed (52.7 s, local). Beyond the existing turn and follow-up it covered
    `session commands --refresh` (ready), an unknown command refused (exit 3)
    and a stale binding revision refused (exit 8) with nothing admitted, Claude's
    built-in `/context` through `session command --wait` (succeeded, 1.0 s),
    `--literal` (1.9 s), `--attach` (the agent quoted the attached file, 4.0 s),
    and `--enqueue` behind a running `sleep 20` turn (a plain prompt was refused
    busy; the queued run succeeded after the slow turn, 27.9 s). Two earlier
    attempts failed on the scenario's own choice of command: project commands
    in `.claude/commands` were not in this Claude build's session catalogue, so
    the step uses the built-in `/context`. No other provider was run.
  - Final rerun on the committed code (after the local-only start point was
    narrowed to `project init` projects and the attach step learned the
    image-only refusal): `project-cascade` 7.4 s, `project-init` 6.7 s and
    Claude `live-session` 61.8 s, all passed.
  - `cli-ui.spec.ts` on an isolated `qa-0017` profile: the new "CLI-initialized
    project and its cascade removal" test and the existing settings test passed
    (24.3 s); the profile was stopped and reset.

- **2026-10-22, macOS, review fixes.** Recovery now validates the submitted
  canonical intent and scope on the server, refuses saved intent conflicts,
  preserves definitive lookup and interruption errors, and shares an absolute
  recovery deadline without shortening ordinary successful observation. Exec
  transport failures retain uncertainty until the worker reports. Grok API
  keys cross private staging into only Grok container startup and are removed
  by credential revocation.
  - Passing: format check, lint, workspace typecheck, complete CLI package
    suite, focused public exec/session/account regressions, and the real
    Docker fixture suite (71.7 s; credential-free Codex-only profile, including
    inactive-view rebuild and rehydration). The disposable profile was stopped
    and reset. No live provider turn was run.
  - Packaged CLI scenarios: local 7/7 and container 5/5, using the worktree
    image `orkestrator-v2:dev-6b1b2e970fa3`; no cleanup errors.
  - The first complete suite failed in Pi runtime vendoring, two firewall
    fixture deadlines and a Claude plan-preference sentinel. Complete owning
    files subsequently passed unchanged (Pi 21.8 s, firewall 40.1 s, Claude
    0.2 s); recurrences are recorded in cases 0514, 0192 and 0385. The first
    Pi isolated retry failed too; only its later isolated pass established
    intermittence. All workspace packages and protocol regeneration passed
    in that initial complete run.
  - Initial Docker attempts used an incorrect profile that enabled unsigned-in
    Claude and blocked the UI, plus a logger idle allowance shorter than the
    rebuild scenario's own deadline. The passing run selected Codex without
    credentials and used a 540 s logger idle allowance for the existing 480 s
    rebuild test; no test timeout, assertion or skip changed.
  - Final complete suite: exit 1 in 651.6 s, solely on the unchanged
    `storage helper > reports unknown content and foreign markers without
    touching data` five-second timeout. The complete owning file passed alone
    (3.4 s); registered as confirmed flake
    [9875](../../tests/flaky-tests/environments-and-containers/9875-container-storage-marker-aggregate-timeout.md).
    Root/support, all bridges and protocol regeneration passed. The aggregate
    remains failed; isolated passes do not replace its result. Evidence:
    `orkestrator-test-run.TfxXYL` below the host temporary directory.
  - Standalone component/public browser, Electron and iOS suites were omitted:
    no renderer, Electron or iOS implementation changed. Docker's real-stack
    browser flows and the packaged CLI scenarios supplied the scenario checks.

- **2026-10-22, macOS.** `main` at `b83ae534` plus this branch's changes.
  macOS (Darwin 25.6.0, arm64), Bun 1.4.3. Credential-free only; no live
  provider turn was run.
  - Bridge overlay smoke (ad hoc script over `startIsolatedBackend` with
    `credentialSource` pi, cursor and grok, empty `PI_CODING_AGENT_DIR` and
    `GROK_HOME`, no `CURSOR_API_KEY` or `XAI_API_KEY`): each packaged backend
    enabled the provider, created and readied a local environment, and
    `session start --wait` failed with the provider bridge's own sign-in
    error (`pi-bridge/src/credentials.ts`, `cursor-bridge/src/credentials.ts`,
    `acp-bridge/src/acp-credentials.ts`). Grok's pinned binary installed
    through `toolchain install --tool grok`. This shows the scenario reaches
    each bridge; it is not qualification.
  - Credential-free, local (`mise run test:cli:scenarios`), host load
    average 150 to 400 from other worktrees: 5/7 pass (`read-only`,
    `local-lifecycle`, `retry-and-retention`, `exec`, `wrong-profile`).
    `setup-failure` and `client-exit` failed in `environment start`,
    `environment launch` and `run wait` stages this branch does not touch.
    Rerun alone: `client-exit` passed, `setup-failure` failed again after
    1052 s at load 400. Only `client-exit` is registered as flake
    [9869](../../tests/flaky-tests/backend-services-and-tooling/9869-cli-scenarios-environment-start-under-extreme-load.md);
    `setup-failure` remains unconfirmed and needs a quiet-host rerun.
  - Package and backend tests: `packages/cli` suite 161/161 pass;
    `public-api-exec.test.ts` 19/19 pass.
  - Not run: live Pi, Cursor and Grok (no API-key credentials in this
    environment, and live runs on the host's own logins were not
    authorized); container runs for them; flake 0440 under load.

- **2026-10-18, macOS.** `main` at `a5d338c1` plus this branch's fixes.
  macOS 27.0 (Darwin 27.0.0, arm64), Bun 1.4.3, Docker Desktop with Engine
  29.8.1, image `orkestrator-v2:dev-e15f47e54b3f` (`mise run
  docker:build:dev`). Pins: `@anthropic-ai/claude-agent-sdk` 0.3.296, Claude
  CLI 2.1.296 (image), Codex 0.162.1 (`config/codex-version.json`), OpenCode
  1.19.0 (`@opencode-ai/sdk`, image and managed binary). Load average 9 to 14
  for the first pass; the host then rebooted and the final pass ran at 12 to
  38.
  - Final pass, with every fix on this branch:
    - Credential-free, local (`mise run test:cli:scenarios`): 7/7 pass, no
      cleanup errors.
    - Credential-free, container (`--environment-type container --docker-image
      orkestrator-v2:dev-e15f47e54b3f`): 5/5 pass (`read-only`,
      `local-lifecycle`, `retry-and-retention`, `exec`, `wrong-profile`), no
      containers left.
    - Live `live-session`, local: Claude pass (31.5 s, default model), Codex
      pass (45.7 s, `ORKESTRATOR_SCENARIO_MODEL=gpt-6-sol`), OpenCode pass
      (43.7 s, default model, not recorded; see Code item 2; managed
      `opencode` prefixed on `PATH`, see the prerequisites).
    - Live `live-session`, container: Claude pass (60.0 s, restricted
      allowlist), Codex pass (80.5 s, `gpt-6-sol`, `--network full`, no
      `CODEX_HOME` opt-in), OpenCode pass alone (98.5 s, `--network full`).
      Run concurrently with the other two, OpenCode failed once with
      `transport-uncertain` (flake 0440, Code item 4). No containers left.
  - First pass, before the reboot, with only the provider-home fix: the same
    matrices all passed (credential-free 7/7 and 5/5; live local 20.6 to
    25.1 s; live container 37.4 to 70.5 s).
  - Every live run did the file assertion, a non-empty transcript and the
    follow-up turn. Host homes checked after both passes: no `ork-cli-*`
    project in `~/.claude/projects`, no Codex session naming a scenario root,
    no OpenCode session or project row for one, and the host Codex
    `last_refresh` unchanged.
  - Found and fixed during the run:
    - The harness inherited the operator's `HOME` and provider variables, so
      live runs wrote into host provider homes, and Codex in a container
      needed `CODEX_HOME` pointed at the host's own `~/.codex` (which also
      staged its `config.toml`, hooks and skills). Now `isolateProviderHomes`;
      covered by `packages/cli/tests/scenario-provider-homes.test.ts`.
    - A backend started from inside an agent session inherited that session's
      agent tool URL and token, and spread them into every bridge, exec worker
      and probe, so its agents could act as the parent tab. Now
      `dropInheritedAgentToolConnection`; the startup/login-shell/catalogue
      regression now covers this separately from exec's own environment filter.
    - After the reboot, local `exec` hung for its whole 10-minute budget: with
      no bundled Bun, `resolveBunBinary` fell back to `bun` on `PATH`, here a
      mise shim that cannot resolve from `/`, where exec control runs. It now
      falls back to the Bun running the backend; covered by
      `commands/agent-support.test.ts`. The stuck-pending receipt is Code
      item 3.
  - Not run: Pi, Cursor, Grok (bridges not packaged); `mise run smoke:cli`,
    the macOS config directory and `--profile` discovery (macOS item);
    `cli-ui.spec.ts` and other-provider cards (Browser item); Linux (the host
    is macOS; the 2026-09-26 run is the latest Linux evidence).

- **2026-09-26, Linux.** Pre-merge tree based on `a9337716`, shipped as #854.
  Bun 1.4.2, Docker 29.7.2, image `orkestrator-v2:dev-7e8f587df147`.
  - Credential-free, local: 7/7 pass, no cleanup errors.
  - Credential-free, container: 5/5 pass, no containers left.
  - Live Claude, Codex and OpenCode, local and container: pass. Codex used a
    pinned model; non-Claude container runs used `--network full`; Codex in a
    container used `CODEX_HOME`.
  - `mise run test:agent:browser:isolated`: 7 passed, 5 skipped (Docker and
    live gated). Live `cli-ui.spec.ts` question test with Claude: pass.
  - Full suite, `mise run check` and `mise run smoke:cli`: pass.
  - Found and fixed during the run: OpenCode reported success for a failed or
    not yet answered turn (now `turnTerminalError`, reading
    `readOpenCodeTurnTerminalError` in `opencode-turn-outcome.ts`, removed
    with OpenCode 1.x on 2026-11-11; OpenCode 2's is
    `openCode2TurnTerminalError` in `opencode2/environment-provider.ts`); `run wait`
    exited 6 for up to ten seconds after a question was answered.
  - Not run: Pi, Cursor, Grok (bridges not packaged); macOS; Docker Desktop.
  - Durations: live local runs 31 to 45 s; live container runs 35 to 90 s
    (Claude under the restricted allowlist took 90 s). The per-run artifact
    table was dropped with the plan; artifacts were git-ignored. Which test
    proves each scenario class is in
    [`cli-testing.md`](../../development/cli-testing.md#coverage-by-layer).

## Assumptions and decisions

- **Where the resolved model comes from (Code item 2).** Options: (a) the
  public `session config get` (the composer's selected model); (b) parse
  the transcript; (c) read provider state from the disposable home. Chose
  (a): it is the public surface a script would use, works for every
  provider and container runs, and needs no new API. Pro: no backend
  change, request-independent. Con: it is the model the session reports in
  force, which for Claude is the alias `default`, not a concrete model ID;
  the transcript carries no model either. Recorded as is rather than
  guessed.
- **A failed model read does not fail the run.** Options: fail the scenario
  or record `readError`. Chose recording: the turn's own outcome stays the
  verdict, and a provider with no composer state would otherwise fail
  qualification for an unrelated reason. Con: a missing model is only
  visible in the manifest and the printed line.
- **Decoy as a new container-only scenario (item 4)** rather than extending
  `wrong-profile`. `wrong-profile` is a client-side selection check that
  needs no Docker; the decoy needs a container environment and the
  worktree image. The decoy carries every label a lookup by environment
  could match (`app`, `environment-id`, `project-id`, `environment-name`)
  and a foreign `orkestrator-owner`, plus mounted and unmounted volumes. The
  unmounted volume can be deleted without Docker's in-use protection, so it
  exposes an ownership regression that a mounted volume could mask. Cleanup
  accepts only explicit already-absent responses, verifies absence and records
  other Docker failures. Deterministic negative controls and cleanup failure
  coverage are in `packages/cli/tests/scenario-docker-decoys.test.ts`; these
  checks do not add live Docker qualification evidence. Con: it does not cover
  a container reached by ID, which the CLI cannot name; the gateway check in
  `browser-gateway.spec.ts` keeps covering that.
- **Config directory check in `smoke:cli` (item 2)** rather than a unit
  test (one exists: `defaultCliConfigDir` takes the platform) or a manual
  check. The smoke runs the packed install, so it proves the shipped layout
  and real `os.homedir()` resolution on whichever platform runs it. A
  disposable `HOME` keeps the operator's own configuration untouched. Con:
  the macOS branch is only proved when the smoke runs on macOS.
- **Browser cards on OpenCode (item 3).** OpenCode is the only non-Claude
  provider with usable credentials here for a profile that raises both
  interactions; Codex was tried and does not ask in build mode. The live
  tests became provider-parametrised instead of copied per provider. The
  approval case uses the per-environment execution policy, because a host
  session auto-approves by default. The first OpenCode run failed in the
  test, not the product: the renderer submits asynchronously, so `run
  wait` straight after the click still saw the answered interaction (exit
  6); a CLI-only repro settled `succeeded` even with the resolve running
  concurrently. The test now retries while only the answered interactions
  are reported (bounded at 60 s).
- **OpenCode `--attach` lost prompt filed as todo 0166**, not fixed here: it
  belongs to todo 0017's attachment path and needs its own diagnosis. It
  makes OpenCode's `live-session` fail after the parts this file owns
  (start, file assertion, follow-up, model record) have passed. Fixed by
  0166 on 2026-10-26 (see the evidence log).
- **Lost-response recovery fixed here, not filed (task 3).** The analysis
  recommended a new to-do; this to-do's ticket asked for the fix, so it was
  made in place. Scope: every command that shares `lifecycle` (`start`,
  `stop`, `recreate`, `delete`) and `exec`, because they share the code and
  the risk. Left out: `environment launch --wait ready` (its result names the
  new environment and session, which a recovered receipt only has once
  creation has recorded them, so it needs its own lookup loop), `project
  remove --wait` (a cascade that is rarely slow to admit) and the `host`
  commands (they already wait through backend restarts). Each still exits 4
  with the `run get --request-id` recovery. After recovery the command's
  `result` is the one the backend recorded on the operation (the receipt's
  bounded `result`), since the original answer was never received.
- **Load re-run through a fault-injecting proxy, not live runs (task 2).**
  Options: (a) three concurrent live container `live-session` runs, as
  recommended; (b) a backend test hook delaying admission; (c) a proxy in the
  scenario between the packaged CLI and the real backend. Chose (c). It forces
  the path on every run, needs no backend test code and no credentials, and
  reproduces 0440's ordering (a lookup before admission). (a) was excluded
  because this run allowed no billed provider turns, and a live run can pass
  without ever losing a response. Con: the loss is injected, not caused by load.
  The load only shows that recovery and the rest of the matrix stay correct on
  a loaded host. A live `session start --wait` recovery has still never been
  observed.
- **Flake 0440 resolved** on that evidence. `session start --wait` uses the
  same `submitForWait` the scenario proves. The alternative was to keep it
  open until a live container batch happens to lose a response. That could
  stay open indefinitely, because the path triggers only by chance. The case
  file says to reopen it on any live `transport-uncertain` exit from a
  `--wait` command.
- **Task 5: the container matrix ran through the test-only Docker shim**
  rather than being recorded as blocked or run after freeing networks. The
  pools were full of other runs' unattached probe networks, which this work
  may not remove; the shim is the scoped fallback
  `test:agent:docker:isolated` already uses, and it only changes where
  owner-labelled networks are allocated, so the scenarios still exercise the
  real lifecycle. The unshimmed failure is kept above as evidence. Con: the
  matrix on this host proves the /29 fallback path, not Docker's own pool
  allocation. The invocation is now next to the container command in the
  testing guide.
- **Task 5: Cursor's run (task 1) left out.** The recommended option batched
  it with this re-run, but it needs credentials, which this ticket excluded.
- **Item 5 narrowed, not finished.** Start-up, failure time, flake rate and
  cleanup failures were measurable from the manifests; token cost was not,
  and stays open.
- **Task 4: read usage through the backend's report, not its SQLite file.**
  Options: (a) open the scenario data directory's `orkestrator.sqlite` and
  parse the `usage-history` rows, as recommended; (b) call the backend's
  `get_usage_history` command over the gateway with the backend's own token;
  (c) add usage to a public read. Chose (b). Pros: the contract-defined report
  the usage panes read, already aggregated per platform and model, so a
  storage or row-format change cannot silently break it, and no public
  contract changes. Cons: it needs the backend running, so the read happens
  before `backend.stop()`, and it couples the harness to one registry
  command outside `public_action` (the token never leaves the harness). (a)
  would also work after the backend stopped, but ties the harness to the row
  layout `usage-history-record.ts` owns; (c) is a public change for an
  optional measurement.
- **Task 4: live scenarios only, read once more when the first read is
  empty.** Credential-free scenarios make no turns, so their results keep
  their shape. The recorder writes off the projection path, so a read that
  counts no turns waits one second and reads again; a missing count is
  otherwise recorded as zero, not guessed.
- **Task 7: re-run qualified providers after an agent upgrade? (user
  decision, 2026-11-14).** Shared with
  [0031](../cross-cutting/0031-live-provider-and-platform-qualification.md)
  task 6. The user (maintainer) chose no blanket re-run: on a bump, re-run
  only the bumped engine's opt-in live specs, re-qualify a feature only when
  the changelog touches its surface, and run the slash-command
  re-qualification, including `live-session` for that provider, as the one
  mandatory step. The rule is in
  [upgrade-agents.md](../../development/upgrade-agents.md#re-qualify-live-features-after-a-bump),
  so task 7 is closed and its checklist item removed.

## Constraints and rationale

- Live runs are opt-in. Do not claim live or Docker coverage from scripted
  adapters, or UI rehydration from API polling.
- A provider is `qualified` only after a live, bounded turn through the
  packaged CLI, real backend and real bridge, settled on request-scoped
  evidence and checked by a file assertion. Generic unit tests do not count.
- If a provider's mapping fails, withdraw that provider alone to
  `unqualified`. Its run evidence stays readable.
- Model wording is never the assertion.

## Open questions

- Bundle more bridges into the package, or qualify against dev profiles?
  Decided 2026-10-22: neither, for qualification. The harness overlays the
  worktree-built bridge on the packaged resources for that run only
  (`provider-runtime.ts`). Whether the published package should ship the Pi,
  ACP and Cursor bridges was settled by #1491: ACP is bundled, and Cursor and
  Pi install their SDKs on first use (task 6).

## Related

- 7815 (retired): the usage a `session start` turn never recorded (found by
  task 4, fixed 2026-11-11).
- 7816 (retired): scenario backends read the operator's `~/.agents/skills`
  (found by 0015's 2026-11-11 run; scenario backends now run with a
  disposable `HOME`).
- [agent-engines.md](../../architecture/agent-engines.md#opencode): how OpenCode
  attachments are labelled since the `--attach` failure found by this file's
  2026-10-25 run (todo 0166, retired on 2026-10-29).
- [`public-cli.md`](../../architecture/public-cli.md#not-built): what the CLI
  surface deliberately leaves out (from to-do 0017, retired on 2026-11-11);
  each new capability adds a scenario and, where the UI rehydrates, a
  `cli-ui.spec.ts` check.
- 0019 (retired 2026-11-11; see [container qualification](../../development/container-qualification.md))
  for Docker Desktop runs batched with other container work.
- [`public-cli.md`](../../architecture/public-cli.md#targeted-scenarios),
  [`cli-testing.md`](../../development/cli-testing.md),
  [`testing-guide.md`](../../development/testing-guide.md#cli-scenarios),
  [`agent-testing.md`](../../development/agent-testing.md).
- [Manual-test checklist](../manual-test/7568-manual-test-checklist.md): the human-only parts of this to-do (the live run of task 1, the paid measurement run of task 4, task 7) moved there on 2026-11-10.

## Replaces

- `docs/improvements/cli-commands/plan/00-cli-commands-index.md` (the
  outstanding line: Pi, Cursor and Grok live, macOS)
- `docs/improvements/cli-commands/plan/07-environment-lifecycle.md` (the
  foreign-owner Docker decoy gap; the rest is done)
- `docs/improvements/cli-commands/plan/10-run-completion-and-waiting.md`
  (unqualified providers)
- `docs/improvements/cli-commands/plan/15-packaging-documentation-and-rollout.md`
  (macOS packaging and Docker Desktop)
- `docs/improvements/cli-commands/plan/14-targeted-testing-and-qualification.md`
  (coverage-by-layer table moved to `cli-testing.md`; other-provider question
  cards, the Docker decoy and measurement are items 3, 4 and 6 above; the
  per-run evidence table was summarised into "Evidence log")
