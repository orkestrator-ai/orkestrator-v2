# Storage test splits and writer-guard scan (todo 0930) branch validation

- **ID:** 1324
- **Status:** resolved
- **Date observed:** 2026-10-30
- **Branch:** `todo-0930-storage-test-files-8ccf873101e6` on `main`
  `cd7bbe3e5`: first run at `dda88f007` (test splits and the writer-guard scan
  change; docs uncommitted), second at `d5091591d` (docs only since). The
  branch was then rebased onto `main` `f32615aff`, which touches no storage
  code; those commits are now `b64a2b224` and `559ba28af`.
- **Command:** `mise run test`.
- **Duration:** about 370 s. Bridges and the Codex protocol lockfile passed.
  Workspace failed: backend 11,256 passed, 89 skipped, 1 failed (11,346 tests,
  784 files); web 10,837 passed, 10 skipped; desktop, protocol, CLI,
  toolchain and web-public passed. Root and agent-support failed: 3,304
  passed, 1 skipped, 1 failed (3,306 tests, 161 files, 285.98 s).
- **Host:** shared Linux host (12 cores), load average about 19–24 during the
  run, with other worktrees' suites running.
- **Evidence:** `/tmp/orkestrator-test-run.mitL4U` (compressed group logs).

| Unchanged owner | Aggregate failure | Complete owner rerun |
| --- | --- | --- |
| `apps/backend/tests/codex-subagent-cards.test.ts` | `each child keeps one card, its transcript and status across a fresh backend and a cold restart` expected `idle`, received `recovering` at line 170 (988.01 ms). | Passed alone, 4.0 s. See existing case 0310. |
| `tests/unit/mcp-fixture-cleanup.test.ts` | `MCP fixture cleanup contract > every test importing createFixture from MCP test-support awaits or returns cleanup` timed out after 5,000 ms (7,249.42 ms). | Passed alone, 2.6 s. |

The complete owner rerun commands were:

```bash
mise run test:logged -- --name codex-subagent-alone -- bun --cwd=apps/backend test tests/codex-subagent-cards.test.ts
mise run test:logged -- --name mcp-cleanup-alone -- bun test ./tests/unit/mcp-fixture-cleanup.test.ts
```

Both exited zero, run at load average about 12.7, without assertion,
deadline or skip changes. The branch touches neither owner nor anything they
import: its code changes are storage test files, their test-support modules
and the writer guard's analysis. Every storage test file and the writer guard
passed in this aggregate, including the raw-writer scan that case 1309
tracked.

The cold-restart status mismatch recurs in case 0310. The MCP cleanup
contract is a static scan, like the storage writer guard, so a CPU-bound
deadline miss at load 19–24 is the likely cause. That is a hypothesis, not
confirmed. These observations do not turn the failed aggregate into a pass.

## Second run, 2026-10-30

`mise run test` at `d5091591d` (the change since the first run is docs only).
The host was far busier: the run took 1,531 s against about 370 s, with load
average about 20–33 while it ran. Root and agent-support (which failed in the
first run), bridges and the protocol lockfile passed. Workspace failed:
backend 11,256 passed, 89 skipped, 1 failed (11,346 tests, 784 files); web
10,835 passed, 10 skipped, 2 failed. Evidence:
`/tmp/orkestrator-test-run.xdiVPX`.

| Unchanged owner | Aggregate failure | Complete owner rerun |
| --- | --- | --- |
| `apps/backend/src/core/nodes/node-coordination.test.ts` | `UP-02/CO-05 collected leaf mail reaches the coordinator on the command node > an item for a known conversation lands in that coordinator's mailbox, then is acknowledged` expected placement `pending-inject`, received `injected` at line 308 (177.93 ms). | Passed alone, 3.1 s. |
| `apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx` | `AgentNativeTab commands > typing after the sigil filters a maximal list without fetching, refreshing or scanning` (5,036.06 ms, over its 5,000 ms deadline). | Passed alone, 7.0 s for the file. See existing case 0722. |
| `apps/web/src/components/federation/node-action-requests.test.tsx` | `root-change approval handles over-limit and still permits rejection` timed out after 5,000 ms (6,251.48 ms). | Passed alone, 5.7 s for the file. Same failure as case 1313. |

```bash
mise run test:logged -- --name node-coordination-alone -- bun --cwd=apps/backend test src/core/nodes/node-coordination.test.ts
mise run test:logged -- --name agent-native-commands-alone -- bun test --cwd apps/web ./src/components/native-agent/AgentNativeTab.commands.test.tsx --parallel=1 --only-failures
mise run test:logged -- --name node-action-requests-alone -- bun test --cwd apps/web ./src/components/federation/node-action-requests.test.tsx --parallel=1 --only-failures
```

All three exited zero, run at load average about 9, without assertion,
deadline or skip changes. The node-coordination mismatch reads as a race: the
inject completed before the test read the placement. That is a hypothesis, not
confirmed. The branch changes no production code, and every storage test and
the writer guard passed in both runs. Neither run is a green aggregate.


## Goal review repair recurrence — 2026-10-31

The unrelated node-coordination owner again failed an injection-placement
assertion in the full `mise run test` run: `a command node's deliverNow on this
leaf > node coordinator requests stay pending while held, until injection`,
line 348 (315.91 ms). The complete unchanged owner passed alone in 2.4 s:

```sh
mise run test:logged -- --name goal-node-owner -- bun test --cwd apps/backend ./src/core/nodes/node-coordination.test.ts --parallel=1 --only-failures
```

Evidence: `orkestrator-test-run.Zau4wx/review-tests.log.gz` in the host temporary
directory. This establishes a recurrence that passes alone, not a cause or fix.
No assertion, timeout, skip or node-coordination implementation changed.

## Main merge recurrence — 2026-10-31

`mise run test:logged -- --name merge-default-tests -- mise run test`
repeated `MCP fixture cleanup contract > every test importing createFixture from MCP test-support awaits or returns cleanup` in
`tests/unit/mcp-fixture-cleanup.test.ts`: the 5,000 ms deadline expired at 5500.02 ms. The
workspace group reserved six slots (two isolated workers for web), root one
slot, and bridges two; focused merge checks also ran on the shared Linux host.

The complete unchanged owner passed alone (exit zero, 2.0 s):

```sh
mise run test:logged -- --name merge-mcp-cleanup-owner -- bun test ./tests/unit/mcp-fixture-cleanup.test.ts --parallel=1 --only-failures
```

Evidence: `/tmp/orkestrator-test-run.L6nmbv/root-and-agent-support-tests.log.gz`
and `/tmp/orkestrator-test-run.v7lAtX/`. Passing focused output was removed
by the logger. This confirms a recurrence; shared-host contention remains a
hypothesis. No owner assertion, deadline, skip or implementation changed, and
the isolated pass does not make the aggregate green.

The original root group completed with 3,355 passed, one skipped and two
failed across 165 files (226.97 s). The other failure was a new flake-case
number collision between the merged branches, repaired by renumbering the
diff-base case to 1537; the flake-index owner then passed.

## Main merge final-run node-mail recurrence — 2026-10-31

`mise run test:logged -- --name merge-default-tests-final -- mise run test`
repeated `a command node's deliverNow on this leaf > node coordinator requests
stay pending while held, until injection` in
`apps/backend/src/core/nodes/node-coordination.test.ts:348` (105.53 ms): after
`finishTurn`, the mail still had `placement: "pending-inject"` instead of
`"injected"`. Workspace reserved six slots (four isolated backend workers),
root one and bridges two on the shared Linux host. The run queued for 120.5 s.

The complete unchanged owner passed alone (exit zero, 3.6 s):

```sh
mise run test:logged -- --name merge-node-coordination-owner -- bun test --cwd apps/backend ./src/core/nodes/node-coordination.test.ts --parallel=1 --only-failures
```

Evidence: `/tmp/orkestrator-test-run.jslhMa/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
and `/tmp/orkestrator-test-run.ks5Kqd/`. The logger removed passing owner output.
This is the same held-mail assertion recorded in the goal-review recurrence
above. Scheduling pressure is a hypothesis, not a confirmed cause. No
node-coordination implementation, assertion, timeout or skip changed; the
aggregate remains non-green.

The final aggregate completed in 432.4 s including its 120.5 s wait.
Backend reported 12,374 passed, 107 skipped and two failed across 837 files
(159.29 s); the other failure was the previously tracked standalone-ready
signal assertion (0491), whose complete unchanged owner passed alone in
0.5 s. Web passed all 11,114 tests, and every other workspace package passed.
Root and agent-support, bridges and the protocol lockfile groups passed too.

## Linux canvas main-merge recurrence — 2026-11-01

`mise run test` completed in 169.0 s with one failure:
`a command node's deliverNow on this leaf > node coordinator requests stay
pending while held, until injection` in
`apps/backend/src/core/nodes/node-coordination.test.ts:348` (29.35 ms).
The expected injected mail was still pending injection. The complete unchanged
owner passed alone (exit zero, 0.9 s):

```sh
mise run test:logged -- --name merge-node-coordination -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/nodes/node-coordination.test.ts --parallel=1 --only-failures
```

Evidence: `/tmp/orkestrator-test-run.v8xYu2/`. All other workspace packages,
root and agent-support tests, bridges and protocol lockfile checks passed.
The resolved launcher owner, format, lint and typecheck checks also passed.
No node-coordination code, assertion, deadline or skip changed. This confirms
a recurrence that passes alone; the aggregate remains non-green.

## MCP cleanup scan repair — 2026-11-05

The MCP cleanup guard timed out again in the usage-limit review rerun
(`mise run test:logged -- --name address-default-rerun -- mise run test`):
`MCP fixture cleanup contract > every test importing createFixture from MCP
test-support awaits or returns cleanup` took 6658.36 ms against its unchanged
5000 ms timeout. Root ran with one isolated worker and reported 3595 passed,
one skipped and one failed across 182 files (446.27 s). Evidence:
`/tmp/orkestrator-test-run.NrGGXS/root-and-agent-support-tests.log`.

The owning file also failed alone (10097.24 ms; two passed, one failed),
so this observation alone does not establish a flake:
`mise run test:logged -- --name address-mcp-cleanup-rerun -- bun test ./tests/unit/mcp-fixture-cleanup.test.ts --parallel=1 --only-failures`.
Evidence: `/tmp/orkestrator-test-run.piuUPu/address-mcp-cleanup-rerun.log.gz`.

The guard built an AST for every backend test before deciding whether it
imported the fixture. It now filters source text for the imported identifier
first, retaining Unicode-escaped identifiers as candidates. The existing AST
import/cleanup checks, caller-count assertion and timeout are unchanged.
After the repair the same owning-file command passed in 1.2 s (three tests).
This repairs the MCP scan component of this multi-failure case; the other
recorded failures remain open.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** the MCP cleanup contract, the native sigil filter and the
  root-change approval were starved deadlines of Bun's 5 s default budget
  (5,036.06 to 7,249.42 ms in the aggregate; the cleanup scan's one failure
  alone, 10,097.24 ms, was against the same default, and its scan was
  narrowed on 2026-11-05 as recorded above). The cold-restart projection,
  held-mail placement and standalone-ready failures are flakes tracked by
  their owning cases. The flake-case number collision was a registry defect
  between merged branches, not a flake.
- **Fix:** `6302f96c6` (#2306) raised the default test and hook budget to a
  60 s hang watchdog (`tests/default-test-timeout.ts`); for the rest, none in
  this change.
- **Owning cases:**
  - `each child keeps one card, its transcript and status across a fresh backend and a cold restart` (`apps/backend/tests/codex-subagent-cards.test.ts`): [0310](../native-agents-and-transcripts/0310-codex-subagent-cards-projection-wait-timeout.md) (open).
  - `MCP fixture cleanup contract > every test importing createFixture from MCP test-support awaits or returns cleanup` (`tests/unit/mcp-fixture-cleanup.test.ts`): fixed by `6302f96c6`.
  - `UP-02/CO-05 collected leaf mail reaches the coordinator on the command node > an item for a known conversation lands in that coordinator's mailbox, then is acknowledged` (`apps/backend/src/core/nodes/node-coordination.test.ts`): [2541](../coordinator-and-multi-review/2541-collected-node-mail-placement.md) (resolved).
  - `a command node's deliverNow on this leaf > node coordinator requests stay pending while held, until injection` (`apps/backend/src/core/nodes/node-coordination.test.ts:348`): [1420](../coordinator-and-multi-review/1420-node-deliver-now-held-injection-race.md) (resolved); later recurrences in [1511](../coordinator-and-multi-review/1511-held-coordinator-request-injected-placement.md) and [1526](../backend-services-and-tooling/1526-node-coordination-held-request-placement.md) (both resolved).
  - `AgentNativeTab commands > typing after the sigil filters a maximal list without fetching, refreshing or scanning` (`apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx`): fixed by `6302f96c6`; also [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md) (resolved).
  - `root-change approval handles over-limit and still permits rejection` (`apps/web/src/components/federation/node-action-requests.test.tsx`): fixed by `6302f96c6`; also [2402](../web-ui/2402-root-change-approval-over-limit.md) (resolved).
  - The standalone-ready signal assertion (`apps/backend/tests/standalone-ready.test.ts`): [0491](../backend-services-and-tooling/0491-standalone-ready-sigkill-escalation-aggregate.md) (resolved).
  - The flake-case number collision (`tests/unit/flaky-tests-index.test.ts`): not a flake (repaired by renumbering the diff-base case to 1537).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
