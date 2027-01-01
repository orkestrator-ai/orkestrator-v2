---
name: release
description: Cut an Orkestrator desktop release - bump the version through a PR, build and upload macOS on this Mac and Linux on a Linux builder in parallel to the draft GitHub release, write release notes, then publish to GitHub and npm. Use when asked to cut a release, bump/roll the version, build release packages, or publish a release, whether run directly by a user or as a worker under an Orkestrator coordinator.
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
   and created the draft, start the Linux build, which chooses its machine (section 3). Both run in
   parallel.
3. While they build, write the release notes onto the draft.
4. When both have uploaded, verify the draft, then publish (GitHub + npm).

**npm is published by GitHub Actions.** Publish with plain
`mise run release:publish` and give the user the workflow run address to approve
the `npm-publish` deployment. Never use `--npm-local` or request the
`npm publish token` credential unless the user asks for that fallback, whatever
older text in AGENTS.md or `docs/development/releasing.md` says.

Run long work (builds, publish) as background tasks with a log and `EXIT=`, so it
keeps going while you wait for the user and re-invokes you when it exits.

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

**Running as a worker under an Orkestrator coordinator** (your initial prompt
starts with `<orkestrator-coordinator-delegation>` or the coordinator sent the
task by agent mail): the user may be looking at the coordinator's conversation or
at yours, and must find every link in both. Do these three things in this order,
with nothing in between:

1. `send_message` the request or URL to `toEnvironmentId: "coordinator"`.
2. Write the same request, with the same full URL, in the text of your own reply.
3. End the turn. Mail sent mid-turn is held until the turn ends.

Both texts give the full address, what to click, and when it expires (or that it
doesn't). You resume on the coordinator's reply or when a background task exits.
Ask the coordinator to relay commands the user must run in their own terminal
(e.g. `bunx npm login`) rather than with `!`.

If you can't tell which applies, treat it as a direct run.

**Either way:**

- This covers everything that needs the user: every Tailscale approval link
  (each new one), pull request links, the `npm-publish` approval link, sign-in
  links, and the link to the finished release.
- Send a link as soon as it exists. Never keep one back to send with a later one:
  a pull request link does not wait for a Tailscale link, or the other way round.
  Work that doesn't need the user goes on in background tasks or after your next
  wake.
- A desktop notification, a browser tab, a log line or a collapsed mail tile does
  not count as posted in either conversation.

**Coordinators briefing a release worker:** let the worker open the bump PR.
Don't ask for the branch back. When a worker's message with a link or request
arrives, put the full link in your own reply first, with what to click and when it
expires, before any other check or tool call; if it expires within minutes, end
the turn right after. This holds for every link listed above, not only the PR.
Create PR opens only one PR per environment, and a reused release environment
already has one, even if it was merged. When the user says they merged it (or a
PR watch reports it merged), send that to the same release worker with
`send_message`: it ended its turn after sending the URL and resumes only on
your reply.

### Tailscale SSH approval links: always post them in the conversation

The user is usually **not at this Mac**. The desktop notification, terminal bell and
browser tab the release scripts raise for a `https://login.tailscale.com/a/...` link
only reach someone sitting at the Mac, so they never count as asking. Every time a
Tailscale link appears - preflight, `release:linux -- check`, `-- build`, `-- attach`,
or any ad-hoc `ssh` to a builder - do this:

1. Run the ssh/`release:linux` command as a **background task** writing to a log with
   `EXIT=` (never in the foreground): the link is only valid while that ssh attempt
   is still connected and waiting. A link printed by a foreground or `timeout`
   command dies with it: don't post that one, get a live one from a background
   `check`.

   ```bash
   F=~/.cache/orkestrator-release-notes/linux-<mode>.log
   mkdir -p "${F%/*}" && { mise run release:linux -- check > "$F" 2>&1; echo "EXIT=$?" >> "$F"; }   # background
   ```

2. Bounded poll for the link (about a minute), then extract the exact URL:

   ```bash
   for i in $(seq 1 20); do grep -qE 'login\.tailscale\.com/a/|EXIT=' "$F" && break; sleep 3; done
   grep -oE 'https://login\.tailscale\.com/a/[A-Za-z0-9._~-]+' "$F" | tail -1
   ```

3. **Post the full URL as "Reaching the user" says, with its expiry of about two
   to three minutes, and end the turn immediately.** Do not keep polling after
   posting it: text written mid-turn may not reach the user until the turn ends,
   by which point the link has expired.
   This happened on 2.39.1-beta: the link was posted, then a five-minute poll in
   the same turn outlived it twice.
4. You are re-invoked when the background task exits, or when the user replies.
   If it exited 255 with the link unapproved, start a fresh attempt, post the
   **new** link the same way, and end the turn again (in the preflight, open the
   bump PR first: section 0 says when to try again). If two links in a row
   expire with no reply, stop making new ones and ask the user to say when they
   are ready. When the user says they approved a link (even one that had already
   timed out), just retry: on 2.39.1-beta a late approval of an expired link
   still let the next connection through without a new check.
5. A passing `check` proves only that a builder is reachable and ready: it
   updates no checkout and starts no build. What comes next depends on where you
   were:
   - **Before section 3** (the preflight, waiting for the merge, or the Mac run has
     not yet pushed the tag and created the draft): carry on with the step you were
     at, which after the preflight is section 1, the bump PR. Never start a Linux
     build: before the merge it would build the commit before the bump.
   - **In section 3, no Linux build running yet:** run section 3's build command,
     even if you had run it before. The attempt that stopped for approval started
     nothing.
   - **In section 3, a Linux build already running:** go back to watching its log,
     with `mise run release:linux -- attach` if the connection had dropped. Don't
     run the build command again: the builder refuses a second build.

   Post any new link these print, the same way.

## 0. Preflight (before the bump PR)

Surface everything that needs the user up front, so it is sorted while the PR
merges rather than blocking the end:

```bash
gh auth status | head -3                          # dispatching the npm workflow needs write access
tailscale status | head -1                        # "Tailscale is stopped" after a network change
```

Then check the Linux builders with `mise run release:linux -- check`, as a
background task with the log and link poll from "Tailscale SSH approval links"
above. Never run it in the foreground or under a short `timeout`, which ends the
connection, and the link with it, before the user can approve.

The check does not hold up the bump PR:

- `EXIT=0`: a builder is ready (the log says which). Go on to section 1.
- `EXIT=1`: no machine can build. **Ask the user** to install what the `not ready:`
  or `cannot build now` lines name, and go on to section 1 meanwhile.
- It printed a Tailscale link: post it and end the turn. On your **first wake after
  that**, do section 1, whether the check passed, expired or is still waiting.
- The link expired unapproved: do not make a second one before the bump PR's link
  is posted. Say in the PR request that the Linux approval is still open, and start
  a new check when the user next replies, alongside whatever that reply asks for.

The rest of the preflight:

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
- `tailscale status` says stopped, or ssh cannot resolve the builders: **ask the user**
  to turn Tailscale on.
- ssh prints `# Tailscale SSH requires an additional check` and a
  `https://login.tailscale.com/a/...` URL: post that exact URL and end the turn,
  following "Tailscale SSH approval links" above. Once the user approves, the
  waiting check carries on by itself and its exit wakes you. Each later connection
  can ask again.

## 1. Set the version (Mac)

Pick the version with the user (e.g. minor alpha from `2.23.0` -> `2.24.0-alpha`).
It must be newer than the current one. If the user says they already bumped it,
check `main` first: a merged bump needs no new PR.

**Open the bump PR yourself with `gh pr create`**, whether running directly or
as a worker. The release worker owns the whole release, so this step overrides
the coordinator's general rule that workers don't open PRs. That rule includes
the delegation block's line "Do not open a pull request, even if the prompt below
asks you to": the user approved this one exception, for the version-bump PR only.
Open no other PR. If the coordinator's brief for this release itself says not to
open the bump PR, stop before pushing and ask the coordinator which applies; don't
hand the branch back or work around it. Never push to `main` or merge the PR
yourself.

Work from `origin/main`, never a local `main`: a worker's checkout is a linked
worktree, and `git switch main` fails there while the project checkout has `main`
checked out. Run these one at a time and **stop at the first non-zero exit**:

```bash
git status --porcelain                  # must print nothing: no edits, no untracked files
git fetch origin
git switch --no-track -c release/v<version> origin/main
mise run release:version -- <version>   # writes all manifests, regenerates lockfiles, runs drift test
git add -u && git add packages/protocol/contracts/
git status --porcelain && git diff --cached --stat
git commit -m "chore(release): bump version to <version>"
git push -u origin release/v<version>
gh pr create --base main --title "chore(release): bump version to <version>" --body "..."
```

- A dirty checkout: stop and find out whose changes they are; never commit,
  stash or discard them to get the bump through.
- `release:version` failed: it may have written the manifests already. Do not
  stage, commit, push or open a PR. Fix the cause and rerun the same version (it
  accepts a retry once every manifest matches).
- The staged files must be only the version manifests, the `bun.lock` files and
  `packages/protocol/contracts/`. Anything else: unstage it and find out why.

Do not wait on CI for this PR: no `gh pr checks --watch` or any other open-ended
wait. As soon as the PR exists, **ask the user** to merge it, giving the PR URL
("Reaching the user" says where it goes).

When they say it is merged, check it and move the checkout onto the merge commit,
detached (again, no local `main`):

```bash
gh pr view <n> --json state,mergeCommit --jq '"\(.state) \(.mergeCommit.oid)"'   # MERGED <sha>
git fetch origin && git merge-base --is-ancestor <sha> origin/main
git switch --detach <sha> && grep '"version"' package.json
```

`release:desktop` refuses to tag a HEAD that is not on `origin/main`, and refuses a
dirty tree. Do other work (e.g. a fix branch) in a separate `git worktree`, never
in this checkout while a release is in flight.

## 2. Build + upload macOS (this Mac)

```bash
git status --porcelain && git log -1 --format=%h   # clean, detached at the merged bump (step 1)
mise run release:desktop > mac-release.log 2>&1; echo "EXIT=$?" >> mac-release.log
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

## 3. Build + upload Linux (on a builder, from the Mac)

Same worker, in parallel with the Mac build. Start it only after the Mac run has
pushed the tag and created the draft: `claimDraftRelease` fails if two drafts
exist, so don't start both at the same instant.

```bash
git ls-remote --tags origin v<version>     # tag pushed
grep -q 'bun install' mac-release.log      # past the draft claim
```

Then start the build from this checkout, still detached at the merged bump
(step 1), as a background task:

```bash
F=~/.cache/orkestrator-release-notes/linux-build.log
mkdir -p "${F%/*}" && { mise run release:linux -- build > "$F" 2>&1; echo "EXIT=$?" >> "$F"; }   # background
```

Of the preferred Linux builders that pass the check, the one with the lowest load
for its number of cores is used. The last resort is used only when no preferred one
can build. The command asks them all, prints which one it chose and why, checks out
this checkout's commit there in a checkout only releases use
(`~/release-builds/orkestrator-v2`, made when missing), and follows the build's log.
Don't pick a machine or prepare a checkout yourself.

The machines are named only on this Mac, in
`~/.config/orkestrator-release/linux-builders.json`:
`{ "preferred": ["<ssh-host>", "<ssh-host>"], "lastResort": "<ssh-host>" }`. If the
command says the file does not exist, **ask the user** which machines to put in it.
The repository is public: never write a machine's name in a commit, a pull request
or the release notes.

- Tell the user which machine it chose, and why if it is the last resort.
- If the user names a machine, add `--host <machine>`. No other is used then: if it
  cannot build, the command stops and says what is missing.
- The build runs on by itself if the connection drops (`EXIT=255` after `started the
  Linux release build`): follow it again with `mise run release:linux -- attach`, as
  a background task with its own log. `attach` and a second `build` go back to the
  machine this version was started on, and never start one on another.
- `EXIT=5`: another computer or account is building this version. The log says since
  when and how to find it. Tell the user; don't free the claim yourself with the command it prints.
- `not ready:` lines name what a machine lacks, with the package to install.
  Nothing is installed for you: **ask the user** to install it.

It should print `Releasing v<version> ...` and must not print `Creating the draft`
(it should find the Mac's). The first run after a Bun bump installs that Bun via
mise before the `Releasing` line.

A build that ends with `ARCH PACKAGE INSTALL CHECK NOT RUN: <reason>` and `EXIT=0` is
good so far: go on. The builder could not test-install the Arch package (it may have no
Docker), and `release:publish` has GitHub check the x86-64 package before anything is
published ([The install check](../../../docs/development/releasing.md#the-install-check)).

Watch both logs with bounded polls, e.g. a few minutes at a time:

```bash
for i in $(seq 1 60); do grep -q 'EXIT=' mac-release.log && break; sleep 5; done; tail -5 mac-release.log
grep -nE "Chose|not ready|retrying|EXIT=" "$F"; tail -3 "$F"
```

If the log shows a Tailscale SSH login/auth URL, follow "Tailscale SSH approval
links" above.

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

```bash
ID=$(gh api "repos/orkestrator-ai/orkestrator-v2/releases?per_page=5" --jq '.[] | select(.tag_name=="v<version>") | .id')
gh api --method PATCH repos/orkestrator-ai/orkestrator-v2/releases/$ID \
  -f tag_name=v<version> -F body=@notes.md --jq '"\(.tag_name) draft=\(.draft)"'
```

## 5. Verify the draft

Both logs end `EXIT=0`. Then check there is exactly one release for the tag and it
has every file, with the uploaded sizes matching the local Mac build:

```bash
gh api repos/orkestrator-ai/orkestrator-v2/releases/$ID --jq '.draft, (.assets[] | "\(.name) \(.size)")'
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
   F=~/.cache/orkestrator-release-notes/publish.log
   mkdir -p "${F%/*}" && { mise run release:publish > "$F" 2>&1; echo "EXIT=$?" >> "$F"; }
   ```

2. Poll every ~3 s, at most ~4 min at a time, for the npm workflow's review request or
   `EXIT=`:

   ```bash
   for i in $(seq 1 80); do grep -qE 'workflow: waiting|EXIT=' "$F" && break; sleep 3; done; tail -3 "$F"
   ```

   Before the npm workflow starts, GitHub test-installs the uploaded Arch package. The
   log shows `Arch package check: queued` or `in_progress` for a few minutes; that is
   normal and needs no approval. If a poll ends without a match, run the same poll
   again. Never start a second publish while this one runs.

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
   `release:publish` says so rather than failing, so don't wait for it.

   With `EXIT=0`, report the release as finished in **one** message, posted as
   "Reaching the user" says. It opens with the link,
   `https://github.com/orkestrator-ai/orkestrator-v2/releases/tag/v<version>`.
   Anything you still want from the user goes below the link in that same message,
   never in an earlier one: ending the turn on a question leaves nothing to wake
   you, and the link would wait for their answer. That includes the provenance
   badge, which the npm page for the version should show: the first CI release is a
   checklist item in `docs/todo/manual-test/7568-manual-test-checklist.md`, so ask
   the user to record the result there.
5. If the log says `the Arch package check ended failure`, this publish put nothing on npm
   and the release is still a draft. A `FAILED:` line below it means the package cannot
   be installed or misses a library: don't retry, follow
   [The install check](../../../docs/development/releasing.md#the-install-check). A
   `NOT RUN:` line means the check did not finish: fix the reason it gives, then run
   `release:publish` again. With neither line the cause is unknown, because the log also
   lacks them when GitHub's run log could not be read: find it in the run the message
   names (`gh run view <id> --repo orkestrator-ai/orkestrator-v2 --log-failed`, or its
   page) before you decide. Publish again only once you know the package is not at fault.

   If the npm run fails, `release:publish` leaves the draft alone and names the run.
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

**Fallback** (`mise run release:publish -- --npm-local --arch-check-local`, for a day
when GitHub Actions is down; no provenance): the npm publish and the Arch package check
both use GitHub Actions, so it takes both flags. Run it in a checkout of the release tag
on an x86-64 machine with Docker, not on the Mac
([The install check](../../../docs/development/releasing.md#the-install-check)). On that
machine, check npm auth with `bunx npm whoami` first (a 401 shows up
as a misleading 404 on publish) and **ask the user** to log in if needed. Then poll
for `npmjs.com/auth|EXIT=` instead, and as soon as the
`https://www.npmjs.com/auth/cli/...` URL appears **ask the user** to approve it and
end the turn - approval times out after about 5 minutes (`404 Not Found:
.../-/v1/done`, nothing published; just rerun publish for a fresh URL). The script no
longer reads a stored token file; an exported `NPM_CONFIG_TOKEN` still works as a
one-off.

Don't pipe input into publish (e.g. `sleep 900 | mise run release:publish`): `EXIT=`
then waits for the input command.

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
  the only missing step is `toolchain-pins.json`, which the Mac run also uploads. Not so
  if it says the `.pacman` file `cannot be released`: that package failed its install
  check, so don't publish; see
  [The install check](../../../docs/development/releasing.md#the-install-check).
- **GitHub listing flakes:** the releases list API has returned empty pages. Since
  #1168 the script retries a fully empty listing (~30 s) and says so ("GitHub listed
  no releases at all; retrying"); a listing missing only some releases is still
  unguarded, so the duplicate-draft checks above still matter.

## Dry runs

`mise run release:desktop -- --no-publish` builds on either machine without tagging
or touching GitHub - useful for checking signing/packaging before the PR merges.
