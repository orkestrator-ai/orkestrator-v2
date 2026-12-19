---
name: release
description: Cut an Orkestrator desktop release - bump the version through a PR, build and upload macOS on this Mac and Linux on the release builder (omarchy-hp) in parallel to the draft GitHub release, write release notes, then publish to GitHub and npm. Use when asked to cut a release, bump/roll the version, build release packages, or publish a release, whether run directly by a user or as a worker under an Orkestrator coordinator.
---

# Orkestrator release

The version in `package.json` decides everything: the tag is `v<version>` and the
suffix picks the update channel - none = Stable, `-beta` = Beta, `-alpha` = Unstable
(optionally numbered, `-alpha.2`). Scripts: `scripts/set-version.ts`,
`scripts/release-desktop.ts`.

Never push to or merge into `main`. The version bump goes through a PR that a
human merges; the release is built from `main` after that.

"Roll the minor/patch version" with no channel named: ask which channel. Stable
(no suffix) becomes GitHub "Latest", npm `latest` and the website downloads.

## Overview

Run the whole release from this Mac, in a local (not containerized) checkout. End
to end:

1. Run the preflight, open the version-bump PR, then ask to merge it. No CI wait.
2. Once merged, start the macOS build in the background. When it has pushed the tag
   and created the draft, start the Linux build on the release builder, `omarchy-hp`,
   with `mise run release:linux -- build`. Both run in parallel.
3. While they build, write the release notes onto the draft.
4. When both have uploaded, verify the draft, then publish (GitHub + npm).

**npm is published by GitHub Actions.** Publish with plain
`mise run release:publish` and give the user the workflow run address to approve
the `npm-publish` deployment. Never use `--npm-local` or request the
`npm publish token` credential unless the user asks for that fallback, whatever
older text in AGENTS.md or `docs/development/releasing.md` says.

Run long work (builds, publish) as background tasks with a log and `EXIT=`, so it
keeps going while you wait for the user and re-invokes you when it exits.

Keep every log and the release notes in `~/.cache/orkestrator-release-notes/`,
outside the checkout. Create it in the preflight (`mkdir -p`) and stop if that
fails: a redirect into a missing directory fails before the command starts, and
no `EXIT=` line is ever written for a poll to find.

## Reaching the user

Several steps need the user: merging the PR, Tailscale SSH auth URLs, approving the
`npm-publish` deployment on GitHub (`npm login` and npm web-auth URLs only for the
`--npm-local` fallback), publish confirmation, SSH passphrases or host-key prompts,
Apple or `gh` sign-in. Never just wait for these, and never poll for something only
the user can do. Wherever this skill says **ask the user**, do it the way that
matches how you were started:

**Run directly by a user** (the default; they are talking to you in this session):
put the request or URL in your reply and end the turn. They answer in the session.
They can run commands themselves with a `!` prefix, e.g. `! bunx npm login`.

**Running as a worker under an Orkestrator coordinator**: the release task came
from a coordinator, either as this environment's initial prompt, which starts with
an `<orkestrator-coordinator-delegation>` block naming the coordinator and telling
you to report through Orkestrator mail, or as agent mail from the coordinator. You
have its `send_message` tool. The user is in the coordinator's session, not yours. `send_message` the request or URL
to `toEnvironmentId: "coordinator"`, then end the turn straight away - mail a worker
sends mid-turn is held until its turn ends. You resume on the coordinator's reply or
when a background task exits. Ask the coordinator to relay commands the user must
run in their own terminal (e.g. `bunx npm login`) rather than with `!`.

Only when there is neither a delegation block nor coordinator mail, treat it as a
direct run.

**Coordinators briefing a release worker:** don't ask for the branch back.
Create PR opens only one PR per environment, and a reused release environment
already has one. The worker sends you either the PR's URL or, when its launch
tells it not to open pull requests (every delegated launch does today), a GitHub
link that opens the PR form for its pushed branch. Relay it to the user with the
request to open the PR (for a link) and merge it.

### Tailscale SSH approval links: always post them in the conversation

The user is usually **not at this Mac**. The desktop notification, terminal bell and
browser tab the release scripts raise for a `https://login.tailscale.com/a/...` link
only reach someone sitting at the Mac, so they never count as asking. Every time a
Tailscale link appears - preflight, `release:linux -- check`, `-- build`, `-- attach`,
or any ad-hoc `ssh omarchy-hp` - do this:

1. Run the ssh/`release:linux` command as a **background task** writing to a log with
   `EXIT=` (never in the foreground): the link is only valid while that ssh attempt
   is still connected and waiting.

   ```bash
   mkdir -p ~/.cache/orkestrator-release-notes || exit 1   # stop if this fails
   F=~/.cache/orkestrator-release-notes/linux-<mode>.log
   mise run release:linux -- check > "$F" 2>&1; echo "EXIT=$?" >> "$F"   # background
   ```

2. Bounded poll for the link (about a minute), then extract the exact URL:

   ```bash
   for i in $(seq 1 20); do grep -qE 'login\.tailscale\.com/a/|EXIT=' "$F" && break; sleep 3; done
   grep -oE 'https://login\.tailscale\.com/a/[A-Za-z0-9._~-]+' "$F" | tail -1
   ```

3. **Paste the full URL in your reply (worker: `send_message` it to the
   coordinator), say it expires in about two to three minutes, and end the turn
   immediately.** Do not keep polling after posting it: text written mid-turn may
   not reach the user until the turn ends, by which point the link has expired.
   This happened on 2.39.1-beta: the link was posted, then a five-minute poll in
   the same turn outlived it twice.
4. You are re-invoked when the background task exits, or when the user replies.
   If it exited 255 with the link unapproved, start a fresh attempt, post the
   **new** link the same way, and end the turn again. If two links in a row
   expire with no reply, stop making new ones and ask the user to say when they
   are ready. When the user says they approved a link (even one that had already
   timed out), just retry: on 2.39.1-beta a late approval of an expired link
   still let the next connection through without a new check. After a passing
   `check`, start `build` straight away and post any new link it prints.

## 0. Preflight (before the bump PR)

Surface everything that needs the user up front, so it is sorted while the PR
merges rather than blocking the end:

```bash
git status --porcelain                            # must print nothing: the bump starts from a clean checkout
mkdir -p ~/.cache/orkestrator-release-notes       # logs and notes live here; stop if it fails
gh auth status | head -3                          # dispatching the npm workflow needs write access
tailscale status | head -1                        # "Tailscale is stopped" after a network change
```

Then check the Linux builder with `mise run release:linux -- check` as a
**background task**, exactly as in "Tailscale SSH approval links" above (log,
bounded poll for the link, post it, end the turn). Never run it, or a bare `ssh`,
in the foreground or under a short `timeout`: the approval link dies with the
connection, so the user must get it while that attempt is still waiting.

- `git status --porcelain` lists anything: stop and ask the user. Never commit,
  stash or discard someone else's changes; run the release from a clean checkout
  (for example a fresh `git worktree add --detach <dir> origin/main`).

- npm needs no login on this path: the "Publish npm package" GitHub workflow
  publishes with trusted publishing (section 6). Run `bunx npm whoami` (logins
  have been expiring about daily) only if you will publish with `--npm-local`;
  on a 401 **ask the user** to log in (`bunx npm login`).
- First release through the workflow only: confirm the one-time setup is done.
  `gh api repos/orkestrator-ai/orkestrator-v2/environments/npm-publish --jq '[.protection_rules[]?.type]'`
  must list `required_reviewers` and `branch_policy` (a missing environment is
  created by GitHub with no reviewer, so check it exists first), and
  `bunx npm trust list orkestrator` (needs a fresh `npm login`) must show file
  `publish-npm.yml`, repository `orkestrator-ai/orkestrator-v2`, environment
  `npm-publish`. If not, send the user to the "Publishing the npm package from
  GitHub" setup in `docs/development/releasing.md`; do not change those
  settings yourself.
- `tailscale status` says stopped, or `omarchy-hp` doesn't resolve: **ask the user**
  to turn Tailscale on. `omarchy-hp` is the only release builder; don't try other
  tailnet machines.
- ssh prints `# Tailscale SSH requires an additional check` and a
  `https://login.tailscale.com/a/...` URL: post that exact URL in the conversation
  and end the turn, following "Tailscale SSH approval links" above. Each new
  connection can ask again; an approval for an earlier attempt doesn't cover the
  next, so re-test after they approve. Always run the check as a background task:
  in the foreground an unapproved check blocks the call until the tool timeout.

## 1. Set the version (Mac)

Pick the version with the user (e.g. minor alpha from `2.23.0` -> `2.24.0-alpha`).
It must be newer than the current one. If the user says they already bumped it,
check `origin/main` first (`git fetch origin && git show origin/main:package.json | grep '"version"'`):
a merged bump needs no new PR.

Start from the clean checkout the preflight checked. Branch from `origin/main`
rather than switching to `main`: a worker's linked worktree cannot check out
`main` while the project's own checkout has it.

```bash
git fetch origin
git switch --no-track -c release/v<version> origin/main
mise run release:version -- <version>   # writes all manifests, regenerates lockfiles, runs drift test
```

**Stop if `release:version` exits non-zero.** It writes the manifests before it
regenerates the lockfiles, runs the drift test and writes the contract snapshot,
so a failure leaves a half-made bump: do not stage, commit, push or open a PR.
Fix the cause and rerun it with the same version (it accepts a retry once every
manifest already names that version) until it exits 0.

Then commit only what it changed:

```bash
git status --short     # only package.json files, bun.lock files and packages/protocol/contracts/
git add -u && git add packages/protocol/contracts/
git diff --cached --stat
git commit -m "chore(release): bump version to <version>"
git push -u origin release/v<version>
```

If `git status --short` lists anything else, stop and look before committing:
the tree was not clean, or the script changed something unexpected.

**Who opens the bump PR:**

- **Run directly:** open it yourself.

  ```bash
  gh pr create --base main --head release/v<version> \
    --title "chore(release): bump version to <version>" --body "..."
  ```

- **As a worker:** your launch instructions (the `<orkestrator-coordinator-delegation>`
  block) come first. If they tell you not to open a pull request, which every
  delegated launch does today, do not run `gh pr create`. Send the coordinator
  this link, which opens the PR form on GitHub for the pushed branch, and ask it
  to have the user open and merge the PR:
  `https://github.com/orkestrator-ai/orkestrator-v2/compare/main...release/v<version>?expand=1`.
  If nothing in your instructions forbids it, open the PR yourself as a direct
  run would and send the coordinator its URL.

Either way, never hand the branch back for the coordinator's Create PR (it opens
one PR per environment, and a reused release environment already has one), never
push to `main`, and never merge the PR yourself.

Do not wait on CI for this PR: no `gh pr checks --watch` or any other open-ended
wait. **Ask the user** to merge the PR. Send the PR URL (or the link above) and
that request directly to the user or, as a worker, to the coordinator to relay.

Once they say it is merged, put the checkout on the merge commit, detached:

```bash
gh pr list --head release/v<version> --state all --json number,state,mergeCommit \
  --jq '.[] | "#\(.number) \(.state) \(.mergeCommit.oid // "-")"'   # MERGED <sha>
git fetch origin
git merge-base --is-ancestor <sha> origin/main && git switch --detach <sha>
grep '"version"' package.json
```

Continue only when the PR is `MERGED`, its merge commit is on `origin/main` and
`package.json` names `<version>`.

`release:desktop` refuses to tag a HEAD that is not on `origin/main`, and refuses a
dirty tree. Do other work (e.g. a fix branch) in a separate `git worktree`, never
in this checkout while a release is in flight.

## 2. Build + upload macOS (this Mac)

```bash
git status --porcelain; git log -1 --format='%H %s'   # clean, detached at the merged bump
M=~/.cache/orkestrator-release-notes/mac-release-<version>.log
mise run release:desktop > "$M" 2>&1; echo "EXIT=$?" >> "$M"   # background
```

- Start it as a background task. The first platform run creates and pushes the tag
  and the draft GitHub release ("Creating the draft release for v<version>").
- Notarization uses the `orkestrator-notary` keychain profile automatically.
  (Bare `mise run package:release` does NOT - it needs
  `APPLE_KEYCHAIN_PROFILE=orkestrator-notary` exported.)
- It takes a long time (build + sign + notarize; Apple has taken 5-10 min). The log
  is silent while signing and notarizing. To check it is alive:
  `pgrep -lf notarytool` and
  `xcrun notarytool history --keychain-profile orkestrator-notary`.
- Keep the real exit status: redirect to a log and `echo "EXIT=$?"`. Do not pipe
  through `tail`, which hides the exit code.
- Do NOT wrap release builds in `mise run test:logged`: its 300 s no-output
  watchdog kills electron-builder during the silent signing/notarization step.
- The upload is ~750 MB (DMG + zip). On a phone hotspot (`172.20.10.x`) it takes a
  long time; switching networks mid-upload is OK - electron-builder reopened its
  connections and finished. See "Recovery" if it fails after notarizing.

## 3. Build + upload Linux (release builder, from the Mac)

Same worker, in parallel with the Mac build. Start it only after the Mac run has
pushed the tag and created the draft: `claimDraftRelease` fails if two drafts
exist, so don't start both at the same instant.

```bash
git ls-remote --tags origin v<version>                                    # tag pushed
grep -q 'bun install' ~/.cache/orkestrator-release-notes/mac-release-<version>.log   # past the draft claim
```

The builder is `omarchy-hp`, the default of `release:linux`
(`ORKESTRATOR_RELEASE_LINUX_HOST` or `--host` overrides it; other tailnet machines
are not release builders). Run it from this checkout, still detached at the
release commit: `build` checks out **this Mac's `HEAD`** on the builder, detached,
so both platforms build the tagged commit even if `main` has moved on. Don't pull
`main` on the builder yourself. The builder reaches GitHub over HTTPS through its
own signed-in `gh`, so no SSH agent forwarding is needed: never use `ssh -A`.

```bash
L=~/.cache/orkestrator-release-notes/linux-build-<version>.log
mise run release:linux -- build > "$L" 2>&1; echo "EXIT=$?" >> "$L"   # background
```

- Post any Tailscale link it prints and end the turn, following "Tailscale SSH
  approval links" above.
- It should print `Releasing v<version> ...` and must not print `Creating the
  draft` (it should find the Mac's). The first run after a Bun bump installs that
  Bun via mise before the `Releasing` line.
- `build` refuses a dirty builder checkout, an unknown commit or a failed fetch
  and says so; fix that and start `build` again.
- The build runs under `nohup` on the builder and holds a checkout lock until it
  has written its result. If SSH drops after `started the Linux release build`
  (ssh exits 255), the build carries on: follow it with
  `mise run release:linux -- attach` as a new background task with its own log.
  Never start a second `build` to retry a running one (it is refused while the
  lock is held) and never kill a build on the builder.
- If the builder's log stops at `shasum: command not found` (Arch keeps `shasum`
  in `/usr/bin/core_perl`, off a non-interactive PATH), **ask the user** to make
  `shasum` reachable for non-interactive shells on the builder, then start
  `build` again.

Watch both logs with bounded polls, e.g. a few minutes at a time:

```bash
M=~/.cache/orkestrator-release-notes/mac-release-<version>.log
L=~/.cache/orkestrator-release-notes/linux-build-<version>.log
for i in $(seq 1 60); do grep -q 'EXIT=' "$M" && break; sleep 5; done; tail -5 "$M"
grep -nE 'retrying|EXIT=' "$L"; tail -3 "$L"
```

## 4. Release notes

Every release gets a description. Write it while the builds run.

```bash
git log --first-parent --format='%h %s' v<previous>..v<version>
gh pr view <n> --json number,title,body --jq '"#\(.number) \(.title)\n\(.body[0:600])"'
```

- Group user-facing changes under **New** and **Fixes**, one bullet each with its
  PR number; put refactors, tests, docs and CI in a short **Under the hood** line.
  Open with the channel and audience, e.g. "**Beta channel. Reaches Beta and
  Unstable users.** Changes since 2.29.0-beta."
- For an agent bump, take the versions from the `ARG *_VERSION` lines in the
  `docker/Dockerfile` diff.
- Check each PR is really in this range (`git merge-base --is-ancestor <sha>
  v<previous>`): a fix merged just before the last tag belongs to the last release.
- A beta's or stable's notes must stand alone: older alphas are re-drafted and
  invisible to the public, so don't link to them. The first beta after a run of
  alphas should also summarize everything since the last beta/stable.

Set the body on the draft by id, and **always pass `tag_name`**: a PATCH to a
draft without it turns the release into `untagged-…`.

Find it across every page of the listing, not just the newest few:

```bash
gh api --paginate "repos/orkestrator-ai/orkestrator-v2/releases?per_page=100" \
  --jq '.[] | select(.tag_name=="v<version>") | "\(.id) draft=\(.draft)"'
```

Continue only if it printed **exactly one** line and that line says `draft=true`.
No line means the Mac run has not created the draft yet; two or more means
duplicate drafts (see "Two drafts for the tag" under Recovery); `draft=false`
means the tag is already public, so stop and tell the user. Then patch that id:

```bash
gh api --method PATCH repos/orkestrator-ai/orkestrator-v2/releases/<id> \
  -f tag_name=v<version> -F body=@$HOME/.cache/orkestrator-release-notes/notes-<version>.md \
  --jq '"\(.tag_name) draft=\(.draft)"'
```

## 5. Verify the draft

Both logs end `EXIT=0`. Then rerun the paginated listing from step 4 to check
there is still exactly one release for the tag, and that it has every file, with
the uploaded sizes matching the local Mac build:

```bash
gh api repos/orkestrator-ai/orkestrator-v2/releases/<id> --jq '.draft, (.assets[] | "\(.name) \(.size)")'
ls -l release/orkestrator-v2-mac-arm64.{dmg,zip}
```

Expect: DMG + zip + both blockmaps, `<channel>-mac.yml`, AppImage, pacman,
`<channel>-linux.yml`, `toolchain-pins.json`. A clean build emits only the channel's
own feed; extra `latest-mac.yml`/`alpha-mac.yml` files are stale leftovers from an
old `release/`. Download `<channel>-mac.yml` from the draft and check it names
**this** version: publish checks the macOS feed's floor, not its version.
Publish re-checks the files, so this is about catching a split, short or stale
upload early. Note a size jump of more than a few
MB to the user - a bundled agent SDK bump is the usual cause.

## 6. Publish

**Ask the user** to confirm before publishing - it is outward-facing - unless this
release request already said to publish ("release ... and publish"). Approval for
an earlier version doesn't carry over.

It checks every platform's artifacts are on the draft, publishes the `orkestrator`
npm package at the same version under the channel's dist-tag, and makes the release
public. The npm package is published by GitHub Actions, not from this Mac:
`release:publish` dispatches the "Publish npm package" workflow
(`.github/workflows/publish-npm.yml`) on `main` and waits for it, and the workflow
packs and smoke-tests the package and runs `npm publish --provenance` with npm
trusted publishing. The desktop builds stay local. Prereleases stay off "Latest";
publishing an alpha re-drafts older published alphas (a beta does not, and leaves npm
`alpha` where it was). The release stays a draft until the workflow succeeds, and
installed apps that see the pushed tag get a 404 on update checks until then. Keep npm
first; the user has chosen not to split it out. Pass `--skip-npm`
(`bun scripts/release-desktop.ts publish --skip-npm`) only if the user asks to leave
npm out.

If the checkout's `scripts/release-desktop.ts` has no `--npm-local` flag, the
"publish npm from GitHub" change has not reached this checkout, and publish is still
the old local one: it asks for an npm browser sign-in instead (see "Fallback" below).

1. Start publish as a background task writing to a log. Keep the log and any
   release notes **outside the checkout** (for example
   `~/.cache/orkestrator-release-notes/`): `release:publish` refuses a checkout that
   `git status --porcelain` lists as dirty, and an untracked `output/release-logs/`
   directory did exactly that.

   ```bash
   mkdir -p ~/.cache/orkestrator-release-notes || exit 1   # stop if this fails
   F=~/.cache/orkestrator-release-notes/publish.log; mise run release:publish > "$F" 2>&1; echo "EXIT=$?" >> "$F"
   ```

2. Poll every ~3 s for at most ~4 min for the workflow's review request or `EXIT=`:

   ```bash
   for i in $(seq 1 80); do grep -qE 'workflow: waiting|EXIT=' "$F" && break; sleep 3; done
   ```

3. When `npm publish workflow: waiting (https://github.com/.../actions/runs/<id>)`
   appears, the run is waiting for the `npm-publish` deployment review (a desktop
   notification has fired). **Ask the user** to open that address, click **Review
   deployments**, tick `npm-publish` and **Approve and deploy**, and end the turn
   immediately. The wait has no short expiry (`release:publish` waits up to two
   hours, and running it again joins the same run). Leave the background publish
   running.
4. When it exits, verify (the `EXIT=` line is the status: a background task reports
   success even when the publish failed):

   ```bash
   grep -E 'npm publish workflow|is on npm|Published|EXIT=' "$F"
   bunx npm dist-tag ls orkestrator
   gh api repos/orkestrator-ai/orkestrator-v2/releases/latest --jq .tag_name   # unchanged for a prerelease
   ```

   The registry can take several minutes to show a version npm has accepted;
   `release:publish` says so rather than failing. The npm page for the version
   should show the provenance badge (the first CI release is a checklist item in
   `docs/todo/manual-test/7568-manual-test-checklist.md`; ask the user to record the
   result).
5. If the run fails, `release:publish` leaves the draft alone and names the run.
   Read it with `gh run view <id> --repo orkestrator-ai/orkestrator-v2 --log-failed`.
   An identity-token or 404 error at the publish step means the trusted publisher's
   file name, repository or environment on npm does not match (`npm trust list
   orkestrator`). A failure in the smoke test ("Installed Mermaid preview did not
   return sanitized SVG") prints the Chromium it used and Playwright's real launch
   error since #2286; the worker's own "Chromium could not start with its sandbox
   enabled" covers every launch failure, so it is not by itself a sandbox problem.
   Prove a workflow fix on its PR with the "Smoke-test npm package" check before
   asking the user to approve another publish. The workflow file is read from
   `main` and the code from the tag, so once a fix is merged, run `release:publish`
   again for the same tag (no rebuild); it starts a new run (a run in flight is
   joined, and one that already succeeded counts as published).

**Fallback** (`mise run release:publish -- --npm-local`, for a day when GitHub Actions
is down; no provenance): check npm auth with `bunx npm whoami` first (a 401 shows up
as a misleading 404 on publish) and **ask the user** to log in if needed. Then poll
for `npmjs.com/auth|EXIT=` instead, and as soon as the
`https://www.npmjs.com/auth/cli/...` URL appears **ask the user** to approve it and
end the turn - approval times out after about 5 minutes (`404 Not Found:
.../-/v1/done`, nothing published; just rerun publish for a fresh URL). The script no
longer reads a stored token file; an exported `NPM_CONFIG_TOKEN` still works as a
one-off.

Don't pipe input into publish (e.g. `sleep 900 | mise run release:publish`): `EXIT=`
then waits for the input command.

## 7. Stable only: pin the installer

Skip this for a beta or alpha. After a **Stable** release is published and npm has
the version, the hosted installer still installs the previous Stable until its pin
moves. The pin goes through its own PR, never in the version bump: the site
follows `main`, so a pin merged earlier would point at a version npm does not have.

```bash
git fetch origin
git switch --no-track -c release/pin-installer-v<version> origin/main
mise run release:pin-installer          # stamps package.json's version into apps/web-public/public/install.sh
git status --short                      # only apps/web-public/public/install.sh
git add apps/web-public/public/install.sh
git commit -m "chore(release): pin the installer to <version>"
git push -u origin release/pin-installer-v<version>
```

Stop if `release:pin-installer` fails (it refuses a prerelease, an older version
and one npm does not have yet). Open the PR, or send the compare link
(`.../compare/main...release/pin-installer-v<version>?expand=1`), exactly as in
step 1, and **ask the user** to merge it. Once the site has deployed, confirm:

```bash
curl -fsSL https://orkestrator.dev/install.sh | grep PINNED_RELEASE   # names <version>
```

See "Cutting a release" in `docs/development/releasing.md`.

## Recovery

- **Mac build failed after notarization** (e.g. an upload dropped): a rerun rebuilds,
  re-signs and sends a new notarization, which can take a while; it cannot reuse the
  earlier submission. Hand-uploading from `release/` is faster but only safe once
  you have checked the feed: on 2.38.3-beta an `ECONNRESET` upload left
  `release/beta-mac.yml` naming the **previous** version, and its sha512/size did not
  match the new zip. Upload by hand only if `release/<channel>-mac.yml` names this
  version and its zip/dmg sizes equal the files in `release/`; otherwise rerun
  `release:desktop`. The hand upload, which the script normally does after
  electron-builder:

  ```bash
  gh release upload v<version> --repo orkestrator-ai/orkestrator-v2 --clobber \
    release/orkestrator-v2-mac-arm64.{dmg,zip}{,.blockmap}
  bun -e 'import {prepareMacUpdateFeeds} from "./scripts/mac-update-feed.ts"; console.log(prepareMacUpdateFeeds("release").join("\n"))' \
    | xargs gh release upload v<version> --repo orkestrator-ai/orkestrator-v2 --clobber
  gh release upload v<version> --repo orkestrator-ai/orkestrator-v2 --clobber release/toolchain-pins.json
  ```

- **A build failed before signing** (`does not exist`, `has 2 releases`, a listing
  error): nothing was uploaded; rerun it.
- **codesign "The timestamp service is not available" / "A timestamp was expected but
  was not found"**: Apple's timestamp server, which every signed file contacts.
  It was intermittent for hours on 2026-11-15 even while `curl
  http://timestamp.apple.com/ts01` answered; a throwaway check is
  `codesign --sign <identity> --force --timestamp <copy of /bin/ls>`. Rerun; it fails
  in a minute or two if the service is still flaky.
- **Notarization stuck "In Progress"** (`xcrun notarytool info <id> --keychain-profile
  orkestrator-notary`): one 2.38.3-beta submission never finished in 4+ hours while a
  fresh one later took about ten minutes. Past an hour or so, rerunning (a new
  submission) is reasonable; there is no way to cancel or resume the old one. A
  closed lid or a killed session ends the local wait, and the rerun starts over.
- **Two drafts for the tag:** list both by id with their assets. Delete only the
  empty one this run created, after checking it is empty; never one with assets.
- **Linux reported failure after uploading:** if its log shows every file uploaded,
  the only missing step is `toolchain-pins.json`, which the Mac run also uploads.
- **GitHub listing flakes:** the releases list API has returned empty pages. Since
  #1168 the script retries a fully empty listing (~30 s) and says so ("GitHub listed
  no releases at all; retrying"); a listing missing only some releases is still
  unguarded, so the duplicate-draft checks above still matter.

## Dry runs

`mise run release:desktop -- --no-publish` builds on either machine without tagging
or touching GitHub - useful for checking signing/packaging before the PR merges.
