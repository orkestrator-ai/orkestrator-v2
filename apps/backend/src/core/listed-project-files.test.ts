import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withDockerScript } from "../../tests/container-lifecycle-fixtures.js";
import { stagedProjectFileTarget } from "./containers/project-seed-files.js";
import {
  decideWorktreeFiles,
  formatListedFileDecision,
  leaveContainerFilesToGit,
  projectCopiesLabelArguments,
  readProjectCopies,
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

  test("a file at its commit is unchanged, also after only its time changed", async () => {
    write("a.md", "a\n");
    expect(await unchanged(["a.md", "b.md"])).toEqual(["a.md", "b.md"]);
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

  test("a file the folder's commit does not track is the user's own", async () => {
    write("untracked.json", "{}\n");
    write("ignored.json", "{}\n");
    write("added.json", "{}\n");
    git(project, "add", "added.json");
    expect(await unchanged(["untracked.json", "ignored.json", "added.json"])).toEqual([]);
  });

  for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
    test(`a change hidden with ${flag} is still found`, async () => {
      git(project, "update-index", flag, "a.md", "b.md");
      write("a.md", "hidden change\n");
      expect(git(project, "status", "--porcelain")).toBe("");
      expect(await unchanged(["a.md", "b.md"])).toEqual(["b.md"]);
    });
  }

  test("a name with pattern characters means only that file", async () => {
    commit(project, { "[ab].md": "x\n" });
    write("a.md", "mine\n");
    expect(await unchanged(["[ab].md"])).toEqual(["[ab].md"]);
  });

  test("a file only another machine sent holds no change of this folder's", async () => {
    expect(await unchanged(["seeded.md", "missing.md"], ["seeded.md"])).toEqual(["seeded.md"]);
  });

  test("a folder that is no repository gives no answer", async () => {
    const folder = repositories.folder();
    write("a.md", "a\n", folder);
    expect(await readProjectCopies(folder, ["a.md"])).toEqual({
      unchanged: [],
      unknown: ["a.md"],
    });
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
    ).toEqual({ leftToGit: ["a.md"], userVersion: [], unknown: [] });
  });

  test("a tracked file is copied and reported when the project folder has no answer", async () => {
    const folder = repositories.folder();
    const decision = await decideWorktreeFiles(folder, project, ["a.md", "local.json"], []);
    expect(decision).toEqual({ leftToGit: [], userVersion: [], unknown: ["a.md"] });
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
  *ls-tree*) shift 6; exec git --literal-pathspecs -C '${project}' "$@" ;;
esac
`;
  const labels = (copies: { unchanged: string[]; unknown: string[] }) =>
    Object.fromEntries(
      projectCopiesLabelArguments(copies)
        .filter((argument) => argument !== "--label")
        .map((label) => [label.slice(0, label.indexOf("=")), label.slice(label.indexOf("=") + 1)]),
    );

  test("drops the staged copies of files its commit tracks, and only those", async () => {
    commit(project, { "dir/x,y=[1].md": "x\n", ".env": "A=1\n", "opencode.json": "{}\n" });
    const recorded = labels({
      unchanged: ["a.md", "gone.md", "dir/x,y=[1].md", ".env", "opencode.json"],
      unknown: ["b.md", "other.md"],
    });
    await withDockerScript(script(recorded), async (log) => {
      const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
      expect(decision).toEqual({
        leftToGit: ["a.md", "dir/x,y=[1].md", ".env", "opencode.json"],
        userVersion: [],
        unknown: ["b.md"],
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

  test("without the labels nothing is asked or dropped", async () => {
    await withDockerScript(script({ app: "x" }), async (log) => {
      expect(await leaveContainerFilesToGit("box", stagedProjectFileTarget)).toEqual({
        leftToGit: [],
        userVersion: [],
        unknown: [],
      });
      expect(await log.read()).not.toContain("exec");
    });
  });

  test("a failed question or removal leaves the copies and says so", async () => {
    const recorded = labels({ unchanged: ["a.md"], unknown: [] });
    for (const failing of ["*ls-tree*", "*'--user root'*"]) {
      await withDockerScript(
        script(recorded, `case "$*" in ${failing}) exit 1 ;; esac`),
        async () => {
          const decision = await leaveContainerFilesToGit("box", stagedProjectFileTarget);
          expect(decision).toMatchObject({ leftToGit: [], unknown: ["a.md"] });
          expect(decision.error).toBeDefined();
        },
      );
    }
  });
});

test("the setup log names a file left to Git", () => {
  expect(formatListedFileDecision({ leftToGit: ["docs/a.md"], unknown: [] })).toEqual([
    "[orkestrator] Left docs/a.md to Git: the environment's commit has it, and the project folder has no uncommitted change to it.",
  ]);
});

test("a tracked link that is unchanged is left to Git", async () => {
  rmSync(path.join(project, "b.md"));
  symlinkSync("a.md", path.join(project, "b.md"));
  git(project, "add", "b.md");
  git(project, "-c", "user.name=T", "-c", "user.email=t@t.invalid", "commit", "-qm", "link");
  expect((await readProjectCopies(project, ["b.md"])).unchanged).toEqual(["b.md"]);
});
