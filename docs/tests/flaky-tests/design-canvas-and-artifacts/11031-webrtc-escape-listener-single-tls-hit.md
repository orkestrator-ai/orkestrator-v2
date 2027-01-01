# One TLS connection reached a WebRTC escape listener (`apps/backend/src/core/transcript-artifacts/preview-interactive.test.ts`)

- **ID:** 11031
- **Status:** open
- **Date observed:** 2026-12-31
- **Test:** `a page that tries WebRTC, itself or from a frame it creates, is reported and reaches nothing`
- **File:** `apps/backend/src/core/transcript-artifacts/preview-interactive.test.ts`
- **Command:** the slow tier (`slow-tier`, 789 s) in a pipeline's Test step, on a busy
  16-core x64 Linux machine. Branch commit `02a3d58c5`, base `45a9b88dc`.
- **Failure:** `turnTls` was 1 where 0 is expected, for one of the three frames.
  `stunUdp` and `turnTcp` were 0. The assertion did not name the frame.
- **Isolated rerun:** the file passed alone (13.9 s).
- **What is not known:** who connected. The listener counted every TCP connection to
  its port and kept nothing about it.
- **Hypothesis:** another process. The listeners took ephemeral ports on `127.0.0.1`,
  and on a host running many suites a client may still be calling a server that had
  the port before. A page that got past the block would be expected to reach the
  other routes too: with nothing blocked, Chromium opens all three. Not proved, so a
  real escape is not ruled out.

## Change (2026-12-31, stays open)

The check is as strict as before: any contact still fails it.

- On Linux the listeners bind a random address in `127.0.0.0/8` that only the page
  under test is told. A caller of `127.0.0.1` no longer reaches them (checked by
  hand: refused, and not counted). macOS answers only on `127.0.0.1`, so a stranger
  can still reach them there.
- A failure now lists each contact with its frame, route, source port and what it
  sent first (TLS, STUN or TURN, something else, or nothing).

If it fails again on Linux, treat it as a real escape until the contact list says
otherwise. Close the case after a period of busy slow-tier runs without it.
