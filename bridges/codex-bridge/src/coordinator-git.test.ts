import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIDGE_ATTACHMENT_ROOT_ENV } from "./codex-config.js";
import { findCoordinatorGit } from "./coordinator-git.js";

let root: string;
let attachments: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ork-coordinator-git-")));
  attachments = join(root, "attachments");
  await mkdir(attachments);
  env = {
    ORKESTRATOR_BRIDGE_EXECUTION_POLICY: "coordinator-read-only",
    [BRIDGE_ATTACHMENT_ROOT_ENV]: attachments,
  };
});
afterEach(() => rm(root, { recursive: true, force: true }));

/** Developer tools whose Git prints its own name and its arguments. */
async function developerTools(name: string): Promise<string> {
  const directory = join(root, name);
  await mkdir(join(directory, "usr", "bin"), { recursive: true });
  const git = join(directory, "usr", "bin", "git");
  await writeFile(git, '#!/bin/sh\nprintf "%s|" real "$@"\n');
  await chmod(git, 0o755);
  return directory;
}

const find = (directory: string, overrides: NodeJS.ProcessEnv = {}) =>
  findCoordinatorGit(
    { ...env, ...overrides },
    { platform: "darwin", developerDirectory: () => directory },
  );

describe("findCoordinatorGit", () => {
  test("starts a Git the sandbox hides through a launcher in the attachment directory", async () => {
    const found = find(await developerTools("It's the tools"));
    expect(found).toEqual({ directory: join(attachments, ".orkestrator-git"), launcher: true });
    const run = Bun.spawnSync([join(found!.directory, "git"), "log", "two words", "$HOME"]);
    expect(run.stdout.toString()).toBe("real|log|two words|$HOME|");
  });

  test("replaces the launcher when other tools are selected", async () => {
    find(await developerTools("first"));
    const found = find(await developerTools("second"))!;
    expect(await readdir(found.directory)).toEqual(["git"]);
    expect(await readFile(join(found.directory, "git"), "utf8")).toContain(
      join(root, "second", "usr", "bin", "git"),
    );
  });

  test("finds nothing without developer tools, and writes nothing", async () => {
    const failing = findCoordinatorGit(env, {
      platform: "darwin",
      developerDirectory: () => {
        throw new Error("xcode-select: error: unable to get active developer directory");
      },
    });
    expect(failing).toBeUndefined();
    expect(find(join(root, "missing"))).toBeUndefined();
    expect(find("")).toBeUndefined();
    expect(await readdir(attachments)).toEqual([]);
  });

  test("needs a readable place for the launcher", async () => {
    const tools = await developerTools("tools");
    expect(find(tools, { [BRIDGE_ATTACHMENT_ROOT_ENV]: undefined })).toBeUndefined();
    expect(find(tools, { [BRIDGE_ATTACHMENT_ROOT_ENV]: "relative" })).toBeUndefined();
    expect(find(tools, { [BRIDGE_ATTACHMENT_ROOT_ENV]: join(tools, "usr/bin/git") })).toBe(
      undefined,
    );
  });

  test("does not look on Linux or for a session that is no coordinator", () => {
    let looked = false;
    const spy = () => {
      looked = true;
      return root;
    };
    expect(findCoordinatorGit(env, { platform: "linux", developerDirectory: spy })).toBeUndefined();
    expect(findCoordinatorGit({}, { platform: "darwin", developerDirectory: spy })).toBeUndefined();
    expect(looked).toBe(false);
  });
});
