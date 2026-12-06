/**
 * Change-tracking work per tool call on a long thread, and Git processes per
 * environment scan (efficiency plan 3003, S-5 and S-7).
 *
 *   mise exec -- bun scripts/efficiency/long-thread-volume.ts [--turns 400]
 *     [--samples 5] [--out <file.json>]
 *
 * Runs the real `ChangeTrackingService` on a throwaway data directory and a
 * throwaway Git checkout, through the same test-support harness the service
 * tests use:
 *
 * - `evidencePull`: one thread of `--turns` turns, each with one structured
 *   edit. The evidence pull of the turn's tool call is timed, and every SQLite
 *   statement it runs is counted, for the first `--samples` turns and the last
 *   `--samples`. A pull whose cost grows with the thread shows up as a later
 *   figure far above the earlier one.
 * - `gitScopes`: three demanded Git scopes (`uncommitted-net`, `staged` and
 *   the tree-mode `committed-net`), then environment scans with nothing
 *   changed; the Git processes each scan's scope refresh spawns are counted,
 *   with the scan's context as the service hands it over
 *   (`scanAttributesClean`).
 * - `treeScopes`: the same with only the tree-mode `committed-net` demanded.
 *   Once the first scan has stamped its reads, a scan with nothing changed
 *   spawns no Git process at all for it.
 *
 * No provider is called, no port is bound, and nothing outside the temporary
 * directories is written but the report. The Git scopes read Git's global
 * and system attributes files, as Git itself does, to fingerprint them.
 */

import { Database, Statement } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChangeEvidenceRecorder } from "../../packages/protocol/src/node/change-tracking/evidence-builders";
import { ChangeEvidenceSpool } from "../../packages/protocol/src/node/change-tracking/evidence-spool";
import { getLocalGitStatusDetailed } from "../../apps/backend/src/core/commands/files";
import { createGitFetchScheduler } from "../../apps/backend/src/core/diff-stats-tracking";
import { observeCommandInvocations } from "../../apps/backend/src/core/shell";
import { gitScopeResourceKey } from "../../apps/backend/src/core/change-tracking/git-scopes";
import { scanAttributesClean } from "../../apps/backend/src/core/change-tracking/git-scope-inputs";
import {
  createHarness,
  git,
  spoolSource,
  type Harness,
} from "../../apps/backend/src/core/change-tracking/service-test-support";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}
const TURNS = Number(argument("--turns") ?? 400);
const SAMPLES = Number(argument("--samples") ?? 5);
const OUT = argument("--out");

// Every statement any ledger connection runs, counted while `counting`.
let counting = false;
let statements = 0;
const wrapped = new WeakSet<object>();
function instrument(statement: Statement): Statement {
  if (wrapped.has(statement)) return statement;
  wrapped.add(statement);
  const target = statement as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of ["run", "get", "all", "values"]) {
    const original = target[method]!.bind(statement);
    target[method] = (...args: unknown[]) => {
      if (counting) statements++;
      return original(...args);
    };
  }
  return statement;
}
const query = Database.prototype.query;
Database.prototype.query = function (this: Database, sql: string) {
  return instrument(query.call(this, sql) as Statement);
} as typeof query;
const prepare = Database.prototype.prepare;
Database.prototype.prepare = function (this: Database, sql: string, ...rest: unknown[]) {
  return instrument((prepare as (...args: unknown[]) => Statement).call(this, sql, ...rest));
} as typeof prepare;

interface PullSample {
  turn: number;
  ms: number;
  statements: number;
  segmentTurnsVisited: number;
  segmentItemsVisited: number;
}

async function evidencePulls(h: Harness): Promise<{ early: PullSample[]; late: PullSample[] }> {
  const spool = new ChangeEvidenceSpool();
  const recorder = new ChangeEvidenceRecorder({
    spool,
    provider: "claude",
    capabilities: {
      resolution: "resolved",
      beforeTurn: "controlled-dispatch",
      afterTurn: "terminal-observed",
      beforeTool: "awaited",
      afterTool: "awaited",
      historicalCallIdentity: "stable",
      fileEvidence: { resolution: "confirmed", kinds: ["replacement"] },
      turnDiff: "absent",
      captureExecutor: "host-worker",
      captureAvailability: "ready",
      backgroundCompletion: "launch-only",
    },
  });
  const source = spoolSource(spool);
  const logical = "env-env-1:tab";
  const early: PullSample[] = [];
  const late: PullSample[] = [];
  for (let turn = 1; turn <= TURNS; turn++) {
    const requestId = `r${turn}`;
    await h.service.prepareTurnStart({
      environmentId: "env-1",
      logicalSessionKey: logical,
      requestId,
      provider: "claude",
      providerSessionId: "s1",
    });
    h.service.markTurnDispatched("env-1", logical, requestId, "accepted");
    // Each turn edits its own file, so the thread touches more files over time.
    const file = `f${turn % 50}.txt`;
    writeFileSync(join(h.repo, file), `line ${turn}\n`);
    recorder.tool(
      { conversationId: "s1", callId: `c${turn}` },
      {
        toolKind: "file-edit",
        phase: "succeeded",
        executionOccurrence: "started",
        evidence: [
          {
            kind: "replacement",
            path: file,
            before: `line ${turn - 1}\n`,
            after: `line ${turn}\n`,
            extent: "fragment",
            origin: "input",
            claim: "proposal",
          },
        ],
      },
    );
    const sampled = turn <= SAMPLES || turn > TURNS - SAMPLES;
    statements = 0;
    counting = sampled;
    const turnsBefore = h.service.segmentVolumeTurnsVisited;
    const itemsBefore = h.service.segmentVolumeItemsVisited;
    const started = performance.now();
    await h.service.pullEvidence(source);
    const ms = performance.now() - started;
    counting = false;
    if (sampled) {
      const sample = {
        turn,
        ms: Math.round(ms * 100) / 100,
        statements,
        segmentTurnsVisited: h.service.segmentVolumeTurnsVisited - turnsBefore,
        segmentItemsVisited: h.service.segmentVolumeItemsVisited - itemsBefore,
      };
      (turn <= SAMPLES ? early : late).push(sample);
    }
    await h.service.finalizeTurn({ environmentId: "env-1", logicalSessionKey: logical, requestId });
  }
  return { early, late };
}

async function scanned(h: Harness, base: string): Promise<void> {
  const detailed = await getLocalGitStatusDetailed(h.repo, base, true, createGitFetchScheduler());
  const now = new Date().toISOString();
  h.service.onDiffScanEvent({
    kind: "scanned",
    target: { environmentId: "env-1", comparisonRef: base, kind: "local", worktreePath: h.repo },
    result: {
      stats: {
        additions: detailed.changes.reduce((sum, row) => sum + row.additions, 0),
        deletions: detailed.changes.reduce((sum, row) => sum + row.deletions, 0),
        filesChanged: detailed.changes.length,
        truncated: detailed.truncated,
      },
      changes: detailed.changes,
      baseOid: detailed.baseOid,
    },
    changed: true,
    at: now,
    startedAt: now,
  });
  await h.service.environments.idle();
  await h.service.gitScopes.idle();
}

type GitScope = Parameters<typeof gitScopeResourceKey>[0];

async function gitScopes(
  h: Harness,
  scopes: readonly GitScope[],
): Promise<{ scopes: string[]; gitPerScan: number[] }> {
  const base = git(h.repo, "rev-parse", "HEAD").trim();
  writeFileSync(join(h.repo, "a.txt"), "one\ncommitted\n");
  git(h.repo, "commit", "-qam", "worker commit");
  writeFileSync(join(h.repo, "a.txt"), "one\ncommitted\nuncommitted\n");
  await scanned(h, base);
  for (const scope of scopes) await h.service.ensureResource(gitScopeResourceKey(scope, "env-1"));
  // Stamps are trusted only for files older than the settle margin
  // (`git-scope-stamps.ts`); the setup above has just written several.
  await Bun.sleep(120);
  const gitPerScan: number[] = [];
  for (let scan = 0; scan < 3; scan++) {
    const detailed = await getLocalGitStatusDetailed(h.repo, base, true, createGitFetchScheduler());
    const context = scanAttributesClean({ ...detailed, stats: { truncated: detailed.truncated } });
    let count = 0;
    const stop = observeCommandInvocations("git", () => {
      count++;
    });
    h.service.gitScopes.invalidate("env-1", context);
    await h.service.gitScopes.idle();
    stop();
    gitPerScan.push(count);
  }
  return { scopes: [...scopes], gitPerScan };
}

const pullHarness = createHarness();
const scopeHarness = createHarness();
const treeHarness = createHarness();
try {
  const pulls = await evidencePulls(pullHarness);
  const scopes = await gitScopes(scopeHarness, ["uncommitted-net", "staged", "committed-net"]);
  const treeScopes = await gitScopes(treeHarness, ["committed-net"]);
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1] ?? 0;
  const report = {
    turns: TURNS,
    evidencePull: {
      ...pulls,
      earlyMedian: {
        ms: median(pulls.early.map((s) => s.ms)),
        statements: median(pulls.early.map((s) => s.statements)),
      },
      lateMedian: {
        ms: median(pulls.late.map((s) => s.ms)),
        statements: median(pulls.late.map((s) => s.statements)),
      },
    },
    gitScopes: scopes,
    treeScopes,
  };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (OUT) writeFileSync(OUT, text);
  process.stdout.write(text);
} finally {
  pullHarness.cleanup();
  scopeHarness.cleanup();
  treeHarness.cleanup();
}
