# Antigravity: account quota from `agy usage --json`

## Task analysis

Analysed 2026-12-08 against `main` at `c9a58b95e`. From the additional
improvements of the
[2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md#additional-improvements)
(Orkestrator at `1ab38cc`).

### Tasks

1. **Record the signed-in answer of `agy usage --json`** at the pinned version. Status: open (waits on the manual-test checklist item).
2. **Read Antigravity's quota in the backend's sign-in context and show it with the other providers' usage.** Status: open (depends on 1).

### 1. Record the signed-in answer of `agy usage --json`

**Problem.** The output shape of `agy usage --json` is not recorded, so a
parser would be guessed.

**Context.** The review proposes this command as the quota source. It needs a
signed-in agy, which is a real login, so the run is an item in the
[manual-test checklist](../manual-test/7568-manual-test-checklist.md).

**Investigation.** Not started. The recording, with account identifiers
removed, becomes the fixture for task 2.

**Decisions.** None: the task only records evidence.

### 2. Read Antigravity's quota and show it with the other providers' usage

**Problem.** Users cannot see how much of their Antigravity allowance is
left, so a turn can stop on a limit with no warning.

**Context.** Plan usage is a `PlanUsageSnapshot`
(`packages/protocol/src/plan-usage.ts`: platform, status, quota windows,
plan, message). Account-backed usage is read for Claude and Codex
(`AGENT_ACCOUNT_PLATFORMS` in `packages/protocol/src/agent-accounts.ts`);
Antigravity is a host sign-in platform (`HOST_SIGN_IN_PLATFORMS`) with no
accounts. agy's login lives in the OS keyring of the machine whose backend
started the bridge, so the command must run there, in the same environment
the bridge's children get (`AGY_CLI_DISABLE_AUTO_UPDATE=1`, the managed
binary), never in a container.

**Investigation.** Not started; waits on task 1's shape.

**Decisions.**

- **Where the reading runs.**
  - **The backend runs the managed `agy usage --json` itself, in the sign-in context of the machine that owns the login, bounded in time and output size, cached like other plan usage (recommended).**
    - Pros: no bridge route to add; the same login the sessions use; works with no session open.
    - Cons: one more child process per refresh.
  - **Through the Antigravity bridge.**
    - Pros: reuses the bridge's process.
    - Cons: needs a running bridge, and the bridge's job is sessions.
- **What an unfamiliar answer does.**
  - **Report the reading as `unavailable` with a message, never a guessed window (recommended).**
    - Pros: never shows a wrong allowance.
    - Cons: a format change hides the quota until the parser follows.
  - **Show whatever fields parse.**
    - Pros: partial data survives a change.
    - Cons: a renamed field can show a wrong number as if it were right.

## Constraints and rationale

- Usage readings are content-free: no prompts, tokens or account secrets in
  logs or snapshots.
- The managed binary is never auto-updated by a usage read.

## Related

- [Agent accounts](../../architecture/agent-accounts.md)
- [8320](8320-antigravity-live-qualification.md), Antigravity live
  qualification
- [2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md)
