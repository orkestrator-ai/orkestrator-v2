import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Environment } from "../models.js";
import { commit, git, TemporaryRepositories } from "./git-test-support.js";
import { MergeWorkspace, MergeWorkspaceError, type TargetMerge } from "./workspace.js";

const repositories = new TemporaryRepositories();
afterAll(() => repositories.removeAll());

/** A workspace on `work`, pushed to a local bare "origin", and another clone that moves it. */
function setup() {
  const origin = repositories.folder();
  git(origin, "init", "-q", "--bare", "-b", "main");
  const root = repositories.folder();
  git(root, "clone", "-q", origin, ".");
  git(root, "checkout", "-qB", "main");
  commit(root, { "a.txt": "a\n", "b.txt": "b\n" });
  git(root, "push", "-q", "origin", "main");
  git(root, "checkout", "-qb", "work");
  const head = commit(root, { "a.txt": "work\n" });
  git(root, "push", "-q", "origin", "work");
  const other = repositories.folder();
  git(other, "clone", "-q", origin, ".");
  const elsewhere = (branch: string, files: Record<string, string>): string => {
    git(other, "checkout", "-q", branch);
    const made = commit(other, files);
    git(other, "push", "-q", "origin", branch);
    return made;
  };
  const environment = { id: "env-1", branch: "work", worktreePath: root } as Environment;
  const workspace = new MergeWorkspace({
    git: async (_environment, args) => git(root, ...args),
    remoteGit: async (_environment, command, args) => git(root, command, ...args),
  });
  const remote = (branch: string) => git(origin, "rev-parse", branch);
  /** The merges its caller recorded, each before its push. */
  const recorded: string[] = [];
  const merge = (targetSha: string, change: Partial<TargetMerge> = {}) =>
    workspace.mergeTarget(environment, {
      headSha: head,
      targetSha,
      targetBranch: "main",
      beforePush: async (sha) => void recorded.push(sha),
      ...change,
    });
  return { root, head, elsewhere, environment, workspace, remote, recorded, merge };
}

describe("merging the target branch in", () => {
  test("pushes one merge commit of both and nothing else, once it is recorded", async () => {
    const { workspace, environment, elsewhere, remote, recorded, merge } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    expect(await workspace.fetch(environment, "main")).toBe(target);
    const merged = await merge(target);
    expect(merged).toMatch(/^[a-f0-9]{40}$/);
    expect(recorded).toEqual([merged!]);
    expect(remote("work")).toBe(merged!);
    expect(remote("main")).toBe(target);
  });

  test("a recorded merge from before a restart is pushed, not made again", async () => {
    const { root, workspace, environment, elsewhere, remote, merge } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    await workspace.fetch(environment, "main");
    git(root, "merge", "-q", "--no-ff", "-m", "merge", target);
    const made = git(root, "rev-parse", "HEAD");
    expect(await merge(target, { createdMerge: made })).toBe(made);
    expect(remote("work")).toBe(made);
    // Its push arrived although the answer did not.
    expect(await merge(target, { createdMerge: made })).toBe(made);
  });

  test("a merge somebody else made in the workspace is never pushed", async () => {
    const { root, workspace, environment, elsewhere, head, remote, recorded, merge } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    await workspace.fetch(environment, "main");
    git(root, "merge", "-q", "--no-ff", "-m", "mine", target);
    const mine = git(root, "rev-parse", "HEAD");
    await expect(merge(target)).rejects.toThrow("Push them first");
    await expect(merge(target, { createdMerge: "1".repeat(40) })).rejects.toThrow(
      "Push them first",
    );
    expect(recorded).toEqual([]);
    expect(git(root, "rev-parse", "HEAD")).toBe(mine);
    expect(remote("work")).toBe(head);
  });

  test("a merge refused before its push stays unpushed and can be taken back", async () => {
    const { root, workspace, environment, elsewhere, head, remote, merge } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    await workspace.fetch(environment, "main");
    let made = "";
    const beforePush = async (sha: string) => {
      made = sha;
      throw new Error("not wanted");
    };
    await expect(merge(target, { beforePush })).rejects.toThrow("not wanted");
    expect(remote("work")).toBe(head);
    await workspace.undoMerge(environment, "1".repeat(40), head);
    expect(git(root, "rev-parse", "HEAD")).toBe(made);
    await workspace.undoMerge(environment, made, head);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
  });

  test("a target branch it already has needs no commit and no push", async () => {
    const { root, workspace, environment, head, recorded, merge } = setup();
    const target = await workspace.fetch(environment, "main");
    expect(await merge(target)).toBe(head);
    expect(recorded).toEqual([]);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
  });

  test("a conflict leaves the branch as it was", async () => {
    const { root, workspace, environment, elsewhere, head, remote, merge } = setup();
    const target = elsewhere("main", { "a.txt": "theirs\n" });
    await workspace.fetch(environment, "main");
    expect(await merge(target)).toBeNull();
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
    expect(remote("work")).toBe(head);
  });

  test("a pull request that moved meanwhile is not overwritten, and the merge is taken back", async () => {
    const { root, workspace, environment, elsewhere, head, remote, merge } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    const theirs = elsewhere("work", { "c.txt": "c\n" });
    await workspace.fetch(environment, "main");
    await expect(merge(target)).rejects.toThrow("got a new commit");
    expect(remote("work")).toBe(theirs);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
  });

  test("never on the target branch itself, nor on any branch but the pull request's", async () => {
    const { root, workspace, environment, elsewhere, head, remote, merge } = setup();
    await expect(merge(head, { targetBranch: "work" })).rejects.toBeInstanceOf(MergeWorkspaceError);
    const target = elsewhere("main", { "b.txt": "new\n" });
    await workspace.fetch(environment, "main");
    for (const checkout of [
      ["-qb", "experiment"],
      ["-q", "--detach"],
    ]) {
      git(root, "checkout", ...checkout);
      await expect(merge(target)).rejects.toThrow("not on the pull request's branch");
      await expect(workspace.checkoutHead(environment, head)).rejects.toThrow(
        "not on the pull request's branch",
      );
    }
    expect(git(root, "rev-parse", "experiment")).toBe(head);
    expect(remote("work")).toBe(head);
  });
});

describe("bringing the workspace to the pull request's commit", () => {
  test("moves forward to a pushed commit", async () => {
    const { root, workspace, environment, elsewhere } = setup();
    const pushed = elsewhere("work", { "c.txt": "c\n" });
    await workspace.checkoutHead(environment, pushed);
    expect(git(root, "rev-parse", "HEAD")).toBe(pushed);
  });

  test("changes no commit has stop it even at the right commit", async () => {
    const { root, workspace, environment, head } = setup();
    for (const [file, stops] of [
      ["a.txt", true],
      ["new.ts", true],
      ["screenshot.png", false],
      [".orkestrator/review-artifacts/list.sh", false],
    ] as const) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), "mine\n");
      const check = [
        workspace.checkoutHead(environment, head),
        workspace.assertAt(environment, head),
      ];
      for (const outcome of await Promise.allSettled(check)) {
        expect({ file, status: outcome.status }).toEqual({
          file,
          status: stops ? "rejected" : "fulfilled",
        });
      }
      git(root, "clean", "-qfd");
      git(root, "checkout", "-q", "--", ".");
    }
  });

  test("a commit made while the tests ran is noticed", async () => {
    const { root, workspace, environment, head } = setup();
    commit(root, { "a.txt": "later\n" });
    await expect(workspace.assertAt(environment, head)).rejects.toThrow("moved to another commit");
  });

  test("keeps work that is not in the pull request and says what is in the way", async () => {
    const { root, workspace, environment, elsewhere, head } = setup();
    const pushed = elsewhere("work", { "a.txt": "pushed\n" });
    writeFileSync(path.join(root, "a.txt"), "mine\n");
    await expect(workspace.checkoutHead(environment, pushed)).rejects.toThrow("not committed");
    const local = commit(root, { "a.txt": "mine\n" });
    await expect(workspace.checkoutHead(environment, head)).rejects.toThrow("Push them first");
    await expect(workspace.checkoutHead(environment, pushed)).rejects.toThrow(
      "not on the pull request's branch",
    );
    expect(git(root, "rev-parse", "HEAD")).toBe(local);
  });
});
