/**
 * The builder's check tries the packaging tools electron-builder will use, so
 * its pins must be app-builder-lib's, and the skill and the guide must name
 * the order and commands the release script has, and no machine.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  LINUX_BUILDERS_EXAMPLE,
  LINUX_BUILDERS_FILE,
} from "../../../scripts/release-linux-builders";
import {
  EXIT_BUSY,
  EXIT_CLAIMED,
  EXIT_NOT_READY,
  LINUX_BUILDER_ORDER,
  releaseLinuxHelp,
  REMOTE_SCRIPT_PATH,
} from "../../../scripts/release-linux-remote";

const root = path.resolve(import.meta.dir, "../../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const script = readFileSync(REMOTE_SCRIPT_PATH, "utf8");

function pin(name: string): string {
  const value = new RegExp(`^${name}=(\\S+)$`, "m").exec(script)?.[1];
  if (!value) throw new Error(`${name} is not in release-linux-remote.sh`);
  return value;
}

describe("packaging tool pins", () => {
  // app-builder-lib is electron-builder's dependency, not the root's.
  const builder = Bun.resolveSync("electron-builder/package.json", root);
  const library = path.dirname(
    Bun.resolveSync("app-builder-lib/package.json", path.dirname(builder)),
  );
  const toolset = (name: string) =>
    readFileSync(path.join(library, `out/toolsets/${name}.js`), "utf8");

  test.each([
    ["linux", "fpm_release", "fpm_x64"],
    ["linux", "fpm_release", "fpm_arm64"],
    ["7zip", "sevenzip_release", "sevenzip_x64"],
    ["7zip", "sevenzip_release", "sevenzip_arm64"],
  ])("%s.js has %s and %s", (file, release, tool) => {
    const source = toolset(file);
    expect(source).toContain(pin(release));
    expect(source).toContain(`"${pin(tool)}": "${pin(`${tool}_sha`)}"`);
  });

  test("the AppImage tools are the toolset package.json selects", () => {
    const { build } = JSON.parse(read("package.json")) as {
      build: { toolsets: { appimage: string } };
    };
    const version = build.toolsets.appimage;
    expect(pin("appimage_release")).toBe(`appimage@${version}`);
    const checksums = toolset("linux").split(`"${version}": {`)[1]?.split("}")[0];
    expect(checksums).toContain(`"${pin("appimage_file")}": "${pin("appimage_sha")}"`);
  });
});

test("both halves of the release script use the same exit codes", () => {
  expect(pin("exit_not_ready")).toBe(String(EXIT_NOT_READY));
  expect(pin("exit_busy")).toBe(String(EXIT_BUSY));
  expect(pin("exit_claimed")).toBe(String(EXIT_CLAIMED));
});

describe("the skill, the script's help and the guide agree", () => {
  const skill = read(".claude/skills/release/SKILL.md");
  const guide = read("docs/development/releasing.md");
  const oneLine = (text: string) => text.replaceAll("`", "").replace(/\s+/g, " ");

  test.each([
    ["skill", skill],
    ["help", releaseLinuxHelp()],
    ["guide", guide],
  ])("%s gives the machines' order, where they are named and the commands", (_name, text) => {
    expect(oneLine(text)).toContain(LINUX_BUILDER_ORDER);
    expect(text).toContain(LINUX_BUILDERS_FILE);
    expect(text).toContain(LINUX_BUILDERS_EXAMPLE);
    for (const mode of ["check", "build", "attach"]) {
      expect(text).toContain(`mise run release:linux -- ${mode}`);
    }
  });

  test("no command in the skill or the guide names a machine", () => {
    for (const text of [skill, guide]) {
      const commands = Array.from(text.matchAll(/```bash\n([\s\S]*?)```/g), (match) => match[1]!);
      expect(commands.length).toBeGreaterThan(0);
      for (const command of commands) expect(command).not.toMatch(/\bssh |--host [^<]/);
    }
  });

  test("the skill's logged commands run on an account without the log directory", () => {
    const recipes = Array.from(skill.matchAll(/```bash\n([\s\S]*?)```/g), (match) => match[1]!)
      .filter((recipe) => recipe.includes("F=~/.cache/orkestrator-release-notes/"))
      .map((recipe) => recipe.replaceAll("<mode>", "check"));
    // The preflight and approval recipe, the Linux build and the publish.
    expect(recipes).toHaveLength(3);
    for (const recipe of recipes) {
      const home = mkdtempSync(path.join(tmpdir(), "ork-release-skill-"));
      try {
        mkdirSync(path.join(home, "bin"));
        writeFileSync(path.join(home, "bin/mise"), '#!/bin/sh\necho "ran $*"\nexit 7\n');
        chmodSync(path.join(home, "bin/mise"), 0o755);
        const result = Bun.spawnSync(["bash", "-c", `${recipe}\ncat "$F"`], {
          env: { HOME: home, PATH: `${home}/bin:/usr/bin:/bin` },
        });
        expect(result.stdout.toString(), result.stderr.toString()).toMatch(
          /^ran run release:.*\nEXIT=7\n$/,
        );
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });
});
