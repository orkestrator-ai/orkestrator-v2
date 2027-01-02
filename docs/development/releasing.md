# Releasing the desktop app

Releases are built on maintainer machines, not in CI: the macOS build on a Mac
and the Linux build on a Linux (Arch/Omarchy) machine. Both upload to one GitHub
release on `orkestrator-ai/orkestrator-v2`, which serves the website download
links and the in-app updater.

## Rules for an agent cutting a release

An agent cutting a release runs both desktop builds itself and does not hand
either to the maintainer: `mise run release:desktop` on a Mac, and the Linux
build from the same Mac with `mise run release:linux -- build`, which runs it
on a [Linux builder](#linux-build-from-the-mac) it chooses, over SSH. Check the
builders first with `mise run release:linux -- check`, run as a background task so that a Tailscale
link it prints stays valid while the user approves it.

Give the user every link that needs them as soon as it exists. An agent working
for an Orkestrator coordinator posts it both to the coordinator and in its own
reply; the `release` skill (`.claude/skills/release/SKILL.md`, "Reaching the
user") has the exact steps.

The npm package is published by GitHub, not from a workstation: run
`mise run release:publish` (no `--npm-local`). It dispatches the "Publish npm
package" workflow, whose `npm-publish` deployment needs a maintainer's
approval on GitHub; pass the run address to the user as soon as it reports
`waiting`. `--npm-local` is a fallback for when GitHub Actions is down, used
only when the user asks for it.

## Pending release note: other machines' workspaces open in the window

Include this note in the next release containing plan items 6001 and 6002:

Another machine's workspace now opens directly in the window, in the window's
own tree, on desktop, in a browser and in the iOS app, instead of in a separate
workspace view. Its work keeps running when you switch between machines.

## Pending release note: failed service updates restore the database

Include this note in the next release containing ork-1135:

When an update of the standalone service changes the database and the new
release does not start, the service now goes back to the previous release with
the database from before the update, and keeps the failed one for seven days. An
update does not replace the service launcher that is already running, so this
starts to apply after you install this release and restart the service once.

## Update channels

Each host chooses the releases it updates to in **Settings → Machines →
Updates → Channel**. The version's suffix decides which channel a release ships to:

| Channel | Version | Example | Installed by |
| --- | --- | --- | --- |
| Stable | no suffix | `2.23.0` | everyone |
| Beta | `-beta` | `2.23.0-beta` | Beta and Unstable hosts |
| Unstable | `-alpha` | `2.24.0-alpha` | Unstable hosts |

A numbered suffix (`-beta.2`) works too. It is only needed for a second
prerelease of the same version, because a published version can never be
reused. Any other suffix, such as `-rc.1`, is refused by every release command.

Each suffix also names the release's updater feed (`latest-mac.yml`,
`beta-mac.yml`, `alpha-mac.yml`) and its npm dist-tag (`latest`, `beta`,
`alpha`). A prerelease is published as a GitHub prerelease and never marked
"Latest", so the website's download links keep serving the stable release.
`bunx orkestrator` likewise only installs `latest`; try a prerelease with
`bunx orkestrator@beta`.

`install.sh` on the website runs one stated Stable release rather than an npm
tag, so a bad publish does not reach it until someone moves the pin (step 5
below). It runs that release from the lockfile the release publishes
(`resources/release-runtime/`), the way the standalone service installs an
update. A host without Bun gets the `mise.toml` Bun checked against stated
SHA-256s, and so does a host whose Bun is older than it, in Orkestrator's data
directory and beside the user's own. A Bun bump moves both the version and the
SHA-256s (see [upgrade-agents.md](upgrade-agents.md)). Beta and Unstable users pick their own
release:

```bash
curl -fsSL https://orkestrator.dev/install.sh | ORKESTRATOR_INSTALL_VERSION=alpha bash
```

`alpha` and `beta` are moving tags, so that command takes the same risk as
`bunx orkestrator@alpha`. A host started on a prerelease defaults to that
prerelease's channel. A host already installed from the pinned release moves
with `orkestrator host update channel unstable` or **Settings → Machines →
Updates → Channel**, then updates as usual.

## Cutting a release

1. Set the version, then merge the change through a pull request. The suffix
   picks the channel (see above):

   ```bash
   mise run release:version -- 2.23.0-beta
   ```

   It first checks that the contract manifest is current (`contract:check`'s
   drift check), then writes every manifest listed under
   [Application Version Bumps](#application-version-bumps), regenerates
   and verifies both lockfiles with the pinned Bun, runs the version drift
   test, and writes the release's contract snapshot
   (`packages/protocol/contracts/releases/<version>.json` and any new
   `contracts/domains/` blob) with its `releases/index.json` entry. The index
   also picks up the publication times of releases GitHub has published since
   (read-only `gh release list`; without `gh` it warns and leaves them). Commit
   `packages/protocol/contracts/` with the manifests. A published release
   without a snapshot is reported; `mise run contract:backfill` writes it. It
   refuses a suffix no channel ships and versions older than the current one.
   If a lockfile step fails after the manifests are written, rerun the same
   target to repeat the install and verification steps. A same-target retry
   requires every manifest to already match.
2. **On the Mac** (Apple Silicon), check out `main` at the merge commit.
   For an agent release, check the [builder route](#linux-build-from-the-mac)
   with `mise run release:linux -- check` before starting either desktop build:

   ```bash
   mise run release:desktop
   ```

3. **From the same Mac**, at the same commit, start the Linux build on a
   Linux builder (it can run alongside step 2):

   ```bash
   mise run release:linux -- build
   ```

   It runs `release:desktop` on the builder over SSH; see
   [Linux build from the Mac](#linux-build-from-the-mac). An agent runs the
   build itself after the preflight passes.

4. From either machine, once both builds have finished, publish from the tagged
   checkout:

   ```bash
   mise run release:publish
   ```

   This has GitHub install the Arch package on a clean system
   ([The install check](#the-install-check)), then publishes the npm package
   through the GitHub workflow before making the release public; the maintainer
   approves the `npm-publish` deployment on GitHub. See
   [Publishing the npm package from GitHub](#publishing-the-npm-package-from-github)
   and [Running `release:publish` as an agent](#running-releasepublish-as-an-agent).

5. After a **Stable** release only, pin the installer to it and merge the change
   through a pull request:

   ```bash
   mise run release:pin-installer
   ```

   It stamps the version from `package.json` into
   `apps/web-public/public/install.sh`. It refuses a prerelease, a version older
   than the current pin, and one npm does not have, because a pin to an
   unpublished version would break every install. Do not move the pin in the
   version bump: the hosted site follows `main`, so that merge would go live
   before the release exists on npm. Until this merge reaches the site, the
   installer keeps running the previous Stable release, and hosts update
   themselves from there. Confirm the deploy with
   `curl -fsSL https://orkestrator.dev/install.sh | grep PINNED_RELEASE`.

Every command first prints the channel it releases to, for example
`Releasing v2.23.0-beta to the Beta channel: Beta and Unstable users.`

The first `release:desktop` run creates the `v<version>` tag on `HEAD` and
pushes it. It refuses unless the working tree is clean and `HEAD` is already on
`origin/main`. The second machine finds the tag and only checks that it points
at its `HEAD`. Either run refuses when the tag already names another commit,
locally or on origin. Pushing the tag starts the development container and
[portable worker](../architecture/portable-worker.md) image workflows.

The preview worker needs no release step: packaged builds ship its build
context, and each install builds the worker image locally when it is first
prepared. See
[Preview worker](../architecture/transcript-artifacts-runtime.md#preview-worker).

Each run installs dependencies, builds, and uploads to a **draft** release, so
nothing is visible until `release:publish`. Publishing refuses unless the macOS
and Linux artifacts and their channel's updater feeds are present: for a beta,
`beta-mac.yml` and `beta-linux.yml` (x64) or `beta-linux-arm64.yml` (arm64).
macOS builds replace every generated macOS channel feed in the draft with a
Darwin 22 minimum; publication downloads those feeds and verifies the floor
before making the draft public.

Every build also uploads `toolchain-pins.json`, with the agent CLI and `gh`
pins of the release. A running Orkestrator reads it after a check to show what
an update would change. Before it makes a release public, `release:publish`
publishes the `orkestrator` npm package at the same version under the
channel's dist-tag, so standalone services and desktop apps update to the same
release. It skips npm publishing when the version is already on npm. Pass
`mise run release:publish -- --skip-npm` to leave npm alone.

The package carries the lockfile standalone services install its dependencies
from (`packages/cli/release-runtime/`, copied to
`resources/release-runtime/`). It only changes when someone regenerates it, so
the versions a release ships are in the diff that changed them, and
`mise run smoke:cli` installs and runs them before each publish. Regenerate it
with `bun packages/cli/scripts/lock-bridge-runtimes.ts` after changing a
dependency of `packages/cli`, or to take a transitive security fix;
`packages/cli/tests/cli.test.ts` fails when it no longer matches the package.

### Publishing the npm package from GitHub

This is how releases publish the npm package. Trusted publishing was deferred
on 2026-11-26 and is back in use: v2.40.1-beta (2026-12-07) published this way.
`--npm-local` (below) is a fallback for when GitHub Actions is down.

The desktop builds stay on the maintainer's machines. Only the npm package is
published by GitHub Actions, through
[`.github/workflows/publish-npm.yml`](../../.github/workflows/publish-npm.yml),
with npm trusted publishing (the job's OIDC identity) and provenance. The
workflow uses no npm token, and npm's page for each version published this way
names the commit and workflow it was built by.

`release:publish`, once it has checked that both desktop builds are on the
draft, does the following before making the release public:

1. If the version is already on npm, it skips this step.
2. It looks for a run of the workflow for this tag. A run in flight is joined,
   not duplicated, and a run that already succeeded counts as published, so
   running `release:publish` again after a dropped session or a slow registry
   never publishes twice. Otherwise it dispatches the workflow on `main` with
   the tag.
3. The workflow's `npm-publish` environment holds the job until a required
   reviewer approves it on GitHub. `release:publish` prints the run's address
   and raises a desktop notification the moment the run is waiting. It waits up
   to two hours; the run stays pending and the next `release:publish` attaches
   to it.
4. The job checks out the tag, checks that it is a merged release of this
   version, installs dependencies with the lockfile, then runs
   `bun scripts/publish-cli.ts --ci`: it packs the package once (`prepack`
   builds it, with the build commit), smoke-tests that exact tarball
   (`smoke-packed.ts --tarball`), and publishes it with
   `npm publish --provenance --tag <channel's dist-tag>`.
   The script that prepares the runner's package sources comes from the
   workflow's own commit, because an older tag may not contain it.
5. When the run succeeds, `release:publish` makes the draft public. A failed or
   cancelled run leaves the draft alone: fix the cause and run
   `release:publish` again, which starts a new run. The registry can take
   several minutes to list a version npm has accepted.

The workflow is never triggered by a tag push, because the tag exists before
the desktop builds do and npm must not get a version the release could still
lose. Anyone who can push a branch can dispatch the workflow from it; the
workflow runs only from `main`, and the `npm-publish` environment may deploy
only from `main`, which is what stops another branch's copy publishing.

The one-time setup below is needed before the first workflow run; the
`npm-publish` environment on GitHub already has its required reviewer and
`main` branch policy. See task 5021 in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).

- **GitHub:** create the `npm-publish` environment (Settings → Environments)
  before the first run, because GitHub otherwise creates a missing environment
  on first use with no reviewer and the job would publish unreviewed. Add
  yourself as a required reviewer, leave "Prevent self-review" off (the
  maintainer who runs `release:publish` is the one who approves), and limit
  deployment to the `main` branch.
- **npm:** on the `orkestrator` package's Settings → Trusted publisher, add
  GitHub Actions with organization `orkestrator-ai`, repository
  `orkestrator-v2`, workflow filename `publish-npm.yml`, environment name
  `npm-publish`, and the permission to publish. The same from a terminal,
  logged in with `npm login` (npm 11.15 or newer; a token that bypasses
  two-factor authentication does not work for this):
  `npm trust github orkestrator --file publish-npm.yml --repo orkestrator-ai/orkestrator-v2 --env npm-publish --allow-publish`,
  then `npm trust list orkestrator` to check it. npm allows one trusted
  publisher per package; `npm trust revoke` removes one. Once a release has
  published this way, also set the package's
  publishing access to require two-factor authentication and disallow tokens,
  so only the workflow can publish.

If the project moves to another GitHub repository, update the trusted
publisher entry and the `repository` field of `packages/cli/package.json`
together: npm checks the repository, workflow file name and environment of every
publish against them, and provenance records the repository.

The job needs npm 11.5.1 or newer, which Node 24 provides; `publish-cli.ts`
refuses an older one before publishing anything. Trusted publishing works only
from GitHub-hosted runners.

### npm authentication from this machine

`mise run release:publish -- --npm-local` (or `mise run publish:cli` for the
npm step alone) publishes with `bun publish` from the machine that runs it.
It is a fallback for when GitHub Actions is down, used only when the
maintainer asks for it. The Arch package check needs GitHub Actions too, so
`release:publish` then also takes `--arch-check-local`, on an x86-64 machine with
Docker ([The install check](#the-install-check)). An npm package
published this way carries no provenance. The script never reads an npm token
from disk (a token file is no longer read). It authenticates in one of two ways.

**A token in the environment.** `NPM_CONFIG_TOKEN` (or `BUN_CONFIG_TOKEN`) is
passed to `bun publish`, which uses it without a browser step. Use a granular
access token from npmjs.com with read and write access to the `orkestrator`
package only and "Bypass two-factor authentication" ticked. An agent gets it
there from the saved Orkestrator credential below; a maintainer running the
command by hand can export it for that one command. A token npm rejects is
reported, not replaced by a browser sign-in. Once the package disallows
tokens, this route no longer works.

**Browser approval (no token).** `bun publish` then asks for npm web
authentication on every publish, even when `npm whoami` succeeds. It prints an
`https://www.npmjs.com/auth/cli/...` URL and polls until someone approves it in
a browser; after about five minutes it fails with
`404 Not Found: .../-/v1/done` and nothing is published. This is what stalled
releases: the link expires quickly and is easy to miss. The script watches for
that URL and, the moment it appears:

- shows a desktop notification ("npm publish is waiting for you"), through
  `osascript` on macOS or `notify-send` on Linux, and rings the terminal bell;
- prints the URL in a banner;
- on macOS, opens it in the default browser, so approving is one click.
  `ORKESTRATOR_RELEASE_OPEN_APPROVAL=0` keeps the browser closed; `=1` opens it
  on Linux too.

If the link expires unapproved, the script asks again with a fresh link and a
new notification, up to `ORKESTRATOR_NPM_AUTH_ATTEMPTS` attempts (default 3).
An expired sign-in publishes nothing, so a retry cannot publish twice. Any
other failure is not retried.

#### The saved npm credential (one-time setup)

To use a credential card for npm publishing, the maintainer saves the npm
token once as an Orkestrator credential ([agent-credentials.md](../architecture/agent-credentials.md)):

1. On npmjs.com, create the granular token described above (the longest
   expiry npm allows for a write token; npm caps it at 90 days).
2. In Orkestrator on the Mac, **Settings → Credentials**, save it with the
   name `npm publish token`, limited to this project. The value goes to the
   system keychain; no agent sees it, and it never appears in chat.
3. When it expires, replace its value there. Saving a new value ends grants
   made from the old one.

The saved credential is only for the `--npm-local` fallback; a normal release
does not use it.

### Running `release:publish` as an agent

An agent runs both desktop builds and publishes from the tagged checkout on
the Mac:

- start `mise run release:publish 2>&1; echo "EXIT=$?"` as a background task
  (the `EXIT=` line is the status: a background task reports success even when
  the publish failed);
- use a bounded poll for `workflow: waiting|EXIT=`, and send the workflow run
  address to the user as soon as the deployment is waiting for approval, as
  [the rules above](#rules-for-an-agent-cutting-a-release) say;
- check `EXIT=` to confirm the outcome.

Do not request the `npm publish token` credential for a normal release. Only
when the maintainer asks for the `--npm-local` fallback, follow
[npm authentication from this machine](#npm-authentication-from-this-machine):
with a saved credential, `request_credential` (`envVar: "NPM_CONFIG_TOKEN"`,
command `mise run release:publish -- --npm-local --arch-check-local`) and run it with
`run_with_credential`; without one, pass npm's browser sign-in link to the user
at once, because it expires in about five minutes.

Do not pipe input into the command (such as `sleep 900 | mise run
release:publish`). The pipeline outlives the publish, so `EXIT=` is not written
until the input command ends. An unbounded foreground `until grep ...` loop
then blocks the agent's turn until the tool timeout.

After publishing a Stable release, check the register in
[version-compatibility.md](../architecture/version-compatibility.md#register)
for compatibility paths whose removal condition the moving floor has now met,
and tell their owners.

To rehearse a build without uploading or needing the tag, run
`mise run release:desktop -- --no-publish`. Artifacts land in `release/`.
The local signed `package:release` task also sets `--publish never`, including
when a GitHub token is available.

## Application Version Bumps

Bump the Orkestrator version with `mise run release:version -- <version>`
(`scripts/set-version.ts`). It sets the top-level `version` field in all of
these package manifests, then regenerates and verifies the lockfiles as
described in
[Updating Bun and lockfiles](upgrade-agents.md#updating-bun-and-lockfiles):

- `package.json`
- `apps/backend/package.json`
- `apps/desktop/package.json`
- `apps/web/package.json`
- `apps/web-public/package.json`
- `bridges/acp-bridge/package.json`
- `bridges/cursor-bridge/package.json`
- `bridges/claude-bridge/package.json`
- `bridges/codex-bridge/package.json`
- `bridges/pi-bridge/package.json`
- `packages/cli/package.json`
- `packages/protocol/package.json`
- `packages/toolchain/package.json`

It also refuses to start when the contract manifest has drifted, and writes
the release's contract snapshot under `packages/protocol/contracts/releases/`
(see [version-compatibility.md](../architecture/version-compatibility.md), "The
manifest, the ratchet and CI"); commit it with the bump.

A new versioned manifest must be added to this list and to
`VERSIONED_MANIFESTS` in that script; `tests/unit/release/set-version.test.ts`
fails until both name it. To check a bump by hand:

```bash
rg -n '"version"\s*:' --glob 'package.json' --glob '!node_modules/**'
```

A bump made by hand must then follow
[Updating Bun and lockfiles](upgrade-agents.md#updating-bun-and-lockfiles). A
version-only bump still changes the workspace metadata in the root `bun.lock`; leaving the old values
there causes a later non-frozen `bun install` to dirty an otherwise clean build
worktree.

## Website release summaries

The public website's Releases page (`/releases`, `apps/web-public`) shows the
five most recent published releases in plain language. It renders the
committed file `apps/web-public/src/releases-data.ts` and never calls the
GitHub API, so the page only changes when that file does. After publishing a
release:

1. Read the notes with `gh release list --limit 6` and `gh release view <tag>`.
   When they are empty or thin, use `git log --oneline <previous-tag>..<tag>`
   and `gh pr view <number>` for the changes users would notice.
2. Add the release at the top of `RELEASES` and remove the oldest entry, so
   exactly five remain, newest first.
3. Sort each change into `new`, `improved` or `fixed` (an empty group is not
   shown), merge related changes, and write for users: no pull request numbers,
   to-do or flake ids, file paths or test-only work. `date` is the GitHub
   publish date (UTC); `channel` is `stable` for a Latest release, `beta` for a
   `-beta` tag and `unstable` for an `-alpha` tag.
4. Run `bun test src/ReleasesPage.test.tsx` from `apps/web-public`. It checks
   the count, the order, the release-notes links and the wording rules.

The comment at the top of the data file repeats these steps.

## Portable worker on GHCR

[Publish portable worker](../../.github/workflows/publish-worker.yml) builds
`ghcr.io/orkestrator-ai/orkestrator-v2-worker` on native Linux amd64 and arm64
runners. It uses the repository workflow token and requires no Tailscale or
provider credentials. Each runner pushes by digest and tests that digest
offline. Only after both succeed does the workflow create tags and attest
the combined manifest. For manual deployment use the digest from the run
summary. The [portable launcher](../architecture/portable-worker.md#quick-start)
pins the digest returned by Docker on setup and explicit update.

- **Actions → Publish portable worker → Run workflow** publishes only
  `sha-<full commit>` for the selected ref. The workflow must be on the default
  branch to use the manual trigger.
- For an approved pre-merge test, push a lightweight Git tag with
  `git push origin "HEAD:refs/tags/worker-test-$(git rev-parse HEAD)"`.
  The workflow checks the tag against the commit and publishes only
  `sha-<full commit>`. This leaves the version tags, `release`, `beta` and `latest` untouched.
- A release tag matching both package versions also publishes the exact
  version without a leading `v`. A serialized promotion job moves `release`
  to the newest published version including prereleases
  (`scripts/worker-release-tags.sh promote release`). Beta and stable releases
  also move `beta`, and only stable releases update `latest`, in
  separate jobs that each hold one repository-wide lock
  (`scripts/worker-release-tags.sh promote beta` and `promote latest`).
  `ork-worker update` follows `release` or `latest` for the Unstable or Stable
  [update channel](../architecture/portable-worker.md#full-update), and the newest
  accepted release of all three tags for Beta. Each job leaves its tag
  alone when a newer version in its channel already has a published worker,
  so a slow or rerun older release never moves it backwards. A newer Git tag
  whose worker build failed does not count, and a registry error fails the
  job rather than moving the tag.
  The release workflow for the development container remains independent.

The first package can be private. Verify anonymous access before recommending
a direct pull on a shared host. Publishing never changes package visibility.

## Build commit

`list_nodes` reports the commit each backend was built from
([coordinator.md](../architecture/coordinator.md#multiple-machines)), which is
what answers "does this machine have that fix?" when many merges share one
version. The commit is embedded when the backend is bundled:

1. `scripts/build-commit.ts` prints `HEAD`, or nothing when no commit describes
   the tree exactly (any modified or untracked file, or no repository).
2. The build task exports that as `ORKESTRATOR_BUILD_COMMIT`. A build task sets
   it rather than a build script reading Git, because Turbo restores `dist/**` on
   a cache hit without running the script. The variable is in the `env` of
   `@orkestrator/backend#build` (`turbo.json`) and of the CLI's `build`
   (`packages/cli/turbo.json`), so it is part of both cache keys, and of the
   desktop's through its dependency on the backend. These builds miss the cache
   once per commit.
3. Both `Bun.build` calls for `main.ts` embed it with `define`
   (`buildCommitDefine`), and the backend reads it as `BUILD_COMMIT`. It is never
   read from the environment at runtime.

What each build path reports:

| Path | Reports |
| --- | --- |
| `build`, `build:desktop`, `build:electron`, `build:backend`, `build:cli`, `build:all` | The commit |
| `package:mac`, `package:linux`, `package:linux:unpacked`, `package:release` (through `build:all`) | The commit |
| `release:desktop` (`scripts/release-desktop.ts`, through `build:all`) | The commit |
| `publish:cli` and `release:publish --npm-local` (`bun publish` rebuilds in `prepack`; `scripts/publish-cli.ts` sets the variable) | The commit |
| The "Publish npm package" workflow (`publish-cli.ts --ci`; its `bun pm pack` rebuilds in `prepack` with the variable set, and the tarball it packs is the one published) | The tagged commit |
| `pack:cli` | The commit |
| `.github/workflows/validate-bun-runtime.yml` (`build:all`) | The checked-out commit; on a pull request, its merge commit |
| `.github/workflows/macos-check-leg.yml` (`build:all`) | The checked-out commit |
| `.github/workflows/publish-worker.yml` | The checked-out commit in the bundled backend and the OCI revision label |
| Any path above from a modified tree, or with no Git repository | `null` |
| `dev`, `dev:web`, `dev:test`, and the qualification scripts that start `apps/backend/src/main.ts` | `null`: they run from source |
| `mise run test` and its variants, and `build:cli:test`, `build:all:test` and the tasks that use them (`test:agent:browser`, `test:agent:browser:isolated`, `test:cli:scenarios`, `package:linux:unpacked:test`, `test:package:security`) | `null`, and they keep one cache entry across commits |
| `smoke:cli`, a package's build script run directly, a bare `bunx turbo run build`, `scripts/qualify-preview-worker-upgrade.ts` | `null`: nothing sets the variable |
| `start:web`, `start:web-public` | `null`: they pass `ORKESTRATOR_*` on to the running backend, and so to what it starts, where a stale commit would stamp later builds |

`build:renderer`, `build:web-public`, the bridge builds and `setup` do not build
the backend. The development container image holds no backend. Its `sourceRevision`
(`docker/image-manifest.ts`) is separate.

## Machine prerequisites

| Machine | Needs |
| --- | --- |
| Mac | Apple Silicon; a Developer ID Application certificate in the login keychain; notarization credentials. By default `release:desktop` uses the `orkestrator-notary` keychain profile (`xcrun notarytool store-credentials orkestrator-notary --apple-id <id> --team-id <team>`); setting `APPLE_API_KEY`/`APPLE_API_KEY_ID`/`APPLE_API_ISSUER`, `APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID`, or `APPLE_KEYCHAIN_PROFILE` overrides it. |
| Linux | `mise`, `git`, `gh` signed in, `curl`, `unzip`, `xz`, `bsdtar` (`sudo pacman -S libarchive`), `shasum` (`perl`) and, for the pacman package, `libcrypt.so.1` (`sudo pacman -S libxcrypt-compat`). `mise run release:linux -- check` verifies all of these from the Mac and names what is missing. Docker is optional: with it, the build also runs the [install check](#the-install-check) on the Arch package. |
| Both | `gh auth login` (or `GH_TOKEN`) with write access to the repository. |

macOS auto-update only works for builds signed with a Developer ID, which is why
the base config's ad-hoc signing (`mise run package:mac`) is local-only.

## Artifacts

| Platform | Download | Updater feed | Self-updates |
| --- | --- | --- | --- |
| macOS arm64 | `orkestrator-v2-mac-arm64.dmg` (and a `.zip` the updater uses) | `<channel>-mac.yml` | Yes |
| Linux x64 | `orkestrator-v2-linux-x86_64.AppImage` | `<channel>-linux.yml` | Yes |
| Linux arm64 | `orkestrator-v2-linux-arm64.AppImage` | `<channel>-linux-arm64.yml` | Yes |
| Arch / Omarchy | `orkestrator-v2-linux-x64.pacman` | | No: reinstall to update |

`<channel>` is `latest`, `beta` or `alpha`.

Filenames carry no version. The website reads the latest Stable release's
uploaded assets from GitHub and links each available installer by release tag.
electron-builder names the x64 AppImage `x86_64` and the pacman package `x64`.
On arm64 it names the AppImage `arm64` and the pacman package `aarch64`.
The Linux release config provides pacman's maintainer and project homepage
metadata without changing the local packaging configuration.

## The Arch package

`orkestrator-v2-linux-x64.pacman` installs with `sudo pacman -U <file>` as the
package `orkestrator-ai`. pacman refuses to install it when one name in its
dependency list is unknown, as happened with v2.43.12-beta: the list was
electron-builder's default, which still named `http-parser` after Arch had
dropped it.

### Its dependencies

[`scripts/arch-package-dependencies.ts`](../../scripts/arch-package-dependencies.ts)
holds the list, and `electron-builder.release.linux.config.ts` declares it.
A package is on it because a file in the app is linked to its library (`ldd`),
because Electron opens its library for a feature the app uses, or because the
app starts its program:

| Package | Why |
| --- | --- |
| `alsa-lib` | Linked: `libasound.so.2` |
| `at-spi2-core` | Linked: `libatk-1.0.so.0`, `libatk-bridge-2.0.so.0`, `libatspi.so.0` |
| `cairo` | Linked: `libcairo.so.2` |
| `git` | Started by the backend for every project, worktree and diff |
| `gtk3` | Linked: `libgtk-3.so.0` |
| `libcups` | Linked: `libcups.so.2` |
| `libnotify` | Opened by Electron for desktop notifications: `libnotify.so.4` |
| `libsecret` | Opened by Electron for the keyring behind `safeStorage`: `libsecret-1.so.0` |
| `libx11` | Linked: `libX11.so.6` |
| `libxcb` | Linked: `libxcb.so.1` |
| `libxcomposite` | Linked: `libXcomposite.so.1` |
| `libxdamage` | Linked: `libXdamage.so.1` |
| `libxext` | Linked: `libXext.so.6` |
| `libxfixes` | Linked: `libXfixes.so.3` |
| `libxkbcommon` | Linked: `libxkbcommon.so.0` |
| `libxrandr` | Linked: `libXrandr.so.2` |
| `mesa` | Linked: `libgbm.so.1` |
| `nspr` | Linked: `libnspr4.so` |
| `nss` | Linked: `libnss3.so`, `libnssutil3.so`, `libsmime3.so` |
| `openssh` | Starts `ssh` and `ssh-keygen` for SSH connections to other machines; Git starts `ssh` for SSH remotes |
| `pango` | Linked: `libpango-1.0.so.0` |
| `xdg-utils` | Starts `xdg-open` to open links and folders |

Not on the list:

- glibc, libgcc, libstdc++, dbus, expat, glib2 and systemd-libs: the app is
  linked to them, and Arch's `base` package brings them to every system.
- Docker and tmux: only container environments and Claude tmux tabs start them,
  and the app says which one is missing. pacman's optional dependencies would
  suit them, but the `fpm` that electron-builder 26 ships drops those.
- bubblewrap and socat: only Claude's command sandbox on Linux needs them.
  Without them Claude still runs, with that sandbox off
  ([coordinator.md](../architecture/coordinator.md#claudes-sandbox-on-linux)).
- electron-builder's other defaults. No file in the package is linked to
  `c-ares`, `ffmpeg`, `http-parser`, `libevent`, `libvpx`, `libxslt`, `minizip`,
  `re2` or `snappy` (Electron carries its own copies), and the Electron binary
  does not name `libxss` or `libappindicator-gtk3`.

To change the list, edit that file, the table above and the list in
`tests/unit/release/arch-package.test.ts`, then run the check below on a package
built with it. The test also runs the installed electron-builder and fails when
an upgrade puts anything else into the package.

### The install check

```bash
mise run release:check-arch -- release/orkestrator-v2-linux-x64.pacman
```

It starts a throwaway `archlinux` container, updates it from the package
repositories, looks up every declared dependency, installs the package with
`pacman -U`, and then looks for missing libraries: `ldd` on every x86-64 file of
the package, plus the opened libraries and started programs from the table. It
also checks that the package has electron-builder's `resources/package-type` file
with `pacman` in it, without which the app would refuse
[a restart asked for remotely](../architecture/host-updates.md#restarting-without-an-update).
It names each unknown package and missing library. A file it cannot read or look up
makes the check unfinished, never passed. It takes about a minute, needs
Docker on x86-64 and network access, and never starts the app. It exits 0 when
the package is good, 1 when it is not, and 3 when the check could not run, which
is not a pass.

A release runs it twice:

1. `release:desktop` on Linux runs it on the package it has just built; it
   deletes an earlier package of the same name before packaging. A bad
   package fails the build. By then electron-builder has uploaded it to the
   draft, which stays private; fix the cause and release a new version. Where
   the check cannot run, the build goes on and ends with
   `ARCH PACKAGE INSTALL CHECK NOT RUN` and the reason.
2. `release:publish` has GitHub check the uploaded file in
   [`check-arch-package.yml`](../../.github/workflows/check-arch-package.yml),
   before it publishes to npm or makes the release public, and waits for the
   result (a few minutes, no approval needed). A failure stops the release and
   the message repeats what the check found. The run is tied to the file's
   SHA-256. Publishing again joins a run that is still going and otherwise
   starts a new one, even after a pass: Arch may have dropped a package since.
   Just before the release goes public, the command reads the draft again and
   stops if its Arch packages are no longer the ones that were checked.

When GitHub Actions is down, publish with
`mise run release:publish -- --npm-local --arch-check-local` in a checkout of the
release tag on an x86-64 machine with Docker. `--arch-check-local` downloads the
package from the draft and runs the same check there; `--npm-local` publishes to
npm from that machine
([npm authentication](#npm-authentication-from-this-machine)), because the npm
workflow needs GitHub Actions too. If the check fails or cannot run, nothing is
published; no option publishes an x86-64 package unchecked. An arm64 package is never checked, because
Arch Linux is x86-64 only; both commands say so.

A pull request that changes the check, the list or the Linux release config
builds a package and runs the check on it.

## How the in-app updater decides to run

`apps/desktop/electron/auto-update.ts` enables `electron-updater` only when all
of these hold: the app is packaged, the runtime flavor is `production`,
`app-update.yml` exists in the app's resources, and (on Linux) the app runs as an
AppImage. `app-update.yml` is only embedded by the release configs, so local
`package:*` installs never update themselves. Set
`ORKESTRATOR_DISABLE_AUTO_UPDATE=1` to opt out.

It checks 30 seconds after launch and every 6 hours, downloads in the
background, then asks the user to restart. "Later" installs on the next quit.
On macOS the update installs after the app has quit; opening the app meanwhile
is described in
[host-updates.md](../architecture/host-updates.md#if-the-app-is-reopened-during-a-macos-install).
**Orkestrator AI → Check for Updates…** (**Help → Check for Updates…** on
Windows and Linux) runs a check on demand.

The updater follows the host's update channel, which the Local backend records.
Stable reads GitHub's "Latest" release. Beta and Unstable scan the releases
feed: Beta takes the newest stable or beta release, and Unstable the newest of
any. A stable release has only `latest-*.yml`, which electron-updater falls
back to from any channel. Downgrades are never allowed, so a host moved to a
more stable channel stays on its version until that channel overtakes it. An
update already downloaded from the previous channel still installs on quit.

GitHub's releases feed lists only the most recent releases (about ten), and Beta
skips alphas, so a run of alphas could push every release Beta accepts off the
feed. To prevent that, `release:publish` for an alpha turns every older
published alpha back into a draft, so only one alpha is ever public. A hidden
alpha keeps its tag, assets, npm version and container image; publish its
draft again to bring it back. If hiding fails, the new alpha is still public
and the command only warns; make the older alphas drafts on GitHub by hand.

Remote clients can also check and install through **Settings → Machines →
Updates**,
`orkestrator host update`, or the `host.*` public actions. The app then shows a
60-second countdown instead of the Restart / Later prompt. See
[host-updates.md](../architecture/host-updates.md).

## Minimum macOS version

Electron 44 dropped macOS 12 (Monterey) and Electron 45 keeps that floor, so
the app requires macOS 13 (Ventura) or later.
`build.mac.minimumSystemVersion` (`13.0`) writes `LSMinimumSystemVersion` into
the app's `Info.plist`, so macOS refuses to open it on Monterey with its
standard "can't use this version" message instead of the app crashing at
launch. Raise it when an Electron upgrade raises the floor.

electron-builder 26 does not copy this floor into `latest-mac.yml`.
`scripts/mac-update-feed.ts` adds `minimumSystemVersion: '22.0.0'` (the Darwin
kernel version for macOS 13) to all generated macOS channel feeds after the
draft build. `release:desktop` uploads these replacements, and `release:publish`
validates the actual uploaded feeds before publication, refusing an ungated
draft left by an old or interrupted build. Existing Electron 42 clients on
Darwin 21 therefore skip the update and keep their working app; Darwin 22 may
accept it. Update both the plist floor and feed floor when support changes.

## Linux build from the Mac

Of the preferred Linux builders that pass the check, the one with the lowest load
for its number of cores is used. The last resort is used only when no preferred one
can build. All are reached over Tailscale as `ssh <name>`; the Mac's
`~/.ssh/config` supplies the account.

The machines are named on the Mac, in
`~/.config/orkestrator-release/linux-builders.json` (under `$XDG_CONFIG_HOME` when
that is set). This repository is public, so their names are never committed:

```json
{ "preferred": ["<ssh-host>", "<ssh-host>"], "lastResort": "<ssh-host>" }
```

`lastResort` may be left out. Without the file, `build` and `check` stop and say
what to write, unless `--host` names a machine.
`scripts/release-linux-builders.ts` reads the file and makes the choice.

```bash
mise run release:linux -- check              # which machine would build, and is it ready?
mise run release:linux -- build              # build and upload, following the log
mise run release:linux -- build --no-publish # rehearse without the tag or GitHub
mise run release:linux -- attach             # follow this version's build again
```

How a machine is chosen:

- **Asking.** `build` and `check` ask all of them at once and print what each
  answered and which was chosen, with the reason. Load is the five-minute load
  average divided by the number of cores.
- **A named machine wins.** With `--host` (an SSH host, `user@host` allowed) or
  `ORKESTRATOR_RELEASE_LINUX_HOST`, only that machine is used. If it cannot
  build, the command stops and says what is missing.
- **One machine per version.** The Mac account remembers the machine a version's
  build was started on, in `~/.cache/orkestrator-release/linux-builder/<version>.json`,
  and a retry and `attach` go back to it. Without that file, for example on another
  Mac, the builders are asked for a build of the version first. Naming
  another machine, or another account on the same one, is refused until the first
  one confirms that its build has ended. If that machine is gone for good, the
  message names the file to delete. While one `build` is still connecting, a second
  one on the same Mac is refused.
- **One build across computers.** Before it builds, the builder creates the ref
  `refs/orkestrator/linux-release/<version>` on `origin`, which only one checkout
  can do, and the build deletes it once it has its result, also after a dropped
  connection. A `build` that finds another's claim starts nothing, says
  since when, and exits with 5. Anyone can read the ref, so it names no machine,
  account or path; the message gives the claim's commit, which the machine that
  took it keeps in its state directory. A claim left by a machine that
  died is taken up by a retry in that checkout; the message has the command that
  frees it otherwise. `--no-publish` takes no claim, because it uploads nothing.
- **One approval link.** The search never shows a Tailscale link. Only when no
  preferred machine answers without an approval does the command connect normally
  to one of them, which shows that machine's link. No second link follows in the
  same run: another machine that asks for an approval is left without showing it.
- **After a failed build**, `check` reports on that build's machine and then asks
  all of them, since it may be meant for the next release. A retry of the failed
  version still goes back to its machine.

`check` proves a machine can do the whole build. It starts every command the
build needs, and makes a tiny pacman package and AppImage filesystem with the
packaging tools electron-builder will use: from electron-builder's cache, or
downloaded (about 23 MB) and deleted again. This finds a library that fpm's own
Ruby needs and the machine lacks, such as `libcrypt.so.1` from
`libxcrypt-compat`. Each `not ready:` line names the package to install; `check`
installs nothing and exits with an error. `build` runs the same check on the
builder before it touches the checkout. The tools' versions are pinned in
`scripts/release-linux-remote.sh`, and a test fails when an electron-builder
upgrade moves them.

The checkout is `~/release-builds/orkestrator-v2`, which only releases use; `build`
clones it when it is missing. `--checkout` or
`ORKESTRATOR_RELEASE_LINUX_CHECKOUT` names another, which must exist. A checkout
with uncommitted changes is refused and left as it is.

`build` (`scripts/release-linux-remote.ts`, which sends
`scripts/release-linux-remote.sh` to the builder) runs the check, fetches,
checks out this Mac's `HEAD` detached, and starts `release-desktop.ts build` there under `nohup`. Each start is an attempt with
its own log, result and PID files in
`~/.cache/orkestrator-release/<checkout>/release-desktop-<version>/` on the
builder (`<checkout>` is the checkout's resolved path with every `/` turned
into `_`; `current` names the newest attempt, and attempts beyond the newest
three are removed once their build has ended). The output streams back over
SSH; if the connection drops the build carries on, and `attach` picks up the
newest attempt's log again. A follower keeps the attempt it started with, so a
retry of the same version cannot hand it the retry's result. The command exits
with the build's exit status, once the build has released the checkout lock. The checkout is left detached at the release commit. A linked Git
worktree is a valid `--checkout`.

One build at a time per checkout: `build` takes a lock (a `lock` symlink in
that state directory naming its holder) before it touches the checkout, and
the detached build holds it until its result is written. A second `build`,
for any version, is refused without changing the checkout or the running
build's log; follow the first with `attach`. A lock whose holder has died is
taken over. A start the builder refuses (dirty checkout, unknown commit, a
fetch failure) first clears that version's `current` attempt, so `attach`
then reports no build rather than replaying an older one, and the Mac side
says nothing is running instead of suggesting `attach`.

How it reaches things, so no one has to work them out again:

- **SSH.** For a release with no Tailscale prompt, the maintainer must
  provision and verify an unattended route from the release Mac's identity to
  each builder's account. For Tailscale SSH, this means a narrowly scoped
  policy that permits that source, destination and account without a per-release
  browser check. The maintainer owns the tailnet policy. Verify the route from a
  cold SSH authentication state, with any cached Tailscale check expired.
  With such a route, pass `--unattended` to `check`, `build` and any `attach`.
  This uses SSH batch mode without connection reuse and closes the connection
  as soon as Tailscale asks for approval, so the link it printed is no longer
  waiting for anyone: do not send that one to the user. When the user may have
  to approve, run the helper without `--unattended`, as a background task: it
  notifies and waits for the Tailscale browser check. SSH exits 255 both when
  it cannot connect and when an established session drops. If the builder already
  printed `started the Linux release build`, the build carries on; use
  `attach` to follow it.
- **Git.** An SSH session from the Mac carries no GitHub SSH key, so the
  builder's `origin` (`git@github.com:...`) cannot be fetched as is. The
  script rewrites GitHub to HTTPS and authenticates through the builder's
  signed-in `gh` (`gh auth git-credential`), using `GIT_CONFIG_*` environment
  variables for that one process tree only; the builder's Git config is never
  changed. `check` proves both without the network: it expands a
  `git@github.com:` URL (`git ls-remote --get-url`) and asks Git's credential
  helper for a GitHub credential, printing neither. `release-desktop.ts` pushes the tag the same way when Linux runs
  first.

Both machines may build at once: the tag push and the draft release are
claimed so that concurrent runs agree (see
[Cutting a release](#cutting-a-release)).

## Linux and Omarchy

- The AppImage is built with electron-builder's static AppImage runtime
  (`toolsets.appimage` in `package.json`, currently a beta toolset), so it does
  not need `libfuse2`, which a stock Arch install lacks.
- Electron 38+ runs natively on Wayland (Hyprland) by default.
- Building on the Omarchy machine also proves the build there; launch the
  AppImage and the installed pacman package before publishing.
- Docker must be installed on the host: Orkestrator uses it for container
  environments.
- Without a Secret Service keyring (gnome-keyring or KWallet), Electron's
  `safeStorage` falls back to `basic_text`; the connection manager already
  handles that case.

## Not yet covered

- macOS Intel (x64): both Mac builds would write the channel's `-mac.yml` feed
  and overwrite each other. Add it by building both architectures in one run.
- Linux arm64 packaging has been validated with a no-publish build producing
  both targets; launching those packages and applying a real update remain
  unverified. Windows releases are not yet covered.
- A real update has not been exercised end to end. Before announcing, ship a
  release, install it from the download, ship the next version, and confirm the
  prompt and restart on both platforms. A Stable host ignores prereleases, so
  test those from a Beta or Unstable host.
