/** Throwaway Git repositories for the scan's tests. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { scanChangeTests, type ChangeTestScan, type ChangeTestScanInput } from "./scanner.js";

const req = createRequire(import.meta.url);
const roots: string[] = [];

/** Deletes every repository made here; for `afterAll`. */
export function removeRepositories(): void {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export const git = (root: string, ...args: string[]): string => {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: root },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

export function commit(root: string, files: Record<string, string>): string {
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), contents);
  }
  git(root, "add", "-A");
  git(root, "commit", "-qm", "change");
  return git(root, "rev-parse", "HEAD");
}

/**
 * These files on `main`, checked out on a branch without commits. Give them
 * made-up packages and paths: tests that search this repository's sources read
 * the text of a fixture like code (`no-zod.test.ts`, `ci-shard-inputs.ts`).
 */
export function repositoryOf(files: Record<string, string>): { root: string; base: string } {
  const root = mkdtempSync(path.join(tmpdir(), "orkestrator-test-scan-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  const base = commit(root, files);
  git(root, "checkout", "-qb", "work");
  return { root, base };
}

export const scan = (root: string, input: Partial<ChangeTestScanInput> = {}): ChangeTestScan =>
  scanChangeTests({ root, baseRef: "main", listed: [], since: [], ...input }, req);

/** What the scan found, as `file: reason via`. */
export const found = (result: ChangeTestScan): string[] =>
  result.direct.map((use) => `${use.file}: ${use.reason} ${use.via}`).sort();
