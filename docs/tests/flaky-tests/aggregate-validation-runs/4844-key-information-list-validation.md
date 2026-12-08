# Key information list repair validation

- **ID:** 4844
- **Status:** resolved
- **Observed:** 2026-11-05 at `76e0fef73`

`mise run test:logged -- --name address-default -- mise run test` waited
about 1,258 s for host capacity (workspace six slots, root one, bridges two).
The outer runner stopped at 1,800 s before workspace completion. Bridges
and the protocol lockfile passed. Root: 3,592 passed, five failed, one error
across 182 files, 422.94 s executing. The five failures exceeded 5,000 ms:

| Owner and exact test | Aggregate duration | Complete owner rerun |
| --- | --- | --- |
| `tests/unit/module-import-cycles.test.ts`: backend and bridge module import cycles > the backend and bridge module graphs are acyclic | 6,617.18 ms | Passed, 6.9 s |
| `tests/unit/dark-mode-theme.test.ts`: forced dark mode theming > no component draws its own focus ring instead of the shared hairline | 6,852.78 ms | Passed, 5.2 s |
| `tests/unit/mcp-fixture-cleanup.test.ts`: MCP fixture cleanup contract > every test importing createFixture from MCP test-support awaits or returns cleanup | 6,754.58 ms | Failed twice: 7,793.35 ms and 7,599.60 ms; 2 pass, 1 fail each |
| `tests/unit/raw-console.test.ts`: raw console > no linted source holds a raw console site | 12,740.20 ms | Failed twice: 8,613.93 ms and 14,197.72 ms; 31 pass, 1 fail each |
| `tests/unit/codex-app-server-protocol.test.ts`: generator binary resolution > a nonexistent CODEX_PROTOCOL_BINARY fails instead of falling back | 5,002.89 ms, then expected exit 1, received 143 | Passed, 8.2 s; recurrence in case 1180 |

Each complete owner rerun used:

```sh
mise run test:logged -- --name address-<owner> -- bun test ./tests/unit/<owner>.test.ts --parallel=1 --only-failures
```

Owners were `module-import-cycles`, `dark-mode-theme`, `mcp-fixture-cleanup`,
`raw-console`, and `codex-app-server-protocol`. Final scan rerun labels were
`address-mcp-cleanup-final` and `address-raw-console-final`. Only the three
passing owner reruns establish flakes in this observation. The scan timeouts
and incomplete aggregate remain unresolved; no environmental exemption is claimed.
Scheduling contention is a hypothesis. No assertions, deadlines or skips changed.

Evidence below shares `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/`:

- `orkestrator-test-run.bQqjCL/address-default.log.gz` (aggregate outer timeout).
- `orkestrator-test-run.cRDXEd/root-and-agent-support-tests.log` (root failures and totals).
- `orkestrator-test-run.cRDXEd/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log` (unfinished workspace).
- `orkestrator-test-run.8aEsCv/address-mcp-fixture-cleanup.log.gz`.
- `orkestrator-test-run.nHQqpR/address-raw-console.log.gz`.
- `orkestrator-test-run.NMfJIY/address-mcp-cleanup-final.log.gz`.
- `orkestrator-test-run.qnUMCA/address-raw-console-final.log.gz`.

Passing owner logs were removed by the logged runner. The original preparation
artifacts remain unchanged. The unrelated-area browser failures from preparation
remain undetermined, not excused: GitHub setup polling (mobile) and Settings
Debug spacing (desktop and mobile); no branch changes reach those features.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** the five root failures (2026-11-05) were starved deadlines
  of Bun's 5 s default budget: whole-repository scans and a child-process
  probe that exceeded 5 s on a loaded host (the scan owners also exceeded it
  alone). None of the files set an explicit test budget at the time. The
  Settings Debug spacing failure was a deterministic layout count, not a
  flake: case 0493 (Tab-launch main merge, 2026-11-04) reproduced `gaps.length`
  5 against an expected 4, and `1a66d95c3` (#1845) updated the expectation
  for the Debug section's new controls.
- **Fix:** `6302f96c6` (#2306) raised the default test and hook budget to a
  60 s hang watchdog (`tests/default-test-timeout.ts`); otherwise none in this
  change.
- **Owning cases:**
  - `the backend and bridge module graphs are acyclic`
    (`tests/unit/module-import-cycles.test.ts`): fixed by `6302f96c6`; file
    deleted in `a57ea8702`.
  - `no component draws its own focus ring instead of the shared hairline`
    (`tests/unit/dark-mode-theme.test.ts`): fixed by `6302f96c6`.
  - `every test importing createFixture from MCP test-support awaits or
    returns cleanup` (`tests/unit/mcp-fixture-cleanup.test.ts`): fixed by
    `6302f96c6`.
  - `no linted source holds a raw console site`
    (`tests/unit/raw-console.test.ts`): fixed by `6302f96c6`.
  - `a nonexistent CODEX_PROTOCOL_BINARY fails instead of falling back`
    (`tests/unit/codex-app-server-protocol.test.ts`): fixed by `6302f96c6`.
  - GitHub setup polling, mobile (`e2e/GitHubCliSetup.spec.ts`):
    [9947](../environments-and-containers/9947-github-cli-setup-poll-alert-under-load.md) (open).
  - `related Debug controls and notes use section spacing`
    (`e2e/SettingsPageLayout.spec.ts`): not a flake (deterministic gap count;
    expectation updated in `1a66d95c3`).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
