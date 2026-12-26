/**
 * Whether the target branch changed something a pull request, or the tests
 * that cleared it, use directly.
 *
 * {@link scanTargetChanges} executes inside the environment through `bun -e`,
 * like the test scan (`test-selection/scanner.ts`), so it is self-contained:
 * it uses only its arguments, Node built-ins reached through `req`, and the
 * import tracer passed in. Do not reference anything else in its body.
 *
 * Direct use only, on purpose. Following imports to any distance would find a
 * path to almost every commit, so a busy target branch would keep every pull
 * request testing and none merging.
 */
import { gzipSync } from "node:zlib";
import type { CommandContext } from "../commands/index.js";
import { createImportTracer } from "../import-tracing.js";
import type { Environment } from "../models.js";
import { matchesAny, parseChangeTestConfig } from "../test-selection/config.js";
import { executeInEnvironment } from "../validation-failure-triage-service.js";

export interface TargetChangeInput {
  root: string;
  /** The pull request's commit, checked out. */
  headRef: string;
  /** The target branch's newest fetched commit. */
  targetRef: string;
  /** The test files that cleared the pull request. */
  tests: string[];
  budgetMs?: number;
}

/** Why a target branch change matters to the pull request. */
export type TargetChangeUse = "edited" | "imported" | "tested" | "settings";

export interface TargetChanges {
  targetHead: string;
  mergeBase: string;
  /** Files the target branch changed since the two parted. */
  changedFiles: string[];
  /** The first of them the pull request or its tests use directly, or null. */
  used: { file: string; use: TargetChangeUse; by?: string } | null;
  /** The project's own rule files, for the suites it names. */
  config: { rules: string | null; scheduler: string | null };
  /** Set when the scan stopped at its time limit. */
  incomplete: boolean;
}

export function scanTargetChanges(
  input: TargetChangeInput,
  req: any,
  importTracer = createImportTracer,
): TargetChanges {
  const fs = req("node:fs");
  const path = req("node:path");
  const childProcess = req("node:child_process");
  const root: string = fs.realpathSync(input.root);
  const deadline = Date.now() + Math.max(1_000, Math.min(60_000, input.budgetMs ?? 45_000));
  let incomplete = false;
  const outOfTime = (): boolean => {
    if (Date.now() <= deadline) return false;
    incomplete = true;
    return true;
  };
  function git(args: string[]): string {
    const result = childProcess.spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
    });
    if (result.status !== 0 || typeof result.stdout !== "string") {
      throw new Error(`git ${args[0]} failed while comparing with the target branch`);
    }
    return result.stdout;
  }
  const changedBetween = (from: string, to: string): string[] =>
    git(["diff", "--name-only", "-z", "--no-renames", from, to]).split("\0").filter(Boolean);

  const targetHead = git(["rev-parse", "--verify", `${input.targetRef}^{commit}`]).trim();
  const mergeBase = git(["merge-base", targetHead, input.headRef]).trim();
  const changedFiles = targetHead === mergeBase ? [] : changedBetween(mergeBase, targetHead);
  const settings = (name: string): string | null => {
    try {
      const file = path.join(root, name);
      return fs.statSync(file).size <= 262_144 ? fs.readFileSync(file, "utf8") : null;
    } catch {
      return null; // The project has no such file.
    }
  };
  const config = {
    rules: settings(".orkestrator-change-tests.json"),
    scheduler: settings(".orkestrator-test-scheduler.json"),
  };
  function firstUse(): TargetChanges["used"] {
    if (changedFiles.length === 0) return null;
    const theirs = new Set(changedFiles);
    const ours = changedBetween(mergeBase, input.headRef);
    const both = ours.find((file) => theirs.has(file));
    if (both !== undefined) return { file: both, use: "edited" };
    // Documentation is used by nothing that runs.
    if (changedFiles.every((file) => /\.(?:md|mdx|rst|adoc)$/.test(file))) return null;
    const tracer = importTracer(root, req, outOfTime);
    const shared = changedFiles.find((file) => tracer.isGlobalChange(file));
    if (shared !== undefined) return { file: shared, use: "settings" };
    const imports = (file: string, use: TargetChangeUse, by: string): TargetChanges["used"] => {
      const used = tracer.dependenciesOf(file).deps.find((dependency) => theirs.has(dependency));
      return used === undefined ? null : { file: used, use, by };
    };
    for (const file of ours) {
      if (outOfTime()) return null;
      if (!tracer.isCodeFile(file) || !tracer.isRepositoryFile(file)) continue;
      const used = imports(file, "imported", file);
      if (used) return used;
    }
    for (const test of input.tests) {
      if (theirs.has(test)) return { file: test, use: "tested", by: test };
      if (!tracer.isRepositoryFile(test)) continue;
      // The test and the helpers it reaches through other helpers.
      const own = [test];
      const seen = new Set(own);
      for (let next = 0; next < own.length; next += 1) {
        if (outOfTime()) return null;
        const used = imports(own[next]!, "tested", test);
        if (used) return used;
        for (const dependency of tracer.dependenciesOf(own[next]!).deps) {
          if (seen.has(dependency) || !tracer.isHelperFile(dependency)) continue;
          seen.add(dependency);
          own.push(dependency);
        }
      }
    }
    return null;
  }
  const used = firstUse();
  return { targetHead, mergeBase, changedFiles, used, config, incomplete };
}

export const TARGET_CHANGE_SCRIPT = `const input = JSON.parse(require("node:zlib").gunzipSync(Buffer.from(process.argv[1], "base64")).toString());
process.stdout.write(JSON.stringify((${scanTargetChanges.toString()})(input, require, (${createImportTracer.toString()}))));`;

/** One shell argument inside a container holds 128 KiB with the script beside it. */
const MAX_PAYLOAD_BYTES = 64_000;

function isTargetChanges(value: unknown): value is TargetChanges {
  if (typeof value !== "object" || value === null) return false;
  const changes = value as Record<string, unknown>;
  const used = changes.used as Record<string, unknown> | null;
  return (
    /^[a-f0-9]{40}$/.test(String(changes.targetHead)) &&
    /^[a-f0-9]{40}$/.test(String(changes.mergeBase)) &&
    Array.isArray(changes.changedFiles) &&
    changes.changedFiles.every((file) => typeof file === "string") &&
    (used === null || (typeof used === "object" && typeof used.file === "string")) &&
    typeof changes.config === "object" &&
    changes.config !== null
  );
}

export async function readTargetChanges(
  environment: Environment,
  input: Omit<TargetChangeInput, "root">,
  context: CommandContext,
): Promise<TargetChanges> {
  const root = environment.environmentType === "local" ? environment.worktreePath : "/workspace";
  if (!root) throw new Error("The workspace is unavailable");
  const payload = gzipSync(JSON.stringify({ ...input, root })).toString("base64");
  if (payload.length > MAX_PAYLOAD_BYTES) throw new Error("The test list is too long to compare");
  const changes: unknown = JSON.parse(
    await executeInEnvironment(environment, context, TARGET_CHANGE_SCRIPT, payload, process.env, {
      maxOutputBytes: 16 * 1024 * 1024,
    }),
  );
  if (!isTargetChanges(changes)) throw new Error("The comparison returned an invalid result");
  return changes;
}

/**
 * Why the target branch has to be merged in before this pull request, or null
 * when nothing it changed matters. `commands` are the suites that cleared the
 * pull request: the project's rules say which files each covers.
 */
export function relevantTargetChange(
  changes: TargetChanges,
  commands: readonly string[],
): string | null {
  const { used } = changes;
  if (used) {
    switch (used.use) {
      case "edited":
        return `The target branch changed ${used.file}, which this pull request also changes.`;
      case "settings":
        return `The target branch changed shared settings or dependencies (${used.file}).`;
      case "imported":
        return `The target branch changed ${used.file}, which ${used.by} uses.`;
      case "tested":
        return `The target branch changed ${used.file}, which the test ${used.by} uses.`;
    }
  }
  const listed = new Set(commands);
  const config = parseChangeTestConfig(changes.config);
  for (const rule of [...config.suites, ...config.onDemand]) {
    if (!listed.has(rule.command)) continue;
    const file = changes.changedFiles.find((entry) => matchesAny(entry, rule.when));
    if (file) return `The target branch changed ${file}, which \`${rule.command}\` covers.`;
  }
  return null;
}
