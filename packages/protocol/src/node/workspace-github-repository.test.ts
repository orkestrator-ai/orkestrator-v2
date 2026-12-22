import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "./command-capture.js";
import { readWorkspaceGitHubRepository } from "./workspace-github-repository.js";

const roots: string[] = [];
const globalConfig = process.env.GIT_CONFIG_GLOBAL;
afterEach(async () => {
  if (globalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = globalConfig;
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

  test("takes the first of several URLs, the one Git fetches from", async () => {
    const cwd = await checkout("git@github.com:acme/widget.git");
    const mirror = "https://github.com/mirror/widget.git";
    await runCommand("git", ["remote", "set-url", "--add", "origin", mirror], { cwd });
    const fetched = await runCommand("git", ["ls-remote", "--get-url", "origin"], { cwd });
    expect(fetched.stdout.trim()).toBe("git@github.com:acme/widget.git");
    expect(await readWorkspaceGitHubRepository(cwd)).toEqual({ owner: "acme", name: "widget" });
  });

  test("ignores an origin set in the user's own config", async () => {
    const plain = await mkdtemp(join(tmpdir(), "workspace-github-repository-"));
    roots.push(plain);
    const config = join(plain, "gitconfig");
    await writeFile(config, '[remote "origin"]\n\turl = https://github.com/other/inherited\n');
    process.env.GIT_CONFIG_GLOBAL = config;
    // The setting really is inherited here, so the reader is what leaves it out.
    const inherited = await runCommand("git", ["config", "--get", "remote.origin.url"], {
      cwd: plain,
    });
    expect(inherited.stdout.trim()).toBe("https://github.com/other/inherited");
    expect(await readWorkspaceGitHubRepository(plain)).toBeUndefined();
    expect(await readWorkspaceGitHubRepository(await checkout())).toBeUndefined();
    const own = await checkout();
    await runCommand("git", ["config", "remote.origin.url", "git@github.com:acme/widget.git"], {
      cwd: own,
    });
    expect(await readWorkspaceGitHubRepository(own)).toEqual({ owner: "acme", name: "widget" });
  });

  test("reads an origin a linked worktree sets for itself", async () => {
    const cwd = await checkout();
    await runCommand("git", ["config", "extensions.worktreeConfig", "true"], { cwd });
    await runCommand(
      "git",
      ["config", "--worktree", "remote.origin.url", "git@github.com:acme/widget.git"],
      { cwd },
    );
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
