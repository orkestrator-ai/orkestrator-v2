import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLocalGitStatusDetailed } from "../commands/files.js";
import { createGitFetchScheduler } from "../diff-stats-tracking.js";
import { observeCommandInvocations, runCommandBuffer } from "../shell.js";
import { type GitScanContext, scanAttributesClean } from "./git-scope-inputs.js";
import { gitScopeResourceKey, TREE_COMPARISON_MAX_REUSE_MS } from "./git-scopes.js";
import { createHarness, git, type Harness } from "./service-test-support.js";

/**
 * Efficiency plan 3003, S-7: the scopes one environment scan refreshes share
 * one revision read and one diff-input read, and a tree-mode scope whose
 * commits and diff inputs did not move runs no tree diff. When the stamps of
 * every file those reads came from are unchanged, the scan runs no Git at all
 * for its tree-mode scopes.
 */

const harnesses: Harness[] = [];
afterEach(() => {
  setSystemTime();
  for (const harness of harnesses.splice(0)) harness.cleanup();
});

/**
 * These tests count the Git processes a scan spawns, so host Git configuration
 * must not reach them. A filter driver in the system or global config (Git LFS
 * on GitHub's runners) makes every scope neutralize it with `-c filter.*`
 * arguments and run `check-attr`: correct behaviour, but different counts.
 * The scopes spawn Git with this process's environment, so the file ignores the
 * system config and uses an empty global config of its own.
 */
const HERMETIC_GIT_ENV = [
  "GIT_CONFIG",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
];
const GIT_CONFIG_INJECTION = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/;
let savedGitEnv: Record<string, string | undefined> = {};
let gitConfigDir = "";
beforeAll(() => {
  savedGitEnv = Object.fromEntries(
    Object.keys(process.env)
      .filter((name) => HERMETIC_GIT_ENV.includes(name) || GIT_CONFIG_INJECTION.test(name))
      .concat(HERMETIC_GIT_ENV)
      .map((name) => [name, process.env[name]]),
  );
  for (const name of Object.keys(savedGitEnv)) delete process.env[name];
  gitConfigDir = mkdtempSync(join(tmpdir(), "git-scopes-scan-share-config-"));
  const globalConfig = join(gitConfigDir, "config");
  // As the suite preload does: no fsmonitor daemon outlives a fixture repository.
  writeFileSync(globalConfig, "[core]\n\tfsmonitor = false\n");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
});
afterAll(() => {
  for (const [name, value] of Object.entries(savedGitEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(gitConfigDir, { recursive: true, force: true });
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

/**
 * Waits until the files the last Git commands wrote are older than the stamp
 * settle margin, so the next scan's stamps are trusted (`git-scope-stamps.ts`).
 */
async function settled(): Promise<void> {
  await Bun.sleep(120);
}

/** What the environment scan against `base` would hand the Git scopes. */
async function scanContext(h: Harness, base: string): Promise<GitScanContext | null> {
  const detailed = await getLocalGitStatusDetailed(h.repo, base, true, createGitFetchScheduler());
  return scanAttributesClean({ ...detailed, stats: { truncated: detailed.truncated } });
}

/**
 * Settles the checkout, then runs a scan that stores trusted stamps, so the
 * next scan with nothing changed reads nothing.
 */
async function warmed(h: Harness, base: string): Promise<void> {
  await settled();
  await refreshSpawns(h, base);
  const reused = h.service.gitScopes.reusedScanReads;
  const spawns = await refreshSpawns(h, base);
  expect(spawns).not.toContain("cat-file");
  expect(spawns).not.toContain("config");
  expect(h.service.gitScopes.reusedScanReads).toBe(reused + 1);
}

/** The Git commands one scan's scope refresh (`invalidate`) spawns, by subcommand. */
async function refreshSpawns(h: Harness, base: string): Promise<string[]> {
  const scan = await scanContext(h, base);
  const commands: string[] = [];
  const stop = observeCommandInvocations("git", (args) => {
    // Git's global options before the subcommand; `-C` and `-c` take a value.
    let index = 0;
    while (index < args.length && args[index]!.startsWith("-")) {
      index += args[index] === "-C" || args[index] === "-c" ? 2 : 1;
    }
    commands.push(args[index] ?? "?");
  });
  try {
    h.service.gitScopes.invalidate("env-1", scan);
    await h.service.gitScopes.idle();
  } finally {
    stop();
  }
  return commands.sort();
}

describe("Git scopes share one environment scan (efficiency plan 3003, S-7)", () => {
  test("unchanged commits: tree-mode scopes skip the diff; moved inputs measure again", async () => {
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

    // A read never seeds reuse, so the first scan after it measures every scope.
    // Before the share: rev-parse HEAD, config and diff for each scope, plus ls-files: 10.
    await settled();
    expect(await refreshSpawns(h, base)).toEqual([
      "cat-file", // HEAD, once for the three scopes
      "config", // diff inputs and filter drivers, once
      "diff", // committed-net
      "diff", // staged
      "diff", // uncommitted-net
      "ls-files", // attributes and index fallback
      "ls-files", // uncommitted-net's untracked files
    ]);
    const skipped = h.service.gitScopes.skippedTreeScans;
    // The next scan with the same commits and unchanged stamps reads nothing
    // for committed-net: HEAD, configuration and the fingerprint come from
    // the previous scan. Only the worktree scopes run Git.
    expect(await refreshSpawns(h, base)).toEqual([
      "diff", // staged
      "diff", // uncommitted-net
      "ls-files", // uncommitted-net's untracked files
    ]);
    expect(h.service.gitScopes.skippedTreeScans).toBe(skipped + 1);
    const after = keys.map((key) => h.service.projections.selectedMeasurement(key));
    expect(after.map((m) => m?.measurementId)).toEqual(before.map((m) => m?.measurementId));
    // Each scope still reports a fresh check.
    expect(h.service.projections.getFreshness(keys[2]!)?.observationState).toBe("fresh");

    // Attributes outside the work tree change the answer for the same commits.
    await warmed(h, base);
    writeFileSync(join(h.repo, ".git/info/attributes"), "a.txt -diff\n");
    expect((await refreshSpawns(h, base)).filter((c) => c === "diff")).toHaveLength(3);
    const binary = h.service.projections.selectedMeasurement(keys[2]!)!;
    expect(binary.totals.additions).not.toEqual(after[2]?.totals.additions);
    await h.service.ensureResource(keys[2]!);
    expect(h.service.projections.selectedMeasurement(keys[2]!)?.totals).toEqual(binary.totals);
    await warmed(h, base);
    unlinkSync(join(h.repo, ".git/info/attributes"));
    expect((await refreshSpawns(h, base)).filter((c) => c === "diff")).toHaveLength(3);
    expect(h.service.projections.selectedMeasurement(keys[2]!)?.totals).toEqual(after[2]?.totals);

    // So do the work tree's own attributes, which the scan reports as a change.
    await warmed(h, base);
    writeFileSync(join(h.repo, ".gitattributes"), "a.txt -diff\n");
    expect((await refreshSpawns(h, base)).filter((c) => c === "diff")).toHaveLength(3);
    expect(h.service.projections.selectedMeasurement(keys[2]!)?.totals).toEqual(binary.totals);
    unlinkSync(join(h.repo, ".gitattributes"));
    await refreshSpawns(h, base);
    expect(h.service.projections.selectedMeasurement(keys[2]!)?.totals).toEqual(after[2]?.totals);

    // And configuration.
    await warmed(h, base);
    git(h.repo, "config", "diff.renameLimit", "7");
    expect((await refreshSpawns(h, base)).filter((c) => c === "diff")).toHaveLength(3);
    expect((await refreshSpawns(h, base)).filter((c) => c === "diff")).toHaveLength(2);

    // A new commit moves HEAD: committed-net measures again.
    await warmed(h, base);
    git(h.repo, "commit", "-qam", "second commit");
    const spawns = await refreshSpawns(h, base);
    expect(spawns.filter((command) => command === "diff")).toHaveLength(3);
    const committed = h.service.projections.selectedMeasurement(keys[2]!)!;
    expect(committed.totals.additions.value).toBe(2);
    expect(committed.measurementId).not.toBe(before[2]!.measurementId);
  });

  test("a non-regular input degrades the scope and releases the scan slot", async () => {
    const h = createHarness();
    harnesses.push(h);
    const base = git(h.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(h.repo, "a.txt"), "one\ncommitted\n");
    git(h.repo, "commit", "-qam", "worker commit");
    await scanned(h, base);
    const key = gitScopeResourceKey("committed-net", "env-1");
    const scan = await scanContext(h, base);
    await h.service.ensureResource(key);
    await runCommandBuffer("mkfifo", [join(h.repo, "attributes-fifo")]);
    git(h.repo, "config", "core.attributesFile", "attributes-fifo");
    h.service.gitScopes.invalidate("env-1", scan);
    await h.service.gitScopes.idle();
    expect(h.service.projections.getFreshness(key)?.observationState).toBe("degraded");
    git(h.repo, "config", "--unset", "core.attributesFile");
    h.service.gitScopes.invalidate("env-1", scan);
    await h.service.gitScopes.idle();
    expect(h.service.projections.getFreshness(key)?.observationState).toBe("fresh");
  });

  test("an ignored attributes file refreshes a warm tree comparison", async () => {
    const h = createHarness();
    harnesses.push(h);
    const base = git(h.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(h.repo, "a.txt"), "one\ncommitted\n");
    git(h.repo, "commit", "-qam", "worker commit");
    writeFileSync(join(h.repo, ".git/info/exclude"), ".gitattributes\n");
    await scanned(h, base);
    const key = gitScopeResourceKey("committed-net", "env-1");
    await h.service.ensureResource(key);
    const before = h.service.projections.selectedMeasurement(key)!.totals;
    await settled();
    await refreshSpawns(h, base);
    expect(await refreshSpawns(h, base)).toEqual([]);
    writeFileSync(join(h.repo, ".gitattributes"), "a.txt -diff\n");
    expect(await scanContext(h, base)).not.toBeNull();
    expect(await refreshSpawns(h, base)).toContain("diff");
    const refreshed = h.service.projections.selectedMeasurement(key)!.totals;
    expect(refreshed).not.toEqual(before);
    await h.service.ensureResource(key);
    expect(h.service.projections.selectedMeasurement(key)?.totals).toEqual(refreshed);
  });

  test("moving attr.tree refreshes a comparison with the same tips", async () => {
    const h = createHarness();
    harnesses.push(h);
    const base = git(h.repo, "rev-parse", "HEAD").trim();
    git(h.repo, "checkout", "-qb", "attributes");
    writeFileSync(join(h.repo, ".gitattributes"), "a.txt -diff\n");
    git(h.repo, "add", ".gitattributes");
    git(h.repo, "commit", "-qm", "binary attributes");
    const binary = git(h.repo, "rev-parse", "HEAD").trim();
    git(h.repo, "checkout", "-");
    git(h.repo, "update-ref", "refs/heads/attributes", base, binary);
    writeFileSync(join(h.repo, "a.txt"), "one\ncommitted\n");
    git(h.repo, "commit", "-qam", "worker commit");
    git(h.repo, "config", "attr.tree", "refs/heads/attributes");
    await scanned(h, base);
    const key = gitScopeResourceKey("committed-net", "env-1");
    await h.service.ensureResource(key);
    await refreshSpawns(h, base);
    expect(h.service.projections.selectedMeasurement(key)?.totals.additions.value).toBe(1);

    git(h.repo, "update-ref", "refs/heads/attributes", binary);
    expect(await refreshSpawns(h, base)).toContain("diff");
    expect(git(h.repo, "diff", "--numstat", base, "HEAD")).toBe("-\t-\ta.txt\n");
    expect(h.service.projections.selectedMeasurement(key)?.totals.additions.value).toBe(0);
  });

  test("attributes in an embedded repository still affect historical diff paths", async () => {
    const h = createHarness();
    harnesses.push(h);
    const sub = join(h.repo, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "nested.txt"), "one\n");
    git(h.repo, "add", "sub/nested.txt");
    git(h.repo, "commit", "-qm", "nested file");
    const base = git(h.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(sub, "nested.txt"), "one\ncommitted\n");
    git(h.repo, "commit", "-qam", "nested edit");
    git(h.repo, "rm", "--cached", "sub/nested.txt");
    git(sub, "init", "-q");
    git(sub, "add", "nested.txt");
    git(sub, "commit", "-qm", "embedded repository");
    await scanned(h, base);
    const key = gitScopeResourceKey("committed-net", "env-1");
    await h.service.ensureResource(key);
    const before = h.service.projections.selectedMeasurement(key)!.totals;
    await settled();
    await refreshSpawns(h, base);
    expect(await refreshSpawns(h, base)).toEqual([]);
    writeFileSync(join(sub, ".gitattributes"), "*.txt -diff\n");
    expect(await refreshSpawns(h, base)).toContain("diff");
    const refreshed = h.service.projections.selectedMeasurement(key)!.totals;
    expect(refreshed).not.toEqual(before);
    await h.service.ensureResource(key);
    expect(h.service.projections.selectedMeasurement(key)?.totals).toEqual(refreshed);
  });

  test("a reused comparison still runs Git once its reuse interval has passed", async () => {
    const h = createHarness({ policy: { gitScopeDemandTtlMs: 24 * 60 * 60_000 } });
    harnesses.push(h);
    const base = git(h.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(h.repo, "a.txt"), "one\ncommitted\n");
    git(h.repo, "commit", "-qam", "worker commit");
    await scanned(h, base);
    const key = gitScopeResourceKey("committed-net", "env-1");
    await h.service.ensureResource(key);
    await settled();
    expect(await refreshSpawns(h, base)).toEqual(["cat-file", "config", "diff", "ls-files"]);
    expect(await refreshSpawns(h, base)).toEqual([]);
    setSystemTime(new Date(Date.now() + TREE_COMPARISON_MAX_REUSE_MS + 1_000));
    expect(await refreshSpawns(h, base)).toEqual(["cat-file", "config", "diff", "ls-files"]);
  });

  test("a pull-request scope reads its base with HEAD and reuses its merge base", async () => {
    const h = createHarness({
      prBaseBranch: async () => "main",
      policy: { gitScopeDemandTtlMs: 24 * 60 * 60_000 },
    });
    harnesses.push(h);
    const base = git(h.repo, "rev-parse", "HEAD").trim();
    git(h.repo, "checkout", "-qb", "feature");
    writeFileSync(join(h.repo, "b.txt"), "feature\n");
    git(h.repo, "add", "b.txt");
    git(h.repo, "commit", "-qm", "feature commit");
    await scanned(h, base);
    const key = gitScopeResourceKey("pull-request", "env-1");
    await h.service.ensureResource(key);
    const first = h.service.projections.selectedMeasurement(key)!;
    expect(first.totals.changedFiles).toBe(1);

    // HEAD, origin/main (missing) and main resolve in one batch. The merge
    // base the read found is kept by tips and diff inputs; the diff is not.
    await settled();
    expect(await refreshSpawns(h, base)).toEqual(["cat-file", "config", "diff", "ls-files"]);
    // Unchanged refs, stamps and inputs: no Git process at all.
    expect(await refreshSpawns(h, base)).toEqual([]);
    expect(h.service.projections.selectedMeasurement(key)?.measurementId).toBe(first.measurementId);
    setSystemTime(new Date(Date.now() + TREE_COMPARISON_MAX_REUSE_MS + 1_000));
    expect(await refreshSpawns(h, base)).toContain("merge-base");
    expect(await refreshSpawns(h, base)).not.toContain("merge-base");
    setSystemTime();

    // The base branch moves: a new merge base is read and the scope measured again.
    git(h.repo, "checkout", "-q", "main");
    writeFileSync(join(h.repo, "c.txt"), "main\n");
    git(h.repo, "add", "c.txt");
    git(h.repo, "commit", "-qm", "main commit");
    git(h.repo, "checkout", "-q", "feature");
    git(h.repo, "merge", "-q", "--no-edit", "main");
    const spawns = await refreshSpawns(h, base);
    expect(spawns).toContain("merge-base");
    expect(spawns).toContain("diff");
    expect(h.service.projections.selectedMeasurement(key)?.totals.changedFiles).toBe(1);
  });

  test("a loose remote base deleted after revision resolution cannot seed reuse", async () => {
    const h = createHarness({ prBaseBranch: async () => "main" });
    harnesses.push(h);
    const base = git(h.repo, "rev-parse", "HEAD").trim();
    git(h.repo, "checkout", "-qb", "feature");
    writeFileSync(join(h.repo, "b.txt"), "feature\n");
    git(h.repo, "add", "b.txt");
    git(h.repo, "commit", "-qm", "feature");
    git(h.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    await scanned(h, base);
    const key = gitScopeResourceKey("pull-request", "env-1");
    await h.service.ensureResource(key);
    expect(h.service.projections.selectedMeasurement(key)?.totals.changedFiles).toBe(0);
    await settled();
    const scan = await scanContext(h, base);
    let deleted = false;
    const stop = observeCommandInvocations("git", (args) => {
      if (deleted || !args.includes("--show-origin")) return;
      deleted = true;
      git(h.repo, "update-ref", "-d", "refs/remotes/origin/main");
    });
    try {
      h.service.gitScopes.invalidate("env-1", scan);
      await h.service.gitScopes.idle();
    } finally {
      stop();
    }
    expect(deleted).toBe(true);
    expect(h.service.projections.selectedMeasurement(key)?.totals.changedFiles).toBe(0);
    expect(await refreshSpawns(h, base)).toContain("cat-file");
    expect(h.service.projections.selectedMeasurement(key)?.totals.changedFiles).toBe(1);
  });

  test("expanding shallow history changes a PR merge base without moving either tip", async () => {
    const h = createHarness({
      prBaseBranch: async () => "main",
      policy: { gitScopeDemandTtlMs: 24 * 60 * 60_000 },
    });
    harnesses.push(h);
    const root = git(h.repo, "rev-parse", "HEAD").trim();
    const rootTree = git(h.repo, "rev-parse", "HEAD^{tree}").trim();
    const common = git(h.repo, "commit-tree", rootTree, "-p", root, "-m", "common").trim();
    const gate = git(
      h.repo,
      "commit-tree",
      rootTree,
      "-p",
      common,
      "-m",
      "shallow boundary",
    ).trim();
    const base = git(
      h.repo,
      "commit-tree",
      rootTree,
      "-p",
      common,
      "-p",
      root,
      "-m",
      "base",
    ).trim();
    const head = git(h.repo, "commit-tree", rootTree, "-p", gate, "-p", root, "-m", "head").trim();
    git(h.repo, "update-ref", "refs/heads/main", base);
    git(h.repo, "checkout", "-qb", "feature", head);
    // Git stores the visible history boundary here. Both tips still reach root.
    const shallow = join(h.repo, ".git/shallow");
    writeFileSync(shallow, `${gate}\n`);
    const key = gitScopeResourceKey("pull-request", "env-1");
    await h.service.ensureResource(key);
    expect(h.service.projections.selectedMeasurement(key)?.baselineVersion).toBe(`pr:main@${root}`);
    // A scan seeds reuse; the next one with the same boundary runs no Git for it.
    await settled();
    await refreshSpawns(h, root);
    expect(await refreshSpawns(h, root)).toEqual([]);
    unlinkSync(shallow);
    const spawns = await refreshSpawns(h, root);
    expect(spawns).toContain("merge-base");
    expect(git(h.repo, "merge-base", base, head).trim()).toBe(common);
    expect(h.service.projections.selectedMeasurement(key)?.baselineVersion).toBe(
      `pr:main@${common}`,
    );
  });

  test("a scan that changed a .gitattributes file allows no reuse", () => {
    const oid = "a".repeat(40);
    expect(scanAttributesClean({ baseOid: oid, changes: [{ path: "src/a.ts" }] })).toEqual({
      baseOid: oid,
    });
    expect(scanAttributesClean({ baseOid: oid, changes: [{ path: "docs/.gitattributes" }] })).toBe(
      null,
    );
    expect(
      scanAttributesClean({
        baseOid: oid,
        changes: [{ path: "x", originalPath: ".gitattributes" }],
      }),
    ).toBe(null);
    expect(scanAttributesClean({ changes: [] })).toBe(null);
    expect(scanAttributesClean({ baseOid: oid, changes: [], stats: { truncated: true } })).toBe(
      null,
    );
  });

  test("an unresolvable base is still unavailable through the shared read", async () => {
    const h = createHarness({ prBaseBranch: async () => "no-such-branch" });
    harnesses.push(h);
    const key = gitScopeResourceKey("pull-request", "env-1");
    await h.service.ensureResource(key);
    await refreshSpawns(h, git(h.repo, "rev-parse", "HEAD").trim());
    const view = h.service.getView({ resourceKey: key });
    if (view.kind !== "projection") throw new Error("projection expected");
    expect(view.projection.state).toBe("unavailable");
  });
});
