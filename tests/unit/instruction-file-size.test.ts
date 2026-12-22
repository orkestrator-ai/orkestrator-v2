import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

function repository(files: Record<string, string>): RepositoryIndex {
  const root = mkdtempSync(path.join(tmpdir(), "instruction-file-size-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return RepositoryIndex.fromWalk(root);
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

  test("the root takes no recorded ceiling, and limits must be whole byte counts", () => {
    expect(() => parseInstructionFileLimits('{"AGENTS.md": 90000}')).toThrow("fixed limit");
    expect(() => parseInstructionFileLimits('{"docker/AGENTS.md": "1"}')).toThrow("whole number");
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
