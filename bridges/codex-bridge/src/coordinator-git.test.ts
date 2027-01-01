import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COORDINATOR_PROTECTED_DATA_DIR_ENV } from "@orkestrator/protocol/coordinator";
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

  test("writes nothing through a linked launcher directory", async () => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "git"), "SENTINEL");
    await symlink(outside, join(attachments, ".orkestrator-git"));
    expect(find(await developerTools("tools"))).toBeUndefined();
    expect(await readdir(outside)).toEqual(["git"]);
    expect(await readFile(join(outside, "git"), "utf8")).toBe("SENTINEL");
  });

  test("leaves the targets of links inside the launcher directory alone", async () => {
    const launcher = join(attachments, ".orkestrator-git");
    const sentinel = join(root, "sentinel");
    await mkdir(launcher);
    await writeFile(sentinel, "SENTINEL");
    await symlink(sentinel, join(launcher, "git"));
    await symlink(sentinel, join(launcher, `git.${process.pid}`));
    const found = find(await developerTools("tools"))!;
    expect(await readFile(sentinel, "utf8")).toBe("SENTINEL");
    expect(await readFile(join(found.directory, "git"), "utf8")).toStartWith("#!/bin/sh");
  });

  test("keeps no half-made launcher when it cannot be published", async () => {
    await mkdir(join(attachments, ".orkestrator-git", "git", "taken"), { recursive: true });
    expect(find(await developerTools("tools"))).toBeUndefined();
    expect(await readdir(join(attachments, ".orkestrator-git"))).toEqual(["git"]);
  });

  test("refuses an attachment directory that is a link or is reached through one", async () => {
    const tools = await developerTools("tools");
    const outside = join(root, "outside");
    const data = join(root, "data");
    await mkdir(join(outside, "conversation"), { recursive: true });
    await mkdir(data);
    await symlink(outside, join(data, "attachments"));
    await symlink(join(outside, "conversation"), join(data, "conversation"));
    for (const linked of [join(data, "conversation"), join(data, "attachments", "conversation")]) {
      expect(
        find(tools, {
          [BRIDGE_ATTACHMENT_ROOT_ENV]: linked,
          [COORDINATOR_PROTECTED_DATA_DIR_ENV]: data,
        }),
      ).toBeUndefined();
    }
    expect(await readdir(join(outside, "conversation"))).toEqual([]);

    // A link above the data directory is the user's own choice.
    await symlink(root, join(root, "alias"));
    expect(
      find(tools, {
        [BRIDGE_ATTACHMENT_ROOT_ENV]: join(root, "alias", "attachments"),
        [COORDINATOR_PROTECTED_DATA_DIR_ENV]: join(root, "alias"),
      }),
    ).toEqual({
      directory: join(root, "alias", "attachments", ".orkestrator-git"),
      launcher: true,
    });
  });

  test("uses a Git in the applications folder itself, without a launcher", async () => {
    const readableApplications = join(root, "Applications");
    const findIn = (directory: string) =>
      findCoordinatorGit(env, {
        platform: "darwin",
        developerDirectory: () => directory,
        readableApplications,
      });
    const tools = await developerTools("Applications/Xcode.app");
    const direct = { directory: join(tools, "usr", "bin"), launcher: false };
    expect(findIn(tools)).toEqual(direct);
    // The place the Git really is decides, in both directions.
    await symlink(tools, join(root, "selected"));
    expect(findIn(join(root, "selected"))).toEqual(direct);
    expect(await readdir(attachments)).toEqual([]);

    await symlink(await developerTools("elsewhere"), join(readableApplications, "Linked.app"));
    expect(findIn(join(readableApplications, "Linked.app"))?.launcher).toBe(true);
    expect(findIn(await developerTools("Applications-old"))?.launcher).toBe(true);
  });

  test("asks xcode-select for the selected tools", async () => {
    const tools = await developerTools("tools");
    const xcodeSelect = join(root, "xcode-select");
    await writeFile(xcodeSelect, `#!/bin/sh\n[ "$*" = -p ] && echo '${tools}'\n`);
    await chmod(xcodeSelect, 0o755);
    expect(
      findCoordinatorGit(env, { platform: "darwin", xcodeSelect, xcodeSelectTimeoutMs: 30_000 }),
    ).toMatchObject({ launcher: true });
  });

  test("gives up on an xcode-select that does not answer in time", async () => {
    const tools = await developerTools("tools");
    const xcodeSelect = join(root, "xcode-select");
    // It does answer in the end, so a lost time limit finds the tools and fails here.
    const script = `Bun.sleepSync(3_000); console.log(${JSON.stringify(tools)});`;
    await writeFile(xcodeSelect, `#!/bin/sh\nexec '${process.execPath}' -e '${script}'\n`);
    await chmod(xcodeSelect, 0o755);
    expect(
      findCoordinatorGit(env, { platform: "darwin", xcodeSelect, xcodeSelectTimeoutMs: 100 }),
    ).toBeUndefined();
  }, 20_000);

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
