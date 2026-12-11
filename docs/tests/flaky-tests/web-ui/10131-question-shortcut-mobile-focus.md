# Mobile question shortcut sometimes leaves the next answer unfocused

- **ID:** 10131
- **Status:** resolved
- **Test:** `question shortcut keeps focus through advancement and ignores IME confirmation`
- **File:** `e2e/QuestionSubmitShortcut.spec.ts:84`

## Observation (2026-12-08)

- **Base:** `f30dc91aec28a37ed305bb731a47c15e61a152df`
- **Reviewed commit:** `4c497c03b90b804cb98bce5dc806187f9a48ad8e`
- **Command:** `mise run test:logged -- --name browser -- mise run test:browser`
- **Configuration:** mobile Chromium, 8 suite workers. The browser run reported
  2067 passed, 166 skipped, 2 failed and 1 flaky.
- **Failure:** after Meta+Enter advanced the question, the next response textbox
  existed but was inactive for the 30-second focus assertion (33.2 seconds for the attempt). The test passed
  on the runner's retry. The desktop case passed on its first attempt.
- **Isolated rerun:** `mise run test:logged -- --name address-question-shortcut -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/QuestionSubmitShortcut.spec.ts --project=mobile-chromium --workers=1`
  exited 0. The cause of the intermittent focus loss is undetermined.

## Reproduction (2026-12-11)

- **Base:** `69d1013513d1fd6336385285997d3119fe7fec19` (origin/main), headless
  Chromium on a 12-core Linux host whose load average was 11 to 70 during the
  runs.
- **Command:** `mise run test:logged -- --name q-shortcut-repeat -- bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/QuestionSubmitShortcut.spec.ts --project=mobile-chromium --workers=8 --repeat-each=80`
- **Result:** 18 failed, 62 passed (7.1 min). Every failure was the same
  assertion at line 84: `toBeFocused` received `inactive` for the
  `Which runtime? response` textbox.
- **Instrumented run:** a throwaway copy of the spec (not committed) recorded
  `focusin`, `focusout`, key events and every `HTMLElement.focus()` call. With
  `--repeat-each=60 --workers=8` it failed 5 of 60, and each failing log
  showed the same order:

  ```text
  keydown BUTTON:TypeScript Meta
  keydown BUTTON:TypeScript Enter
  focus() BUTTON:TypeScript connected=true      (3 to 6 ms after the keydown)
  blur/focusout BUTTON:TypeScript               (30 to 120 ms later)
  keyup BODY Enter
  active=BODY hasFocus=true vis=visible
  ```

## Cause

`NativeAgentQuestionCard` moved focus after advancement from an effect that
runs after every commit and acted on a boolean ref, `wantsQuestionFocus`. ⌘↵
set the ref and then the stored question index. The fixture refreshes its
snapshot every 200 ms, and that refresh commits at default priority, whose
passive effects React runs later in a scheduler task. Under load, the ⌘↵
keydown landed between that commit and its deferred effects, so React flushed
them before rendering the index change. The card's effect then saw the flag
while the panel still showed the first question, focused the "TypeScript"
option that already had focus, and cleared the flag. When the render with the
second question committed, nothing was left to request focus. The option
unmounted and focus fell to the body for the rest of the 30-second assertion.
The mobile project was not the trigger in itself; it is where the timing
happened to land under the suite's load. The same race applied to the focus
request made by "Something else", which called `focus()` on a field that did
not exist yet.

## Fix (2026-12-11)

- The advancement focus request now names the question it leaves and the one it
  waits for (`pendingQuestionFocus`), and the panel exposes the question it
  shows (`data-question-id`). The effect focuses only once the panel shows the
  target, ignores commits that still show the source, and drops the request if
  the panel moves anywhere else.
- The "Something else" request is consumed only once the free-text field exists.
- Two unit tests in
  `apps/web/src/components/native-agent/NativeAgentQuestionCard.test.tsx`
  hold back the draft-store write so a re-render commits between the request
  and the change it waits for, as the browser did. Both failed against the old
  card (`bun --cwd=apps/web test src/components/native-agent/NativeAgentQuestionCard.test.tsx`:
  24 pass, 2 fail) and pass with the fix.
- The browser spec is unchanged: no skip, retry, timeout or assertion change.

## Verification (2026-12-11)

- Same 80-run command as the reproduction, with the fix
  (`--name q-shortcut-repeat-fixed`): exit 0, 80 of 80 passed (223.9 s, load
  average about 27 to 41).
- Both projects, `--workers=8 --repeat-each=100` (`--name
  q-shortcut-repeat-fixed-both`, otherwise the same command): exit 0 for
  100 mobile-chromium and 100 desktop-chromium runs (934.5 s, load average
  about 55 to 70).
