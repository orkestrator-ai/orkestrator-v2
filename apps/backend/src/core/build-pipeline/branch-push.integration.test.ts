import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Environment } from "../models.js";
import type { GraphEnvironmentShell } from "../graph/index.js";
import { readPublicationState } from "./branch-push.js";

test("publication checks the new commit even when an older push has an open PR", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pipeline-publication-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  try {
    git("init", "-q", "-b", "work");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("init", "--bare", "-q", "remote.git");
    git("remote", "add", "origin", join(cwd, "remote.git"));
    const commit = (text: string) => {
      writeFileSync(join(cwd, "file"), text);
      git("add", "file");
      git("commit", "-qm", text);
    };
    commit("common");
    git("push", "origin", "work");
    git("checkout", "-qb", "release");
    commit("target");
    git("push", "origin", "release");
    git("checkout", "-q", "work");
    commit("feature");
    const shell: Pick<GraphEnvironmentShell, "git" | "remoteGit"> = {
      git: async (_, args) => git(...args),
      remoteGit: async (_, command, args) => git(command, ...args),
    };
    const state = (matchingPr: boolean) =>
      readPublicationState(
        { getEnvironment: async () => ({ branch: "work" }) as Environment },
        shell,
        "env",
        "release",
        matchingPr,
      );
    const head = git("rev-parse", "HEAD");
    expect(await state(false)).toBe("conflict");
    expect(await state(true)).toBe("conflict");
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("ls-files", "-u")).toBe("");
    git("merge", "--no-edit", "-X", "ours", "release");
    await expect(state(true)).rejects.toThrow("without pushing");
    git("push", "origin", "work");
    expect(await state(false)).toBe("pushed");
    expect(await state(true)).toBe("pushed");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
