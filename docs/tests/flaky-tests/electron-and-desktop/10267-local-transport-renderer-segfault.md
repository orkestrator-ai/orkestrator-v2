# Local-transport Electron spec: the renderer segfaults during startup, in one two-minute episode

- **ID:** 10267
- **Status:** resolved
- **Date observed:** 2026-12-12
- **Branch base:** `ba5c2c8e3` (branch `20261212-013955-fb7f76b14144`, network-bytes batches 7 and 8)
- **Test:** `a local window on the relay transport shows terminal output and recovers` and `a local window on the gateway transport shows terminal output and recovers`
- **File:** `e2e/agent-testing/local-gateway-transport-electron.spec.ts:994`
- **Original command:** `ORKESTRATOR_HOST_REACHABILITY_CHECK=off timeout 1200 env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT -u DISPLAY -u XDG_SESSION_TYPE xvfb-run -a mise run test:logged -- --name agent-electron-rerun -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/local-gateway-transport-electron.spec.ts e2e/agent-testing/pull-request-pane-electron.spec.ts e2e/agent-testing/service-preview-electron.spec.ts:2249`, one Playwright worker.
- **Host:** Linux 7.1.8 (Arch-based), Electron 45.4.1 under Xvfb (`--ozone-platform=x11`), host network namespace, other worktrees' builds running.

## Symptom

The window's renderer exits with `SIGSEGV` (`renderer.gone-reloading
reason=crashed exitCode=139`) while the spec opens the fixture project, before
any terminal output is written. Playwright reports `locator.isVisible: Target
crashed` (wrapped as `Sidebar project did not reach its target within 30000
ms`) or `page.evaluate: Target crashed`.

`coredumpctl` holds three dumps (PIDs 2286176, 2347495 and 2350504, at 02:54:26,
02:56:33 and 02:56:43 GMT), all `--type=renderer`, `SEGV_ACCERR`, with the same
top frames (`electron + 0x432576d`, `+ 0x432a595`, `+ 0xb821d79`) and
`v8::RegExp::Exec` further down the stack. The binary is unsymbolised. Two are
from relay-transport profiles and one from a gateway-transport profile, so
the transport is not the trigger.

## Runs

| When (GMT) | Code | Attempts | Crashed |
| --- | --- | --- | --- |
| 02:29–02:52 | branch head, full Electron suite | relay 1 (the gateway case could not start: no backend bundle) | 0 |
| about 02:54 | branch head, three specs alone | 2 | 1 (relay) |
| 02:56 | branch head, `--repeat-each=2` | 4 | 2 (relay, gateway) |
| 03:00–03:11 | branch head with the renderer's coded invoke bodies (network-bytes 2017) taken out | 6 | 0 |
| 03:13–03:20 | branch head with temporary logging in the invoke path | 4 | 0 |
| 03:23–03:32 | branch head, unchanged | 6 | 0 |

All three crashes fall inside two minutes, and the unchanged branch head then
passed 6 of 6 with no new dump. Neither coded invoke bodies nor either
transport reproduces it. A bare Electron 45.4.1 page that ran 1,200 gzip
`CompressionStream` rounds, 800 of them in the renderer's own `Blob`-stream
form, did not crash.
`journalctl -p warning` for 02:50–02:58 holds nothing but Bluetooth noise.

## Hypothesis

A host-side episode (memory or GPU-process pressure from other worktrees'
work), not a code race: there is no evidence for either yet. Symbolising one
dump against Electron's published `electron-v45.4.1-linux-x64-symbols.zip`
would name the crashing function; it was not done here.

## Next time

Run `coredumpctl list` straight after a `Target crashed` in this spec, compare
the top frame offset with `0x432576d`, and record the load average and free
memory at that moment.

## macOS investigation (2026-12-16, still open)

Base `fc552f5ce`, macOS arm64, Electron 45.4.1. The relay variant was
removed in `766fc1304` (#2852). The gateway test still opens the fixture
project and exercises terminal recovery. Built its required disposable
relaunch resources with the logged `bun run --cwd apps/backend build` and
`bun run --cwd apps/web build`. Both passed.

The first command failed 2/2 **before project open** at the exact host-key
assertion. #2852 added `resolveBaseUrl` to the Local preload and its unit
test, while this spec expected only `api` and `baseUrl`. Updated that exact
list to match `exposeDesktopApi`. The second command passed 4/4 tests
(194.2 s), including both project opens, inactive terminal recovery and
the file-based relaunch. No renderer crash in those two attempts.

```sh
export ORKESTRATOR_HOST_REACHABILITY_CHECK=off
ORKESTRATOR_AGENT_TEST_RUN_ID=c28e-transport mise run test:logged -- --name transport -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts local-gateway-transport-electron.spec.ts --grep 'gateway transport shows' --workers=1 --repeat-each=2 --retries=0
ORKESTRATOR_AGENT_TEST_RUN_ID=c28e-transport-after mise run test:logged -- --name transport-after -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts local-gateway-transport-electron.spec.ts --workers=1 --repeat-each=2 --retries=0
```

The stale expectation is a separate deterministic failure. This Mac lacks
the original Linux x64 core dumps and Xvfb environment. Symbolise one of
the three dumps on a 16-core x64 Linux machine against the matching 45.4.1 binary, or collect
a fresh dump, load and memory readings on a Linux recurrence. The offset
alone does not identify a product change to make.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

Not run: the owner needs built bundles. The three core dumps are gone
(`coredumpctl` lists them as `missing`), so the crash can no longer be named. It was
Electron 45.4.1; the project now uses 45.8.2. Close it if 45.8.2 passes a
qualification run of the owner on Linux with no renderer crash, or symbolise the
next dump at once.

## Recurrence (2026-12-30), and what crashed

- **Test:** `a remote terminal link opens the native localhost forward in a
  separate browser` in `e2e/agent-testing/service-preview-electron.spec.ts`, at
  the second window's `page.reload` (`Page crashed`).
- **Command:** `mise run test:agent:electron` in the Test step of
  `flaky-app-tests-10c342c8be06-r1` at `a93b8bee9`, merge base `fdc1f5c3e`, one
  worker, on a 16-core x64 Linux machine under Xvfb with Electron 45.8.2: 94 passed, 1 failed. The
  same suite passed on `2deb85528` and `fcbbecedab`.
- **Dump:** one renderer `SIGSEGV` (`SEGV_ACCERR`, exit 139) at 23:29:25.

The dump was symbolised with Electron's published
`electron-v45.8.2-linux-x64-symbols.zip` (same build ID). From the crash outwards:

| Frame | Function |
| --- | --- |
| 0, 1 | `blink::CSSParserContext::CSSParserContext` |
| 2 | `InspectorCSSParserObserver::ObserveComment` |
| 7 to 12 | `InspectorStyleSheet::ParseText`, from `InspectorCSSAgent::FlushPendingProtocolNotifications` |
| 14, 18 | `DevToolsSession::SendProtocolResponse`, answering `Debugger.getScriptSource` |
| 23, 24 | `InspectorTaskRunner::V8InterruptCallback`, from `Isolate::InvokeApiInterruptCallbacks` |
| 33 to 35 | `v8::RegExp::Exec`, from `InspectorStyleSheet::SelectorsFromSource` |
| 40 | `InspectorCSSAgent::getMatchedStylesForNode` |

The renderer was answering the DevTools command `CSS.getMatchedStylesForNode`.
That runs a regular expression, V8 took an interrupt inside it, and the interrupt
ran a second DevTools command, `Debugger.getScriptSource`. Sending that answer
parsed the page's new stylesheets inside the first command, and Chromium crashed.

The offsets recorded above for the three dumps of 2026-12-12 (`0x432576d`,
`0x432a595`, `0xb821d79`) are the same three functions in 45.4.1's symbols, and
those stacks also held `v8::RegExp::Exec`. It is the same crash.

## Resolution (2026-12-30)

- **Root cause:** a crash in Chromium when one DevTools command interrupts
  another. Only the DevTools panel sends `CSS.getMatchedStylesForNode`:
  Playwright 1.66.1 does not contain it, and nothing in this repository does. A
  development window (`ELECTRON_DEV=1`) opened that panel by itself, so every
  Electron spec ran with it loading beside the page under test. The diagnostics
  show it (`Request Autofill.enable failed`, a message of the panel's own).
- **Fix:** an agent-test profile's windows no longer open DevTools by
  themselves (`opensDevToolsForRuntime`). `mise run dev` still does. The
  Chromium crash itself is not fixed, so it can still happen to a window whose DevTools is open.
- **Reproduced:** no. It depends on where V8 takes an interrupt. The evidence is
  the four matching stacks.
- **Stress:** none run.
