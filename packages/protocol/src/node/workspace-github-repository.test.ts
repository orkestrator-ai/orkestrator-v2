import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "./command-capture.js";
import { readWorkspaceGitHubRepository } from "./workspace-github-repository.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function checkout(origin?: string): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "workspace-github-repository-"));
  roots.push(cwd);
  await runCommand("git", ["init", "--quiet"], { cwd });
  if (origin) await runCommand("git", ["remote", "add", "origin", origin], { cwd });
  return cwd;
}

describe("readWorkspaceGitHubRepository", () => {
  test("reads the owner and name from an SSH or HTTPS origin", async () => {
    for (const origin of ["git@github.com:acme/widget.git", "https://github.com/acme/widget"]) {
      expect(await readWorkspaceGitHubRepository(await checkout(origin))).toEqual({
        owner: "acme",
        name: "widget",
      });
    }
  });

  test("never returns a credential the URL carries", async () => {
    const cwd = await checkout("https://user:secret@github.com/acme/widget.git");
    expect(await readWorkspaceGitHubRepository(cwd)).toEqual({ owner: "acme", name: "widget" });
  });

  test("is undefined for another host, no origin, no checkout or no directory", async () => {
    expect(
      await readWorkspaceGitHubRepository(await checkout("git@gitlab.com:acme/widget.git")),
    ).toBeUndefined();
    expect(await readWorkspaceGitHubRepository(await checkout())).toBeUndefined();
    const plain = await mkdtemp(join(tmpdir(), "workspace-github-repository-"));
    roots.push(plain);
    expect(await readWorkspaceGitHubRepository(plain)).toBeUndefined();
    expect(await readWorkspaceGitHubRepository(join(plain, "missing"))).toBeUndefined();
  });
});
