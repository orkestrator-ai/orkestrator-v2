import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync, promises as fs, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { projectMoveLockReason } from "../environments/project-move-guard.js";
import {
  fakeClock,
  fakeLsof,
  restorePlatform,
} from "../environments/project-move-lsof-test-support.js";
import { readerWait } from "../environments/project-move-readers.js";
import * as shell from "../shell.js";
import { runCommand } from "../shell.js";
import {
  moveProjectFiles,
  recoverProjectMoveFiles,
  type ProjectMoveRecord,
} from "./project-move-files.js";
import {
  canHoldPrune,
  startHeldPrune,
  startReader,
} from "./project-move-held-prune-test-support.js";

const roots: string[] = [];
const processes: Bun.Subprocess[] = [];

const { limitMs } = readerWait;

afterEach(async () => {
  mock.restore();
  restorePlatform();
  readerWait.limitMs = limitMs;
  for (const child of processes.splice(0)) {
    child.kill();
    await child.exited;
  }
  for (const root of roots.splice(0)) {
    await fs.chmod(root, 0o755).catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true });
  }
});

const projectId = "project-1";
const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];

async function exists(file: string) {
  return fs.lstat(file).then(
    () => true,
    () => false,
  );
}

async function commonDir(tree: string) {
  const { stdout } = await runCommand("git", ["-C", tree, "rev-parse", "--git-common-dir"]);
  return fs.realpath(path.resolve(tree, stdout.trim()));
}

/** The record of the worktree, which has another name after each move. The former is reserved. */
function recordOf(root: string, tree: string) {
  const records = path.join(root, ".git", "worktrees");
  const base = path.basename(tree);
  const names = existsSync(records) ? readdirSync(records) : [];
  const moved = names.find(
    (name) => name !== base && name.replace(/-moved-[0-9a-f]{8}$/, "") === base,
  );
  return path.join(records, moved ?? base);
}
const lockOf = (root: string, tree: string) => path.join(recordOf(root, tree), "locked");

async function addWorktree(from: string, tree: string, branch = path.basename(tree)) {
  await runCommand("git", ["-C", from, "worktree", "add", "-q", "-b", branch, tree]);
  return tree;
}

/** Stages a new file in the worktree: Git keeps that in the worktree's record only. */
async function stage(tree: string, content: string) {
  await fs.writeFile(path.join(tree, "staged.txt"), content);
  await runCommand("git", ["-C", tree, "add", "staged.txt"]);
}

async function stagedContent(tree: string) {
  return (await runCommand("git", ["-C", tree, "show", ":staged.txt"])).stdout;
}

/** The worktree works, and Git has the file that {@link stage} staged in it. */
async function expectIntact(root: string, tree: string, content: string) {
  expect(await commonDir(tree)).toBe(path.join(root, ".git"));
  await runCommand("git", ["-C", tree, "status", "--porcelain"]);
  expect(await stagedContent(tree)).toBe(content);
}

/**
 * A prune that has decided to delete these records and is suspended before it does. It
 * was started in a linked worktree, so it deletes them by their absolute path.
 */
function suspendDeletion(cwd: string, records: string[]) {
  const child = Bun.spawn(["sh", "-c", 'read -r go && rm -rf "$@"', "prune", ...records], {
    cwd,
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  processes.push(child);
  return async () => {
    child.stdin.write("go\n");
    child.stdin.end();
    expect(await child.exited).toBe(0);
  };
}

/** A repository with one linked worktree outside it, and an empty destination parent. */
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "ork-project-move-")));
  roots.push(root);
  const from = path.join(root, "app");
  await runCommand("git", ["init", "-q", "-b", "main", from]);
  await fs.writeFile(path.join(from, "README.md"), "fixture");
  await runCommand("git", ["-C", from, "add", "."]);
  await runCommand("git", ["-C", from, ...identity, "commit", "-qm", "init"]);
  const tree = await addWorktree(from, path.join(root, "trees", "feature"));
  const parent = path.join(root, "parent");
  await fs.mkdir(parent);
  const records: ProjectMoveRecord[] = [];
  const journal = async (record: ProjectMoveRecord | null) => {
    if (record) records.push(structuredClone(record));
  };
  return { root, from, tree, to: path.join(parent, "moved"), parent, records, journal };
}

test("rollback leaves a destination replaced during verification untouched", async () => {
  const { from, to, tree, journal } = await fixture();
  let replacement = "";
  await expect(
    moveProjectFiles(from, to, async () => undefined, {
      projectId,
      forceCopy: true,
      journal,
      afterBackup: async () => {
        // Another process swaps in its own folder at the destination.
        replacement = `${to}-ours`;
        await fs.rename(to, replacement);
        await fs.mkdir(to);
        await fs.writeFile(path.join(to, "theirs.txt"), "keep me");
      },
    }),
  ).rejects.toThrow("Recovery needs attention");
  expect(await fs.readFile(path.join(to, "theirs.txt"), "utf8")).toBe("keep me");
  expect(await fs.readFile(path.join(from, "README.md"), "utf8")).toBe("fixture");
  expect(await commonDir(tree)).toBe(path.join(from, ".git"));
});

test("losing the destination still restores the original from its backup", async () => {
  const { root, from, to, tree, journal } = await fixture();
  const lost = path.join(root, "unmounted");
  await expect(
    moveProjectFiles(
      from,
      to,
      async () => {
        // The destination disk disappears before publication.
        await fs.rename(to, lost);
        throw new Error("destination disk went away");
      },
      { projectId, forceCopy: true, journal },
    ),
  ).rejects.toThrow("destination disk went away");
  expect(await fs.readFile(path.join(from, "README.md"), "utf8")).toBe("fixture");
  expect(await commonDir(tree)).toBe(path.join(from, ".git"));
  const leftovers = (await fs.readdir(root)).filter((name) => name.startsWith(".ork-original-"));
  expect(leftovers).toEqual([]);
});

test("a write through a handle opened before the move keeps the original", async () => {
  const { from, to, tree, journal } = await fixture();
  const handle = await fs.open(path.join(from, "README.md"), "r+");
  let backup = "";
  try {
    const warning = await moveProjectFiles(
      from,
      to,
      async () => {
        // The handle follows the original into its backup folder.
        await handle.write("late", 0);
      },
      {
        projectId,
        forceCopy: true,
        journal,
        afterBackup: async (folder) => {
          backup = folder;
        },
      },
    );
    expect(warning).toContain("changed after they were copied");
    expect(await fs.readFile(path.join(backup, "checkout", "README.md"), "utf8")).toBe("lateure");
    expect(await fs.readFile(path.join(to, "README.md"), "utf8")).toBe("fixture");
    // The kept original is complete, and Git can delete it and its worktrees again.
    const kept = path.join(backup, "checkout");
    expect(await exists(path.join(recordOf(kept, tree), "HEAD"))).toBe(true);
    expect(await exists(lockOf(kept, tree))).toBe(false);
    expect(await exists(from)).toBe(false);
  } finally {
    await handle.close();
  }
});

test("an unchanged original is removed after a verified copy", async () => {
  const { root, from, to, journal } = await fixture();
  expect(
    await moveProjectFiles(from, to, async () => undefined, {
      projectId,
      forceCopy: true,
      journal,
    }),
  ).toBe(undefined);
  expect(await exists(from)).toBe(false);
  expect((await fs.readdir(root)).filter((name) => name.startsWith(".ork-"))).toEqual([]);
});

/** Starts a move whose publication never finishes: the process "stops" there. */
async function stopAtPublication(state: Awaited<ReturnType<typeof fixture>>, forceCopy: boolean) {
  let reached!: () => void;
  const published = new Promise<void>((resolve) => (reached = resolve));
  void moveProjectFiles(
    state.from,
    state.to,
    () => {
      reached();
      return new Promise<void>(() => undefined);
    },
    { projectId, forceCopy, journal: state.journal },
  );
  await published;
  return state.records.at(-1)!;
}

for (const forceCopy of [false, true]) {
  test(`startup recovery restores an uncommitted ${forceCopy ? "copy" : "rename"}`, async () => {
    const state = await fixture();
    const { from, to, tree, root } = state;
    const record = await stopAtPublication(state, forceCopy);
    // What is left there is no repository, and keeps the place for a rollback.
    expect((await fs.readdir(from)).concat(await fs.readdir(path.join(from, ".git")))).toEqual([
      ".git",
      "worktrees",
    ]);
    expect(await commonDir(tree)).toBe(path.join(to, ".git"));
    expect(await recoverProjectMoveFiles(record, false)).toEqual([]);
    expect(await fs.readFile(path.join(from, "README.md"), "utf8")).toBe("fixture");
    expect(await commonDir(tree)).toBe(path.join(from, ".git"));
    expect(await exists(to)).toBe(false);
    const parents = [...(await fs.readdir(root)), ...(await fs.readdir(path.dirname(to)))];
    expect(parents.filter((name) => name.startsWith(".ork-"))).toEqual([]);
  });
}

test("startup recovery keeps a committed copy and reports the retained original", async () => {
  const state = await fixture();
  const { from, to, tree } = state;
  const record = await stopAtPublication(state, true);
  const notes = await recoverProjectMoveFiles(record, true);
  expect(notes[0]).toContain("the original was kept");
  expect(await fs.readFile(path.join(to, "README.md"), "utf8")).toBe("fixture");
  expect(await commonDir(tree)).toBe(path.join(to, ".git"));
  expect(await exists(from)).toBe(false);
});

const gitVersion = Bun.spawnSync(["git", "version"]).stdout.toString();
const [major = 0, minor = 0] = (gitVersion.match(/\d+/g) ?? []).map(Number);
/** An older Git ignores `worktree.useRelativePaths`, and would test absolute links twice. */
const hasRelativeLinks = major > 2 || (major === 2 && minor >= 48);

async function useRelativeLinks(from: string, tree: string) {
  await runCommand("git", ["-C", from, "config", "worktree.useRelativePaths", "true"]);
  await runCommand("git", ["-C", from, "worktree", "repair", tree]);
  const gitdir = await fs.readFile(path.join(recordOf(from, tree), "gitdir"), "utf8");
  const backlink = (await fs.readFile(path.join(tree, ".git"), "utf8")).replace("gitdir: ", "");
  expect([gitdir, backlink].map((link) => path.isAbsolute(link))).toEqual([false, false]);
}

/**
 * A `git worktree prune` beside a project move, at the moments that matter: around the
 * steps that move the checkout, and while `git worktree repair` has emptied a worktree's
 * `gitdir` file, before it writes the path.
 *
 * A real prune runs wherever Git can start one, and has to succeed there. One that was
 * started earlier can be anywhere in its work, also suspended until the move is over.
 * That one is followed by Git's own rule (`should_prune_worktree`): it finds a record
 * dead by its absolute path, and then deletes it, whatever has happened since, by a path
 * relative to its working directory (`delete_git_dir`), or by the absolute path when it
 * was started in a linked worktree.
 */
function pruneBesideMove({ from, to, tree }: Awaited<ReturnType<typeof fixture>>) {
  const run = shell.runCommand;
  const rename = fs.rename.bind(fs);
  const record = recordOf(from, tree);
  const counts = { prunes: 0, repairs: 0 };
  let foundDead = false;
  const suspended = Bun.spawn(
    ["sh", "-c", `read -r go && rm -rf .git/worktrees/${path.basename(tree)}`],
    { cwd: from, stdin: "pipe", stdout: "ignore", stderr: "ignore" },
  );
  processes.push(suspended);

  const judge = async () => {
    if (foundDead) return;
    if (!(await exists(record))) foundDead = true;
    else if (!(await exists(path.join(record, "locked")))) {
      const link = await fs.readFile(path.join(record, "gitdir"), "utf8").catch(() => "");
      foundDead = !link.trim() || !(await exists(path.resolve(record, link.trim())));
    }
  };
  const prune = async () => {
    const link = (await fs.readFile(path.join(tree, ".git"), "utf8")).replace("gitdir: ", "");
    const linked = path.resolve(tree, link.trim());
    const repository = (git: string) =>
      ["HEAD", "objects", "refs"].map((name) => path.join(git, name));
    for (const [folder, needed] of [
      [from, repository(path.join(from, ".git"))],
      [to, repository(path.join(to, ".git"))],
      [
        tree,
        [
          path.join(linked, "HEAD"),
          path.join(linked, "commondir"),
          ...repository(path.resolve(linked, "..", "..")),
        ],
      ],
    ] as const) {
      // Git opens a repository only with all of these (`is_git_directory`), and the move
      // takes them one by one.
      if ((await Promise.all(needed.map(exists))).includes(false)) continue;
      for (const expire of ["now", "3.months.ago"])
        await run("git", ["-C", folder, "worktree", "prune", "--expire", expire]);
      counts.prunes += 1;
    }
  };
  spyOn(fs, "rename").mockImplementation(async (source, target) => {
    const step = target === to || target === from || path.basename(String(source)) === "HEAD";
    if (step) await prune();
    await judge();
    await rename(source, target);
    await judge();
    if (step) await prune();
  });
  spyOn(shell, "runCommand").mockImplementation(async (name, args = [], options) => {
    if (args.includes("repair")) {
      const gitdir = path.join(recordOf(args[1]!, tree), "gitdir");
      const written = await fs.readFile(gitdir, "utf8");
      await fs.writeFile(gitdir, "");
      await judge();
      await prune();
      await fs.writeFile(gitdir, written);
      counts.repairs += 1;
    }
    return run(name, args, options);
  });
  /** Lets the suspended prunes go on, now that the move is over. */
  const finish = async () => {
    await judge();
    mock.restore();
    expect(counts.prunes).toBeGreaterThan(0);
    expect(counts.repairs).toBeGreaterThan(0);
    if (foundDead) {
      suspended.stdin.write("go\n");
      await fs.rm(record, { recursive: true, force: true });
    }
    suspended.stdin.end();
    await suspended.exited;
    return foundDead;
  };
  return { prune, finish };
}

/** The worktree works, Git knows it, also after another prune, and it has the given lock. */
async function expectRegistered(root: string, tree: string, lock: string | null = null) {
  await runCommand("git", ["-C", root, "worktree", "prune", "--expire", "now"]);
  expect(await commonDir(tree)).toBe(path.join(root, ".git"));
  await runCommand("git", ["-C", tree, "status", "--porcelain"]);
  const { stdout } = await runCommand("git", ["-C", root, "worktree", "list", "--porcelain"]);
  const entry = stdout.split("\n\n").find((text) => text.startsWith(`worktree ${tree}\n`));
  expect(entry).toContain(`branch refs/heads/${path.basename(tree)}`);
  expect(entry?.match(/^locked ?(.*)$/m)?.[1] ?? null).toBe(lock);
  expect(await exists(path.join(root, ".git", "orkestrator-move-lock"))).toBe(false);
}

/** Starts a move and leaves it hanging at the first rename that `at` accepts. */
async function stopAtRename(
  begin: () => Promise<unknown>,
  at: (source: string, target: string) => boolean,
) {
  const rename = fs.rename.bind(fs);
  let reached!: () => void;
  const stopped = new Promise<void>((resolve) => (reached = resolve));
  spyOn(fs, "rename").mockImplementation((source, target) => {
    if (!at(String(source), String(target))) return rename(source, target);
    reached();
    return new Promise<void>(() => undefined);
  });
  void begin();
  await stopped;
  mock.restore();
}

for (const forceCopy of [false, true]) {
  const route = forceCopy ? "copy" : "rename";
  for (const outcome of ["finished", "rolled back"]) {
    for (const links of ["absolute", "relative"]) {
      test.skipIf(links === "relative" && !hasRelativeLinks)(
        `prunes beside a ${route} that is ${outcome} keep a worktree with ${links} links`,
        async () => {
          const state = await fixture();
          // `to` is a level deeper than `from`, so no relative link still works by chance.
          const { from, to, tree, journal } = state;
          if (links === "relative") await useRelativeLinks(from, tree);
          await stage(tree, "before the move");
          const { prune, finish } = pruneBesideMove(state);
          const moving = moveProjectFiles(
            from,
            to,
            async () => {
              await prune();
              if (outcome === "rolled back") throw new Error("publication refused");
            },
            { projectId, forceCopy, journal },
          );
          if (outcome === "finished") expect(await moving).toBe(undefined);
          else await expect(moving).rejects.toThrow(/publication refused$/);
          // After a rollback the record is at its old place, where such a prune would hit it.
          expect(await finish()).toBe(outcome === "finished");
          await expectRegistered(outcome === "finished" ? to : from, tree);
          expect(await stagedContent(tree)).toBe("before the move");
          expect(await exists(outcome === "finished" ? from : to)).toBe(false);
        },
        30_000,
      );
    }
  }

  for (const outcome of ["finished", "rolled back", "recovered"]) {
    test(`a ${route} that is ${outcome} keeps each worktree with its staged files and lock`, async () => {
      const { root, from, to, tree, journal, records } = await fixture();
      const trees = [tree];
      for (const name of ["docs", "ops", "bare-lock"])
        trees.push(await addWorktree(from, path.join(root, "trees", name)));
      for (const each of trees) await stage(each, `staged in ${path.basename(each)}`);
      // Of other owners: a person, another move of this project, and one without a reason.
      const foreign = projectMoveLockReason(projectId, "00000000-0000-4000-8000-000000000000");
      const locks = [null, "mine\n", `${foreign}\n`, ""];
      for (const [index, lock] of locks.entries())
        if (lock !== null) await fs.writeFile(lockOf(from, trees[index]!), lock);
      const seen: string[] = [];
      let reached!: () => void;
      const published = new Promise<void>((resolve) => (reached = resolve));
      const moving = moveProjectFiles(
        from,
        to,
        async () => {
          for (const each of trees) seen.push(await fs.readFile(lockOf(to, each), "utf8"));
          reached();
          if (outcome === "rolled back") throw new Error("publication refused");
          if (outcome === "recovered") await new Promise(() => undefined);
        },
        { projectId, forceCopy, journal },
      );
      if (outcome === "finished") expect(await moving).toBe(undefined);
      else if (outcome === "rolled back") await expect(moving).rejects.toThrow("refused");
      else {
        await published;
        expect(await recoverProjectMoveFiles(records.at(-1)!, false, journal)).toEqual([]);
      }
      const own = `${projectMoveLockReason(projectId, records[0]!.moveId!)}\n`;
      expect(seen).toEqual([own, ...(locks.slice(1) as string[])]);
      const home = outcome === "finished" ? to : from;
      for (const [index, each] of trees.entries()) {
        await expectRegistered(home, each, locks[index]?.trim() ?? null);
        expect(await stagedContent(each)).toBe(`staged in ${path.basename(each)}`);
        const lock = await fs.readFile(lockOf(home, each), "utf8").catch(() => null);
        expect(lock).toBe(locks[index]!);
      }
    }, 30_000);
  }

  test(`a crash during a ${route} leaves the worktree registered and unlocked`, async () => {
    const state = await fixture();
    const { from, to, tree, journal } = state;
    const record = await stopAtPublication(state, forceCopy);
    const lock = lockOf(to, tree);
    expect((await fs.readFile(lock, "utf8")).trim()).toBe(
      projectMoveLockReason(projectId, record.moveId!),
    );
    // Git was stopped while it wrote the record, and pruned before the next start.
    await fs.writeFile(path.join(path.dirname(lock), "gitdir"), "");
    await runCommand("git", ["-C", to, "worktree", "prune", "--expire", "now"]);
    expect(await exists(lock)).toBe(true);
    const { finish } = pruneBesideMove(state);
    await recoverProjectMoveFiles(record, false, journal);
    expect(await finish()).toBe(false);
    await expectRegistered(from, tree);
  });

  for (const [step, at] of [
    ["the first file", (source: string) => source.endsWith(path.join("app", ".git", "HEAD"))],
    [
      "a worktree's record",
      (source: string) =>
        source.endsWith(path.join("app", ".git", "worktrees", "feature", "index")),
    ],
    [
      "the files of the project",
      (source: string) => source.endsWith(path.join("app", "README.md")),
    ],
    [
      "the new checkout",
      (_: string, target: string) => target.endsWith(path.join("parent", "moved")),
    ],
  ] as const) {
    test(`a crash of a ${route} at ${step}, and another one while it is undone, lose nothing`, async () => {
      const { root, from, to, tree, parent, journal, records } = await fixture();
      await stage(tree, "before the move");
      await stopAtRename(
        () => moveProjectFiles(from, to, async () => undefined, { projectId, forceCopy, journal }),
        at,
      );
      const recover = () => recoverProjectMoveFiles(records.at(-1)!, false, journal);
      const undone = Promise.withResolvers<void>();
      await Promise.race([
        stopAtRename(
          () => recover().finally(() => undone.resolve()),
          (_, target) => target === path.join(from, "README.md"),
        ),
        // Nothing had been moved that far, so there was nothing to stop at.
        undone.promise,
      ]);
      mock.restore();
      expect(await recover()).toEqual([]);
      await expectRegistered(from, tree);
      expect(await stagedContent(tree)).toBe("before the move");
      expect(await fs.readFile(path.join(from, "README.md"), "utf8")).toBe("fixture");
      expect((await runCommand("git", ["-C", from, "status", "--porcelain"])).stdout).toBe("");
      expect(await fs.readdir(parent)).toEqual([]);
      expect((await fs.readdir(root)).sort()).toEqual(["app", "parent", "trees"]);
    });
  }

  for (const links of ["absolute", "relative"]) {
    test.skipIf(links === "relative" && !hasRelativeLinks)(
      `recovery of a committed ${route} keeps later work in a worktree with ${links} links`,
      async () => {
        const state = await fixture();
        const { from, to, tree } = state;
        if (links === "relative") await useRelativeLinks(from, tree);
        await stage(tree, "before the move");
        const record = await stopAtPublication(state, forceCopy);
        await stage(tree, "after the move");
        await recoverProjectMoveFiles(record, true);
        await expectRegistered(to, tree);
        expect(await stagedContent(tree)).toBe("after the move");
        expect(await exists(from)).toBe(false);
        if (forceCopy)
          expect(await exists(lockOf(path.join(record.backup!, "checkout"), tree))).toBe(false);
        // Nothing is left to do, and doing it again changes nothing.
        await recoverProjectMoveFiles(record, true);
        await expectRegistered(to, tree);
      },
    );
  }

  test(`a ${route} does not bring back what Git has removed from a worktree's record`, async () => {
    const { from, to, tree, journal } = await fixture();
    const files = ["index.lock", "MERGE_HEAD"];
    const { stdout: head } = await runCommand("git", ["-C", tree, "rev-parse", "HEAD"]);
    for (const file of files) await fs.writeFile(path.join(recordOf(from, tree), file), head);
    // Git finishes both in the background, at a time when the move is under way.
    const settle = async (root: string) => {
      for (const file of files) await fs.rm(path.join(recordOf(root, tree), file));
    };
    const moving = moveProjectFiles(
      from,
      to,
      async () => {
        if (!forceCopy) await settle(to);
        throw new Error("publication refused");
      },
      {
        projectId,
        forceCopy,
        journal,
        copy: async (source, target) => {
          await runCommand("cp", ["-Rp", source, target]);
          await settle(source);
        },
      },
    );
    await expect(moving).rejects.toThrow(forceCopy ? "verification failed" : "refused");
    for (const file of files)
      expect(await exists(path.join(recordOf(from, tree), file))).toBe(false);
    await stage(tree, "after the move");
    const { stdout } = await runCommand("git", ["-C", tree, "status"]);
    expect(stdout).not.toContain("merg");
    await expectRegistered(from, tree);
  });
}

test("a crash before the folder moved leaves no lock", async () => {
  const { from, to, tree, journal, records } = await fixture();
  await stopAtRename(
    () => moveProjectFiles(from, to, async () => undefined, { projectId, journal }),
    () => true,
  );
  expect(await exists(lockOf(from, tree))).toBe(true);
  await recoverProjectMoveFiles(records.at(-1)!, false, journal);
  await expectRegistered(from, tree);
});

test("a crash while a lock is set leaves only the lock of somebody else", async () => {
  const { root, from, to, tree, journal, records } = await fixture();
  const theirs = await addWorktree(from, path.join(root, "trees", "theirs"));
  await fs.writeFile(lockOf(from, theirs), "");
  const link = spyOn(fs, "link").mockImplementation(() => new Promise(() => undefined));
  void moveProjectFiles(from, to, async () => undefined, { projectId, journal });
  while (!link.mock.calls.length) await Bun.sleep(5);
  mock.restore();
  // Nobody ever sees a lock without its reason.
  expect(await exists(lockOf(from, tree))).toBe(false);
  await recoverProjectMoveFiles(records.at(-1)!, false, journal);
  await expectRegistered(from, tree);
  await expectRegistered(from, theirs, "");
  expect(await fs.readFile(lockOf(from, theirs), "utf8")).toBe("");
});

test("a disk without hard links has the same locks", async () => {
  const state = await fixture();
  spyOn(fs, "link").mockRejectedValue(Object.assign(new Error("no links"), { code: "ENOTSUP" }));
  const record = await stopAtPublication(state, false);
  expect(await fs.readFile(lockOf(state.to, state.tree), "utf8")).toBe(
    `${projectMoveLockReason(projectId, record.moveId!)}\n`,
  );
  await recoverProjectMoveFiles(record, true);
  await expectRegistered(state.to, state.tree);
});

test("recovery restores a move an older version began", async () => {
  const state = await fixture();
  const { from, to, tree, journal, records } = state;
  await stage(tree, "before the move");
  // It renamed the folder itself, and recorded neither locks nor identities.
  await fs.rename(from, to);
  await runCommand("git", ["-C", to, "worktree", "repair"]);
  const record: ProjectMoveRecord = {
    version: 1,
    projectId,
    expectedPath: from,
    from,
    to,
    mode: "rename",
    emptyTarget: null,
    trees: [{ tree, modules: [] }],
    sessionOwners: [],
    startedAt: new Date().toISOString(),
  };
  await stopAtRename(
    () => recoverProjectMoveFiles(record, false, journal),
    (source) => source === path.join(to, "README.md"),
  );
  await recoverProjectMoveFiles(records.at(-1)!, false, journal);
  await expectRegistered(from, tree);
  expect(await stagedContent(tree)).toBe("before the move");
  expect(await fs.readFile(path.join(from, "README.md"), "utf8")).toBe("fixture");
  expect(await exists(to)).toBe(false);
});

test("a move that can be neither finished nor undone stays protected until recovery", async () => {
  const state = await fixture();
  const { from, to, tree, journal, records } = state;
  const run = shell.runCommand;
  spyOn(shell, "runCommand").mockImplementation(async (name, args, options) => {
    if (args?.includes("repair")) throw new Error("repair failed");
    return run(name, args, options);
  });
  await expect(
    moveProjectFiles(from, to, async () => undefined, { projectId, journal }),
  ).rejects.toThrow("Recovery needs attention");
  mock.restore();
  await fs.writeFile(path.join(recordOf(from, tree), "gitdir"), "");
  await runCommand("git", ["-C", from, "worktree", "prune", "--expire", "now"]);
  await recoverProjectMoveFiles(records.at(-1)!, false, journal);
  await expectRegistered(from, tree);
});

test("a lock that cannot be removed does not keep the others, and recovery tries again", async () => {
  const { root, from, to, tree, journal, records } = await fixture();
  const other = await addWorktree(from, path.join(root, "trees", "other"));
  const rm = fs.rm.bind(fs);
  spyOn(fs, "rm").mockImplementation(async (file, options) => {
    if (file === lockOf(to, tree)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rm(file, options);
  });
  const warning = await moveProjectFiles(from, to, async () => undefined, { projectId, journal });
  expect(warning).toContain("tries again at its next start");
  mock.restore();
  expect(await exists(lockOf(to, tree))).toBe(true);
  await expectRegistered(to, other);
  expect(records.at(-1)!.committed).toBe(true);
  await recoverProjectMoveFiles(records.at(-1)!, true, journal);
  await expectRegistered(to, tree);
});

test("a checkout that replaced the source before the move began is left alone", async () => {
  const { root, from, to, tree, journal, records } = await fixture();
  const original = path.join(root, "original");
  const theirs = {
    [path.join(".git", "HEAD")]: "ref: refs/heads/theirs\n",
    [path.join(".git", "orkestrator-move-lock")]: "sentinel",
    [path.join(".git", "worktrees", "feature", "locked")]: "sentinel",
    "README.md": "theirs",
  };
  const run = shell.runCommand;
  spyOn(shell, "runCommand").mockImplementation(async (name, args, options) => {
    const result = await run(name, args, options);
    if (args?.includes("list")) {
      await fs.rename(from, original);
      for (const [file, content] of Object.entries(theirs)) {
        await fs.mkdir(path.dirname(path.join(from, file)), { recursive: true });
        await fs.writeFile(path.join(from, file), content);
      }
    }
    return result;
  });
  await expect(
    moveProjectFiles(from, to, async () => undefined, { projectId, journal }),
  ).rejects.toThrow("changed during the operation");
  mock.restore();
  for (const [file, content] of Object.entries(theirs))
    expect(await fs.readFile(path.join(from, file), "utf8")).toBe(content);
  expect(records).toEqual([]);
  expect(await exists(to)).toBe(false);
  expect(await exists(lockOf(original, tree))).toBe(false);
});

test("files written to the old folder during a move are kept, also when it is undone", async () => {
  const { from, to, tree, journal } = await fixture();
  const write = () => fs.writeFile(path.join(from, "README.md"), "late");
  const undone = moveProjectFiles(
    from,
    to,
    async () => {
      await write();
      throw new Error("publication refused");
    },
    { projectId, journal },
  );
  await expect(undone).rejects.toThrow("written to");
  expect(await fs.readFile(path.join(from, "README.md"), "utf8")).toBe("fixture");
  const aside = (await fs.readdir(from)).find((name) => name.startsWith("README.md."))!;
  expect(await fs.readFile(path.join(from, aside), "utf8")).toBe("late");

  expect(await moveProjectFiles(from, to, write, { projectId, journal })).toContain(from);
  expect(await fs.readFile(path.join(to, "README.md"), "utf8")).toBe("fixture");
  expect(await fs.readdir(from)).toEqual(["README.md"]);
  await expectRegistered(to, tree);
});

test("a folder on another disk inside the project makes the move a copy", async () => {
  const { root, from, to, tree, parent, journal, records } = await fixture();
  const rename = fs.rename.bind(fs);
  spyOn(fs, "rename").mockImplementation(async (source, target) => {
    if (source === path.join(from, "README.md") && String(target).includes(".ork-move-"))
      throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    return rename(source, target);
  });
  expect(await moveProjectFiles(from, to, async () => undefined, { projectId, journal })).toBe(
    undefined,
  );
  mock.restore();
  expect(records.at(-1)!.mode).toBe("copy");
  expect(await fs.readFile(path.join(to, "README.md"), "utf8")).toBe("fixture");
  await expectRegistered(to, tree);
  expect(await fs.readdir(parent)).toEqual(["moved"]);
  expect((await fs.readdir(root)).sort()).toEqual(["parent", "trees"]);
});

test("a move keeps permissions, also of a folder that cannot be written to", async () => {
  const { from, to, journal } = await fixture();
  await fs.mkdir(path.join(from, "vendor"));
  await fs.writeFile(path.join(from, "vendor", "file"), "read only");
  await fs.chmod(path.join(from, "vendor"), 0o555);
  await fs.chmod(from, 0o750);
  await moveProjectFiles(from, to, async () => undefined, { projectId, journal });
  const mode = async (folder: string) => (await fs.stat(folder)).mode & 0o777;
  expect([await mode(to), await mode(path.join(to, "vendor"))]).toEqual([0o750, 0o555]);
  expect(await fs.readFile(path.join(to, "vendor", "file"), "utf8")).toBe("read only");
  await fs.chmod(path.join(to, "vendor"), 0o755);
});

test("a project with a worktree inside its folder is not moved and stays as it was", async () => {
  const { from, to, tree, journal } = await fixture();
  const nested = path.join(from, "nested");
  await runCommand("git", ["-C", from, "worktree", "add", "-q", "--detach", nested]);
  await expect(
    moveProjectFiles(from, to, async () => undefined, { projectId, journal }),
  ).rejects.toThrow("nested worktree");
  await expectRegistered(from, tree);
  expect(await commonDir(nested)).toBe(path.join(from, ".git"));
});

/**
 * Calls `each` before and after every change that the move makes below `folder`, with
 * the number of the change.
 */
function watchChanges(folder: string, each: (step: number) => Promise<unknown>) {
  let steps = 0;
  for (const name of ["chmod", "rename", "rm", "rmdir"] as const) {
    const change = fs[name].bind(fs) as (...args: unknown[]) => Promise<void>;
    spyOn(fs, name).mockImplementation((async (...args: unknown[]) => {
      if (!String(args[0]).startsWith(`${folder}${path.sep}`)) return change(...args);
      const step = ++steps;
      await each(step);
      await change(...args);
      await each(step);
    }) as never);
  }
}

const emptied = async (folder: string) => !(await exists(path.join(folder, ".git", "HEAD")));

for (const forceCopy of [false, true]) {
  const route = forceCopy ? "copy" : "rename";
  for (const outcome of ["finished", "rolled back"]) {
    // Undoing a copy leaves no emptied folder.
    if (forceCopy && outcome === "rolled back") continue;
    test(`Git reports no worktree while the leftovers of a ${route} that is ${outcome} are removed`, async () => {
      const { root, from, to, tree, journal } = await fixture();
      await addWorktree(from, path.join(root, "trees", "other"));
      const old = outcome === "finished" ? from : to;
      // The emptied folder is no repository, so only a prune that was started before can
      // look there. This one looks at the same records from another repository.
      const viewer = path.join(root, "viewer");
      await runCommand("git", ["init", "-q", viewer]);
      const records = path.join(old, ".git", "worktrees");
      await fs.symlink(records, path.join(viewer, ".git", "worktrees"));
      const seen: { records: number; reported: string }[] = [];
      watchChanges(path.join(old, ".git"), async () => {
        if (!(await emptied(old))) return;
        const { stderr } = await runCommand("git", ["-C", viewer, "worktree", "prune", "-v"]);
        const names = await fs.readdir(records).catch(() => []);
        seen.push({ records: names.length, reported: stderr });
      });
      const moving = moveProjectFiles(
        from,
        to,
        async () => {
          if (outcome === "rolled back") throw new Error("publication refused");
        },
        { projectId, forceCopy, journal },
      );
      if (outcome === "finished") expect(await moving).toBe(undefined);
      else await expect(moving).rejects.toThrow(/publication refused$/);
      mock.restore();
      // All or none, and nothing to report. The new place has reserved names as well.
      const all = outcome === "finished" ? 2 : 4;
      expect(new Set(seen.map(({ records }) => records))).toEqual(new Set([all, 0]));
      expect(seen.map(({ reported }) => reported).join("")).toBe("");
      expect(await exists(old)).toBe(false);
      await expectRegistered(outcome === "finished" ? to : from, tree);
    }, 30_000);
  }
}

for (const forceCopy of [false, true]) {
  const route = forceCopy ? "copy" : "rename";
  for (const outcome of ["finished", "rolled back"]) {
    for (const links of ["absolute", "relative"]) {
      test.skipIf(links === "relative" && !hasRelativeLinks)(
        `a prune that goes on after a ${route} was ${outcome} and repeated spares worktrees with ${links} links`,
        async () => {
          const { root, from, to, tree, journal } = await fixture();
          const trees = [tree, await addWorktree(from, path.join(root, "trees", "w".repeat(230)))];
          for (const each of trees) {
            if (links === "relative") await useRelativeLinks(from, each);
            await stage(each, "before the move");
          }
          // It has read the names at the folder that will be removed, and finds the records
          // gone. Started in a linked worktree, it deletes them by their absolute path.
          const reused = outcome === "finished" ? from : to;
          const records = path.join(reused, ".git", "worktrees");
          let resume!: () => Promise<void>;
          const start = async () => {
            const names = await fs.readdir(records);
            // With the two that are reserved at the new place.
            expect(names).toHaveLength(outcome === "finished" ? 2 : 4);
            resume = suspendDeletion(
              tree,
              names.map((name) => path.join(records, name)),
            );
          };
          const options = { projectId, forceCopy, journal };
          if (outcome === "finished") {
            await start();
            await moveProjectFiles(from, to, async () => undefined, options);
          } else {
            const refuse = async () => {
              await start();
              throw new Error("publication refused");
            };
            await expect(moveProjectFiles(from, to, refuse, options)).rejects.toThrow("refused");
          }
          expect(await exists(reused)).toBe(false);
          const now = outcome === "finished" ? to : from;
          expect(await moveProjectFiles(now, reused, async () => undefined, options)).toBe(
            undefined,
          );
          // Git would give this one the name that the prune is about to delete.
          const added = path.join(root, "more", "feature");
          await addWorktree(reused, added, "second");
          await stage(added, "after the moves");
          await resume();
          await expectIntact(reused, added, "after the moves");
          for (const each of trees) {
            await expectRegistered(reused, each);
            expect(await stagedContent(each)).toBe("before the move");
          }
          // Names do not grow with each move, and a long one still fits.
          expect((await fs.readdir(records)).sort()).toEqual([
            expect.stringMatching(/^feature-moved-[0-9a-f]{8}$/),
            "feature1",
            expect.stringMatching(/^worktree-moved-[0-9a-f]{8}$/),
          ]);
        },
        30_000,
      );
    }
  }
}

for (const outcome of ["finished", "rolled back"]) {
  test(`a crash at any step of removing the leftovers of a move that is ${outcome} is recovered`, async () => {
    let crashes = 0;
    for (let at = 1; ; at += 1) {
      const { root, from, to, tree, parent, journal, records } = await fixture();
      await stage(tree, "before the move");
      const [old, home] = outcome === "finished" ? [from, to] : [to, from];
      let steps = 0;
      const stopped = Promise.withResolvers<boolean>();
      watchChanges(path.join(old, ".git"), async () => {
        if (!(await emptied(old)) || !(await exists(path.join(home, ".git", "HEAD")))) return;
        if (++steps < at) return;
        stopped.resolve(true);
        await new Promise(() => undefined);
      });
      const publish = async () => {
        if (outcome === "rolled back") throw new Error("publication refused");
      };
      void moveProjectFiles(from, to, publish, { projectId, journal })
        .catch(() => undefined)
        .then(() => stopped.resolve(false));
      const crashed = await stopped.promise;
      mock.restore();
      if (!crashed) break;
      crashes += 1;
      await recoverProjectMoveFiles(records.at(-1)!, outcome === "finished", journal);
      await expectRegistered(home, tree);
      expect(await stagedContent(tree)).toBe("before the move");
      expect(await fs.readdir(parent)).toEqual(outcome === "finished" ? ["moved"] : []);
      expect((await fs.readdir(root)).includes("app")).toBe(outcome !== "finished");
      const git = await fs.readdir(path.join(home, ".git"));
      expect(git.filter((name) => name.startsWith("orkestrator-"))).toEqual([]);
    }
    // At least before and after each change of the permission, the rename, and each of the
    // two files of the record.
    expect(crashes).toBeGreaterThanOrEqual(10);
  }, 60_000);
}

test("a file written to an emptied record stays there, and the record with it", async () => {
  const { from, to, tree, journal } = await fixture();
  const record = recordOf(from, tree);
  const write = () => fs.writeFile(path.join(record, "note"), "late");
  expect(await moveProjectFiles(from, to, write, { projectId, journal })).toContain(from);
  expect((await fs.readdir(record)).sort()).toEqual(["gitdir", "locked", "note"]);
  await expectRegistered(to, tree);
});

for (const outcome of ["finished", "interrupted"]) {
  test(`a file written to a record that is being deleted keeps that record when the move is ${outcome}`, async () => {
    const { root, from, to, tree, journal, records } = await fixture();
    await addWorktree(from, path.join(root, "trees", "other"));
    const rename = fs.rename.bind(fs);
    const reached = Promise.withResolvers<string>();
    spyOn(fs, "rename").mockImplementation(async (source, target) => {
      await rename(source, target);
      if (source !== path.join(from, ".git", "worktrees")) return;
      await fs.writeFile(path.join(String(target), "feature", "note"), "late");
      reached.resolve(String(target));
      if (outcome === "interrupted") await new Promise(() => undefined);
    });
    const moving = moveProjectFiles(from, to, async () => undefined, { projectId, journal });
    const emptiedRecords = await reached.promise;
    if (outcome === "finished") expect(await moving).toContain(from);
    mock.restore();
    // Also once more, after either.
    for (let start = 0; start < 2; start += 1)
      expect(await recoverProjectMoveFiles(records.at(-1)!, true, journal)).toEqual([
        expect.stringContaining(from),
      ]);
    expect(await fs.readdir(emptiedRecords)).toEqual(["feature"]);
    const kept = path.join(emptiedRecords, "feature");
    expect((await fs.readdir(kept)).sort()).toEqual(["gitdir", "locked", "note"]);
    expect(await fs.readFile(path.join(kept, "gitdir"), "utf8")).toBe(`${tree}/.git\n`);
    await expectRegistered(to, tree);
  });
}

for (const place of ["the folder", "a record"]) {
  test(`a link in place of ${place} that a move deletes leads to no other repository`, async () => {
    const { from, to, tree, journal, records } = await fixture();
    const other = await fixture();
    await stage(other.tree, "theirs");
    await fs.writeFile(lockOf(other.from, other.tree), "mine\n");
    const theirs = path.join(other.from, ".git", "worktrees");
    const plant = async () => {
      const id = records[0]!.moveId!;
      const emptiedRecords = path.join(from, ".git", `orkestrator-emptied-worktrees-${id}`);
      if (place === "the folder") return fs.symlink(theirs, emptiedRecords);
      await fs.mkdir(emptiedRecords);
      await fs.symlink(path.join(theirs, "feature"), path.join(emptiedRecords, "feature"));
    };
    expect(await moveProjectFiles(from, to, plant, { projectId, journal })).toContain(from);
    const notes = await recoverProjectMoveFiles(records.at(-1)!, true, journal);
    expect(notes).toEqual([expect.stringContaining(from)]);
    await expectRegistered(to, tree);
    await expectRegistered(other.from, other.tree, "mine");
    await expectIntact(other.from, other.tree, "theirs");
  });
}

for (const moment of ["before the move", "while it is copied"]) {
  test(`a record whose link file became a symlink ${moment} stops it, and the target stays as it is`, async () => {
    const { root, from, to, tree, journal } = await fixture();
    const outside = path.join(root, "outside");
    await fs.writeFile(outside, "trees/feature/.git\n");
    const plant = async () => {
      const gitdir = path.join(recordOf(from, tree), "gitdir");
      await fs.rm(gitdir);
      await fs.symlink(outside, gitdir);
    };
    if (moment === "before the move") await plant();
    const moving = moveProjectFiles(from, to, async () => undefined, {
      projectId,
      forceCopy: true,
      journal,
      copy: async (source, target) => {
        if (moment !== "before the move") await plant();
        await runCommand("cp", ["-Rp", source, target]);
      },
    });
    await expect(moving).rejects.toThrow(/gitdir is not a regular file$/);
    expect(await fs.readFile(outside, "utf8")).toBe("trees/feature/.git\n");
    expect(await fs.readFile(path.join(from, "README.md"), "utf8")).toBe("fixture");
    expect(await exists(lockOf(from, tree))).toBe(false);
    expect(await exists(to)).toBe(false);
  });
}

test("a move whose journal would be too large to recover does not begin", async () => {
  const { from, to, tree, parent, journal, records } = await fixture();
  // Of worktrees that are long gone. Both names of each are in the journal.
  for (let index = 0; index < 3000; index += 1)
    await fs.mkdir(path.join(from, ".git", "worktrees", `${index}-`.padEnd(200, "x")));
  await expect(
    moveProjectFiles(from, to, async () => undefined, { projectId, journal }),
  ).rejects.toThrow("too many worktree records");
  expect(records).toEqual([]);
  expect(await fs.readdir(parent)).toEqual([]);
  expect(await exists(lockOf(from, tree))).toBe(false);
  await expectRegistered(from, tree);
}, 30_000);

test("a worktree that is added while the move begins stops it", async () => {
  const { root, from, to, tree, parent, journal } = await fixture();
  const late = path.join(root, "trees", "late");
  let added = false;
  const moving = moveProjectFiles(from, to, async () => undefined, {
    projectId,
    journal: async (record) => {
      await journal(record);
      if (!added) await addWorktree(from, late);
      added = true;
    },
  });
  await expect(moving).rejects.toThrow(/added the worktree record late meanwhile$/);
  await expectRegistered(from, tree);
  await expectRegistered(from, late);
  expect(await fs.readdir(parent)).toEqual([]);
});

for (const base of ["feature", "w".repeat(240)]) {
  for (const outcome of ["undone", "recovered after two crashes"]) {
    test(`a move that is ${outcome} keeps a worktree added meanwhile, with a name of ${base.length} bytes`, async () => {
      const { root, from, to, tree, journal, records } = await fixture();
      const trees = [path.join(root, "trees", base), path.join(root, "trees", "feature-moved")];
      trees.push(path.join(root, "trees", "feature-added-during-move"));
      for (const each of trees) {
        if (each !== tree) await addWorktree(from, each);
        await stage(each, path.basename(each));
      }
      const added = path.join(root, "more", base);
      const published = Promise.withResolvers<void>();
      const moving = moveProjectFiles(
        from,
        to,
        async () => {
          await addWorktree(to, added, "second");
          await stage(added, "during the move");
          published.resolve();
          if (outcome === "undone") throw new Error("publication refused");
          await new Promise(() => undefined);
        },
        { projectId, journal },
      );
      if (outcome === "undone") await expect(moving).rejects.toThrow(/publication refused$/);
      else {
        await published.promise;
        const recover = () => recoverProjectMoveFiles(records.at(-1)!, false, journal);
        const index = path.join(to, ".git", "worktrees", `${base}1`, "index");
        await stopAtRename(recover, (source) => source === index);
        expect(await recover()).toEqual([]);
      }
      expect(await exists(to)).toBe(false);
      for (const each of trees) await expectIntact(from, each, path.basename(each));
      await expectIntact(from, added, "during the move");
      // The added one has a name that Git gives to nobody, and its former one is reserved.
      const names = await fs.readdir(path.join(from, ".git", "worktrees"));
      const others = [...new Set(["feature", ...trees.map((each) => path.basename(each))])];
      const moved = names.filter((name) => /-moved-[0-9a-f]{8}$/.test(name));
      expect(moved).toHaveLength(1);
      expect(names.sort()).toEqual([...others, `${base}1`, ...moved].sort());
    }, 30_000);
  }
}

test("a late deletion spares a worktree added during a move, also when later moves are undone", async () => {
  const { root, from, to, tree, parent, journal } = await fixture();
  await stage(tree, "before the move");
  const resume = suspendDeletion(tree, [path.join(from, ".git", "worktrees", "feature")]);
  const added = path.join(root, "more", "feature");
  const options = { projectId, journal };
  const refuse = async () => {
    throw new Error("publication refused");
  };
  await moveProjectFiles(
    from,
    to,
    async () => {
      await addWorktree(to, added, "second");
      await stage(added, "during the move");
    },
    options,
  );
  await expect(moveProjectFiles(to, from, refuse, options)).rejects.toThrow(/refused$/);
  await moveProjectFiles(to, from, async () => undefined, options);
  const third = path.join(parent, "third");
  await expect(moveProjectFiles(from, third, refuse, options)).rejects.toThrow(/refused$/);
  await resume();
  await expectIntact(from, tree, "before the move");
  await expectIntact(from, added, "during the move");
}, 30_000);

for (const recovers of [true, false]) {
  test(`a write to the original while lsof is asked again keeps it, ${recovers ? "also" : "and says so"} when lsof ${recovers ? "recovers" : "does not"}`, async () => {
    const { from, to, tree, records, journal } = await fixture();
    const handle = await fs.open(path.join(from, "README.md"), "r+");
    try {
      fakeClock();
      // The first two looks are for the old folder, the others for the backup.
      const looks = fakeLsof(async (look) => {
        if (look === 3) await handle.write("late", 0);
        return look === 2 || (look > 2 && !recovers);
      });
      const warning = await moveProjectFiles(from, to, async () => undefined, {
        projectId,
        forceCopy: true,
        journal,
      });
      expect(looks.slice(0, 3)).toEqual(["nobody", "nobody", "failure"]);
      if (recovers) expect(looks.slice(3)).toEqual(["nobody", "nobody"]);
      else expect(looks.slice(3)).not.toContain("nobody");
      expect(warning).toContain("changed after they were copied");
      expect(warning).not.toContain("could not be fully removed");
      const kept = path.join(records.at(-1)!.backup!, "checkout");
      expect(await fs.readFile(path.join(kept, "README.md"), "utf8")).toBe("lateure");
      // It is as complete as one that had changed before the wait.
      expect(await exists(path.join(recordOf(kept, tree), "HEAD"))).toBe(true);
      expect(await exists(lockOf(kept, tree))).toBe(false);
      expect((await fs.readdir(path.join(kept, ".git"))).join()).not.toContain("orkestrator-");
      expect(await exists(from)).toBe(false);
      await expectRegistered(to, tree);
    } finally {
      await handle.close();
    }
  }, 30_000);
}

test("a backup stays for good when lsof keeps failing only there", async () => {
  const { from, to, tree, records, journal } = await fixture();
  let cleared = false;
  const clock = fakeClock();
  const looks = fakeLsof((look) => look >= 2);
  const warning = await moveProjectFiles(from, to, async () => undefined, {
    projectId,
    forceCopy: true,
    journal: async (record) => {
      cleared = !record;
      await journal(record);
    },
  });
  const backup = records.at(-1)!.backup!;
  expect(looks.length).toBeGreaterThan(3);
  expect(clock.elapsed).toBeLessThanOrEqual(limitMs);
  expect(warning).toContain(`A backup could not be fully removed at ${backup}`);
  // Nothing is left for the next start, and the user is not told otherwise.
  expect(warning).not.toContain("tries again");
  expect(cleared).toBe(true);
  expect(await exists(from)).toBe(false);
  const kept = path.join(backup, "checkout");
  expect(await fs.readFile(path.join(kept, "README.md"), "utf8")).toBe("fixture");
  expect(await exists(lockOf(kept, tree))).toBe(true);
  await expectRegistered(to, tree);
}, 30_000);

for (const forceCopy of [false, true]) {
  const route = forceCopy ? "copy" : "rename";
  for (const outcome of ["finished", "rolled back"]) {
    /** Moves the project while `start` runs something at the folder that has to go. */
    const moveBeside = async (
      { from, to, journal }: Awaited<ReturnType<typeof fixture>>,
      start: () => Promise<unknown>,
    ): Promise<string | undefined> => {
      const publish = async () => {
        await start();
        if (outcome === "rolled back") throw new Error("publication refused");
      };
      const moving = moveProjectFiles(from, to, publish, { projectId, forceCopy, journal });
      if (outcome === "finished") return moving;
      return moving.then(
        () => undefined,
        (error: Error) => error.message,
      );
    };

    test(`removing the leftovers of a ${route} that is ${outcome} waits for a Git process that reads them`, async () => {
      // Only the reader's end may end the wait, however slow the host is.
      readerWait.limitMs = 60_000;
      const state = await fixture();
      const { from, to, tree, journal, records } = state;
      const [old, home] = outcome === "finished" ? [from, to] : [to, from];
      const leftovers = path.join(old, ".git", "worktrees");
      let reader!: Awaited<ReturnType<typeof startReader>>;
      let locks: string[] = [];
      let ended = false;
      const chmod = fs.chmod.bind(fs);
      const closed = Promise.withResolvers<void>();
      spyOn(fs, "chmod").mockImplementation(async (file, mode) => {
        await chmod(file, mode);
        if (file === leftovers && !(Number(mode) & 0o400)) closed.resolve();
      });
      // It pauses after each look for readers but the last. Two that find none end the wait.
      const sleep = Bun.sleep.bind(Bun);
      const lookedThrice = Promise.withResolvers<void>();
      let looks = 0;
      spyOn(Bun, "sleep").mockImplementation((duration) => {
        if (duration === readerWait.intervalMs && ++looks === 3) lookedThrice.resolve();
        return sleep(duration);
      });
      const moving = moveBeside(state, async () => {
        reader = await startReader(tree, leftovers);
        processes.push(reader.child);
        locks = readdirSync(leftovers).map((name) => path.join(leftovers, name, "locked"));
      }).finally(() => (ended = true));
      await Promise.race([closed.promise, moving]);
      await Promise.race([lookedThrice.promise, moving]);
      expect(ended).toBe(false);
      expect(((await fs.stat(leftovers)).mode & 0o700).toString(8)).toBe("300");
      expect(locks.length).toBeGreaterThan(0);
      expect(await Promise.all(locks.map(exists))).not.toContain(false);
      await reader.finish();
      expect(await moving).toBe(outcome === "finished" ? undefined : "publication refused");
      expect(await exists(old)).toBe(false);
      expect(records.at(-1)!.undone).toBeFalsy();
      await expectRegistered(home, tree);
      expect(await moveProjectFiles(home, old, async () => undefined, { projectId, journal })).toBe(
        undefined,
      );
      await expectRegistered(old, tree);
    }, 30_000);

    test(`the leftovers of a ${route} that is ${outcome} go although lsof fails for a moment`, async () => {
      // Only the answers may end the wait, however slow the host is.
      readerWait.limitMs = 60_000;
      const state = await fixture();
      const { from, to, tree, records } = state;
      const [old, home] = outcome === "finished" ? [from, to] : [to, from];
      const looks = fakeLsof((look) => look === 0 || look === 2);
      const rename = fs.rename.bind(fs);
      let looksBefore: string[] | undefined;
      spyOn(fs, "rename").mockImplementation(async (source, target) => {
        if (path.basename(String(source)) === "worktrees") looksBefore ??= [...looks];
        await rename(source, target);
      });
      const message = await moveBeside(state, async () => undefined);
      expect(message).toBe(outcome === "finished" ? undefined : "publication refused");
      // Neither a failure nor a look before it counts: it takes two in a row that find nobody.
      expect(looksBefore).toEqual(["failure", "nobody", "failure", "nobody", "nobody"]);
      expect(await exists(old)).toBe(false);
      expect(records.at(-1)!.undone).toBeFalsy();
      await expectRegistered(home, tree);
    }, 30_000);

    test(`the leftovers of a ${route} that is ${outcome} stay whole while lsof keeps failing`, async () => {
      const state = await fixture();
      const { from, to, tree, journal, records } = state;
      const [old, home] = outcome === "finished" ? [from, to] : [to, from];
      const leftovers = path.join(old, ".git", "worktrees");
      // The files that Git decides by, which stay there when the contents move.
      const stubs = async () =>
        (await fs.readdir(leftovers, { recursive: true }))
          .filter((name) => ["locked", "gitdir"].includes(path.basename(name)))
          .sort();
      let before: string[] = [];
      const clock = fakeClock();
      const timeouts: { at: number; timeoutMs: number }[] = [];
      const looks = fakeLsof((_, timeoutMs) => {
        timeouts.push({ at: clock.elapsed, timeoutMs });
        return true;
      });
      const message = await moveBeside(state, async () => {
        before = await stubs();
      });
      expect(message).toContain("tries again at its next start");
      expect(looks.length).toBeGreaterThan(2);
      // A copy has two folders to clean up, and both share the one limit.
      expect(clock.elapsed).toBeLessThanOrEqual(limitMs);
      const own = timeouts.filter(({ at, timeoutMs }) => at + timeoutMs > limitMs);
      expect(own.map(({ timeoutMs }) => timeoutMs)).toEqual(forceCopy ? [readerWait.lookMs] : []);
      const { backup } = records.at(-1)!;
      expect(!!backup).toBe(forceCopy);
      if (backup) {
        const kept = path.join(backup, "checkout", ".git", "worktrees");
        expect((await fs.stat(kept)).mode & 0o400).toBe(0o400);
        for (const name of await fs.readdir(kept))
          expect(await fs.readdir(path.join(kept, name))).toContain("locked");
      }
      expect(before.some((name) => name.endsWith("locked"))).toBe(true);
      expect(await stubs()).toEqual(before);
      await expectRegistered(home, tree);
      const record = records.at(-1)!;
      expect(record[outcome === "finished" ? "committed" : "undone"]).toBe(true);
      const again = () => recoverProjectMoveFiles(record, outcome === "finished", journal);
      await expect(again()).rejects.toThrow("can't get argument buffer");
      expect(await stubs()).toEqual(before);
      mock.restore();
      fakeLsof(() => false);
      await again();
      expect(await exists(old)).toBe(false);
      await expectRegistered(home, tree);
    }, 30_000);

    test(`the leftovers of a ${route} that is ${outcome} stay whole while Git does not stop reading them`, async () => {
      readerWait.limitMs = 100;
      const state = await fixture();
      const { from, to, tree, parent, journal, records } = state;
      await stage(tree, "before the move");
      const [old, home] = outcome === "finished" ? [from, to] : [to, from];
      const leftovers = path.join(old, ".git", "worktrees");
      let reader!: Awaited<ReturnType<typeof startReader>>;
      const message = await moveBeside(state, async () => {
        reader = await startReader(tree, leftovers);
        processes.push(reader.child);
      });
      expect(message).toContain("tries again at its next start");
      // The project can be used, and its worktrees can go, before the next start.
      await expectRegistered(home, tree);
      expect(await stagedContent(tree)).toBe("before the move");
      await runCommand("git", ["-C", home, "worktree", "remove", "--force", tree]);
      const record = records.at(-1)!;
      expect(record[outcome === "finished" ? "committed" : "undone"]).toBe(true);
      const again = recoverProjectMoveFiles(record, outcome === "finished", journal);
      await expect(again).rejects.toThrow("still reading");
      for (const name of await fs.readdir(leftovers))
        expect(await fs.readdir(path.join(leftovers, name))).toContain("locked");
      await reader.finish();
      expect(await recoverProjectMoveFiles(record, outcome === "finished", journal)).toEqual([]);
      expect(await exists(old)).toBe(false);
      expect(await fs.readdir(parent)).toEqual(outcome === "finished" ? ["moved"] : []);
      expect(await exists(path.join(home, "README.md"))).toBe(true);
    }, 30_000);

    test.skipIf(!canHoldPrune)(
      `a real prune held at a leftover record of a ${route} that is ${outcome} reports and deletes nothing`,
      async () => {
        readerWait.limitMs = 100;
        const state = await fixture();
        const { root, from, to, tree, journal, records } = state;
        await stage(tree, "before the move");
        const [old, home] = outcome === "finished" ? [from, to] : [to, from];
        // Started in the worktree, it would delete the record by its absolute path. It has
        // found the folder of the record, and looks for the lock next. While the new path is
        // being published, the worktree leads to the new place.
        const start = () =>
          startHeldPrune(path.join(root, "hold"), tree, path.basename(recordOf(old, tree)));
        let prune!: Awaited<ReturnType<typeof startHeldPrune>>;
        if (outcome === "finished") prune = await start();
        const message = await moveBeside(state, async () => {
          if (outcome === "rolled back") prune = await start();
        });
        processes.push(prune.child);
        expect(message).toContain("tries again at its next start");
        const options = { projectId, forceCopy };
        const back = () => moveProjectFiles(home, old, async () => undefined, options);
        // Nothing takes the place of a folder that a prune is at work in.
        await expect(back()).rejects.toThrow("not an empty folder");
        expect(await prune.finish()).toBe("");
        await recoverProjectMoveFiles(records.at(-1)!, outcome === "finished", journal);
        expect(await back()).toBe(undefined);
        await expectRegistered(old, tree);
        await expectIntact(old, tree, "before the move");
      },
      30_000,
    );
  }
}
