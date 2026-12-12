import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CommandContext } from "./context.js";
import { generateEnvironmentNameWithCodexExec } from "./agent-support.js";
import {
  buildCodexOneShotCommandArgs,
  DISABLED_CODEX_TITLE_FEATURES,
} from "../session-title-runners.js";

/**
 * Environment naming runs the session title's one-shot `codex exec`
 * (network-bytes 1008). A fake `codex` in the managed toolchain directory
 * stands in for the model: it records its arguments and stdin and writes a
 * slug where `--output-last-message` says. Nothing reaches a provider.
 */

const directories: string[] = [];
afterAll(async () => {
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function fakeCodex(answer: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ork-env-name-"));
  directories.push(root);
  const bin = path.join(root, "toolchain");
  const temporaryRoot = path.join(root, "tmp");
  await mkdir(bin, { recursive: true });
  await mkdir(temporaryRoot, { recursive: true });
  const argsLog = path.join(root, "args.log");
  const stdinLog = path.join(root, "stdin.log");
  await writeFile(
    path.join(bin, "codex"),
    `#!/bin/sh
printf '%s\\n' "$@" > '${argsLog}'
cat > '${stdinLog}'
out=""
previous=""
for arg in "$@"; do
  if [ "$previous" = "--output-last-message" ]; then out="$arg"; fi
  previous="$arg"
done
printf '%s' '${answer}' > "$out"
`,
  );
  await chmod(path.join(bin, "codex"), 0o755);
  const context = {
    toolchainBinDir: bin,
    resourceRoot: path.join(root, "resources"),
    appRoot: path.join(root, "app"),
  } as unknown as CommandContext;
  return {
    context,
    temporaryRoot,
    args: async () => (await readFile(argsLog, "utf8")).trimEnd().split("\n"),
    stdin: () => readFile(stdinLog, "utf8"),
  };
}

describe("environment naming", () => {
  test("the naming command line is the lean one-shot run a session title uses", async () => {
    const fake = await fakeCodex('{"slug":"dark-mode"}');
    await generateEnvironmentNameWithCodexExec("Add dark mode to the app", fake.context, {
      temporaryRoot: fake.temporaryRoot,
    });
    const args = await fake.args();
    const directory = args[args.indexOf("--cd") + 1]!;
    expect(args).toEqual(
      buildCodexOneShotCommandArgs(
        directory,
        path.join(directory, "name.txt"),
        path.join(directory, "model-catalog.json"),
        path.join(directory, "name-schema.json"),
      ),
    );
    for (const feature of DISABLED_CODEX_TITLE_FEATURES) {
      expect(args[args.indexOf(feature) - 1]).toBe("--disable");
    }
    expect(args).toContain("--ignore-user-config");
    expect(args).toContain("skills.include_instructions=false");
    expect(args.at(-1)).toBe("-");
    // The prompt travels on stdin, never on the command line.
    expect(args.join("\n")).not.toContain("Add dark mode");
    expect(await fake.stdin()).toContain('"Add dark mode to the app"');
    // The temporary directory is removed afterwards.
    expect(await readdir(fake.temporaryRoot)).toEqual([]);
  });

  test("a naming run against the fake model returns a usable name", async () => {
    const fake = await fakeCodex('{"slug": "Fix Login Bug!"}');
    expect(
      await generateEnvironmentNameWithCodexExec("Fix the login bug", fake.context, {
        temporaryRoot: fake.temporaryRoot,
      }),
    ).toBe("fix-login-bug");
  });

  test("a failed run throws, so creation keeps its placeholder name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ork-env-name-fail-"));
    directories.push(root);
    await expect(
      generateEnvironmentNameWithCodexExec(
        "Anything",
        { toolchainBinDir: root, resourceRoot: root, appRoot: root } as unknown as CommandContext,
        {
          temporaryRoot: root,
          run: async () => {
            throw new Error("codex exited 1");
          },
        },
      ),
    ).rejects.toThrow("codex exited 1");
    expect(await readdir(root)).toEqual([]);
  });
});
