import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "../shell.js";
import { describeGitLock, findGitLockFailure } from "./lock-failure.js";

const created = Date.parse("2026-12-22T12:47:35Z");

async function writeOldFile(file: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "");
  await fs.utimes(file, created / 1000, created / 1000);
}

describe("describeGitLock", () => {
  let root: string;
  let lock: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-lock-text-"));
    lock = path.join(root, "index.lock");
    await writeOldFile(lock);
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  test("names an old lock, since when it exists, and what to do; it stays in place", async () => {
    const message = await describeGitLock(lock, created + 28 * 3_600_000);
    expect(message).toContain("left since 2026-12-22 12:47 UTC");
    expect(message).toContain(lock);
    // The same text answers a failed update and a failed branch switch.
    expect(message).toContain("delete the file and try again");
    expect(message).not.toContain("sync");
    expect((await fs.stat(lock)).isFile()).toBe(true);
  });

  test("does not suggest deleting a lock a live process may own", async () => {
    const message = await describeGitLock(lock, created + 9 * 60_000);
    expect(message).toContain("Another Git process is using this checkout");
    expect(message).not.toContain("delete");
  });

  test("says that a released lock is gone", async () => {
    await fs.unlink(lock);
    const message = await describeGitLock(lock);
    expect(message).toContain("is gone now");
    expect(message).not.toContain("delete");
  });
});

describe("findGitLockFailure", () => {
  let root: string;
  let checkout: string;
  let linked: string;
  const git = (args: string[], cwd = checkout) => runCommand("git", args, { cwd });
  const refusal = (lock: string, prefix = "fatal: ") =>
    new Error(
      `${prefix}Unable to create '${lock}': File exists.\n\nAnother git process seems to be running`,
    );
  const failureOf = (args: string[], cwd: string) =>
    git(args, cwd).then(
      () => null,
      (error: unknown) => error,
    );

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ork-lock-failure-")));
    checkout = path.join(root, "checkout");
    linked = path.join(root, "linked");
    await fs.mkdir(checkout);
    await git(["init", "-q", "-b", "main"]);
    await git([
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=Test",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    await git(["worktree", "add", "-q", "-b", "linked", linked]);
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  test("finds the index lock that refused Git, in a checkout and in a linked worktree", async () => {
    for (const [cwd, lock] of [
      [checkout, path.join(checkout, ".git", "index.lock")],
      [linked, path.join(checkout, ".git", "worktrees", "linked", "index.lock")],
    ] as const) {
      await writeOldFile(lock);
      const error = await failureOf(["read-tree", "HEAD"], cwd);
      expect((error as Error).message).toContain("index.lock': File exists");
      expect(await findGitLockFailure(error, cwd)).toBe(lock);
    }
  });

  test("finds a ref lock named behind Git's own explanation", async () => {
    const lock = path.join(checkout, ".git", "HEAD.lock");
    await writeOldFile(lock);
    const error = await failureOf(["switch", "-q", "-c", "other"], checkout);
    expect((error as Error).message).toContain("cannot lock ref 'HEAD'");
    expect(await findGitLockFailure(error, checkout)).toBe(lock);
    const shared = path.join(checkout, ".git", "refs", "heads", "main.lock");
    await writeOldFile(shared);
    expect(
      await findGitLockFailure(
        refusal(shared, "error: cannot lock ref 'refs/heads/main': "),
        linked,
      ),
    ).toBe(shared);
  });

  test("never vouches for a path a remote can name", async () => {
    const lock = path.join(checkout, ".git", "index.lock");
    await writeOldFile(lock);
    expect(await findGitLockFailure(refusal(lock, "remote: fatal: "), checkout)).toBeNull();
    expect(await findGitLockFailure(refusal(lock, ""), checkout)).toBeNull();

    // An SSH server's own output reaches stderr with no prefix.
    const dependency = path.join(checkout, "poetry.lock");
    await writeOldFile(dependency);
    const unknown = path.join(checkout, ".git", "notes.lock");
    await writeOldFile(unknown);
    for (const named of [
      dependency,
      "poetry.lock",
      ".git/refs/../../poetry.lock",
      unknown,
      path.relative(process.cwd(), dependency),
      // Another worktree's lock does not block this one.
      path.join(checkout, ".git", "worktrees", "linked", "index.lock"),
    ]) {
      expect(await findGitLockFailure(refusal(named), checkout)).toBeNull();
    }
    // One such line does not hide Git's own.
    expect(
      await findGitLockFailure(
        new Error(`${refusal(dependency).message}\n${refusal(".git/index.lock").message}`),
        checkout,
      ),
    ).toBe(lock);

    await fs.unlink(lock);
    await fs.symlink(dependency, lock);
    expect(await findGitLockFailure(refusal(lock), checkout)).toBeNull();
  });

  test("leaves a released lock and any other failure to Git's own message", async () => {
    const lock = path.join(checkout, ".git", "index.lock");
    expect(await findGitLockFailure(refusal(lock), checkout)).toBeNull();
    await writeOldFile(lock);
    expect(
      await findGitLockFailure(new Error("fatal: Not possible to fast-forward"), checkout),
    ).toBeNull();
  });
});
