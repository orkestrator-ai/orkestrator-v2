import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { projectMoveLockReason } from "../environments/project-move-guard.js";
import * as shell from "../shell.js";
import { runCommand } from "../shell.js";
import {
  moveProjectFiles,
  recoverProjectMoveFiles,
  type ProjectMoveRecord,
} from "./project-move-files.js";

const roots: string[] = [];

afterEach(async () => {
  mock.restore();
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

/** A repository with one linked worktree outside it, and an empty destination parent. */
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "ork-project-move-")));
  roots.push(root);
  const from = path.join(root, "app");
  await runCommand("git", ["init", "-q", "-b", "main", from]);
  await fs.writeFile(path.join(from, "README.md"), "fixture");
  await runCommand("git", ["-C", from, "add", "."]);
  await runCommand("git", ["-C", from, ...identity, "commit", "-qm", "init"]);
  const tree = path.join(root, "trees", "feature");
  await runCommand("git", ["-C", from, "worktree", "add", "-q", "-b", "feature", tree]);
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
  const { from, to, journal } = await fixture();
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
    expect(await exists(from)).toBe(false);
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

// A `git worktree prune` beside a project move. Two moments are put in place by hand,
// because a real prune hits them only now and then:
// - `git worktree repair` empties a worktree's `gitdir` file before it writes the path;
// - a prune that the rename of the project folder overtakes finds no record at its
//   old absolute path, whatever lock is on it, and deletes the one in its working
//   directory, which has moved along (Git's `should_prune_worktree`, `delete_git_dir`).
function pruneBesideMove({ from, to, tree }: Awaited<ReturnType<typeof fixture>>) {
  const run = shell.runCommand;
  const rename = fs.rename.bind(fs);
  const counts = { overtaken: 0, repairs: 0 };
  const prune = async () => {
    for (const folder of [from, to, tree])
      for (const expire of ["now", "3.months.ago"])
        await run("git", ["-C", folder, "worktree", "prune", "--expire", expire]).catch(
          () => undefined, // Git does not run in a folder that has just moved away.
        );
  };
  spyOn(fs, "rename").mockImplementation(async (source, target) => {
    if (![source, target].some((folder) => folder === from || folder === to))
      return rename(source, target);
    await prune();
    await rename(source, target);
    if (source === from || target === from) {
      counts.overtaken += 1;
      await fs.rm(path.join(String(target), ".git", "worktrees"), { recursive: true });
    }
    await prune();
  });
  spyOn(shell, "runCommand").mockImplementation(async (name, args = [], options) => {
    if (args.includes("repair")) {
      const gitdir = path.join(args[1]!, ".git", "worktrees", path.basename(tree), "gitdir");
      const written = await fs.readFile(gitdir, "utf8");
      await fs.writeFile(gitdir, "");
      await prune();
      await fs.writeFile(gitdir, written);
      counts.repairs += 1;
    }
    return run(name, args, options);
  });
  return { counts, prune };
}

/** The worktree works, Git knows it, and it has the given lock. */
async function expectRegistered(root: string, tree: string, lock: string | null = null) {
  expect(await commonDir(tree)).toBe(path.join(root, ".git"));
  await runCommand("git", ["-C", tree, "status", "--porcelain"]);
  const { stdout } = await runCommand("git", ["-C", root, "worktree", "list", "--porcelain"]);
  const entry = stdout.split("\n\n").find((text) => text.startsWith(`worktree ${tree}\n`));
  expect(entry).toContain("branch refs/heads/feature");
  expect(entry?.match(/^locked ?(.*)$/m)?.[1] ?? null).toBe(lock);
  expect(await exists(path.join(root, ".git", "orkestrator-project-move"))).toBe(false);
}

for (const forceCopy of [false, true]) {
  const route = forceCopy ? "copy" : "rename";
  for (const outcome of ["finished", "rolled back"]) {
    for (const links of ["absolute", "relative"]) {
      test(`prunes beside a ${route} that is ${outcome} keep a worktree with ${links} links`, async () => {
        const state = await fixture();
        // `to` is a level deeper than `from`, so no relative link still works by chance.
        const { from, to, tree, journal } = state;
        if (links === "relative") {
          await runCommand("git", ["-C", from, "config", "worktree.useRelativePaths", "true"]);
          await runCommand("git", ["-C", from, "worktree", "repair", tree]);
        }
        const { counts, prune } = pruneBesideMove(state);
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
        else await expect(moving).rejects.toThrow("publication refused");
        mock.restore();
        expect(counts.overtaken).toBe(outcome === "finished" ? 1 : 2);
        expect(counts.repairs).toBeGreaterThan(0);
        await expectRegistered(outcome === "finished" ? to : from, tree);
      });
    }
  }

  test(`a crash during a ${route} leaves the worktree registered and unlocked`, async () => {
    const state = await fixture();
    const { from, to, tree } = state;
    const record = await stopAtPublication(state, forceCopy);
    const lock = path.join(to, ".git", "worktrees", path.basename(tree), "locked");
    expect((await fs.readFile(lock, "utf8")).trim()).toBe(projectMoveLockReason(projectId));
    // Git was stopped while it wrote the record, and pruned before the next start.
    await fs.writeFile(path.join(path.dirname(lock), "gitdir"), "");
    await runCommand("git", ["-C", to, "worktree", "prune", "--expire", "now"]);
    expect(await exists(lock)).toBe(true);
    pruneBesideMove(state);
    await recoverProjectMoveFiles(record, false);
    mock.restore();
    await expectRegistered(from, tree);
  });

  test(`recovery of a committed ${route} takes the locks away`, async () => {
    const state = await fixture();
    const record = await stopAtPublication(state, forceCopy);
    await recoverProjectMoveFiles(record, true);
    await expectRegistered(state.to, state.tree);
  });

  test(`a ${route} leaves the lock somebody else has set`, async () => {
    const state = await fixture();
    const { from, to, tree, journal } = state;
    await runCommand("git", ["-C", from, "worktree", "lock", "--reason", "mine", tree]);
    pruneBesideMove(state);
    const refuse = async () => {
      throw new Error("publication refused");
    };
    const options = { projectId, forceCopy, journal };
    await expect(moveProjectFiles(from, to, refuse, options)).rejects.toThrow("refused");
    await expectRegistered(from, tree, "mine");
    await moveProjectFiles(from, to, async () => undefined, options);
    mock.restore();
    await expectRegistered(to, tree, "mine");
  });
}

test("a crash before the folder moved leaves no lock", async () => {
  const state = await fixture();
  const { from, to, tree, journal, records } = state;
  const rename = spyOn(fs, "rename").mockImplementation(() => new Promise(() => undefined));
  void moveProjectFiles(from, to, async () => undefined, { projectId, journal });
  while (!rename.mock.calls.length) await Bun.sleep(5);
  mock.restore();
  await recoverProjectMoveFiles(records.at(-1)!, false);
  await expectRegistered(from, tree);
});

test("recovery protects the worktrees of a move an older version began", async () => {
  const state = await fixture();
  const { from, to, tree } = state;
  const record = await stopAtPublication(state, false);
  const git = path.join(to, ".git");
  await fs.rm(path.join(git, "worktrees", path.basename(tree), "locked"));
  await fs.rm(path.join(git, "orkestrator-project-move"), { recursive: true });
  pruneBesideMove(state);
  await recoverProjectMoveFiles(record, false);
  mock.restore();
  await expectRegistered(from, tree);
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
  const git = path.join(from, ".git");
  await fs.writeFile(path.join(git, "worktrees", path.basename(tree), "gitdir"), "");
  await runCommand("git", ["-C", from, "worktree", "prune", "--expire", "now"]);
  await recoverProjectMoveFiles(records.at(-1)!, false);
  await expectRegistered(from, tree);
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
