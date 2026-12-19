import { afterEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCommand } from "../shell.js";
import {
  moveProjectFiles,
  recoverProjectMoveFiles,
  type ProjectMoveRecord,
} from "./project-move-files.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.chmod(root, 0o755).catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true });
  }
});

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
      { forceCopy: true, journal },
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
    await moveProjectFiles(from, to, async () => undefined, { forceCopy: true, journal }),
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
    { forceCopy, journal: state.journal },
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
