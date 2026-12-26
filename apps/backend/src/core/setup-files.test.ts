import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { commit, git, TemporaryRepositories } from "./merge-decisions/git-test-support.js";
import type { Environment } from "./models.js";
import { recordSetupFiles, unchangedSetupFiles } from "./setup-files.js";

const repositories = new TemporaryRepositories();
afterAll(() => repositories.removeAll());

let root: string;
beforeEach(() => {
  root = repositories.folder();
  git(root, "init", "-q", "-b", "work");
  commit(root, { "skill.md": "committed\n", "same.md": "same\n", "opencode.json": "{}\n" });
});
const write = (file: string, contents: string, folder = root) =>
  writeFileSync(path.join(folder, file), contents);

describe("a local worktree", () => {
  const read = async (
    project: { localPath: string; filesToCopy: string[] } | null = null,
    change: Partial<Environment> = {},
  ) => [
    ...(await unchangedSetupFiles(
      { environmentType: "local", worktreePath: root, ...change } as Environment,
      { git: async (_environment, args) => git(root, ...args), project: async () => project },
    )),
  ];

  test("its record names the copies that differ from the commit, while they are as copied", async () => {
    write("skill.md", "setup\n");
    write("local.json", "setup\n");
    await recordSetupFiles(root, ["skill.md", "same.md", "local.json", "missing.md"]);
    expect(git(root, "status", "--porcelain").includes("orkestrator-setup-files")).toBe(false);
    expect(await read()).toEqual(["skill.md", "local.json"]);
    // The project folder's copy may change; the record says what was copied.
    const localPath = repositories.folder();
    write("skill.md", "newer\n", localPath);
    expect(await read({ localPath, filesToCopy: ["skill.md"] })).toHaveLength(2);

    chmodSync(path.join(root, "skill.md"), 0o755);
    write("local.json", "mine\n");
    expect(await read()).toEqual([]);
  });

  test("without a record it is compared with the project folder's configured files", async () => {
    const localPath = repositories.folder();
    for (const file of ["skill.md", "other.md"]) {
      write(file, "setup\n");
      write(file, "setup\n", localPath);
    }
    const project = { localPath, filesToCopy: ["skill.md", "gone.md"] };
    // `other.md` is the same in both, but setup is not configured to copy it.
    expect(await read(project)).toEqual(["skill.md"]);
    expect(await read(null)).toEqual([]);
    write("skill.md", "newer\n", localPath);
    expect(await read(project)).toEqual([]);
  });

  test("the project's own checkout has no setup, so its changes are the user's", async () => {
    write("skill.md", "mine\n");
    const project = { localPath: root, filesToCopy: ["skill.md"] };
    expect(await read(project, { projectHome: true })).toEqual([]);
  });
});

describe("a container", () => {
  /** Runs the real comparison over a folder laid out like the container's inputs. */
  const read = async (inputs: Record<string, string>) => {
    const containerRoot = repositories.folder();
    for (const [file, contents] of Object.entries(inputs)) {
      Bun.spawnSync(["mkdir", "-p", path.dirname(path.join(containerRoot, file))]);
      write(file, contents, containerRoot);
    }
    const files = await unchangedSetupFiles({ environmentType: "containerized" } as Environment, {
      git: async (_environment, args) => git(root, ...args),
      project: async () => null,
      containerRoot,
    });
    return [...files].sort();
  };

  test("compares with the copies its setup read", async () => {
    write("skill.md", "setup\n");
    write("a b.md", "setup\n");
    write(".env", "relayed\n");
    const inputs = {
      "project-files/skill.md": "setup\n",
      "project-files/a b.md": "setup\n",
      "project-files/same.md": "other\n",
      "project-files/gone.md": "setup\n",
      "project-env/.env": "mounted\n",
      "run/orkestrator-inputs/project-env/.env": "relayed\n",
    };
    expect(await read(inputs)).toEqual([".env", "a b.md", "skill.md"]);
    chmodSync(path.join(root, "skill.md"), 0o755);
    rmSync(path.join(root, "a b.md"));
    symlinkSync(".env", path.join(root, "a b.md"));
    write(".env", "mine\n");
    expect(await read(inputs)).toEqual([]);
    expect(await read({})).toEqual([]);
  });

  test("knows the model setup adds to an opencode.json without one", async () => {
    const script = readFileSync(
      path.join(import.meta.dir, "../../../../docker/workspace-setup.sh"),
      "utf8",
    );
    const model = /DEFAULT_MODEL="\$\{OPENCODE_MODEL:-([^}]+)\}"/.exec(script)?.[1];
    expect(model).toBeString();
    write("opencode.json", `${JSON.stringify({ theme: "x", model }, null, 2)}\n`);
    expect(await read({ "opencode-project-json": '{"theme":"x"}' })).toEqual(["opencode.json"]);
    expect(await read({ "opencode-project-json": '{"theme":"y"}' })).toEqual([]);
    write("opencode.json", '{"model":"own"}');
    expect(await read({ "opencode-project-json": '{"model":"own"}' })).toEqual(["opencode.json"]);
  });
});
