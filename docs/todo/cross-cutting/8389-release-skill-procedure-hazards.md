# Release skill procedure hazards

## Task analysis

Analysed 2026-12-19 against `main` at `f4f3297a4`. Raised by the Multi Review of
the pipeline that started tracking `.claude/skills/release/SKILL.md` and had the
release runner open the version-bump PR. That ticket required the rest of the
release procedure to stay as it was, so the review's findings outside the bump
step were recorded here instead of fixed there. The bump-step findings (branch
from `origin/main`, stop on a failed `release:version`, clean tree and limited
staging, relaying the merge confirmation to the worker) were fixed in that change.
Line references are to the skill at that change. Tasks 2 and 5 were done on
2026-12-29, with the rule that every link for the user is posted in both the
coordinator's and the release worker's conversation. Tasks 3, 4 and 6 were done on
2026-12-31, when the release script took over choosing the Linux builder.

### Tasks

1. **Delegated launch frame still forbids the bump PR.** Status: open (depends on the next delegated release).
2. **A preflight `check` must not start a Linux build.** Status: done (2026-12-29, wording only; not yet seen in a real release).
3. **Linux builds the tagged commit and a retry never kills a running build.** Status: done (2026-12-31, not yet seen in a real release).
4. **Name only the designated Linux builder.** Status: done (2026-12-31, by choosing among configured machines).
5. **Keep the preflight approval attempt alive for the stated window.** Status: done (2026-12-29, wording only; not yet seen in a real release).
6. **Create the log directory before redirecting into it.** Status: done (2026-12-31).
7. **Release notes edit exactly one draft.** Status: open.
8. **Surface the Stable-only installer pin.** Status: open.
9. **Check a clean, tagged checkout before the default publish.** Status: open.
10. **Recovery never uploads stale toolchain pins.** Status: open.
11. **Recovery uploads only this channel's macOS feed.** Status: open.

### 1. Delegated launch frame still forbids the bump PR

**Problem.** A worker launched by a coordinator gets a delegation block saying
"Do not open a pull request, even if the prompt below asks you to". The skill's
step 1 tells the release worker to open the bump PR anyway.

**Context.** The frame is `COORDINATOR_ENVIRONMENT_DELEGATION_INSTRUCTION`
(`apps/backend/src/core/commands/registry-coordinator.ts`) built from
`packages/protocol/src/review-evidence-frames.ts`. The user approved the
bump-PR exception in the skill's ticket. Step 1 now quotes the frame's line and
states that exception, and says to ask the coordinator, never to hand the branch
back, if the brief for that release says otherwise.

**Investigation.** Not run against a real delegated release. Whether a worker
follows a skill over its launch frame depends on the model.

**Decisions.**

- **How to make the exception unambiguous?**
  - **Watch the next delegated release and change the frame only if the worker refused (recommended).**
    - Pros: no change to every worker's launch rule; the skill already names the line.
    - Cons: a refusal costs one manual PR step on that release.
  - **Add a release exception to the frame now.**
    - Pros: no conflict at all.
    - Cons: widens a rule every worker reads, and the repository's Orkestrator section ("Workers finish by … pushing their branch without opening a PR") changes only through a user-approved coordinator proposal.

### 2. A preflight `check` must not start a Linux build

**Problem.** "Tailscale SSH approval links" step 4 ended "After a passing
`check`, start `build` straight away". A `check` run during the preflight would
then have built the previous HEAD before the bump merged or the Mac had created
the draft. Its new step 5 sends a passing preflight `check` back to section 1,
and one in section 3 back to the builder's checkout command.

**Context.** Step 3 requires the Mac's tag and draft first;
`scripts/release-linux-remote.ts` builds the Mac checkout's current HEAD.

**Investigation.** Read only; not reproduced.

**Decisions.**

- **Fix.**
  - **Qualify the sentence: only in step 3, once its prerequisites hold; after a preflight `check`, go back to step 1 (recommended).**
    - Pros: one sentence; matches the existing order.
    - Cons: none found.

### 3. Linux builds the tagged commit and a retry never kills a running build

**Problem.** Step 3 runs `git switch main && git pull --ff-only` on the builder,
so a merge landing after the Mac tagged its commit makes Linux build a different
commit (the tag check in `scripts/release-desktop.ts` then aborts it). Its tmux
recipe starts with `tmux kill-session -t ork-release`, so retrying after a
dropped connection kills a build that may still be uploading, and the pull has
already changed the shared checkout.

**Context.** `mise run release:linux -- build` (`scripts/release-linux-remote.ts`)
passes the Mac's HEAD to the builder, which checks it out detached under a
checkout lock (`scripts/release-linux-remote.sh`); `-- attach` follows a running
build again. It needs no `ssh -A`.

**Investigation.** Read only; not reproduced.

**Decisions.**

- **Fix.**
  - **Replace the ssh/tmux recipe with `release:linux -- build` and `-- attach`, run from the Mac checkout detached at the release commit (recommended).**
    - Pros: tagged commit, lock and reattach come from the helper; no agent forwarding.
    - Cons: the skill loses its manual recipe for a builder where the helper fails.
  - **Keep the recipe, check out the tag and test for a live session before starting.**
    - Pros: small diff.
    - Cons: duplicates the helper's lock by hand.

### 4. Name only the designated Linux builder

**Problem.** The description, overview and preflight list three machines, but
`docs/development/releasing.md` (Linux builder section) names one and excludes the
other tailnet machines.

**Context.** `DEFAULT_LINUX_BUILDER_HOST` is the one the guide names.

**Investigation.** Compared the skill with the guide; step 3 already uses that one.

**Decisions.**

- **Fix.**
  - **Name the designated one only and say the other machines are not builders (recommended).**
    - Pros: matches the guide and the helper.
    - Cons: none found.

### 5. Keep the preflight approval attempt alive for the stated window

**Problem.** The preflight's `timeout 25 ssh …` ended the connection
after 25 s, while the user was told a Tailscale link lasts two to three minutes;
an approval after that landed on a dead attempt. The preflight now runs
`release:linux -- check` in the background under the approval-link procedure.

**Context.** "Tailscale SSH approval links" says the link is valid only while
its ssh attempt waits.

**Investigation.** Read only. The user's ticket reports it from the 2.43.11-beta
release.

**Decisions.**

- **Fix.**
  - **Run the preflight as a background `release:linux -- check` following the approval-link procedure (recommended).**
    - Pros: one procedure for every link.
    - Cons: the preflight becomes asynchronous.
  - **Tell the user the real 25-second deadline.**
    - Pros: no procedure change.
    - Cons: too short for someone away from the Mac.

### 6. Create the log directory before redirecting into it

**Problem.** The approval-link and publish commands redirect into
`~/.cache/orkestrator-release-notes/` without creating it, so on a fresh account
the command never starts and no `EXIT=` line is written. Since task 5 the
preflight's Linux check is the first command to write there.

**Context.** Nothing else in the repository creates that directory.

**Investigation.** Read only.

**Decisions.**

- **Fix.**
  - **`mkdir -p ~/.cache/orkestrator-release-notes` before each first redirect, stopping if it fails (recommended).**
    - Pros: trivial.
    - Cons: none found.

### 7. Release notes edit exactly one draft

**Problem.** Step 4 looks up the release by tag in the first five releases and
PATCHes it without checking it is a draft or the only match, so it can miss an
older draft or edit a published release.

**Context.** `scripts/release-desktop.ts` paginates because several drafts can
share a tag.

**Investigation.** Read only.

**Decisions.**

- **Fix.**
  - **Paginated listing that must return exactly one `draft=true` match before the PATCH; stop otherwise (recommended).**
    - Pros: matches the script's own claim rules.
    - Cons: a longer command.

### 8. Surface the Stable-only installer pin

**Problem.** Step 6 ends after GitHub and npm. For a Stable release the hosted
installer keeps the previous version until a separate pin PR merges, and the
log filter in step 6 omits the script's reminder.

**Context.** `docs/development/releasing.md` describes `mise run
release:pin-installer` and the `PINNED_RELEASE` check.

**Investigation.** Read only.

**Decisions.**

- **Fix.**
  - **Add a Stable-only step pointing at the guide: its own branch from `origin/main`, its own PR the user merges, then the `curl` check (recommended).**
    - Pros: nothing forgotten on Stable.
    - Cons: one more PR per Stable release.

### 9. Check a clean, tagged checkout before the default publish

**Problem.** Step 6 says `release:publish` refuses a dirty checkout, but
`assertTaggedCheckout` runs only on the `--npm-local` path. On the default path
the working copy's `package.json` version picks the draft.

**Context.** `scripts/release-desktop.ts` reads the version from the working
copy before dispatching the workflow.

**Investigation.** Read only.

**Decisions.**

- **Fix.**
  - **Before publishing, require an empty `git status --porcelain` and `git describe --exact-match` naming `v<version>`, and describe the script's guard as the fallback's (recommended).**
    - Pros: protects the default path without a script change.
    - Cons: relies on the agent following it.
  - **Call `assertTaggedCheckout` on every publish path.**
    - Pros: enforced in code.
    - Cons: a script change outside a skill edit, with its own tests.

### 10. Recovery never uploads stale toolchain pins

**Problem.** The manual recovery uploads `release/toolchain-pins.json` with
`--clobber`. After a failed electron-builder upload that file may be missing or
from an earlier release, and would overwrite the Linux run's correct one.

**Context.** `scripts/release-desktop.ts` writes the pins only after
electron-builder and the feed upload succeed.

**Investigation.** Read only.

**Decisions.**

- **Fix.**
  - **Upload the pins only when the file names this release's versions; otherwise leave the draft's copy (recommended).**
    - Pros: never replaces good pins with stale ones.
    - Cons: one more check in recovery.

### 11. Recovery uploads only this channel's macOS feed

**Problem.** The recovery pipes every feed `prepareMacUpdateFeeds` returns into
`gh release upload`, so a leftover feed from another channel in `release/` is
attached too.

**Context.** `scripts/mac-update-feed.ts` filters by file name only; step 5
already calls other-channel feeds stale.

**Investigation.** Read only.

**Decisions.**

- **Fix.**
  - **Upload only `release/<channel>-mac.yml`, after checking it names this version (recommended).**
    - Pros: matches step 5's rule.
    - Cons: none found.

## Constraints and rationale

- Never push to or merge into `main`; the user merges every PR the release opens.
- Changes are to the skill's wording unless a task's decision says otherwise.

## Assumptions and decisions

### Task 2: a passing check starts a build only in section 3

Chose the recommended wording, and added "and no Linux build is running yet": a
`check` can also be run during section 3 to get a live approval link while a
build is already going.

A passing `check` in section 3 leads back to the command that updates the
builder's checkout, not straight to the build. `check` updates nothing, so if that
command had stopped for the approval, the build would have run on an older commit.

### Task 3: the skill's Linux build goes through `release:linux`

Chose the recommended replacement of the ssh and tmux recipe with
`release:linux -- build` and `-- attach`.

### Task 4: several builders, named outside the repository

The recommendation, one designated machine, no longer holds: the maintainer wants
that machine kept for low-importance work, so there are preferred builders and a last
resort. Their names are private and this repository is public, so the release Mac
keeps them in `~/.config/orkestrator-release/linux-builders.json`, which
`scripts/release-linux-builders.ts` reads. The skill, the script's help and the guide
give only the order and the file, and
`tests/unit/release/release-linux-agreement.test.ts` compares them.

### Task 6: every logged command makes its directory

Chose the recommended `mkdir -p`, joined to the command with `&&` so that a failure
stops it, in the approval-link, Linux build and publish recipes.
`tests/unit/release/release-linux-agreement.test.ts` runs all three with an empty home.

### Task 5: an unapproved check does not hold up the bump PR

Chose the recommended background `check`. After posting its Tailscale link the
worker opens the bump PR on its first wake, whether the check passed, expired or is
still waiting. If the link expired, the new check starts when the user next
replies, so the pull request link never waits for a second Tailscale link. Opening
the PR before the check was the alternative; it would report an unreachable builder
only after the PR exists.

### Task 5: the guide no longer tells agents to use `--unattended` by default

`--unattended` closes the connection as soon as Tailscale asks for approval, so
the link it prints cannot be approved in time. `docs/development/releasing.md` now
keeps it for a route the maintainer has set up to need no approval.

## Related

- [Releasing](../../development/releasing.md)
- [Coordinator](../../architecture/coordinator.md)
