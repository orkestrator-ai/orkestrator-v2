import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommandBuffer } from "../shell.js";
import { SAFE_GIT_CONFIG } from "./capture.js";
import {
  CONTAINER_INPUTS_SCRIPT,
  parseContainerGitDiffInputs,
  readGitDiffInputs,
} from "./git-scope-inputs.js";
import type { GitRunner } from "./git-scopes.js";
import { git } from "./service-test-support.js";

/**
 * Efficiency plan 3003, S-7: the fingerprint that lets a scan reuse a tree
 * comparison moves with every input Git reads besides the two commits.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repository(): string {
  const repo = mkdtempSync(join(tmpdir(), "ork-ct-inputs-"));
  dirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-qm", "init");
  return repo;
}

function localRunner(repo: string): GitRunner {
  return async (args) =>
    (
      await runCommandBuffer("git", [...SAFE_GIT_CONFIG, "-C", repo, ...args], {
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
      })
    ).stdout.toString("utf8");
}

async function local(repo: string): Promise<string | null> {
  return (
    await readGitDiffInputs({ kind: "local", worktreePath: repo } as never, localRunner(repo), [])
  ).fingerprint;
}

/** The container script, run here with `sh` as `docker exec` would run it in the container. */
async function container(repo: string): Promise<string | null> {
  const result = await runCommandBuffer(
    "sh",
    ["-c", CONTAINER_INPUTS_SCRIPT, "sh", repo, ...SAFE_GIT_CONFIG],
    { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } },
  ).then(
    (r) => ({ ok: true, stdout: r.stdout.toString("utf8") }),
    () => ({ ok: false, stdout: "" }),
  );
  return parseContainerGitDiffInputs(result.stdout, result.ok, []).fingerprint;
}

describe.each([
  ["local", local],
  ["container", container],
] as const)("diff-input fingerprint (%s)", (_name, read) => {
  test("is stable, and moves with attributes, configuration and visible history", async () => {
    const repo = repository();
    const first = await read(repo);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await read(repo)).toBe(first);

    const seen = new Set([first]);
    const moved = async (label: string) => {
      const next = await read(repo);
      expect(next, label).not.toBeNull();
      expect(seen.has(next), label).toBe(false);
      seen.add(next);
    };
    mkdirSync(join(repo, ".git/info"), { recursive: true });
    writeFileSync(join(repo, ".git/info/attributes"), "a.txt -diff\n");
    await moved("info/attributes");
    git(repo, "config", "diff.algorithm", "patience");
    await moved("configuration");
    const head = git(repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(repo, ".git/shallow"), `${head}\n`);
    await moved("shallow");
    rmSync(join(repo, ".git/shallow"));
    const tree = git(repo, "rev-parse", "HEAD^{tree}").trim();
    const other = git(repo, "commit-tree", tree, "-m", "replacement").trim();
    git(repo, "replace", head, other);
    await moved("replace ref");
  });

  test("a linked worktree reads its common directory", async () => {
    const repo = repository();
    const linked = join(mkdtempSync(join(tmpdir(), "ork-ct-linked-")), "wt");
    dirs.push(linked);
    git(repo, "worktree", "add", "-q", linked, "-b", "side");
    const first = await read(linked);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(repo, ".git/info/attributes"), "a.txt -diff\n");
    expect(await read(linked)).not.toBe(first);
  });
});

test("a failed container read keeps its configuration but has no fingerprint", () => {
  const output = "filter.lfs.clean\ngit-lfs clean\0\0--orkestrator-diff-inputs--\0";
  expect(parseContainerGitDiffInputs(output, false, [])).toEqual({
    config: "filter.lfs.clean\ngit-lfs clean\0",
    fingerprint: null,
  });
  expect(parseContainerGitDiffInputs("", true, []).fingerprint).toBeNull();
});
