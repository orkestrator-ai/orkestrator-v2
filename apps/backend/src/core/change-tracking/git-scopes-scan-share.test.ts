import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLocalGitStatusDetailed } from "../commands/files.js";
import { createGitFetchScheduler } from "../diff-stats-tracking.js";
import { observeCommandInvocations } from "../shell.js";
import { gitScopeResourceKey } from "./git-scopes.js";
import { createHarness, git, type Harness } from "./service-test-support.js";

/**
 * Efficiency plan 3003, S-7: the scopes one environment scan refreshes share
 * one revision read and one filter read, and a tree-mode scope whose commits
 * did not move runs no Git at all.
 */

const harnesses: Harness[] = [];
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.cleanup();
});

async function scanned(h: Harness, base: string) {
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

/** The Git commands one scope refresh (`invalidate`) spawns, by subcommand. */
async function refreshSpawns(h: Harness): Promise<string[]> {
  const commands: string[] = [];
  const stop = observeCommandInvocations("git", (args) => {
    const index = args.indexOf("-C");
    const rest = index === -1 ? args : args.slice(index + 2);
    commands.push(rest.find((arg) => !arg.startsWith("-")) ?? "?");
  });
  try {
    h.service.gitScopes.invalidate("env-1");
    await h.service.gitScopes.idle();
  } finally {
    stop();
  }
  return commands.sort();
}

describe("Git scopes share one environment scan (efficiency plan 3003, S-7)", () => {
  test("unchanged commits: one revision read, one filter read, and no Git for committed-net", async () => {
    const h = createHarness();
    harnesses.push(h);
    const base = git(h.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(h.repo, "a.txt"), "one\ncommitted\n");
    git(h.repo, "commit", "-qam", "worker commit");
    writeFileSync(join(h.repo, "a.txt"), "one\ncommitted\nuncommitted\n");
    await scanned(h, base);
    const keys = (["uncommitted-net", "staged", "committed-net"] as const).map((scope) =>
      gitScopeResourceKey(scope, "env-1"),
    );
    for (const key of keys) await h.service.ensureResource(key);
    const before = keys.map((key) => h.service.projections.selectedMeasurement(key));

    // Before the share: rev-parse HEAD, config and diff for each scope, plus ls-files: 10.
    expect(await refreshSpawns(h)).toEqual([
      "cat-file", // HEAD, once for the three scopes
      "config", // filter drivers, once
      "diff", // staged
      "diff", // uncommitted-net
      "ls-files", // uncommitted-net's untracked files
    ]);
    expect(h.service.gitScopes.skippedTreeScans).toBe(1);
    const after = keys.map((key) => h.service.projections.selectedMeasurement(key));
    expect(after.map((m) => m?.measurementId)).toEqual(before.map((m) => m?.measurementId));
    // A skipped scope still reports a fresh check.
    expect(h.service.projections.getFreshness(keys[2]!)?.observationState).toBe("fresh");

    // A new commit moves HEAD: committed-net measures again.
    git(h.repo, "commit", "-qam", "second commit");
    const spawns = await refreshSpawns(h);
    expect(spawns.filter((command) => command === "diff")).toHaveLength(3);
    const committed = h.service.projections.selectedMeasurement(keys[2]!)!;
    expect(committed.totals.additions.value).toBe(2);
    expect(committed.measurementId).not.toBe(before[2]!.measurementId);
  });

  test("a pull-request scope reuses its merge base and reads its base with HEAD", async () => {
    const h = createHarness({ prBaseBranch: async () => "main" });
    harnesses.push(h);
    git(h.repo, "checkout", "-qb", "feature");
    writeFileSync(join(h.repo, "b.txt"), "feature\n");
    git(h.repo, "add", "b.txt");
    git(h.repo, "commit", "-qm", "feature commit");
    const key = gitScopeResourceKey("pull-request", "env-1");
    await h.service.ensureResource(key);
    const first = h.service.projections.selectedMeasurement(key)!;
    expect(first.totals.changedFiles).toBe(1);

    // HEAD, origin/main (missing) and main in one batch; no merge-base, no diff.
    expect(await refreshSpawns(h)).toEqual(["cat-file"]);
    expect(h.service.projections.selectedMeasurement(key)?.measurementId).toBe(first.measurementId);

    // The base branch moves: a new merge base is read and the scope measured again.
    git(h.repo, "checkout", "-q", "main");
    writeFileSync(join(h.repo, "c.txt"), "main\n");
    git(h.repo, "add", "c.txt");
    git(h.repo, "commit", "-qm", "main commit");
    git(h.repo, "checkout", "-q", "feature");
    git(h.repo, "merge", "-q", "--no-edit", "main");
    const spawns = await refreshSpawns(h);
    expect(spawns).toContain("merge-base");
    expect(spawns).toContain("diff");
    expect(h.service.projections.selectedMeasurement(key)?.totals.changedFiles).toBe(1);
  });

  test("an unresolvable base is still unavailable through the shared read", async () => {
    const h = createHarness({ prBaseBranch: async () => "no-such-branch" });
    harnesses.push(h);
    const key = gitScopeResourceKey("pull-request", "env-1");
    await h.service.ensureResource(key);
    await refreshSpawns(h);
    const view = h.service.getView({ resourceKey: key });
    if (view.kind !== "projection") throw new Error("projection expected");
    expect(view.projection.state).toBe("unavailable");
  });
});
