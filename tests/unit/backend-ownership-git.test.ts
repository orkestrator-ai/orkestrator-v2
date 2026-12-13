import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { reviewOwnership } from "../source-guards/backend-ownership";
import { RepositoryIndex } from "../source-guards/repository-index";

// Real Git repositories (slow tier): the scan's base selection, hunk parsing
// and untracked-file handling, which the parser tests cannot reach.

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const LOCK = "[lock] Ensure the backend arbitrates competing writers across windows.";
const TIMER = "[timer] Will this retry or mutation continue after the last client disconnects?";

function repository() {
  const root = mkdtempSync(path.join(tmpdir(), "ork-ownership-git-"));
  roots.push(root);
  const git = (...args: string[]) => {
    const result = spawnSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
    );
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "core.quotePath", "true");
  return { root, git, write, scan: (env: NodeJS.ProcessEnv = {}) => scan(root, env) };
}

function scan(root: string, env: NodeJS.ProcessEnv) {
  return reviewOwnership(RepositoryIndex.fromGit(root), env);
}

const existing = [
  "const projectLock = new Set();", // 1: unchanged, never reported
  "function poll(id) {", // 2
  "  setTimeout(() => {", // 3
  "    showSpinner();", // 4
  "  }, 300);", // 5
  "}", // 6
].join("\n");

test("reports added lines from commits, the index, the working tree and new files only", () => {
  const { git, write, scan } = repository();
  write("apps/web/src/existing.ts", existing);
  write("apps/web/src/other.ts", "export const a = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");

  write("apps/web/src/committed.ts", "export const x = 1;\nconst sessionLock = new Map();\n");
  // Git quotes this name in diff headers when core.quotePath is on.
  write("apps/web/src/café.ts", "const environmentLock = new Set();\n");
  git("add", ".");
  git("commit", "-q", "-m", "branch");
  write("apps/web/src/staged.ts", "\n\nconst pipelineLock = new Set();\n");
  git("add", "apps/web/src/staged.ts");
  // An unstaged retry added inside the existing, unchanged timer.
  write(
    "apps/web/src/existing.ts",
    existing.replace("showSpinner();", "showSpinner();\n    retryOperation(id);"),
  );
  write("apps/web/src/untracked.ts", "const workflowLock = new Map();\n");
  write("apps/web/src/other.test.ts", "const sessionLock = new Map();\n");
  write("apps/backend/src/outside.ts", "const sessionLock = new Map();\n");

  expect(scan().sort()).toEqual(
    [
      `apps/web/src/café.ts:1 ${LOCK}`,
      `apps/web/src/committed.ts:2 ${LOCK}`,
      `apps/web/src/existing.ts:5 ${TIMER}`,
      `apps/web/src/staged.ts:3 ${LOCK}`,
      `apps/web/src/untracked.ts:1 ${LOCK}`,
    ].sort(),
  );
});

test("prefers the pull request's target branch, then origin/main, then the first parent", () => {
  const { git, write, scan } = repository();
  write("apps/web/src/a.ts", "export const a = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/release", "HEAD");
  write("apps/web/src/b.ts", "const sessionLock = new Map();\n");
  git("add", ".");
  git("commit", "-q", "-m", "middle");
  write("apps/web/src/c.ts", "const projectLock = new Set();\n");
  git("add", ".");
  git("commit", "-q", "-m", "head");

  // No origin/main: a CI merge commit's first parent is the target branch.
  expect(scan()).toEqual([`apps/web/src/c.ts:1 ${LOCK}`]);
  git("update-ref", "refs/remotes/origin/main", "HEAD~2");
  expect(scan()).toEqual([`apps/web/src/b.ts:1 ${LOCK}`, `apps/web/src/c.ts:1 ${LOCK}`]);
  // A pull request into another branch compares with that branch.
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  expect(scan({ GITHUB_BASE_REF: "release" })).toEqual([
    `apps/web/src/b.ts:1 ${LOCK}`,
    `apps/web/src/c.ts:1 ${LOCK}`,
  ]);
  expect(scan()).toEqual([]);
});

test("without any base it says so and reviews uncommitted changes only", () => {
  const { git, write, scan } = repository();
  write("apps/web/src/a.ts", "const sessionLock = new Map();\n");
  git("add", ".");
  git("commit", "-q", "-m", "only");
  write("apps/web/src/b.ts", "const projectLock = new Set();\n");

  const warnings = scan();
  expect(warnings[0]).toContain("only uncommitted renderer changes were reviewed");
  expect(warnings.slice(1)).toEqual([`apps/web/src/b.ts:1 ${LOCK}`]);
});

test("a checkout Git cannot read is reported, never treated as clean", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ork-ownership-nogit-"));
  roots.push(root);
  mkdirSync(path.join(root, "apps/web/src"), { recursive: true });
  writeFileSync(path.join(root, "apps/web/src/a.ts"), "const sessionLock = new Map();\n");
  expect(reviewOwnership(RepositoryIndex.fromWalk(root), {})).toEqual([
    "Could not compare renderer sources. Check the Git checkout and rerun.",
  ]);
});
