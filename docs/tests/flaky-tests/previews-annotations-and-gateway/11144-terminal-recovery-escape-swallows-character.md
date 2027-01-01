# The terminal recovery tests press Escape in the shell, which eats the next character

- **ID:** 11144
- **Status:** resolved
- **Observed:** 2027-01-01, twice in a row on one Linux host, in the Test step of
  pull request #3211, which does not touch this code. The same suite passed on
  another Linux host the same day.
- **Command:** `mise run test:agent:browser:isolated`, one Playwright worker per
  profile.
- **Base:** `30259eb0c`
- **Tests:** `a stopped shell is automatically replaced after terminal-only http-sse recovery`
  and the same test for `websocket recovery`
- **File:** `e2e/agent-testing/terminal-input-resume.spec.ts`
- **Failure:** the shell got `cho` where `echo` was sent, and answered
  `cho: command not found`.

[0693](0693-terminal-recovery-foreground-render.md) is about the same two tests
with another symptom: an empty rendered terminal.

## Resolution (2027-01-01)

- **Root cause:** the test, on every run and every host. Its `openEnvironment`
  helper pressed Escape before it clicked the sidebar. When the test leaves the
  recovered terminal, that terminal has the focus, so the key goes to its shell.
  Bash takes Escape as the start of a key sequence and drops the next character.
  The next input is the test's own background command, so `echo
  recovered-background` ran as `cho recovered-background`. After the later reload
  the same key is a race: it reaches the shell only when the terminal has taken
  the focus first, and then `echo after-reload` loses its `e`.
- **Why it failed on some hosts only:** the checks looked for
  `recovered-background` anywhere, and the prompt's echo of the mangled command
  contains it. So the test passed while its command failed. The echo stops
  matching when the command line wraps, and that depends on the length of the
  prompt: user, host and folder name.
- **The WebSocket case has the same cause.** Over that transport, input travels
  in binary frames on the socket, which an HTTP trace does not show. That is why
  its trace seemed to hold no Escape.
- **Not an app fault:** the app sent the shell only keys that were pressed while
  the terminal had the focus. A terminal has to pass Escape on.
- **Fix:** `openEnvironment` no longer presses Escape; moving the pointer away
  already closes a sidebar tooltip. The checks now want the whole output line, so
  an echoed command cannot satisfy them. After the recovery the test also types
  ten commands and checks the output of each.
- **Reproduced:** yes, on Linux.
  - In a *passing* run of the unchanged test, the shell's output held `cho
    recovered-background` and `bash: cho: command not found` over both transports.
  - With 15 more characters in the environment's name, so that the line wraps,
    the unchanged test failed over both transports at its check of the rendered
    terminal. The fixed test passed with 1, 15 and 22 more.
  - In a bash pseudo-terminal, 60 widths and two prompt lengths: after an Escape
    the old check failed at the widths where the line wraps and passed at the
    others. Without an Escape neither check ever failed.
- **Fault put back:** with the Escape restored, the new checks failed over both
  transports, at an ordinary prompt length.
- **Stress:** `bun scripts/test-under-contention.ts --cores 10-15 --burners 8 --
  mise run test:agent:browser:isolated -- terminal-input-resume.spec.ts
  --repeat-each 5` passed 15 of 15. The check of the rendered terminal was
  tightened after that run; the whole file then passed once more without load.
- **Not tested:** nothing was run on the host that failed, nor on macOS.
  `terminal-input-resume-electron.spec.ts` and `browser-gateway.spec.ts` have
  helpers that press Escape too, and were not changed. In the Electron test the
  terminal refuses input at that point, so the key does not reach its shell.
