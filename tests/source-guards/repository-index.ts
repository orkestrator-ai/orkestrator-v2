import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";

/**
 * One listing of the repository and one read per file, shared by every
 * repository-wide guard (`scripts/guards.ts`). Each guard used to walk the
 * tree and read its files itself, so a guard run cost a dozen walks.
 *
 * The listing is `git ls-files -co --exclude-standard`: tracked files plus
 * untracked ones that are not ignored, which is what a commit could contain.
 * Dependencies, build output and other ignored paths are never listed.
 */
export interface SourceIndex {
  /** Repository-relative, `/`-separated, sorted. May name a tracked file deleted from the working tree. */
  readonly files: readonly string[];
  /**
   * The file's text, or `null` when it is not a regular file in the working
   * tree (deleted, a directory, or a symbolic link, which is never followed).
   */
  read(relative: string): string | null;
  /**
   * Whether the working tree holds anything at the path: a file, a directory or
   * a symbolic link itself, dangling or not. Tells an entry `read` will not
   * open from one that is gone.
   */
  exists(relative: string): boolean;
}

/** What Git has staged for a file whose working copy differs from it. */
export interface StagedEntry {
  /** The staged text, or a symbolic link's target. `null` when it was not asked for. */
  readonly text: string | null;
  readonly isLink: boolean;
}

/**
 * Everything a commit would publish, for a guard that looks for what must not
 * leave the machine: `read` alone shows neither where a link points nor what
 * is staged under a working copy that has since changed.
 */
export interface CommitIndex extends SourceIndex {
  /** Where a symbolic link points, as Git stores it; `null` for anything else. Never opens the target. */
  linkTarget(relative: string): string | null;
  /**
   * The files whose staged content differs from the working tree, those deleted
   * from it included. Reads the text of links and of the files `reads` accepts.
   */
  staged(reads: (relative: string) => boolean): ReadonlyMap<string, StagedEntry>;
}

export class RepositoryIndex implements CommitIndex {
  private readonly sources = new Map<string, string | null>();

  constructor(
    readonly root: string,
    readonly files: readonly string[],
  ) {}

  /** The listing Git gives for `root`, in one `git ls-files` call. */
  static fromGit(root: string): RepositoryIndex {
    const result = spawnSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    if (result.status !== 0)
      throw new Error(`git ls-files failed in ${root}: ${result.stderr || result.error?.message}`);
    const files = [...new Set(result.stdout.split("\0").filter((file) => file.length > 0))].sort();
    return new RepositoryIndex(root, files);
  }

  /**
   * Every regular file under `root`, without Git: the guards' fixture tests
   * build trees in temporary directories. Skips `node_modules`, `dist` and
   * `.git`, and never follows a directory symlink.
   */
  static fromWalk(root: string): RepositoryIndex {
    const files: string[] = [];
    const visit = (relativeDirectory: string): void => {
      const entries = readdirSync(path.join(root, relativeDirectory), { withFileTypes: true });
      for (const entry of entries) {
        const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!WALK_SKIPPED_DIRECTORIES.has(entry.name)) visit(relative);
        } else if (entry.isFile()) {
          files.push(relative);
        }
      }
    };
    visit("");
    return new RepositoryIndex(root, files.sort());
  }

  read(relative: string): string | null {
    if (this.sources.has(relative)) return this.sources.get(relative)!;
    let source: string | null = null;
    const absolute = path.join(this.root, relative);
    try {
      if (lstatSync(absolute).isFile()) source = readFileSync(absolute, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    this.sources.set(relative, source);
    return source;
  }

  exists(relative: string): boolean {
    return lstatSync(path.join(this.root, relative), { throwIfNoEntry: false }) !== undefined;
  }

  linkTarget(relative: string): string | null {
    const absolute = path.join(this.root, relative);
    const isLink = lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
    return isLink ? readlinkSync(absolute) : null;
  }

  staged(reads: (relative: string) => boolean): ReadonlyMap<string, StagedEntry> {
    // `git diff` compares the index with the working tree, and unlike
    // `diff-files` leaves out a file that only has a new modification time.
    const options =
      "--raw -z --no-abbrev --no-renames --no-ext-diff --relative --ignore-submodules";
    const fields = this.git(["diff", ...options.split(" ")])
      .toString("utf8")
      .split("\0");
    const changed: { file: string; isLink: boolean; blob: string | null }[] = [];
    // Each entry is `:<staged mode> <mode> <staged blob> <blob> <status>`, then the path.
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const [mode, , blob] = fields[at]!.slice(1).split(" ");
      // All zeros: nothing is staged (an unmerged path, or `git add -N`).
      if (!blob || /^0+$/.test(blob)) continue;
      const file = fields[at + 1]!;
      const isLink = mode === "120000";
      changed.push({ file, isLink, blob: isLink || reads(file) ? blob : null });
    }
    const texts = this.blobs(changed.flatMap(({ blob }) => (blob === null ? [] : [blob])));
    return new Map(
      changed.map(({ file, isLink, blob }) => [
        file,
        { isLink, text: blob === null ? null : texts.get(blob)! },
      ]),
    );
  }

  /** The text of each blob, in one `git cat-file` call. */
  private blobs(ids: readonly string[]): Map<string, string> {
    const texts = new Map<string, string>();
    if (ids.length === 0) return texts;
    const output = this.git(["cat-file", "--batch"], `${ids.join("\n")}\n`);
    let at = 0;
    for (const id of ids) {
      // `<id> blob <size>`, a newline, the content, a newline.
      const headerEnd = output.indexOf("\n", at);
      const size = / blob (\d+)$/.exec(output.toString("utf8", at, headerEnd))?.[1];
      if (size === undefined) throw new Error(`git cat-file gave no blob for ${id}`);
      const start = headerEnd + 1;
      const end = start + Number(size);
      texts.set(id, output.toString("utf8", start, end));
      at = end + 1;
    }
    return texts;
  }

  private git(args: readonly string[], input = ""): Buffer {
    const result = spawnSync("git", ["--no-optional-locks", ...args], {
      cwd: this.root,
      input,
      maxBuffer: 256 * 1024 * 1024,
    });
    if (result.status !== 0)
      throw new Error(
        `git ${args[0]} failed in ${this.root}: ${result.stderr?.toString() || result.error?.message}`,
      );
    return result.stdout;
  }

  /** Files equal to `prefix` or beneath it, as `git ls-files -- <prefix>` lists them. */
  under(prefix: string): string[] {
    const directory = `${prefix.replace(/\/+$/, "")}/`;
    return this.files.filter((file) => file === prefix || file.startsWith(directory));
  }
}

const WALK_SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(["node_modules", "dist", ".git"]);

/** Whether any directory on `relative`'s path is one of `names`. */
export function underDirectoryNamed(relative: string, names: ReadonlySet<string>): boolean {
  const segments = relative.split("/");
  segments.pop();
  return segments.some((segment) => names.has(segment));
}
