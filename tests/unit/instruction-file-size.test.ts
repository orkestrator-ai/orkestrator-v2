import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPOSITORY_GUARDS } from "../../scripts/guards";
import {
  DEFAULT_LIMIT_BYTES,
  ROOT_LIMIT_BYTES,
  checkInstructionFileSizes,
  checkRepositoryInstructionFiles,
  loweredInstructionFileLimits,
  parseInstructionFileLimits,
} from "../source-guards/instruction-file-size";
import { RepositoryIndex } from "../source-guards/repository-index";

// `mise run guards` checks the real instruction files; these fixtures stand in.

const LIMITS = "tests/source-guards/instruction-file-limits.json";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeRepository(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "instruction-file-size-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

function repository(files: Record<string, string>): RepositoryIndex {
  return RepositoryIndex.fromWalk(writeRepository(files));
}

/** Makes `root` a Git repository, whose listing names symbolic links as the real guard's does. */
function gitInit(root: string): void {
  const result = spawnSync("git", ["init", "--quiet"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (result.status !== 0) throw new Error(`git init failed: ${result.stderr}`);
}

describe("instruction file sizes", () => {
  test("the root limit is Codex's documented default", () => {
    expect(ROOT_LIMIT_BYTES).toBe(32_768);
  });

  test("files at their limits pass", () => {
    const index = repository({
      "AGENTS.md": "a".repeat(ROOT_LIMIT_BYTES),
      "CLAUDE.md": "@AGENTS.md",
      "docker/AGENTS.md": "a".repeat(40_000),
      "apps/web/AGENTS.md": "a".repeat(DEFAULT_LIMIT_BYTES),
      "docs/guide.md": "a".repeat(90_000),
      [LIMITS]: JSON.stringify({ "docker/AGENTS.md": 40_000 }),
    });
    expect(checkRepositoryInstructionFiles(index)).toEqual([]);
  });

  test("a file over its limit is named with its size and its limit", () => {
    const index = repository({
      "AGENTS.md": "a".repeat(ROOT_LIMIT_BYTES + 1),
      "bridges/AGENTS.md": "a".repeat(120),
      "packages/new/CLAUDE.md": "a".repeat(DEFAULT_LIMIT_BYTES + 5),
      [LIMITS]: JSON.stringify({ "bridges/AGENTS.md": 100 }),
    });
    expect(checkRepositoryInstructionFiles(index)).toEqual([
      "AGENTS.md is 32769 bytes, 1 over its limit of 32768 bytes",
      "bridges/AGENTS.md is 120 bytes, 20 over its limit of 100 bytes",
      "packages/new/CLAUDE.md is 32773 bytes, 5 over its limit of 32768 bytes",
    ]);
  });

  test("size is counted in bytes, not characters", () => {
    const index = repository({
      "docker/AGENTS.md": "é".repeat(60),
      [LIMITS]: JSON.stringify({ "docker/AGENTS.md": 100 }),
    });
    expect(checkRepositoryInstructionFiles(index)).toEqual([
      "docker/AGENTS.md is 120 bytes, 20 over its limit of 100 bytes",
    ]);
  });

  test("a ceiling above its file, or for a file that is gone, must be lowered", () => {
    const problems = checkInstructionFileSizes(new Map([["docker/AGENTS.md", 80]]), {
      "bridges/AGENTS.md": 50,
      "docker/AGENTS.md": 100,
    });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toStartWith(
      "docker/AGENTS.md is 80 bytes but its recorded ceiling is still 100 bytes",
    );
    expect(problems[1]).toStartWith(
      "bridges/AGENTS.md has a recorded ceiling of 50 bytes but does not exist",
    );
  });

  test("the update lowers ceilings and never raises one", () => {
    const sizes = new Map([
      ["a/AGENTS.md", 80],
      ["b/AGENTS.md", 150],
    ]);
    const limits = { "b/AGENTS.md": 100, "a/AGENTS.md": 100, "gone/AGENTS.md": 10 };
    const lowered = loweredInstructionFileLimits(sizes, limits);
    expect(lowered).toEqual({ "a/AGENTS.md": 80, "b/AGENTS.md": 100 });
    expect(checkInstructionFileSizes(sizes, lowered)).toEqual([
      "b/AGENTS.md is 150 bytes, 50 over its limit of 100 bytes",
    ]);
  });

  test("an emptied file keeps a ceiling of zero, which reads back and still caps it", () => {
    const empty = new Map([["docker/AGENTS.md", 0]]);
    const lowered = loweredInstructionFileLimits(empty, { "docker/AGENTS.md": 100 });
    const limits = parseInstructionFileLimits(JSON.stringify(lowered));
    expect(limits).toEqual({ "docker/AGENTS.md": 0 });
    expect(checkInstructionFileSizes(empty, limits)).toEqual([]);
    expect(loweredInstructionFileLimits(empty, limits)).toEqual({ "docker/AGENTS.md": 0 });
    expect(checkInstructionFileSizes(new Map([["docker/AGENTS.md", 1]]), limits)).toEqual([
      "docker/AGENTS.md is 1 bytes, 1 over its limit of 0 bytes",
    ]);
  });

  test("a symbolic link is refused, whatever it points at", () => {
    const root = writeRepository({
      "docs/long.md": "a".repeat(ROOT_LIMIT_BYTES + 1),
      "docker/keep.md": "",
      "packages/new/keep.md": "",
      [LIMITS]: JSON.stringify({ "docker/AGENTS.md": 100 }),
    });
    symlinkSync("docs/long.md", path.join(root, "AGENTS.md"));
    symlinkSync("../docs/long.md", path.join(root, "docker/AGENTS.md"));
    symlinkSync("missing.md", path.join(root, "packages/new/CLAUDE.md"));
    gitInit(root);
    const problems = checkRepositoryInstructionFiles(RepositoryIndex.fromGit(root));
    expect(problems).toHaveLength(3);
    expect(problems[0]).toStartWith("AGENTS.md is not a regular file");
    expect(problems[1]).toStartWith("docker/AGENTS.md is not a regular file");
    expect(problems[2]).toStartWith("packages/new/CLAUDE.md is not a regular file");
  });

  test("a listed file that was deleted from the working tree is not a problem", () => {
    const root = writeRepository({ [LIMITS]: "{}" });
    const index = new RepositoryIndex(root, ["apps/gone/AGENTS.md", LIMITS]);
    expect(checkRepositoryInstructionFiles(index)).toEqual([]);
  });

  test("the update keeps the ceiling of a file replaced by a symbolic link", () => {
    expect(
      loweredInstructionFileLimits(new Map([["docker/AGENTS.md", null]]), {
        "docker/AGENTS.md": 100,
      }),
    ).toEqual({ "docker/AGENTS.md": 100 });
  });

  test("the root takes no recorded ceiling, and limits must be whole byte counts", () => {
    expect(() => parseInstructionFileLimits('{"AGENTS.md": 90000}')).toThrow("fixed limit");
    expect(() => parseInstructionFileLimits('{"docker/AGENTS.md": "1"}')).toThrow("whole number");
    expect(() => parseInstructionFileLimits('{"docker/AGENTS.md": -1}')).toThrow("whole number");
    expect(() => parseInstructionFileLimits('{"docker/AGENTS.md": 1.5}')).toThrow("whole number");
    expect(() => parseInstructionFileLimits("[]")).toThrow("must hold an object");
  });

  test("a missing limits file fails instead of passing everything", () => {
    expect(checkRepositoryInstructionFiles(repository({ "AGENTS.md": "a" }))).toEqual([
      `${LIMITS} is missing`,
    ]);
  });

  test("the guard stage runs it", () => {
    expect(REPOSITORY_GUARDS.map((guard) => guard.id)).toContain("instruction-file-size");
  });
});

describe("the update command", () => {
  const GUARD_SOURCES = path.resolve(import.meta.dir, "../source-guards");

  /** Runs the command as documented, from a copy whose repository is the fixture. */
  function update(files: Record<string, string>, limits: Record<string, number>) {
    const root = writeRepository({ ...files, [LIMITS]: JSON.stringify(limits) });
    gitInit(root);
    for (const file of ["instruction-file-size.ts", "repository-index.ts"])
      copyFileSync(path.join(GUARD_SOURCES, file), path.join(root, "tests/source-guards", file));
    const run = () => {
      const result = spawnSync(process.execPath, ["tests/source-guards/instruction-file-size.ts"], {
        cwd: root,
        encoding: "utf8",
      });
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        written: readFileSync(path.join(root, LIMITS), "utf8"),
      };
    };
    return { root, run };
  }

  test("writes the lowered ceilings, prints each change, and leaves the guard passing", () => {
    const { root, run } = update(
      { "a/AGENTS.md": "a".repeat(80), "b/AGENTS.md": "", "c/AGENTS.md": "a".repeat(50) },
      { "gone/AGENTS.md": 10, "c/AGENTS.md": 50, "b/AGENTS.md": 100, "a/AGENTS.md": 100 },
    );
    const written = '{\n  "a/AGENTS.md": 80,\n  "b/AGENTS.md": 0,\n  "c/AGENTS.md": 50\n}\n';
    expect(run()).toEqual({
      status: 0,
      stdout:
        "gone/AGENTS.md: removed (no such file)\n" +
        "b/AGENTS.md: 100 -> 0 bytes\n" +
        "a/AGENTS.md: 100 -> 80 bytes\n",
      stderr: "",
      written,
    });
    expect(checkRepositoryInstructionFiles(RepositoryIndex.fromGit(root))).toEqual([]);
    expect(run()).toEqual({ status: 0, stdout: "", stderr: "", written });
  });

  test("exits 1 naming a file still over its limit, whose ceiling it does not raise", () => {
    const { run } = update(
      { "a/AGENTS.md": "a".repeat(80), "b/AGENTS.md": "a".repeat(150) },
      { "a/AGENTS.md": 100, "b/AGENTS.md": 100 },
    );
    expect(run()).toEqual({
      status: 1,
      stdout: "a/AGENTS.md: 100 -> 80 bytes\n",
      stderr: "b/AGENTS.md is 150 bytes, 50 over its limit of 100 bytes\n",
      written: '{\n  "a/AGENTS.md": 80,\n  "b/AGENTS.md": 100\n}\n',
    });
  });
});
