import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { entriesOf, ignore } from "./project-move-guard.js";
import { makeRecordsReadable, type ReaderBudget, takeRecordsAway } from "./project-move-readers.js";

/**
 * Moves a checkout by moving what is in it, never the folder itself.
 *
 * A `git worktree prune` looks for a worktree's record at its absolute path, and
 * deletes it by a path relative to the prune's own working directory. When the folder
 * is renamed the two no longer agree: the absolute path has just gone, so prune takes
 * the record for dead, whatever lock is on it, and deletes the live one, which moved
 * along with the working directory. Prune can be suspended in between for any time, so
 * nothing done after the rename makes up for it.
 *
 * Here the folder stays where it is until the move is final, and in it each worktree's
 * record with the two files prune decides by: `locked`, and `gitdir`, which names the
 * worktree. As long as the folder is there, prune finds a valid, locked record. It never
 * decides to delete one, so no such decision can be left over when the move is undone
 * and the contents return. A checkout that is moved for good has another folder, which
 * no process that was started before has as its working directory.
 *
 * What is left of a folder has to go in the end, but not while a prune is at work there:
 * {@link removeEmptiedCheckout} waits until none is, and otherwise leaves it for later.
 *
 * It cannot see a prune of another user, or one on another machine that shares the disk.
 * Such a prune can find a record gone. It may then delete by the absolute path, when it was
 * started in a linked worktree, and may be suspended until a checkout is at that path
 * again. It knows a record by the name it has read there, so a move also gives the records
 * names that nobody has seen ({@link newRecordNames}), and keeps Git from giving a former
 * name to another worktree ({@link reserveName}).
 */

const RECORD_FILES = ["locked", "gitdir"];
/**
 * Where a move deletes the emptied records of a checkout. Git does not look there. The
 * random id of the move is in the name, so that nothing else is ever taken for them.
 */
const emptiedRecords = (moveId: string) => `orkestrator-emptied-worktrees-${moveId}`;
/** The lock of a record that only keeps its name from being used again. */
const RESERVED = "Orkestrator keeps this name free after a project move";
const MOVED = /-moved-[0-9a-f]{8}$/;

/** The names of worktree records, `.git/worktrees/<name>`, before and after a move. */
export type RecordNames = [before: string, after: string][];

/** `names` is missing for a move of an older version, which kept every name. */
export type RecordMove = { moveId: string; names?: RecordNames };

function movedName(name: string, id: string): string {
  // In place of the suffix of an earlier move, so that names do not grow.
  const base = name.replace(MOVED, "");
  // A file name has at most 255 bytes.
  return `${Buffer.byteLength(base) > 200 ? "worktree" : base}-moved-${id}`;
}

/** Whether the folder is no worktree's record but one that {@link reserveName} made. */
async function isReservation(record: string): Promise<boolean> {
  const [file, ...others] = await entriesOf(record);
  if (others.length || file?.name !== "locked" || !file.isFile()) return false;
  return (await fs.readFile(path.join(record, "locked"), "utf8")).trim() === RESERVED;
}

/**
 * New names for the records of the checkout at `root`. Git finds a worktree by the links
 * between its record and its folder, whatever the record is called. Throws when a record
 * is not what Git makes: a link in place of a file or folder leads out of the checkout,
 * and the move would write there.
 */
export async function newRecordNames(root: string): Promise<RecordNames> {
  const records = path.join(root, ".git", "worktrees");
  const stat = await fs.lstat(records).catch(ignore("ENOENT"));
  if (stat && !stat.isDirectory()) throw new Error(`${records} is not a folder`);
  const entries = await entriesOf(records);
  const taken = new Set(entries.map(({ name }) => name));
  const names: RecordNames = [];
  for (const entry of entries) {
    const record = path.join(records, entry.name);
    if (!entry.isDirectory() || (await isReservation(record))) continue;
    await requireFile(path.join(record, "gitdir"));
    let after: string;
    do after = movedName(entry.name, randomBytes(4).toString("hex"));
    while (taken.has(after));
    taken.add(after);
    names.push([entry.name, after]);
  }
  return names;
}

/** Returns whether the file is there. Throws when something else is. */
async function requireFile(file: string): Promise<boolean> {
  const stat = await fs.lstat(file).catch(ignore("ENOENT"));
  if (stat && !stat.isFile()) throw new Error(`${file} is not a regular file`);
  return !!stat;
}

/**
 * The name, back in the original checkout, of a record that Git added to the moved one
 * before the move was undone. The same for each attempt to undo that move.
 */
function addedName(name: string, moveId: string, taken: Set<string>): string {
  for (let attempt = 0; ; attempt += 1) {
    const hash = createHash("sha256").update(`${moveId}/${attempt}/${name}`).digest("hex");
    const candidate = movedName(name, hash.slice(0, 8));
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Keeps Git from giving `name`, which a record has just lost, to a new worktree. A prune
 * that nobody could see (above) may still delete it at that path, whenever a checkout is
 * there again. So the reservation is a part of the checkout and moves with
 * it. Git takes the next free name for the worktree (`feature1`). It lists no worktree for
 * a record without `gitdir`, and does not prune it because of the lock.
 */
async function reserveName(records: string, name: string): Promise<void> {
  // Git never uses a random name again. And it has no other name for a worktree when a
  // number makes this one too long, so that adding one would fail.
  if (MOVED.test(name) || Buffer.byteLength(name) > 250) return;
  const record = path.join(records, name);
  await fs.mkdir(record).catch(ignore("EEXIST"));
  // From an attempt before a crash, or a worktree's.
  if ((await entriesOf(record)).length) return;
  await fs.writeFile(path.join(record, "locked"), `${RESERVED}\n`, { flag: "wx" });
}

/** The way back. */
export const formerRecordNames = (names?: RecordNames): RecordNames | undefined =>
  names?.map(([before, after]): RecordNames[number] => [after, before]);

async function isDirectory(folder: string): Promise<boolean> {
  return !!(await fs.lstat(folder).catch(ignore("ENOENT", "ENOTDIR")))?.isDirectory();
}

/** Makes the folder unless it is there, with the permissions of `model`. */
export async function makeFolderLike(model: string, folder: string): Promise<void> {
  const { mode } = await fs.stat(model);
  try {
    await fs.mkdir(folder);
  } catch (error) {
    ignore("EEXIST")(error as NodeJS.ErrnoException);
    return;
  }
  await fs.chmod(folder, mode & 0o7777);
}

/** Moves one entry. Returns the new name of what somebody has put in its place meanwhile. */
async function moveEntry(from: string, to: string, name: string): Promise<string | undefined> {
  const source = path.join(from, name);
  const target = path.join(to, name);
  const stat = await fs.lstat(source).catch(ignore("ENOENT"));
  if (!stat) return undefined;
  let aside: string | undefined;
  if (await fs.lstat(target).catch(ignore("ENOENT"))) {
    aside = `${target}.written-during-move-${Date.now().toString(36)}`;
    await fs.rename(target, aside);
  }
  try {
    await fs.rename(source, target);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // A temporary file its owner has just removed.
    if (code === "ENOENT" && !(await fs.lstat(source).catch(ignore("ENOENT")))) return aside;
    const readOnly = stat.isDirectory() && !(stat.mode & 0o200);
    if (!readOnly || (code !== "EACCES" && code !== "EPERM")) throw error;
    // A folder's `..` changes with its parent, which takes write access to the folder.
    await fs.chmod(source, (stat.mode & 0o7777) | 0o200);
    try {
      await fs.rename(source, target);
    } catch (failure) {
      await fs.chmod(source, stat.mode & 0o7777).catch(() => undefined);
      throw failure;
    }
    await fs.chmod(target, stat.mode & 0o7777);
  }
  return aside;
}

/**
 * What the `gitdir` file of the record at `record` says, valid from anywhere. A relative
 * link is right only at its place, and Git cannot find the worktree of a renamed record
 * without it. `git worktree repair` makes it relative again where that is configured.
 */
function absoluteLink(record: string, content: Buffer): Buffer {
  const link = content.toString().trimEnd();
  if (!link || path.isAbsolute(link)) return content;
  return Buffer.from(`${path.resolve(record, link)}\n`);
}

async function copyMissing(record: string, target: string, name: string): Promise<void> {
  const [source, copy] = [path.join(record, name), path.join(target, name)];
  const stat = await fs.lstat(source).catch(ignore("ENOENT"));
  if (!stat?.isFile() || (await fs.lstat(copy).catch(ignore("ENOENT")))) return;
  const content = await fs.readFile(source);
  // A copy and not a link: `git worktree repair` writes into the file.
  await fs.writeFile(copy, name === "gitdir" ? absoluteLink(record, content) : content, {
    flag: "wx",
  });
  await fs.chmod(copy, stat.mode & 0o7777);
}

/**
 * Gives the records in `copy`, a full copy of the checkout at `from` that Git does not
 * know of yet, their new names, as {@link transferCheckout} does. Never writes through a
 * link: a copy has the links of the original, which lead to the same files.
 */
export async function renameCopiedRecords(
  from: string,
  copy: string,
  names: RecordNames,
): Promise<void> {
  const [records, copied] = [from, copy].map((root) => path.join(root, ".git", "worktrees"));
  // Git removes the folder with the last worktree.
  if (!(await fs.lstat(copied!).catch(ignore("ENOENT")))) return;
  if (!(await isDirectory(copied!))) throw new Error(`${copied} is not a folder`);
  for (const [before, after] of names) {
    const target = path.join(copied!, after);
    try {
      await fs.rename(path.join(copied!, before), target);
    } catch (error) {
      // Its worktree was removed since the names were chosen.
      ignore("ENOENT")(error as NodeJS.ErrnoException);
      continue;
    }
    if (!(await isDirectory(target))) throw new Error(`${target} is not a folder`);
    await reserveName(copied!, before);
    const gitdir = path.join(target, "gitdir");
    if (!(await requireFile(gitdir))) continue;
    const content = await fs.readFile(gitdir);
    const link = absoluteLink(path.join(records!, before), content);
    if (link.equals(content)) continue;
    const { mode } = await fs.lstat(gitdir);
    const written = `${gitdir}.${randomBytes(4).toString("hex")}`;
    await fs.writeFile(written, link, { flag: "wx" });
    await fs.chmod(written, mode & 0o7777);
    await fs.rename(written, gitdir);
  }
}

/**
 * Moves the contents of the checkout at `from` into the folder `to` on the same disk.
 * What stays behind is taken away by {@link removeEmptiedCheckout}. It can be run again
 * after a crash, in either direction: each entry is in one of the two places. `head`
 * says when `.git/HEAD` moves: first, so that Git no longer takes `from` for a
 * repository, or last, so that it does not take `to` for one before all of it is there.
 *
 * A record that is not in `names` was added since they were chosen. On the way out that
 * stops the move, before the record is touched. On the way back it gets a name of its own.
 *
 * Returns what others have written to `to` under a name that was moved there. It is
 * kept under another name.
 */
export async function transferCheckout(
  from: string,
  to: string,
  head: "first" | "last",
  { moveId, names }: RecordMove,
): Promise<string[]> {
  const known = new Map(names);
  const taken = new Set(known.values());
  const nameAt = (name: string) => {
    if (!names) return name;
    const mapped = known.get(name);
    if (mapped) return mapped;
    if (head === "first") throw new Error(`Git added the worktree record ${name} meanwhile`);
    return addedName(name, moveId, taken);
  };
  const aside: string[] = [];
  const move = async (source: string, target: string, name: string) => {
    const kept = await moveEntry(source, target, name);
    if (kept) aside.push(kept);
  };
  const [git, targetGit] = [path.join(from, ".git"), path.join(to, ".git")];
  const hasGit = await isDirectory(git);
  await makeFolderLike(from, to);
  if (hasGit) {
    await makeFolderLike(git, targetGit);
    if (head === "first") await move(git, targetGit, "HEAD");
    const records = path.join(git, "worktrees");
    const targetRecords = path.join(targetGit, "worktrees");
    if (await isDirectory(records)) await makeFolderLike(records, targetRecords);
    for (const entry of await entriesOf(records)) {
      if (!entry.isDirectory()) {
        await move(records, targetRecords, entry.name);
        continue;
      }
      const record = path.join(records, entry.name);
      // The reservation of a name that a record gets back, perhaps a half-written one.
      const linked = await fs.lstat(path.join(record, "gitdir")).catch(ignore("ENOENT"));
      if (!linked && taken.has(entry.name)) continue;
      const name = (await isReservation(record)) ? entry.name : nameAt(entry.name);
      const target = path.join(targetRecords, name);
      await makeFolderLike(record, target);
      for (const file of RECORD_FILES) await copyMissing(record, target, file);
      for (const file of await entriesOf(record))
        if (!RECORD_FILES.includes(file.name)) await move(record, target, file.name);
      if (name !== entry.name && !taken.has(entry.name))
        await reserveName(targetRecords, entry.name);
    }
    const staying = ["worktrees", "HEAD", emptiedRecords(moveId)];
    for (const { name } of await entriesOf(git))
      if (!staying.includes(name)) await move(git, targetGit, name);
  }
  for (const { name } of await entriesOf(from))
    if (name !== ".git" || !hasGit) await move(from, to, name);
  if (hasGit && head === "last") await move(git, targetGit, "HEAD");
  return aside;
}

/** Whether nothing is left in the record but the files that a move leaves there. */
async function isEmptied(record: string): Promise<boolean> {
  if (!(await isDirectory(record))) return false;
  return (await entriesOf(record)).every(
    (file) => file.isFile() && RECORD_FILES.includes(file.name),
  );
}

/** Whether a folder of records is there, and nothing but emptied ones in it. */
async function holdsOnlyEmptiedRecords(records: string): Promise<boolean> {
  if (!(await isDirectory(records))) return false;
  for (const { name } of await entriesOf(records))
    if (!(await isEmptied(path.join(records, name)))) return false;
  return true;
}

const removeIfEmpty = (folder: string) =>
  fs.rmdir(folder).catch(ignore("ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"));

/** Leaves alone what is no emptied record, and never follows a link. */
async function deleteEmptiedRecords(records: string): Promise<void> {
  if (!(await isDirectory(records))) return;
  for (const { name } of await entriesOf(records)) {
    const record = path.join(records, name);
    // With something else in it, it keeps its lock and its link as well.
    if (!(await isEmptied(record))) continue;
    for (const file of RECORD_FILES) await fs.rm(path.join(record, file), { force: true });
    await removeIfEmpty(record);
  }
  await removeIfEmpty(records);
}

/**
 * Removes the folder a checkout was moved out of. Never anything that was written there
 * since: returns whether the folder is gone. It can be run again after a crash.
 *
 * A `git worktree prune` that is at work there finds every record complete and locked, for
 * as long as it takes: see `project-move-readers.ts`. Throws, with all records in place,
 * when one does not come to its end. The caller then keeps its journal and tries again.
 *
 * `worktrees` leaves in one rename and is deleted under a name that Git does not know. Not
 * record by record: prune takes a record that is missing from the folder for dead.
 */
export async function removeEmptiedCheckout(
  root: string,
  moveId: string,
  budget: ReaderBudget,
): Promise<boolean> {
  const git = path.join(root, ".git");
  // A checkout, and not what is left of one.
  if (await fs.lstat(path.join(git, "HEAD")).catch(ignore("ENOENT", "ENOTDIR"))) return false;
  const records = path.join(git, "worktrees");
  const emptied = path.join(git, emptiedRecords(moveId));
  // From a clean-up that was interrupted.
  await reopenCheckoutRecords(root, moveId);
  await deleteEmptiedRecords(emptied);
  // Otherwise all of them stay, and with them their locks. Also when something
  // is at the new name: a record that was written to, or somebody else's link.
  const taken = await fs.lstat(emptied).catch(ignore("ENOENT", "ENOTDIR"));
  if (!taken && (await holdsOnlyEmptiedRecords(records))) {
    await takeRecordsAway(records, emptied, budget);
    await deleteEmptiedRecords(emptied);
  }
  for (const folder of [git, root]) await removeIfEmpty(folder);
  return !(await fs.lstat(root).catch(ignore("ENOENT")));
}

/** After a crash: a checkout in which {@link retireCheckoutRecords} was interrupted. */
export async function reopenCheckoutRecords(root: string, moveId: string): Promise<void> {
  const git = path.join(root, ".git");
  for (const { name } of await entriesOf(git))
    if (name === "worktrees" || name.startsWith(emptiedRecords(moveId)))
      await makeRecordsReadable(path.join(git, name));
}

/**
 * Before a whole checkout that the project no longer uses is deleted: its records leave
 * first, as in {@link removeEmptiedCheckout}, so that no prune finds one half deleted.
 * Returns the new name of their folder in `.git`, if there was one.
 */
export async function retireCheckoutRecords(
  root: string,
  moveId: string,
  budget: ReaderBudget,
): Promise<string | undefined> {
  await reopenCheckoutRecords(root, moveId);
  const git = path.join(root, ".git");
  const records = path.join(git, "worktrees");
  if (!(await isDirectory(records))) return undefined;
  // Not a name that an earlier attempt has used.
  const retired = `${emptiedRecords(moveId)}-${randomBytes(4).toString("hex")}`;
  await takeRecordsAway(records, path.join(git, retired), budget);
  return retired;
}

/** Undoes {@link retireCheckoutRecords} when the checkout is to be kept after all. */
export async function restoreCheckoutRecords(root: string, retired: string): Promise<void> {
  const git = path.join(root, ".git");
  await fs.rename(path.join(git, retired), path.join(git, "worktrees"));
}
