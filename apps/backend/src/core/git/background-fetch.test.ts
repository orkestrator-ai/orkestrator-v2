import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGitFetchScheduler } from "../diff-stats-tracking.js";
import { ProjectGitService } from "../project-git-service.js";
import { createProject, StorageService } from "../storage/service.js";
import {
  backgroundFetchArgs,
  backgroundFetchRefspec,
  NO_TAGS,
  NO_WRITE_FETCH_HEAD,
} from "./background-fetch.js";

/**
 * Background freshness fetches against real Git and a local bare remote: the
 * remote-tracking ref they exist to refresh moves, and the `FETCH_HEAD` the
 * user or agent last produced in that checkout does not.
 */

let root: string;
let remote: string;
let publisher: string;
let checkout: string;
let savedEnv: NodeJS.ProcessEnv;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(
    ["git", "-c", "user.email=a@b", "-c", "user.name=a", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

/** Commits `file` on the remote's `branch` and returns the new tip. */
async function publish(file: string, branch = "main"): Promise<string> {
  await git(publisher, "checkout", "-q", "-B", branch);
  await fs.writeFile(path.join(publisher, file), `${file}\n`);
  await git(publisher, "add", file);
  await git(publisher, "commit", "-q", "-m", file);
  await git(publisher, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  return git(publisher, "rev-parse", "HEAD");
}

/** The FETCH_HEAD file of the worktree at `cwd` (it is per worktree). */
async function fetchHead(cwd: string): Promise<string> {
  const file = await git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD");
  return fs.readFile(file, "utf8");
}

/**
 * The remote, its publisher and a checkout under `base`: two dozen Git spawns,
 * so the file builds them once and each test copies them.
 */
async function buildRepositories(base: string): Promise<void> {
  remote = path.join(base, "remote.git");
  publisher = path.join(base, "publisher");
  checkout = path.join(base, "checkout");
  await git(base, "init", "-q", "--bare", "-b", "main", remote);
  await git(base, "init", "-q", "-b", "main", publisher);
  // Detached maintenance could change the object directory during a copy.
  await git(publisher, "config", "maintenance.auto", "false");
  await git(publisher, "remote", "add", "origin", remote);
  await publish("base.txt");
  await publish("side.txt", "side");
  await git(base, "clone", "-q", "-c", "maintenance.auto=false", remote, checkout);

  // What the person in the checkout last fetched by hand.
  await git(checkout, "fetch", "-q", "origin", "side");
}

/** Copies the template to `root` and points both clones at the copied remote. */
async function copyRepositories(template: string): Promise<void> {
  await fs.cp(template, root, { recursive: true });
  remote = path.join(root, "remote.git");
  publisher = path.join(root, "publisher");
  checkout = path.join(root, "checkout");
  for (const clone of [publisher, checkout]) {
    const config = path.join(clone, ".git", "config");
    const contents = await fs.readFile(config, "utf8");
    expect(contents).toContain(template);
    await fs.writeFile(config, contents.replaceAll(template, root));
  }
}

describe("backgroundFetchArgs", () => {
  test("names one remote-tracking ref, skips tags and suppresses FETCH_HEAD", () => {
    expect(backgroundFetchArgs("feature/x")).toEqual([
      NO_TAGS,
      NO_WRITE_FETCH_HEAD,
      "origin",
      "+refs/heads/feature/x:refs/remotes/origin/feature/x",
    ]);
    expect(NO_WRITE_FETCH_HEAD).toBe("--no-write-fetch-head");
    expect(NO_TAGS).toBe("--no-tags");
  });

  // A recorded creation commit has no branch to track; only its objects are needed.
  test("fetches a full commit SHA by name, without a destination", () => {
    const sha1 = "a".repeat(40);
    const sha256 = "B".repeat(64);
    expect(backgroundFetchArgs(sha1)).toEqual([NO_TAGS, NO_WRITE_FETCH_HEAD, "origin", sha1]);
    expect(backgroundFetchRefspec(sha256)).toBe(sha256);
    // An abbreviated SHA is indistinguishable from a branch name.
    expect(backgroundFetchRefspec("abc1234")).toBe(
      "+refs/heads/abc1234:refs/remotes/origin/abc1234",
    );
  });
});

describe("background fetches leave FETCH_HEAD alone", () => {
  let template: string;

  /** Isolates Git from the developer's configuration; the code under test spawns it with process.env. */
  function isolateGit(): void {
    savedEnv = { ...process.env };
    process.env.GIT_CONFIG_GLOBAL = path.join(template, "gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_TERMINAL_PROMPT = "0";
  }

  function restoreGit(): void {
    for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT"]) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  }

  beforeAll(async () => {
    template = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ork-fetch-template-")));
    await fs.writeFile(path.join(template, "gitconfig"), "");
    isolateGit();
    try {
      await buildRepositories(template);
    } finally {
      restoreGit();
    }
  });

  afterAll(async () => {
    await fs.rm(template, { recursive: true, force: true });
  });

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ork-background-fetch-")));
    isolateGit();
    await copyRepositories(template);
    expect(await fetchHead(checkout)).toContain("'side'");
  });

  afterEach(async () => {
    restoreGit();
    await fs.rm(root, { recursive: true, force: true });
  });

  test("the worktree fetch scheduler moves origin/<ref> in a linked worktree", async () => {
    const worktree = path.join(root, "worktree");
    await git(checkout, "worktree", "add", "-q", "-b", "work", worktree, "origin/main");
    await git(worktree, "fetch", "-q", "origin", "side");
    const before = await fetchHead(worktree);
    const checkoutBefore = await fetchHead(checkout);
    const tip = await publish("upstream.txt");

    const scheduler = createGitFetchScheduler();
    try {
      await scheduler.ensureFetched(worktree, "main");
    } finally {
      scheduler.forget(worktree);
    }

    expect(await git(worktree, "rev-parse", "refs/remotes/origin/main")).toBe(tip);
    expect(await fetchHead(worktree)).toBe(before);
    expect(await fetchHead(checkout)).toBe(checkoutBefore);
  });

  // A single-branch clone or a narrowed refspec does not cover the target, so
  // only an explicit refspec makes the fetch update what the diff reads.
  test("the scheduler updates origin/<ref> even when the configured refspec omits it", async () => {
    await git(
      checkout,
      "config",
      "remote.origin.fetch",
      "+refs/heads/side:refs/remotes/origin/side",
    );
    const before = await fetchHead(checkout);
    const tip = await publish("narrowed.txt");

    const scheduler = createGitFetchScheduler();
    try {
      await scheduler.ensureFetched(checkout, "main");
    } finally {
      scheduler.forget(checkout);
    }

    expect(await git(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(tip);
    expect(await fetchHead(checkout)).toBe(before);
  });

  // Network-bytes 1006: without `--no-tags` this refspec form follows every
  // tag pointing into the fetched history (checked against git 2.56).
  test("a background fetch moves origin/<ref> and creates no tag refs", async () => {
    await git(publisher, "tag", "v-light");
    await git(publisher, "tag", "-a", "v-annotated", "-m", "annotated");
    const tip = await publish("tagged.txt");
    await git(publisher, "tag", "v-tip");
    await git(publisher, "push", "-q", "origin", "--tags");

    const scheduler = createGitFetchScheduler();
    try {
      await scheduler.ensureFetched(checkout, "main");
    } finally {
      scheduler.forget(checkout);
    }

    expect(await git(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(tip);
    expect(await git(checkout, "tag", "-l")).toBe("");

    // The base-branch fetch for a launch skips tags the same way; a fetch
    // the user asks for (plain `git fetch`) still brings them.
    const storage = new StorageService(path.join(root, "data"));
    await storage.init();
    try {
      const project = await storage.addProject(createProject(remote, checkout));
      const next = await publish("tagged-again.txt");
      await git(publisher, "tag", "v-next");
      await git(publisher, "push", "-q", "origin", "--tags");
      expect(await new ProjectGitService(storage).baseBranchTip(project.id, "main")).toMatchObject({
        commit: next,
        fetched: true,
      });
      expect(await git(checkout, "tag", "-l")).toBe("");
    } finally {
      storage.close();
    }
    await git(checkout, "fetch", "-q", "origin");
    expect((await git(checkout, "tag", "-l")).split("\n")).toContain("v-next");
  });

  test("the scheduler fetches a missing creation commit without touching FETCH_HEAD", async () => {
    const tip = await publish("creation.txt");
    const before = await fetchHead(checkout);
    expect(
      Bun.spawnSync(["git", "cat-file", "-e", `${tip}^{commit}`], { cwd: checkout }).exitCode,
    ).not.toBe(0);

    const scheduler = createGitFetchScheduler();
    try {
      await scheduler.ensureFetched(checkout, tip);
    } finally {
      scheduler.forget(checkout);
    }

    expect(await git(checkout, "rev-parse", "--verify", `${tip}^{commit}`)).toBe(tip);
    expect(await fetchHead(checkout)).toBe(before);
  });

  test("forced background refreshes of the project checkout preserve FETCH_HEAD", async () => {
    const storage = new StorageService(path.join(root, "data"));
    await storage.init();
    try {
      const project = await storage.addProject(createProject(remote, checkout));
      const service = new ProjectGitService(storage);
      const before = await fetchHead(checkout);

      const fetchedTip = await publish("refresh.txt");
      const refreshed = await service.fetch(project.id, true);
      expect(refreshed.lastError).toBeNull();
      expect(await git(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(fetchedTip);
      expect(await fetchHead(checkout)).toBe(before);

      const baseTip = await publish("launch.txt");
      expect(await service.baseBranchTip(project.id, "main")).toMatchObject({
        commit: baseTip,
        ref: "origin/main",
        fetched: true,
      });
      expect(await fetchHead(checkout)).toBe(before);
    } finally {
      storage.close();
    }
  });

  test("project refresh fetches and prunes each eligible remote without an upstream", async () => {
    const backup = path.join(root, "backup.git");
    await git(root, "clone", "-q", "--bare", remote, backup);
    await git(checkout, "remote", "add", "Backup.remote", backup);
    await git(checkout, "remote", "add", "skip-modern", path.join(root, "missing-modern.git"));
    await git(checkout, "remote", "add", "skip-legacy", path.join(root, "missing-legacy.git"));
    await git(checkout, "config", "remote.skip-modern.skipFetchAll", "true");
    await git(checkout, "config", "remote.skip-legacy.skipDefaultUpdate", "true");
    await git(checkout, "config", "remote.Backup.remote.skipFetchAll", "true");
    await git(checkout, "config", "remote.Backup.remote.skipDefaultUpdate", "false");
    await git(checkout, "config", "fetch.all", "true");
    await git(checkout, "branch", "--unset-upstream");
    await git(checkout, "update-ref", "refs/remotes/Backup.remote/deleted", "HEAD");
    const before = await fetchHead(checkout);
    const tip = await publish("multiple-remotes.txt");
    await git(publisher, "push", "-q", backup, "main");

    const storage = new StorageService(path.join(root, "data"));
    await storage.init();
    try {
      const project = await storage.addProject(createProject(remote, checkout));
      const status = await new ProjectGitService(storage).fetch(project.id);
      expect(status).toMatchObject({ upstream: null, remoteState: "fresh", lastError: null });
      expect(await git(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(tip);
      expect(await git(checkout, "rev-parse", "refs/remotes/Backup.remote/main")).toBe(tip);
      expect(await git(checkout, "for-each-ref", "refs/remotes/Backup.remote/deleted")).toBe("");
      expect(await fetchHead(checkout)).toBe(before);
    } finally {
      storage.close();
    }
  });

  test.each([40, 64])("launch resolves a branch with a %i-character hex name", async (length) => {
    const branch = "a".repeat(length);
    const oldTip = await publish("old-hex-branch.txt", branch);
    await git(checkout, "fetch", "-q", "--no-write-fetch-head", "origin", `refs/heads/${branch}`);
    expect(await git(checkout, "rev-parse", `refs/remotes/origin/${branch}`)).toBe(oldTip);
    const before = await fetchHead(checkout);
    const tip = await publish("new-hex-branch.txt", branch);

    const storage = new StorageService(path.join(root, "data"));
    await storage.init();
    try {
      const project = await storage.addProject(createProject(remote, checkout));
      expect(await new ProjectGitService(storage).baseBranchTip(project.id, branch)).toMatchObject({
        commit: tip,
        ref: `origin/${branch}`,
        fetched: true,
      });
      expect(await fetchHead(checkout)).toBe(before);
    } finally {
      storage.close();
    }
  });

  test("an explicit project Fetch writes FETCH_HEAD even during a background refresh", async () => {
    const storage = new StorageService(path.join(root, "data"));
    await storage.init();
    try {
      const project = await storage.addProject(createProject(remote, checkout));
      const service = new ProjectGitService(storage);
      const before = await fetchHead(checkout);
      const tip = await publish("manual-fetch.txt");

      const [background, manual] = await Promise.all([
        service.fetch(project.id),
        service.fetch(project.id, true, "manual"),
      ]);

      expect(background).toMatchObject({ upstreamCommit: tip, lastError: null });
      expect(manual).toMatchObject({ upstreamCommit: tip, lastError: null });
      const after = await fetchHead(checkout);
      expect(after).not.toBe(before);
      expect(after).toContain(`${tip}\t\tbranch 'main'`);
    } finally {
      storage.close();
    }
  });
});
