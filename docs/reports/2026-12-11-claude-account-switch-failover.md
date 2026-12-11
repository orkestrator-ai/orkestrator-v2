# Claude account failover on CLI 2.1.339+: findings

Research only, 2026-12-11, against `main` at `cd73776d4`. It follows decision
D1 of the agent bump survey (`docs/reports/2026-12-11-agent-bump-survey.md` on
branch `agent-bump-survey-52e2da074367`, commit `3fd9c9877`). No pins or
production code were changed.

**Sources used:**
- The Claude Code changelog
  (`raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md`).
- The CLI reference (`code.claude.com/docs/en/cli-reference.md`) and the
  environment-variable page (`code.claude.com/docs/en/env-vars.md`).
- The preserved-thinking and prompt-caching docs on `platform.claude.com`.
- Upstream issues #113656, #115914 and #116006.
- npm tarballs:
  - `@anthropic-ai/claude-code-linux-x64` 2.1.341
    (sha256 `e2fe8660…0365`).
  - `@anthropic-ai/claude-code-linux-x64` 2.1.335, the current pin
    (sha256 `9f43aaed…922f`).
  - `@anthropic-ai/claude-agent-sdk` 0.3.341 (sha256 `e0598703…a13a`).
- `strings` on both binaries. The 2.1.335 binary still carries readable
  JavaScript. The 2.1.341 binary is compiled ahead of time and does not.
- A credential-free probe of both CLIs and of the SDK (see
  [Probe](#probe-credential-free)).

Facts carry their source. **Unconfirmed** marks inference.

## Short answers

**1. Does `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` have a downside?**

Yes, but the downsides are small for Orkestrator's case: one user's own
claude.ai accounts. The real costs:

1. **It is the less supported of the two switches.**
   - The CLI reference documents `--allow-account-switch` ("Requires Claude
     Code v2.1.341 or later").
   - The environment-variable page does not list
     `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG` (0 matches). It appears only in the
     2.1.339 and 2.1.341 changelog entries and in a maintainer's comment on
     #113656.
   - A silent rename would break failover with no build or test failure.
2. **It is process-wide.**
   - It also turns off the interactive "This session belongs to another
     account" dialog (2.1.339 changelog) in any interactive `claude` that
     inherits it.
   - It cannot be limited to the runs where Orkestrator itself switched the
     account.
3. **Conversations move between organizations silently.**
   - A switch between accounts in different organizations (for example, a
     personal Max account and a Team or Enterprise account) moves the
     conversation to the other organization with no prompt.
   - Upstream's own consent text: "Continuing this conversation in a new
     account shares its history, including the files that Claude read, with
     that account" (2.1.341 binary).
   - The original organization's admins may still be able to read the earlier
     part: "for its original organization, whose organization's admins may be
     able to read it" (2.1.341 binary).

Neither switch affects thinking blocks or the prompt cache. Both are tied to
the organization, whatever method moves the conversation (see
[What every option loses](#what-every-option-loses-anyway)).

**2. Would a new session with the same history work instead?**

Yes, mechanically. It does not buy anything over the switch, and it costs
more bridge work.

- The CLI's own refusal text recommends it: "To continue in a copy on the
  current sign-in, add --fork-session" (2.1.341 binary).
- In the readable 2.1.335 code the fork path passes the check for any sign-in
  with a known organization.
- But a copy sends the same history to the same new account. It satisfies the
  wording of the check, not its purpose.
- It recovers no prompt cache or thinking.
- It gives the conversation a new session id at every switch. The bridge and
  backend would have to re-key the tab each time.
- The SDK's `forkSession()` also renews every message uuid. Background tasks
  stay with the original.

Hand-rewriting the `session-owner` row works offline (case S6 below), but it
forges an undocumented integrity record. It is the worst option.

**Recommendation.** Upgrade, and pass the documented `--allow-account-switch`
on every Claude bridge resume (SDK `extraArgs`). Do not use the environment
variable. Add the detection and the settings note described under
[Options](#options).

## 1. What the check does

**What it compares.**
- In 2.1.335's readable code, the `-p` check (`w(n, isFork)`) compares the
  session's owner with the current sign-in. The comparison (`X6`/`y`) is on
  `accountUuid` plus `organizationUuid`, lowercased. A different account or a
  different organization of the same account counts as a mismatch.
- The email is not compared. It is used only to name the owner, through
  `knownAccounts` in `.claude.json`, which code in the same module maintains.
- API keys and environment tokens are recorded as sentinel "accounts":
  `ANTHROPIC_PROFILE`, `CLAUDE_CODE_OAUTH_TOKEN`, `apiKeyHelper`, or the key
  itself.
- 2.1.341 cannot be read. It writes the same record (probe), and the CLI
  reference describes the same stop.

**Where the owner is recorded.** In the transcript JSONL itself, as
`{"type":"session-owner","accountUuid":…,"organizationUuid":…,"sessionId":…}`.
- It is written at the start and the end of each run (probe S0).
- Owners from limited-retention organizations also carry `restricted`.
- Each turn also gets a `credential_org` attachment naming the organization
  that ran it.
- A resume under another account does not change the owner (S1: still A after
  B ran). The owner is the first account to run the session.
- An owner-less transcript is owned by whichever account runs it next (S8).
- There is no sidecar file. Orkestrator's account homes share `projects/`, so
  every account reads the same owner row.

**Which runs it covers.**
- 2.1.339 added the interactive dialog. 2.1.333 already had the dialog, per
  #113656.
- 2.1.341: "Changed `claude -p` to stop before continuing another account's or
  API key's session (rolling out). `--allow-account-switch` or
  `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` lets it continue."
- SDK stream-json runs (`--input-format stream-json`, no `-p`) go through the
  same non-interactive path. The debug log shows `[print.ts]` and
  `nonInteractive=true` for them (S9), and they accept
  `--allow-account-switch`.
- **Unconfirmed**, but very likely: the bridge's runs are covered. The bridge
  starts a fresh CLI with `resume: sdkSessionId` for every turn
  (`session-manager-prompt-query.ts`). After a switch, every turn of an
  existing conversation would be refused, not only the first.

**`--fork-session`.**
- In 2.1.335 the fork path calls the same check with `isFork = true`. It
  passes when the current sign-in's organization is known. It fails when the
  owner is a limited-retention organization other than the current one ("a
  copy needs a sign-in with a known organization").
- 2.1.341 keeps those messages.
- **Unconfirmed:** whether a fork made under B is then owned by B. Offline,
  the CLI's fork wrote A's owner row into the copy (S4, S11).

**The rollout is server-gated.**
- In every offline run, with or without a custom base URL, plain resume under
  account B was never refused (S1, N1, S10).
- The debug log shows the flags falling back to defaults when they cannot be
  fetched (`flag=false(fallback)`).
- Flags near the check in 2.1.335: `tengu_mellow_petal` (default true),
  `tengu_serene_hammock`, `tengu_calm_fern`. Which one gates the call site
  could not be traced.
- 2.1.335 already contains the refusal code, with `--fork-session` as its only
  way past. **Unconfirmed:** whether the server rollout also reaches 2.1.335.
  If it does, holding the pin does not protect failover.

**The existing live test cannot catch this.**
- `verify:accounts:resend-live` uses `ANTHROPIC_BASE_URL` against scripted
  servers.
- The probe shows that setup never turns the rollout on. That suite will stay
  green on 2.1.341 whether or not production refuses. The survey's suggestion
  to settle D1 with it would not work.

## 2. What `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` disables

**What it is documented to do.**
- Per the changelog: the interactive "This session belongs to another account"
  dialog (2.1.339), and the `-p` stop (2.1.341).
- On #113656 the maintainer wrote: "`CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` to
  disable the dialog altogether". The issue was closed as fixed in 2.1.339 and
  confirmed working by the reporter.
- In the SDK's environment registry it is a plain boolean (`c.bool()`).

**Status.** Supported in the changelog, but not on the env-vars reference
page. `--allow-account-switch` is on the CLI reference. Prefer the flag.

**What it does not cover.**
- **Thinking.** The API drops thinking blocks from another account's
  organization for Fable 5.2, Mythos 5.2, Sonnet 5.5 and Haiku 5.5. It does so
  "with no error", and the dropped blocks are not billed (preserved-thinking
  docs, "Accounts and cloud platforms"). #116006 confirms that the CLI's
  "Claude can't use thinking from another organization" notice still appears
  with the variable set.
- **Remote Control.** It does not cover Remote Control's history hiding or
  stop (#115914 comment, #116158). Orkestrator does not use Remote Control.
- **Limited-retention organizations.** These have a separate refusal, with
  its own messages and no documented bypass ("This session has been in an
  organization that keeps conversations for a limited time … it continues
  only on a sign-in to that organization"; 2.1.335 functions `C`/`RFa`; the
  strings are still in 2.1.341). In 2.1.335 the `-p` check runs that refusal
  first (`VJe`). **Unconfirmed:** whether the variable or the flag skips it in
  2.1.341. Treat a conversation from a limited-retention organization as
  unable to fail over.

**Downsides.**
- Cross-organization data movement without a prompt. This is the main one;
  see the short answer.
- Billing. Turns after the switch are billed to account B, which is the point
  of failover. The probe saw B's bearer on every post-switch request. The
  conversation's cost history (`cost-state`) carries across, so one
  conversation's usage is split between accounts.
- A silent break if the variable is renamed or removed. It is not on the
  reference page.
- It reaches interactive sessions that inherit it, as described in the short
  answer.
- The organization-bound thinking loss and cold cache still happen. They are
  the same for every option.

## 3. Alternatives that keep the history

### What every option loses anyway

These follow from the organization change, not from the mechanism:
- **Prompt cache.** "Different organizations never share caches, even if they
  use identical prompts" (prompt-caching docs). The first turn on B re-reads
  the whole conversation at full input price.
- **Thinking.** Earlier thinking is dropped for the models above (docs). The
  probe saw the CLI keep sending A's thinking block to B. The fake API
  accepted it, so the drop happens server-side.

| | Resume in place + flag or env var | `forkSession: true` on resume (CLI `--fork-session`) | SDK `forkSession()` then resume (seeded copy) | Rewritten JSONL owner |
| --- | --- | --- | --- | --- |
| Model context | all | all (probe: 4 messages sent) | all (probe: full history, thinking kept) | all |
| Tool results | kept | kept | kept | kept |
| Message uuids | same | **same** (14/14 shared) | **all new** (0/14 shared; `forkedFrom` recorded) | same |
| Session id the bridge and UI track | same | **new every switch** (a chosen `sessionId` is allowed with `forkSession`) | **new every switch** | new |
| Owner after the switch | stays A (B runs under the bypass) | stays A offline (S4, S11); **unconfirmed** with the rollout on | **B** (S8): `forkSession()` copies the owner only when it is `restricted` | B (forged) |
| File-rewind checkpoints | kept | **unconfirmed** | **unconfirmed** | unconfirmed |
| Background tasks | kept | stay with the original ("This conversation is a copy. This background work belongs to the original conversation", binary) | same as the fork | n/a |
| Session crons, todos | kept | crons left out ("resume: a session cron is left out", binary); todos unconfirmed | same as the fork | n/a |
| Cache and thinking | lost (organization) | lost | lost | lost |
| Upstream support | documented flag | documented, and recommended by the refusal text | public SDK API, already used by the bridge | none: forges an integrity record |

**A first-class transfer or adopt option?** None was found apart from these.
The flag is the documented "continue on my current account". The fork is the
documented "copy to my account". Upstream requests for a machine-wide setting
are still open (#115914).

## Probe (credential-free)

**Harness.**
- `unshare -rn` (loopback only).
- Two fake claude.ai logins:
  - `.credentials.json`, with made-up `sk-ant-…-probe-acctX-not-real` tokens
    that expire in 30 days so no refresh is attempted.
  - `.claude.json`, whose `oauthAccount` gives account A
    (`11111111-…`, organization `aaaaaaaa-…`) and account B
    (`22222222-…`, organization `bbbbbbbb-…`).
- Each login is in its own `CLAUDE_CONFIG_DIR`, with `projects/` symlinked
  to one shared directory, as `prepareAgentAccountHome` does.
- A temporary `HOME` and `env -i`. Nothing under `~/.claude` or the
  Orkestrator data directory was touched.
- A Bun fake Messages API on `127.0.0.1:47811` (`ANTHROPIC_BASE_URL`). It
  logs each request's path, which fake account's bearer it carried, the
  message count and the thinking-block count. It answers with a streamed
  thinking block plus `PROBE-REPLY`.
- `HTTPS_PROXY`/`HTTP_PROXY` at `127.0.0.1:47812`, which logs every target
  and answers 403.

**Network.** Across all runs, the only outbound attempts were 464
`CONNECT api.anthropic.com:443`, all refused. The fake API saw 14
`POST /v1/messages` with A's bearer and 26 with B's.

**Commands.** `run` expands to:

```
env -i PATH=/usr/bin:/bin HOME=$R/home CLAUDE_CONFIG_DIR=$R/<acct> \
  ANTHROPIC_BASE_URL=http://127.0.0.1:47811 \
  HTTPS_PROXY=http://127.0.0.1:47812 HTTP_PROXY=http://127.0.0.1:47812 \
  NO_PROXY=127.0.0.1,localhost DISABLE_AUTOUPDATER=1 [EXTRA] \
  claude <args>
```

The base transcript is created with:

```
S0  (A) claude -p "first prompt" --session-id $SID --output-format json
```

Each case below then starts from a fresh copy of that transcript.

| Case | Account | Command or extra | Result (2.1.341) |
| --- | --- | --- | --- |
| S1 | B | `-p … --resume $SID` | exit 0, `PROBE-REPLY`; owner rows stay A |
| S2 | B | `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`, `-p … --resume $SID` | exit 0, same |
| S3 | B | `-p … --resume $SID --allow-account-switch` | exit 0 (flag accepted) |
| S4 | B | `-p … --resume $SID --fork-session` | exit 0, new id; copy's owner rows say **A** |
| S5 | A | `-p … --resume $SID` (control) | exit 0 |
| S6 | B | copy of the JSONL with the ids and owner rewritten to B, then `--resume $NEW` | exit 0; owner B |
| S7 | B | raw stream-json: `--output-format stream-json --verbose --input-format stream-json --resume $SID` | exit 0, success |
| N1, N2, N5 | B, B (env var), A | S1, S2, S5 without `ANTHROPIC_BASE_URL` | all three get past the account check and fail only at the refused proxy (`ERR_PROXY_TUNNEL`), so none was refused for the account |
| S8 | B | SDK `forkSession($SID)` run offline under A, then `-p --resume $FORK` twice | fork has **no** owner row; after B runs it the owner rows say **B** |
| S9 | B | stream-json resume, with and without `--allow-account-switch`, `--debug-file` | both `[print.ts]`, `nonInteractive=true`, success |
| S10 | B | real SDK 0.3.341 `query({resume})`: plain, `env` with the variable, `extraArgs: {"allow-account-switch": null}` | all success, same session id |
| S11 | B | SDK `query({resume, forkSession: true, sessionId: <chosen>})` | success under the chosen id; owner rows say A |
| T | A then B | thinking block from A's turn, resumed under B (plain, env var, flag, fork) | B's request carries the thinking block (1) in every variant |
| 335 | B | S1 and S4 on 2.1.335 | exit 0 |

**What this proves.**
- The owner record's shape and location.
- The flag and the variable are accepted on `-p`, on stream-json and through
  the SDK.
- Stream-json runs take the same print-mode path.
- How the two fork routes treat ownership and message uuids.

**What it cannot prove.** The refusal itself. The rollout stays off without
Anthropic's flag service, so no offline run was refused.

## Options

The material choice is D1: how to keep failover working on 2.1.341.

| Option | Preserves | Risks or loses | Bridge work | Verdict |
| --- | --- | --- | --- | --- |
| **`--allow-account-switch` on every bridge resume** (SDK `extraArgs`) | Same session id, uuids, checkpoints, background tasks, crons. No UI change | Moves across organizations silently. Cache and thinking are lost (any option). Older CLIs reject an unknown option, but the pin and the bridge move together | One line in the query options (both local and container bridges use the same code), plus a test | **Recommended** |
| `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` in the bridge's CLI environment | Same as the flag | Not on the env-vars reference page. Leaks into any interactive `claude` that inherits it. A rename breaks silently | One line | Second choice: only if the flag is withdrawn |
| Fork on resume (`forkSession: true` + chosen `sessionId`) | History, uuids | New session id at every switch: tab ↔ session re-keying, dispatch journals, `persistedBridgeSessionId` aliasing, transcript paging. Background tasks and crons stay behind. Copy may still be owned by A (unconfirmed). Same data movement and same cache and thinking loss | Large: a "session continued as" mapping in the bridge and the backend | Fallback only |
| Seeded new session (SDK `forkSession()`, then resume) | History. Ownership moves to B cleanly (S8) | Everything the fork loses, plus every message uuid changes: message-keyed state, rewind and fork boundaries, interaction references | Largest | Plan B if both the flag and the variable disappear |
| Rewrite the owner row in the JSONL | History, id | Forges an upstream integrity record. Undocumented format. Writes to the user's transcripts | Small, but fragile | **Do not** |
| Hold the CLI at 2.1.335 | Nothing new | Blocks every Claude fix. May not even help: 2.1.335 already ships the refusal, with no bypass flag (unconfirmed whether the rollout reaches it) | None | No |

**Supporting work for the recommended option** (bump pipeline, not done here):

1. **Detect the refusal.** Teach the Claude result handler to recognise the
   refusal text ("This session belongs to", "This session was started with",
   "can't continue on your current sign-in") and turn it into a specific
   account-switch notice. Today it would be a generic error, so a withdrawn
   flag would break failover quietly.
2. **Upgrade runbook.** Add a step to `docs/development/upgrade-agents.md`:
   check that `claude --help` still lists `--allow-account-switch`, and rerun
   S3 and S9. Note there that `verify:accounts:resend-live` cannot see this
   gate.
3. **Settings note.** In the automatic-switching settings, say that including
   an account lets conversations move to it, organization included. Whether
   to exclude cross-organization pairs, or ask before each one, is the user's
   call (decision below).
4. **Limited-retention organizations.** Treat a conversation owned by one as
   non-failover-able. The CLI refuses it separately (section 2).

**Decision for the user: cross-organization moves.**

| Option | Pros | Cons |
| --- | --- | --- |
| Allow, with a note in Settings **(recommended)** | Matches what included accounts mean today. No behaviour change for one person's own accounts | A work-organization conversation can silently move to a personal account |
| Fail over only between accounts in the same organization, or between personal accounts | Never moves data across organizations | Needs each account's organization. A failover between a personal and a work account stops |
| Ask before each cross-organization move | Explicit consent | Blocks unattended work, which is the case #115914 complains about |

## Needs a real two-account check (manual-test checklist)

The check needs a real two-account run because the server-side rollout must
be on. The probe cannot turn it on.

1. **Plain resume under B.** On 2.1.341 with the rollout reaching the
   account, run a bridge-style stream-json resume of an A-owned conversation
   under B without the flag. Record the exact refusal: result subtype,
   `is_error`, text, exit code. This confirms SDK runs are covered and gives
   the detection text.
2. **With `--allow-account-switch`.** The same resume succeeds. Then a later
   plain resume (no flag) of the same conversation under B: is it refused
   again? The probe says the owner stays A.
3. **With the variable instead of the flag.** The same as 2.
4. **`--fork-session` under B.** Does it get past the check? Then a plain
   resume of the copy under B: refused or not (owner A vs B)?
5. **A real automatic switch end to end.** An Orkestrator automatic switch
   with the bump applied: the next turn of an open tab continues on B, and
   the resend completes.
6. **Whether 2.1.335 is reached by the rollout.** Run 1 on the current pin.
7. **A limited-retention organization.** Only if such an account is
   available: confirm the separate refusal and whether the flag passes it.

These need two real claude.ai logins and paid turns, so they are user-run.
They complete the survey's existing item "D1's account-switch behaviour on two
real accounts".
