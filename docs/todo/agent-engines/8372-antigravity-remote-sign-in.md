# Antigravity: sign-in for environments on a remote machine

## Task analysis

Analysed 2026-12-08 against `main` at `c9a58b95e`. From the additional
improvements of the
[2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md#additional-improvements)
(Orkestrator at `1ab38cc`).

### Tasks

1. **Record how `agy acp --login` behaves on a headless remote machine** reached over SSH. Status: open (waits on the manual-test checklist item).
2. **Make Antigravity sign-in backend-scoped for SSH-backed environments**, so a user can sign agy in on the machine whose backend runs it. Status: open (depends on 1).

### 1. Record how `agy acp --login` behaves on a headless remote machine

**Problem.** agy's login wants a browser on the machine that runs it; on a
remote machine with no display it is unknown whether agy offers a link or
code the user can complete elsewhere.

**Context.** agy 1.5.12 answered `authenticate` with
`-32603 No browser is available` on a machine without a display
([8320](8320-antigravity-live-qualification.md) task 1's investigation).
The run needs a real Google login, so it is an item in the
[manual-test checklist](../manual-test/7568-manual-test-checklist.md).

**Investigation.** Not started.

**Decisions.** None: the task only records evidence.

### 2. Make Antigravity sign-in backend-scoped for SSH-backed environments

**Problem.** A user working on a remote machine (a leaf reached over an SSH
route) cannot reliably sign agy in there, so its Antigravity sessions report
sign-in required.

**Context.** Settings now uses [the machine’s sign-in card](../../architecture/agent-accounts.md#settings-sign-in-card)
with `login --no-browser`, and the agent tab and pipeline card show the same
sign-in for a local session on another machine instead of a terminal over there
([how](../../architecture/agent-accounts.md#signing-in-from-a-client-on-another-machine)).
Live SSH verification is still separate.
The older `openAgentSignInTerminal` in
`apps/backend/src/core/agent-sign-ins.ts` opens a terminal tab running
`AGY_CLI_DISABLE_AUTO_UPDATE=1 agy acp --login` in a running local
environment of the machine whose backend answers, and refuses with "Start a
local environment on this machine first" when there is none. The machines
settings already route each machine's sign-in to that machine
(`MachineAgentAccountsSection.tsx`). SSH routes are run by the command node's
backend ([command-nodes.md](../../architecture/command-nodes.md)). The login
lands in that machine's OS keyring, which is what its bridges read.

**Investigation.** Not started; the design depends on task 1's answer.

**Decisions.**

- **How the user completes a sign-in on a remote machine.**
  - **Run the login on the owning machine's backend and relay the link or code agy prints to the user's window as a link card, with the terminal as the fallback (recommended, if task 1 shows agy prints one).**
    - Pros: the credential never leaves the remote machine; works without a display there.
    - Cons: parses agy's sign-in output, which can change at a bump.
  - **Keep the terminal route only, and say in Settings that a headless machine needs agy's API-key or Agent Platform method (`ORKESTRATOR_ANTIGRAVITY_AUTH_METHOD`).**
    - Pros: nothing to build.
    - Cons: no Google sign-in on a headless machine at all.
  - **Copy a login from the user's own machine.**
    - Pros: no second sign-in.
    - Cons: moves a credential between machines, and the login lives in a keyring, not a file.

## Constraints and rationale

- A sign-in never moves a credential off the machine that owns it.
- The sign-in command is fixed by the backend, never taken from a request.

## Related

- [8320](8320-antigravity-live-qualification.md) task 4, the container
  route, which has the same keyring problem inside a container
- [Federation](../../architecture/federation.md)
- [2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md)
