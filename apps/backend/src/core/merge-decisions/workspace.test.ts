import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Environment } from "../models.js";
import { recordSetupFiles, unchangedSetupFiles } from "../setup-files.js";
import {
  commit,
  git,
  gitWith,
  isolateProcessGit,
  rawGit,
  TemporaryRepositories,
} from "./git-test-support.js";
import { MergeWorkspace, MergeWorkspaceError, type TargetMerge } from "./workspace.js";

const repositories = new TemporaryRepositories();
let restoreGit = () => {};
beforeAll(() => {
  restoreGit = isolateProcessGit();
});
afterAll(() => {
  restoreGit();
  repositories.removeAll();
});

/** Writes a hook, or any other program that Git runs. */
function script(file: string, ...lines: string[]): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, ["#!/bin/sh", ...lines, ""].join("\n"), { mode: 0o755 });
  return file;
}

/**
 * A workspace on `work`, pushed to a local bare "origin", and another clone that
 * moves it. With `identity` its own Git knows nothing but those variables.
 */
function setup(identity?: Record<string, string>) {
  const origin = repositories.folder();
  git(origin, "init", "-q", "--bare", "-b", "main");
  const root = repositories.folder();
  git(root, "clone", "-q", origin, ".");
  git(root, "checkout", "-qB", "main");
  commit(root, { "a.txt": "a\n", "b.txt": "b\n" });
  git(root, "push", "-q", "origin", "main");
  git(root, "checkout", "-qb", "work");
  const head = commit(root, { "a.txt": "work\n" });
  git(root, "push", "-q", "origin", "work");
  const other = repositories.folder();
  git(other, "clone", "-q", origin, ".");
  const elsewhere = (branch: string, files: Record<string, string>): string => {
    git(other, "checkout", "-q", branch);
    const made = commit(other, files);
    git(other, "push", "-q", "origin", branch);
    return made;
  };
  const environment = {
    id: "env-1",
    branch: "work",
    environmentType: "local",
    worktreePath: root,
  } as Environment;
  const runGit = async (_environment: Environment, args: string[]) =>
    identity ? gitWith(identity, root, ...args) : rawGit(root, ...args);
  const workspace = new MergeWorkspace(
    {
      git: runGit,
      remoteGit: async (_environment, command, args) => git(root, command, ...args),
    },
    (target) => unchangedSetupFiles(target, { git: runGit, project: async () => null }),
  );
  /** Copies project files into the workspace the way an environment's setup does. */
  const copyBySetup = async (files: Record<string, string>) => {
    for (const [file, contents] of Object.entries(files))
      writeFileSync(path.join(root, file), contents);
    await recordSetupFiles(root, Object.keys(files));
  };
  const read = (file: string) => readFileSync(path.join(root, file), "utf8");
  const remote = (branch: string) => git(origin, "rev-parse", branch);
  /** The merges its caller recorded, each before its push. */
  const recorded: string[] = [];
  const merge = (targetSha: string, change: Partial<TargetMerge> = {}) =>
    workspace.mergeTarget(environment, {
      headSha: head,
      targetSha,
      targetBranch: "main",
      beforePush: async (sha) => void recorded.push(sha),
      ...change,
    });
  return {
    root,
    head,
    elsewhere,
    environment,
    workspace,
    remote,
    recorded,
    merge,
    copyBySetup,
    read,
  };
}

describe("merging the target branch in", () => {
  test("pushes one merge commit of both and nothing else, once it is recorded", async () => {
    const { workspace, environment, elsewhere, remote, recorded, merge } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    expect(await workspace.fetch(environment, "main")).toBe(target);
    const merged = await merge(target);
    expect(merged).toMatch(/^[a-f0-9]{40}$/);
    expect(recorded).toEqual([merged!]);
    expect(remote("work")).toBe(merged!);
    expect(remote("main")).toBe(target);
  });

  test("a recorded merge from before a restart is pushed, not made again", async () => {
    const { root, workspace, environment, elsewhere, remote, merge } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    await workspace.fetch(environment, "main");
    git(root, "merge", "-q", "--no-ff", "-m", "merge", target);
    const made = git(root, "rev-parse", "HEAD");
    expect(await merge(target, { createdMerge: made })).toBe(made);
    expect(remote("work")).toBe(made);
    // Its push arrived although the answer did not.
    expect(await merge(target, { createdMerge: made })).toBe(made);
  });

  test("a merge somebody else made in the workspace is never pushed", async () => {
    const { root, workspace, environment, elsewhere, head, remote, recorded, merge } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    await workspace.fetch(environment, "main");
    git(root, "merge", "-q", "--no-ff", "-m", "mine", target);
    const mine = git(root, "rev-parse", "HEAD");
    await expect(merge(target)).rejects.toThrow("Push them first");
    await expect(merge(target, { createdMerge: "1".repeat(40) })).rejects.toThrow(
      "Push them first",
    );
    expect(recorded).toEqual([]);
    expect(git(root, "rev-parse", "HEAD")).toBe(mine);
    expect(remote("work")).toBe(head);
  });

  test("a merge refused before its push stays unpushed and can be taken back", async () => {
    const { root, workspace, environment, elsewhere, head, remote, merge } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    await workspace.fetch(environment, "main");
    let made = "";
    const beforePush = async (sha: string) => {
      made = sha;
      throw new Error("not wanted");
    };
    await expect(merge(target, { beforePush })).rejects.toThrow("not wanted");
    expect(remote("work")).toBe(head);
    await workspace.undoMerge(environment, "1".repeat(40), head);
    expect(git(root, "rev-parse", "HEAD")).toBe(made);
    await workspace.undoMerge(environment, made, head);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
  });

  test("a target branch it already has needs no commit and no push", async () => {
    const { root, workspace, environment, head, recorded, merge } = setup();
    const target = await workspace.fetch(environment, "main");
    expect(await merge(target)).toBe(head);
    expect(recorded).toEqual([]);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
  });

  test("a conflict leaves the branch as it was", async () => {
    const { root, workspace, environment, elsewhere, head, remote, merge } = setup();
    const target = elsewhere("main", { "a.txt": "theirs\n" });
    await workspace.fetch(environment, "main");
    expect(await merge(target)).toBeNull();
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
    expect(remote("work")).toBe(head);
  });

  test("a pull request that moved meanwhile is not overwritten, and the merge is taken back", async () => {
    const { root, workspace, environment, elsewhere, head, remote, merge } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    const theirs = elsewhere("work", { "c.txt": "c\n" });
    await workspace.fetch(environment, "main");
    await expect(merge(target)).rejects.toThrow("got a new commit");
    expect(remote("work")).toBe(theirs);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
  });

  test("never on the target branch itself, nor on any branch but the pull request's", async () => {
    const { root, workspace, environment, elsewhere, head, remote, merge } = setup();
    await expect(merge(head, { targetBranch: "work" })).rejects.toBeInstanceOf(MergeWorkspaceError);
    const target = elsewhere("main", { "b.txt": "new\n" });
    await workspace.fetch(environment, "main");
    for (const checkout of [
      ["-qb", "experiment"],
      ["-q", "--detach"],
    ]) {
      git(root, "checkout", ...checkout);
      await expect(merge(target)).rejects.toThrow("not on the pull request's branch");
      await expect(workspace.checkoutHead(environment, head)).rejects.toThrow(
        "not on the pull request's branch",
      );
    }
    expect(git(root, "rev-parse", "experiment")).toBe(head);
    expect(remote("work")).toBe(head);
  });
});

test("an environment that recorded another branch merges on the one it is given", async () => {
  const { root, workspace, environment, elsewhere, head, remote, recorded } = setup();
  // The record still names the branch the checkout was created on.
  git(root, "branch", "recorded");
  const target = elsewhere("main", { "b.txt": "new\n" });
  const input = {
    headSha: head,
    targetSha: target,
    targetBranch: "main",
    beforePush: async (sha: string) => void recorded.push(sha),
  };
  const stored = { ...environment, branch: "recorded" };
  await workspace.fetch(stored, "main");
  await expect(workspace.mergeTarget(stored, input)).rejects.toThrow(
    "not on the pull request's branch",
  );
  // What the merge decision hands over instead (`onBranch` in service.ts).
  const merged = await workspace.mergeTarget({ ...stored, branch: "work" }, input);
  expect(remote("work")).toBe(merged!);
  expect(git(root, "rev-parse", "recorded")).toBe(head);
});

describe("who the merge commit is from", () => {
  const ORKESTRATOR = "Orkestrator <orkestrator@localhost>";
  /** Fails like a machine whose login and host name give Git no address either. */
  const REFUSES = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.useConfigOnly",
    GIT_CONFIG_VALUE_0: "true",
  };
  const people = (root: string, sha: string) =>
    git(root, "log", "-1", "--format=%an <%ae>%n%cn <%ce>", sha).split("\n");

  /** Merges with `git merge`, or beside the checkout around a file of setup's. */
  async function merged(
    identity: Record<string, string>,
    around: boolean,
    config: Record<string, string> = {},
    prepare: (root: string) => void = () => {},
  ) {
    const workspace = setup(identity);
    const { root, environment, elsewhere, copyBySetup, read } = workspace;
    const configure = (settings: Record<string, string>) => {
      for (const [key, value] of Object.entries(settings)) git(root, "config", key, value);
    };
    configure(config);
    prepare(root);
    if (around) await copyBySetup({ "b.txt": "setup\n" });
    const target = elsewhere("main", { "b.txt": "theirs\n" });
    await workspace.workspace.fetch(environment, "main");
    const before = read(".git/config");
    const result = await workspace.merge(target).catch((error: unknown) => error);
    // Whatever happens, no setting of the repository changes.
    expect(read(".git/config")).toBe(before);
    return { ...workspace, configure, target, result };
  }

  test.each([
    ["refuses the commit", REFUSES],
    ["would make one up", {}],
  ])("Orkestrator's own where Git has no name and email and %s", async (_case, identity) => {
    for (const around of [false, true]) {
      const { root, remote, result } = await merged(identity, around);
      expect(result).toBe(remote("work"));
      expect(people(root, result as string)).toEqual([ORKESTRATOR, ORKESTRATOR]);
    }
  });

  test("the project's own identity where it has one", async () => {
    const config = { "user.name": "Project", "user.email": "project@example.com" };
    for (const around of [false, true]) {
      const { root, remote, result } = await merged(REFUSES, around, config);
      expect(result).toBe(remote("work"));
      expect(people(root, result as string)).toEqual([
        "Project <project@example.com>",
        "Project <project@example.com>",
      ]);
    }
  });

  test("the environment's variables, EMAIL included, count as an identity", async () => {
    const variables = {
      ...REFUSES,
      GIT_AUTHOR_NAME: "Author",
      GIT_AUTHOR_EMAIL: "author@example.com",
      GIT_COMMITTER_NAME: "Committer",
      GIT_COMMITTER_EMAIL: "committer@example.com",
    };
    const given = await merged(variables, false);
    expect(people(given.root, given.result as string)).toEqual([
      "Author <author@example.com>",
      "Committer <committer@example.com>",
    ]);
    const email = await merged({ EMAIL: "mail@example.com" }, false, { "user.name": "Named" });
    expect(people(email.root, email.result as string)).toEqual([
      "Named <mail@example.com>",
      "Named <mail@example.com>",
    ]);
  });

  const PROJECT = { "user.name": "Project", "user.email": "project@example.com" };
  test.each<[string, Record<string, string>, Record<string, string>, string[]]>([
    ["a name without an email", REFUSES, { "user.name": "Named" }, [ORKESTRATOR, ORKESTRATOR]],
    // Git makes up the name from the login.
    ["EMAIL without a name", { EMAIL: "mail@example.com" }, {}, [ORKESTRATOR, ORKESTRATOR]],
    [
      "an author's email alone",
      { GIT_AUTHOR_EMAIL: "author@example.com" },
      {},
      [ORKESTRATOR, ORKESTRATOR],
    ],
    ["a committer's name alone", { GIT_COMMITTER_NAME: "C" }, {}, [ORKESTRATOR, ORKESTRATOR]],
    [
      "an empty author's name, for the author",
      { GIT_AUTHOR_NAME: "" },
      PROJECT,
      [ORKESTRATOR, "Project <project@example.com>"],
    ],
    [
      "an author's variables, for the committer",
      { GIT_AUTHOR_NAME: "Author", GIT_AUTHOR_EMAIL: "author@example.com" },
      {},
      ["Author <author@example.com>", ORKESTRATOR],
    ],
    [
      "the author's own settings, for the committer",
      {},
      { "author.name": "Author", "author.email": "author@example.com" },
      ["Author <author@example.com>", ORKESTRATOR],
    ],
  ])(
    "%s is no identity, and is never mixed with one",
    async (_case, identity, config, expected) => {
      for (const around of [false, true]) {
        const { root, remote, result } = await merged(identity, around, config);
        expect(result).toBe(remote("work"));
        expect(people(root, result as string)).toEqual(expected);
      }
    },
  );

  test("the project's commit hook still refuses a commit from Orkestrator", async () => {
    const { root, head, remote, recorded, result } = await merged(REFUSES, false, {}, (folder) => {
      script(path.join(folder, ".git/hooks/commit-msg"), "echo 'no ticket number' >&2", "exit 1");
    });
    expect((result as Error).message).toContain("no ticket number");
    expect(recorded).toEqual([]);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(remote("work")).toBe(head);
  });

  test("a project that signs its commits gets no unsigned one, and the reason says so", async () => {
    const signed = { "commit.gpgsign": "true", "gpg.program": "false" };
    const ssh = { "gpg.format": "ssh", "user.signingkey": "/nonexistent/orkestrator-test-key" };
    const signer = script(
      path.join(repositories.folder(), "signer"),
      "cat >/dev/null",
      "echo '[GNUPG:] SIG_CREATED D' >&2",
      "echo '-----BEGIN PGP SIGNATURE-----'",
      "echo '-----END PGP SIGNATURE-----'",
    );
    for (const around of [false, true]) {
      for (const [config, reason] of [
        [signed, "Set user.name and user.email"],
        [{ ...signed, ...PROJECT }, "Check the signing key"],
        [{ ...signed, ...PROJECT, ...ssh }, "Check the signing key"],
      ] as const) {
        const { root, head, remote, recorded, result, merge, target, configure, read } =
          await merged(REFUSES, around, config);
        expect(result).toBeInstanceOf(MergeWorkspaceError);
        expect((result as Error).message).toContain("This project signs its commits");
        expect((result as Error).message).toContain(reason);
        expect(recorded).toEqual([]);
        expect(git(root, "rev-parse", "HEAD")).toBe(head);
        expect(remote("work")).toBe(head);
        // No merge is left half done, so the next try goes through once Git can sign.
        expect(existsSync(path.join(root, ".git/MERGE_HEAD"))).toBe(false);
        expect(git(root, "status", "--porcelain")).toBe(around ? "M b.txt" : "");
        expect(read("b.txt")).toBe(around ? "setup\n" : "b\n");
        configure({ ...PROJECT, "gpg.format": "openpgp", "gpg.program": signer });
        const signedMerge = (await merge(target))!;
        expect(remote("work")).toBe(signedMerge);
        expect(git(root, "cat-file", "commit", signedMerge)).toContain("BEGIN PGP SIGNATURE");
      }
    }
  });

  test("a remote that takes only signed commits is named, and the merge is taken back", async () => {
    const { root, environment, elsewhere, head, remote, merge, workspace } = setup();
    const target = elsewhere("main", { "b.txt": "new\n" });
    await workspace.fetch(environment, "main");
    script(
      path.join(git(root, "remote", "get-url", "origin"), "hooks/pre-receive"),
      "echo 'Commits must have verified signatures.' >&2",
      "exit 1",
    );
    const refused = await merge(target).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MergeWorkspaceError);
    expect((refused as Error).message).toContain("takes only signed commits");
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
    expect(remote("work")).toBe(head);
  });
});

describe("bringing the workspace to the pull request's commit", () => {
  test("moves forward to a pushed commit", async () => {
    const { root, workspace, environment, elsewhere } = setup();
    const pushed = elsewhere("work", { "c.txt": "c\n" });
    await workspace.checkoutHead(environment, pushed);
    expect(git(root, "rev-parse", "HEAD")).toBe(pushed);
  });

  test("changes no commit has stop it even at the right commit", async () => {
    const { root, workspace, environment, head } = setup();
    for (const [file, stops] of [
      ["a.txt", true],
      ["new.ts", true],
      ["screenshot.png", false],
      [".orkestrator/review-artifacts/list.sh", false],
    ] as const) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), "mine\n");
      const check = [
        workspace.checkoutHead(environment, head),
        workspace.assertAt(environment, head),
      ];
      for (const outcome of await Promise.allSettled(check)) {
        expect({ file, status: outcome.status }).toEqual({
          file,
          status: stops ? "rejected" : "fulfilled",
        });
      }
      git(root, "clean", "-qfd");
      git(root, "checkout", "-q", "--", ".");
    }
  });

  test("a commit made while the tests ran is noticed", async () => {
    const { root, workspace, environment, head } = setup();
    commit(root, { "a.txt": "later\n" });
    await expect(workspace.assertAt(environment, head)).rejects.toThrow("moved to another commit");
  });

  test("keeps work that is not in the pull request and says what is in the way", async () => {
    const { root, workspace, environment, elsewhere, head } = setup();
    const pushed = elsewhere("work", { "a.txt": "pushed\n" });
    writeFileSync(path.join(root, "a.txt"), "mine\n");
    await expect(workspace.checkoutHead(environment, pushed)).rejects.toThrow("not committed");
    const local = commit(root, { "a.txt": "mine\n" });
    await expect(workspace.checkoutHead(environment, head)).rejects.toThrow("Push them first");
    await expect(workspace.checkoutHead(environment, pushed)).rejects.toThrow(
      "not on the pull request's branch",
    );
    expect(git(root, "rev-parse", "HEAD")).toBe(local);
  });
});

describe("files that setup copied into the workspace", () => {
  test("are told from other changes whatever Git settings this machine has", async () => {
    const restoreOuter = isolateProcessGit();
    const broken = path.join(repositories.folder(), "gitconfig");
    writeFileSync(broken, "[broken\n");
    delete process.env.GIT_CONFIG_NOSYSTEM;
    Object.assign(process.env, { GIT_CONFIG_SYSTEM: broken, GIT_DIR: "/nonexistent/repository" });
    const restore = isolateProcessGit();
    try {
      const { workspace, environment, head, copyBySetup } = setup();
      await copyBySetup({ "b.txt": "setup\n" });
      await workspace.assertAt(environment, head);
    } finally {
      restore();
      expect(process.env.GIT_CONFIG_SYSTEM).toBe(broken);
      restoreOuter();
    }
    expect(process.env.GIT_CONFIG_SYSTEM).toBeUndefined();
  });

  test("are never advised to be committed or thrown away unseen", async () => {
    const { root, environment, head, workspace, copyBySetup } = setup();
    await copyBySetup({ "b.txt": "setup\n" });
    const unreadable = new MergeWorkspace(
      {
        git: async (_environment, args) => rawGit(root, ...args),
        remoteGit: async (_environment, command, args) => git(root, command, ...args),
      },
      async () => {
        throw new Error("no answer");
      },
    );
    const uncompared = await unreadable
      .checkoutHead(environment, head)
      .catch((error: Error) => error.message);
    expect(uncompared).toContain("could not be compared");
    writeFileSync(path.join(root, "a.txt"), "mine\n");
    const changed = await workspace
      .checkoutHead(environment, head)
      .catch((error: Error) => error.message);
    expect(changed).toContain("not committed");
    for (const reason of [uncompared, changed]) {
      expect(reason).toContain("Look at each change");
      expect(reason).toContain("Keep local setup files such as .env out of the commit");
      expect(reason).not.toMatch(/discard|commit and push (?:them|the workspace's changes)/i);
    }
  });

  test("hold nothing while they are as setup left them, and are never committed", async () => {
    const { root, workspace, environment, elsewhere, head, remote, merge, copyBySetup, read } =
      setup();
    // One the branch has, and new source code it does not have.
    await copyBySetup({ "b.txt": "setup\n", "local.ts": "setup\n" });
    await workspace.checkoutHead(environment, head);
    await workspace.assertAt(environment, head);
    const target = elsewhere("main", { "other.txt": "new\n" });
    await workspace.fetch(environment, "main");
    const merged = (await merge(target))!;
    expect(remote("work")).toBe(merged);
    expect(git(root, "show", `${merged}:b.txt`)).toBe("b");
    expect(git(root, "ls-tree", "--name-only", merged, "local.ts")).toBe("");
    expect(read("b.txt")).toBe("setup\n");
    await workspace.assertAt(environment, merged);
  });

  test("hold once somebody edits, stages, links or deletes them, or another file beside them", async () => {
    for (const change of [
      (root: string) => writeFileSync(path.join(root, "b.txt"), "mine\n"),
      (root: string) => writeFileSync(path.join(root, "a.txt"), "mine\n"),
      (root: string) => writeFileSync(path.join(root, "new.ts"), "mine\n"),
      (root: string) => git(root, "add", "b.txt"),
      (root: string) => git(root, "rm", "-qf", "b.txt"),
      (root: string) => {
        writeFileSync(path.join(root, "copy.txt"), "setup\n");
        Bun.spawnSync(["ln", "-sf", "copy.txt", "b.txt"], { cwd: root });
      },
    ]) {
      const { root, workspace, environment, elsewhere, head, remote, merge, copyBySetup } = setup();
      await copyBySetup({ "b.txt": "setup\n" });
      change(root);
      const target = elsewhere("main", { "b.txt": "theirs\n" });
      await workspace.fetch(environment, "main");
      const before = git(root, "status", "--porcelain");
      for (const attempt of [
        () => workspace.checkoutHead(environment, head),
        () => workspace.assertAt(environment, head),
        () => merge(target),
      ])
        await expect(attempt()).rejects.toThrow("not committed");
      expect(git(root, "status", "--porcelain")).toBe(before);
      expect(remote("work")).toBe(head);
    }
  });

  test("a target that changed, added or deleted one is merged, and setup's version stays", async () => {
    for (const [file, theirs] of [
      ["b.txt", "theirs\n"],
      ["added.txt", "theirs\n"],
      ["b.txt", null],
    ] as const) {
      const {
        root,
        workspace,
        environment,
        elsewhere,
        head,
        remote,
        recorded,
        merge,
        copyBySetup,
        read,
      } = setup();
      await copyBySetup({ [file]: "setup\n" });
      let target = elsewhere("main", { "other.txt": "new\n", [file]: theirs ?? "x" });
      if (theirs === null) {
        const cleaner = repositories.folder();
        git(cleaner, "clone", "-q", git(root, "remote", "get-url", "origin"), ".");
        git(cleaner, "rm", "-q", file);
        target = commit(cleaner, {});
        git(cleaner, "push", "-q", "origin", "main");
      }
      await workspace.fetch(environment, "main");
      const merged = (await merge(target))!;
      expect(recorded).toEqual([merged]);
      expect(remote("work")).toBe(merged);
      expect(git(root, "rev-parse", "HEAD", "HEAD^1", "HEAD^2").split("\n")).toEqual([
        merged,
        head,
        target,
      ]);
      // Both sides are in the commit, and the rest of the checkout moved along.
      expect(git(root, "show", `${merged}:a.txt`)).toBe("work");
      expect(git(root, "ls-tree", "--name-only", merged, file)).toBe(theirs === null ? "" : file);
      if (theirs !== null) expect(git(root, "show", `${merged}:${file}`)).toBe("theirs");
      expect(read("other.txt")).toBe("new\n");
      expect(read(file)).toBe("setup\n");
      expect(git(root, "diff", "--cached", "--name-only")).toBe("");
      await workspace.assertAt(environment, merged);
      // Taken back, it is all as it was.
      await workspace.undoMerge(environment, merged, head);
      expect(git(root, "rev-parse", "HEAD")).toBe(head);
      expect(read(file)).toBe("setup\n");
      await workspace.assertAt(environment, head);
    }
  });

  test("an ignored one is not overwritten by a target that commits the file", async () => {
    const { root, workspace, environment, elsewhere, merge, copyBySetup, read } = setup();
    writeFileSync(path.join(root, ".git/info/exclude"), ".env\n");
    await copyBySetup({ ".env": "setup\n" });
    const target = elsewhere("main", { ".env": "theirs\n" });
    await workspace.fetch(environment, "main");
    const merged = (await merge(target))!;
    expect(git(root, "show", `${merged}:.env`)).toBe("theirs");
    expect(read(".env")).toBe("setup\n");
  });

  test("a conflict in another file is still a conflict and changes nothing", async () => {
    const { root, workspace, environment, elsewhere, head, merge, copyBySetup, read } = setup();
    await copyBySetup({ "b.txt": "setup\n" });
    const target = elsewhere("main", { "a.txt": "theirs\n", "b.txt": "theirs\n" });
    await workspace.fetch(environment, "main");
    expect(await merge(target)).toBeNull();
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
    expect(git(root, "status", "--porcelain")).toBe("M b.txt");
    expect(read("b.txt")).toBe("setup\n");
  });

  test("a pushed commit that changed one comes in around it", async () => {
    const { root, workspace, environment, elsewhere, copyBySetup, read } = setup();
    await copyBySetup({ "b.txt": "setup\n" });
    const pushed = elsewhere("work", { "b.txt": "pushed\n", "c.txt": "c\n" });
    await workspace.checkoutHead(environment, pushed);
    expect(git(root, "rev-parse", "HEAD")).toBe(pushed);
    expect([read("b.txt"), read("c.txt")]).toEqual(["setup\n", "c\n"]);
    await workspace.assertAt(environment, pushed);
  });

  test("a move that Git refuses leaves the index as it was", async () => {
    const { root, workspace, environment, elsewhere, head, copyBySetup, read } = setup();
    await copyBySetup({ "b.txt": "setup\n" });
    // Holds no merge check by itself, but Git does not overwrite it.
    writeFileSync(path.join(root, "notes.md"), "mine\n");
    const pushed = elsewhere("work", { "b.txt": "pushed\n", "notes.md": "pushed\n" });
    await expect(workspace.checkoutHead(environment, pushed)).rejects.toThrow();
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
    expect(git(root, "diff", "--cached", "--name-only")).toBe("");
    expect([read("b.txt"), read("notes.md")]).toEqual(["setup\n", "mine\n"]);
    await workspace.assertAt(environment, head);
  });
});
