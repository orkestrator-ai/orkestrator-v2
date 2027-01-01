import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { withDockerScript } from "../../tests/container-lifecycle-fixtures.js";
import { stagedProjectFileTarget } from "./containers/project-seed-files.js";
import {
  decideWorktreeFiles,
  formatListedFileDecision,
  leaveContainerFilesToGit,
  projectCopiesLabelArguments,
  type ProjectCopies,
  readContainerProjectCopies,
  readProjectCopies,
  readSettledProjectCopies,
} from "./listed-project-files.js";
import { commit, git, TemporaryRepositories } from "./merge-decisions/git-test-support.js";

const repositories = new TemporaryRepositories();
afterAll(() => repositories.removeAll());

let project: string;
const write = (file: string, contents: string, root = project) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), contents);
};
beforeEach(() => {
  project = repositories.folder();
  git(project, "init", "-q", "-b", "main");
  commit(project, { "a.md": "a\n", "b.md": "b\n", ".gitignore": "ignored.json\n" });
});

describe("the project folder's copies", () => {
  const unchanged = async (files: string[], seeded: string[] = []) =>
    (await readProjectCopies(project, files, seeded)).unchanged;

  test("a file of which only the time changed is unchanged, and the index is not rewritten", async () => {
    commit(project, { "key.bin": "a\0b", "edited.bin": "a\0b" });
    symlinkSync("a.md", path.join(project, "link"));
    git(project, "add", "link");
    git(project, "commit", "-qm", "link");
    for (const file of ["a.md", "key.bin", "edited.bin"]) {
      utimesSync(path.join(project, file), 1_000_000, 1_000_000);
    }
    // The same link again, with a new time.
    rmSync(path.join(project, "link"));
    symlinkSync("a.md", path.join(project, "link"));
    write("edited.bin", "a\0c");
    const index = path.join(project, ".git", "index");
    const before = { bytes: readFileSync(index), time: statSync(index, { bigint: true }).mtimeNs };

    expect(await unchanged(["a.md", "b.md", "key.bin", "edited.bin", "link"])).toEqual([
      "a.md",
      "b.md",
      "key.bin",
      "link",
    ]);

    expect(readFileSync(index).equals(before.bytes)).toBe(true);
    expect(statSync(index, { bigint: true }).mtimeNs).toBe(before.time);
  });

  test("an edit counts as the user's, staged or not", async () => {
    write("a.md", "mine\n");
    write("b.md", "mine\n");
    git(project, "add", "b.md");
    expect(await unchanged(["a.md", "b.md"])).toEqual([]);
  });

  test("an edit put back to the commit is no change", async () => {
    write("a.md", "mine\n");
    write("a.md", "a\n");
    expect(await unchanged(["a.md"])).toEqual(["a.md"]);
  });

  test("a file neither the commit nor the index has is told apart from a changed one", async () => {
    write("untracked.json", "{}\n");
    write("ignored.json", "{}\n");
    write("added.json", "{}\n");
    git(project, "add", "added.json");
    write("a.md", "mine\n");
    const files = ["untracked.json", "ignored.json", "added.json", "a.md"];
    expect(await readProjectCopies(project, files)).toMatchObject({
      unchanged: [],
      changed: ["added.json", "a.md"],
      untracked: ["untracked.json", "ignored.json"],
    });
  });

  for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
    test(`a change hidden with ${flag} is still found`, async () => {
      git(project, "update-index", flag, "a.md", "b.md");
      write("a.md", "hidden change\n");
      expect(git(project, "status", "--porcelain")).toBe("");
      expect(await unchanged(["a.md", "b.md"])).toEqual(["b.md"]);
    });

    test(`a link marked ${flag} is compared by where it points`, async () => {
      symlinkSync("a.md", path.join(project, "same"));
      symlinkSync("a.md", path.join(project, "moved"));
      git(project, "add", ".");
      git(project, "commit", "-qm", "links");
      git(project, "update-index", flag, "same", "moved");
      rmSync(path.join(project, "moved"));
      symlinkSync("b.md", path.join(project, "moved"));
      expect(await unchanged(["same", "moved"])).toEqual(["same"]);
    });
  }

  test("a name with pattern characters means only that file", async () => {
    commit(project, { "[ab].md": "x\n" });
    write("a.md", "mine\n");
    expect(await unchanged(["[ab].md"])).toEqual(["[ab].md"]);
  });

  test("a file only another machine sent holds no change, and one nobody has is missing", async () => {
    expect(await readProjectCopies(project, ["seeded.md", "missing.md"], ["seeded.md"])).toEqual({
      unchanged: ["seeded.md"],
      changed: [],
      untracked: [],
      unknown: [],
      missing: ["missing.md"],
      filtered: [],
    });
  });

  test("a folder that is no repository gives no answer", async () => {
    const folder = repositories.folder();
    write("a.md", "a\n", folder);
    expect(await readProjectCopies(folder, ["a.md"])).toEqual({
      unchanged: [],
      changed: [],
      untracked: [],
      unknown: ["a.md"],
      missing: [],
      filtered: [],
    });
  });
});

describe("a file that a Git filter stores in another form", () => {
  /** `.env` is readable here and stored encrypted, as git-crypt keeps it. */
  const encrypt = () => {
    git(project, "config", "filter.vault.clean", "sed s/^plain:/stored:/");
    git(project, "config", "filter.vault.smudge", "sed s/^stored:/plain:/");
    commit(project, {
      ".gitattributes": "*.env filter=vault\nlink filter=vault\n",
      ".env": "plain:1\n",
      // Still locked: these are the bytes the commit has.
      "locked.env": "stored:2\n",
    });
    expect(git(project, "cat-file", "-p", "HEAD:.env")).toBe("stored:1");
  };

  test("is told apart for a container only, and only when the bytes differ", async () => {
    encrypt();
    symlinkSync("a.md", path.join(project, "link"));
    git(project, "add", "link");
    git(project, "commit", "-qm", "link");
    const files = [".env", "locked.env", "a.md", "link", "sent.env"];
    const none = { changed: [], untracked: [], unknown: [], missing: [] };
    expect(await readContainerProjectCopies(project, files, ["sent.env"])).toEqual({
      ...none,
      unchanged: ["locked.env", "a.md", "link"],
      filtered: [".env", "sent.env"],
    });
    // A local worktree has the project's own filters.
    expect(await readProjectCopies(project, files, ["sent.env"])).toEqual({
      ...none,
      unchanged: files,
      filtered: [],
    });
  });

  test("is the user's own once it is edited", async () => {
    encrypt();
    write(".env", "plain:mine\n");
    expect(await readContainerProjectCopies(project, [".env"])).toMatchObject({
      changed: [".env"],
      filtered: [],
    });
  });

  test("an untracked file is filtered too, and any other is recorded as a Git object", async () => {
    encrypt();
    write("new.env", "plain:3\n");
    write("ignored.json", "{}\n");
    symlinkSync("a.md", path.join(project, "new-link"));
    mkdirSync(path.join(project, "directory"));
    const files = ["new.env", "ignored.json", "new-link", "directory"];
    const copies = await readContainerProjectCopies(project, files);
    expect(copies).toMatchObject({ untracked: files.slice(1), filtered: ["new.env"] });
    symlinkSync("a.md", path.join(project, "same-link"));
    git(project, "add", "-f", "ignored.json", "same-link");
    expect(copies.untrackedObjects).toEqual(
      new Map([
        ["ignored.json", git(project, "rev-parse", ":ignored.json")],
        ["new-link", git(project, "rev-parse", ":same-link")],
      ]),
    );
  });

  test("a folder that is no repository still leaves another machine's file to Git", async () => {
    const folder = repositories.folder();
    write("a.md", "a\n", folder);
    expect(await readContainerProjectCopies(folder, ["a.md", "sent.md"], ["sent.md"])).toEqual({
      unchanged: ["sent.md"],
      changed: [],
      untracked: [],
      unknown: ["a.md"],
      missing: [],
      filtered: [],
    });
  });
});

describe("files read together with Git's answer about them", () => {
  /** Reads `a.md` and `b.md`; `save` runs between a read and Git's answer. */
  const settled = async (save: (attempt: number) => void) => {
    let attempt = 0;
    const { files, copies } = await readSettledProjectCopies(
      async () => ({
        accepted: ["a.md", "b.md"].map((name) => ({
          name,
          contents: readFileSync(path.join(project, name)),
        })),
      }),
      ({ accepted }) => {
        save((attempt += 1));
        return readProjectCopies(
          project,
          accepted.map(({ name }) => name),
        );
      },
    );
    return { attempt, contents: files.accepted.map(({ contents }) => String(contents)), copies };
  };

  test("a file saved in between is read again, so the bytes are the ones Git saw", async () => {
    const { attempt, contents, copies } = await settled((n) => {
      if (n === 1) write("a.md", "mine\n");
    });
    expect(attempt).toBe(2);
    expect(contents).toEqual(["mine\n", "b\n"]);
    expect(copies).toMatchObject({ unchanged: ["b.md"], changed: ["a.md"], unknown: [] });
  });

  test("a file that never settles is unknown, and the others keep their answer", async () => {
    const { attempt, copies } = await settled((n) => write("a.md", `mine ${n}\n`));
    expect(attempt).toBe(3);
    expect(copies).toMatchObject({ unchanged: ["b.md"], changed: [], unknown: ["a.md"] });
  });
});

describe("a local worktree", () => {
  test("only what its own commit tracks is decided", async () => {
    const worktree = repositories.folder();
    git(worktree, "init", "-q", "-b", "main");
    commit(worktree, { "a.md": "newer\n" });
    write("untracked.json", "{}\n");
    expect(
      await decideWorktreeFiles(project, worktree, ["a.md", "b.md", "untracked.json"], []),
    ).toEqual({ leftToGit: ["a.md"], userVersion: [], untracked: [], unknown: [] });
  });

  describe("whose project folder is from before the files were tracked", () => {
    /** The commit's history has `one`, `two` and `three` for each file; the folder ignores them. */
    const predating = (files: string[]) => {
      const worktree = repositories.folder();
      git(worktree, "init", "-q", "-b", "main");
      commit(worktree, { "a.md": "a\n" });
      for (const contents of ["one\n", "two\n", "three\n"]) {
        commit(worktree, Object.fromEntries(files.map((file) => [file, contents])));
      }
      write(".gitignore", "docs/\n");
      return worktree;
    };

    test("an older or current version is left to Git, and any other contents are used", async () => {
      const files = ["docs/first.md", "docs/[2].md", "docs/current.md", "docs/mine.md"];
      const worktree = predating(files);
      write("docs/first.md", "one\n");
      write("docs/[2].md", "two\n");
      write("docs/current.md", "three\n");
      write("docs/mine.md", "mine\n");
      const decision = await decideWorktreeFiles(project, worktree, files, []);
      expect(decision).toEqual({
        leftToGit: files.slice(0, 3),
        userVersion: [],
        untracked: ["docs/mine.md"],
        unknown: [],
      });
      expect(formatListedFileDecision(decision).at(-1)).toContain(
        "Copied docs/mine.md from the project folder: the folder's own commit does not have",
      );
    });

    test("contents that only another path had are the user's", async () => {
      const worktree = predating(["docs/x.md"]);
      commit(worktree, { "docs/y.md": "other\n" });
      write("docs/x.md", "other\n");
      const decision = await decideWorktreeFiles(project, worktree, ["docs/x.md", "docs/y.md"], []);
      expect(decision).toMatchObject({ leftToGit: ["docs/y.md"], untracked: ["docs/x.md"] });
    });

    test("versions from a merged branch and from a resolved conflict count", async () => {
      const files = ["docs/branch.md", "docs/resolved.md"];
      const worktree = predating(files);
      git(worktree, "checkout", "-qb", "side");
      commit(worktree, Object.fromEntries(files.map((file) => [file, "side\n"])));
      git(worktree, "checkout", "-q", "main");
      commit(worktree, Object.fromEntries(files.map((file) => [file, "main\n"])));
      git(worktree, "merge", "-q", "-s", "ours", "--no-commit", "side");
      commit(worktree, { "docs/resolved.md": "resolved\n" });
      commit(worktree, Object.fromEntries(files.map((file) => [file, "after\n"])));
      write("docs/branch.md", "side\n");
      write("docs/resolved.md", "resolved\n");
      expect(await decideWorktreeFiles(project, worktree, files, [])).toMatchObject({
        leftToGit: files,
      });
    });

    test("the user's Git settings do not change the answer", async () => {
      const worktree = predating(["docs/x.md"]);
      git(worktree, "config", "log.follow", "true");
      git(worktree, "config", "log.showSignature", "true");
      git(worktree, "config", "log.diffMerges", "combined");
      write("docs/x.md", "one\n");
      expect(await decideWorktreeFiles(project, worktree, ["docs/x.md"], [])).toMatchObject({
        leftToGit: ["docs/x.md"],
      });
    });

    test("a copy Git cannot read is unknown, and the others keep their answer", async () => {
      const files = ["docs/old.md", "docs/unread.md", "docs/mine.md"];
      const worktree = predating(files);
      commit(worktree, { ".gitattributes": "docs/unread.md filter=broken\n" });
      git(worktree, "config", "filter.broken.clean", "false");
      git(worktree, "config", "filter.broken.required", "true");
      write("docs/old.md", "one\n");
      write("docs/unread.md", "one\n");
      write("docs/mine.md", "mine\n");
      expect(await decideWorktreeFiles(project, worktree, files, [])).toEqual({
        leftToGit: ["docs/old.md"],
        userVersion: [],
        untracked: ["docs/mine.md"],
        unknown: ["docs/unread.md"],
      });
    });

    test("the environment's attributes decide the stored form", async () => {
      const worktree = predating(["docs/x.md"]);
      commit(worktree, { ".gitattributes": "docs/* text eol=lf\n" });
      write("docs/x.md", "one\r\n");
      expect(await decideWorktreeFiles(project, worktree, ["docs/x.md"], [])).toMatchObject({
        leftToGit: ["docs/x.md"],
      });
    });
  });

  test("a version that an up-to-date folder's user put back is still the user's", async () => {
    commit(project, { "a.md": "newer\n" });
    write("a.md", "a\n");
    const worktree = path.join(repositories.folder(), "tree");
    git(project, "worktree", "add", "-q", "--detach", worktree);
    expect(await decideWorktreeFiles(project, worktree, ["a.md"], [])).toMatchObject({
      leftToGit: [],
      userVersion: ["a.md"],
    });
  });

  test("an older version that the user staged after its removal is still the user's", async () => {
    commit(project, { "a.md": "newer\n" });
    const branch = git(project, "rev-parse", "HEAD");
    git(project, "rm", "-q", "a.md");
    git(project, "commit", "-qm", "remove");
    write("a.md", "a\n");
    const worktree = path.join(repositories.folder(), "tree");
    git(project, "worktree", "add", "-q", "--detach", worktree, branch);
    const decide = () => decideWorktreeFiles(project, worktree, ["a.md"], []);
    expect(await decide()).toMatchObject({ leftToGit: ["a.md"], userVersion: [] });
    git(project, "add", "a.md");
    expect(await decide()).toMatchObject({ leftToGit: [], userVersion: ["a.md"] });
  });

  test("a tracked file is copied and reported when the project folder has no answer", async () => {
    const folder = repositories.folder();
    write("a.md", "a\n", folder);
    const decision = await decideWorktreeFiles(folder, project, ["a.md", "local.json"], []);
    expect(decision).toEqual({ leftToGit: [], userVersion: [], untracked: [], unknown: ["a.md"] });
    expect(formatListedFileDecision(decision)).toEqual([
      expect.stringContaining("Copied a.md from the project folder: Git could not say"),
    ]);
  });
});

describe("a container", () => {
  /** Fake Docker: the labels creation recorded, and a real clone as `/workspace`. */
  const script = (labels: Record<string, string>, extra = "") => `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
${extra}
case "$*" in
  inspect*) printf '%s\\n' '${JSON.stringify(labels)}' ;;
  *ls-tree*|*full-history*) shift 6; exec git --literal-pathspecs -C '${project}' "$@" ;;
esac
`;
  const labels = (copies: Partial<ProjectCopies>) =>
    Object.fromEntries(
      projectCopiesLabelArguments({
        unchanged: [],
        changed: [],
        untracked: [],
        unknown: [],
        missing: [],
        filtered: [],
        ...copies,
      })
        .filter((argument) => argument !== "--label")
        .map((label) => [label.slice(0, label.indexOf("=")), label.slice(label.indexOf("=") + 1)]),
    );

  test("drops the staged copies of files its commit tracks, and only those", async () => {
    commit(project, { "dir/x,y=[1].md": "x\n", ".env": "A=1\n", "opencode.json": "{}\n" });
    const recorded = labels({
      unchanged: ["a.md", "gone.md", "dir/x,y=[1].md", ".env", "opencode.json"],
      changed: [".gitignore", "secret.json"],
      unknown: ["b.md", "other.md"],
    });
    await withDockerScript(script(recorded), async (log) => {
      const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
      expect(decision).toEqual({
        leftToGit: ["a.md", "dir/x,y=[1].md", ".env", "opencode.json"],
        userVersion: [".gitignore"],
        untracked: [],
        unknown: ["b.md"],
        filtered: [],
        notDropped: [],
        undecided: false,
      });
      const drop = (await log.read()).slice((await log.read()).indexOf("--user root box sh -c"));
      expect(drop).toContain("-path /project-files/a.md");
      expect(drop).toContain("-path /project-files/dir/x,y=\\[1\\].md");
      expect(drop).toContain("-path /project-env/.env");
      expect(drop).toContain("-path /run/orkestrator-inputs/project-env/.env");
      expect(drop).toContain("-path /opencode-project-json");
      expect(drop).not.toContain("gone.md");
      expect(drop).not.toContain("b.md");
    });
  });

  test("drops an untracked copy that is an older version, and keeps and names any other", async () => {
    const files = ["old.md", "mine.md", "unread.md"];
    commit(project, Object.fromEntries(files.map((file) => [file, "old\n"])));
    const old = git(project, "rev-parse", "HEAD:old.md");
    commit(project, Object.fromEntries(files.map((file) => [file, "new\n"])));
    const recorded = labels({
      untracked: [...files, "secret.json"],
      untrackedObjects: new Map([
        ["old.md", old],
        ["mine.md", "1".repeat(40)],
        ["secret.json", old],
      ]),
    });
    await withDockerScript(script(recorded), async (log) => {
      const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
      expect(decision).toMatchObject({
        leftToGit: ["old.md"],
        userVersion: [],
        untracked: ["mine.md"],
        unknown: ["unread.md"],
      });
      expect(await log.read()).toContain("-path /project-files/old.md");
      expect(await log.read()).not.toContain("-path /project-files/mine.md");
      expect(formatListedFileDecision(decision)).toEqual([
        expect.stringContaining("Left old.md to Git"),
        expect.stringContaining("Copied mine.md from the project folder: the folder's own commit"),
        expect.stringContaining("Copied unread.md from the project folder: Git could not say"),
      ]);
    });
    // Without the history nothing is claimed about an untracked copy.
    const failing = script(recorded, `case "$*" in *full-history*) exit 1 ;; esac`);
    await withDockerScript(failing, async (log) => {
      const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
      expect(decision).toMatchObject({ leftToGit: [], untracked: [], unknown: files });
      expect(decision.error).toBeDefined();
      expect(await log.read()).not.toContain("-delete");
    });
  });

  test("keeps and names the copy of a file its commit has only in a filter's form", async () => {
    commit(project, { ".env": "stored:1\n" });
    const recorded = labels({ unchanged: ["a.md"], filtered: [".env", "gone.env"] });
    await withDockerScript(script(recorded), async (log) => {
      const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
      expect(decision).toMatchObject({ leftToGit: ["a.md"], filtered: [".env"], userVersion: [] });
      expect(await log.read()).not.toContain("/project-env/.env");
      expect(formatListedFileDecision(decision)).toEqual([
        expect.stringContaining("Left a.md to Git"),
        expect.stringContaining("Copied .env from the project folder: the environment's commit"),
      ]);
    });
  });

  test("without the labels nothing is asked or dropped", async () => {
    await withDockerScript(script({ app: "x" }), async (log) => {
      expect(await leaveContainerFilesToGit("box", stagedProjectFileTarget)).toEqual({
        leftToGit: [],
        userVersion: [],
        untracked: [],
        unknown: [],
        filtered: [],
        notDropped: [],
        undecided: false,
      });
      expect(await log.read()).not.toContain("exec");
    });
  });

  test("a list longer than one label is complete", async () => {
    commit(project, { "last.md": "x\n" });
    const many = Array.from({ length: 700 }, (_, n) => `folder/${"x".repeat(100)}-${n}.md`);
    const recorded = labels({ unchanged: [...many, "last.md"] });
    expect(Object.keys(recorded).length).toBeGreaterThan(1);
    for (const value of Object.values(recorded)) expect(value.length).toBeLessThanOrEqual(60_000);
    await withDockerScript(script(recorded), async (log) => {
      const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
      expect(decision.leftToGit).toEqual(["last.md"]);
      expect(await log.read()).toContain("-path /project-files/last.md");
      expect(formatListedFileDecision(decision)).toEqual([
        expect.stringContaining("Left last.md to Git"),
      ]);
    });
  });

  test("labels that cannot be read leave the copies and say so", async () => {
    for (const docker of [
      script({}, `case "$*" in inspect*) exit 1 ;; esac`),
      script({ "orkestrator-project-files-state.0": "a.md=other" }),
    ]) {
      await withDockerScript(docker, async (log) => {
        const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
        expect(decision).toMatchObject({ leftToGit: [], undecided: true });
        expect(decision.error).toBeDefined();
        expect(formatListedFileDecision(decision)).toEqual([
          expect.stringContaining("Could not read which project files should be left to Git"),
        ]);
        expect(await log.read()).not.toContain("exec");
      });
    }
  });

  test("a failed question to Git leaves the copies and says so", async () => {
    const recorded = labels({ unchanged: ["a.md"], changed: ["b.md"] });
    await withDockerScript(
      script(recorded, `case "$*" in *ls-tree*) exit 1 ;; esac`),
      async (log) => {
        const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
        expect(decision).toMatchObject({ leftToGit: [], unknown: ["a.md"], notDropped: [] });
        expect(decision.error).toBeDefined();
        expect(await log.read()).not.toContain("-delete");
      },
    );
  });

  test("a removal that fails half way reports only the copies that are left", async () => {
    commit(project, { ".env": "A=1\n" });
    const recorded = labels({ unchanged: ["a.md", ".env"] });
    const failing = (list: string) =>
      script(recorded, `case "$*" in *-delete*) exit 1 ;; *'[ ! -e '*) ${list} ;; esac`);
    await withDockerScript(failing("printf '/project-env/.env\\000'"), async () => {
      const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
      expect(decision).toMatchObject({ leftToGit: ["a.md"], unknown: [], notDropped: [".env"] });
      expect(decision.error).toBeDefined();
      expect(formatListedFileDecision(decision)).toEqual([
        expect.stringContaining("Left a.md to Git"),
        expect.stringContaining(".env may be the project folder's copy"),
      ]);
    });
    // Without an answer nothing is claimed about either file.
    await withDockerScript(failing("exit 1"), async () => {
      const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
      expect(decision).toMatchObject({ leftToGit: [], notDropped: ["a.md", ".env"] });
    });
  });

  test("a file the project folder lacks is left to Git, or an error when Git lacks it too", async () => {
    await withDockerScript(script(labels({ missing: ["a.md"] })), async (log) => {
      const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
      expect(decision.leftToGit).toEqual(["a.md"]);
      expect(await log.read()).not.toContain("-delete");
    });
    const recorded = labels({ missing: ["a.md", "gone.md"] });
    await withDockerScript(script(recorded), async () => {
      await expect(leaveContainerFilesToGit("box", stagedProjectFileTarget)).rejects.toThrow(
        "Configured file to copy not found: gone.md",
      );
    });
    await withDockerScript(script(recorded, `case "$*" in *ls-tree*) exit 1 ;; esac`), async () => {
      await expect(leaveContainerFilesToGit("box", stagedProjectFileTarget)).rejects.toThrow(
        "commit could not be read",
      );
    });
  });
});

test("the setup log names a file left to Git", () => {
  expect(formatListedFileDecision({ leftToGit: ["docs/a.md"], unknown: [] })).toEqual([
    "[orkestrator] Left docs/a.md to Git: the environment's commit has it, and the project folder has no changed copy of it.",
  ]);
});

test("a tracked link that is unchanged is left to Git", async () => {
  rmSync(path.join(project, "b.md"));
  symlinkSync("a.md", path.join(project, "b.md"));
  git(project, "add", "b.md");
  git(project, "-c", "user.name=T", "-c", "user.email=t@t.invalid", "commit", "-qm", "link");
  expect((await readProjectCopies(project, ["b.md"])).unchanged).toEqual(["b.md"]);
});
