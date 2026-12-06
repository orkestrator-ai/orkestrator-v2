/**
 * Keep only the Turbo cache entries this CI job used, before the job saves its
 * cache (efficiency plan item 2007, finding V-3).
 *
 * A CI job restores `.turbo/cache` from an earlier run and saves it again under
 * a new key. Without pruning, every entry a past run wrote would be carried
 * forward on every save, so the saved cache would grow with each commit until
 * GitHub evicted it. Turbo's own `cacheMaxAge` and `cacheMaxSize` bound a
 * developer machine but not this: a restored entry looks as fresh as a new
 * one. Instead the job's Turbo runs write run summaries (`--summarize` or
 * `TURBO_RUN_SUMMARY=true`), and every entry whose hash no summary names is
 * removed. What remains is exactly what this commit built or replayed, which
 * is what the next commit is most likely to reuse.
 *
 * Writes `kept=<count>` to `$GITHUB_OUTPUT` when that is set. A job whose Turbo
 * runs wrote no summary keeps nothing, and the workflow skips the save.
 *
 * Usage: bun scripts/ci-turbo-cache-prune.ts [--cache-dir DIR] [--runs-dir DIR]
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

/** `<hash>.tar.zst`, `<hash>-meta.json`, `<hash>-manifest.json` and the like. */
const ENTRY_NAME = /^([0-9a-f]{16,})(?=[.-])/;

/** Every task hash named by the run summaries in `runsDir`. */
export function summaryTaskHashes(runsDir: string): Set<string> {
  const hashes = new Set<string>();
  if (!existsSync(runsDir)) return hashes;
  for (const name of readdirSync(runsDir)) {
    if (!name.endsWith(".json")) continue;
    let summary: unknown;
    try {
      summary = JSON.parse(readFileSync(path.join(runsDir, name), "utf8"));
    } catch {
      // A summary cut short by a cancelled run names nothing reliably.
      continue;
    }
    const tasks = (summary as { tasks?: unknown }).tasks;
    if (!Array.isArray(tasks)) continue;
    for (const task of tasks as Array<{ hash?: unknown }>) {
      if (typeof task.hash === "string" && task.hash.length > 0) hashes.add(task.hash);
    }
  }
  return hashes;
}

export type PruneResult = { kept: number; removed: number };

/**
 * Removes every cache entry in `cacheDir` whose hash is not in `keep`. Files
 * that do not look like a Turbo cache entry are left alone. `kept` counts
 * entries (hashes), not files.
 */
export function pruneTurboCache(cacheDir: string, keep: ReadonlySet<string>): PruneResult {
  if (!existsSync(cacheDir)) return { kept: 0, removed: 0 };
  const kept = new Set<string>();
  const removed = new Set<string>();
  for (const name of readdirSync(cacheDir)) {
    const hash = ENTRY_NAME.exec(name)?.[1];
    if (!hash) continue;
    if (keep.has(hash)) {
      kept.add(hash);
      continue;
    }
    rmSync(path.join(cacheDir, name), { recursive: true, force: true });
    removed.add(hash);
  }
  return { kept: kept.size, removed: removed.size };
}

function option(args: string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1]! : fallback;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const turboDir = path.resolve(".turbo");
  const cacheDir = option(args, "--cache-dir", path.join(turboDir, "cache"));
  const runsDir = option(args, "--runs-dir", path.join(turboDir, "runs"));
  const hashes = summaryTaskHashes(runsDir);
  const result = pruneTurboCache(cacheDir, hashes);
  console.log(
    `Turbo cache: kept ${result.kept} entr${result.kept === 1 ? "y" : "ies"} named by ` +
      `${hashes.size} summarised task(s), removed ${result.removed}.`,
  );
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `kept=${result.kept}\n`);
}
