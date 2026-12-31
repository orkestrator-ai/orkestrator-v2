# Composer item 2001 browser review retries

- **ID:** 10176
- **Status:** resolved
- **Date observed:** 2026-12-08

Review of `bc43ee4cb` on base `922113751a` observed these failures on 2026-12-08.
The recorded command was `cd '.' && mise run test:logged -- --name browser -- mise run test:browser`
with eight Playwright workers. The component suite reported 1,295 passed, 12
flaky, 10 failed, 139 skipped and 786 not run when the command hit its group
deadline. The automatic Playwright retry passed for each case below. The review package
`review-validation-c913780b-cf05-4f5c-8918-0a84f28ed906`, `validation-06.stderr.txt`, contains
the original failure and retry. No separate owning-file rerun was recorded.

| Project and owning file | Test | First failure |
| --- | --- | --- |
| Desktop, `e2e/DiffBase.spec.ts:3` | Changes keeps its selected style through comparison, reload and reset | Earlier base notice absent at the 30 s assertion deadline (10.2 min total). |
| Desktop, `e2e/DiffViewerMobile.spec.ts:187` | the desktop diff keeps its mode controls and full-ref tooltip | Change hunks absent at 30 s (10.1 min total). |
| Desktop, `e2e/DiffViewerMobile.spec.ts:215` | an inactive mounted diff cannot receive staging focus or keyboard activation | Stage change 1 control absent at 30 s (10.1 min total). |
| Desktop, `e2e/ended-agent.spec.ts:5` | a historical launch stays ended through unrelated work and remount | Active indicator absent at 30 s (10.1 min total). |
| Desktop, `e2e/EnvironmentAttention.spec.ts:4` | each waiting or unread row says what it needs, and only those rows | Zero of five attention rows present at 30 s (10.1 min total). |
| Desktop, `e2e/EnvironmentAttention.spec.ts:24` | a finished agent tab opens from its unread row and clears after render | Selected tab region absent at 30 s (10.0 min total). |
| Desktop, `e2e/EnvironmentAttention.spec.ts:24` | a finished terminal-keyed tab opens from its unread row and clears after render | Selected tab region absent at 30 s (10.0 min total). |
| Desktop, `e2e/EnvironmentNetworkPolicy.spec.ts:5` | policy 2 explains the override instead of suggesting an image-only rebuild | Network override status absent at 30 s (9.6 min total). |
| Desktop, `e2e/EnvironmentNetworkPolicy.spec.ts:31` | network state off retains its distinct explanation after reload | Network status absent after reload at 30 s (1.9 min total). |
| Desktop, `e2e/EnvironmentNetworkPolicy.spec.ts:31` | network state missing retains its distinct explanation after reload | Network status absent after reload at 30 s (1.9 min total). |

The first attempts span independent fixtures and several have elapsed times
far longer than their assertion budgets. The successful retries establish
intermittency for this run. The logs do not establish a common cause.
The two other retries are tracked as [9947](../environments-and-containers/9947-github-cli-setup-poll-alert-under-load.md)
and [0351](../web-ui/0351-pane-breakpoint-parallel-startup.md).

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. Ran all five named specs in the five-worker Chromium
batch with retries disabled. None failed. Need an eight-worker failing trace with
browser and runner timestamps to explain the multi-minute gaps around 30 s
assertions. The 17-spec Chromium run used five workers and zero retries (223
passed, 32 skipped, one failure in 10326).

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `Changes keeps its selected style…` | `e2e/DiffBase.spec.ts` | Passed four repeats per project under load. |
| `the desktop diff keeps its mode controls and full-ref tooltip` | `e2e/DiffViewerMobile.spec.ts` | Passed four repeats on desktop under load; the test is for desktop only. |
| `an inactive mounted diff cannot receive staging focus or keyboard activation` | `e2e/DiffViewerMobile.spec.ts` | Passed four repeats per project under load. |
| `a historical launch stays ended…` | `e2e/ended-agent.spec.ts` | Passed four repeats per project under load. |
| The three attention row cases | `e2e/EnvironmentAttention.spec.ts` | Passed four repeats per project under load. |
| The three network policy cases | `e2e/EnvironmentNetworkPolicy.spec.ts` | Passed four repeats per project under load. |

Cases linked above that are still open:
[0351](../web-ui/0351-pane-breakpoint-parallel-startup.md).

Closed: nothing in this file is left without an owner.
