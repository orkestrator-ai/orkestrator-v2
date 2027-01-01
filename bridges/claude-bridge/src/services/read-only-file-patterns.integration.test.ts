import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isReadOnlyShellCommand } from "./read-only-policy.js";

/**
 * File patterns against a real bash: the names the policy judges must be the
 * names the shell would have produced. Slow tier: it starts bash per case.
 */

let root = "";

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "read-only-patterns-")));
  for (const name of ["a", "b/c", "b/.hidden", "d[1]", "d1", "x y", "é.ts", "z.ts", "b/e/f.ts"]) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), "");
  }
  for (const name of [".dot", "-n", "q*", "a]b", "a-b", "a,b"]) writeFileSync(join(root, name), "");
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

test("a pattern matches what bash matches", () => {
  for (const words of [
    "*",
    "./*",
    "b/*",
    "b/*/*.ts",
    "*/c",
    "*/",
    ".d*",
    "b/.h*",
    "d[1]",
    "d[[]1]",
    "d?1?",
    "[!a-c]*",
    "[^a-c]*",
    "[]a]*",
    "a[],-]b",
    "a[,-]b",
    "*.ts",
    "?.ts",
    "x*",
    "'x '*",
    '"q*"*',
    "q\\**",
    "*none*",
    "b/none/*",
    "{a,z}*",
    "b//*",
    "**",
  ]) {
    const command = `printf ${"'<%s>\\n'"} ${words}`;
    const verdict = isReadOnlyShellCommand(command, {
      commandSandbox: "required",
      role: "read-only",
      cwd: root,
    });
    const output = (script: string) =>
      Bun.spawnSync(["bash", "--norc", "--noprofile", "-c", script], {
        cwd: root,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
      })
        .stdout.toString()
        .split("\n")
        // The order follows the shell's language (next test), so only the set is compared.
        .toSorted();
    expect({ words, allowed: verdict.allowed }).toEqual({ words, allowed: true });
    expect({ words, output: output(verdict.command ?? command) }).toEqual({
      words,
      output: output(command),
    });
  }
}, 30_000);

test("the names come in the order bash gives them in the C locale", () => {
  const folder = join(root, "order");
  mkdirSync(folder);
  for (const name of ["b", "A", "c", "D", "_e", "é", "-f"]) writeFileSync(join(folder, name), "");
  const command = "printf '%s\\n' *";
  const verdict = isReadOnlyShellCommand(command, {
    commandSandbox: "required",
    role: "read-only",
    cwd: folder,
  });
  const output = (script: string) =>
    Bun.spawnSync(["bash", "--norc", "--noprofile", "-c", script], {
      cwd: folder,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
    }).stdout.toString();
  expect(output(verdict.command!)).toBe("-f\nA\nD\n_e\nb\nc\né\n");
  expect(output(command)).toBe(output(verdict.command!));
});
