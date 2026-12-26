import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Environment } from "../models.js";
import { commit, git, TemporaryRepositories } from "./git-test-support.js";
import { MergeWorkspace, MergeWorkspaceError } from "./workspace.js";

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
  return { root, head, elsewhere, environment, workspace, remote };
}

describe("merging the target branch in", () => {
  test("pushes one merge commit of both and nothing else", async () => {
    const { workspace, environment, elsewhere, head, remote } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    expect(await workspace.fetch(environment, "main")).toBe(target);
    const merged = await workspace.mergeTarget(environment, head, target, "main");
    expect(merged).toMatch(/^[a-f0-9]{40}$/);
    expect(remote("work")).toBe(merged!);
    expect(remote("main")).toBe(target);
  });

  test("a merge made before a restart is pushed, not made again", async () => {
    const { root, workspace, environment, elsewhere, head, remote } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    await workspace.fetch(environment, "main");
    git(root, "merge", "-q", "--no-ff", "-m", "merge", target);
    const made = git(root, "rev-parse", "HEAD");
    expect(await workspace.mergeTarget(environment, head, target, "main")).toBe(made);
    expect(remote("work")).toBe(made);
  });

  test("a conflict leaves the branch as it was", async () => {
    const { root, workspace, environment, elsewhere, head, remote } = setup();
    const target = elsewhere("main", { "a.txt": "theirs\n" });
    await workspace.fetch(environment, "main");
    expect(await workspace.mergeTarget(environment, head, target, "main")).toBeNull();
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
    expect(remote("work")).toBe(head);
  });

  test("a pull request that moved meanwhile is not overwritten", async () => {
    const { workspace, environment, elsewhere, head, remote } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    const theirs = elsewhere("work", { "c.txt": "c\n" });
    await workspace.fetch(environment, "main");
    await expect(workspace.mergeTarget(environment, head, target, "main")).rejects.toThrow();
    expect(remote("work")).toBe(theirs);
  });

  test("never on the target branch itself", async () => {
    const { workspace, environment, head } = setup();
    await expect(
      workspace.mergeTarget({ ...environment, branch: "main" }, head, head, "main"),
    ).rejects.toBeInstanceOf(MergeWorkspaceError);
  });
});

describe("bringing the workspace to the pull request's commit", () => {
  test("moves forward to a pushed commit", async () => {
    const { root, workspace, environment, elsewhere } = setup();
    const pushed = elsewhere("work", { "c.txt": "c\n" });
    await workspace.checkoutHead(environment, pushed);
    expect(git(root, "rev-parse", "HEAD")).toBe(pushed);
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
