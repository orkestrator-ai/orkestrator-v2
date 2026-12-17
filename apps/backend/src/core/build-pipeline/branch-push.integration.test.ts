import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Environment } from "../models.js";
import type { GraphEnvironmentShell } from "../graph/index.js";
import {
  readLocalResolutionState,
  readPublicationState,
  trackedChangesDigest,
} from "./branch-push.js";

/** A throwaway repository with a bare origin; `git` runs in the checkout. */
function repository() {
  const cwd = mkdtempSync(join(tmpdir(), "pipeline-publication-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  git("init", "-q", "-b", "work");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("init", "--bare", "-q", "remote.git");
  git("remote", "add", "origin", join(cwd, "remote.git"));
  const commit = (text: string, file = "file") => {
    writeFileSync(join(cwd, file), text);
    git("add", file);
    git("commit", "-qm", text);
  };
  const shell: Pick<GraphEnvironmentShell, "git" | "remoteGit"> = {
    git: async (_, args) => git(...args),
    remoteGit: async (_, command, args) => git(command, ...args),
  };
  const storage = { getEnvironment: async () => ({ branch: "work" }) as Environment };
  /** `work` and `target` diverge on `file`; origin has both, `work` gets one more commit. */
  const diverge = (target: string) => {
    commit("common");
    git("push", "-q", "origin", "work");
    git("checkout", "-qb", target);
    commit("target");
    git("push", "-q", "origin", target);
    git("checkout", "-q", "work");
    commit("feature");
  };
  return {
    cwd,
    git,
    commit,
    shell,
    storage,
    diverge,
    cleanup: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

test("publication checks the new commit even when an older push has an open PR", async () => {
  const repo = repository();
  try {
    repo.diverge("release");
    const pushedBefore = repo.git("rev-parse", "HEAD~1").trim();
    const state = (acceptedHead: string | null) =>
      readPublicationState(repo.storage, repo.shell, "env", "release", acceptedHead);
    const head = repo.git("rev-parse", "HEAD").trim();
    // GitHub still reports the older pushed commit as the PR's head.
    expect((await state(null)).state).toBe("conflict");
    expect(await state(pushedBefore)).toEqual({
      state: "conflict",
      branch: "work",
      head,
      remoteHead: pushedBefore,
    });
    expect(repo.git("rev-parse", "HEAD").trim()).toBe(head);
    expect(repo.git("ls-files", "-u")).toBe("");
    repo.git("merge", "--no-edit", "-X", "ours", "release");
    const merged = repo.git("rev-parse", "HEAD").trim();
    await expect(state(pushedBefore)).rejects.toThrow("without pushing");
    repo.git("push", "-q", "origin", "work");
    expect(await state(null)).toEqual({
      state: "pushed",
      branch: "work",
      head: merged,
      remoteHead: merged,
    });
    expect((await state(merged)).state).toBe("pushed");
  } finally {
    repo.cleanup();
  }
});

test("a target a pull request may name with + or @ is checked, not refused", async () => {
  const repo = repository();
  try {
    repo.diverge("release/1+hotfix@stable");
    const result = await readPublicationState(
      repo.storage,
      repo.shell,
      "env",
      "release/1+hotfix@stable",
      null,
    );
    expect(result.state).toBe("conflict");
    await expect(
      readPublicationState(repo.storage, repo.shell, "env", "release..bad", null),
    ).rejects.toThrow("valid base");
    await expect(
      readPublicationState(repo.storage, repo.shell, "env", "work", null),
    ).rejects.toThrow("valid base");
  } finally {
    repo.cleanup();
  }
});

test("Git failures reach the pipeline as a fixed message without Git's output", async () => {
  const repo = repository();
  try {
    repo.commit("common");
    const shell: Pick<GraphEnvironmentShell, "git" | "remoteGit"> = {
      git: repo.shell.git,
      remoteGit: async () => {
        throw new Error(
          `fatal: unable to access 'https://x-access-token:ghs_SECRET@github.com/acme/repo.git/'\n${repo.cwd}/.git denied`,
        );
      },
    };
    const error = await readPublicationState(repo.storage, shell, "env", "release", null).catch(
      (caught: unknown) => caught as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("Git could not read origin");
    expect((error as Error).message).not.toContain("ghs_SECRET");
    expect((error as Error).message).not.toContain(repo.cwd);
  } finally {
    repo.cleanup();
  }
});

test("a merge staged to the current side still reads as unfinished, and untracked files never count", async () => {
  const repo = repository();
  try {
    repo.diverge("release");
    repo.commit("tracked notes", "notes.md");
    writeFileSync(join(repo.cwd, "notes.md"), "edited before the conflict");
    writeFileSync(join(repo.cwd, "settings.local.json"), "{}");
    const read = () => readLocalResolutionState(repo.storage, repo.shell, "env");
    const baseline = await read();
    expect(baseline).toEqual({
      operation: null,
      unmergedPaths: 0,
      trackedChanges: trackedChangesDigest(["notes.md"]),
    });

    expect(() => repo.git("merge", "--no-edit", "origin/release")).toThrow();
    let state = await read();
    expect(state.operation).toBe("merge");
    expect(state.unmergedPaths).toBe(1);

    // Resolve entirely to the current side: nothing differs from HEAD, but
    // MERGE_HEAD remains until the merge is committed.
    repo.git("checkout", "--ours", "file");
    repo.git("add", "file");
    expect(repo.git("status", "--porcelain=v1", "--untracked-files=no")).toBe(" M notes.md\n");
    state = await read();
    expect(state).toEqual({ ...baseline, operation: "merge" });

    repo.git("commit", "--no-edit", "-q");
    expect(await read()).toEqual(baseline);
    expect(readFileSync(join(repo.cwd, "settings.local.json"), "utf8")).toBe("{}");

    // A resolution edit left uncommitted changes the tracked set.
    writeFileSync(join(repo.cwd, "file"), "half-resolved");
    expect((await read()).trackedChanges).not.toBe(baseline.trackedChanges);
  } finally {
    repo.cleanup();
  }
});
