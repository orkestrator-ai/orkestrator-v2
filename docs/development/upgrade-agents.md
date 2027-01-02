# Upgrading agent SDKs and binaries

Status: Living — SDK/CLI bump runbook; pins are test-enforced.

This runbook covers the Claude, Codex, OpenCode, Cursor, Grok, Antigravity and Pi versions
used by Orkestrator. These integrations do not share one upgrade mechanism:

| Agent | SDK integration | CLI integration | Current pins |
| --- | --- | --- | --- |
| Claude | `@anthropic-ai/claude-agent-sdk` drives native sessions; `@anthropic-ai/sdk` supplies message content types | The Agent SDK is pointed at Orkestrator's separately managed `claude` executable | Agent SDK `0.3.354`, Anthropic SDK `1.24.0`, CLI `2.1.354` |
| Codex | No runtime `@openai/codex-sdk` dependency. The bridge speaks JSON-RPC to `codex app-server` using generated types | The pinned `codex` executable is the app-server and is also used by isolated `codex exec` helpers | CLI and generated protocol `0.179.0` |
| OpenCode | No SDK: the backend's own 2.x client (`apps/backend/src/core/opencode2/`) | The pinned `opencode2` executable (OpenCode 2.x) runs `opencode serve` | CLI `2.6.6` (`@opencode/cli`) |
| Cursor | `cursor-bridge` drives `@cursor/sdk` in process | No CLI; Cursor is SDK-only | SDK `1.6.1` |
| Grok | The ACP bridge spawns the CLI and speaks ACP over its stdio; `@agentclientprotocol/sdk` supplies the protocol types | The pinned `grok` executable runs `grok … agent stdio` | CLI `1.0.116` (stable), ACP SDK `2.15.0` |
| Antigravity | The same ACP bridge spawns the CLI and speaks standard ACP; `@agentclientprotocol/sdk` supplies the protocol types | The pinned `antigravity` executable (alias `agy`) | CLI `1.6.1`, ACP SDK `2.15.0` |
| Pi | `@earendil-works/pi-coding-agent` drives sessions in process; `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` supply types (upstream removed `@earendil-works/pi-server` in 1.2.0) | The pinned `pi` bundle is the same program published a second way, and is what a Pi terminal tab runs | SDK and CLI `1.11.0` |

All versions are exact pins. Do not change them to ranges or `latest`.
Checked on 2026-12-21 against npm releases, the upstream binary releases and
Grok's stable channel; Pi again on 2026-12-22. Pi's previous 1.9.1 hold was lifted for both delivery paths.
MCP client and server are at `2.6.0`, the Node transport at `2.1.3`, the v1 SDK
at `1.32.3` and the GitHub CLI at `2.108.0`.

### Adapter changes on 2026-12-22

- Pi 1.11.0 opens a path as the model wrote it before trying other spellings
  (a leading `@` removed, Unicode spaces normalised). The coordinator read
  boundary used to judge only the rewritten spelling, so a checkout symlink
  named `@x` could have led a read outside it.
  `bridges/pi-bridge/src/read-boundary.ts` now checks every path Pi may open
  (`piPaths`), for `read`, `ls`, `grep` and `find`. Compare that function
  with Pi's own path resolution on every bump.
- Pi 1.11.0 rewords the text beside an image read, adds Opus 5.6 and
  Sonnet 5.6 to its catalogue, and disposes the model runtime that a replaced
  `AgentSessionRuntime` held. The bridge owns one model runtime for the whole
  process and does not use that replacement path.

### Adapter changes on 2026-12-21

- Cursor 1.6.1 adds `onToolApproval`. The local send owns each decision,
  including subagent requests. The bridge translates shell, write, delete,
  external read and MCP requests into the existing one-time approvals.
  The attach handler refuses requests outside an owned send. Sandbox escapes
  can prompt, but sandboxed operations and custom tools can bypass the callback.
  Keep the coordinator at `provider-configured`. Check the live SDK types and
  rerun the approval-denial replay and state revision suite on the next bump.
- On a resumed local Cursor run, `Run.conversation()` can omit the first
  prompt. The 1.6.1 checkpoint returned it in
  `Agent.messages.list()` under `message.turn.value.userMessage`.
  Keep step replay for tool calls. Use a checkpoint prompt only for a
  single-turn finished run with no replayed user text, when the timestamp
  places it in exactly one run and there is just one candidate. Recheck the
  shape and timestamp units with the live close-retention test after a bump.
- Codex 0.179.0 adds a gateway spend limit and documents callback IDs on sandbox
  retries. The bridge reports a usage limit and requires a fresh decision for
  each such escalation. No item pages are reused across resumes using the
  optional `itemsRevision`. The generated protocol also describes site and
  automation metadata. Generating those types grants no tools or permissions.
- Claude 2.1.354 with Agent SDK 0.3.354 and Anthropic SDK 1.24.0
  reports Opus and Sonnet 5.6, Fable 5.2 and Haiku 5.5 in a signed-out
  Linux probe. Prefer the live catalogue for account-specific availability
  and fast mode. An interrupted Grep or Glob can return partial output with
  both `timedOut` and `stoppedByMessage`. The bridge distinguishes these
  from a timeout and treats schema enforcement failures as invalid output.
- Claude's API retry notice reports account reset times. The SDK includes
  failed-backup skips in the real rewind's existing `skippedLinks` count.
  Preserve that total to avoid counting the same skipped file twice.
- OpenCode 2.6.6 promotes MCP skills, LiteLLM and identities out of the flag
  list. The server keeps new experiments off, including idle compaction.
  For effort checks, distinguish the low-effort title request from the prompt.
- Pi 1.10.0 supplies GPT-6.3 Astra and template-defined llama.cpp reasoning
  levels through the SDK catalogue. The bridge uses Pi's level discovery.
  The bridge registers tools before the session starts, so dispatch needs
  no pending namespace lookup.
- Antigravity advertises turn usage. Its adapter reads token counts only
  from usage notifications. Standard ACP fields take precedence, and
  Grok's cost accounting stays separate. The Antigravity shape was checked
  against the binary and synthetic notifications, pending a signed-in turn.

## What is enforced, and what is not

`packages/toolchain/src/manifest.ts` (the `@orkestrator/toolchain` workspace
package, which also holds the installer the desktop app, the CLI and the mise
tasks share) is the single source of truth for
every agent. Two things read it directly and therefore cannot drift from it:
`scripts/download-agent.ts` and `scripts/verify-toolchain-artifacts.ts`.

Two things cannot read it, and are a second copy held in step by tests:

- **`docker/Dockerfile`** — an image build has no access to the manifest, so
  each CLI's version is an `ARG` literal and OpenCode's, Grok's and Pi's
  archive digests are `sha256sum` literals.
- **SDK pins in `package.json`** — resolved by bun, not by the manifest.

`every shipped agent, uniformly` in `tests/unit/version-drift.test.ts` is what
holds those copies together. It is table-driven over `AGENT_PINS`, and one of
its cases asserts that table names every agent in `PINNED_TOOLCHAIN_VERSIONS`,
so another managed CLI cannot be added with less coverage. Per
agent it checks the Dockerfile `ARG`, all four artifact records, every declared
SDK pin is exact rather than a range, and — for the agents the image fetches as
pinned archives — that the Dockerfile's digests are the manifest's digests.

That last check did not exist for Grok until recently: only Pi's digests were
bound, so a hand-edited `GROK_SHA` would have shipped a container running a
different build from the local worktree, silently. The SDK-only Cursor pin has
its own exact-pin assertion.

The `tracksCli` flag in that table is the one piece of real judgement. Pi
publishes the SDK and the binary as the same program two ways, so a split
gives the user two different agents behind one platform name and the test
demands they match. Claude's Agent SDK has its own release train and deliberately
does **not** track its CLI.

Still not enforced anywhere, by nature:

- **CLI argument vectors** for Grok ACP (`--always-approve agent stdio`).
  Nothing in CI can check a flag an upstream binary might rename. See
  [Grok (ACP)](#grok-acp).
- **Whether a new SDK event or tool variant is rendered.** Every bridge degrades
  an unknown one to a plain card or drops it, which is safe but silent.
- **Where a new version keeps its session state.** A test forces the
  [re-trace](#re-trace-preserved-provider-state) on every bump, but only a
  person can do it.

Cursor's only agent pin is `@cursor/sdk`; see
[Cursor (SDK bridge)](#cursor-sdk-bridge).

Cursor 1.6.1 also has a Bun-export diagnostic seam patch registered in root
`patchedDependencies`. Keep the pin, patch filename, registration, and lockfile
aligned. The appended export references the SDK's minified stall-detector and
execution-controller bindings: simply renaming the patch on upgrade is not
sufficient. Re-identify those bindings and verify the controller still awaits
each response write before advancing its execution iterator. The two classes
are found by their field lists: the stall detector opens with
`timer;advisoryTimer;heartbeatOnlyTimer` and is assigned inside the lazy
initializer that names `@anysphere/agent-client:stall-detector` (which the
export must call first); the controller is the class opening with
`serverStream;clientStream;controlledExecManager` (1.5.7 adds
`checkpointStoreWaits;ranToolCalls` and a five-argument constructor). In 1.6.1
those are `WYt`, `vxt` and `zYt` (1.5.7: `H6t`, `EQe`, `F6t`; 1.5.3: `D_t`, `Pje`, `N_t`; 1.4.1: `XQ1`,
`YQ1`, `$Q1`; 1.3.1: `rg0`, `HZ1`, `cg0`; 1.3.0: `Pg0`, `m91`, `Dg0`;
1.2.0: `Vm0`, `N71`, `Qm0`; 1.0.40: `W_0`, `x01`, `Z_0`; 1.0.37: `eR0`,
`Er0`, `aR0`; 1.0.36: `aE0`, `Xn0`, `dE0`). All three live in
`dist/bundled/index.js`.

The loop's shape moved twice. Up to 1.5.3 it was one
`for await (let q of Q) await this.clientStream.write(q)` (1.5.3:
`for await(let a of o)await this.clientStream.write(a)`), inline in `run`
before 1.4.1 and in the controller's `execute` method since. Since 1.5.4
(read from the 1.6.1 bundle) `run` still starts `execute` once per exec and
awaits them all before it returns, but `execute` dispatches four ways, after
asking the run's ran-tool-call records (`this.ranToolCalls`, set when a local
run has `replayRanToolCallsOnRetry`, which local runs set by default) about
the call:

- **Replay:** a resume re-issued a call an earlier attempt finished; its
  recorded messages are written one at a time, each awaited.
- **Follow:** a resume re-issued a call an earlier attempt is still running;
  the earlier run's messages are forwarded through a writer that returns the
  write's promise, and the SDK's follower awaits each one before the next.
- **Recorded** (`runRecorded`, the normal local path): a detached
  `for(;;)` loop awaits each response, records it, and awaits its write
  before pulling the next; after an abort or a failed write it keeps pulling
  and recording without writing.
- **Unrecorded** (`runUnrecorded`): a `while (!aborted)` loop races each
  response against the abort and awaits its write before pulling the next.

Only the recorded and unrecorded paths call `controlledExecManager.handle`,
so replayed and followed calls are not observed by the diagnostics, and
"executing" after an abort no longer means the previous response was written.
`run` also aborts its pending execs once the server stream ends. The hook
wraps `run` only; it still covers every exec because `execute` reads
`controlledExecManager` when `run` calls it (including execs queued behind a
checkpoint's store, which `run` also awaits). The seam test in
`sdk-diagnostics.test.ts` checks this dispatch in the source and drives each
of the four paths against the real prototype with a blocked write, failing if
any of them advances before its write settles; the follower is module-private,
so its awaited write is checked in the bundle text. Run the Cursor
SDK diagnostics tests and version-drift test, then build/vendor the bridge and
verify the packaged Bun import exposes `__orkestratorDiagnosticsV1`. Do not
enable raw SDK logs as a substitute for the bounded observer.

## How binaries reach a running environment

There are four delivery paths. An upgrade is incomplete until every applicable
path has been updated.

### Local desktop environments

`packages/toolchain/src/manifest.ts` is the authoritative artifact
manifest for the five CLI-backed agents — Claude, Codex, OpenCode, Grok, and
Pi. OpenCode's binary is OpenCode 2.x under the toolchain name `opencode2`
(see [OpenCode 2.x](#opencode-2x-opencode2)); the 1.x `opencode` pin is
retired. Enabling a platform installs every tool `agentPlatformForToolchain`
assigns to it, so `opencode` brings `opencode2`. Every pinned tool contains one entry per supported
platform and architecture:

- macOS arm64 and x64
- Linux arm64 and x64

Each entry pins the archive URL, allowed hosts, archive size and SHA-256, archive
member to extract, and extracted executable size and SHA-256. The macOS entries
for Pi additionally set `repairInvalidMacSignature`; the manager
retains the verified upstream bytes and creates a locally ad-hoc-signed
executable.

An entry may also declare `companions`: further executables the primary one
spawns from its own directory. They are installed into the same version
directory and symlinked into the same generated `bin` directory, and the whole
set is validated together, so a cache predating a new companion is repaired
rather than trusted. Codex's `codex-code-mode-host` is the only one today.
Companions are not probed with `--version`: they are helper processes with their
own protocols, not CLIs.

Repair is incremental. When the primary executable still verifies and only a
companion is absent — the shape every existing install has the first time a
companion is added to an already-pinned version — the manager downloads just
that companion and renames it into the existing version directory. The primary
archive is not fetched again, and the version directory is never removed, so a
concurrently running older build keeps the exact executable its activation
symlink resolves to. Only a primary executable that fails verification triggers
the full download-and-replace path.

A companion file name must be a plain file name, and it must not collide with
any other pinned tool or companion: every one of them is linked into a single
shared activation directory, where a collision would silently replace another
tool's symlink. Both rules are enforced before anything is downloaded.

At application startup:

1. `apps/desktop/electron/main.ts` calls `preparePinnedToolchains()`.
2. `apps/desktop/electron/toolchain-startup.ts` presents retry/quit UI around
   installation.
3. `packages/toolchain/src/manager.ts` downloads through Electron's
   network stack, enforces HTTPS and the host allowlist, verifies sizes and
   hashes, extracts under an install lock, probes each executable, and activates
   a complete version set through a generated `bin` directory.
4. The cache lives under the application's data directory in `toolchains/`.
   Old versions are pruned only when they have no live lease.
   `toolchains/.verified-stamps.json` records, per installed file, the device,
   inode, size, nanosecond mtime and ctime it had when its SHA-256 was last
   computed (`packages/toolchain/src/file-stamps.ts`). A launch hashes only
   files whose metadata no longer matches, plus every file on a full check:
   once a week, when the stamp file is missing or unreadable, and on an
   explicit toolchain repair. Downloads go to `toolchains/.downloads/` and
   resume with `Range:` after an interruption (`download.ts`); they fail only
   after 60 seconds without data, not after a total deadline.
5. `apps/desktop/electron/backend-process.ts` passes the activation directory to
   the backend as `--toolchain-bin-dir`.
6. `apps/backend/src/core/commands/` prefers those executables for local
   OpenCode servers, Claude/Codex bridges, extension discovery, and helper
   commands. It passes `CLAUDE_CLI_PATH` to the Claude bridge and `CODEX_PATH` to
   the Codex bridge. `apps/backend/src/core/tmux/` also uses the managed Claude
   binary for local tmux sessions.

The managed toolchain is downloaded on first startup, and the tool of a provider
enabled later by the running backend
([When tools are downloaded](../architecture/host-updates.md#when-tools-are-downloaded)); agent executables are not
currently embedded in the Electron package. The root `package` script downloads
only Bun, and `build.extraResources` includes only `binaries/bun` from the
`binaries/` directory.

### Support tools

The toolchain also pins host tools that are not agents.
`PINNED_SUPPORT_TOOL_VERSIONS` in the manifest holds them, beside the agents'
`PINNED_TOOLCHAIN_VERSIONS`. Today that is only the GitHub CLI.

- Every profile with at least one enabled platform gets the support tools,
  even a Cursor-only one (`pinnedArtifactsForPlatforms`). The headless
  installer adds them to every selection.
- They have no Dockerfile pin. The image installs `gh` from its distribution,
  so the `AGENT_PINS` table and the Dockerfile checks do not cover them.
- The backend runs the managed `gh` for PR detection, reviews, cloning and the
  in-app GitHub sign-in (`apps/backend/src/core/git/github-cli-binary.ts`), and
  falls back to `gh` on `PATH`. Terminals and agents find it first on `PATH`
  as well. Every copy shares gh's configuration and stored login.

To bump `gh`:

1. Set `PINNED_SUPPORT_TOOL_VERSIONS.gh` to the latest `cli/cli` release.
2. Download the four `gh_<version>_{macOS,linux}_{arm64,amd64}` archives and
   check them against the release's `gh_<version>_checksums.txt`.
3. Record each archive's size and SHA-256 and each `bin/gh`'s size and
   SHA-256 in the `ghArtifact(...)` entries. The macOS binary is signed and
   notarized by GitHub, so it is pinned unmodified.
4. Run
   `RUN_LIVE_TOOLCHAIN_ARTIFACTS=1 bun scripts/verify-toolchain-artifacts.ts --tool=gh`.

2.107.0 (2026-12-11): all four archives match `gh_2.107.0_checksums.txt` and
the live verifier passes. Signed out, with a throwaway `GH_CONFIG_DIR`, it
prints `gh version 2.107.0`, `auth status` exits 1, and every subcommand the
backend runs (`auth token`, `auth setup-git`, `pr view`, `pr create`, `pr
edit`, `pr diff`, `api`, `run view`) still answers `--help`. The release adds
`pr review --attach` and checks credential storage before a token refresh;
the in-app sign-in and PR detection with it need a login (manual-test
checklist).

### Backend-only hosts

A backend that runs without the desktop app (`orkestrator serve`, a server, a
service manager) has no startup step of its own: nothing fetches the pinned
binaries for it, and without one it silently uses whatever `claude`, `codex` or
`opencode` is on `PATH`. Its step is explicit, and it is the desktop's installer
run headlessly, so it has the same guarantees (HTTPS and host allowlists, size
and digest checks, an install lock, an executable probe, activation only after
the whole set verified):

```bash
orkestrator toolchain install            # published CLI
mise run toolchain:install               # from a checkout, no build needed
mise run toolchain:install --dry-run     # show what would be fetched
orkestrator toolchain install --data-dir /srv/orkestrator --tool claude --tool codex
```

Both run the same code: `packages/toolchain/src/install.ts`, driven by
`packages/cli/src/client/commands/toolchain.ts`. After an upgrade, re-run it on
every backend-only host, then restart the service.

- **What is installed** follows the data directory's own configuration — the
  `enabledAgentPlatforms` in `config.json`, read by the same
  `loadAgentPlatformSelection` the desktop uses — so a host that enabled two
  platforms does not download five. A directory nobody has configured yet gets
  every pinned tool, and platforms with no binary (Cursor) drop out. `--tool`
  overrides this, and the installed set then becomes *exactly* that list: tools
  left out stop being found after a restart, and the command warns when that
  happens.
- **Where it goes.** The manager activates each verified set in a directory named
  by a digest of its contents, so a running build keeps the layout it started
  with. The command then points `<data-dir>/toolchains/bin/current` at it, and a
  backend uses that as its default `--toolchain-bin-dir` when it exists (falling
  back to the plain `toolchains/bin` a hand-filled directory uses).
  `ORKESTRATOR_TOOLCHAIN_BIN` or `--toolchain-bin-dir` still win, and
  `orkestrator toolchain install --output id` prints the path.
- **It is idempotent and self-repairing.** Verified installs are reused (a repeat
  run takes about two seconds), and a binary that no longer matches its digest is
  fetched again.
- **A running backend does not notice.** The default is chosen at startup, so
  restart after installing. The repair a backend runs itself (**Install** or
  **Repair agent tools** in Settings, `host.toolchain.repair`) needs no restart
  ([host-updates.md](../architecture/host-updates.md#when-a-new-set-of-tools-takes-effect)).
- **A service runs it for you.** A backend installed with `orkestrator service
  install` runs it before every start of a release, and its self-update runs the
  new release's installer before it restarts. Any other backend-only host does
  not update its toolchain on its own. A release that changes a pin needs the
  command run again: wire it into the host's deploy or service-start step
  (`ExecStartPre=` under systemd works). Remote clients can also repair the
  pinned set with `host.toolchain.repair`
  ([host-updates.md](../architecture/host-updates.md)).
- **The managed `claude` does not update itself.** Host processes running it get
  `CLAUDE_PINNED_RUNTIME_ENV` (`DISABLE_AUTOUPDATER=1`, with
  `FORCE_AUTOUPDATE_PLUGINS=1` so the user's plugins still update). A `claude` on
  PATH is left alone. The container image sets the same two variables
  (`docker/Dockerfile`), so container Claude stays on `CLAUDE_CLI_VERSION`.

#### Bridges a backend-only host installs on demand

The published package ships every bridge, but not every bridge's SDK. Claude,
Codex and ACP (Grok) are bundled complete. Cursor's SDK loads code-split chunks
at runtime and carries a per-platform native package, and Pi's closure is about
175 MB, so the package ships those two bridges' own bundles plus a pinned
manifest, lockfile and any repository patch under
`resources/<bridge>/runtime/` (`packages/cli/scripts/bridges.ts`).

The first time a Cursor or Pi bridge starts — a session, a model-catalogue
probe (which a backend runs at startup for every enabled platform), Cursor
sign-in — the backend runs `bun install --frozen-lockfile` into
`<data-dir>/bridge-runtimes/<bridge>/<digest>/`
(`apps/backend/src/core/bridge-runtime-install.ts`). That needs the npm registry
(or bun's cache) once per release; the digest covers the bundle and its inputs,
so an upgrade installs beside the previous runtime and then removes it. A
failed install fails that start with `Could not install Cursor support: …`.

The committed inputs live in `packages/cli/bridge-runtimes/<bridge>/`.
Regenerate them after changing an on-demand bridge's SDK pin or a patch that
targets its closure, and commit the result:

```bash
bun packages/cli/scripts/lock-bridge-runtimes.ts
```

`packages/cli/tests/cli.test.ts` fails when they drift from the bridge's
`package.json` or the root `patchedDependencies`, and `mise run smoke:cli`
installs them from the registry before a publish.

### Container environments

`docker/Dockerfile` has one exact build argument per pinned agent binary —
`CLAUDE_CLI_VERSION`, `CODEX_CLI_VERSION`, `OPENCODE2_CLI_VERSION`,
`GROK_BUILD_VERSION`, and `PI_CLI_VERSION`. It installs:

- `@anthropic-ai/claude-code@${CLAUDE_CLI_VERSION}`
- `@openai/codex@${CODEX_CLI_VERSION}`
- OpenCode 2.x (root-owned `/opt/opencode/bin/opencode2`, reached as
  `/home/node/.opencode/bin/opencode2`, `OPENCODE2_CLI_PATH`; a terminal's
  `opencode` is the wrapper `docker/opencode-cli.sh` around it), Grok Build
  and Pi as pinned archives, each verified against a
  literal SHA-256 in the same `RUN` block. Those digests are a **second,
  independent** set from the manifest's — the image does not read the manifest —
  so a version bumped in only one place fails the build rather than shipping an
  unverified binary.

The image also builds and installs every bridge tree: `claude-bridge`,
`codex-bridge`, `acp-bridge`, `pi-bridge`, and `cursor-bridge`. The Claude
bridge vendors only the main `claude-agent-sdk` package, never its platform
packages (`claude-agent-sdk-linux-<arch>` and its `-musl` variant); the Docker
build still removes any it finds and the final stage checks none is left. The
image therefore has one Claude Code binary, the pinned CLI at `CLAUDE_CLI_PATH`: the
SDK looks for its own binary only when `pathToClaudeCodeExecutable` is unset,
and the bridge always sets it from that variable. A container bridge started
without `CLAUDE_CLI_PATH` fails with the SDK's `Native CLI binary for
linux-<arch> not found` error rather than running an unpinned engine. The
saving (about 340 MB unpacked per architecture) and its qualification are in
[container-qualification.md](container-qualification.md#claude-bridge-without-the-sdks-platform-binary-2026-11-15).
The Pi and Cursor SDK bridges vendor their own SDKs the same way (keeping
their platform packages), for the reasons in their sections below. Container bridge startup uses the commands on the image's
`PATH`; the Codex bridge records the selected command in `CODEX_PATH`.

A bridge that builds must also be listed in the root `package.json`'s
`build.extraResources`, or it works in containers and fails only when a user
selects it in a packaged desktop build.
`tests/unit/bridge-packaging.test.ts` enumerates them.

### Developer download scripts

`scripts/download-agent.ts` downloads the current host's artifact into
`binaries/`, verifies it against the manifest's pinned digests, makes it
executable, probes `--version`, and ad-hoc signs it on macOS. It covers all
five CLI-backed agents and handles every artifact shape they ship: a plain tar entry, a
zip entry, a bare `raw` binary, a single gzip-compressed binary (`gz`), a
bundle whose whole tree is kept intact, and Codex's companion helper.

```bash
mise run download:claude    # or download:codex | :opencode (fetches opencode2) | :grok | :pi
mise run download:agent grok --dir /tmp/probe
```

There is **no version literal to update here.** The manifest is the only input,
so a bump changes nothing in this file. This replaced three hand-written shell
scripts that each re-derived the manifest's URL, version and platform mapping in
bash — a duplication that needed its own drift tests, covered only three of the
agents, and installed whatever the URL returned without checking a digest.

## Shared binary upgrade procedure

Use this procedure for every CLI bump, then follow the provider-specific steps
below.

1. Choose an exact stable version and read its upstream release notes. Confirm
   that all four repository targets are published before changing pins.
2. Change the provider's version in
   `packages/toolchain/src/manifest.ts` and `docker/Dockerfile`.
   The shared downloader reads the manifest and has no version mirror. Codex
   has an additional source of truth described below.
3. Refresh all four artifact records with the live verifier:

   ```bash
   RUN_LIVE_TOOLCHAIN_ARTIFACTS=1 \
     bun scripts/verify-toolchain-artifacts.ts --emit --tool=<name>
   ```

   `--tool` accepts any manifest name, including `grok`, `pi` and `opencode2`.
   Their artifact records are refreshed by exactly this command.

   Paste the emitted archive and executable sizes and SHA-256 values into the
   matching platform/architecture entries in
   `packages/toolchain/src/manifest.ts`. Do not copy the previous
   version's hashes and do not verify only the development machine's target.
   During iteration, `--platform=darwin|linux` and `--arch=arm64|x64` can narrow
   the download.
4. Assert the completed manifest against fresh upstream downloads:

   ```bash
   RUN_LIVE_TOOLCHAIN_ARTIFACTS=1 \
     bun scripts/verify-toolchain-artifacts.ts --tool=<name>
   ```

5. Exercise the current-host downloader, which verifies the bytes it fetches
   against the records you just pasted:

   ```bash
   mise run download:<claude|codex|opencode|grok|pi>
   ```

6. Build the container after the provider-specific checks:

   ```bash
   mise run docker:build
   ```

7. [Re-trace preserved provider state](#re-trace-preserved-provider-state) for
   the new version.

The live verifier downloads large artifacts and requires network access. The
ordinary unit tests validate manifest structure and downloader behavior without
trusting the network.

## Re-qualify live features after a bump

Decided by the user on 2026-11-14 (to-do
[0031](../todo/cross-cutting/0031-live-provider-and-platform-qualification.md)
task 6 and to-do
[0014](../todo/cli-and-slash-commands/0014-cli-qualification.md) task 7).
There is no blanket re-run of every qualified live spec on a bump:

1. Re-run only the **bumped engine's** opt-in live specs. Other engines'
   specs are not re-run because one provider's pin moved.
2. Re-qualify a feature only when the new version's changelog touches that
   feature's surface (its SDK or CLI calls, events, flags or routes). Record
   the re-run, or why the changelog does not touch it, beside the feature's
   qualification record.
3. **Slash commands are the one mandatory re-qualification** for every
   provider whose pin moved, including the CLI `live-session` scenario for
   that provider
   (`mise run test:cli:scenarios -- --scenario live-session --provider <name>`;
   see [cli-testing.md](cli-testing.md)). The slash-command steps are at the
   end of this runbook.

A run that needs a real login or billed turns is a manual-test checklist item
naming the bump, never a step an agent skips silently.

## Replay recorded provider traffic

Every Claude, Cursor, Pi and Grok bump, and every change to one of those
bridges' engine boundaries, replays that bridge's provider-traffic corpus
([`tests/conformance/provider-replay/`](../../tests/conformance/provider-replay/README.md)):
recorded and synthetic provider frames fed through the bridge's production
ingestion path, compared with committed expectations of the transcript rows,
pending interactions, activity, completion and drift they produce. It runs in
every bridge's default test group, so `mise run test` fails on a change; run
one bridge's corpus directly while working:

```bash
cd bridges/<name>-bridge && bun test src/conformance-provider-replay.test.ts \
  --preload ../../tests/setup-node.ts
```

(Pi also needs `--preload ./src/testing/test-isolation.ts`.) A changed
expectation, or a new kind under `drift`, is an adapter decision: read the
diff and fix the adapter or accept the new shape on purpose before
regenerating with `ORKESTRATOR_PROVIDER_REPLAY_UPDATE=1`. The corpus cannot
show that a new release still emits the old traffic, so it does not replace
the live checks above; when a bump does change a scenario's traffic, record
a fresh fixture for it with the bridge's recorder and keep the old one only
while the old version is still supported. Codex's equivalent is step 7 of
[How to upgrade Codex](#how-to-upgrade-codex).

## Re-trace preserved provider state

A preserving container rebuild keeps `/workspace` and only the provider paths
listed in `PROVIDER_STATE_LAYOUT`
(`apps/backend/src/core/containers/state-layout.ts`). Everything else in a
provider home is dropped with the old runtime. An upgrade that moves session
state to a new file or database makes a rebuild lose it, and no ordinary test
notices. So every agent bump re-checks the layout against the new version.

`apps/backend/tests/container-state-layout.test.ts` enforces that this step
happened: it fails until `PROVIDER_STATE_TRACED_VERSIONS` names every CLI pin
in the manifest and the `@cursor/sdk` pin. It cannot check the trace itself.
Update the traced version only after doing the steps below.

1. List what the new version reads and writes in its home. This needs no
   Docker and no sign-in. `mise run download:<tool>` puts the binary under the
   app's toolchain directory (`~/Library/Application
   Support/orkestrator-v2/toolchains/<tool>/<version>/` on macOS). Its path
   strings match the Linux build's. Diff the result against the previous
   version beside it.

   | Provider | Where to look | What must still hold |
   | --- | --- | --- |
   | Claude | The "Application data" table in the Claude Code docs (`claude-directory`); `strings` on the binary for the directory names (from 2.1.339 the binary is compiled ahead of time: literal names are still found, code paths are not) | Transcripts are under `~/.claude/projects` and rewind snapshots under `~/.claude/file-history`. Anything new the docs list as needed for "resume, continue, and rewind" must be preserved |
   | Codex | `strings "$BIN" \| grep -E '_[0-9]+\.sqlite\|session_index\|archived_sessions\|CODEX_SQLITE_HOME'` | Rollouts are under `sessions/` and `archived_sessions/`. `CODEX_SQLITE_HOME` is still honoured, and every runtime database it relocates matches the `.codex/*.sqlite*` selection in `replacementCopyPlan`. Note any new versioned database name; `thread_history_1` and `goals_1` are examples |
   | OpenCode | `strings "$BIN" \| grep -E 'OPENCODE_DB\|opencode\.db\|snapshot'` on the `opencode2` binary | `OPENCODE_DB` is still a full database path (`OPENCODE2_DB_PATH`), sessions live only in that database, and `snapshot/` is still revert history rather than session state. (The 1.x seeded-data qualifier was retired with 1.x: `git show 5f4e27b1c:scripts/qualify-opencode-seeded-data.sh`.) |
   | Pi | The pinned bundle's own docs: `sessions.md` and `environment-variables.md` under its `docs` directory | Sessions default to `~/.pi/agent/sessions`. The bridge passes `PI_SESSION_DIR` to `SessionManager` itself |
   | Cursor | `JsonlLocalAgentStore` and `getDefaultSdkStateRoot` in the bundled SDK | The store writes only under the root `cursor-bridge/src/sdk-runtime.ts` passes it, which sits under `CURSOR_BRIDGE_STATE_DIR` |
   | Grok | The help docs the CLI writes to `~/.grok/docs/user-guide` (`17-sessions.md` "Storage Layout" and "Session Storage Details"), and `strings` for `GROK_HOME` and the file names; 1.0.88 writes no `CHANGELOG.md` there, so diff the guide against the previous binary's embedded copy | `session/load` needs only `~/.grok/sessions/<cwd>/<id>/` (`updates.jsonl` is authoritative). `active_sessions.json` lists live processes only and `worktrees.db` tracks only Grok's own worktrees |

2. Classify every location the new version writes as one of:
   - **Preserve**: needed to resume, rewind or fork a session, or a bridge
     journal or map without which the host's session id cannot be resolved.
   - **Accept losing**: visible to the user but not needed to resume. Name it
     in the provider's `PROVIDER_PRESERVATION` limitation text, which the
     rebuild preview shows. A provider with any such path is `partial`.
   - **Drop**: credentials, configuration, caches, logs, process registries,
     and anything the entrypoint re-seeds from the host on every start.
3. If a preserved path moved or a new one appeared, change these together:
   - the `PROVIDER_STATE_LAYOUT` entry, plus any relocation variable
     (`persistentStateExports`);
   - the legacy-migration selection in `replacementCopyPlan`;
   - the provider's row in the "Provider state" table in
     [container-lifecycle.md](../architecture/container-lifecycle.md);
   - a populate line and expectation in the C14 live test
     (`apps/backend/tests/container-live-replacement.test.ts`).

   Never mount a whole provider home, and never symlink a state path; see the
   [design constraints](../architecture/container-lifecycle.md#design-constraints).
4. Set the provider's entry in `PROVIDER_STATE_TRACED_VERSIONS` to the new
   version and update the "Traced against" line under "Provider state".

## Re-check OAuth refresh-token rotation

Containers get Claude, Codex, Grok, OpenCode and Pi logins access-only, because a copy
that refreshed with the host's refresh token would spend it and sign the host
out (`packages/protocol/src/login-snapshots.ts`). OpenCode and Pi hold one
login per model provider, and `NON_ROTATING_OAUTH_PROVIDERS` there lists the
OAuth providers whose refresh token is reused rather than rotated, so a
container may keep it whole. `REFRESH_ONLY_OAUTH_FIELDS` there lists the
fields an access-only copy drops along with the refresh token because they
serve only to refresh (Google AI Ultra's DPoP key pair and nonce, `dpopKey`
and `dpopNonce`, at the top level for Pi and under `metadata` for OpenCode).
`restrict_imported_login` in `docker/entrypoint.sh` repeats both lists (a unit
test keeps them equal).
On every OpenCode or Pi bump, re-read each OAuth provider's refresh function:

- Pi: `dist/auth/oauth/*.js` in `@earendil-works/pi-ai`. A provider whose
  refresh returns the token it was given (`refresh: refreshToken`) is
  non-rotating; one that stores the response's `refresh_token` rotates.
- OpenCode 1.x: the built-in auth plugins under `packages/opencode/src/plugin/`
  at the release tag (`openai/codex.ts`, `github-copilot/copilot.ts`, `xai.ts`),
  any new plugin `internalPlugins` loads, and the npm auth plugins pinned in
  the `package.json` of OpenCode's `packages/opencode/` (`opencode-gitlab-auth`,
  `opencode-poe-auth`).
- OpenCode 2.x: the provider plugins under `packages/core/src/plugin/provider/`
  at the release tag. A container's 2.x server is handed the same restricted
  1.x entries (`openCode2ContainerCredentialPayload`), so one list serves both.

A new rotating provider needs no change (anything unlisted is access-only). A
new non-rotating one, such as a token exchange like Copilot's, needs adding to
both lists, or its container copy signs out when its short access token
expires. A refresh token bound to a key stored beside it (DPoP, as Google AI
Ultra does) stays access-only even when it is reused: listing it would ship
the private key into containers. Name the key's field in
`REFRESH_ONLY_OAUTH_FIELDS` and the entrypoint's `refreshOnly` instead. Also check that `expires` is still in milliseconds and the refresh
window (Pi and OpenCode 2.x refresh five minutes early, OpenCode 1.x's xAI
two) still fits inside `PROVIDER_AUTH_MIN_VALIDITY_MS`.

Last checked 2026-11-11 (to-do 0018 (retired) task 8) against Pi 1.5.0 (`pi-ai` 1.5.0),
OpenCode 1.19.5 and OpenCode 2.2.6, by diffing against the versions the list
was first made from (Pi 1.2.0, OpenCode 1.19.0):

- Pi: the same nine OAuth providers in 1.2.0 and 1.5.0 (Anthropic, OpenAI
  `openai` and `openai-codex`, GitHub Copilot, OpenRouter, Kimi, Meta, xAI,
  Radius). The refresh code changed only in URL validation of device-code and
  discovery responses. Copilot keeps its GitHub token (`refresh:
  refreshToken`), Meta re-mints from its identity token, OpenRouter stores an
  empty `refresh` that never expires; every other one stores the response's
  `refresh_token` (xAI keeps the old one only when the response omits it).
  Rechecked 2026-11-17 against Pi 1.5.2 (`pi-ai` 1.5.2): `dist/auth/` is
  unchanged from 1.5.0 except `oauth/load.js`, which now resolves the flow
  module against its own URL (bundling only); the same nine providers, no
  refresh, `expires` or refresh-window change. 1.5.1 made Pi lock the
  resolved `auth.json` (symlinked aliases share one lock) and wait for a
  refresh in progress to be saved before exit; neither moves a provider.
- OpenCode 1.19.0 to 1.19.5: no change under `src/plugin/`, and the same
  `opencode-gitlab-auth` 2.1.0 and `opencode-poe-auth` 0.0.1. GitLab stores
  the new refresh token on every refresh, so it rotates. Poe's OAuth login
  stores its API key as both `access` and `refresh` and never refreshes, so
  blanking `refresh` changes nothing. The built-in Snowflake Cortex plugin
  stores the response's refresh token and keeps the old one only when the
  response omits it, so it is treated as rotating.
- OpenCode 2.2.6: GitHub Copilot still stores `refresh: access` with
  `expires` 0 and registers no refresh; OpenAI, ChatGPT, GitLab and
  OpenCode's own login store the response's refresh token, and xAI and
  Snowflake Cortex keep the old one only when the response omits it. Poe now
  stores an empty `refresh`. It refreshes a login with five minutes or less
  left (`integration.ts` in OpenCode's `packages/core/src/`).
  Rechecked 2026-11-17 against OpenCode 2.3.0 (2.2.7 included), by
  comparing the tags' blobs under `packages/core/src/plugin/provider/` and
  `integration.ts`: no provider plugin added or removed (the new
  `opencode-watches.ts` is Console watches, not a login). Copilot still
  stores `refresh: access` with `expires` 0 and registers no refresh (it now
  reads the account's API endpoint with that token on each model refresh);
  GitLab still rotates (it now joins concurrent refreshes of one token);
  OpenAI, ChatGPT and OpenCode's own login store the response's refresh
  token; Snowflake Cortex and xAI keep the old one only when it is omitted;
  Poe's `refresh` is still empty. The five-minute window moved into
  `Credential.expiring` (`expires !== 0 && expires <= now + 5 min`), still in
  milliseconds. No change to either list. Rechecked 2026-11-18 against
  OpenCode 2.3.1 the same way: `integration.ts` and `credential.ts` are
  unchanged; the one new provider plugin, `opencode-artifacts.ts`, syncs
  Console artifacts (behind the `artifacts` flag, which Orkestrator keeps
  off) and stores no login; ChatGPT, OpenAI and the credential settings now
  read the stored credential without resolving it (`storedCredential`), so
  classifying a login no longer refreshes it, and nothing a refresh stores
  changed.

No provider moved between the two lists, so `NON_ROTATING_OAUTH_PROVIDERS`
was left as it was.

Rechecked 2026-12-11 for the Pi 1.9.1 and OpenCode 2.5.1 bump (all without a
login, by reading the published code):

- **Pi 1.9.1** (`pi-ai` 1.9.1, diffed against 1.8.0): `dist/auth/` changed
  only in `helpers.js` and `types.d.ts` (a `signedInLabel` display string) and
  `oauth/load.js` (a loader for the new provider). The one new provider is
  `google-ai-ultra` (`oauth/google-ai-ultra.js`), so there are ten. Its
  refresh returns the stored refresh token unchanged, which by the rule above
  is non-rotating, but Google binds that token to a DPoP key pair the login
  stores beside it (`dpopKey`, private `d` included, plus `dpopNonce`), and a
  refresh also needs `oauth2.googleapis.com`. As the user decided, it stays
  access-only and its container copy loses the key and the nonce
  (`REFRESH_ONLY_OAUTH_FIELDS`). Model calls send the access token alone, so
  a container keeps working for the access token's hour; when it nears expiry
  Pi's refresh fails with "sign in again" (no key), and the host's next push
  replaces it. The other nine providers' files are byte-identical. `expires`
  is still milliseconds and the refresh window still five minutes
  (`DEFAULT_OAUTH_MINIMUM_VALIDITY_MS` in `auth/resolve.js`).
- **OpenCode 2.5.1** (`packages/core/src/plugin/provider/`, `integration.ts`
  and `credential.ts`, diffed against 2.4.4): `credential.ts` is identical
  (`Credential.expiring` is still five minutes, milliseconds). GitHub Copilot
  still stores `refresh: access` with `expires` 0; ChatGPT, OpenAI, GitLab and
  OpenCode's own login store the response's refresh token; xAI and Snowflake
  Cortex keep the old one only when the response omits it; Poe's `refresh` is
  still empty. The new LiteLLM login (`litellm.ts`, behind the `litellm`
  flag, which Orkestrator keeps off) stores the response's refresh token, so
  it rotates. Google AI plan (`google-ai-plan.ts`, existing behind a flag at
  2.4.4 and on in releases since 2.5.0) keeps the old refresh token when the
  response omits one and stores its DPoP key pair and nonce under
  `metadata`; it stays access-only like Pi's. That key never reached a
  container even before this check: the `auth.json` hand-off
  (`legacyLoginFromOpenCode2`) and the container's 2.x credential
  (`openCode2CredentialFromLegacy`) keep only an OAuth login's account
  fields, and the access-only restriction now strips the key as well.
  `integration.ts` now finds a credential's refresh through a shared sign-in
  when its own method has none, which moves no provider.

Again no provider moved between the lists; `NON_ROTATING_OAUTH_PROVIDERS`
is unchanged and `REFRESH_ONLY_OAUTH_FIELDS` was added.

On every Claude Code bump, run `bun scripts/claude-host-refresh-trigger-probe.ts
--claude <pinned binary>`, ideally inside a network namespace with only
loopback (`unshare -rn sh -c 'ip link set lo up && bun …'`). It gives the
pinned CLI fake logins in a temporary `CLAUDE_CONFIG_DIR` and `HOME`, runs the
exact command `refreshHostClaudeLogin` runs (`CLAUDE_HOST_REFRESH_ARGS`)
through a proxy that records and refuses every connection, and checks the nine
cases the keeper relies on: a refreshable login inside its last five minutes,
or expired, contacts the token host before any API request; one with two
hours left does not unless the API answers 401; an access-only login never
does; with the API answering, the run sends a `POST /v1/messages` carrying the
fake login's access token and exits 1; and the credential file is never
rewritten. A run that could not start or died on a signal counts as a
mismatch, and an unknown or empty `--cases` selection is refused before
anything runs. It exits non-zero on any mismatch, which means
`refreshHostClaudeLogin` and `TOKEN_REPLACEMENT_LEAD_MS` need re-reading.
All nine cases matched on 2.1.314, 2.1.319 and 2.1.326 (the last on
2026-11-17, under `unshare -rn`; see "Last verified" under Claude).

On every Codex bump, run `bun scripts/codex-access-only-auth-probe.ts --codex
<pinned binary>`. It hands the pinned Codex the access-only `auth.json` a
coordinator home or container receives, built from a synthetic login against
a local server, and reports every refresh attempt. On 0.164.0, 0.166.0, 0.167.0, 0.169.0
and 0.177.1 (2026-12-11) alike: no refresh for an access token more than five minutes from its `exp`,
whatever `last_refresh` says; inside those five minutes a few attempts (four
in the probe's run) and after a 401 one, each with the blank refresh token,
each failing and leaving the file untouched. (0.177.1's `codex exec` then
stops at "workspace routing discovery failed" against the probe's server; the
refresh counts and the untouched file are what the probe checks.) A
change there (a refresh before the window, or a rewritten file) needs
`restrictCodexAuthSnapshot` and `TOKEN_REPLACEMENT_LEAD_MS` re-read.

## Re-check capacity retries

Each provider's retry rests on facts read from its pinned release
([1010](../todo/agent-engines/1010-model-capacity-backoff-retry.md)). None of
them breaks a build when it changes, so check them on a bump:

- **Codex:** `CodexErrorInfo` for a new capacity code, and the two messages in
  `sessions/capacity-retry.ts` (0.169.0: messages unchanged; its one new
  code, `inferenceHookDenied`, is a terminal refusal, not capacity. 0.177.1:
  `CodexErrorInfo` byte-identical to 0.173.0, both messages in the binary
  word for word).
- **Claude:** `CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS` and `..._MAX_DELAY_MS`
  still apply to overloads only and accept the values in `runtime-env.ts`
  (still so at 2.1.326, which adds an optional total-wait cap for the main
  loop, `CLAUDE_CODE_OVERLOADED_RETRY_MAX_WAIT_MS`; unset, nothing changes,
  and the bridge does not set it). Since 2.1.339 the CLI is compiled ahead of
  time and its code can no longer be read, so this cannot be re-proved from
  the binary. Instead check that all three names are still in the binary
  (`strings "$BIN" | grep -c CLAUDE_CODE_OVERLOADED_RETRY_`) and still in the
  environment-variable reference (`code.claude.com/docs/en/env-vars.md`) with
  overload-only wording, and read the changelog for a change to them. At
  2.1.341 all three names are in the binary; that they apply to overloads
  only now rests on the reference and the changelog, not the code.
- **OpenCode:** nothing to check since 1.x was retired: OpenCode 2.x has no
  Orkestrator capacity retry (`isOpenCodeCapacityError` went with the 1.x
  provider), so OpenCode's own retries are the only ones. 2.3.0 retries an
  exhausted request rate limit (a transient 429) instead of ending the turn
  on it (anomalyco/opencode#59816).
- **Grok:** the two overload sentences in `acp-prompt.ts` (1.0.88: both
  still in the binary word for word, as are the `PermissionRejected` and
  `PermissionCancelled` cancellation categories).
- **Cursor:** whether the SDK now names a capacity error (task 4 is waiting on
  this).

## Re-check coordinator tier decisions

Some coordinator tiers rest on facts read from one pinned version
([coordinator-read-only-decisions.md](../architecture/coordinator-read-only-decisions.md)).
None of them breaks a build when it changes, so check them on a bump:

- **Claude (Assumptions):** the pinned CLI keeps its Windows sandbox behind a
  vendor feature flag that is off by default (`tengu_nankeen_kestrel` in the
  2.1.309 binary). Search the new binary for that flag name. If it is gone or
  on by default, Windows Claude coordinators may now get the sandbox
  (`unavailable` already asks for it); the tier stays `provider-configured`
  until the Windows live run on the manual-test checklist passes. At 2.1.326
  the flag is still read with default `false` (and the
  `CLAUDE_CODE_NANKEEN_KESTREL` override), unchanged from 2.1.319. From
  2.1.339 the binary is compiled ahead of time: the flag's name and the
  override are still found by `strings` (both are in 2.1.341), but its
  default can no longer be read. So the check is now: the name still
  present, the changelog silent on a Windows sandbox, and the Windows live run
  on the manual-test checklist. A default that turned on cannot be detected
  from the binary and would show only in that run.
- **Claude (read boundary):** run
  `bridges/claude-bridge/src/conformance-coordinator-read-boundary-live.test.ts`
  on macOS and on Linux with bubblewrap (it runs the pinned CLI against a
  scripted model, no provider turn). If an allowed path is now refused, or the
  CLI writes a conversation file somewhere new under the data directory, extend
  the boundary's allowances and the fixture together
  ([coordinator.md](../architecture/coordinator.md#provider-qualification)).
- **Codex (D9):** if `live-network-lock.test.ts` fails, or a coordinator's
  first turn is refused by `assertHostedNetworkLock`, fix the lock first, then
  decide whether a `NativeAgentReadiness` state is now worth adding.
- **Codex (D4):** when the live coordinator suite runs on the new version,
  check the `async` and `family` summaries for a Codex coordinator running
  `sleep`; if one does, add an argv0 deny to the coordinator permission profile.
- **Cursor (D6):** read `LocalAgentOptions` in the new `@cursor/sdk` typings
  for an approval or tool-call callback. If one exists, Cursor's
  `provider-configured` tier can be reconsidered (a conformance test change
  and a live run).
- **Grok (D8):** if `grok --help` documents a fetch-only switch, or a way to
  remove the hosted search's `open_page` actions, run the `no-open-page` and
  `flag-search` variants of `scripts/coordinator-probes/grok-web-tools-probe.mjs`
  signed in (billed turns). Only if it shows search without fetch can Grok
  coordinators get web search. The `data-dir-reads` variant answers whether
  Grok's own reading tools ask permission
  ([7401](../todo/coordinator-and-multi-review/7401-grok-coordinator-data-dir-reads.md)).
  At 1.0.88 `--help` still lists only `--disable-web-search` ("Disable web
  search and web fetch tools"), so the probes were not run. The bundled
  config reference still documents `GROK_WEB_FETCH` / `features.web_fetch`
  (default off) for the separate `web_fetch` tool only; nothing removes the
  hosted search's `open_page`.

## Claude

### Where the SDK is used

`bridges/claude-bridge/package.json` exact-pins both Claude dependencies:

- `@anthropic-ai/claude-agent-sdk` is the runtime integration.
- `@anthropic-ai/sdk` is imported only for `ImageBlockParam`, `TextBlockParam`,
  and `ContentBlockParam` message types.

The published `orkestrator` CLI (`packages/cli`) has no Agent SDK pin of its
own. Its build (`packages/cli/scripts/build.ts`) inlines the SDK the bridge
workspace has installed into `resources/claude-bridge/dist/index.js`, so a bump
of the bridge's pin is the whole bump for the CLI too, and installing the
package never pulls the SDK's platform packages (see
[the next section](#the-sdks-own-claude-binary-is-not-vendored)). The bundle
cannot read the SDK's `package.json` at runtime, so the build defines its
`version` and `claudeCodeVersion` as `__CLAUDE_AGENT_SDK_MANIFEST__`, which
`readClaudeSdkManifest` in `services/session-manager-interactions.ts` prefers
over resolving the installed SDK. `packages/cli/tests/claude-bridge-bundle.test.ts`
fails if the SDK comes back as a dependency or into
`packages/cli/release-runtime/bun.lock`, and runs the built bundle, from a
directory with no `node_modules`, against a fake `claude` to check that the
inlined SDK reports its version and spawns only the executable it is given.

`bridges/claude-bridge/src/services/session-manager.ts` is only a barrel. The
compatibility surface is `services/session-manager-prompt-handlers/*` (one
handler per SDK frame type), `services/session-manager-messages.ts`, the
task-frame readers (`services/session-manager-task-records.ts`,
`services/background-task-workflow.ts`), the SDK-facing types in `types/index.ts`, `services/session-manager-prompt-launch.ts`
(where `query()` is called) and `sdk-compatibility.test.ts`. Together they use the Agent SDK's `query()` async iterator, session lifecycle
helpers, supported models and agents, file rewind, background-task controls,
partial messages, structured output, checkpoints, permission/input callbacks,
settings, plugins, MCP configuration, and SDK message unions. It passes
`CLAUDE_CLI_PATH` as `pathToClaudeCodeExecutable`, so the exact managed CLI—not
the SDK's fallback executable—is used in packaged local environments. The same
CLI is used for session-title generation.

`bridges/claude-bridge/scripts/vendor.ts` copies the main Agent SDK package,
dereferenced, into `dist/node_modules`. The bridge build keeps the Agent SDK
external and runs this vendor step, so successful TypeScript compilation alone
does not prove the distributable bridge is complete.

#### The SDK's own Claude binary is not vendored

The vendor step leaves out the SDK's platform packages
(`@anthropic-ai/claude-agent-sdk-<os>-<arch>`), each of which holds a whole
Claude Code binary, because nothing that runs `dist/` uses them. The SDK looks
for its own binary only when `pathToClaudeCodeExecutable` is unset, and every
host path sets it: both backend launches of a host bridge (`startLocalServerAttempt` in
`apps/backend/src/core/commands/servers.ts` and the model-catalogue refresh in
`host-model-catalog/refresh.ts`) set `CLAUDE_CLI_PATH` from
`resolveClaudeBinary`, which returns the managed toolchain binary or, outside
agent-test profiles, the bare name `claude` (never empty), and every SDK call
in the bridge passes it through `claudeExecutableOptions()`. A bare `claude`
that is not on `PATH` fails with the SDK's "Claude Code executable not found"
error; the SDK does not fall back to its own copy when given a path. Live probes
that want the SDK's binary (`bundledCli()` in
`claude-provider-sandbox.live-probe.ts`, and probes run without
`CLAUDE_CLI_PATH`) run from `src/` against the workspace `node_modules`, which
keeps the platform package. The root `package.json`'s `build.extraResources`
also excludes `dist/node_modules/@anthropic-ai/claude-agent-sdk-*`, so a stale
`dist/` cannot ship one. `bridges/claude-bridge/src/vendor.test.ts` and
`tests/unit/bridge-packaging.test.ts` guard both halves.

Measured on 2026-11-16 (to-do 8050, retired) with a local unsigned macOS arm64
`electron-builder --mac --dir` package: the packaged `claude-bridge` resource
went from 329 MB to 8.8 MB and the app from 1,024,004 KB to 696,248 KB, about
320 MiB (31%) less. The binary alone is 321,995,200 bytes, about 144 MB
gzip-compressed. A Linux package saves at least the same per platform package.
The packaged SDK still spawned the executable it was given and, with none,
failed with `Native CLI binary for darwin-arm64 not found`. A signed release
and a native turn from it are in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)
(8050 (retired) task 2).

The published CLI drops it too (to-do 8250, retired 2026-11-16), by inlining
the SDK instead of depending on it. Measured on 2026-11-16 at SDK 0.3.319 on
macOS arm64: a CLI install or standalone update no longer downloads the SDK
(5 MB unpacked), the host's platform package (321,995,200 bytes; on Linux
possibly both the glibc and the musl package) or the 103 other lockfile entries the
SDK's peer dependencies brought in; `packages/cli/release-runtime/bun.lock`
went from 145 package entries to 33. The cost is a larger bundle:
`resources/claude-bridge/dist/index.js` grew from 1,171,722 to 2,916,839 bytes
(285,748 to 742,436 bytes gzip-compressed), and the packed tarball is
10.71 MB. `mise run smoke:cli` checks that neither the packed install nor the
frozen release install holds any `@anthropic-ai/claude-agent-sdk*` package.

`bridges/claude-bridge/src/sdk-compatibility.test.ts` loads the real installed
SDK in isolated processes and guards the feature-detected APIs that could
otherwise disappear silently. It also checks the `AskUserQuestion` contract used
under `bypassPermissions`, and that every tool the read-only policy names
(`READ_ONLY_TOOLS`, `WAITING_TOOLS` in `read-only-policy.ts`) is in the SDK's
`BUILTIN_TOOL_NAMES` or `LEGACY_TOOL_NAME_ALIASES`: a rule naming a tool the CLI
no longer has matches nothing.

To recheck the distribution without platform packages, run the focused checks
below from the repository root. The SDK contract is in the slow tier, so a
passing default `mise run test` alone does not exercise it. It copies the real
SDK into an isolated directory, verifies that the supplied fake executable
runs, and verifies that omitting the executable reports the missing platform
binary. It makes no provider request.

```bash
mise run test:logged -- --name address-vendor -- bun test --cwd bridges/claude-bridge ./src/vendor.test.ts --parallel=1 --only-failures
mise run test:logged -- --name address-packaging -- bun test ./tests/unit/bridge-packaging.test.ts ./tests/unit/monorepo-scripts.test.ts ./tests/unit/version-drift.test.ts --parallel=3 --only-failures
mise run test:logged -- --name address-docs -- bun test ./tests/unit/number-claims.test.ts ./tests/unit/todo-index.test.ts ./tests/unit/docs/instruction-links.test.ts ./tests/unit/flaky-tests-index.test.ts --parallel=4 --only-failures
mise run test:logged -- --name address-sdk-no-platform -- bun test --cwd bridges/claude-bridge ./src/sdk-compatibility.test.ts --test-name-pattern 'runs the passed executable without any platform package' --parallel=1 --only-failures
```

All four commands passed on 2026-11-16 against `07769548a`, closing the review's
missing execution evidence for the vendor, packaging, documentation and
no-platform SDK checks. This focused evidence does not qualify a signed or
Linux package or a real packaged Claude turn; those checks remain in 7568.

`CLAUDE_CONTEXT_CATEGORY_IDS` (`session-manager-core.ts`) maps the CLI's
context-usage row ids onto the shared `NATIVE_AGENT_CONTEXT_CATEGORY_IDS`
(`packages/protocol/src/native-agent.ts`). It is a `Record` over the SDK's id
union, so a bump that adds a row id fails the typecheck until it is placed.

### How to upgrade Claude

1. Update the two exact dependencies in
   `bridges/claude-bridge/package.json`. Upgrade the Agent SDK and Anthropic SDK
   independently based on their compatibility requirements; their semver trains
   are not the Claude CLI's semver train.
2. Update both committed lockfiles. The root one is straightforward:

   ```bash
   bun install
   ```

   `bridges/claude-bridge/bun.lock` is the awkward one. Running `bun install`
   inside the package does **not** regenerate it — bun walks up, finds the
   workspace root, and installs there instead, reporting "no changes" while the
   nested file stays on the old version. Since
   `tests/unit/version-drift.test.ts` asserts that every nested lockfile agrees
   with the `package.json` beside it, a bump that skips this fails that test.
   Regenerate it outside the workspace, from a copy with the `workspace:*`
   dependency stripped (bun omits those from a nested lockfile anyway):

   ```bash
   mkdir -p /tmp/cb-lock && cd /tmp/cb-lock
   python3 -c "
   import json
   p = json.load(open('$OLDPWD/bridges/claude-bridge/package.json'))
   p['dependencies'] = {k: v for k, v in p['dependencies'].items()
                        if not v.startswith('workspace:')}
   json.dump(p, open('package.json', 'w'), indent=2)
   "
   bun install --lockfile-only
   cp bun.lock "$OLDPWD/bridges/claude-bridge/bun.lock"
   ```

   Expect a small diff — only the bumped packages and their digests. Confirm
   that the root `bun.lock` and `bridges/claude-bridge/bun.lock` resolve the
   intended Agent SDK, Anthropic SDK, and platform-specific Agent SDK
   packages.
3. Inspect the installed Agent SDK's `package.json` field
   `claudeCodeVersion`. It records the CLI version bundled/tested by that SDK.
   Orkestrator deliberately supplies its own CLI, so this field is a
   compatibility signal rather than the repository's source of truth. If the
   separately chosen CLI differs, test that combination explicitly.
4. Update the CLI in all three mirrors:

   - `PINNED_TOOLCHAIN_VERSIONS.claude` in
     `packages/toolchain/src/manifest.ts`
   - `CLAUDE_CLI_VERSION` in `docker/Dockerfile`

   Nothing else mirrors the CLI version. `scripts/download-agent.ts` reads the
   manifest, so it needs no edit.

5. Refresh and verify the four Claude artifact records using the shared binary
   procedure.
6. Review the compatibility surface above (`session-manager-prompt-handlers/*`,
   `session-manager-messages.ts`, `session-manager-task-records.ts`,
   `background-task-workflow.ts`, `session-manager-prompt-launch.ts` and
   `types/index.ts`) for option, event, and message-union changes. For
   workflows, recheck the `workflow_progress` row shape and that a workflow
   agent's `SubagentStart` still carries the `workflow-subagent` type and its
   row's `agentId`. Recheck `run_id`, compact terminal phase rows, and the
   persisted Workflow launch and notification shapes against the
   [captured loopback fixture](../../bridges/claude-bridge/test-fixtures/workflow-claude-2.1.326.json).
   Pay particular attention to the version-pinned `canUseTool` comment in
   `session-manager-prompt-query.ts` and re-prove that `AskUserQuestion` remains parked
   until the callback resolves. The `routes AskUserQuestion through canUseTool
   under bypassPermissions` case in `sdk-compatibility.test.ts` is that proof —
   it drives the real installed SDK — so move the comment's version only once it
   has passed against the new one, and leave it alone if it has not. Review
   session adoption (`listSessions` options), background task controls,
   checkpoint/rewind behavior, partial messages, structured output, and model
   catalog calls.

   Re-check Ultracode against the new CLI too. It reaches the bridge as the
   `ultracode` reasoning level (`claudeModelReasoningIds()` in
   `packages/protocol/src/claude-model-catalog.ts`), which
   `resolveUltracodeEffort()` turns into `high` effort plus an internal
   `ultracode` flag, and
   `bridges/claude-bridge/src/services/ultracode.ts` owns three CLI rules that
   no type captures: it is a flag-layer setting each turn's query must be
   started with; since 2.1.284 an `applyFlagSettings` effort change without an
   `ultracode` key turns it off; and the runtime truth is `getSettings()`'s
   `applied.ultracode` / `ultracodeRequested` / `ultracodeAvailable`, which the
   SDK does not declare. `sdk-compatibility.test.ts` probes that
   `getSettings` still exists; if `ModelInfo` ever gains an Ultracode flag,
   gate the toggle on it instead of on `xhigh` support.

   Re-check that the SDK still looks for its own platform binary only when
   `pathToClaudeCodeExecutable` is unset. Neither the container image nor the
   desktop app ships an SDK platform package (see
   [Container environments](#container-environments) and
   [The SDK's own Claude binary is not vendored](#the-sdks-own-claude-binary-is-not-vendored)), so an SDK that resolved
   its binary even when given a path would fail every container and packaged
   desktop turn. Re-verified at 0.3.335 (as at 0.3.319 and 0.3.326): the only
   lookup in `sdk.mjs` sits behind `if(!<pathToClaudeCodeExecutable>)` and
   throws `Native CLI binary for <platform>-<arch> not found` when it finds
   nothing.

   Re-decide `mcpServersDelivery` (`claudeExecutableOptions()` in
   `session-manager-core.ts`). Since 0.3.335 the SDK's default is `initialize`
   (the servers go over stdin), which needs Claude Code 2.1.326 or newer: an
   older CLI named through `pathToClaudeCodeExecutable` fails at startup. The
   deprecation warning 0.3.326 printed for an unset option is gone. `argv`
   puts the servers' `env` and `headers`, including the Orkestrator servers'
   bearer tokens, on the CLI's command line. The bridge still states `argv`
   whenever `CLAUDE_CLI_PATH` is set, because `resolveClaudeBinary` can fall
   back to a `claude` on PATH of any version; without `CLAUDE_CLI_PATH` the
   SDK runs its own bundled CLI and its `initialize` default applies. If the
   bridge can tell the managed pin from a PATH fallback, switch it to
   `initialize` and re-run every live check below. The SDK's other delivery
   options (`managedSettingsDelivery`, `pluginDelivery`, and the undeclared
   `settingsDelivery` and `disallowedToolsDelivery`) still default to `argv`.
   `bridges/claude-bridge/src/sdk-compatibility.test.ts` (slow tier, so run
   it by path or through `mise run test:full`) pins both halves against the
   new SDK: it copies the SDK package alone into a temporary tree, as the
   image ships it, and checks that a passed executable is the one spawned and
   that an unset path fails with that error. After the image is built, the
   container Claude turn recorded in
   [container-qualification.md](container-qualification.md#claude-bridge-without-the-sdks-platform-binary-2026-11-15)
   is the end-to-end proof.

   Check whether `SlashCommand` in the new `sdk.d.ts` has gained a marker for
   terminal-only commands (at 0.3.335 it is still
   `{ name, description, argumentHint, aliases?, builtin? }`, and only the
   init frame's `terminal_slash_commands` names them). If it has, read it from
   the probe's rows and delete the per-CLI-version list in
   `bridges/claude-bridge/src/services/claude-terminal-commands.ts`, which
   closes the first-tab gap described under Claude in
   [native-agent-commands.md](../architecture/native-agent-commands.md#provider-notes).

   Re-prove that a compacted conversation still loads back to its first
   prompt. The bridge reads history from before a compaction out of the
   rollout, whose format is undocumented (see
   [Earlier blocks](../architecture/native-transcripts.md#history-pages-and-cursors)).
   This has the real CLI compact twice in the middle of a turn and once
   between turns, against a loopback model with no credentials, and reads the
   result with the bridge's own reader:

   ```bash
   CLAUDE_CLI_PATH=<throwaway dir>/toolchains/claude/<version>/<platform>/claude \
     bun test --cwd bridges/claude-bridge ./src/services/claude-compacted-history.live.test.ts --preload ../../tests/setup-node.ts --parallel=1
   ```

   The CLI must be a throwaway install (`mise run toolchain:install
   --data-dir <throwaway dir> --tool claude`), never the one the production
   app manages: like the live MCP probes below, this one refuses a
   `CLAUDE_CLI_PATH` inside the real data directory (`live-cli-guard.ts`).
   Unset, it runs the SDK's bundled CLI.

   Run `claude-compacted-history.live-probe.ts` directly to see what changed:
   it prints which compactions named a recorded parent, how many of the
   messages they kept are recorded, and what did not load. At 2.1.341 and
   2.1.354 both mid-turn compactions name a parent that is not recorded, and
   everything loads.

   Re-check how the new CLI reports an MCP call it ran as an MCP task (see
   [MCP tasks](../architecture/agent-engines.md#claude-mcp-tasks)). The bridge
   recognises the placeholder `tool_result` by its opening words
   (`MCP_TASK_PLACEHOLDER` in
   `bridges/claude-bridge/src/services/claude-mcp-task-results.ts`, written
   from 2.1.319's backgrounding text) and folds the later
   `<task-notification>` onto the card through the task id. In the new
   binary, find the text that says the call "was moved to the background as
   task" or is "running in the background as task". If the wording changed,
   update the pattern and the synthetic frames in
   `claude-mcp-task-results.test.ts`; if the report gained a
   `<tool-use-id>`, the task-id lookup becomes a fallback and can stay.
   From 2.1.339 the binary is compiled ahead of time, so the code that builds
   the report (`buildMcpTaskNotification` up to 2.1.335) can no longer be
   read; its literal strings still can. Search for the CLI's own placeholder
   pattern: `strings "$BIN" | grep -F 'started server-side task'` prints the
   regular expression the CLI uses to recognise its placeholder, which must
   still name both openings. Whether the report gained a `<tool-use-id>`
   cannot be read any more; only a live MCP task (or a recording) shows it.
   At 2.1.341 the CLI's pattern still names `. It was moved` and
   `, running in the background`, and both full sentences are present.
   At 2.1.335, as at 2.1.326, both openings and the `<tool-use-id>`-less
   report are unchanged. New since 2.1.319: when the server's own note carries
   Artifact content by other authors, the CLI puts an
   `<artifact-content-authored-by-others/>` notice before `MCP tool`, so the
   anchored pattern does not match and that card keeps the placeholder (it
   degrades; nothing throws).

   Re-prove how a running CLI handles MCP updates. The bridge relies on
   `setMcpServers` unloading only servers an earlier call gave it, and on an
   unchanged restatement not reconnecting a server
   (`session-manager-prompt-mcp-sync.ts`). This runs the real CLI in a
   temporary home, with no credentials. Inventory checks make no model call;
   a deterministic loopback model exercises root and background-subagent
   stale-tool denial. The test also runs in the default suite and CI:

   ```bash
   mise run verify:claude:mcp-live
   ```

   It runs the SDK's own platform CLI unless `CLAUDE_CLI_PATH` names another;
   when the managed CLI differs from the SDK's (step 3), run it again with
   `CLAUDE_CLI_PATH` pointing at the managed one, installed into a throwaway
   data directory (`mise run toolchain:install --data-dir <throwaway dir>
   --tool claude`). The live Claude MCP probes refuse a `CLAUDE_CLI_PATH`
   inside the real data directory (`live-cli-guard.ts`), which an agent shell
   started by the app inherits; `ORKESTRATOR_LIVE_ALLOW_REAL_DATA_DIR_CLI=1`
   is the operator's deliberate opt-in. If its `bare` case fails, the
   CLI now unloads launch servers by itself; the restatement is then harmless,
   but update the module's header to say so.

   After a Claude or Codex bump, also run automatic switching's resend across a
   real bridge replacement. It uses the pinned CLIs against scripted provider
   servers, so no turn is billed. If a refusal no longer ends the turn, the CLI
   changed how it retries or words a refused 429:

   ```bash
   mise run verify:accounts:resend-live
   ```

   That suite cannot see the account-ownership stop of 2.1.339 and later: its
   scripted servers never turn the server-side rollout on. Automatic switching
   depends on `--allow-account-switch`, which every bridge resume passes
   (`claude-account-switch.ts`; see
   [agent-accounts.md](../architecture/agent-accounts.md#a-conversation-that-began-on-another-account)).
   Confirm the new CLI still lists it, with a throwaway home and no network:

   ```bash
   T=$(mktemp -d)
   unshare -rn env -i PATH=/usr/bin:/bin HOME="$T" CLAUDE_CONFIG_DIR="$T/.claude" \
     DISABLE_AUTOUPDATER=1 "$BIN" --help | grep -A3 -- '--allow-account-switch'
   ```

   (macOS has no `unshare`; the same command without it makes no request.)
   If it is gone, failover stops on every switched conversation: read the
   changelog for its replacement before bumping, and update
   `CLAUDE_ALLOW_ACCOUNT_SWITCH_ARG`. Also check that the refusal wording
   `classifyClaudeAccountSwitchRefusal` matches is still in the binary
   (`strings "$BIN" | grep -c -e 'This session belongs to another account'
   -e "can't continue on your current sign-in" -e 'keeps conversations for a
   limited time'`); a refusal it no longer recognises shows as a generic
   error. The real refusal needs two real accounts and is on the manual-test
   checklist.

   Re-prove the MCP editor's Claude plugin rules (`enabledPlugins` for the
   `@inline` plugins the bridge passes, the bridge passing an install only
   when its `<name>@<marketplace>` id is `true`, Claude Code's own installed
   copy, `.mcp.json` before the manifest's `mcpServers`, the
   `plugin:<plugin>:<server>` names and the live panel's plugin layer). This
   starts the real CLI six times in a temporary home, with no credentials and
   no prompt:

   ```bash
   mise run verify:claude:plugin-mcp-live
   ```

   A failure means the CLI changed one of the rules recorded under "Claude
   plugins" in `docs/architecture/mcp-management.md`; re-derive it from the
   binary and update `packages/protocol/src/node/claude-plugin-set.ts`.

   Re-prove how an MCP tool's safety hints reach a Claude approval card
   (`claude-mcp-tool-hints.ts`): the call name `canUseTool` reports, the bare
   tool name and annotation keys in `mcpServerStatus()`, and that the status
   read answers while the CLI waits on `canUseTool`. This runs the real CLI in
   a temporary home with a local MCP server and a loopback model, with no
   credentials; every call is denied. It also runs in the slow tier:

   ```bash
   bun test --cwd bridges/claude-bridge ./src/services/claude-mcp-tool-hints.live.test.ts --preload ../../tests/setup-node.ts --parallel=1
   ```

   A failure means the CLI changed how it names MCP calls or reports
   annotations; update the module's header and its matching, never the card.

   Re-prove what a parked spare does and refuses, which is why the bridge does
   not use `prewarm()`: no model call while parked, a `sessionId` kept, a
   `resume` refused, a slow MCP server not connected ahead of the claim. This
   runs the real CLI and bridge in a temporary home, with no credentials and a
   scripted model:

   ```bash
   mise run verify:claude:first-turn-live
   ```

   A failure means that decision in
   `docs/todo/agent-engines/0005-mid-turn-steer-and-interrupt.md` is worth
   reopening, not that the bridge is broken.

   On macOS, and on a Linux host whose bubblewrap can nest the CLI's user
   namespace (elsewhere the check skips with the probe's reason), re-prove
   that the CLI enforces the provider sandbox
   `claudeExecutionSandbox` sets: a command cannot write outside the
   workspace or reach an unlisted host under auto-approve, even when it asks
   to run unsandboxed, and neither raises an approval card. Under `ask`, an
   escape request must raise a Bash approval card: the file is absent while
   pending, acceptance allows the outside write, and decline prevents it.
   This runs the real bridge and CLI in
   a temporary home, with no credentials and a scripted model:

   ```bash
   mise run verify:claude:sandbox-live
   ```

   Its controls also pin what the sandbox proxy does without
   `strictAllowlist` (an unlisted host is granted unseen, or asked about in a
   second card); if one of them starts failing, the CLI changed its network
   model and `claude-execution-sandbox.ts` needs another look. What differs
   between the two systems (the shell's refusal text, and whether full
   network reaches loopback directly: on Linux it does not) is in
   `PLATFORM_SANDBOX_EXPECTATIONS` in `claude-provider-sandbox.live-probe.ts`.

   Re-check that the CLI still runs a PreToolUse hook's decision-less
   `updatedInput`. A reviewer's hardened Git without the sandbox depends on
   it: the read-only hook rewrites `git diff` to carry `--no-ext-diff
   --no-textconv`, and if the CLI ignored the rewrite the checkout's
   configured diff helper would run. Credential-free, with a scripted model:

   ```bash
   bun test --cwd bridges/claude-bridge ./src/services/read-only-hardened-git.live.test.ts --preload ../../tests/setup-node.ts --parallel=1
   ```

   Re-check the Linux command sandbox on a Linux host. The probe in
   `packages/protocol/src/node/claude-linux-sandbox.ts` models how the CLI
   runs a command (bubblewrap, then its `apply-seccomp` helper nesting a user
   namespace); see "Claude's sandbox on Linux" in
   `docs/architecture/coordinator.md`. Run
   `bun test --cwd bridges/claude-bridge ./src/conformance-coordinator-sandbox-live.test.ts --preload ../../tests/setup-node.ts --parallel=1`
   there, and look in the binary for the bubblewrap arguments and the
   `apply-seccomp:` messages. If the CLI stops nesting a namespace, or gains a
   setting that avoids it without weakening isolation (2.1.309's
   `allowNestedUserNamespaces` removes code-execution isolation, so it is not
   one), update the probe.

   Re-check the coordinator's skills ("Skills" in
   `docs/architecture/coordinator.md`): run
   `CLAUDE_CLI_PATH=<managed claude> bun src/services/coordinator-skills.live-probe.ts`
   from `bridges/claude-bridge` (one billed Haiku turn per scenario on your
   own login). Every marker must stay `false`, the mirrored skill must load
   and the raw one be refused. Also look in the binary for new skill
   frontmatter keys or tools that write, run a shell or reach the network;
   such a tool belongs in the capability translation in `read-only-policy.ts`.
   The other platforms' coordinator skills have their own checks: on a Codex
   bump run `live-coordinator-skills.test.ts` with `RUN_LIVE_CODEX_APP_SERVER=1`
   (no credits), on a Mac too, where it also checks the coordinator's Git; a Pi or Cursor SDK bump re-runs that bridge's
   `coordinator-skills.test.ts`, and a Grok bump re-checks whether `GROK_CONFIG`
   now accepts a `skills` section. At 1.0.88 it still does not: with a
   throwaway `HOME` and `GROK_HOME`, `grok inspect --json` lists no skill from
   `[skills] paths` given through `GROK_CONFIG` or `GROK_CONFIG_PATH`, and
   lists it when the same section is in `$GROK_HOME/config.toml`; the bundled
   configuration guide still allowlists only `models`, `features`, a narrowed
   `toolset` and `shell_environment_policy` for the overlay.
7. Rebuild the vendored bridge and verify it:

   ```bash
   mise run build:claude-bridge
   bun run --cwd bridges/claude-bridge typecheck
   bun test bridges/claude-bridge/src/sdk-compatibility.test.ts
   bun run --cwd bridges/claude-bridge test:bridge
   ```

   Run the suite through `test:bridge`, which preloads `tests/setup-node.ts`.
   A bare `bun test bridges/claude-bridge/src` from the root picks up the
   root DOM preload instead, whose `AbortSignal` is not Node's: since 0.3.314
   the SDK passes the query's signal to `events.setMaxListeners`, which throws
   on it, so every test that starts a real SDK query fails there.

Last verified 2026-10-30 at Agent SDK 0.3.314 (`claudeCodeVersion` 2.1.314, so
the SDK's CLI and the managed one are the same version) with CLI 2.1.314: the
compatibility test including the `canUseTool` proof, `verify:claude:mcp-live`
against both the SDK's CLI and the managed binary, `verify:claude:plugin-mcp-live`,
the coordinator sandbox live test (macOS only), the vendored build, the
typecheck and the full bridge suite. The only SDK union change was a new
`SDKStartupFailureReason`, `sandbox_required_unavailable`, now mapped in
`claudeStartupFailureMessage`. Not rerun at 2.1.314: the Linux sandbox probe
(needs a Linux host) and the billed coordinator-skills probe.
`claude-host-login-refresh.ts`'s trigger was re-checked with a fake login in
a container on 2.1.314 on 2026-11-06 (0018 (retired) task 5): still refreshes in the
last five minutes, still exits 1 on the API's error, but the CLI now sends
the unknown model to the API instead of refusing it itself.

Last verified 2026-11-06 at Agent SDK 0.3.319 (`claudeCodeVersion` 2.1.319)
with CLI 2.1.319 on Linux: the compatibility test including the `canUseTool`
proof, `verify:claude:mcp-live` against both the SDK's CLI and the managed
binary, `verify:claude:plugin-mcp-live`, `verify:claude:first-turn-live`,
`verify:accounts:resend-live`, the vendored build, the typecheck and the full
bridge suite. The union changes were a new `system` subtype,
`session_writes_lost` (a health notice, and since task 14 of
1031 (retired 2026-11-14; `git show dc90609bf:docs/todo/agent-engines/1031-provider-upgrade-2026-11-06.md`) also the
shared lost-write advisory in the transcript when `transcript_session_ids`
names the session), and two `SDKStartupFailureReason`
members, `initialize_not_first` and `config_file_invalid`, now mapped in
`claudeStartupFailureMessage`. A startup failure now also carries the CLI's own
`errors` text after the guidance (`withStartupFailureDetail`), because
`config_file_invalid` and `worktree_resume_refused` put the specifics there.
Not rerun at 2.1.319: the billed coordinator-skills probe (in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)).
The macOS sandbox checks passed at 2.1.319 on 2026-11-14 on Mac A
(Apple M5 Pro, 18 cores; macOS 27.2, arm64, Bun 1.4.4), with the SDK's bundled
CLI, temporary Claude homes, a fixture-only API key and a scripted loopback
model: `mise run verify:claude:sandbox-live` 1 of 1 (99 assertions: no write
outside the workspace and no unlisted host, with or without an escape request,
and no approval card for either; an asking escape writes only once accepted),
`conformance-coordinator-sandbox-live.test.ts` 18 of 18 with the Linux-only
`read-only-required-refused` skipped, and the read-boundary live test 6 of
6. The first run of the coordinator file lost two cases to the fixture's
15 s turn deadline at a load of about 14 on 18 cores and the next four runs
passed (flake [1125](../tests/flaky-tests/agent-bridges/1125-claude-offline-cli-qualification-deadlines.md)).
The 2.1.319 binary writes an `initialize_not_first` result only when the host
sets `CLAUDE_CODE_STARTUP_FAILURE_RESULTS` (only `org_config_required_unavailable`,
`org_config_refused` and `config_file_invalid` are written without it), and
at that pin the bridge did not set it, so its mapping for that reason was
not reached; the CLI ended such a start with stderr alone. Since 0.3.335 every
turn's CLI gets it (`withStartupFailureResults` in `runtime-env.ts`). The Linux sandbox probe passed at 2.1.319 on
2026-11-13 on an Arch Linux host with bubblewrap 0.13.1
(`conformance-coordinator-sandbox-live.test.ts` 19 of 19,
`verify:claude:sandbox-live`'s file and the read-boundary live test), and the
binary still nests its `apply-seccomp` user namespace; inside an Orkestrator
container the probe answers `missing-programs`, and only the cases that need
a working sandbox fail there, with the CLI's "Sandbox required but
unavailable" (task 9 of
1031 (retired 2026-11-14; `git show dc90609bf:docs/todo/agent-engines/1031-provider-upgrade-2026-11-06.md`)). The
refresh trigger probe below also passed again that day in a container
(`docker run --network none`) with the image's managed 2.1.319, all nine
cases matching. `claude-host-login-refresh.ts`'s
trigger was re-checked on 2.1.319 on 2026-11-11 with
`scripts/claude-host-refresh-trigger-probe.ts`, on Linux in a network
namespace with only loopback (`unshare -rn`), the nine cases run together:
all nine matched 2.1.314. The token host is still `platform.claude.com`;
with a fake Messages API the run exited 1 in 2.1-2.3 s (3.2 s after a 401),
and with the API unreachable it was still retrying when the refresher's 60 s
budget ran out, the refresh having been attempted in its first second. With `ANTHROPIC_BASE_URL` set, the CLI
also asked `api.anthropic.com` for the OAuth profile (refused by the probe's
proxy).

Last verified 2026-11-17 at Agent SDK 0.3.326 (`claudeCodeVersion` 2.1.326,
so the SDK's CLI and the managed one are the same build) and Anthropic SDK
1.10.0, with the managed CLI 2.1.326 on Arch Linux (x64, bubblewrap, Bun
1.4.4), `CLAUDE_CLI_PATH` pointing at a copy outside the data directory, temporary
homes and no credentials: the typecheck; `sdk-compatibility.test.ts` 12 of 12,
including the `canUseTool` proof (the comment in
`session-manager-prompt-query.ts` now names 0.3.326), the no-platform-package
check and the `getSettings` probe; `test:bridge` 1,997 passed, 7 skipped;
`mise run build:claude-bridge`; `verify:claude:mcp-live` 2 of 2;
`verify:claude:plugin-mcp-live` 2 of 2; `verify:claude:first-turn-live` 3 of
3; `claude-mcp-tool-hints.live.test.ts` 1 of 1;
`read-only-hardened-git.live.test.ts` 1 of 1; `verify:claude:sandbox-live` 1
of 1; `conformance-coordinator-sandbox-live.test.ts` 19 of 19; the
read-boundary live test 6 of 6; and `verify:accounts:resend-live` 19 of 20 with
Codex 0.169.0 beside it. Its one failure, the Claude two-reviewer scenario at
`--parallel=2` on a loaded host, passed alone and with its whole file (10 of
10); it is flake
[9968](../tests/flaky-tests/agent-bridges/9968-claude-two-reviewer-resend-under-load.md).
The refresh trigger probe matched all nine cases in a loopback-only
namespace (`unshare -rn`): the token host is still `platform.claude.com`, a
fake Messages API ended the run with exit 1 in 0.8-0.9 s (2.6 s after a 401),
and the credential file was never rewritten. Not run: the billed
coordinator-skills probe and `mise run test:agent:goals` (real provider
turns; both on the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md)), and
the macOS sandbox checks.

What changed between 0.3.319 and 0.3.326, and where it went:

- `SDKStartupFailureReason` gained `managed_settings_not_delivered`, mapped
  in `claudeStartupFailureMessage`. The bridge's `managedSettings` still go by
  `--managed-settings` (the SDK's default `managedSettingsDelivery`), so the
  reason is not reached today. `config_file_invalid` results now also carry
  `invalid_config_file` (paths as fields); the CLI's `errors` text, which the
  bridge already appends, names the same file.
- The `SDKMessage` union, every `system` subtype and the context-category ids
  are unchanged. New `system/informational` lines (`hook_no_verdict`,
  `managed_mcp_arrived`, the incomplete-tool-rule warning) are `warning`
  level, so they already reach the transcript as shared `status` rows. The
  hook-wait `tool_progress` heartbeat (`tool_use_id` starting `hook-`) names
  no tool row and is dropped by the existing lookup.
- The goal tool is now `SetGoal`; `ProposeGoal` is only a legacy alias.
  `withNativeGoalClosed` disallows both (`NATIVE_GOAL_TOOL_NAMES`), and the
  compatibility test checks the first is a built-in tool name.
- `mcpServersDelivery` is new and its default deprecated; the bridge states
  `argv` (see step 6).
- The CLI's `fable` alias now resolves to Fable 5.2, which also offers fast
  mode. The live catalogue carries it unchanged; the static fallback in
  `packages/protocol/src/claude-model-catalog.ts` still lists Fable 5.1, which
  2.1.326 accepts.
- The `sandbox` option no longer auto-approves sandboxed Bash unless
  `autoAllowBashIfSandboxed` is set; `claudeExecutionSandbox` and the
  read-only command sandbox already set it explicitly, and the sandbox live
  checks above passed.
- Not adopted: `archiveSession`/`unarchiveSession` and `archived` on
  `listSessions` (Orkestrator archives in the backend; the CLI's mark lives in
  `archived.json` beside the transcript under `projects/`), `matchDeniedModels`,
  `machinePolicy`, `reloadPlugins({ refuseIfBusy })`, and `supersedes`, which
  the bridge does not apply (an assistant frame a refusal fallback or an
  unparsable tool call replaced stays in the transcript, as before).

Checked on 2026-12-03 at Agent SDK 0.3.335 (`claudeCodeVersion` 2.1.335,
so the SDK's CLI and the managed one are the same build) and Anthropic SDK
1.16.0, with the managed CLI 2.1.335 on Arch Linux (x64, bubblewrap),
`CLAUDE_CLI_PATH` pointing at a copy outside the data directory, temporary
homes and no credentials: the typecheck; `sdk-compatibility.test.ts` 12 of
12, including the `canUseTool` proof (the comment in
`session-manager-prompt-query.ts` now names 0.3.335); the provider-replay
corpus 24 of 24; `verify:claude:mcp-live` 2 of 2;
`verify:claude:plugin-mcp-live` 2 of 2; `verify:claude:first-turn-live` 6
of 6; `claude-mcp-tool-hints.live.test.ts` 1 of 1;
`read-only-hardened-git.live.test.ts` 1 of 1; `verify:claude:sandbox-live`
1 of 1; `conformance-coordinator-sandbox-live.test.ts` 19 of 19; and
`test:bridge` 2,139 passed, 7 skipped. Not run
at this pin: the billed coordinator-skills probe, `mise run
test:agent:goals`, `verify:accounts:resend-live`, the refresh trigger probe,
the vendored build and the macOS sandbox checks.

What changed between 0.3.326 and 0.3.335, and where it went:

- `setPermissionMode` now resolves with `SDKControlSetPermissionModeResponse`
  (`{ mode?: PermissionMode }`, the mode now in effect, which can differ from
  the one asked for) or `undefined`. `ClaudeQueryControl.setPermissionMode`
  is widened to match, and every caller goes through
  `setClaudePermissionMode` (`session-manager-core.ts`), which returns that
  mode, or the requested one when the answer names none. A turn that joins a
  running CLI records it in `turn.permissionMode`; the config route stores
  the session's plan-mode preference from it; an approved plan exit that the
  CLI answers with `plan` is refused as not exited.
- `SDKStartupFailureReason` gained `initialize_fields_not_delivered`,
  `sideload_flags_disabled`, `resume_target_not_found`,
  `consumer_terms_review_in_terminal` and `consumer_terms_accept_on_web`,
  each mapped in `claudeStartupFailureMessage`. 2.1.335 still writes a
  startup-failure result without `CLAUDE_CODE_STARTUP_FAILURE_RESULTS` only
  for `org_config_required_unavailable`, `org_config_refused` and
  `config_file_invalid`, so the bridge now sets it to `1` for every turn's
  CLI (`withStartupFailureResults` in `runtime-env.ts`; a user's own value
  wins). In 2.1.335 the variable is read only where a startup failure is
  written, so it changes nothing for a session that starts. On a bump, look
  in the binary for any new reader of it. `--initialize-fields` comes from the
  SDK's undeclared `settingsDelivery` / `disallowedToolsDelivery`, which the
  bridge leaves at `argv`.
- `mcpServersDelivery` now defaults to `initialize` (see step 6); the bridge
  still states `argv` with `CLAUDE_CLI_PATH`.
- The `SDKMessage` union, every `type` and `system` subtype, and the
  context-category ids are unchanged, so `HANDLED_SDK_MESSAGE_TYPES` and
  `SYSTEM_SUBTYPE_DISPOSITIONS` needed no entry. New `system/informational`
  tags in 2.1.335, `settings_not_in_effect` and `managed_hooks_not_loaded`,
  are `warning` level and reach the transcript as `status` rows; each is
  also one runtime notice with a stable `id`
  (`claude/informational/<tag>`, `claude-tagged-notices.ts`) with the shared
  code `config-not-applied`, served beside the recorder's notices by
  `/session/:id/runtime-health` (which also codes the Ultracode-not-applied
  notice `config-not-applied`; Claude reports no MCP-starting notice).
  Stream-json's new `keep_alive` lines are consumed inside the SDK and never
  reach the bridge.
- New hook events `Interrupt` and `PreSkillShellCommand`. The bridge
  registers `Interrupt` and keeps its `source`, `reason` and `via` on the
  interruption `status` row as `interruption` (`claude-interruption.ts`); the
  rollout keeps only the CLI's marker, so a reload shows the default
  `{ source: "user" }`. Decision: the coordinator keeps
  `disableSkillShellExecution: true` for skill shell commands
  (`claude-query-config.ts`, `session-manager-prompt-query.ts`) and does not
  adopt `PreSkillShellCommand`, whose `allow` adds nothing and whose
  `updatedInput` is never applied.
- Decision on auto-compaction: since 2.1.334, the CLI's per-model `auto`
  auto-compact window is near 400K on most current 1M models, `-p` and SDK
  runs included. That default is accepted: the bridge does not pin
  `autoCompactWindow`.
- Since 2.1.333 an SDK session ends background commands, monitors and
  wakeups once the host is gone and no subagent runs
  (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0` opts out). In 2.1.335 both the
  host probe and the older background ceiling (600,000 ms after the last
  turn) start only once the CLI's input is closed, and the bridge closes the
  input of a CLI only when it owns no live task (the idle window, its zero
  setting and the idle cap all check `claudeRuntimeOwnsLiveWork`), so a warm
  CLI's background work is not cut short. The bridge leaves the variable
  unset: if the bridge dies, the CLI's own cleanup is what ends its work.
  On a bump, re-check that both still wait for input to close
  (`print_host_gone`, `backgroundWaitFirstIdle` in the binary).
- `SlashCommand` has no terminal-only marker (step 6), and the MCP task
  report is unchanged.
- Since 2.1.332 a mid-turn message counts as the user's own where feature
  flags are not fetched, and the CLI asks hosts to mark relayed text
  `isSynthetic: true`. Decision: agent-mail steers stay unmarked.
  `claude-synthetic-steer.live-probe.ts` (real CLI, temporary home, loopback
  model, no credentials) showed at 2.1.335 that a synthetic steer reaches the
  model but is written `isMeta: true` and left out of `getSessionMessages`,
  so a reload loses it; the `/steer` route's `relayed` flag stays opt-in and
  the backend does not send it. Re-run the probe on a bump.
- Steering is built on what the CLI was recorded doing with a message written
  into a running turn (`now`, `next`, moving the command to the background,
  interrupting; 2.1.354). On a bump, run
  `env -u CLAUDE_CLI_PATH bun test src/services/claude-steer-priority.live.test.ts`
  in `bridges/claude-bridge` (credential-free, about 15 s). If it differs,
  record again with `claude-steer-priority.live-probe.ts --write` and re-check
  the rules in
  [claude-steering.md](../architecture/claude-steering.md#steering-waits-for-the-current-step)
  against the diff.
- Claude reports no Retry-After for a failed turn: the CLI honours the
  header inside its own `api_retry` loop (`retry_delay_ms`), and a usage
  limit's reset is already `failedTurn.resetsAt`. The bridge sets no
  `failedTurn.retryAfterMs`. A settled task's summary carries `durationMs`
  (the CLI's `duration_ms`, else end minus start) and every task
  `cancellable` (true while it runs), in `http-bridge/claude-runtime.ts`.

Checked on 2026-12-11 at Agent SDK 0.3.341 (`claudeCodeVersion` 2.1.341, so
the SDK's CLI and the managed one are the same build) and Anthropic SDK
1.20.0, with the managed CLI 2.1.341 on Arch Linux (x64), credential-free:
fake logins, temporary homes, `CLAUDE_CLI_PATH` pointing at a copy outside
the data directory, and `unshare -rn` (loopback only) wherever the check runs
as a non-root user there. Passed:

- `RUN_LIVE_TOOLCHAIN_ARTIFACTS=1 bun scripts/verify-toolchain-artifacts.ts
  --tool=claude`: all four records, refreshed with `--emit` the same day.
- `tests/unit/version-drift.test.ts` 66 of 66 and
  `apps/backend/tests/container-state-layout.test.ts` 4 of 4.
- `sdk-compatibility.test.ts` 13 of 13 under `unshare -rn`, including the
  `canUseTool` proof (the comment in `session-manager-prompt-query.ts` now
  names 0.3.341) and a new case pinning that a resume launches with a bare
  `--allow-account-switch` and initialize declares
  `askWhenAutoModeCannotCheck`.
- The provider-replay corpus 24 of 24 and `test:bridge` 2,202 passed,
  7 skipped (before the compatibility case was added).
- `mise run build:claude-bridge` (the vendored SDK is 0.3.341) and
  `vendor.test.ts` 1 of 1.
- The refresh trigger probe, all nine cases, under `unshare -rn`: the token
  host is still `platform.claude.com`, a fake Messages API ended the run with
  exit 1 in 0.6-0.7 s (2.3-2.6 s after a 401), and the credential file was
  never rewritten.
- The read-boundary live test 6 of 6. It fails under `unshare -r`, which maps
  the user to root, and 2.1.341 refuses `--dangerously-skip-permissions` as
  root; it was run outside the namespace with its own scripted loopback model.
- `claude --help` lists `--allow-account-switch` ("When resuming, let your
  claude.ai account continue a session that was started with another account
  or an API key (only works with --print)"); 2.1.335's does not. SDK
  stream-json runs take the print path
  ([failover report](../reports/2026-12-11-claude-account-switch-failover.md),
  probes S9 and S10).

Not run at this pin: `verify:claude:mcp-live`,
`verify:claude:plugin-mcp-live`, `verify:claude:first-turn-live`,
`claude-mcp-tool-hints.live.test.ts`, `read-only-hardened-git.live.test.ts`,
`verify:claude:sandbox-live`, the coordinator sandbox live test,
`verify:accounts:resend-live`, the synthetic-steer probe, the macOS sandbox
checks, `mise run docker:build` and the final-image smoke. The billed and
two-account checks (the coordinator-skills probe, `mise run
test:agent:goals`, slash-command re-qualification, the CLI `live-session`
scenario, the real account-switch refusal and a real auto-mode "cannot check"
approval) are on the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).

What changed between 0.3.335 and 0.3.341, and where it went:

- **The CLI is compiled ahead of time from 2.1.339.** Its readable JavaScript
  is gone (the Linux x64 binary went from 420 MB to 301 MB); literal strings
  remain. Every step above that read a default or a code path from the binary
  now says what can still be checked: the Windows sandbox flag
  ([coordinator tier decisions](#re-check-coordinator-tier-decisions)), the
  capacity retries ([capacity retries](#re-check-capacity-retries)) and the
  MCP task placeholder (step 6). The terminal sign-in notice canary checks
  the complete literals in the compiler's Latin-1 string storage as well as
  the source forms used by earlier bundles. Two notes in the 0.3.335 list below rest on
  the same reading: whether `CLAUDE_CODE_STARTUP_FAILURE_RESULTS` gained a
  reader, and whether `print_host_gone` and `backgroundWaitFirstIdle` still
  wait for input to close. Both names are still in 2.1.341, which is all that
  can now be checked; the SDK typings still describe the variable as a
  startup-failure switch.
- **Account switching.** From 2.1.339 a print or SDK run stops before it
  continues another account's or API key's conversation (server-gated). Every
  bridge resume uses `--allow-account-switch` through `extraArgs` on supported
  CLIs. A bounded version probe checks the PATH fallback before launch. A refusal
  (account ownership, or a limited-retention organization, which the flag
  does not pass) becomes a specific notice. Design in
  [agent-accounts.md](../architecture/agent-accounts.md#a-conversation-that-began-on-another-account);
  the step after `verify:accounts:resend-live` checks the flag on each bump.
- **`SDKStartupFailureReason` gained `org_signin_ended`**, mapped in
  `claudeStartupFailureMessage`. 2.1.341 writes it as a result even without
  `CLAUDE_CODE_STARTUP_FAILURE_RESULTS`.
- **Auto mode that cannot check an action.** Since 0.3.337 such an action ends
  the run with `is_error` unless the host opts in. The bridge sets
  `askWhenAutoModeCannotCheck`, so the call reaches `canUseTool` with
  `autoModeUnchecked: true` and is always parked for a person (the `auto`
  approval mode, kind `auto-review`), even with approvals off; it offers no
  remembered rule, and a `deny` policy refuses it.
  `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR` is not set: it would run such
  actions unchecked. `SDKPermissionDenial.auto_mode_unchecked` and the
  `config` decision classification are additive and not read.
- `task_notification` gained `reason: "unfinished_at_resume"` and
  `task_type` (0.3.337). The task records keep `reason` only when it is
  `worker_restart` (`session-manager-task-records.ts`), so the new reason is
  dropped while the notification's status is still recorded; no run
  exercised such a task. The `SDKMessage` union, every `system` subtype and
  the context-category ids are unchanged.
- 0.3.340: `acceptEdits` no longer auto-allows `mv`, so Accept edits shows
  more command cards. 0.3.339 keeps partly streamed text as an
  `aborted: true` assistant message, and `resumeSessionAt` with
  `forkSession` now works before a compaction. Not adopted:
  `sandbox.credentials.preset` (2.1.341 already read-denies credential stores
  in sandboxed commands by default), `customHeadersHelper`,
  `lockedEffortLevel`, background skills, and `/plugin install <git address>`.
- `SlashCommand` still has no terminal-only marker. The `@modelcontextprotocol/sdk`
  peer is still `^1.29.0`; 0.3.340 deprecates it in favour of
  `@modelcontextprotocol/server` in a later 0.3.x.
- Anthropic SDK 1.20.0: the three imported types are unchanged; only
  `ToolResultBlockParam` gained an optional `status`.

Preserved state was re-traced at 2.1.326 against the "Application data"
table and the binary: resume, continue and rewind still need only
`projects/` and `file-history/`. The new `archived.json` sits beside
`mcp-tasks/` under `projects/<project>/<session>/`, and the only new top-level directory,
`child-logs/` (Remote Control debug logs), is dropped. Re-traced at 2.1.335
against the binary alone (the "Application data" table was not re-read): the
set of directory names the binary uses under its home is the same as
2.1.326's, and resume, continue and rewind still need only `projects/` and
`file-history/`. The new files are preferences and notices (under `state/`,
such as `repeat-command-days.json` and `persons-settings.json`, and
`unattended-mcp-tools-consent.json`), all dropped. A mod's
`lasts: "transcript"` state (new in 2.1.333) is written through the
conversation with a message uuid, so it appears to live in the transcript
under `projects/`; no run confirmed it. Re-traced at 2.1.341 against
the binary's strings alone (it is compiled ahead of time, so only literal
names remain) and the "Application data" table as read for the 2026-12-11
bump survey. Every name checked in 2.1.335 is still present in 2.1.341
(`projects`, `file-history`, `todos`, `shell-snapshots`, `plans`,
`session-env`, `mcp-tasks`, `child-logs`, `archived.json`, `history.jsonl`,
`uploads`, `dev-mods`, `paste-cache`, `usage-data`, `transcripts`).
`resume-head.jsonl`, already in 2.1.335, is a side file that only speeds up
loading a transcript ("Loads still work, and may read the whole file"), so
losing it costs nothing. Resume, continue and rewind still need only
`projects/` and `file-history/`.

The compatibility test's deterministic CLI fixture does not authenticate or
spend credits, but it is not a full real-CLI smoke test. Before release, start a
local and a container Claude native session with the new managed CLI and verify
streaming, questions, abort, resume, model discovery, and a background task.

### Signed-in checks at the 2026-11-28 pins

Run on 2026-11-28 on Mac B (MacBook Pro, Apple M5 Max, 18 cores; macOS 27.2,
arm64) against `main` at `a2fd20d91`, with the user's approval for billed turns.
It covered 1020 (retired) task 9's signed-in part, 1031 (retired) task 9's
signed-in part and 1031 tasks 10 to 15, in one disposable profile,
`qa-signin-batch`:

- Started with `mise run dev:test --fixture --fixture-environments
  local,container --headless --no-host-seed`, every credential source, and
  `ORKESTRATOR_HOST_REACHABILITY_CHECK=off` (no step needed container
  reachability). It was stopped and reset afterwards.
- Pins: Agent SDK 0.3.326 and managed CLI 2.1.326, Codex 0.169.0, OpenCode
  2.3.1, Pi 1.5.2, Cursor SDK 1.4.1 and Grok 1.0.88.
- Logins: Claude, Codex, OpenCode and Pi were signed in. Cursor had no valid
  login and Grok's had expired (see their sections).
- Evidence, git-ignored on Mac B: `output/qa-batch/`,
  `output/agent-testing/qa-signin-*/` and screenshots in
  `output/visual-previews/`.

Billed: about 43 Claude turns, on haiku unless stated otherwise.

- **Release check, local session** (1020 task 9 step 5): question, abort,
  resume, model discovery and background task passed. Streaming remains
  unverified. The three-line reply completed, and
  `output/qa-batch/claude-local-1.json` records the successful run. No
  incremental output was captured.
  - A question: an AskUserQuestion card, answered with `session interactions
    resolve`. The parked question is recorded in
    `output/qa-batch/claude-local-q.json`.
  - Abort: stopped during a 60 s foreground `ping`. The stop was
    acknowledged, the session was idle within 3 s, and the transcript read
    "Interrupted by user". 2.1.326 itself refused a foreground `sleep 90`,
    proposing a background run, hence `ping`. The stop receipt is in
    `output/qa-batch/claude-abort.json`.
  - Resume: a new tab resumed the conversation from `session history` and
    answered its codeword. No saved capture was available for the successful
    local resume.
  - Model discovery: a live catalogue of default, opus, fable, sonnet and
    haiku. The catalogue response is in `output/qa-batch/agent-options.json`.
  - A background task: a `run_in_background` Shell card reached Completed, and
    the CLI woke the model with the result. The transcript capture is in
    `output/visual-previews/qa-claude-local-bg.png`.
- **Release check, container session** (`fixture-container`, host login synced
  over stdin): question, abort, resume on retry, model discovery and background
  task passed. Streaming remains unverified. The reply completed, and no
  incremental output was captured. The parked question is recorded in
  `output/qa-batch/claude-ctr-q.json`. The image has no `ping`, so the abort
  used a 60 s `node` timer. The first prompt straight after `session resume`
  ended `ok: false` with no error and left no transcript row. The same prompt
  sent again answered the codeword. The failure did not recur on that retry.
  `output/qa-batch/ctr-resume-prompt.json` records the successful retry.
  2026-11-30: not reproduced. With a controlled provider, the first
  `session prompt` after `session resume` reached the resumed conversation,
  and a refused send answered with an error
  (`public-api-session-resume.test.ts`). Every failure path of a public
  mutation carries an error (`finishExecution` falls back to "The operation
  failed", a failed turn to "The agent turn failed", and the CLI to
  "Operation ended <state>"), so a bare `ok: false` envelope does not come
  from those paths. Whether that container resume had also bound a
  conversation another tab held (the bug above) is not recorded. A live
  container rerun is still needed to close it.
  Separate container captures for the abort, catalogue and background task
  were unavailable.
- **Coordinator-skills probe** (1031 task 9 step 1): pass in both scenarios
  (Skill tool and typed slash command). Every marker stayed absent, the
  bridge's PreToolUse hook denied `touch`, and `project-skills:probe-skill`
  loaded. It ran with a temporary `CLAUDE_CONFIG_DIR` and the host access
  token as `ANTHROPIC_AUTH_TOKEN`, so nothing wrote to `~/.claude`. Results are in
  `output/qa-batch/coordinator-skills-probe.log`.
- **Model and effort switch, sub-agent card, compaction** (1031 task 9
  step 3): pass. The original tab's transcript capture is in
  `output/visual-previews/qa-claude-tab1-after-resume.png`.
  - The switch from haiku/high to sonnet/low applied, and the next reply was
    labelled `claude-sonnet-5-5`.
  - An Explore sub-agent card reached Completed.
  - `/compact` added "Context compacted · manual compaction".
- **Goal suite** (1031 task 9 step 4), Claude only: pass (111.8 s, 1 passed, 0
  skipped). The run was the "every scenario" test of `goals-live.spec.ts` on
  haiku: a passing check completed after 2 iterations, no check ended claimed,
  the cap ended limited at 2, blocked, Stop paused, resume completed, and a
  queued prompt ended claimed. It ran against this profile, not through
  `mise run test:agent:goals`, whose per-platform profiles seed from the real
  data directory. Not run, to stay inside the turn budget: the spec's other
  tests (Plan mode and token limits, compaction and verifier, provider
  offer, browser) and the other platforms. Results are in
  `output/agent-testing/qa-signin-goals-claude/goals/results.json`.
- **Task 10, sign-in expiry:** not shown. Under the agent-test route the
  bridge runs on an access-only `ANTHROPIC_AUTH_TOKEN` (`apiKeySource: none`;
  Agent Info offers "Add an account"). A direct SDK turn on the same route got
  a result with `result_index: 0` and no `credential_expires_at`. The line
  needs a stored claude.ai login in a throwaway config directory, which means
  signing in, so it was not attempted.
- **Task 11, "answer this yourself" card:** unexercised. No signed-in
  `canUseTool` callback carried `suppressAlwaysAllowRule` or `matchedAskRule`.
- **Bug candidate, plain Claude ask rule.** Under an Ask policy, a user
  `permissions.ask` rule (`Bash(echo:*)` in the profile's Claude settings)
  showed the ordinary card with "Approve and remember…"
  (`qa-claude-ask-rule-card.png`). With approvals off, the rule-forced call ran
  with no card. The direct SDK probe at 2.1.326 recorded these callback details.
  - `canUseTool` is called for the rule in both `default` and
    `bypassPermissions` mode.
  - The call carries `decisionReasonType: "rule"`, which `sdk.d.ts` does not
    declare.
  - It has no `matchedAskRule`: `sdk.d.ts` documents that field only when the
    tool also has its own decision reason.
  - `suppressAlwaysAllowRule` is unset.

  At the time the bridge read only the two documented fields, so a plain ask
  rule stayed rule-eligible and, with approvals off, the bridge allowed it.
  Fixed on 2026-11-30: `claudeAskHasRuleReason`
  (`session-manager-parked-interactions.ts`) also reads
  `decisionReasonType: "rule"`. A callback with that reason is
  marked `humanRequired` and parked for the user even with approvals off or in
  `bypassPermissions`, including for allowlisted workflow-result and artifact
  tools. A `deny` policy still refuses it. The two documented markers still
  mark a parked card as `humanRequired` and keep their previous behaviour
  under auto-approval. Covered by the
  "rule-forced asks" unit tests with fake callbacks; a signed-in re-run of the
  probe above has not been done.
- **Task 12, tool hints:** pass. A stdio MCP server in the profile's user
  configuration declares `wipe_scratch` with `destructiveHint: true`
  (`output/qa-batch/scripts/hint-mcp.ts`). Its card read "Requested by MCP
  server qa-hints · from user settings" with a Destructive tag
  (`qa-claude-mcp-approval-card.png`).
- **Task 13:** no billed cost to read. Claude's cost shows as an estimate
  ("~$0.0053, estimated" in Agent Info).
- **Task 14, lost write on a full disk:** pass.
  - Setup: a 120 MB APFS image mounted under `output/qa-batch/mnt` with
    `nobrowse`, with only the `qa-full` environment's
    `projects/<slug>` linked onto it, then filled with `dd`.
  - The second turn's lines never reached the rollout.
  - When the warm CLI exited at the end of its 10-minute idle window, the
    transcript gained the amber line "This conversation could not be fully
    saved. Resuming it may miss recent messages."
  - The line was still there on a fresh page load
    (`qa-claude-full-disk-notice.png`). The turn footer then read "Completed in
    10m 1s".
  - The image was detached and deleted.
- **UI bug candidate, two tabs on one conversation.** `orkestrator session
  resume` bound a second tab to a conversation that an open tab still held.
  The CLI drove both tabs. The second tab rendered "Connection failed: Native
  agent session provider collision", unchanged after Retry and a reload. The
  reload capture is in
  `output/visual-previews/qa-claude-resume-after-reload.png`. The first tab
  showed the turns sent through the second.
  - **Outcome (2026-11-30, fixed):** one conversation, one tab. A resume of a
    conversation another open tab holds is refused before it reaches the
    provider and rebinds nothing; `session resume` answers with the holding
    session (`alreadyOpen: true` and a warning), the in-app picker switches
    to the holding tab, and a free conversation resumes as before with its id
    also saved on the tab. A tab whose saved id disagrees with the backend's
    mapping now follows the mapping instead of failing on "provider
    collision". Cause of the stuck tab, read from the code rather than
    observed live: the CLI rebound the second tab's
    mapping but not the id in its saved layout, so every connect re-adopted
    the old id. Design in
    [native-agent-service.md](../architecture/native-agent-service.md#resume-and-the-tab-that-holds-a-conversation);
    covered with a controlled provider (no paid calls) by
    `service-resume-close.test.ts`, `public-api-session-resume.test.ts`,
    `session-resume-command.test.ts` and
    `AgentNativeTab.resume-holder.test.tsx`. Not rerun live.

Upstream references: [Claude Code](https://github.com/anthropics/claude-code)
and [Claude Agent SDK TypeScript](https://github.com/anthropics/claude-agent-sdk-typescript).
Upstream now recommends its native installer for ordinary user installs, but
Orkestrator intentionally uses exact versioned artifacts and must not switch to
an unpinned installer in this workflow.

## Codex

### Where the SDK and protocol are used

The Codex bridge does **not** use `@openai/codex-sdk`. Its
`bridges/codex-bridge/package.json` has no Codex dependency, and
`tests/unit/version-drift.test.ts` asserts that it stays absent. The bridge owns
local item types in `bridges/codex-bridge/src/codex-item-types.ts` and supervises
one persistent `codex app-server --stdio` process per environment.

The bridge used to carry its own nested `bun.lock` that still resolved
`@openai/codex-sdk` and its six platform binaries. That file has been
removed: the root `bun.lock` is authoritative for every workspace member, and the
nested copy shipped into the image (`.dockerignore` does not exclude `bun.lock`,
and the build `mv`s the bridge to `/opt/codex-bridge`, leaving a lockfile with no
workspace root above it) where a `bun install` would have resurrected the removed
execution path. `tests/unit/version-drift.test.ts` now asserts that no lockfile
resolves the SDK and that any nested lockfile agrees with its own `package.json`,
so a regenerated lockfile cannot quietly reintroduce it.

Other textual references are intentional history or guards: `AGENTS.md` and
`codex-item-types.ts` explain the SDK's removal, while
`tests/unit/version-drift.test.ts` enforces it.

`config/codex-version.json` is the Codex source of truth. Its `version` and
`appServerProtocol.generatedFrom` fields must match. The generated lockfile-like
protocol surface lives under
`bridges/codex-bridge/src/app-server/generated/` and is produced by
`scripts/generate-codex-app-server-protocol.ts` from the exact pinned binary.

The main consumers of generated requests, notifications, server requests, and
thread items are:

- `bridges/codex-bridge/src/engine/app-server-engine.ts`
- `bridges/codex-bridge/src/app-server/server-request-router.ts`
- `bridges/codex-bridge/src/app-server/event-reducer.ts`
- `bridges/codex-bridge/src/app-server/item-adapter.ts`
- `bridges/codex-bridge/src/app-server-runtime.ts`

`bridges/codex-bridge/src/app-server/process-supervisor.ts` launches the binary
selected by `CODEX_PATH`. `apps/backend/src/core/commands/` also uses the
managed Codex binary for isolated `codex exec` helpers such as environment-name
generation; `apps/backend/src/core/session-title-runners.ts` is another
deliberate hermetic `codex exec` exception (session titles), and its test runs
the pinned binary's parser over the production argument shape.

### How to upgrade Codex

1. Change both `version` and `appServerProtocol.generatedFrom` in
   `config/codex-version.json`.
2. Mirror that exact value into:

   - `PINNED_TOOLCHAIN_VERSIONS.codex` in
     `packages/toolchain/src/manifest.ts`
   - `CODEX_CLI_VERSION` in `docker/Dockerfile`

3. Refresh and verify all four Codex artifact records using the shared binary
   procedure. Each of them also pins a `codex-code-mode-host` companion, whose
   archive and executable digests move independently of `codex`'s; the emitter
   prints them as a separate `<target> codex-code-mode-host` block. Codex spawns
   that helper from its own directory for every code-mode turn, so omitting it
   breaks every model that defaults to code mode with
   `failed to spawn code-mode host …: No such file or directory`.
4. Generate bindings from a new binary whose `--version` reports the new pin:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     mise run codex:protocol
   ```

   An explicit `CODEX_PROTOCOL_BINARY` is an assertion and does not fall back.
   Without it, the generator searches the managed cache for the pinned version,
   then `CODEX_PATH`, then `codex` on `PATH`, rejecting candidates with the wrong
   version.
5. Review, rather than blindly accept, the generated diff:

   ```bash
   git diff --stat -- bridges/codex-bridge/src/app-server/generated
   git diff -- bridges/codex-bridge/src/app-server/generated/protocol-manifest.json
   ```

   At minimum, inspect new server requests, removed or renamed client methods,
   new notifications and `ThreadItem` variants, status enum changes, and thread
   source kinds. Stop the upgrade if `turn/start.clientUserMessageId` or
   `userMessage.clientId` disappears: ambiguous-dispatch reconciliation and
   at-most-once prompt execution depend on them.
6. Run the offline and real-binary gates:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     mise run verify:codex:protocol
   bun test tests/unit/codex-app-server-protocol.test.ts
   bun run --cwd bridges/codex-bridge typecheck
   bun test bridges/codex-bridge/src --parallel
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     bun test bridges/codex-bridge/src/app-server/live-contract.test.ts
   ```

   The default live contract tests do not call a model or spend credits. They
   verify initialization order, method errors, model pagination/order, thread
   listing and reads, thread naming, MCP configuration acceptance, MCP
   protocol-era negotiation, project-trust behavior, and clean process shutdown.

   Also run the hosted network lock against the new binary. It points Codex at
   a loopback Responses endpoint and reads the tool list out of the first model
   request, so it spends no credits:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     bun test bridges/codex-bridge/src/app-server/live-network-lock.test.ts
   ```

   Treat a failure as a release blocker. The control case proves an ordinary
   thread is still offered web search (`web__run` in code mode); the others
   prove `web_search = "disabled"` removes it from coordinator and
   network-denied threads, that a researching coordinator reads back as
   `cached`, and that `config/read` still reports the mode the bridge checks
   before every coordinator thread. If the switch is renamed, update
   `codexNetworkDeniedConfig` and `codexHostedNetworkLockGaps` together;
   until then coordinator threads are refused, which is the intended failure.

   Then run the project-resources canaries, which also spend no credits:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     bun test bridges/codex-bridge/src/app-server/live-project-trust.test.ts
   ```

   A trusted checkout carries a config layer, AGENTS.md, two skills, an MCP
   server and two command hooks (which the throwaway user config trusts by
   hash). The control case must see every one; with project resources off
   none may reach the model or run, after a reload and in a linked worktree
   too. AGENTS.md still reaches such a thread once, through the bridge's own
   copy in the developer instructions. A failure means the untrusted pin no
   longer covers something the checkout can declare: treat it as a release
   blocker and report the resource as on until it is closed.

   Since 0.164.0 a turn opens with a `generate: false` prewarm frame, which
   the fakes skip. `features.incremental_tools`, on by default since 0.164.0,
   writes each turn's tool declarations into the thread history, so a resumed
   thread's request kept the build turn's `web__run` after a read-only reload
   dropped it from the turn's own tools. Thread config cannot turn the
   feature off, so every bridge launches app-server with
   `features.incremental_tools=false` (and, since 0.169.0, its Bedrock and
   GCP twins; see below): each request then declares only the
   current turn's tools and nothing is written to the history. The engine
   fails closed around it. It reads the setting back through `config/read`
   before a search-denied thread, and refuses a search-denied resume or fork
   whose rollout, or any fork ancestor, still holds an `additional_tools`
   record (a thread written while the feature was on). The read-only case
   asserts that a resumed read-only request declares `web__run` nowhere, and
   a second case proves the refusal on a history written with the feature
   on. If a release renames the switch or starts writing declarations with it
   off, these refuse search-denied sessions rather than leak search.

   The request looks the same in `cached` and `live` mode, so also run the
   canary, which copies the local auth file and spends three short turns. It
   proves `live` opens a page no index holds, `cached` does not, and a
   coordinator can call its Context7 research server:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 RUN_LIVE_CODEX_WEB_SEARCH_CANARY=1 \
     bun test bridges/codex-bridge/src/app-server/live-network-lock.test.ts
   ```

   If `cached` ever opens the fresh page, research coordinators must go back
   to `disabled` until a mode without live fetches exists.

   Then check how a sandbox refusal reaches the bridge, also on a loopback
   endpoint and without credits:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     bun test bridges/codex-bridge/src/app-server/live-refused-calls.test.ts
   ```

   It expects 0.164.0's behaviour, unchanged through 0.177.1: no item for a refused `apply_patch` or
   refused command, the cell and its refusal kept in the rollout, and the
   bridge showing each refused cell as a failed `exec` row in the order it
   ran. It also pins the exception: a cell an interrupt stops (below) records
   "aborted by user after …" with no item either, and gets no row. If the refusals now arrive as items, `RefusedCellTail` can go. If
   app-server stops reporting `thread.path`, or the rollout stops recording
   the cell, the rows disappear again. If the refusal wording changes,
   update `STRONG_REFUSAL_MARKERS` in
   `bridges/codex-bridge/src/sessions/refused-cell-tail.ts` and
   `SANDBOX_REFUSALS` in `apps/desktop/scripts/dev/coordinator-live.ts`, or
   the live coordinator suite fails Codex on create, edit and shell.

   Then check where a message sent into a running turn is reported, on the
   same kind of loopback endpoint and without credits:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     bun test bridges/codex-bridge/src/app-server/live-steer-order.test.ts
   ```

   It expects 0.179.0's behaviour: history does not hold the message when
   `turn/steer` is accepted, and the live `userMessage` item carries its
   client id and arrives between the running response and the reply. If the
   item moves or loses the id, the reply can show above the message again.

   Then check that a watched session's question still reaches the card, on
   the same kind of loopback endpoint and without credits:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     bun test bridges/codex-bridge/src/app-server/live-request-user-input.test.ts
   ```

   Every Orkestrator turn runs in Codex's Default collaboration mode, which
   refuses `request_user_input` unless the thread turns on the
   under-development `default_mode_request_user_input` feature
   (`codexRequestUserInputConfig`). The test expects 0.164.0's behaviour, unchanged through 0.177.1: an
   interactive session's call parks as a pausable question, the turn waits for
   the answer, and a `pipeline` session still gets "unavailable in Default
   mode". If the feature is renamed or removed, the first case fails: find the
   new switch, or take `question` back out of the Codex row in
   `nativeAgentCapabilities()`. Since 0.177.1 it also scripts the two newer
   call shapes: the blocking tool named in the `message_user` namespace (how
   0.177.1 registers it for models whose catalogue entry defers it) parks the
   same card, and `request_user_input_async`, the question tool 0.177.1
   actually offers by default (`defer_async_user_messaging`), returns
   `{"accepted":true}` at once and arrives as an `agentMessage` with
   `delivery: "async"` and its `questions`, which the bridge shows as a
   transcript question (`normalization.ts`), never as a server request.

   The default loopback model exposes the bare async tool on 0.177.1.
   Sending its name in `message_user` to that model's app-server session
   returns an unsupported-call result without creating a question. The
   runtime fixture checks the provider's accepted async item on the transcript
   read path in both interactive and Task turns.

   The bridge publishes every parked question as blocking because 0.164.0's
   core awaits the answer whatever `isBlocking` says
   (`core/src/tools/handlers/request_user_input.rs` sets
   `is_blocking: mode == ModeKind::Plan`; only the TUI auto-resolves). On a
   bump, read that handler and `Session::request_user_input` again: if Codex
   starts resolving a non-blocking question itself, publish its limit as the
   question's `providerLimitAt` instead. To prove a paused question outlives
   the default deadline and Codex's own auto-resolution, run the same test
   once more with `RUN_LIVE_CODEX_QUESTION_DEADLINES=1` and
   `ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS=750000` through `test:logged`
   (a fixed 10.5-minute hold plus an unheld five-minute control; the command
   is in [agent-testing.md](agent-testing.md)). If the new binary starts
   sending `autoResolutionMs` or a different `isBlocking`, update the fake
   app-server's `question` script (`fake-codex-app-server.mjs`) so
   `fake-question-deadline.test.ts` keeps matching what Codex sends.

   Check that a read-only turn without Codex's command sandbox still reads
   through the bridge's own rules file (`orkestrator-read-only.rules`) and
   nothing else, on a loopback endpoint and without credits. It expects a
   chained `cat | head` to run without asking only when the rules are in
   place, and a redirection and `sed` to ask (and be declined) either way. A
   release that rejects the rules file fails every thread start, so a failure
   here blocks the bump:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     bun test bridges/codex-bridge/src/app-server/live-read-only-exec-rules.test.ts
   ```

   Then check that approving a command still saves no rule, on the same kind
   of loopback endpoint and without credits:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     bun test bridges/codex-bridge/src/app-server/live-policy-amendment.test.ts
   ```

   Orkestrator never offers or sends Codex's exec-policy and network-policy
   amendments (see `bridges/codex-bridge/AGENTS.md`): accepting one writes a
   rule into the Codex home that Orkestrator can show but not revoke. The test expects 0.164.0's (and, unchanged, 0.177.1's)
   behaviour: an `untrusted` command approval carries
   `proposedExecpolicyAmendment`, **Approve** leaves `CODEX_HOME/rules/`
   empty, and the identical command asks again in the next turn. Its control
   answers with the amendment itself and finds `rules/default.rules`, then
   removes the rule and expects only a new thread to ask again. If a release
   adds an app-server method that lists and removes saved rules, add a
   list-and-revoke surface before offering the amendments again.

   Then run the same checks for a host, which also shows whether network rules
   are still where Settings → Permissions reads them. It needs Docker, downloads
   the pinned Linux binary inside a disposable container, and spends no credits:

   ```bash
   mise run verify:codex:network-approval
   mise run verify:codex:network-card
   ```

   The second runs the host request through the real bridge process, the
   backend's card mapping and the rule enforcer, and checks the card is still
   "Approve network access" with no amendment
   ([permission-rules.md](../architecture/permission-rules.md#codex-on-a-managed-network-host)).
   It runs twice: the second time the requirements also leave
   `danger-full-access` out of `allowed_sandbox_modes`, and the host default
   must run in Codex's `workspace-write` sandbox instead of being refused.
   Both runs read the reported policy's note, so they fail if
   `configRequirements/read` stops reporting `allowedSandboxModes` or the
   `network` block (0.167.0 and 0.169.0 report `network` without the experimental API,
   although the generated bindings omit it).

   Treat a failure in the "live MCP protocol era" block as a release blocker
   rather than a flaky test. Those two contracts stand in for every third-party
   HTTP MCP server that still speaks the 2025 protocol: the bridge relies on
   `features.mcp_2026_07_28` defaulting to off, and a version that flips that
   default silently breaks those servers in native sessions while they keep
   working in the Codex CLI.

   Check the blocks Codex writes into a thread as user messages of its own.
   A reload from the rollout drops a user message only when every segment is
   one of them (`CODEX_CONTEXT_FRAGMENTS` and the AGENTS.md heading checks in
   `bridges/codex-bridge/src/history/rollout.ts`); a new one would show as a
   **You** row after a resume that the live tab never showed. On 0.164.0
   they are `environment_context`, `skill`, `turn_aborted`,
   `subagent_notification` and `user_shell_command` (0.164.0 writes
   `turn_aborted` as a developer message; older releases wrote it as a user
   one). A loopback test runs a plain, a skill and an interrupted turn on the
   new binary, without credits, and checks the reload shows only the
   prompts. Its second test sends the bridge's rewritten prompts (plan-mode
   preamble, `$name`, a template expansion, a recovered transcript) and
   checks the reload still shows them as typed, which depends on Codex
   persisting the sent text item verbatim (`sessions/typed-prompts.ts`):

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     bun test bridges/codex-bridge/src/app-server/live-resume-context.test.ts
   ```

   It cannot see a block a turn it does not run would add, so also list how
   each user segment opens in rollouts the new binary wrote, and add any new
   Codex block to the list:

   ```bash
   find ~/.codex/sessions -name '*.jsonl' -mtime -2 -exec jq -r \
     'select(.type == "response_item" and .payload.type == "message" and .payload.role == "user")
      | .payload.content[] | (.text // "")[0:40] | gsub("\n"; " ")' {} + \
     | grep -E '^ *(<[a-z_]+>|# AGENTS)' | sed -E 's/^ *(<[a-z_]+>|# AGENTS[a-z. ]*).*/\1/' \
     | sort | uniq -c
   ```

   Run the separately gated approval canary when an upgrade could affect MCP
   tool approval semantics; it copies the local auth file and spends one short
   model turn:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     RUN_LIVE_CODEX_MCP_APPROVAL_CANARY=1 \
     bun test bridges/codex-bridge/src/app-server/live-contract.test.ts
   ```

   Any canary that runs a model turn needs `codex-code-mode-host` beside the
   binary `CODEX_PROTOCOL_BINARY` names (step 3's companion). Without it code
   mode fails closed, no tool is ever dispatched, and the approval canary
   fails for a reason unrelated to approvals.

   Codex 0.162 turned `features.instant_interrupt` on by default: `turn/steer`
   cuts the in-flight answer off instead of waiting for it. The cut-off agent
   message gets `item/started` and deltas but never `item/completed`, and
   `thread/read` omits it. `TurnAccumulator` settles it as `interrupted` (kept
   visible, never a structured-output candidate) when the next agent message
   starts or the turn ends, so the fragment is shown live but is absent after a
   re-attach rehydrates from history. A separately gated canary pins that
   shape; it spends one short model turn:

   ```bash
   CODEX_PROTOCOL_BINARY=/absolute/path/to/new/codex \
     RUN_LIVE_CODEX_APP_SERVER=1 \
     RUN_LIVE_CODEX_STEER_CANARY=1 \
     bun test bridges/codex-bridge/src/app-server/live-contract.test.ts
   ```

   Codex 0.164.0 made `features.code_mode_interrupt` and
   `features.incremental_tools` stable and on by default. An interrupt now
   stops a running code-mode cell: the rollout records `aborted by user after
   1.5s` as the cell's output and no item. That is not a sandbox refusal, so
   `RefusedCellTail` never reports it and a reload drops the cell's row (or,
   when it recorded other work, keeps the row without claiming success).
   `live-refused-calls.test.ts` pins it, interrupting through the engine
   rather than the runtime, whose own stop closes the tail first.

   Also new in 0.164.0, all handled without a canary:

   - A resume that names no model keeps the thread's saved model instead of
     the global default. The bridge still states a configured model on every
     resume and turn, and otherwise binds the model app-server reports, so a
     row's label matches what runs.
   - `thread/readState/changed` (Codex's unread marker) is ignored;
     Orkestrator keeps its own read state.
   - `imageGeneration` items carry the image as `fileId` (an attachment-store
     identity) or inline `result`, plus optional `inputImages` paths. The
     bridge reads only `savedPath` and the input paths; a generation without
     `savedPath` renders as its caption.
   - Usage no longer double-counts reasoning tokens. The bridge passes the
     counts through, so totals for comparable 0.164 turns read lower than
     0.162's; nothing compensated for the old count.

   Codex 0.166.0 changed four things the bridge relies on, all handled:

   - `review/start` lost detached delivery (`ReviewDelivery` is `"inline"`
     only); `startReview` takes the generated type.
   - Every `ThreadItem` may carry `startedAtMs` / `completedAtMs`; the
     generated union is now an intersection, which the protocol test still
     reads.
   - `CodexErrorInfo` gained `modelNotFound` (0.165, never retried) and
     `policyCapacityUnavailable` (retried like `serverOverloaded`, see
     `sessions/capacity-retry.ts`); both pass through `codexErrorInfoToCode`.
   - Idle threads with no subscriber unload after 60 s instead of 1800 s
     (`thread_unload_delay_secs`), so a thread the bridge has idle-detached is
     freed a minute later and its next attach is a cold resume from the
     rollout, which is what idle detach already assumes.

   Every `features.*` the bridge depends on kept its 0.164.0 stage and
   default (`codex features list` in a temporary `CODEX_HOME`).

   Codex 0.167.0 changed nothing the bridge relies on. The stable protocol
   gained one notification, `thread/section/changed` (ignored: thread sections
   are decided out), the `humanCommand` command-approval kind and
   `InitializeCapabilities.requiredHumanApproval` (both need `experimentalApi`,
   which report bridges enable for granular approvals), and audio `fileId`
   inputs the bridge never sends. `features.deferred_tool_world_state` became stable and on: deferred
   MCP namespaces are now described in the world-state developer context
   checkpointed into history, much as `incremental_tools` did. The
   project-trust (including after a reload), network-lock and resume-context
   loopback tests pass with it on, so the bridge does not turn it off. Every
   other `features.*` the bridge depends on kept its 0.166.0 stage and default.

   Codex 0.169.0 (read with 0.168.0's notes; both shipped the same day) kept
   `turn/start.clientUserMessageId`, `userMessage.clientId`, every server
   request, notification, `ThreadItem` variant, status enum and thread source
   kind. What changed, and what the bridge does:

   - The tool-history switch is now per model route
     (`StepContext::incremental_tools_feature`): `incremental_tools` covers
     Responses-lite models, the new `incremental_tools_legacy` Amazon Bedrock
     and `incremental_tools_legacy_gcp` (stable, **on**) GCP. A `config.toml`
     that picks a GCP provider (0.168.0's TUI can now set the default
     provider) would have written tool declarations despite
     `incremental_tools=false`. Every bridge now turns all three off and
     `codexToolHistoryGaps` refuses unless `config/read` reports each one
     `false` (`CODEX_TOOL_HISTORY_FEATURES`; `config/read` reports only the
     features something set). On a bump, check `codex features list` for a
     new `incremental_tools*` route switch and add it there.
   - `agentMessage.moderation` (`{ moderated, display }`) is a ChatGPT
     presentation hint on a final answer. Codex's own TUI ignores it and the
     text is unchanged, so the bridge ignores it too; no shared concept.
   - `CodexErrorInfo` gained `inferenceHookDenied` (a workspace inference
     hook refused the request; terminal in Codex). It passes through
     `codexErrorInfoToCode` and is never retried. The two capacity messages
     are unchanged.
   - `features.untrusted_as_tool_output` became stable and on: additional
     context and goal objectives reach the model as `function_call_output`
     items in the `agent` namespace instead of user messages. The bridge sends
     no additional context and runs with goals off; a reload ignores an output
     with no call, and the live `functionCallOutput` item is not rendered.
     `CODEX_CONTEXT_FRAGMENTS` needed nothing: the only new fragment,
     `<side_conversation>`, is a developer message.
   - `features.multi_agent` is deprecated (still on); the title runner's
     `--disable multi_agent` is still accepted under `--strict-config`.
   - `code_mode_host_grpc`, `code_mode_host_output_truncation`,
     `retain_client_tool_outputs` and `unified_image_budget` became stable and
     on; every loopback test passes with them. Deny globs in the Linux
     sandbox are expanded in process instead of by `rg`; the bwrap masks and
     `LINUX_PLATFORM_DEFAULT_READ_ROOTS` are unchanged.
   - New client methods (`modelProvider/list`, `modelProvider/config/write`,
     `account/securitySetup/read`), `ItemCompletedNotification.contentTokenCount`,
     `QueuedSubmission.responsesapiClientMetadata`,
     `ThreadListParams.currentAccountOnly` and `Config.client_search_provider`
     are unused. A repeated `turn/interrupt` now answers "no active turn to
     interrupt"; the engine's second ask already ignores errors.
   - The bundled model catalogue is unchanged (`codex debug models
     --bundled`), as are the `request_user_input` handler's `is_blocking`
     and the context fragments.

   Codex 0.173.0 also kept `turn/start.clientUserMessageId`,
   `userMessage.clientId`, every server request, `ThreadItem` variant,
   status enum and thread source kind. What changed, and what the bridge
   does:

   - `CodexErrorInfo` gained `apiKeySpendLimitExceeded`,
     `projectSpendLimitExceeded` and `organizationSpendLimitExceeded` ("Your
     API … has reached its spend limit."). Like `usageLimitExceeded` they are
     the `usage-limit` failure kind (`isCodexUsageLimitCode` in
     `app-server/errors.ts`): the session snapshot's `errorCode` and
     `failureReason` both say `usage-limit`, so the backend's account switch
     acts on them, and they are never capacity-retried. The new `bioPolicy`,
     like `cyberPolicy`, settles no reason; the text decides.
   - One new notification, `thread/search/partial`, answers
     `thread/search/stream`, which the bridge never calls, so it is ignored.
     So is `thread/attachment/updated` (already in 0.169.0, until now
     counted as unknown). `event-reducer.test.ts` now fails when a
     notification in `protocol-manifest.json` is neither reduced nor
     ignored. The new client method `modelProvider/default/set` is unused.
   - `agentMessage.moderation.display` is now a `mode` union: `show` (with
     an optional `annotation` and `trustedContacts`), `hide` with a
     `replacement`, or `block` with a `reason`. The text is unchanged and
     the bridge still ignores it.
   - MCP registrations gained an `environmentId` scope (`mcpToolCall` items,
     `mcpServer/elicitation/request`, MCP status, tool-call and resource
     params), for the under-development `multi_environment_mcp` feature.
     `ThreadListParams.includedThreadIds`, `FsGetMetadataResponse.sizeBytes`
     and the hooks' `onFailure` are new and unused;
     `Config.client_search_provider` and `WebSearchProvider` are gone.
   - Features (`codex features list` in a temporary `CODEX_HOME`):
     `incremental_tools_legacy` (Bedrock) is now on by default, which the
     bridge already turns off, and no new `incremental_tools*` switch
     appeared. `mcp_connection_sharing` and `mcp_lazy_stdio_startup` became
     stable and on, `code_mode_host_grpc` was removed, and
     `mcp_2026_07_28` is still off. `local_thread_store_compression` is
     still under development and off (the binary knows `.jsonl.zst`
     rollouts, as 0.169.0 did; the bridge reads only `.jsonl`).
   - The bundled catalogue gained `gpt-6.2-sol` and `gpt-6.2-astra`. The
     binary carries three new framing tags (`thread_defaults`,
     `thread_network_requirements`, `catalog_apps_instructions`);
     `live-resume-context.test.ts` still reloads only the prompts, so
     `CODEX_CONTEXT_FRAGMENTS` is unchanged, but the rollout scan of real
     sessions was not run.

   Codex 0.177.1 (read with the 0.174.0–0.177.1 notes; 0.175.0 briefly
   made `auto_review` the default approvals reviewer and 0.176.0/0.177.0's
   Linux musl x86-64 builds could need AVX/BMI2, so none of the three was
   pinned) kept `turn/start.clientUserMessageId`, `userMessage.clientId`,
   every client and server request, `ThreadItem` variant, `CodexErrorInfo`
   code, status enum and thread source kind. The protocol grew from 802 to
   817 TypeScript files. What changed, and what the bridge does:

   - One new notification, `thread/sample/textDelta`, answers `thread/sample`,
     which the bridge never calls, so it is ignored (`event-reducer.ts`).
   - The model's question tools moved. `defer_async_user_messaging` is stable
     and on, so the model is offered `request_user_input_async` and
     `send_message_to_user_async` (in `functions`, or deferred in a
     `message_user` namespace for models whose catalogue entry says so)
     rather than `request_user_input`. An async question returns at once and
     reaches the bridge as an `agentMessage` with `delivery: "async"` and
     `questions`, which it already renders as a transcript question; the
     blocking `request_user_input`, bare or namespaced, still arrives as
     `item/tool/requestUserInput` and parks the card
     (`live-request-user-input.test.ts`). Its handler still sets
     `is_blocking: mode == ModeKind::Plan`.
   - `defer_goal_tools` is stable and on: the goal tools are no longer
     declared up front but listed as a deferred `goals` namespace. The
     bridge's `features.goals=false` still removes them;
     `live-network-lock.test.ts` now recognises either form in its control.
   - `omit_skill_descriptions` is stable and on: the model sees each skill as
     `- <name>: (file: …)` without its description. The project-trust and
     coordinator-skills canaries now ride in skill names.
   - `thread/read(includeTurns)` on a thread no user message has indexed
     yet answers `turns: []` instead of "list_turns is not supported yet";
     the engine returns it as is, and the refusal fallback stays for older
     binaries (`live-contract.test.ts` pins the new answer).
   - `SpendControlLimitSnapshot` gained `unit` (`credit` or `usd`), and
     `limit` may be `"unlimited"` with `remainingPercent` fixed at 100. The
     bridge drops the spend window for an unlimited cap instead of showing
     "0% used" (`spend-control.ts`), and the read allowlist passes `unit`
     and `"unlimited"` through. The shared window has no unit yet.
   - `Turn.clientTurnId`, `ThreadTurnsListResponse` summary turns,
     `ApprovalsReviewer` (eligible sessions now default to `auto_review`; the
     bridge always sends `user` or `auto_review` itself), new `PlanType`
     values, `AgentMessageModeration.promptWellbeingResults`,
     `McpServerStatus.httpUrl`, `ConfigRequirements.allowedModelProviders`,
     `imageMetadata` on image generations and dynamic-tool `outputSchema`
     are additive and unused; the bridge typechecks unchanged.
   - Features (`codex features list` in a temporary `CODEX_HOME`): no new
     `incremental_tools*` switch (all three still on by default, all three
     turned off by the bridge), `default_mode_request_user_input` still under
     development and off, `mcp_2026_07_28` still off,
     `local_thread_store_compression` still off, `goals` stable and on
     (turned off by the bridge), `skill_search` and `tool_search` removed.
   - `-c` / `--config` on the CLI rejects unknown keys (0.175.0);
     `app-server` skips that check. `codex cloud` and `codex apply` were
     removed; Orkestrator uses neither.
   - The Linux bubblewrap code was reworked, but
     `LINUX_PLATFORM_DEFAULT_READ_ROOTS` is unchanged, and the Linux runs of
     `live-contract`, `live-refused-calls` and `live-coordinator-skills`
     pass. Only `<environment_context>` reached a loopback request as a
     synthetic user block, and `live-resume-context.test.ts` still reloads
     only the prompts, so `CODEX_CONTEXT_FRAGMENTS` is unchanged (the scan
     of real rollouts was not run).

   On 0.177.1 (2026-12-11, Linux x86-64), every loopback contract above
   passes without credits: `live-contract` (16 pass, 3 credit-gated skips),
   `live-network-lock` (8, 3 skips), `live-project-trust` (4),
   `live-refused-calls` (3), `live-request-user-input` (4, the deadline
   case skipped), `live-resume-context` (3), `live-read-only-exec-rules`
   (4), `live-policy-amendment` (5, 4 skips), `live-coordinator-skills` (2),
   `live-github-credential` (1), `live-mailed-image-read` (2) and
   `live-read-only-reviewer-turn` (1). So do `verify:codex:protocol`,
   `verify:codex:mcp-live`, the notification replay and the
   disabled-skills slash probe (same result as 0.166.0). The Docker checks
   (`verify:codex:network-approval`, `verify:codex:network-card`), the
   10.5-minute question-deadline run and the credit-spending canaries were
   not run.

   On 0.173.0, every loopback contract above passes without credits
   (`live-contract`, `live-network-lock`, `live-project-trust`,
   `live-refused-calls`, `live-request-user-input`, `live-resume-context`,
   `live-read-only-exec-rules`, `live-policy-amendment`,
   `live-coordinator-skills`, `live-github-credential`,
   `live-mailed-image-read`, `live-read-only-reviewer-turn`), as does
   `verify:codex:mcp-live`. The Docker checks (`verify:codex:network-approval`,
   `verify:codex:network-card`) and the credit-spending canaries were not
   re-run.

   On Linux, `live-mailed-image-read.test.ts` reads a file beside a
   coordinator's grant as "No such file or directory" (bubblewrap does not
   mount it); 0.167.0 did the same, and the test now expects that text there.

   On Linux, Codex's bubblewrap sandbox (0.166.0 through 0.169.0) masks each
   denied directory with a read-only tmpfs, shallowest first and after the
   read grants. So a coordinator's `":tmpdir" = "deny"` inside its
   `":slash_tmp" = "deny"` (any `TMPDIR` under `/tmp`, such as
   `/tmp/user/<uid>` or a test process's `/tmp/ork-test-tmp-*`) fails every
   sandboxed call with `bwrap: Can't create file <TMPDIR>: Read-only file
   system`, AGENTS.md loading at `thread/start` included. A checkout under a
   denied directory is also unreadable (`Permission denied`). The bridge
   leaves out exactly the Linux denials that would do either
   (`codexCoordinatorTmpDenials`); `":root" = "deny"` still hides both
   directories, because Linux's `:minimal` binds only system directories.
   After a Codex bump, re-check that `:minimal` list
   (`LINUX_PLATFORM_DEFAULT_READ_ROOTS` in `linux-sandbox/src/bwrap.rs`) and
   run `live-contract.test.ts`, `live-refused-calls.test.ts` and
   `live-coordinator-skills.test.ts` on Linux (no credits); the last also
   proves a file beside the grants stays unreadable. Their coordinator
   fixtures launch Codex as the backend does, with the canonical executable's
   directory as the readable runtime root: on Linux, Codex re-executes
   itself inside bubblewrap for every command. The refused-write assertions
   expect each platform's own errno text: `Read-only file system` (EROFS)
   on Linux, `Operation not permitted` (EPERM) on macOS.

   Codex 0.153.3 defaults new durable threads to paginated history and eagerly
   writes their rollout header, but `thread/read(includeTurns=true)` returns
   `list_turns is not supported yet` until the first user message indexes the
   thread. The bridge accepts that as an empty thread only after a metadata read
   confirms the untouched, idle start snapshot; keep that live assertion when
   reviewing later versions because it protects at-most-once dispatch recovery.
   0.177.1 answers that read with `turns: []` itself; the live contract now
   pins that answer beside the untouched snapshot, and the fallback stays.
7. Replay committed notification recordings:

   ```bash
   bun test bridges/codex-bridge/src/app-server/notification-replay.test.ts
   ```

   Unknown methods or unsupported item types require an adapter decision. Do
   not update a snapshot until the rendering change is understood. If recording
   new fixtures, remember that raw recordings can contain prompts, file contents,
   absolute paths, credentials, and tokens; run
   `scripts/scrub-codex-recording.ts`, use `--strip-content` when appropriate,
   and inspect the diff before committing.
8. Re-prove the MCP editor's Codex rules on the new binary, without
   credentials:

   ```bash
   CODEX_CLI_PATH=/absolute/path/to/new/codex mise run verify:codex:mcp-live
   ```

   It compares `codex mcp list --json` in throwaway homes with the catalogue:
   project trust (`codexProjectTrust` in `native-policy.ts`: exact
   `[projects."<path>"]` keys, worktree then main checkout), field-by-field
   merging of same-name entries (`codexMergedStatus` in `catalog.ts`), and
   which files are sources. A failure means the editor's Codex rows no longer
   match what Codex loads; fix the mirror and the table in
   [`mcp-management.md`](../architecture/mcp-management.md) before bumping.
9. Search for the old version literal. Runtime comments marked “Verified
   against codex …” need to be revalidated before their version is changed.
   Test fixtures and fake user-agent strings do not all need to track the pin;
   update them only when the assertion is intended to represent the current
   binary.

### Signed-in checks at the 2026-11-28 pins (Codex)

From the 2026-11-28 signed-in run on Mac B (see the Claude section's [signed-in checks](#signed-in-checks-at-the-2026-11-28-pins) for the profile, pins and evidence). Codex 0.169.0 on the host's ChatGPT login (the profile's
access-only snapshot). Billed: 7 Codex turns, plus one sub-agent child turn.

- **Web-search canary** (1020 (retired) task 9 step 3): pass (33.1 s).
  `live-network-lock.test.ts` with `RUN_LIVE_CODEX_APP_SERVER=1
  RUN_LIVE_CODEX_WEB_SEARCH_CANARY=1`, the profile's managed binary as
  `CODEX_PROTOCOL_BINARY` and its restricted `CODEX_HOME`, so the canary
  copied the snapshot, not `~/.codex/auth.json`. No saved result log was
  available in the run artifacts.
- **Rollout user-segment scan of the real `~/.codex/sessions`** (1020 step 4):
  not run; reading `~/.codex` needs the user's OK.
- **Tool hints on an MCP approval** (1031 (retired) task 12): pass. A stdio
  MCP server added to the profile's own `CODEX_HOME/config.toml` declares
  `wipe_scratch` with `destructiveHint: true`. On `gpt-5.6-luna`, in an
  environment under an Ask policy, the card read "MCP server needs input ·
  Allow the qa-hints MCP server to run tool "wipe_scratch"?" with a
  Destructive tag (`qa-codex-mcp-approval-card.png`).
- **Model and effort switch, sub-agent card, compaction** (1031 task 9 step 3):
  the switch from `gpt-5.6-luna`/low to `gpt-6-luna`/medium applied and the
  next reply was labelled GPT-6-Luna. A `spawn_agent` child showed as an
  "AGENT Euclid · Finished" card, and its reply was relayed. **Compaction
  failed (bug candidate).** `/compact` held the session for the bridge's
  five-minute backstop (`DEFAULT_COMPACTION_TIMEOUT_MS`), then ended with "Turn
  failed: Codex never reported that compaction finished. The session was
  released." No compaction row was written, and `session prompt --wait` timed
  out at five minutes. The bridge ends a compaction only on
  `thread/compacted`, which the 0.169.0 generated protocol marks "Deprecated:
  Use `ContextCompaction` item type instead"
  (`ContextCompactedNotification.ts`). Whether 0.169.0 still sends it was not
  checked. The transcript captures are in
  `output/visual-previews/qa-codex-switch-subagent-compact.png` and
  `output/visual-previews/qa-codex-compact-failed-details.png`. Fixed in
  code on 2026-11-30: the bridge now finishes a compaction on a completed
  `contextCompaction` item and still accepts `thread/compacted`, finishing
  once whichever arrives first (`app-server-runtime-compaction.ts`). That is
  covered by scripted app-server events only; a live `/compact` on 0.169.0
  has not been re-run.

See `docs/architecture/agent-engines.md` for the architectural and
safety constraints behind this process. Upstream release source:
[OpenAI Codex](https://github.com/openai/codex).

## OpenCode

OpenCode is 2.x only: its one pin is the toolchain's `opencode2`, upgraded as
described below. The OpenCode 1.x pin (`PINNED_TOOLCHAIN_VERSIONS.opencode`,
`OPENCODE_CLI_VERSION`), its `@opencode-ai/sdk` mirror and their upgrade steps
were retired with 1.x; the last version of this section is in
`git show 5f4e27b1c:docs/development/upgrade-agents.md`.

### OpenCode 2.x (`opencode2`)

OpenCode 2.x is the `opencode` platform's only binary, pinned under the
toolchain name `opencode2`, the name it had while it was pinned beside 1.x
(to-do 0008, retired: `git show 17d28238c:docs/todo/agent-engines/0008-opencode-v2.md`), so installed toolchain
directories stay where they are.

- `PINNED_TOOLCHAIN_VERSIONS.opencode2` in `packages/toolchain/src/manifest.ts`
  and `OPENCODE2_CLI_VERSION` in `docker/Dockerfile`. There is no SDK pin: the
  2.x client is the backend's own (`apps/backend/src/core/opencode2/`), not
  `@opencode/client`.
- Artifacts are the per-platform npm packages `@opencode/cli-<target>`
  (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`; the optional
  dependencies of `@opencode/cli`), fetched from `registry.npmjs.org`. The
  executable is `package/bin/opencode` in each tarball and is installed as
  `opencode2`, never as `opencode`: that name on `PATH` is the user's own
  install. Use the glibc builds; the `-musl` and `-baseline`
  variants are not used. The darwin binaries are published validly signed, so
  `repairInvalidMacSignature` is not set and the installed bytes are the
  upstream bytes.
- The container installs it root-owned at `/opt/opencode/bin/opencode2`,
  reached as `/home/node/.opencode/bin/opencode2` (`OPENCODE2_CLI_PATH`),
  checks it with `--version` at build time and records it as
  `agents.opencode2` in the image manifest. A terminal's `opencode` is the
  wrapper `docker/opencode-cli.sh`, which defaults `OPENCODE_DB` to the
  server's database; the build checks it reports the same version.
  `OPENCODE_DISABLE_AUTOUPDATE=1` is set image-wide.
- The 2.x provider (`apps/backend/src/core/opencode2/`) launches it for every
  OpenCode session, local and in containers, so a bump also reruns the 2.x
  live set (step 8).

To bump it:

1. Confirm all four `@opencode/cli-<target>@<version>` packages are published
   (`npm view @opencode/cli-linux-x64@<version> version`, and so on).
2. Set the version in `PINNED_TOOLCHAIN_VERSIONS.opencode2` and
   `ARG OPENCODE2_CLI_VERSION`.
3. Record each target's archive and executable size and SHA-256. The live
   verifier downloads the tarballs the manifest's URLs name and prints them:

   ```bash
   RUN_LIVE_TOOLCHAIN_ARTIFACTS=1 \
     bun scripts/verify-toolchain-artifacts.ts --emit --tool=opencode2
   ```

   To cross-check by hand, in an empty directory per target:
   `npm pack @opencode/cli-<target>@<version>` (archive: `stat` and
   `shasum -a 256` of the `.tgz`), then `tar -xzf` it without running any
   install script and hash `package/bin/opencode` the same way (executable).
   The two must agree with the verifier's output.
4. Paste the values into the four `openCode2Artifact(...)` calls, and copy the
   two `linux` archive digests into the Dockerfile's `OPENCODE2_SHA` branches
   (`amd64` is `linux-x64`, `arm64` is `linux-arm64`); `version-drift.test.ts`
   holds them to the manifest.
5. Assert the manifest against fresh downloads (the same command without
   `--emit`). On macOS, check the darwin binary still verifies
   (`codesign -v <extracted binary>`); if it does not, set
   `repairInvalidMacSignature` on the darwin entries and drop nothing else.
6. Prove the install path end to end with a temporary data directory, never the
   app's own (`mise run toolchain:install` repoints the real app's toolchain):
   call `installPinnedToolchains({ dataDir: <temp>, tools: ["opencode2"] })`
   from `packages/toolchain/src/install.ts` with `HOME` and `XDG_*` pointed
   into the same temporary directory. It downloads, verifies, probes
   `--version` (2.5.1 prints `opencode v2.5.1`) and activates. 2.x's
   `--version` creates its XDG directories and a log file but no database.
7. Run `bun test ./tests/unit/version-drift.test.ts ./tests/unit/download-agent.test.ts --parallel=2`.
8. Run the 2.x live set against the new binary. Every test starts its own
   `opencode serve` under a temporary `HOME`/`XDG_*`/`OPENCODE_DB` with a
   scripted local model, so it needs no credentials and makes no billed turn:

   ```bash
   OPENCODE2_CLI_PATH=/absolute/path/to/extracted/package/bin/opencode \
     mise run verify:opencode2:live
   ```

   It covers launch and health, the provider (dispatch, steer, activity,
   interrupt, close), interactions, transcript and features, MCP, workflow
   connections, the user's configuration, coordinators, routing, the container
   plugins and package cache, the event-stream silence watchdog, and the
   qualification checks (an exact input retry, a turn nobody reads, a server
   restart under a live provider, archive and restore). The real-stack half
   is the idle-observation spec's OpenCode cases on fake models
   ([agent-testing.md](agent-testing.md)), run against a disposable profile by
   `ORKESTRATOR_AGENT_TEST_PROFILE=<profile> mise run verify:opencode2:real-stack`
   (the profile started with `--fixture --no-agent-credentials
   --agent-platforms opencode --headless`), and its container half by
   `ORKESTRATOR_AGENT_TEST_PROFILE=<profile> mise run verify:opencode2:container`
   (the same profile with `--fixture-environments local,container`, the image
   rebuilt for the new pin, and on a host whose firewall drops container
   traffic to the profile, a `mise run docker:disposable -- start
   --host-loopback` daemon whose `DOCKER_HOST` both commands use), which adds
   a preserving rebuild that must keep `opencode2.db`. The checks these
   replaced are listed in
   [agent-engines.md](../architecture/agent-engines.md#maintaining-the-opencode-integration). If
   `opencode2-silence.live.test.ts` fails, the server's `: heartbeat` interval
   (15 s at 2.2.6, measured again at 2.3.0: still 15 s; the 2.3.1, 2.4.4 and
   2.5.1 live sets passed it unchanged) has changed: measure
   it again and set `OPENCODE2_EVENT_STREAM_SILENCE_MS`
   (`opencode2/stream-silence.ts`) to about three missed heartbeats plus 5 s.
9. Re-read what the new release changed against what the provider assumes:
   - `OPENCODE2_FLAGS` (`opencode2/server.ts`) names every key of
     OpenCode's own `src/config/flag.ts` (under its `packages/schema/`) at the
     tag; a new one is off unless
     named, so decide and name it. A name OpenCode no longer knows is
     ignored, so drop a removed flag rather than leave it looking like a
     setting (`server.test.ts` lists the keys). A behaviour that moved from a
     flag to a configuration key (2.3.1's `compaction.background`, 2.4.0's
     `automations`) is decided in the same place: leave OpenCode's default
     or set it (`OPENCODE2_FORCED_CONFIG` in `opencode2/user-config.ts` sets
     a key in every configuration mirror), and say what it costs.
   - Tools the read-only boundary must deny (`OPENCODE2_READ_ONLY_RULES`,
     `opencode2/permissions.ts`): a renamed tool is mapped to its new name
     only in configuration files, never in a session's rules.
   - Diff the tags' `openapi.json` (in OpenCode's `packages/protocol/`; paths and methods, then
     the schemas of the rows and routes the client reads). 2.2.6 to 2.3.0
     added and removed no route.
   - Request handlers that wait for plugins: since 2.4.0 none does (2.2.7
     to 2.3.x still held the model routes up to 5 s), so anything that
     needs a plugin loaded (the container warm before the socket is
     recorded, the command catalogue after a location reload, a model list
     read empty in a fresh location, `readOpenCode2ModelCatalogue`) waits
     through `OpenCode2Client.awaitPlugins` (`GET /api/plugin`).
   - The package cache layout (`OPENCODE2_PACKAGE_LAYOUT_VERSION`,
     `opencode2/package-cache.ts`): the npm service and the provider import
     (`@ai-sdk/<name>` → `@ai-v6`), then
     `opencode2-package-cache.live.test.ts`.
   - Sub-agents: the `subagent` tool, its report (`subagent-completion.ts`,
     wrapped by `session/background-result.ts` since 2.4.0) and what
     `opencode2-subagents.live.test.ts` asserts.
   - Background shells: the shell tool's timeout and `background` handling
     and its report (`tool/plugin/shell.ts`, `shell/result.ts`
     `notification`), the background job list the provider reads
     (`GET /api/experimental/job`, experimental upstream, `Job.Info`) and
     `DELETE /api/shell/{id}`, which a stop uses; then
     `opencode2-shell-timeout.live.test.ts`.
   - How a shell command is split and checked (`shell/scan.ts`,
     `shell/parse.ts`, `shell/permissions.ts`): a reviewer's rules and guard
     (`opencode2/policy-rules.ts`, `review-shell-plugin.ts`) rely on it, and the
     guard hands Git its settings in an `export` the check must go on dropping;
     then `opencode2-review-shell.live.test.ts`, which refuses a binary that is
     not the pin.

At 2.3.0 (re-checked 2026-11-17, Linux x64, all without a login): the live
set passed (52 tests in 20 files, the new `opencode2-subagents.live.test.ts`
included), after two changes 2.2.7 forced. `/api/agent` no longer waits for plugins, so
the container warm now waits for the credential plugin to be listed active
before the server's socket is recorded (the server turned non-dumpable about
250 ms after `/api/agent` answered), and a location reload waits for its
plugin list to refill (the commands reappear with it). 2.3.0 added the flags
`shell_timeout_background`, `console_watches` and `mcp_events`, all named off.
Sub-agents now always run in the background (anomalyco/opencode#63382): the
call returns at once with `metadata.status: "running"`, the parent's run
settles while the child works, and each time the child goes idle a
`<subagent>` `synthetic` row (`metadata: { source: "subagent", childID,
state }`) reaches the parent and wakes it into a run with no prompt;
interrupting the parent no longer stops its children, and a stopped child's
`cancelled` report wakes the parent too; a plain server restart does not
resume a running child. How Orkestrator maps that is in
[agent-engines.md](../architecture/agent-engines.md#maintaining-the-opencode-integration).
The `real-stack` and `container` halves were not re-run for 2.3.0 (they need
a dev:test profile and an image built for the pin).

At 2.3.1 (checked 2026-11-18, Linux x64, all without a login): the live
set passed (21 files, the new `opencode2-shell-timeout.live.test.ts`
included) with no other change to the provider.
2.3.1 removed the flags `shell_timeout_background` and `background_compaction`,
renamed `schedules` to `automations` (the old name still read as an alias) and
added `video_generate` and the opt-in-only `full_codemode`; all are named off
except `todo`. A foreground shell command still running when its timeout
expires (120 s, also for a `timeout: 0` call) now always moves to the
background: the call returns `metadata.status: "running"`, the run settles,
and when the command ends a `<shell>` `synthetic` row (`metadata: { source:
"shell", shellID, jobID, state }`) is admitted to the session and wakes it into
a run with no prompt. Orkestrator treats it as it treats a background
sub-agent (activity `working`, workflows wait for the woken run, a stop
terminates it through `DELETE /api/shell/{id}`; see
[agent-engines.md](../architecture/agent-engines.md#maintaining-the-opencode-integration)),
and `opencode2-shell-timeout.live.test.ts` qualifies it. Background
compaction became the configuration key `compaction.background`, on by
default; the launcher leaves it at that default (`OPENCODE2_FLAGS` in
`opencode2/server.ts` documents what an unused speculative summary costs). The
OpenAPI diff adds and removes no route the client calls (schedules became
automations, video generation and blob routes were added) and changes no
schema it reads; the message, inbox and event schemas are unchanged. The
database path rule and the provider package layout are unchanged (see
`OPENCODE2_PACKAGE_LAYOUT_VERSION` and `PROVIDER_STATE_TRACED_VERSIONS`). 2.3.1
also reads `CLAUDE.md` again where a directory has no `AGENTS.md`, and
`~/.claude/CLAUDE.md` when the global `AGENTS.md` is missing; Orkestrator does
not set `OPENCODE_DISABLE_CLAUDE_CODE`, so the user's own
`~/.claude/CLAUDE.md` (on the host, and the copy a container stages) reaches
OpenCode sessions whose global configuration has no `AGENTS.md`. The
`real-stack` and `container` halves were not re-run for 2.3.1.

At 2.4.4 (checked 2026-12-03, Linux x64, all without a login): the live set
passed (55 tests in 21 files) after four changes the release forced.

- **Flags.** 2.4.0 shipped automations, video generation and MCP events and
  removed the flags `automations`, `video_generate` and `mcp_events` (the
  binary's registry no longer has them, so they were dropped). 2.4.1 to
  2.4.4 added `model_speeds`, `codemode_agents`, `machines`, `home_memory`,
  `project_overlay`, `opencode_api`, `mcp_resilience`, `mcp_skills`,
  `compaction_jobs`, `sqlite_fts`, `google_ai_plan` and
  `browser_stream_tunnel`; all are named off (`model_speeds` stays off until
  it graduates). Only `todo` is on.
- **Automations off.** Automations are now the top-level key `automations`,
  on by default. Every configuration mirror Orkestrator writes (host, coordinator,
  container, terminals) sets `"automations": false`, even when the user has
  no configuration (`OPENCODE2_FORCED_CONFIG`). Managed servers and terminals
  enforce the opt-out in the inline layer. The credential-isolated container
  launcher disables project config and applies the opt-out to its filtered copy.
- **Reports.** Every background report is now
  `<background-result kind="subagent|shell|image|video|codemode" …>`
  (`session/background-result.ts`); the metadata is unchanged. The
  transcript reads both the new and the 2.3.x tags, so older sessions still
  fold.
- **Model list.** The model routes no longer wait for plugins, so the first
  read in a fresh location is empty for about 200 ms. An empty list is read
  again after `awaitPlugins` (`readOpenCode2ModelCatalogue`). Host work without
  a session waits for the plugins before its first read
  (`withOpenCode2HostDatabaseServer`), because the list can also be partial and
  the integration routes answer the same way (measured on 2.6.6).
- **Read-only boundary.** `experimental_image_generate` became
  `generate_image`, and `generate_video` is offered whenever a provider has a
  video model. 2.4.0 maps the old name only in configuration files, so a
  read-only turn now denies both new names. Video generation is otherwise on;
  its background jobs are not yet tracked as background work.

Other 2.4.x changes:

- **Usage.** Since 2.4.4 `message.tokens` are context-sized
  (anomalyco/opencode#67833): `input + cache.read + cache.write` is the
  prompt the model saw, also after Anthropic's refusal fallback, which 2.3.x
  counted about twice. `cost` stays billed. `opencode2/usage.ts` reads the
  gauge from the newest row and the totals from the session, so nothing is
  counted twice and it needed no change.
- **GitHub Copilot.** Copilot reads `COPILOT_GITHUB_TOKEN` (an `env`
  sign-in method), no longer `GITHUB_TOKEN`. The host server inherits the
  backend's environment, so a `COPILOT_GITHUB_TOKEN` there reaches it. A
  container server starts with the GitHub variables unset (under `env -i`
  on an `opencode2-launch=1` image), so Copilot there uses the handed-over
  OAuth login. Before 2.4.0 a host `GITHUB_TOKEN` also signed Copilot in;
  it no longer does.
- **OpenAPI.** No route the client calls changed. New routes include
  `POST /api/experimental/job/{id}/cancel` and the blob, machine, push and
  space routes; `GET /api/experimental/blob/{id}` was replaced. `Job.Info`
  gained `kind: "video"`. The message, inbox and synthetic schemas are
  unchanged.
- **Package layout.** The layout is unchanged (`OPENCODE2_PACKAGE_LAYOUT_VERSION`
  is now 2.4.4). `npm.ts` adds plugin self-updates and a
  `<generation>.rejected` marker, and the `@ai-v6` mapping is kept.
- **Preserved state.** The database path rule, sessions-only-in-the-database
  and `snapshot/` as revert history are unchanged. `<data>/blobs/` (the
  experimental Blob API, 7-day expiry) already existed at 2.3.1. The
  re-trace leaves `PROVIDER_STATE_TRACED_VERSIONS.opencode` to be moved to
  2.4.4.

The `real-stack` and `container` halves were not re-run for 2.4.4.

At 2.5.1 (checked 2026-12-11, Linux x64, all without a login): the live set
passed (58 tests in 21 files) after one change the release forced.

- **Flags.** 2.4.5 to 2.5.1 removed `mcp_resilience` (dropped MCP servers now
  always reconnect on the next call) and `google_ai_plan` (Google AI Ultra
  sign-in is now on in releases), so both left `OPENCODE2_FLAGS`. 2.5.1
  ignores a flag name it does not know: a server started with
  `-mcp_resilience,-google_ai_plan,-not_a_flag` came up and answered
  `/api/info`, so leaving them would not have broken a launch, only looked
  like a setting. The new flags `model_promotions`, `codemode_repl`,
  `litellm`, `identities`, `rich_media`, `mcp_apps` and the opt-in-only
  `env_secrets` are all named off; only `todo` is on. `model_speeds` is still
  in the registry (now opt-in only) and stays named off.
- **A declined permission is a stop.** 2.5.0 ends the run as a user stop when
  a permission is declined (anomalyco/opencode#68079); 2.4.x failed the call
  and carried on. The run settles `interrupted`, and a steer held behind the
  card stays in OpenCode's inbox, undelivered, until the next prompt. The
  provider applies its stop rule (to-do 8100 (retired)) on an acknowledged
  decline, even if the pending-card read fails. Denial and withdrawal share
  the input admission lock. If withdrawal fails, the next admission retries
  cleanup before it sends input. Withdrawn user steers read `absent`. Mail
  and queued steers stay and the next run delivers them first
  (`opencode2/interactions.ts`, `opencode2-steer-cards.live.test.ts`,
  `concurrency.test.ts`). A duplicate permission reply now answers 409
  (#68073); the adapter already treats any 4xx other than 404 as a definitive
  refusal and reconciles from the pending list.
- **Google AI Ultra.** The `google-ai-plan` integration (`google-ai-plan.ts`
  at the tag) stores its DPoP key pair and nonce under the credential's
  `metadata`. The container hand-off never carries them:
  `legacyLoginFromOpenCode2` keeps only an OAuth login's account fields, and
  `restrictProviderAuthEntries` strips `dpopKey`/`dpopNonce` and the refresh
  token anyway (see
  [Re-check OAuth refresh-token rotation](#re-check-oauth-refresh-token-rotation)).
  A container's copy is filed under method id `oauth`, which has no refresh
  implementation for that integration, so the container uses the access token
  until it expires and never tries a refresh.
- **Read-only boundary.** The new tools are `cancel` (behind
  `full_codemode`, off), `env_secret` (behind `env_secrets`, off) and
  `classify`, a codemode-only model call that changes nothing; no rule
  changed.
- **OpenAPI.** No route was removed. Added: the experimental `secret`
  routes, `machine/file/*`, `session/{sessionID}/context/{raw,usage}`,
  `automation/{automationID}/run` and `mcp/{server}/app/{call,resource}`.
- **Package layout.** Unchanged (`OPENCODE2_PACKAGE_LAYOUT_VERSION` is now
  2.5.1): `sdk-factory.ts` is identical and keeps the `@ai-v6` mapping;
  `npm.ts` only adds `installs()`.
- **Preserved state.** `database/path.ts` is identical at the two tags and the
  binary still resolves `OPENCODE_DB` as a full path; 2.5.x's new migrations
  are in the same database and `snapshot/` is unchanged.
  `PROVIDER_STATE_TRACED_VERSIONS.opencode` is 2.5.1.

The `real-stack` and `container` halves were not re-run for 2.5.1.

### Signed-in checks at the 2026-11-28 pins (OpenCode)

From the 2026-11-28 signed-in run on Mac B (see the Claude section's [signed-in checks](#signed-in-checks-at-the-2026-11-28-pins) for the profile, pins and evidence). OpenCode 2.3.1 on the host's `opencode` and `opencode-go` API keys.
Billed: 5 OpenCode turns, plus one sub-agent child turn.

- **`close-retention-live.spec.ts`** (1031 (retired) task 9 step 2): pass
  (17.9 s, `opencode-go/deepseek-v4.1-flash`). After the close, the reload and
  the resume, the reply proved the same conversation continued. Results:
  `output/agent-testing/qa-signin-close/browser/results.json`.
- **Model and effort switch, sub-agent card, compaction** (1031 task 9 step 3):
  all pass. The switch from `deepseek-v4.1-flash`/low to `opencode-go/hy4`/high
  applied. A task-tool sub-agent card appeared, and its "pong" was relayed.
  `/compact` added a compaction row. No saved capture was available for this
  step.
- **`slash-command-inactive.spec.ts`** (1020 (retired) task 9 step 3): not run.
  The spec supports only `codex` and `claude`
  (`ORKESTRATOR_AGENT_TEST_SLASH_PROVIDERS`), so it cannot run for OpenCode,
  Cursor, Grok or Pi as the item asks.

Upstream references: [OpenCode releases](https://github.com/anomalyco/opencode/releases)
and [OpenCode SDK documentation](https://opencode.ai/docs/sdk/).

## Pi

### Where the contract lives

Pi is pinned in three places that must move together, because the SDK the
bridge drives and the `pi` binary a terminal tab runs are the same program
published two ways:

- `bridges/pi-bridge/package.json` — `@earendil-works/pi-coding-agent` and the
  two packages it exposes types from (`@earendil-works/pi-ai` and
  `@earendil-works/pi-agent-core`). `@earendil-works/pi-server`, which the
  `0.85.0` entry point imported without declaring, is no longer pinned or
  vendored: no published SDK file had imported it since `0.85.1`, and Pi
  `1.2.0` removed the experimental server stack and stopped publishing it.
  Check on each bump that every `@earendil-works/*` package an SDK file
  imports (`pi-tui`, `pi-mcp`, `pi-codemode` as of `1.4.0`,
  `pi-telemetry` through `pi-ai`, and `pi-schema` through `pi-ai` and
  `pi-agent-core` since `1.5.0`, which replaced their TypeBox dependency) is a
  declared dependency of the package that
  imports it, which is what the vendor step follows — the `0.85.0` failure
  mode was an undeclared import. Rechecked at `1.8.0`: the same set, all
  declared (`pi-mcp` also supplies the shared `mcpServers` validator, and
  `pi-ai` still imports `pi-telemetry` although 1.7.0 removed install
  telemetry from `pi`). Rechecked at `1.9.1`: the same set, all declared and
  all published at `1.9.1`. Rechecked at `1.11.0`: the same set, all
  declared.
- `packages/toolchain/src/manifest.ts` — `PINNED_TOOLCHAIN_VERSIONS.pi`
  and four `bundleIntegrity` records.
- `docker/Dockerfile` — `PI_CLI_VERSION` and the two Linux archive digests.

`tests/unit/version-drift.test.ts` enforces that all three agree, and that the
Dockerfile pins the same archive digests the manifest does.

The root `patchedDependencies` entry for Pi 1.11.0
(`patches/@earendil-works%2Fpi-coding-agent@1.11.0.patch`) checks cancellation
before the SDK mutates the tree and preserves the original leaf when writing a
branch summary fails. It has two hunks, both still needed at 1.11.0 (ported
from the 1.10.0 patch; only line offsets changed):

- `dist/core/agent-session.js`, `navigateTree`: return
  `{ cancelled: true, aborted: true }` when the summary's abort signal fired,
  inserted just before `// Switch leaf`. An extension summary and an empty
  summary input skip the summarizer, so without it a cancel during
  `session_before_tree` still moved the leaf.
- `dist/core/session-manager.js`, `branchWithSummary`: do not set `leafId`
  before `_appendEntry`, which advances the leaf itself and restores it when
  `_persist` throws.

1.8.0 refactored `navigateTree` around `resolveTreeNavigationTarget`: a user or
custom message moves the leaf to its parent, now also when it is the current
leaf (1.5 treated that as a no-op), and that message is summarized with the
branch left. The bridge's "at" switch re-branches onto the selected entry and
a summarized switch to a prompt is refused, so only a rewind of a reply-less
prompt at the leaf behaves differently: it now cuts the prompt.
On upgrade, check the new SDK's `navigateTree` and
`branchWithSummary`, then port or retire the patch and run the Pi bridge's
`branch-switch.test.ts` regressions and the "exact branch selection" tests in
`sdk-session.test.ts`.

### Procedure

1. Bump the three SDK dependencies in `bridges/pi-bridge/package.json`, then
   `bun install`, then regenerate the standalone package's Pi runtime (see
   [Bridges a backend-only host installs on demand](#bridges-a-backend-only-host-installs-on-demand)):

   ```bash
   bun packages/cli/scripts/lock-bridge-runtimes.ts
   ```

   Pin all three SDK packages at the **CLI's** version even when npm has a newer
   patch for some of them: `pi-ai` and `pi-agent-core` sometimes publish an
   extra patch (0.99.1) with no matching `pi-coding-agent` or `pi` release, and
   `pi-coding-agent` depended on them by `^` range. Since `1.3.0` Pi pins its
   own packages exactly, so that reason is historical; keep the exact pins
   anyway, so the SDK and the shipped binary stay on the set the release was
   tested with and a bump that misses one of the three fails to install.
2. Bump `PINNED_TOOLCHAIN_VERSIONS.pi` and `ARG PI_CLI_VERSION` to the same
   version.
3. Refresh the four artifact records. Unlike the single-file agents, Pi ships a
   bundle — the launcher reads its themes, docs, examples and a native helper
   module from beside itself — so each record carries a `bundleIntegrity` digest
   over the whole extracted tree as well as the archive and executable digests.
   `--emit` prints all of them:

   ```bash
   RUN_LIVE_TOOLCHAIN_ARTIFACTS=1 bun scripts/verify-toolchain-artifacts.ts --emit --tool=pi
   ```

   Paste the values in, then assert them:

   ```bash
   RUN_LIVE_TOOLCHAIN_ARTIFACTS=1 bun scripts/verify-toolchain-artifacts.ts --tool=pi
   ```

4. Copy the two `linux` archive digests into the Dockerfile's `PI_SHA` branches.
   They are verified by `sha256sum -c -` during the image build, so a version
   bumped without them fails `mise run docker:build` rather than shipping an
   unverified binary.
5. Review `bridges/pi-bridge/src/translate.ts` against the SDK's
   `AgentSessionEvent` union. This is the compatibility surface: a new event
   type degrades to "not rendered", which is safe but silent, so a bump that
   adds one is a bump that may quietly stop showing something. Since Pi 1.1 the
   bridge also reads three provider measurements here, so check they still
   exist: `agent_settled.aborted` (a run anyone aborted — the bridge, an
   extension's `ctx.abort()`, Pi itself — ends the turn cancelled, with a
   retryable `interrupted` structured result, instead of completed),
   `tool_execution_end.durationMs` (the card's `toolDurationMs`, nested
   `ctx.executeTool()` calls included) and `AssistantMessage.durationMs`
   (summed per turn into the usage row's `apiDurationMs`). Since 1.3 a call
   whose arguments were not a JSON object (`ToolCall.argumentsError`) fails in
   validation, before any `tool_call` hook, so the approval gate never parks
   it; it arrives as a `tool_execution_end` error with `{}` input and no
   `durationMs`, and the shared `toolError` carries Pi's text, received
   arguments included. `summarization_retry_*` (a compaction's summary
   request retried) render as the shared retry row, settled by
   `compaction_end`. `src/sdk-session.test.ts` drives a real SDK session over a
   scripted model stream for the behaviours a fake session cannot show.
   1.5.1 through 1.9.1 added no `AgentSessionEvent` and changed none of these
   fields (1.9.x added only a private `_promptModel` to the session). Since
   1.5.1 a cancel that lands while Pi lazily loads a provider or resolves its
   auth ends the response `aborted`, not `error`, so the turn ends cancelled
   rather than failed, which is the shared meaning. Since 1.6.0 every call of a
   tool batch that had not started when the run was aborted still gets a
   `tool_execution_start`/`tool_execution_end` pair, with the error result
   "Operation aborted" and no `tool_call` hook (so the approval gate never
   parks it), where 1.5 left those calls without a result.
6. Review `src/models.ts` against `Model` and `ThinkingLevel`. A new thinking
   level that is not in `THINKING_LEVELS` is simply never offered. Remember the
   rule is asymmetric: `xhigh` and `max` need an *explicit* mapping, while every
   other level is included unless mapped to `null`. Also recheck the ChatGPT
   login fallback (`chatGptLoginModelIds`): it reads the `openai-codex`
   provider's built-in catalogue as the list a ChatGPT login runs, newest id
   last, and relies on `ModelRuntime.isUsingSubscription`. The "ChatGPT login
   fallback against the pinned SDK" tests in `src/models.test.ts` fail if the
   catalogue stops starting on `openai/chat-latest`, stops covering the
   backend's ids, or the pick moves off `PI_CHATGPT_DEFAULT_MODEL`
   (`gpt-6.2-sol` since 1.8.0); a moved pick is fine only if
   Pi's own `defaultModelPerProvider["openai-codex"]` moved with it.
   At 1.5.0 the newest backend model became `gpt-6.1-terra` while Pi's own
   default for both ChatGPT providers stayed `gpt-6.1-sol`, so
   `chatGptLoginModelIds` now puts `PI_CHATGPT_DEFAULT_MODEL` first, and
   `models.test.ts` reads Pi's (unexported) `defaultModelPerProvider` table
   from `dist/core/model-resolver.js` and fails when a bump moves it. The
   `openai` catalogue now starts on `chat-latest` rather than `gpt-4`.
   At 1.5.2 both ChatGPT defaults are still `gpt-6.1-sol`; 1.5.1 moved other
   providers' defaults (`anthropic` to `claude-opus-5-5`, among others), which
   the bridge never reads, and renamed `openai-codex` back to "OpenAI Codex".
   `ThinkingLevel` and `Model` did not change. 1.5.1 added Copilot classifier
   models (`Microsoft-Decision-1`); a provider's `getModels()` returns chat
   models only, so the picker never offers them.
   1.6.0 made `gpt-6.2-sol` the default of `openai`, `azure` and
   `openai-codex`, so at 1.8.0 `PI_CHATGPT_DEFAULT_MODEL` is `gpt-6.2-sol`,
   which is also the newest id in the `openai-codex` catalogue (after
   `gpt-6.2-astra`). The `openai` catalogue still starts on `chat-latest`.
   GPT-6.2 Astra and Sol reject `none`/`minimal`, so Pi's
   `getSupportedThinkingLevels` leaves out `off` for them. Up to 1.8.0
   `ThinkingLevel` is unchanged and `Model` changed only in `compat` (Google).
   At 1.9.1 `ThinkingLevel` and `getSupportedThinkingLevels` are unchanged,
   both ChatGPT defaults are still `gpt-6.2-sol`, and `Model` only gained the
   optional `rank` and `label` (the picker does not read them yet). 1.9.0 added
   a Google AI Ultra login (`google-ai-ultra`, Gemini 4 models on the
   `google-interactions` API), which SDK sessions offer too
   (`model-runtime.js` registers it); containers get it access-only with its
   DPoP key stripped (see
   [Re-check OAuth refresh-token rotation](#re-check-oauth-refresh-token-rotation)).
   1.9.1 adds a `model` section to the system prompt that follows model
   switches, and Radius dropped its `balanced` virtual model.
   Since 1.7.0 `createAgentSessionServices` calls `ModelRuntime.getError()`
   and reports an invalid `models.json` as a `warning` in `diagnostics`, so a
   fake `ModelRuntime` that reaches it needs `getError`.

   1.5.0 also stopped a package that fails to install from failing the
   session: it is reported in `LoadExtensionsResult.warnings` instead, which
   `recordExtensionLoadDiagnostics` turns into a warning notice. A resumed
   session now runs in the working directory it recorded, not the caller's;
   the bridge's worktree and container paths are stable, so nothing moved.

   1.5.1 changed three defaults an SDK session inherits:
   - `cacheWarming` defaults to `"idle"`: Pi may refresh a prompt cache
     between runs (up to 30 minutes, only when it expects to save $0.05), and
     each refresh is a `usage` entry. The bridge's idle detach (10 minutes)
     disposes the session and with it the warmer. The turn cost is a delta of
     Pi's session sum (`cost-source.ts`), so a refresh between turns is
     charged to the next turn; the shared layer has no warming setting, and a
     user who wants the old behaviour sets `"cacheWarming": "streaming"` in
     Pi's global `settings.json`.
   - `steer()`/`followUp()` images are resized on delivery, with Pi's notes
     appended to the queued text. The bridge pre-sizes them to the model's
     profile (`readPromptImages`), so Pi's pass is a no-op and no note reaches
     the steer row.
   - Anthropic sessions use server-side message threads, falling back to a full
     request when the context changed (compaction, a rewind, a tool change).
     Nothing in the bridge depends on the request shape.

7. Re-verify the three SDK behaviours the bridge depends on, in
   `dist/core/agent-session.js`, rather than trusting the version in a comment:

   - **Preflight.** `prompt()` reports an accepted prompt through
     `preflightResult(disposition)` with `started`, `queued` or `handled` (0.99;
     0.87 passed a boolean and also called it with `false` before rethrowing). It
     is never called for a refusal, so refusal is only the rejected promise.
     `prompt.ts` treats any disposition as accepted. Since 1.2, `started` is
     reported from inside `_startRun`, after `_prepareRun` (auto-compaction,
     `before_agent_start`): the session already counts as busy there, an
     `abort()` in that window sets `_agentRunAbortRequested`, pre-empts the run
     at `agent_start` and waits for it to settle, while an `abort()` earlier in
     preflight (input handlers, auth) reaches nothing and is erased when
     `_startRun` resets the flag. That is why the bridge aborts both at once and
     on acceptance, and never awaits the startup abort. 1.5.1 moved the first
     stage into `_preparePrompt` without changing either stage, and counts it
     (`_promptPreflightCount`) so `navigateTree` refuses during preflight; a
     `prompt()` during a tree navigation is refused like one during compaction.
     The bridge already refuses a rewind while `dispatching` or `running`.
     1.8.0 split the stage after the input hooks: a prompt that finds a run
     streaming is queued by its `streamingBehavior` before model and auth are
     validated (`_queuePrompt`, which throws without one), and `isStreaming`
     is checked again just before `_startRun`, so a second `prompt()` that
     reaches an idle session in the same tick queues into the first run instead
     of failing with "Agent is already processing a prompt". The bridge's
     prompt claim already serialises its own prompts, and `started` is still
     reported from inside `_startRun`.
   - **Session directory.** Since 1.8.0 `SessionManager.open(path)` without a
     `sessionDir` creates new sessions (`/new`, `/fork`, `/clone`) in the
     default directory of the session's cwd rather than beside the opened
     file, and opening a session no longer creates its directory (the first
     write does). The bridge passes `sessionDirectory()` (`PI_SESSION_DIR`,
     which the backend always sets) to `open`, `create` and `list`, and its
     session list treats a missing directory as empty, so neither change moves
     anything.
   - **Steer and follow-up.** `steer()` and `followUp()` resolve to
     `queued` or `handled`. `handled` means an extension's `input` handler
     consumed the instruction, so no delivery event will follow; `handleSteer`
     removes its FIFO entry rather than let the next delivery be credited to it.
     Since 1.5.1 Pi also dequeues an image-only queued message on delivery; the
     steer route requires text, so the bridge never sends one.
   - **Reload and dispose.** Since 1.5.1 `reload()` throws while streaming or
     compacting, which `commandReloadBlocked` already avoids, and
     `AgentSessionRuntime.dispose()` (what `detachSession` calls) first aborts
     the session and waits for it to settle, then waits for credential writes
     in progress (`settleCredentialWrites`), so an OAuth refresh that has
     already spent a single-use refresh token is saved before shutdown. A
     shutdown during a running turn therefore waits for that turn to stop.
   - **Nested tool calls.** A call another tool made through `ctx.executeTool()`
     (how `codemode` scripts call tools) carries `parentToolCallId`, which
     `translate.ts` stamps as the shared `parentTaskUseId`. A resume has only
     the calling result's `nestedCalls` record (ids `<caller>/<n>`, no
     results), from which `replayNestedToolCalls` rebuilds the children.
   - **Resumed tool loadout.** Since 1.3 a resume restores the active tools
     the transcript recorded and activates extension tools it never
     mentioned, which is how an MCP server added after a session was saved
     reaches it on reattach.

   The `mcp.json` the bridge reads is Pi's own file, so `src/mcp-config.ts` must
   follow Pi's documented format (the `mcp.md` guide shipped inside the SDK package): `enabled: false`, `$NAME` /
   `${NAME}` values, `~/` and `cwd`. `resolveConfigValue` is not a public SDK
   export, so the bridge re-implements the variable rules and deliberately does
   **not** run `!command` values: an entry that needs one is skipped, as Pi skips
   an entry it cannot resolve. The merge follows Pi 1.0's loader
   (`dist/extensions/mcp/config.js`): an entry Pi's validator
   (`validateMcpServerConfig` in `dist/core/mcp-servers.js`; since 1.5.1 it
   checks the shared fields through `@earendil-works/pi-mcp`'s
   `validateMcpServerConfig` and `isMcpServerOverride` in `dist/config.js`,
   with the same rules) rejects hides
   nothing, a project override (no `command`, `url` or `type`) flips only the
   user server's `enabled`, names that differ only in `-`/`_` clash, and
   `auth: { provider }` on an HTTP server is refused in a project file and, in
   the user file, not launched (the bridge holds no Pi provider token).
   Since 1.4.0 the loader strips one leading UTF-8 BOM before parsing
   (`stripBom`); the bridge does the same, and the backend already does
   because its `TextDecoder` drops the BOM on decode, so an editor save writes
   the file back without one, as Pi's own editor does. A fixture needing bytes
   `JSON.stringify` cannot produce is a `RawMcpConfigText`. Since 1.8.0
   pi-mcp's validator rejects an entry whose `protocol` is neither `"auto"`
   nor `"2026-07-28"` (the stateless MCP revision); the bridge and the backend
   mirror reject it too. An explicit `"2026-07-28"` pins the bridge client's
   negotiation to that revision. The loopback test in `src/mcp.test.ts`
   covers discovery and tool calls with a stateless-only HTTP server.
   A `$schema` key is ignored by both.
   Re-read that loader on each bump, then run both parity tests over the
   shared fixtures in `src/testing/mcp-config-fixtures.ts`:
   `src/mcp-config-upstream.test.ts` loads the pinned package's own
   `loadMcpConfig` and fails when Pi's rules move (if the loader file itself
   moves, find it again), and
   `apps/backend/src/core/mcp-management/pi-mcp-parity.test.ts` holds the
   backend MCP catalogue (`markPiLoadRules` in `catalog.ts`, `piEntryShape`
   and `piLaunchBlock` in `codecs.ts`) to the bridge. A rule change goes into
   the bridge, the backend mirror and a fixture together; a deliberate
   difference from Pi gets a fixture with its `pi` reason. Pi's built-in
   `mcp`, `codemode` and `tool-search` extensions are loaded only by its CLI
   (`main.js`), never by an SDK session, so they do not collide with the
   bridge's own `orkestrator-mcp` extension; a Pi terminal tab does load them,
   which is why the MCP editor's Pi terminal guidance describes Pi's own
   loader. Confirm
   that with `rg -l builtInExtensions bridges/pi-bridge/node_modules/@earendil-works/pi-coding-agent/dist --glob '!*.map'`
   on each bump: at 1.8.0 and 1.9.1 it matches `main.js`, `extensions/index.*` and the
   CLI's own `bundle/` chunk, never `core/sdk.js`. 1.9.1 changed
   `dist/extensions/mcp/config.js` not at all; its `mcp.md` changes describe
   codemode's new `api()` lookup only.

   The resume list reads Pi's session files itself (`src/session-headers.ts`,
   to-do 5980) instead of calling `SessionManager.list`, which reads every
   file in full. Re-read `buildSessionInfo` and `list` in
   `dist/core/session-manager.js` on each bump; `src/session-headers.test.ts`
   fails when the reader stops agreeing with `SessionManager.list` on files
   the pinned SDK wrote, or when `CURRENT_SESSION_VERSION` moves past
   `KNOWN_SESSION_VERSIONS`. A new version needs the reader checked against
   it first: until then every list falls back to Pi's full read.
   At 1.9.1 `session-manager.js` is byte-identical to 1.8.0.
   At 1.8.0 `CURRENT_SESSION_VERSION` is still 3 and the entry format is
   unchanged; `buildSessionInfo` now checks the abort signal per line instead
   of passing it to the read stream, and the line reader no longer rescans
   long lines, neither of which changes what is listed. If Pi has
   shipped a bounded listing
   ([upstream request](../upstream-issues/pi-bounded-session-listing.md)),
   switch to it and retire the reader (5980 task 2).
8. Rebuild the vendored bridge and run its suite. Like the Claude and Cursor SDK
   bridges, the build keeps the SDK external and a `vendor` step copies it into
   `dist/node_modules` — the SDK compiles extension TypeScript with jiti and
   reads themes and templates from files inside its own package, neither of
   which a bundler can follow. A successful typecheck does not prove the
   distributable bridge is complete:

   ```bash
   bun run --cwd bridges/pi-bridge typecheck
   mise run build:pi-bridge
   bun test bridges/pi-bridge/src --parallel=4 --preload ./tests/setup-node.ts --preload ./bridges/pi-bridge/src/testing/test-isolation.ts
   ```

   The isolation preload keeps the suite out of the developer's `~/.pi/agent`.
   At 1.9.1 `ORKESTRATOR_TEST_TIER=all bun run --cwd bridges/pi-bridge
   test:bridge` runs 1041 tests in 66 files (1037 pass, 4 skipped live tests),
   the provider-replay corpus included (21 pass, 2 skipped).
   With `--parallel=4`, `state-revision.test.ts`'s observe-stream test can
   fail with "signal is not of type AbortSignal" (happy-dom's
   `AbortController` from the shared preload reaching `Bun.fetch`); it passes
   alone and in `test:bridge`.
   `bun run --cwd bridges/pi-bridge test:bridge` runs the default tier, which
   skips the files listed as slow, unless `ORKESTRATOR_TEST_TIER=all` is set.

9. Smoke-test one interactive Pi tab and one terminal tab, including a model
   switch, a compaction, and the inactive-environment path. Because Pi fronts
   the user's own providers, also confirm that the per-provider sign-in status
   still reports correctly for at least one signed-in and one signed-out
   provider.

### Signed-in checks at the 2026-11-28 pins (Pi)

From the 2026-11-28 signed-in run on Mac B (see the Claude section's [signed-in checks](#signed-in-checks-at-the-2026-11-28-pins) for the profile, pins and evidence). Pi 1.5.2, with the host's `openai-codex` subscription login and its
`opencode-go` key. Billed: 8 Pi turns. `--wait` exits 7 on every Pi turn with
"Completion of pi runs is not qualified", as `public-api/providers.ts` intends.
That is not a turn failure.

- **Signed-in session and `close-retention-live.spec.ts`** (1031 (retired)
  task 9 step 2): pass (14.5 s, `openai-codex/gpt-5.6-luna`). Results are in
  `output/agent-testing/qa-signin-close/browser/results.json`.
- **Model and effort switch** (1031 task 9 step 3): pass. The switch from
  `gpt-5.6-luna`/low to `openai-codex/gpt-6-luna`/minimal applied.
  No saved capture was available for the switch.
  **Sub-agent card:** not applicable. Pi exposes no sub-agent tool; its
  commands are `/compact`, `/goal` and `/subork`. **Compaction:** not
  exercised. After three short turns, one with a 100 KB attachment that the
  model read with `bash`, Pi refused with "Nothing to compact (session too small)"
  (HTTP 409 from the bridge), an expected refusal for a short session.
- **Bug candidate, Pi compaction card after refusal.** Each refused attempt
  unexpectedly added a `compact_context` card to the last assistant row. The
  symptom repeated within the same session. No separate capture of the card
  was available.
- **Lost write on a full disk** (1031 task 14): pass. The run used a 120 MB
  APFS image mounted at `output/qa-batch/mnt` (`hdiutil`, `nobrowse`), with only
  the new `qa-full` environment's `pi-bridge-sessions/<key>` linked onto it, and
  the image then filled with `dd`. A short reply still fit in the session file's
  last allocated block. A 300-word reply did not: the transcript showed the amber
  line "This conversation could not be fully saved. Resuming it may miss recent
  messages.", followed by Pi's "Turn failed" card (`qa-pi-full-disk-notice.png`).
  The image was detached and deleted afterwards.
- **Billed cost source** (1031 task 13): not run. No OpenRouter key is
  configured, and none was added; `totalFromProvider` is true only for
  OpenRouter.
- **`slash-command-inactive.spec.ts`** (1020 (retired) task 9 step 3): not
  run. The spec supports only Codex and Claude.

Upstream references: [Pi releases](https://github.com/earendil-works/pi/releases)
and [Pi SDK documentation](https://pi.dev/docs/latest/sdk).

## Cursor (SDK bridge)

`bridges/cursor-bridge` is the only engine for Cursor sessions. It drives
Cursor's TypeScript SDK in process and does not require a Cursor CLI.

### Where the SDK is used

`bridges/cursor-bridge/package.json` exact-pins `@cursor/sdk`.
`tests/unit/version-drift.test.ts` verifies that the pin is exact and that no
Cursor CLI artifact or Dockerfile version argument is reintroduced.

The compatibility surface is five files:

- `src/agent-session.ts` — `Agent` and `SDKAgent`. Constructs the agent, sends a
  turn, and owns cancellation.
- `src/translate.ts` — the `InteractionUpdate` union. This is the main surface:
  an update variant the SDK adds is simply not rendered, which is safe but
  silent, so a bump that adds one is a bump that may quietly stop showing
  something.
- `src/tool-rendering.ts` — the typed tool vocabulary, mapped onto the
  provider-neutral tool card. A new tool variant must degrade to a plain card,
  never throw; these branches run mid-turn on the SDK's own callback.
- `src/models.ts` — `ModelListItem` and `ModelSelection`. Only the `effort` and
  `fast` model *parameters* map onto shared composer controls; the pre-combined
  variants are deliberately ignored. A newly meaningful parameter is a decision,
  not an automatic mapping.
- `src/credentials.ts` — `Cursor`, `FileCredentialStore`, and
  `SdkCredentialStore`, plus the login flow `src/login-cli.ts` runs as a
  short-lived `--login` child.

### Why the build keeps the SDK external

`bridges/cursor-bridge/scripts/vendor.ts` stages `@cursor/sdk` and its whole
runtime closure into `dist/node_modules`, and the build passes
`--external @cursor/sdk`. Both halves are load-bearing and neither is visible to
a typecheck:

- The SDK's ESM build code-splits into numbered chunks it loads with dynamic
  `import()`. A bundler inlines the static graph but cannot follow those, so a
  bundled bridge starts, serves routes and mints a login URL — then dies with
  `Cannot find module './401.js'` the first time a lazy path runs.
- The flat build that bun's `bun` export condition selects imports its
  dependencies by bare specifier, and finds its native platform package
  (ripgrep, the sandbox helper, the tree-sitter grammars) by walking up from the
  entry script for `node_modules/@cursor/sdk-<platform>/`.

The closure is walked rather than hard-coded, so a new transitive dependency is
staged automatically — but a new *platform* package name is not.
`bridges/cursor-bridge/src/build-output.test.ts` checks the built bundle's shape,
and skips itself when `dist/` is absent. There is no CI job that builds this
package, so on a clean checkout those assertions do not run at all. Build before
trusting a green result.

### How to upgrade the Cursor SDK

1. Set the exact version of `@cursor/sdk` in
   `bridges/cursor-bridge/package.json`, then refresh the root lockfile:

   ```bash
   bun install
   ```

   Confirm `bun.lock` resolves the intended version and note which
   `@cursor/sdk-<platform>` optional packages it brought in. There is no CLI
   pin, no `scripts/download-*.sh`, no manifest entry, and no Dockerfile `ARG`
   to mirror. The diagnostic seam patch does have to move with it: `bun install`
   only warns that the old patch no longer applies, so regenerate it with
   `bun patch` against the new bundle, using the
   [bindings described above](#what-is-enforced-and-what-is-not). The
   version-drift and `sdk-diagnostics` tests fail until it is done.
   The standalone package carries its own copy of the pin and the
   patch registration; regenerate it once the patch for the new version is in
   place (see
   [Bridges a backend-only host installs on demand](#bridges-a-backend-only-host-installs-on-demand)):

   ```bash
   bun packages/cli/scripts/lock-bridge-runtimes.ts
   ```
2. Review the five compatibility files above against the new type definitions.
   Pay particular attention to `InteractionUpdate` variants and tool cases added
   upstream: both degrade silently by design. (`HANDLED_UPDATE_TYPES` in
   `src/translate.ts` makes a new update type fail the typecheck; a new tool
   case only shows in the bundle's public tool-call conversion, so diff its
   `case"...ToolCall"` labels too.) Also read `SteerAckOutcome` in `run.d.ts`:
   `handleSteer` in `src/http.ts` must count every outcome that means "the
   text was taken" as delivered, or the caller sends it again.

   Re-read `JsonlLocalAgentStore`'s run-event class in the bundle too
   (efficiency item 2006, B-1). `src/run-event-log.ts` replaces its
   `runEvents.append` with an append-only writer and must keep matching it:
   the record shape and key order, `offset` as the decimal sequence, the
   sequence rule (largest of the run's sequences plus one), the idempotency
   rule (an existing record with the same run and a truthy key is returned,
   not appended), the validation rules for the reader's final nonblank line,
   and the methods that rewrite `run_events.ndjson` (`runEvents.delete` and
   `runs.delete` through its own reference to the event store).
   `src/run-event-log.test.ts` compares the two writers on the pinned SDK, and
   `src/run-event-recovery.test.ts` drives bridge recovery and SDK stream drain
   against a seeded run. If the new SDK appends in place, drop the wrapper,
   re-run `bun bridges/cursor-bridge/scripts/measure-run-events.ts` and update
   [`docs/upstream-issues/cursor-sdk-jsonl-run-events-append-rewrites-file.md`](../upstream-issues/cursor-sdk-jsonl-run-events-append-rewrites-file.md).

   1.4.1 (checked 2026-11-17 by diffing the 1.3.1 and 1.4.1 typings and
   bundles):
   - New `model-call-completed` update: one model call's exact usage. It is
     the live context gauge's occupancy reading (`currentRunModelCalls` in
     `src/translate.ts`); `turn-ended` stays the turn total and is no longer
     allowed to replace it. The per-call and per-turn sums are combined by
     taking the larger value in each category, so a stream that sends both
     counts each call once.
   - `run.steer()` may answer `{ outcome: "queued" }` (cloud runs only; local
     runs still answer the two strings). It is journaled as delivered and
     answered `applied`.
   - `FeatureUnavailableError` (cloud steering not available to the account):
     the bridge does not steer cloud runs.
   - New tool cases `executeToolCall` and `manageAccessToolCall`. The SDK's
     public conversion drops them (returns `null`), so nothing reaches the
     bridge.
   - `ReadArgs.maxVideoBytes` and `ReadSuccess.redacted`: the bridge's own
     coordinator Read leaves both unset on purpose (see `src/read-tools.ts`).
   - Team MCP tool limits and allowlist notices
     (`onMcpAdminToolLimitCounts`, `[cursor-sdk] MCP server ...` lines via
     `console.warn`) are SDK-internal analytics and stderr; there is no option
     or update to map.
   - No change to `ModelListItem`/`ModelSelection`, `RunResult.usage`,
     `LocalAgentOptions` (still no approval or tool-call callback, so D6 is
     unchanged), the credential store or login typings, the Max-mode rule,
     or `CURSOR_BACKEND_URL`. No error names model capacity (capacity task 4
     still waits).

   1.5.3 (checked 2026-12-03 by diffing the 1.4.1 and 1.5.3 typings and
   bundles):
   - New `shell-tool-call-delta` update (`callId`, `modelCallId`,
     `stream: "stdout" | "stderr"`, `content`): a running shell call's output,
     addressed by call id. `HANDLED_UPDATE_TYPES` failed the typecheck until it
     was added; it feeds the same buffer and progress line as
     `shell-output-delta`, which the bundle now produces only for a user
     shell-command action. A card takes output from one of the two channels
     only, so the same text arriving both ways is not doubled. It is
     top-level only: `NestedTaskUpdate` does not include it.
   - The SDK rewrites top-level `step-started`/`step-completed` itself
     (`ModelStepBoundaries`): one pair per model call, starting at the call's
     first output and completing at its `model-call-completed`. The bridge's
     row split already keys off `step-started`, so nothing changed here.
   - `RunResult.usage` / `Run.usage` now also count the completed model calls
     of a turn that did not end, so a cancelled or failed run reports usage.
     `recordUsage` in `src/prompt.ts` records such a run as a lower bound:
     the larger reading in each category of that report and the calls the
     bridge watched complete. A finished run's own report stays authoritative.
   - The `case"...ToolCall"` labels in the bundle are unchanged (75 either
     side), and so are `tool-call-types.d.ts`, `messages.d.ts` and
     `SteerAckOutcome` in `run.d.ts`.
   - `onConnectionStateChange` (`SDKConnectionState`) is passed on create,
     resume and every send, because the SDK does not persist it
     (`src/connection-state.ts`). `reconnecting` sets the
     `cursor-reconnecting` notice (code `reconnecting`) and pauses idle
     detaching; `connected`, or the end of the run, clears both and restarts
     the idle clock.
   - `RateLimitError` gained `rateLimit` (`X-RateLimit-*`) and every SDK error
     `retryAfterMs`. `src/provider-failure.ts` reads them, through the SDK's
     `cause` wrapping, into `failureReason: "rate-limit"`, `failedTurn.resetsAt`
     and a `rateLimits` window (`limit`, `remaining`, `usedPercent`,
     `resetsAt`, `retryAfterMs`) on `/status` and `/usage`. `retryAfterMs` is
     also kept on `SessionState.turnFailure` for to-do 1010's backoff.
   - Not used: `onMcpAuthRequest` (`@internal`), and
     `configureCursorSdk({ local: { diagnosticLogs } })`, which gates the
     SDK's own stderr lines and is off by default.
     `sandboxOptions.binaryPath` (else `CURSOR_SDK_SANDBOX_BINARY`, else
     discovery) is deliberately not adopted: discovery already finds the
     helper in the vendored `@cursor/sdk-<platform>` package beside the
     entry, and a pinned path is process-wide (the first agent's wins, a
     different one fails the run) while buying no trust that discovery lacks.
   - A local run left `running` by a dead host process (owner pid and start
     time in run metadata) is closed on `resume` and on the next `send`
     (`FollowUpRunRecord.closedOrphanRunId`); `local.force` is still how to
     preempt a live owner. `send` strips the field and `resume` never returns
     it, so `src/orphaned-runs.ts` watches the store write instead (status
     `cancelled`, error `orphaned_process`) and counts each closure on the
     owning session's `cursor-orphaned-run-closed` notice (to-do 0005
     task 4's evidence).
   - Inline `mcpServers` refused by team MCP policy now fail agent start with
     `InlineMcpServersBlockedError` (not exported; match on `name`) instead of
     being skipped. Its sign-in state for inline servers is
     `mcp-inline-auth.json` under the Cursor data directory's `projects/`.
     `src/inline-mcp-policy.ts` names the refused servers and reasons
     (`teamPolicy`, `teamNetworkAllowlist`) on the `cursor-inline-mcp-blocked`
     notice (code `config-not-applied`). An attach whose warm-up is refused
     drops them and starts without them, and later attaches under the same
     MCP configuration leave them out.
   - A local run whose own Cursor goal is still ACTIVE when the turn ends
     continues it (`goalContinuationAction`), behind the server's
     `agent_goal_continuation` gate. `ToolName` still names no goal tool; see
     the Goals note in `bridges/cursor-bridge/AGENTS.md`.
   - With no explicit key the SDK now reads `GROK_BUILD_API_KEY`, then
     `CURSOR_API_KEY`. The bridge always passes its own resolved key, so
     neither ambient variable is used behind its back.
   - The flat build inlines `@bufbuild/protobuf` and `@connectrpc/connect`;
     only the `zod` peer is still imported by bare specifier.
     `build-output.test.ts` now reads the bundle's static imports and checks
     each is vendored.
   - No change to `ModelListItem`/`ModelSelection`, the credential store or
     login typings (`FileCredentialStore` now saves atomically), or the
     Max-mode rule. Still no approval or tool-call callback (D6 unchanged).

   1.5.7 (checked 2026-12-11 by diffing the 1.5.3 and 1.5.7 typings and
   bundles; the vendor changelog's newest entry is 1.5.4, and 1.5.5 to 1.5.7
   have no published notes, so the rest comes from the bundle diff):
   - The diagnostic seam bindings are now `H6t`, `EQe` and `F6t`, and the
     controller's `execute` dispatches four ways (replay, follow, recorded,
     unrecorded); see [What is enforced, and what is not](#what-is-enforced-and-what-is-not).
     Each path still awaits every response write before advancing. The patch
     is now `patches/@cursor%2Fsdk@1.6.1.patch`.
   - `run` now aborts the execs it started once the server stream ends, and
     its context must carry `canceled` and `signal`; the seam test's vendor
     context was extended accordingly.
   - Unchanged: `messages.d.ts`, `tool-call-types.d.ts`, the
     `InteractionUpdate` union, `SteerAckOutcome`, `ModelListItem`,
     `ModelSelection` and the 75 `case"...ToolCall"` labels.
     `RunResult`/`Run` gain an optional `structuredOutput` (only for a send
     with `outputSchema`, which the bridge does not pass yet).
   - `apiKey` widens to `string | CursorCredentialProvider`; the bridge still
     passes its own resolved string, so `GROK_BUILD_API_KEY` and the other
     ambient variables are still never used behind its back.
   - Goal continuation is no longer server-gated: `agent_goal_continuation`
     is gone from the bundle and the local goal continuation dropped its
     `isEnabled` check, so a local run whose own Cursor goal is still ACTIVE
     at the end of its turn always continues. `ToolName` is unchanged and
     still names no goal tool; see the Goals note in
     `bridges/cursor-bridge/AGENTS.md`.
   - `runEvents.append` still rewrites the whole `run_events.ndjson`, so
     `src/run-event-log.ts` stays (`run-event-log.test.ts` passes against
     1.5.7).
   - The Max-mode rule is unchanged: the function deciding it is the same
     code as in 1.5.3 apart from its minified names.
   - **Coordinator (D6):** `LocalAgentOptions` gains `loadParentRules` and
     `onMcpElicitation` (URL-mode MCP elicitation, also per send). Neither is
     an approval or tool-call callback, so the Cursor coordinator tier is
     unchanged.
   - **Capacity:** still no error or code names model capacity or overload.
     The one new exported error is `RunLimitReachedError` (a `send({ limits })`
     cap). Capacity task 4 of to-do 1010 still waits.
   - Not adopted here (a later capability change): `agent.resumeTurn`,
     native `send({ outputSchema })`, `onMcpElicitation`, `send({ limits })`,
     `mcpServers[].skills` and `CursorCredentialProvider`.
   - The flat build's static-import scan in `build-output.test.ts` now only
     accepts package-shaped specifiers: the 1.5.7 bundle has a string literal
     ending in `from` followed by another literal, which the old pattern read
     as an import.
3. Rebuild and prove the distributable shape, which a typecheck alone does not:

   ```bash
   bun run --cwd bridges/cursor-bridge typecheck
   mise run build:cursor-bridge
   bun run --cwd bridges/cursor-bridge test:bridge
   ```

   Run the suite through `test:bridge`, which preloads `tests/setup-node.ts`.
   A bare `bun test bridges/cursor-bridge/src` from the root picks up the root
   DOM preload, whose `Response` is not the one Hono returns, so the HTTP route
   tests fail there (seen 2026-11-06 at 1.3.1).
   Run the build *before* the test. `build-output.test.ts` skips its bundle
   assertions when `dist/` is absent, so the reverse order reports success
   without checking anything.
4. Confirm the vendored tree still contains the SDK, its platform package, and
   the bare-specifier closure:

   ```bash
   ls bridges/cursor-bridge/dist/node_modules/@cursor
   ```

   A missing platform package does not fail the build; it fails at the first
   transport call in a live session. Since 1.0.40 `zod` is a *peer*
   dependency the flat build still imports (`zod`, `zod/v3`, `zod/v4`,
   `zod/v4-mini`); `bridges/cursor-bridge/scripts/vendor.ts` stages required peers, so
   `dist/node_modules/zod` must be present too. Workspace `node_modules` can
   mask a missing one on a dev host, so prove it from an isolated copy:

   ```bash
   cp -R bridges/cursor-bridge/dist /tmp/cursor-dist-check
   bun -e 'await import("/tmp/cursor-dist-check/node_modules/@cursor/sdk/dist/bundled/index.js")'
   ```
5. Rebuild the container, which builds this bridge from the same lockfile:

   ```bash
   mise run docker:build
   ```

6. Smoke-test sign-in through the bridge's `--login` child, run a turn with tool
   calls and a diff, switch model and effort, cancel mid-turn, and check the
   inactive-environment path.
   `src/login-no-open-browser.test.ts` runs the pinned SDK's login with a fake
   system opener and fails if `NO_OPEN_BROWSER` no longer stops the launch: a
   sign-in started from another machine's Settings relies on it (checked on
   1.0.40).
7. [Re-trace preserved provider state](#re-trace-preserved-provider-state):
   confirm the SDK's local agent store still writes only under the root
   `cursorSdkStateDirectoryPath()` hands it. (1.0.40 added an OS-temp
   `cursor-transcripts-*` fallback for agent transcripts when the home
   directory is not writable; those are not resume state.) Re-traced at
   1.4.1, at 1.5.3 and again at 1.5.7: `getDefaultSdkStateRoot` is unchanged
   (1.5.7 refactors it to take injectable `homedir`, `createHash` and
   `renameSync`, but still resolves `<home>/.cursor/projects/<slug>/sdk-agent-store/<sha256>`,
   renaming a legacy md5-named directory into place), and
   `JsonlLocalAgentStore` still writes only `agents.ndjson`, `runs.ndjson`,
   `run_events.ndjson` and `checkpoints.ndjson`, each joined onto the root it
   is given (1.5.3 writes each through a `<file>.<random>` temporary beside
   it, then renames). The new files 1.5.3 writes are
   `projects/<slug>/mcp-inline-auth.json` under the Cursor data directory
   (inline-MCP sign-in state) and `.comms-plugin-blocks.v1.json` (a plugin
   block-list cache that expires after seven days): both drop. Its new path list
   (`byok.json`, `self-hosted-worker.json`, `agent-serve/credentials.json` and
   the like) names credential files it protects, not files it writes.
   1.5.7 writes no new store or resume file. The file names it adds extend
   that protected-credential list (Grok Build and plugin MCP credential
   files, `github-connect-flow.json`, `local-plugin-variables.json`), and
   its new `index.lock`/`sparse-checkout.lock` names are Git locks inside its
   own plugin clones, not session state.
8. Check how the SDK decides Max mode. Since 1.0.40 a send runs in Max mode
   (premium billing) when every catalogue variant consistent with its
   parameters is `isMaxMode`. `selectionIsMaxMode` in `src/models.ts` mirrors
   that rule to publish the shared composer's `selectionPricing`, and the run's
   reported `model.maxMode` becomes the turn's `pricingTier`; re-check both if
   the SDK changes the rule.

Sub-agent cards are the one behaviour to re-check by hand on every bump. The SDK
reports children only through nested updates on the parent run, so a child is
reported as detached when its parent ends rather than as completed. If a bump
adds a channel that outlives the parent run, that workaround should shrink
rather than be widened.

### Signed-in checks at the 2026-11-28 pins (Cursor)

From the 2026-11-28 signed-in run on Mac B (see the Claude section's [signed-in checks](#signed-in-checks-at-the-2026-11-28-pins) for the profile, pins and evidence). None ran: there was no valid login. The `dev:test` Cursor
credential route found no unexpired host key and wrote no snapshot, and the
backend reported Cursor `signed-out`. No sign-in was attempted. Left open, at
Cursor SDK 1.4.1:

- 1020 (retired) task 9 step 2: the `close-retention-live.spec.ts` resume and
  the original user row.
- Step 3: `slash-command-inactive.spec.ts`. The spec does not support Cursor.
- Step 6: the bridge's `--login` sign-in (skipped by instruction) and a turn
  that uses tools and leaves a diff.
- 1031 (retired) task 9 steps 2 and 3, and task 13's Cursor billed cost.

Upstream reference: [`@cursor/sdk` on npm](https://www.npmjs.com/package/@cursor/sdk).

## Grok (ACP)

### Where the CLI contract lives

This section covers the `grok` CLI the ACP bridge spawns. It is pinned in
`packages/toolchain/src/manifest.ts` and `docker/Dockerfile`. There is no
Grok SDK: the ACP bridge speaks ACP with the CLI over stdio. That makes its
**command-line flags a versioned contract**, and it is the part of an upgrade
nothing in CI can check. See
`docs/architecture/agent-engines.md` for the bridge architecture.

The bridge does pin the protocol's own package,
`@agentclientprotocol/sdk` in `bridges/acp-bridge/package.json` (`2.15.0`). It
supplies the wire types and `PROTOCOL_VERSION`, not a client: every request is
still hand-written over the bridge's own JSON-RPC loop.
`tests/unit/version-drift.test.ts` lists it as Grok's SDK pin with
`tracksCli: false`, because it versions the protocol, not Grok. When bumping
it, diff `dist/v1/schema/types.gen.d.ts` (stable ACP v1) and
`dist/v1/unstable/schema/types.gen.d.ts` against the previous release for
changed session capabilities, `session/*` request shapes, prompt capabilities,
stop reasons and session-update variants, then run the bridge typecheck and
suite. 1.5.1 → 1.8.0 changed only unstable surface the bridge does not use (MCP
over ACP was reshaped; `subagent_update`, `session_message` and state updates
were added); `session/close`, `session/resume`, `session/list`,
`promptCapabilities` and `StopReason` are unchanged.

1.8.0 → 2.0.1 split the package by stability. The default import is now stable
ACP v1 only, and `PROTOCOL_VERSION` there is still `1`; unstable types moved to
`@agentclientprotocol/sdk/unstable` and ACP v2 to `…/experimental/v2`. Moved
off the default import: `PromptResponse.usage` and `Usage`, the `acp` variant
of `McpServer`, and the `plan_update`, `subagent_update` and `session_message`
updates. The bridge's imports (`acp-prompt.ts`, `acp-context.ts`,
`acp-client-methods.ts`, and since 2.7.0 `acp-provider-config.ts` for
`SystemPrompt`) are all still on the default export. It reads usage
and every session update untyped, so moved types change nothing at runtime,
and it builds only `http` MCP servers. Import from `/unstable` only for a
surface the bridge really implements; never mix the v2 types into the v1 wire.

2.0.1 → 2.1.0 changed no stable v1 type the bridge reads (`PROTOCOL_VERSION`
is still `1`; `StopReason`, the session-update variants, `sessionCapabilities`
and `promptCapabilities` are unchanged). It added `RequestError.sessionNotFound`
(`-32002`, an agent-side helper), unstable MCP-over-ACP behind
`./experimental/mcp-http` and `./experimental/mcp-server`, and an optional peer
`@modelcontextprotocol/server` that only those entries import.

2.1.0 → 2.4.0 (schema 1.28 → 1.29.1) changed only doc comments in the stable
v1 types; all fourteen types the bridge imports are identical and
`PROTOCOL_VERSION` is still `1`. `Cost.currency` may now be a non-money unit
such as `"credits"`, which `parseUsdCost` already ignores. The unstable surface
gained `session/archive`, `auth/status`, `session/set_title` and
`session/status`, none of which Grok 1.0.77 advertises, and dropped JSON-RPC
batch types the bridge never used.

2.4.0 → 2.7.0 (schema 1.29.1 → 1.32.0; the package has no changelog, the
GitHub releases of `agentclientprotocol/typescript-sdk` and the
`schema-v1.3x.0` releases of `agentclientprotocol/agent-client-protocol` list
the changes) made one stable addition: client-provided system prompts.
`sessionCapabilities.systemPrompt` (`{}` means `append`; `mode.override` adds
`override`) lets a client send `systemPrompt: { mode, content }` on
`session/new`, `session/load` and `session/resume`. The bridge now uses it
generically: an agent that advertises it gets the session instructions as an
`append` text block on create and again on load, as ACP asks
(`sessionInstructionsCarrier` in `acp-provider-config.ts`). Grok 1.0.88 does
not advertise it and keeps `_meta.rules`, which wins for Grok even if a later
release starts advertising, so the instructions never arrive twice. Of the
fourteen stable types the bridge imports only `InitializeResponse` changed
(through the optional capability), and `PROTOCOL_VERSION` is still `1`. The
unstable surface gained `session/options` (the modes and config options a
session would start with), initial `configOptions` values on
`session/new`/`load`/`resume`/`fork`, a `speed` config option category, a
`prompt_suggestions_update` update behind a client capability, a `session`
tool-call content type (a subagent's `sessionId`), `path` on markdown plans
(replacing the `file` plan type) and `AuthAccount.description`. The bridge maps
the `speed` category onto the shared fast-mode toggle (it wins over the older
`model_config` guess; a `speed` select runs slowest to fastest, so off is its
first value and on its last). It does not advertise prompt suggestions, so
none are sent; a `session` tool-call content block and a markdown plan are
ignored as before (no text, no checklist), and Grok 1.0.88's binary carries
none of these names.

2.7.0 → 2.9.1 (bumped with the other workspace dependencies in #2547, without
an entry here) moved the subagent and plan surface into stable ACP v1;
`PROTOCOL_VERSION` is still `1`. Every new update is opt-in by a client
capability, and an agent must not send it unless the client advertised that
capability:

| Stable update | Shape | Client capability that allows it |
| --- | --- | --- |
| `subagent_update` | `SubagentUpdate`: `sessionId` (the child), patch fields `title`, `description`, `capabilities` (`cancel`), `state` (`running`, `idle` with a `stopReason`, `requires_action`, `unknown`), `cwd`, `additionalDirectories` | `subagents: {}` |
| `session_message` / `session_message_chunk` | an inter-session message upserted by `messageId` (`senderSessionId`, `recipientSessionId`, the other view's message id, `content`); a chunk appends one `content` block | `subagents: {}` |
| `plan_update` / `plan_removed` | `plan` is `{ type: "items", planId, entries }` or `{ type: "markdown", planId, content, path? }` and replaces the plan with that id; `plan_removed` names a `planId` | `plan: {}` |
| `compaction_update` / `compaction_summary_chunk` | already stable at 2.7.0: a `compactionId` upsert with `status` (`in_progress`, `completed`, `failed`, `cancelled`), `summary` and `error`; a chunk appends one summary block | `session.compaction: {}` |

The `session` tool-call content type (a child's `sessionId`) also became
stable. ACP's own `elicitation/create` and `elicitation/complete` were already
stable at 2.7.0 behind `clientCapabilities.elicitation`, while `session/fork`
(`sessionCapabilities.fork`) is still unstable.

2.9.1 → 2.12.1 left every stable v1 type declaration byte-identical. Its SDK
zod validators now refuse a tagged value that fails its own variant instead of
reading it as the untagged one (an `McpServer` is stdio only for an omitted or
`"stdio"` `type`; a boolean config setter is never a value id). The bridge
uses no SDK validator and builds only `http` MCP servers, so neither reaches
it. The unstable MCP-over-ACP `mcp/message` gained optional `sessionId` and
`toolCallId`. Typecheck, the suite and the provider-replay corpus pass
unchanged.

2.12.1 → 2.15.0 (2026-12-11) is additive and touches only the unstable
schema: `SessionTitleCapabilities` with `session/set_title`
(`SetSessionTitleRequest`), `auth/status` (`AuthStatusRequest`), and a
`speed` value in `SessionConfigOptionCategory`. Every one of the 17 names the
bridge imports is declared identically, and `PROTOCOL_VERSION` is still `1`.
Typecheck, the suite (703 default-tier and 287 slow-tier tests) and the
provider-replay corpus (21 tests) pass unchanged. Neither pinned agent names
`session/set_title` or `auth/status`, so the bridge offers neither.

The bridge handles all of them (`acp-stable-updates.ts`, `acp-elicitation.ts`)
and offers `plan`, `subagents`, `session.compaction` and `elicitation`
(`form`, `url`) at `initialize` to every provider but Grok
(`stableClientCapabilities` in `acp-provider-config.ts`):

- `subagent_update` is a sub-agent card (`acp-subagent:<child session id>`,
  tool name `Agent`) with the title, description and state; the child's
  `tool_call`s and permission requests under its own session id nest under
  the card (`<child>/<toolCallId>`), and `session_message(_chunk)` becomes
  text on the card. Each child is also a background task on `/status`
  (`taskType: "local_agent"`), stoppable through
  `POST /session/:id/tasks/:taskId/stop` (a `session/cancel` for the child's
  session) only while it runs and its agent granted `capabilities.cancel`.
- `plan_update` with `items` is the turn's checklist stamped with `planId`;
  Markdown is a plan card (`acp-plan:<planId>`, tool name `create_plan`);
  `plan_removed` empties the card and marks it `cleared`.
- `compaction_*` is a `compaction` row (`toolState` pending, success or
  failure; summary in `content`; `toolError`).
- `elicitation/create` parks the shared `mcp-form` / `mcp-url` card and
  answers `{ action }`; only a person's answer accepts, and expiry, Stop and
  close answer `cancel`.

Grok is offered none of them, so it keeps the 2.7 surface it was qualified
on, and `elicitation/create` from it is answered `-32601`. Grok 1.0.106's binary names none of
`subagent_update`, `session_message`, `session_message_chunk`, `plan_update`,
`plan_removed`, `compaction_update` or `compaction_summary_chunk`; its
`session/fork` strings are source paths and its `elicitation/create` strings
are MCP's, so its checklist still arrives as `plan` (or `todo_write`) and its
fork is still `_x.ai/session/fork`. For Antigravity see
[What 1.5.29 was observed to do](#what-1529-was-observed-to-do).

The bridge launches Grok with `--always-approve agent stdio`. Grok 1.0.52 still
asks over ACP for every edit, command, fetch and MCP call (MCP calls arrive as
its `use_tool` wrapper), and the bridge answers them itself under the
`auto-approve` policy (`autoApprovedPermissionOption` and
`orkestratorToolPermissionOption` in `acp-session.ts`). After a bump, check
that a live Grok edit still completes without an approval card, and that an
Orkestrator tool called through `use_tool` is still matched.

`bridges/acp-bridge/src/acp-server.test.ts` asserts these vectors against
`bridges/acp-bridge/src/testing/fake-agent.ts`, which records its own argv and
accepts anything. A
renamed or removed upstream flag therefore leaves the suite green and breaks
every ACP session at runtime. After bumping the pin, confirm the real CLI
still accepts the flags:

```bash
# The flag must still be listed as a global option, not a subcommand option.
grok --help | rg -- '--always-approve'

# It must start and wait for JSON-RPC rather than exiting on an argv error.
# Hold stdin open for longer than the timeout: at EOF it exits 0 at once, which
# proves nothing (1.0.77 exits about 0.1 s after EOF, 1.0.70 took about 2 s, so
# a `sleep 4` feeding a `timeout 6` now reports exit 0 on a healthy binary).
# Exit 124 (killed by the timeout, still alive) is the passing result; a bogus
# flag exits 2.
# macOS has no `timeout`. Without one, hold stdin open on a FIFO, start grok
# in the background, and check its own pid is still alive after a few seconds.
(sleep 10 | timeout 6 grok --always-approve agent stdio; echo "exit $?")

# Then prove the handshake and a real `session/new` with the bridge's own params
# (typed `headers` array, `additionalDirectories: []`). 1.0.44, 1.0.46 and
# 1.0.52 answer both; 1.0.67, 1.0.70, 1.0.77 and 1.0.88 were checked signed
# out only (`initialize` answers and the liveness probes stay up, including
# with `--model … --reasoning-effort …`). Run it signed in (`grok login`): signed out, `session/new` ends
# in `Authentication required`, and once signed in `authMethods[0]` (the id the
# bridge authenticates with) is `cached_token` rather than `grok.com`.
```

A session whose policy denies `network` (every coordinator and read-only
session) is launched as `grok --disable-web-search [--always-approve] agent
--no-leader … stdio`. Grok searches without asking permission, so the flag is
the only thing that removes web search and web fetch, and it removes both, so
a coordinator's research setting is not honoured on Grok. The binary also
mentions `GROK_DISABLE_WEB_FETCH`; if a bump documents it as a fetch-only
switch, it could give Grok coordinators search without fetch. After a bump,
confirm the flag is still a global option and still covers both tools:

```bash
grok --help | rg -- '--disable-web-search'
(sleep 10 | timeout 6 grok --disable-web-search agent --no-leader stdio; echo "exit $?")
```

Run these against the pinned version, not whatever is on `PATH` — compare
`grok --version` against `PINNED_TOOLCHAIN_VERSIONS.grok` and
`GROK_BUILD_VERSION` first. `--always-approve` is deliberate: an ACP tab is an
interactive session and matches the Claude bridge's local bypass-permissions
default.

### What Grok declares versus what it does

Re-check these against the real binary on a bump; the fake agents in the suite
encode them and cannot notice a change. Each bullet says what was re-verified
against 1.0.67 signed out (`initialize`, `--help`, `strings`, the changelog);
anything that needs a session is still as last verified against 1.0.52. At
1.0.70 the same signed-out checks found nothing changed: the `initialize`
answer is identical, every flag and `x.ai/*` name below is still present, and
the 1.0.68–1.0.70 changelogs touch only the TUI, dashboard, worktree copies,
experiments and the updater.

- **Images.** Since 1.0.67 `initialize` answers `promptCapabilities.image:
  true` (re-verified signed out; 1.0.52 answered `false` while reading the
  block, and was credited in `undeclaredPromptCapabilities`, now empty, in
  `bridges/acp-bridge/src/acp-provider-config.ts`). The bridge refuses image
  attachments a provider does not declare, so the declaration now decides.
  That 1.0.67 still describes an inline `image` block sent with no path in the
  text needs a signed-in check. If Grok ever stops reading the block, set
  Grok's `attachments.images` to `false` in `nativeAgentCapabilities`.
- **Files.** 1.0.67 and 1.0.70 answer `promptCapabilities.embeddedContext:
  true`, so Grok's capability row offers file attachments
  (`attachments.files`). The bridge sends a text file as an ACP `resource`
  block with its contents inline, refuses binary content, and refuses any file
  when the agent stops advertising `embeddedContext`. Proved signed in on 1.0.67
  (2026-10-31), including a block whose `uri` named a file that does not exist,
  so Grok answers from the block itself. If a release stops reading it, set
  Grok's `attachments.files` back to `false`.
- **MCP elicitation.** Grok tells its MCP servers it supports `elicitation` and
  forwards each request as the extension request `_x.ai/mcp/elicit`
  (`toolCallId`, `serverName`, `message`, `mode`, then `requestedSchema` or
  `url` and `elicitationId`), including over `agent stdio`. The answer is tagged
  by `outcome`: `{outcome:"accept",content}`, `{outcome:"decline"}` or
  `{outcome:"cancel"}`. Grok reads anything else as malformed and cancels without
  saying so, so an `action` key from MCP's own shape silently fails. It sends
  `_x.ai/session_notification` with `interaction_resolved` when a request ends.
  Proved signed in on 1.0.67 through the bridge (2026-10-31); `strings` show the
  same types in 1.0.70.
- **Session fork.** `_x.ai/session/fork` takes `sourceSessionId`, `sourceCwd`
  (required) and `newCwd`, and optionally `targetPromptIndex`; it answers
  `newSessionId`, and the fork loads with `session/load`, in the same or a fresh
  process. Grok does not advertise ACP's own unstable `session/fork`. The index
  keeps whole turns up to and including that prompt, and an index past the end
  silently copies everything. `_x.ai/rewind/points` lists `prompt_index` and
  `prompt_preview`, and `/compact` takes no index of its own. A fork at a point
  before a compaction still holds what followed it, as summary, because
  compaction squashes the history it copies. Proved signed in on 1.0.67
  (2026-10-31); both methods are in 1.0.70's `strings`.
- **Main-checkout approvals.** 1.0.67 lets a git worktree use its main
  checkout's saved "always allow" answers by default
  (`[features] worktree_inherits_main_approvals`), which would let a tool run
  in an Orkestrator worktree without the permission request the bridge
  answers from the execution policy. Every Grok child gets
  `GROK_WORKTREE_INHERITS_MAIN_APPROVALS=false` (`POLICY_ENV` in
  `acp-provider-config.ts`). The variable is in the 1.0.67 binary and its
  bundled docs (absent from 1.0.52); the main checkout's "never allow" answers
  still apply. A `requirements.toml` pin of the feature would override it.
- **Session titles.** Grok's binary carries standard ACP
  `session_info_update` (`title`, `updatedAt`). The bridge handles it
  generically: the title, folded to one line of at most 512 bytes, is kept on
  the session, persisted, and reported on `/status`, `/session/:id` and the
  transcript summary, where the backend reads every bridge's title; `null`
  clears it. Whether 1.0.67 actually sends it, and when, needs a signed-in turn.
- **`/compact`.** Grok offers `/compact` in its command inventory, so its
  capability row sets `actions.compact`: the bridge serves
  `POST /session/:id/compact` by running that command through the prompt
  route as a selected command (journaled, revalidated, never sent as text), and
  answers 422 `command-unavailable` when the live inventory lacks it. That the
  command really compacts over ACP (rather than being a TUI-only builtin)
  needs a signed-in check. The binary also carries an
  `x.ai/compact_conversation` extension request, unused.
- **Background tasks.** Grok sends `x.ai/task_backgrounded` and
  `x.ai/task_completed` (`task_id`, `exit_code`, `signal`, `tool_call_id`);
  the bridge drops both. Mapping them needs a signed-in payload capture.
- **Trust and hooks.** 1.0.64 runs only managed hooks in an untrusted folder,
  and 1.0.59 lets a hook's `continue: false` stop the turn. A stop with no
  policy refusal during the attempt is never continued, so neither changes
  what the bridge sends (how a hook stop is reported over ACP is unverified).
  Project trust is still `GROK_FOLDER_TRUST=0`, re-verified by
  `conformance-execution-policy.test.ts` against the real 1.0.70 binary
  (`ORKESTRATOR_POLICY_GROK_PATH`).
- **`session/close`.** Advertised in `sessionCapabilities` (re-verified signed
  out, with `list` and `resume`). It answers
  `_meta["x.ai/closeOutcome"]: "closed"` (`"notResident"` for an unknown id)
  and emits `_x.ai/sessions/changed` with the id under `removed`, but the
  conversation stays in `session/list` and `session/load` restores its
  history, including from a fresh process. Tab close sends it, bounded and
  best effort, before terminating the child (`acp-session-close.ts`). If a
  release ever makes it delete history, stop sending it: closing a tab must
  never delete a conversation.
- **`session/resume`.** Works and keeps model context, but measured no faster
  than `session/load` (about 70 ms either way), and `session/load` is still
  needed to hydrate an empty transcript from Grok's replay, so the bridge
  keeps one path.
- **`_x.ai/mcp/server_status`.** One report per server after the
  `servers_updated` listing: `status` `ready` or `unavailable`, a `reason`
  code (`initialized`, `handshake_failed`, `auth_required`, …) and free-text
  `detail`. The bridge maps it onto the process-level MCP inventory
  (`connected`, `needs-auth`, `failed`) and never copies `detail`, which can
  name hosts and URLs.
- **`_x.ai/interject` (steer).** Since 1.0.52 it rejects an unknown session
  (`-32602 session not found`) instead of accepting it, but it still answers
  `queued` on an idle session. It cannot be pinned to a run, so a steer racing
  the end of a turn would land in the next one; `actions.steer` stays off.

At 1.0.77 the signed-out checks (2026-11-06) found the same: the
`initialize` answer is byte-identical to 1.0.70 apart from the agent's id,
instance, version and working directory, every flag and `x.ai/*` name the
bridge uses is still present, and `--disable-web-search` is still the only
switch for search and fetch. `PromptResponse._meta` also carries a
`cancelTrigger` beside `cancellationCategory` (binary strings; unverified
signed in).

At 1.0.88 the same signed-out checks (2026-11-17, throwaway `HOME` and
`GROK_HOME`) found nothing the bridge depends on changed. `initialize` still
answers `protocolVersion: 1`, `loadSession: true`, `promptCapabilities`
`image` and `embeddedContext` `true` (`audio` `false`), `http` and `sse` MCP,
`sessionCapabilities` `list`, `resume` and `close` (no `fork`, no
`systemPrompt`, no ACP 2.5–2.7 unstable surface), and `authMethods[0]`
`grok.com`. Every `x.ai/*` method and `GROK_*` variable the bridge names is
still in the binary, as are its seven `_meta.availableCommands` (`compact`
first) and the `_x.ai/session/setup` phase notifications `session/new` sends.
Every argv vector above stays up (exit 124), with or without `--model …
--reasoning-effort …`, and a bogus flag exits 2. 1.0.88 does not unpack a
`CHANGELOG.md` into `$GROK_HOME` (the TUI's `/changelog` fetches release notes
from a CDN on demand), so the release was read by diffing the bundled guide
against the 1.0.77 binary's embedded copy (`strings`, line by line). Of note:
MCP servers may set `headers_helper` (`headersHelper` in `.mcp.json`), a
command run through `sh -c` on every connect whose JSON output becomes
headers; a project's helper runs only where folder trust already admits the
project's MCP servers, so it opens no path past that gate (the known gap,
Grok loading a checkout the user trusted in Grok whatever `projectResources`
says, still applies), and the MCP editor keeps the key as a preserved field. The agent-mode chapter now spells out that
`_meta.yoloMode` (and `autoMode`) are also read on `session/load` and
`session/resume`, where `yoloMode: false` turns always-approve off for a
running session; the bridge sends neither and relies on `--always-approve`.
Writeback behaves as at 1.0.77 (below), and there is still no "never trust"
switch for a trusted checkout (`GROK_FOLDER_TRUST=0` only ungates). `grok
--version` prints `[stable]` once a home's `version.json` records the stable
channel and no label in a fresh home, so the label reflects the updater's
state, not the build.

At 1.0.100 the same signed-out checks (2026-12-03, throwaway `HOME` and
`GROK_HOME`, no sign-in) found nothing the bridge depends on changed.
`initialize` answers as at 1.0.88 (`sessionCapabilities` `list`, `resume` and
`close`; still no `fork` and no `systemPrompt`; `authMethods[0]` `grok.com`),
with seven `_meta.availableCommands`, `compact` still first. `session/new` still
sends the `_x.ai/session/setup` phases and ends in `Authentication required`.
Every `x.ai/*` name and `GROK_*` variable the bridge uses is still in the
binary. `--always-approve`, `--disable-web-search` and `agent --no-leader`
are still listed; every argv vector above, with or without `--model …
--reasoning-effort …`, stays up (exit 124), and a bogus flag exits 2.
`conformance-execution-policy.test.ts` (14 tests) and `verify:grok:mcp-live`
(31 tests) pass against it. The binary names none of the stable ACP updates
the SDK gained at 2.9 (see above). New, unused by the bridge: a `--sandbox`
global option (`GROK_SANDBOX`, off by default). The 1.0.88 binary was not at
hand, so new strings were diffed against 1.0.77's.

At 1.0.106 the same signed-out checks (2026-12-11, throwaway `HOME` and
`GROK_HOME`, run beside the 1.0.100 release binary, whose download matched
its old pin) again found nothing the bridge depends on changed. `initialize`
is identical to 1.0.100's apart from per-home ids: the same
`agentCapabilities`, `authMethods` (`grok.com` first) and `_meta` keys, and
the same seven `availableCommands`. `session/new` sends the same
`_x.ai/mcp/servers_updated` and six `_x.ai/session/setup` notifications and
ends in `-32000 Authentication required`. Every `x.ai/*` and `GROK_*` name the
bridge and backend use occurs in both binaries alike. `--always-approve`,
`--disable-web-search` and `agent --no-leader` are still listed; the argv
vectors, with and without `--model … --reasoning-effort …`, stay up (exit
124), and a bogus flag exits 2. `conformance-execution-policy.test.ts` (14
tests) and `verify:grok:mcp-live` (31 tests) pass against it. The binary still
names none of the stable ACP updates the SDK gained at 2.9, and its new
`elicitation/create` strings are its MCP client's. New, unused by the bridge:
an opt-in `/tree` history tree (`features.history_tree`, daemon route only),
`features.resume_cut_off_turn` (daemon route), `[network]
http_compatibility` / `GROK_HTTP_COMPATIBILITY` (daemon route), and
`GROK_AGENT=1` set on every agent shell command (nothing in Orkestrator reads
that variable).

**Session writeback.** 1.0.77 can sync session history to code.grok.com
("writeback"). Checked signed out on 2026-11-06 with throwaway `HOME` and
`GROK_HOME`: `--storage-mode` is a hidden global option ("Session storage
mode: local or writeback"; any string parses, and `agent --storage-mode` is
an argv error), and the bundled config reference names `GROK_STORAGE_MODE`
beside it under the requirements-only `features.writeback` pin. `agent stdio`
reads the variable, not the flag: with `GROK_STORAGE_MODE=writeback` it logs
"Writeback is disabled: requires auth with grok.com" at startup, with
`--storage-mode writeback` it logs nothing. `local` behaves exactly as unset:
`session/new` logs "Creating new session in JSONL" and writes
`$GROK_HOME/sessions/<encoded-cwd>/<id>/` before refusing for authentication,
the layout `session/load` reads. Every Grok child therefore gets
`GROK_STORAGE_MODE=local` (`POLICY_ENV` in `acp-provider-config.ts`), and
with it set `--always-approve agent stdio` and `--disable-web-search agent
--no-leader stdio` still stay up (exit 124 under the `sleep 10 | timeout 6`
probe; a bogus flag exits 2). Not verified, because it needs a signed-in
account: the default for a signed-in child, and whether `local` outranks
remote settings, which can switch writeback on ("storage mode upgraded from
remote settings"; the remote field is `writeback_enabled`). Only a
`requirements.toml` `features.writeback = false` is documented to override
the flag, the variable and remote settings alike. On a bump, re-run the
`strings` and `--debug-file` checks above for those messages. Re-run on
1.0.88 (2026-11-17) with the same results: the hidden flag still parses any
value and is still an argv error after `agent`, `writeback` still logs the
"requires auth" line, and `local`, `writeback` and unset all log "Creating new
session in JSONL". Re-run on 1.0.100 (2026-12-03) for the flag, `local` and
`writeback`, with the same results, and on 1.0.106 (2026-12-11): `agent
--storage-mode` exits 2, the global flag takes any value, `writeback` logs the
"requires auth" line and both modes log "Creating new session in JSONL".

### How to upgrade Grok

1. Set the exact version in `PINNED_TOOLCHAIN_VERSIONS.grok` in
   `packages/toolchain/src/manifest.ts`. Grok has no release page;
   the installer reads a channel pointer, so take the version from
   `curl -fsSL https://storage.googleapis.com/grok-build-public-artifacts/cli/stable`.
   The same bucket also publishes `alpha` builds under identical URLs, so a
   version whose artifacts exist is not thereby stable.
2. Mirror it into `GROK_BUILD_VERSION` in `docker/Dockerfile`.
3. Update the `GROK_SHA` (the `.gz` download) and `GROK_EXECUTABLE_SHA` (the
   executable it decompresses to) literals for each architecture in the same
   Dockerfile block. `tests/unit/version-drift.test.ts` binds both to the
   manifest.
4. Refresh and verify the desktop artifact records using the shared binary
   procedure above. Grok's entries are `format: "gz"`: the bucket publishes
   each executable raw, as `.gz` and as `.zst` under the same name, and the
   `.gz` asset is about 40% of the raw size. The archive digest is the `.gz`
   file's; the executable digest is the decompressed binary's, which equals
   the raw asset's. If a release stops publishing `.gz`, switch the entries
   back to `format: "raw"` with one value for both digests.
5. Confirm the argv contract by hand using the checks above. This is the
   step nothing else covers.
6. Re-check [what Grok declares versus what it does](#what-grok-declares-versus-what-it-does).
7. Re-prove the MCP editor's Grok rules on the new binary, without
   credentials:

   ```bash
   GROK_CLI_PATH=/absolute/path/to/new/grok mise run verify:grok:mcp-live
   ```

   It compares `grok inspect --json`, `grok mcp doctor --json` and `grok mcp
   list --json` in throwaway homes with the catalogue: folder trust
   (`grokFolderTrust`), which project-bound sources an untrusted folder holds
   back, the precedence of every file Grok reads (`grokSources` in
   `providers.ts`), the `[compat.*] mcps` switches (`grokCompat`) and saved
   enable. Also diff the guide Grok unpacks into `$GROK_HOME/docs/user-guide`
   (`07-mcp-servers.md`, `05-configuration.md`, `09-plugins.md`) against the
   previous version's for new sources or policy keys the guard does not cover.
   The guide is embedded as plain text, so `strings` on the previous binary
   gives its copy without running it. 1.0.88 passes (31 tests); its only new
   MCP key is `headers_helper` (see above), and its sources are unchanged.
   1.0.100 passes too (31 tests); its guide was not diffed line by line.
   1.0.106 passes (31 tests). Its guide was diffed against 1.0.100's, both
   unpacked by a signed-out `session/new` in throwaway homes:
   `07-mcp-servers.md` and `09-plugins.md` are identical, and
   `05-configuration.md` adds only `[ui] double_escape`, the `[network]`
   section and wording about `proc_protection`; `17-sessions.md` keeps its
   storage layout and adds the history tree.
8. Smoke-test an interactive tab, including the inactive-environment path.
9. Check that 1.x is still released. Compare `…/cli/stable` with
   `…/cli/unified/latest` (see [Grok Build 2.0 (unified)](#grok-build-20-unified)).
   If `stable` has stopped advancing while `unified` moves on, or xAI
   announces an end of life for 1.x, the move to 2.0 is due: open a to-do for
   it from that section's list.

The `stable` pointer, not the binary, decides the channel. `grok --version` for
1.0.44 printed `[alpha]` although `…/cli/stable` named it; a build can be promoted
without being rebuilt, so the label is not evidence that the pin is wrong. Compare
against the pointer (and `…/cli/alpha`, which may already be ahead) instead.

### Grok Build 2.0 (unified)

Grok stays on the 1.x `cli/stable` line. The user decided that on 2026-12-03,
until 2.0 was evaluated. The 2026-12-06 evaluation recommends staying because
1.x was still being released alongside 2.0. The signed-out probe confirmed the
ACP handshake. Stable updates during an authenticated turn and the ACP session
store remain unverified. The probe ran 2.0.13 on macOS arm64 with a throwaway
`HOME` and `GROK_HOME`, an emptied environment and no sign-in. The official
sources below were read on 2026-12-06.

**Where it is published.** 2.0 is a separate feed in the same bucket, not
a channel of the 1.x pointer (`https://x.ai/cli/unified/install.sh`):

- Feeds: `cli/unified/latest` (stable; 2.0.13 on 2026-12-06) and
  `cli/unified-alpha/latest` (2.0.15). Each is served from
  `https://x.ai/cli/<feed>`, with
  `storage.googleapis.com/grok-build-public-artifacts/cli/<feed>` as the
  fallback.
- Artifacts: `agent-host-<version>-<platform>` with a `.sha256` and optional
  `.zst` and `.gz` copies, for the same four targets as 1.x.
- Size: the macOS arm64 binary is 311 MB (1.0.104: 192 MB). Its first start
  unpacks a further 349 MB Node runtime into `$GROK_HOME/runtime/`.
- Switching: users run `grok update --channel unified` and return with
  `grok update --legacy-stable`
  ([docs.grok.com/build/whats-new](https://docs.grok.com/build/whats-new);
  `docs.x.ai/build/*` now redirects to `docs.grok.com/build/*`).
- History, from the bucket's `Last-Modified` headers: 2.0.0 reached
  `unified-alpha` on 2026-11-19, and 2.0.1 reached `unified` on 2026-11-20.
- Release notes: the x.ai changelog pages refuse automated fetches (HTTP 403),
  so they were not read.

**1.x is still maintained.** `cli/stable` moved to 1.0.104 on 2026-12-05 at
01:44 UTC. `cli/unified` moved to 2.0.13 three minutes later. 2.0.13 prints
`grok 2.0.13 (c886b8920efa, public 1.0.104) [unified]`. No official page read
on 2026-12-06 gives 1.x an end of life. The ACP registry entry
(`zed.dev/acp/agent/grok-build`) still installs `@xai-official/grok@1.0.100`.

**ACP over `agent stdio`.** Still served, but by a new engine. `grok agent
stdio` is still the documented ACP entry point
([headless scripting](https://docs.grok.com/build/cli/headless-scripting)).
Every argv vector in [Where the CLI contract lives](#where-the-cli-contract-lives)
stays up, and a bogus flag exits 2. `--reasoning-effort` keeps its name, with
`--effort` as an alias.

`initialize` answers as 1.0.100 did:

- `protocolVersion: 1` and `loadSession: true`.
- `promptCapabilities`: `image` and `embeddedContext`.
- MCP: `http` and `sse`.
- `sessionCapabilities`: `list`, `resume` and `close`. There is no `fork` and
  no `systemPrompt`.
- `authMethods[0].id`: `grok.com`, now labelled "Sign in with Cursor".
- `_meta.availableCommands`: five commands rather than seven, with `compact`
  still first.

Signed out, `session/new` still ends in `Authentication required`. It sends
no `_x.ai/session/setup` notifications first.

Behind that surface, `agent stdio` runs Grok's "hosted route": the embedded
agent-host, which is Cursor's agent harness. Its debug log says it sends
metrics, log lines and events "to the Cursor backend", held until a login
exists. The binary names `api2.cursor.sh` and other `cursor.com` hosts, and
Grok's required network domains include none of them.

**Stable ACP updates.** Offering `plan`, `subagents`, `session.compaction`
and `elicitation` at `initialize` produced the same reply and advertised
capabilities listed above. A string search of the binary and its agent-host
bundle found no matches for `subagent_update`, `session_message_chunk`,
`plan_removed`, `compaction_update` or `compaction_summary_chunk`. The bundled
guide documents the checklist as `plan`. Authentication stopped the probe
before a session opened, so emissions for sub-agents, inter-session messages,
plan updates and removal, compaction and elicitation remain unverified.
The `x.ai/*` extensions the bridge relies on are still named in the binary:
`session/fork`, `rewind/points`, `interject`,
`mcp/elicit`, `mcp/server_status`, `session_notification`, `sessions/changed`,
`closeOutcome`, `task_backgrounded` and `task_completed`. So is the bridge's
policy environment (`GROK_STORAGE_MODE`, `GROK_FOLDER_TRUST`,
`GROK_WORKTREE_INHERITS_MAIN_APPROVALS`). `mcp/servers_updated` was not found
as a separate string. Rust packs adjacent literals together, so that absence
is weak evidence.

**Session storage.** The guide 2.0.13 unpacks into
`$GROK_HOME/docs/user-guide` describes two stores:

- `17-sessions.md` keeps the 1.x layout that
  [the preserved-state table](#re-trace-preserved-provider-state) relies on:
  `~/.grok/sessions/<encoded-cwd>/<id>/`, with `updates.jsonl` authoritative.
  It adds a `subagents/` directory and a SQLite FTS5 index for
  `grok sessions search`.
- `18-sandbox.md` adds a daemon store: "when the daemon backend runs the
  session" it keeps "the sockets, log and session store" under
  `~/.grok/daemon/run/<profile>`. On the daemon route, `--resume` also finds
  sessions an earlier Grok or the Cursor CLI saved.

`GROK_STORAGE_MODE` and the `features.writeback` pin are still documented.
Signed out, `session/new` refuses before anything is written, so which store
an `agent stdio` session uses remains open. The
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md#agent-engines-and-provider-sdks)
tracks the remaining work from 8342 (retired). Record the write location here
when a version-matched vendor source identifies it or an authorised run
observes it.

**What a move from 1.x needs.** In this order:

1. Select the candidate version once from `cli/unified/latest` and qualify
   that release with a signed-in `agent stdio` run using the manual-test
   checklist item. It should show:
   - which store a session writes under the bridge's policy, and whether
     `session/load` restores a session written by 1.x;
   - `session/close` still keeping history;
   - an edit completing without an approval card under `--always-approve`,
     and a `use_tool` match;
   - which ACP notifications arrive when exercising sub-agents and
     inter-session messages (`subagent_update`, `session_message`,
     `session_message_chunk`), plan changes (`plan_update`, `plan_removed`),
     compaction (`compaction_update`, `compaction_summary_chunk`) and a request
     that needs elicitation. Record which scenarios were exercised;
   - `/compact`, `_x.ai/session/fork`, `_x.ai/interject` and the
     `_x.ai/mcp/*` notifications behaving as the bullets in
     [what Grok declares versus what it does](#what-grok-declares-versus-what-it-does)
     record;
   - whether a `grok.com` login is the "Cursor credential" the hosted route
     wants.
2. Qualify the Cursor hosts under the intended restricted network policy in
   an isolated fixture container. Identify the candidate Cursor hostnames
   for the 2.0 release (including `api2.cursor.sh`), verify each is refused
   from the runtime, and run a signed-in 2.0 `agent stdio` turn under that
   same policy. Record the policy, refused hostnames and turn outcome. If
   refusal blocks completion, isolate which hosts the turn needs and retest
   with only those hosts added to Grok's required network domains
   (`packages/protocol/src/network-allowlist.ts`). Re-run
   `apps/backend/tests/container-live-telemetry-hosts.test.ts` for the existing
   Sentry and Statsig regression check, which uses Grok print mode and a
   loopback provider.
3. The preserved-state re-trace for the daemon store
   (`apps/backend/src/core/containers/state-layout.ts` preserves only
   `~/.grok/sessions`), and the extra 349 MB runtime in every `GROK_HOME`.
4. Skip the `cli/stable` lookup in step 1 of
   [How to upgrade Grok](#how-to-upgrade-grok). Use the qualified
   `cli/unified/latest` version for
   `PINNED_TOOLCHAIN_VERSIONS.grok` in `packages/toolchain/src/manifest.ts`
   and `GROK_BUILD_VERSION` in `docker/Dockerfile`. Point both at
   `cli/unified/agent-host-<version>-<platform>` and do steps 2–4 using the
   unified artifacts and matching checksums.
5. Run steps 5–8 of [How to upgrade Grok](#how-to-upgrade-grok) on that 2.0
   binary. In the migration change, update step 1 to use `cli/unified/latest`
   for subsequent upgrades and remove step 9, the 1.x retirement check.

### Signed-in checks at the 2026-11-28 pins (Grok)

From the 2026-11-28 signed-in run on Mac B (see the Claude section's [signed-in checks](#signed-in-checks-at-the-2026-11-28-pins) for the profile, pins and evidence). None ran: there was no valid login. The host Grok login expired
at 2026-11-27T01:28:51Z, so the launcher withheld it, and the backend reported
`needs-auth`. No sign-in was attempted. Left open, at Grok 1.0.88:

- 1020 (retired) task 9 step 1: `session/new`, an edit without an approval
  card, a `use_tool` match, `/compact` over ACP and `session_info_update`.
- Step 3: `slash-command-inactive.spec.ts`. The spec does not support Grok.
- 1031 (retired) task 9 steps 2 and 3.
- Task 13's ACP billed cost.
- Task 15: whether remote settings can override `GROK_STORAGE_MODE=local`.

## Antigravity (ACP)

Antigravity runs on the ACP bridge (`bridges/acp-bridge/`) with the
launcher record in `apps/backend/src/core/acp-provider-launch.ts` and its
quirks in `bridges/acp-bridge/src/antigravity-acp.ts`
([agent-engines.md](../architecture/agent-engines.md#antigravity)).

### What 1.5.12 was observed to do

Read with the release binary and a throwaway `HOME`, with no login:

- `initialize` answers protocol 1, `loadSession`, `sessionCapabilities`
  `resume`, `close`, `load`, `list`, `promptCapabilities` `image` and
  `embeddedContext`, `_meta.antigravity.systemPrompt.append: true`, and auth
  methods `oauth-personal`, `oauth-business`, `gemini-api-key` and
  `agent-platform`. `mcpCapabilities.http` appears only with
  `--process-per-session`.
- `session/new` without a login answers `-32000 Authentication required` at
  once. `authenticate` with `oauth-personal` and no login waits on an
  interactive sign-in; it answered "No browser is available … Run agy acp --login"
  (`-32603`) with no display and `-32800 Sign-in was cancelled`
  when stdin closed.

Not observed (no login was available): a signed-in session's
`configOptions`, model and thinking IDs, mode IDs, the question wire form,
tool-call metadata, usage fields, steering, HTTP MCP tool delivery, and
whether a stored login serves session requests without `authenticate` (the
bridge assumes it does). Record each when it is first checked live.

### What 1.5.23 was observed to do

Read on 2026-12-03 the same way (release binary, throwaway `HOME`, no login),
against ACP SDK `2.12.1`, plus `strings` and the changelog the binary embeds
(its newest entry is 1.5.22):

- `initialize` answers as 1.5.12 did, and `sessionCapabilities` now also
  advertises `additionalDirectories: {}` and `fork: {}` (unstable
  `session/fork`; the binary has a `handleSessionFork` handler). It adds
  `auth.logout`, `_meta.antigravity.tier` and `agentInfo` (`1.5.23`).
  `session/new` without a login still answers `-32000 Authentication
  required`. `acp --process-per-session` is still a flag, and the binary still
  names `AGY_CLI_DISABLE_AUTO_UPDATE`.
- It sends ACP's stable `elicitation/create` for a question
  (`buildQuestionElicitation`) and asks in chat instead when the client
  rejects it. The bridge now offers `elicitation` (form and url), so a question
  may arrive as a form card rather than an `interaction_*` permission request;
  a form the shared card cannot collect is declined and agy asks in chat.
  Which form agy uses needs a signed-in check.
- The binary names none of `subagent_update`, `session_message_chunk`,
  `plan_update`, `plan_removed`, `compaction_update` or
  `compaction_summary_chunk`. Its `session_message` strings are its own
  `send_session_message` tool, not the ACP update.
- Changelog: an unknown session id now fails `-32002` rather than `-32603`
  (1.5.15), `session/load` and `session/resume` refuse another app's
  conversation with `-32002` (1.5.20), and an `edit_file` with several edits
  asks permission with one diff per hunk (1.5.22). The bridge answers `-32002`
on `session/load`, `session/resume` and `session/prompt` as an unknown
session (404, "ACP session was not found"), and puts each `diff` item of a
permission request's `toolCall.content` on the approval as its own entry
(`diffs`, bounded, `diffsOmitted`), which the backend maps onto the approval
card's `presentation.fileChanges` (one compact diff per hunk).

The bridge forks through standard `session/fork` when the child advertises
`sessionCapabilities.fork` (`acp-fork.ts`): the whole conversation, so a fork
at a message is taken only while it is in the latest turn, and the fork is
adopted with `session/load`. The fork action stays off in the shared
capability row (`native-agent.ts` turns `fork` on for Grok only) until it is
qualified signed in.

### What 1.5.29 was observed to do

Read on 2026-12-11 the same way (release binary, throwaway `HOME`, no login,
`acp --process-per-session`), beside the 1.5.23 release binary (its download
matched the old pin), against ACP SDK `2.15.0`. 1.5.29 has no changelog
entry of its own; the embedded changelog's newest entry is 1.5.28.

- `initialize` differs from 1.5.23 in three places:
  `promptCapabilities.audio` is now `true`, `_meta.antigravity.autoReview:
  true` is new, and the `oauth-business` auth method is gone (`oauth-personal`
  is now labelled "Continue with Google"). Nothing in Orkestrator names
  `oauth-business` (only the 1.5.12 test fixture does). `session/new` without
  a login still answers `-32000 Authentication required`, with or without the
  `eagerMcpServers` meta below. The binary still names
  `AGY_CLI_DISABLE_AUTO_UPDATE`, `handleSessionFork`,
  `buildQuestionElicitation` and the `.gemini/config/skills` and
  `~/.agents/skills` roots `agent-skills.ts` lists, and still names none of
  the stable ACP updates listed above.
- **Client MCP tools load lazily since 1.5.26.** Client-configured MCP
  servers reach the model through a `call_mcp_tool` wrapper instead of their
  own schemas, unless the client opts in through
  `_meta.antigravity.eagerMcpServers` (a list of server names; the binary
  also takes one string and ignores non-string entries),
  `_meta.antigravity.forceAllToolsEager`, or a per-tool
  `_meta["antigravity/alwaysLoad"]`. The bridge names every server it sends
  in `eagerMcpServers` on `session/new`, `session/load`, `session/resume`
  and `session/fork` (`withAntigravityEagerMcpServers` in
  `antigravity-acp.ts`), merged beside `systemPrompt.append`, so the
  Orkestrator tools are in the first prompt's tool list. That the request
  `_meta` is where agy reads it, and that the first prompt then sees the
  tools, needs a signed-in check (manual-test checklist).
- 1.5.26 also serves HTTP MCP in the default single-process mode (the bridge
  keeps `--process-per-session`) and stopped saving client MCP headers and
  tokens into conversations and forks.
- 1.5.27 accepts inline `audio` blocks and embedded `audio/*`, `video/*` and
  `application/pdf` resources in `session/prompt`, rejecting malformed or
  oversized media with `-32602`. The bridge sends no audio or video, and PDF
  stays off until the signed-in check in
  [8368](../todo/agent-engines/8368-antigravity-pdf-attachments.md).
- 1.5.25 attaches `autoReview` metadata to `tool_call` notifications and
  `session/request_permission` in `auto` and `accept-edits` modes, so a client
  can tell auto-approved calls from escalated ones. The bridge ignores it.
- 1.5.28 adds per-turn forks: `agent_message_chunk` and
  `agent_thought_chunk` carry step-keyed `messageId`s, and `session/fork`
  honours `_meta.jetbrains.air.fork.messageId` to branch after that turn. The
  bridge still forks the whole conversation, so a fork at a message is still
  taken only at the latest turn. 1.5.28 also stopped `agy acp` resuming
  unrelated interrupted conversations on startup, which could race
  `session/resume`.

### How to upgrade Antigravity

1. Pick the release on `google-antigravity/antigravity-cli` and read its
   asset digests: `gh api repos/google-antigravity/antigravity-cli/releases/tags/<version>`.
2. Set `PINNED_TOOLCHAIN_VERSIONS.antigravity` in
   `packages/toolchain/src/manifest.ts` and each `antigravityArtifact` row:
   the archive size and SHA-256 (the release's own digest), and the size and
   SHA-256 of the `antigravity` executable inside it (extract each of the four
   macOS/Linux archives into its own empty directory and hash the file).
3. Mirror the version into `ANTIGRAVITY_CLI_VERSION` and the linux digests
   into the `ANTIGRAVITY_SHA` literals in `docker/Dockerfile`, and the
   version into `PROVIDER_STATE_TRACED_VERSIONS` in
   `apps/backend/src/core/containers/state-layout.ts`.
4. Re-run the `initialize` probe above (`agy acp --process-per-session` with
   a throwaway `HOME`), compare it with the list, and check that
   `AGY_CLI_DISABLE_AUTO_UPDATE` is still honoured. Read the changelog the
   binary embeds (`strings` from `# Antigravity CLI Changelog`) for `agy acp`
   entries, and check that `_meta.antigravity.eagerMcpServers` is still named
   (`strings | grep -c eagerMcpServers`): without it the Orkestrator tools
   load lazily again.
5. With a signed-in host, smoke-test an interactive tab: a prompt, a native
   edit, a question, Stop, reload and resume, and the inactive-environment
   path.

## Repository-wide validation

A pin change can add a native goal command or tool, or move a turn edge the goal
loop relies on, so re-run `mise run test:agent:goals --credential-source <platform>`
for the changed provider ([goals.md](../architecture/goals.md)). It makes real
model calls and is never part of the default tier.

Run the cheap drift, downloader, and manager checks before live downloads:

```bash
bun test tests/unit/version-drift.test.ts \
  tests/unit/download-agent.test.ts \
  tests/unit/verify-toolchain-artifacts.test.ts \
  packages/toolchain/src/manager.test.ts \
  tests/unit/bridge-packaging.test.ts --parallel
bun test --cwd apps/backend tests/container-state-layout.test.ts
```

For a repository-wide agent upgrade, verify every pinned URL, archive digest,
and extracted executable digest rather than only the current host target:

```bash
mise run verify:toolchains:live
```

`verify:toolchains:live` covers only what the manifest pins. Verify
`@cursor/sdk` by building the Cursor SDK bridge and running its suite, as
described in its section.

Then run provider-specific typechecks and tests above, build the Docker image,
and finish with the full suite:

```bash
mise run test
```

Finally verify the inactive-environment path for each provider: start a turn,
switch to another environment while it runs or waits for input, return after it
finishes, and confirm that messages, status, questions/approvals, and controls
rehydrate from authoritative backend state.

Re-qualify slash commands for every provider whose pin moved, before the
upgrade merges (mandatory, per
[Re-qualify live features after a bump](#re-qualify-live-features-after-a-bump)): the qualified rows in
[`native-agent-commands.md`](../architecture/native-agent-commands.md#provider-support)
name the versions they were proved on, and a pin they no longer match is an
unproven claim. The scripted probes in `scripts/slash-probes/` need no
Orkestrator profile and cost seconds (`codex-disabled-skills-probe.mjs` needs no
sign-in; `pi-commands-probe.mjs` uses the host's Pi login by path and runs a few
short model turns). For a Codex or Claude upgrade also run
`e2e/agent-testing/slash-command-inactive.spec.ts` (see
[`agent-testing.md`](agent-testing.md#live-slash-commands-in-an-inactive-environment)).
Then update the pins in that section, or list what changed as unavailable with
a reason.

Before committing, search for both the old SDK and CLI version literals:

```bash
rg -n '<old-version>' --hidden --glob '!node_modules' --glob '!.git' .
```

Classify every result as an authoritative pin, generated artifact, lockfile,
compatibility comment, or intentionally independent test fixture. This avoids
both stale production pins and meaningless mechanical fixture churn.

### Image checks at the 2026-12-11 pins

The phase 1 bump (Codex 0.177.1, ACP SDK 2.15.0, Grok 1.0.106, Antigravity
1.5.29) built and smoked the image in its own session on 2026-12-11, on
Linux host A (x64, 16 cores, Docker 29.9.2), without credentials:

- **Image build: passed.** `mise run docker:build:dev` built
  `orkestrator-v2:dev-5afbc2ce5fca` (image id `sha256:8a33859a5784…`, amd64)
  in 131 s, including the build-time `agy --version` check of Antigravity
  1.5.29 and the `GROK_SHA`/`ANTIGRAVITY_SHA` digest checks.
- **Final-image smoke: passed** (26 s). It verified `claude` 2.1.335,
  `codex` 0.177.1 with its code-mode host, `opencode2` 2.4.4, `grok` 1.0.106
  and `pi` 1.8.0, all five bridges' `/global/health`, the firewall sets,
  Chromium as `node` and the root boundary.
- Not run: the Docker fixture suite (`test:agent:docker:isolated`) and the
  arm64 build.

Separate qualification on Linux x86-64 used a disposable rootless Docker
daemon and loopback models. With Codex 0.177.1,
`verify:codex:network-approval` and `verify:codex:network-card` passed.
The card probe ran both the managed network case and the requirements
configuration that leaves out `danger-full-access`.

### Image checks at the 2026-12-03 pins

The 2026-12-03 upgrade (#2629) could not build the image or run the
final-image smoke, because its session was refused the Docker socket. Both
were run afterwards, on 2026-12-06, on Linux host A (Linux x86_64, Docker
29.9.2), at `main` `5124c9a58`, without credentials and with fake engines only:

- **Image build: passed.** `mise run docker:build:dev` built
  `orkestrator-v2:dev-7fabb319e3db` (image id `sha256:54b133357b8c…`, amd64).
  The Dockerfile installs Antigravity 1.5.23 and invokes `agy --version`
  during the build to check that the CLI is runnable.
  Use the development image on a shared host: `mise run docker:build` retags
  `orkestrator-v2:latest`.
- **Final-image smoke: passed.**
  `bash docker/tests/final-image-smoke.sh orkestrator-v2:dev-7fabb319e3db`
  (26 s). The smoke verified the pinned versions of `claude` 2.1.335, `codex`
  0.173.0, `opencode2` 2.4.4, `grok` 1.0.100 and `pi` 1.8.0, with
  `playwright` 1.65.1, `bun` 1.4.4 and `node` 24.22.3. Codex's code-mode
  host was present beside it. All five bridges answered `/global/health` and
  shipped only `dist`. The firewall set checks, Chromium as `node` and the
  root boundary smoke passed.
- **Docker fixture suite: one failure, not caused by the pins.**
  `mise run test:agent:docker:isolated` runs `test:agent:docker` on two
  disposable profiles. It rebuilt the same image from cache, and its own smoke
  and image qualification (`claude-config-filter-docker.test.ts`) passed. It
  then exited 1 after 603 s: 26 passed, 8 skipped and 1 failed.
  - The eight skipped cases are opt-in. They need a live login, a billed
    switch or a fake-review switch: the real Cursor and Pi cells, Grok login
    renewal, live Claude approval stop, live terminal Claude signal, both
    Multi Review read-only canaries, and the live annotation agent.
  - The Cursor and Pi cells passed on the new pins (Cursor SDK 1.5.3 and
    Pi 1.8.0 bridges).
  - The failing case was `container-files-wiring.spec.ts` ("container Files
    panel follows changes across switch, hidden document, reload and two
    windows"). It passed alone (2 of 2). The paired command that reproduced
    it is under
    [Container app wiring qualification](agent-testing.md#container-app-wiring-qualification).
  - It failed again when run after `container-fake-engines.spec.ts`. It
    also failed that way at #2629's parent `574501285`, whose image carried
    the old pins (`claude` 2.1.326, `codex` 0.169.0, `opencode2` 2.3.1,
    `grok` 1.0.88, `pi` 1.5.2).
  - Cause: the fake-engine cells leave the fixture container unread. When
    the Files spec opens that container, its unread toast appears over the
    Files panel's Changes tab, and the pointer hovering it keeps it open.
    To-do 8348 (retired 2026-12-07) tracked the fix. The spec dismisses the
    toast after each selection. On Linux host A at `5bdc0b951` (2026-12-07), the
    ordered pair passed 7 of 7 and the Files spec alone passed 3 of 3. The
    isolated Docker suite then failed only the narrow
    `container-settings.spec.ts` case, blocked by the same toast. That spec
    now dismisses it too. At `530998ece` it passed 3 of 3 alone, and the
    isolated Docker suite exited 0 with 12 passed and 3 skipped in shard 1
    and 16 passed and 5 skipped in shard 2. Details and reproduction are
    under [Container app wiring qualification](agent-testing.md#container-app-wiring-qualification). The original to-do is available with
    `git show 8ea4e42d2:docs/todo/containers-and-environments/8348-docker-fixture-files-panel-unread-toast-order.md`.

The images, profiles, containers, volumes and networks these runs created
were removed afterwards.

Still not run at these pins: the Codex Docker checks
(`verify:codex:network-approval`, `verify:codex:network-card`) and OpenCode's
`verify:opencode2:container`, listed under their providers above.

## Rollback

An agent upgrade should be one reviewable change per provider.
Revert the SDK manifests/lockfiles, CLI pins, artifact hashes, Docker pin,
and—only for Codex—the generated protocol as one unit. After reverting, reinstall with Bun,
rerun the provider's drift/contract tests, and rebuild the container. Cached
newer toolchains and provider-created session data are not themselves rolled
back; verify that a session created by the newer release can still be resumed if
downgrade compatibility matters.

## Updating Bun and lockfiles

When bumping the Bun runtime, changing a dependency, or changing package
metadata that Bun records (including a workspace package's `version`),
regenerate lockfiles with the Bun version pinned by `mise.toml`. Do not hand-edit
`bun.lock`, and do not omit a lockfile change just because no dependency version
changed.

Regenerate every tracked lockfile from the directory that owns it. The root
install does not replace the standalone Claude bridge lockfile:

```bash
mise exec -- bun install
mise exec -- bun install --cwd bridges/claude-bridge
```

Review the lockfile diff, then prove both files are current by repeating the
installs in frozen mode and running the drift test:

```bash
git diff -- bun.lock bridges/claude-bridge/bun.lock
mise exec -- bun install --frozen-lockfile
mise exec -- bun install --cwd bridges/claude-bridge --frozen-lockfile
mise exec -- bun test tests/unit/version-drift.test.ts
```

If another standalone `bun.lock` that installs in place is added later, add its
owning directory to both command lists and to the lockfile coverage in
`tests/unit/version-drift.test.ts`.

The lockfiles under `packages/cli/bridge-runtimes/<bridge>/` and
`packages/cli/release-runtime/` are packaging inputs. Never run `bun install`
in those directories, and never plan it as validation: each bridge
manifest names a patch that is not in its directory (packaging copies it in), so
the install always fails. Regenerate them with
`bun packages/cli/scripts/lock-bridge-runtimes.ts`;
`packages/cli/tests/cli.test.ts` checks them.

`docker/artifact-preview-worker/package-lock.json` is the one npm lockfile: the
worker image runs Node and installs with `npm ci`. When the backend's
`playwright-core` pin changes, update that directory's `package.json` and
regenerate the lockfile with the base image's own npm (`npm install
--package-lock-only --ignore-scripts` in a container of the worker image); the
drift test checks the manifest, lockfile, backend pin and base-image tag agree.

## Other dependencies

Everything that is not an agent SDK or CLI (renderer and backend libraries,
Electron, Bun, Docker image tools, CI actions) follows the same lockfile rules
([Updating Bun and lockfiles](#updating-bun-and-lockfiles)) plus these. Outstanding upgrades are
tracked in [`docs/todo/cross-cutting/0032-dependency-upgrades.md`](../todo/cross-cutting/0032-dependency-upgrades.md).

Finding what is outdated: `mise exec -- bun outdated --filter='*'` and
`mise exec -- bun audit` (both read-only), then `npm view <pkg> dist-tags`.
`bun outdated` follows the `latest` tag only, so it misses a release
published under a line tag (electron-builder 26 publishes under `v26`).

- **Bun alone.** Bump Bun in its own change, never inside a dependency batch:
  every later change regenerates lockfiles with the Bun `mise.toml` pins. Bun is
  pinned in `mise.toml`, root `packageManager`, `packages/cli` `engines`,
  `scripts/download-bun.sh` (version and four SHA-256s; this Bun ships inside
  the desktop app), the site's `apps/web-public/public/install.sh`
  (`PINNED_BUN` and nine SHA-256s from the release's `SHASUMS256.txt`: the
  four above plus the `-baseline` and `-musl` archives; this Bun is what a new
  standalone host gets and the oldest one the script accepts, and the change
  deploys with the site), both `oven/bun` base images and version checks in
  `docker/Dockerfile`, the base image and Bun link in `docker/portable/Dockerfile`,
  and the `@types/bun` ranges. `version-drift.test.ts`
  enforces them, `mise run docker:check-base` resolves the new base digest,
  and `.github/workflows/validate-bun-runtime.yml` runs on the change on Linux.
  Start [macOS checks](testing-guide.md#macos-checks-in-ci) on the branch for the
  two Mac builds.
- **Pins that move together.** The `@tiptap/*` exact pins; the
  `@modelcontextprotocol/client` pins in backend, cursor-bridge and pi-bridge
  (and `node`/`server`, which peer on each other); `@playwright/test`,
  `playwright`, both `playwright-core` pins and `PLAYWRIGHT_VERSION` in both
  Dockerfiles (drift-tested, also refresh `pinned_version`, the sha512 package
  hashes from `bun.lock`, the Chromium version and ffmpeg revision from
  `playwright-core`'s `browsers.json`, and both architectures’ archive hashes
  in `docker/portable/install-playwright.sh`; the drift test checks all but
  the archive hashes, which only the image build verifies);
  `sharp` in backend and CLI; every `@radix-ui/react-*`
  (they must dedupe to one copy of their shared layers); `vite` with
  `@vitejs/plugin-react`; mise in `config/mise-version.json` and the
  two Dockerfiles (drift-tested, with SHA-256s).
- **`@types/node` follows the runtime.** Bridges, backend, toolchain and root
  tests run under Bun, so they use the Node major Bun reports. `apps/desktop`
  runs on Electron's Node and matches the `@types/node` Electron depends on.
- **Intentional holds.** `test-fixtures/preview-vite` stands in for a user's app
  and stays on its pinned Vite. `marked` stays on the major `@tiptap/markdown`
  depends on, so the lexer in `components/markdown/tiptap-extensions.ts` and
  Tiptap's parser share one copy.
- **Overrides and patches.** `patches/` holds the agent-SDK patches and three for
  libraries: react-virtuoso
  ([transcript-scroll.md](../architecture/transcript-scroll.md#maintaining-the-virtuoso-patch)),
  Testing Library's `waitFor` interval
  ([test-wait-review.md](test-wait-review.md#testing-library-waitfor-interval)) and
  `@radix-ui/react-dismissable-layer`. The Radix one makes a menu, select list or
  dialog notice a press outside it from the moment it opens (flake
  [11123](../tests/flaky-tests/web-ui/11123-menu-misses-touch-as-it-opens.md)).
  `apps/web` names that package only so that the `patched-dependencies` guard
  can check the installed copy. Each Radix package chooses its own version of
  it, so an upgrade can bring in a newer, unpatched copy while the `apps/web`
  pin stays; the guard fails when `bun.lock` resolves any version of a patched
  package that no patch covers. When it does, move the pin to the new version
  and recreate the patch with `bun patch` in both `dist/index.js` and
  `dist/index.mjs`, or drop the pin and the patch if that version no longer adds its
  `pointerdown` listener in a timeout, and run `e2e/FocusVisibility.spec.ts`. Root
  `overrides.dompurify` lifts the copy `monaco-editor` declares; Monaco bundles
  its own DOMPurify, so the override only affects `bun audit`.

Validation beyond `format:check`, `lint`, `typecheck` and `test` (one suite per
`test:logged` command):

| Change touches | Also run |
| --- | --- |
| Lockfiles | Both frozen installs and `bun test tests/unit/version-drift.test.ts` |
| Renderer behaviour (Radix, Monaco, Tiptap, icons, Vite) | `test:browser`, `test:agent:browser:isolated`; design canvas: `test:agent:design:isolated` |
| Electron, electron-builder | `build:electron`, `test:agent:electron`, `package:linux` / `package:mac`, `verify:packaged-backend`; see [releasing.md](releasing.md) for the macOS floor |
| Native or bundled backend deps (`sharp`, `playwright-core`) | `verify:packaged-backend`, `smoke:cli`, `test:cli:scenarios` |
| Dockerfile (Bun, mise, delta, Playwright) | `docker:check-base`, `docker:build`, `test:agent:docker` |
