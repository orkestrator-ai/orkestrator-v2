# The local Files panel browser test waits for a file event macOS never delivers

- **ID:** 11063
- **Status:** resolved
- **Date observed:** 2027-01-01
- **Test:** `Docker fixture local Files panel shows a file whose announcement arrived while hidden`
- **File:** `e2e/agent-testing/container-files-wiring.spec.ts`
- **Base commit:** `8b35835910`
- **Host:** macOS arm64, Bun 1.5.0, nine days of uptime, load average 24 to 52,
  `fseventsd` at about 120% of a core.

`mise run test:agent:docker:isolated` ran twice on `35fb0a45f4` and failed this
test both times, at 00:10 and 00:15. The other 28 tests that ran passed in each
run. The failing step is the wait, with the window hidden, for the renderer's
tree revision to rise after the test writes a file:

```text
Error: expect(received).toBeGreaterThan(expected)
Expected: > 1
Received:   1
- Timeout 20000ms exceeded while waiting on the predicate
```

The same suite had passed on the branch at 20:43, before `main` was merged in.

## Resolution (2027-01-01)

- **Root cause:** while the window is hidden the page does not poll, so only the
  backend's worktree watcher could raise the revision, and the watcher needs the
  operating system to report the write. The host's `fseventsd` was losing and
  delaying events for every program, as in
  [5061](5061-real-git-owner-saturated-fseventsd.md). A Bun script with no
  Orkestrator code, which watches one folder and writes files 3 s apart, got:

  | Time | Writes | Never reported | Wait after the last write |
  | --- | --- | --- | --- |
  | 00:20 | 6, external volume | 5 | 60 s |
  | 00:20 | 6, internal disk | 5 | 60 s |
  | 00:23, beside the unfixed test | 10 | 7 | 40 s |
  | 00:25, beside the fixed test | 8 | 6 | 25 s |

  A longer wait would not help: most events never came. What keeps `fseventsd`
  busy is still not established.
- **Not the cause:** the branch under test, which changes the container firewall
  and DNS gateway. Unchanged `main` at `e3d17c5ca0` failed the same step.
- **Fix:** after the write, still hidden, the test asks the backend to read the
  tree and the changes again (`get_local_file_tree` with `refresh`, and
  `changes_refresh`). The backend announces the new revisions to the renderer as
  it does after a file event. The test still requires the hidden renderer to
  receive the revision, and the panel to show the file after return. It no
  longer checks that the operating system reports the write; that is covered by
  `apps/backend/tests/worktree-watcher-real.test.ts`.
- **Reproduced:** yes, on the host in that state. With one profile per checkout,
  run side by side: the unfixed test failed 3 of 3 on the branch and 1 of 3 on
  `main`, each at the step above. The fixed test then passed 4 of 4 while the
  script above lost 6 of 8 events.
- **Stress:** `bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts container-files-wiring.spec.ts -g "announcement arrived while hidden" --workers=1 --repeat-each=4`
  with `ORKESTRATOR_AGENT_TEST_DOCKER=1`: 4 of 4. After merging
  `main` at `f693b8cb70`: the whole file 3 of 3, then the test 4 of 4.
- **Still catches the fault:** with the panel's background read switched off in
  `apps/web/src/hooks/useFilesPanel.ts`, the fixed test fails where the file must
  appear after return. Restart the profile after such an edit: Vite also relies
  on file events, and on this host it kept serving the old code.
