import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommandBuffer } from "../shell.js";
import { SAFE_GIT_CONFIG } from "./capture.js";
import {
  CONTAINER_INPUTS_SCRIPT,
  parseContainerGitDiffInputs,
  readGitDiffInputs,
} from "./git-scope-inputs.js";
import {
  type GitReadStamps,
  parseStampValues,
  probeStamps,
  refCandidates,
  STAMP_PROBE_SCRIPT,
  stampsSettled,
} from "./git-scope-stamps.js";
import type { GitRunner } from "./git-scopes.js";
import { git } from "./service-test-support.js";

/**
 * Efficiency plan 3003, S-7: the stamps that let a scan reuse the previous
 * scan's revisions and diff inputs without running Git cover every file
 * those reads came from, on the host and in the container helper.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repository(): string {
  const repo = mkdtempSync(join(tmpdir(), "ork-ct-stamps-"));
  dirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-qm", "init");
  return repo;
}

/** Past the settle margin for everything the test wrote so far. */
const settled = () => Bun.sleep(120);

function localRunner(repo: string): GitRunner {
  return async (args) =>
    (
      await runCommandBuffer("git", [...SAFE_GIT_CONFIG, "-C", repo, ...args], {
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
      })
    ).stdout.toString("utf8");
}

interface Side {
  read(repo: string, refs: readonly string[]): Promise<GitReadStamps | undefined>;
  probe(paths: readonly string[]): Promise<string[] | null>;
}

const local: Side = {
  async read(repo, refs) {
    return (
      await readGitDiffInputs(
        { kind: "local", worktreePath: repo },
        localRunner(repo),
        [],
        true,
        [],
        { refs, startedAt: Date.now() },
      )
    ).stamps;
  },
  probe: (paths) => probeStamps({ kind: "local", worktreePath: "/" }, paths),
};

/** The inline helpers `docker exec` runs, run here with the host's node. */
const container: Side = {
  async read(repo, refs) {
    const startedAt = Date.now();
    const result = await runCommandBuffer(
      "node",
      ["-e", CONTAINER_INPUTS_SCRIPT, "--", repo, "[]", JSON.stringify(refs), ...SAFE_GIT_CONFIG],
      { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" }, timeoutMs: 5_000 },
    );
    return parseContainerGitDiffInputs(result.stdout.toString("utf8"), true, [], {
      startedAt,
      returnedAt: Date.now(),
    }).stamps;
  },
  async probe(paths) {
    const result = await runCommandBuffer("node", ["-e", STAMP_PROBE_SCRIPT], {
      stdin: JSON.stringify(paths),
      timeoutMs: 5_000,
    });
    return parseStampValues(result.stdout.toString("utf8"), paths.length);
  },
};

describe.each([
  ["local", local],
  ["container", container],
] as const)("scan read stamps (%s)", (_name, side) => {
  test("cover HEAD's branch, configuration includes and the root attributes", async () => {
    const repo = repository();
    const included = join(repo, "included.gitconfig");
    writeFileSync(included, "[diff]\n\talgorithm = minimal\n");
    git(repo, "config", "include.path", "../included.gitconfig");
    await settled();
    const stamps = await side.read(repo, ["HEAD", "origin/main", "main"]);
    expect(stamps).toBeDefined();
    const paths = new Set(stamps!.paths);
    for (const path of [
      ".git/HEAD",
      ".git/refs/heads/main",
      ".git/refs/remotes/origin/main",
      ".git/packed-refs",
      ".git/index",
      ".git/config",
      "included.gitconfig",
      ".gitattributes",
      ".git/info/attributes",
    ])
      expect(paths.has(join(repo, path)), path).toBe(true);
    expect(await side.probe(stamps!.paths)).toEqual(stamps!.values);

    const changed = async (label: string, change: () => void) => {
      const before = await side.probe(stamps!.paths);
      change();
      expect(await side.probe(stamps!.paths), label).not.toEqual(before);
    };
    await changed("include target", () =>
      writeFileSync(included, "[diff]\n\talgorithm = patience\n"),
    );
    await changed("root attributes", () =>
      writeFileSync(join(repo, ".gitattributes"), "* -diff\n"),
    );
    await changed("a commit", () => git(repo, "commit", "-qm", "empty", "--allow-empty"));
    await changed("a fetched base", () =>
      git(repo, "update-ref", "refs/remotes/origin/main", "HEAD"),
    );
  });

  test("are withheld while a file is too new to trust", async () => {
    const repo = repository();
    await settled();
    expect(await side.read(repo, ["HEAD"])).toBeDefined();
    writeFileSync(join(repo, ".gitattributes"), "* -diff\n");
    expect(await side.read(repo, ["HEAD"])).toBeUndefined();
  });

  test("are withheld for configuration a stamp cannot follow", async () => {
    const repo = repository();
    git(repo, "config", "include.path", "~nobody/gitconfig");
    await settled();
    expect(await side.read(repo, ["HEAD"])).toBeUndefined();
    git(repo, "config", "--unset", "include.path");
    git(repo, "config", "attr.tree", "HEAD");
    await settled();
    expect(await side.read(repo, ["HEAD"])).toBeUndefined();
  });
});

test("a whole-second ctime needs the coarse margin before it is trusted", () => {
  const stamp = (ctimeNs: bigint) => `f:1:${ctimeNs}:${ctimeNs}:1:1`;
  const startedAt = 1_000_000;
  const ms = (value: number) => BigInt(value) * 1_000_000n;
  expect(stampsSettled([stamp(ms(startedAt - 100) + 1n)], startedAt)).toBe(true);
  expect(stampsSettled([stamp(ms(startedAt - 10) + 1n)], startedAt)).toBe(false);
  expect(stampsSettled([stamp(ms(startedAt - 1_000))], startedAt)).toBe(false);
  expect(stampsSettled([stamp(ms(startedAt - 3_000))], startedAt)).toBe(true);
  expect(stampsSettled(["-"], startedAt)).toBe(true);
  expect(stampsSettled(["garbage"], startedAt)).toBe(false);
});

test("ref candidates follow Git's lookup order", () => {
  expect(refCandidates("HEAD")).toEqual(["HEAD"]);
  expect(refCandidates("origin/main")).toEqual([
    "origin/main",
    "refs/origin/main",
    "refs/tags/origin/main",
    "refs/heads/origin/main",
    "refs/remotes/origin/main",
    "refs/remotes/origin/main/HEAD",
  ]);
});
