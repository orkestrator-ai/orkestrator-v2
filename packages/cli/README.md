# Orkestrator backend and client

The `orkestrator` executable has three modes:

- **Service** — `orkestrator`, `orkestrator serve …`, or the historical
  `orkestrator --host … --port …` forms run the backend in the foreground.
- **Client** — `orkestrator <group> <command> …` talks to a backend that is
  already running. Client commands never start a backend.
- **Problem report** — `orkestrator --fix AGENT` opens a coding agent to
  collect diagnostics and draft a GitHub issue.

## Reporting a problem

Something wrong with Orkestrator? Let a coding agent help you report it:

```bash
bunx orkestrator --fix claude    # or codex, opencode
```

Instead of starting Orkestrator, this opens that agent's interactive session
with instructions to ask what went wrong, read Orkestrator's logs and version
details on this machine, and draft a GitHub issue for
`orkestrator-ai/orkestrator-v2`. The agent is told to stay read-only, redact
credentials and personal details, and file only after you approve the draft
(through `gh`, or by giving you the new-issue link). It works in a new
temporary directory and saves the draft there as `issue.md`.

The agent on `PATH` is used; otherwise the copy Orkestrator installed. Pass
`--data-dir DIR` when the backend uses a non-default data directory. Run
`orkestrator --fix --help` for details.

For unattended work with the desktop installed, quit the app first. Run
`orkestrator service install --desktop` and select how remote clients will
connect. Use the same data directory as the desktop. Reopen the app after
`orkestrator service status` shows both desktop mode and active backend owner
as `service`. The app can now quit while jobs continue. To stop and revert,
quit the app and run `orkestrator service uninstall` for that directory.
Reopen the app to start its own backend. Installation without `--desktop`
keeps the existing desktop preference.

Run the Orkestrator backend service without installing the desktop application:

```bash
bunx orkestrator
```

The service stays in the foreground and stops cleanly when it receives Ctrl-C,
SIGINT, or SIGTERM. It stores persistent state in the normal Orkestrator data
directory.

For the hosted web client, publish the backend through Tailscale Serve and allow
the Orkestrator origins:

```bash
bunx orkestrator \
  --tailscale-serve \
  --allowed-origins https://orkestrator.dev,https://www.orkestrator.dev
```

For a loopback-only service:

```bash
bunx orkestrator \
  --host 127.0.0.1 \
  --port 34121 \
  --allow-non-tailscale-bind
```

Only the default data directory's backend defaults to port 34121. With another
`--data-dir` and no `--port`, the backend takes a free port that changes on each
start, so pass `--port` if remote clients need a stable address.

Or install Bun when needed and start the service in one command:

```bash
curl -fsSL https://orkestrator.dev/install.sh | bash
```

Pass backend arguments through the installer with `bash -s --`:

```bash
curl -fsSL https://orkestrator.dev/install.sh | \
  bash -s -- --tailscale-serve \
  --allowed-origins https://orkestrator.dev,https://www.orkestrator.dev
```

The installer runs the Stable release stated at the top of the script, which you
can read before piping it into `bash`. It moves when a new Stable release is
pinned, so it can trail `bunx orkestrator` for a short time. To start on another
release, set `ORKESTRATOR_INSTALL_VERSION` to an npm tag or a version:

```bash
curl -fsSL https://orkestrator.dev/install.sh | ORKESTRATOR_INSTALL_VERSION=alpha bash
```

When Bun is missing, the installer downloads the Bun version stated in the
script into `${BUN_INSTALL:-~/.bun}/bin` and refuses any archive whose SHA-256
is not the one stated beside it. It does not edit your shell profile; add that
directory to `PATH` to run `bun` yourself.

A Bun you already have is used when it is at least that version: first the one
on `PATH`, then the one in `${BUN_INSTALL:-~/.bun}/bin`. When both are older, or
their version cannot be read, the installer leaves them and your `PATH` alone
and puts the stated Bun in Orkestrator's data directory, at
`<data-dir>/backend/bun/<version>/bun`. Orkestrator goes on running with that
one. If other users of the machine can change that directory or one above it,
the installer names it and stops instead. A release you chose that needs a newer
Bun than the one in use stops the installer with both versions named.

The installer then installs the release with the
dependency versions it was published with (its `bun.lock`) in a temporary
directory, which is removed when the first-run CLI exits. The service runs from
its own installed release in the data directory. A release published before the
lockfile runs through `bun x` instead, or straight from the temporary directory
when `bun x` would start it with an older Bun on `PATH`.

macOS and Linux are supported. Docker is required for container environments;
Tailscale is required only for tailnet access and Tailscale Serve.

## Agent binaries

The desktop app downloads the pinned Claude, Codex, OpenCode, Grok and Pi
binaries when it starts. A backend run this way does not, and without them it
falls back to whatever is on `PATH`. Install the exact pinned versions once, and
again after each upgrade:

```bash
orkestrator toolchain install             # what this data directory enables
orkestrator toolchain install --dry-run   # show what would be fetched
```

Every download is checked against its pinned size and SHA-256 before use, into
`<data-dir>/toolchains`. Which tools are installed follows the data directory's
enabled agent platforms (all of them when nothing is configured yet); `--tool`
installs exactly the tools you name instead. On success `toolchains/bin/current`
points at the installed set and the service uses it by default for that data
directory — restart a running service to pick up a new one. A running service
downloads the tool of a provider you enable later by itself, unless you gave it
a tool directory of your own (`ORKESTRATOR_TOOLCHAIN_BIN`); set
`ORKESTRATOR_AUTOMATIC_TOOL_INSTALL=off` in its environment to prevent that.
Pass `--data-dir` when the service does, and see `orkestrator toolchain install --help`.

## Cursor and Pi

The Cursor and Pi bridges ship without their SDKs, which are too large or too
platform-specific to bundle. The first time one starts, the backend installs
the SDK it pins into `<data-dir>/bridge-runtimes/` with
`bun install --frozen-lockfile`, so that first start needs access to the npm
registry. Later starts, and restarts, reuse it.

## Client commands

Select the backend explicitly. A running backend publishes a private
`backend-instance.json` in its data directory; save it once as the default:

```bash
orkestrator connection add local --data-dir "$HOME/.config/orkestrator-v2" --default
orkestrator connection check
```

Remote backends use a private token file or stdin — never a token argument:

```bash
orkestrator connection add laptop --url https://laptop.example.ts.net --credential-file ~/.secrets/token
```

A complete, owned workflow (IDs and request keys are explicit so a script can
recover after a lost response or restart):

```bash
set -euo pipefail
PROJECT=$(orkestrator project add --path /srv/repos/app --request-id "$RUN:add" --output id)
ENV=$(orkestrator environment create --project "$PROJECT" --type local \
  --name "$RUN" --request-id "$RUN:create" --output id)
trap 'orkestrator environment delete "$ENV" --wait deleted --timeout 5m --json >/dev/null' EXIT
orkestrator environment start "$ENV" --wait ready --timeout 10m --json
orkestrator environment config set "$ENV" --set agent.claude.model=opus
orkestrator session start --environment "$ENV" --agent claude \
  --prompt-file task.txt --request-id "$RUN:prompt" --json > launch.json
RUN_ID=$(jq -er '.result.runId' launch.json)
SESSION=$(jq -er '.result.sessionId' launch.json)
orkestrator run wait "$RUN_ID" --timeout 30m --json
orkestrator session transcript "$SESSION" --limit 20 --json > transcript.json
orkestrator changes view "$ENV" --json > changes.json
orkestrator environment exec "$ENV" --wait -- bun test
```

- `--json` prints exactly one envelope on stdout; `--output id` prints only
  the documented ID. Exit codes: 0 ok, 1 failed, 2 invalid input, 3 not
  found/ambiguous/expired, 4 connection/auth, 5 observer deadline,
  6 interaction required, 7 unknown dispatch/outcome, 8 conflict/unsupported,
  130/143 observation interrupted.
- Paths given to `project` commands are on the backend host; prompt, patch,
  attachment (`--attach`) and credential files are read locally.
- `project create` creates a **private GitHub repository** and pushes to it;
  it requires `--github-private`. `project init` makes a local-only repository
  with no remote.
- A prompt whose first word names a provider command (`/review …`) runs it;
  pass `--literal` to send plain text. `session commands` and `session
  command` list and run slash commands by ID. `--enqueue` queues a prompt
  behind a busy session instead of refusing it.
- `review launch|list|get|open|address|cancel` drives Multi Review, and
  `review start`, `pr create`, `pr resolve` and `pr push` open the
  single-agent Review, Create PR, Resolve Conflicts and Push changes agent
  tabs (runs you can `--wait` on; none of them merges).
- `build launch|list|get|cancel` drives a Kanban ticket's Build Pipeline,
  with per-step models (`--step`), per-step instructions (`--instructions`,
  `--instructions-file`) and reviewer rows with a focus (`--reviewer`,
  `--focus`); omitted choices use the saved Build defaults.
- `graph list|show|validate|launch|status|cancel` runs saved graph templates
  (made in the app's designer) in an existing environment or a new worktree or
  container, with role models (`--role`), panel focus (`--focus`), parameters
  (`--param`), inputs (`--input`, `--input-file`) and a Kanban ticket
  (`--ticket`); omitted choices use the template's saved launch defaults.
- Connected to a command node, `--node NODE_ID` runs any command on one of its
  leaf nodes (`orkestrator node list`); `--node all` lists projects,
  environments or attention across every node, tagged by node.
- `orkestrator completion bash|zsh|fish` prints a shell completion script.
- A timeout or Ctrl+C only stops observing. Resume with `orkestrator run wait
  OP`; recover a lost response with `orkestrator run get --request-id KEY
  --action ACTION`. The client never resubmits under a new key.

Run `orkestrator help` and `orkestrator help <group> <command>` for the full
command reference. The contract, retention rules and provider completion
matrix are documented in the repository's `docs/architecture/public-cli.md`.

## Publishing

`dependencies` here lists only the modules `scripts/build.ts` leaves unbundled;
everything else is inlined into `dist/` and `resources/`. `tests/cli.test.ts`
derives that list from the built artifacts, so adding a dependency the bundles do
not resolve — or bumping one in `apps/backend` or `bridges/` without mirroring it
here — fails the suite.

Releases publish this package through GitHub: `mise run release:publish`
starts the "Publish npm package" workflow. `--npm-local` publishes from a
workstation instead, as a fallback for when GitHub Actions is down. See
[releasing.md](../../docs/development/releasing.md#publishing-the-npm-package-from-github).

For the npm step alone on a workstation:

```bash
mise run publish:cli
```

Either way, a smoke test runs first: `smoke:cli` locally, and in the workflow
`smoke-packed.ts --tarball` on the tarball it is about to publish. It packs the
tarball (unless given one), installs it into a scratch project, checks the
unbundled dependencies resolve from the installed layout, runs client
help/version/errors with no backend, starts the backend, drives a fixture
project/environment lifecycle through the installed client, confirms only one
backend ran, and stops it. It needs network access, which is why it is
a publish gate rather than part of `mise run test`.

The npm dist-tag follows the version's update channel: `2.23.0` publishes as
`latest`, `2.23.0-beta` as `beta` and `2.23.0-alpha` as `alpha`, so
`bunx orkestrator` only ever gets a stable release. Try a prerelease with
`bunx orkestrator@beta` or `bunx orkestrator@alpha`.

`dist/client.js` is the client bundle the launcher imports first; it must stay
free of backend imports so client commands never initialize a service.
