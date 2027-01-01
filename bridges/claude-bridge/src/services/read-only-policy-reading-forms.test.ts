import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { protectedDataDirBoundary } from "@orkestrator/protocol/node/coordinator-read-boundary";
import {
  coordinatorProcessPolicy,
  createCoordinatorReadOnlyHook,
  isReadOnlyShellCommand,
} from "./read-only-policy.js";

/**
 * The reading forms a reviewer's shell admits beyond plain commands (file
 * patterns, brace lists, output sent to `/dev/null`, more reading programs),
 * each next to the nearest form that writes, runs a program, prints the
 * environment or leaves the checkout.
 */

let root = "";
let checkout = "";

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "read-only-forms-")));
  checkout = join(root, "checkout");
  mkdirSync(join(checkout, "src"), { recursive: true });
  mkdirSync(join(checkout, "options"));
  mkdirSync(join(root, "data"));
  for (const name of ["a.ts", "b.ts", "it's.md", "src/c.ts"]) {
    writeFileSync(join(checkout, name), "fixture\n");
  }
  // File names that read as options of the command given `*`.
  for (const name of ["-o", "--output=x", "-delete", "in.txt"]) {
    writeFileSync(join(checkout, "options", name), "fixture\n");
  }
  // `-z` makes `rg` and `file` start a decompressor for the file beside it.
  mkdirSync(join(checkout, "zipped"));
  for (const name of ["-z", "a.gz"]) writeFileSync(join(checkout, "zipped", name), "fixture\n");
  writeFileSync(join(root, "data", "secret"), "fixture\n");
  symlinkSync(join(root, "data"), join(checkout, "linked"));
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function judge(command: string) {
  return isReadOnlyShellCommand(command, {
    commandSandbox: "required",
    role: "read-only",
    cwd: checkout,
  });
}

function expectDecisions(allowed: boolean, commands: readonly string[]) {
  for (const command of commands) {
    expect({ command, allowed: judge(command).allowed }).toEqual({ command, allowed });
  }
}

describe("file patterns and brace lists", () => {
  test("a pattern runs as the names it matches", () => {
    for (const [command, runs] of [
      ["cat *.ts", "cat a.ts b.ts"],
      ["cat ./*.ts", "cat ./a.ts ./b.ts"],
      ["wc -l [ab].ts src/?.ts", "wc -l a.ts b.ts src/c.ts"],
      ["cat *.md", `cat 'it'\\''s.md'`],
      ["cat {a,b}.ts", "cat a.ts b.ts"],
      ["cd src && cat *.ts", `cd -P -- ${"ROOT"}/src && cat c.ts`],
      // One that matches nothing reaches the program as written, as in bash.
      ["grep -rn x --include=*.tsx .", "grep -rn x '--include=*.tsx' ."],
    ] as const) {
      expect({ command, runs: judge(command).command }).toEqual({
        command,
        runs: runs.replace("ROOT", checkout),
      });
    }
  });

  test("a matched name that is an option is judged as one", () => {
    expectDecisions(false, [
      "cd options && sort *",
      "cd options && find *",
      "cd options && git diff *",
      "cd zipped && rg needle *",
      "cd zipped && file *",
      // `uniq` would write to the second file it is given.
      "uniq *.ts",
    ]);
    // The same names behind a folder are only files.
    expectDecisions(true, [
      "sort options/*",
      "cd options && cat in*",
      "cd zipped && rg needle ./*",
      "cd zipped && file ./*",
      "rg needle zipped/*",
    ]);
  });

  test("a pattern may not list outside the checkout, choose a program or follow an unsure `cd`", () => {
    for (const [command, reason] of [
      ["cat ../data/*", "outside this checkout"],
      ["cat /etc/*", "outside this checkout"],
      ["cat linked/*", "outside this checkout"],
      // `linked` is matched by the pattern, and the rest of the word looks inside it.
      ["cat */secret", "outside this checkout"],
      ["cat link*/secret", "outside this checkout"],
      ["cat ./*/secret", "outside this checkout"],
      ["cat src/*/../../../data/secret", "`..` after"],
      ["*.ts x", "as a program"],
      ["cd src; cat *.ts", "Join them with `&&`"],
    ] as const) {
      const verdict = judge(command);
      expect({ command, ...verdict }).toEqual({
        command,
        allowed: false,
        reason: expect.stringContaining(reason),
      });
    }
    // A link that leads out does not stop a pattern that finds nothing behind it.
    expect(judge("cat */c.ts").command).toBe("cat src/c.ts");
    expect(judge("ls -d l*/").command).toBe("ls -d linked/");
  });

  test("the protected data folder stays closed to a pattern's matches", async () => {
    const hook = createCoordinatorReadOnlyHook(coordinatorProcessPolicy({}), [], {
      commandSandbox: "required",
      role: "read-only",
      readBoundary: protectedDataDirBoundary(join(root, "data"), [])!,
      workspaceRoot: checkout,
    });
    const decide = async (command: string) =>
      (
        (await hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command },
            cwd: checkout,
          } as never,
          undefined as never,
          { signal: new AbortController().signal } as never,
        )) as { hookSpecificOutput?: { permissionDecision?: string } }
      ).hookSpecificOutput?.permissionDecision;
    expect(await decide("cat *.ts 2>/dev/null")).toBeUndefined();
    // `linked` leads into the data folder: the pattern may not look inside it, and
    // where it only names it, the boundary refuses it.
    expect(await decide("cat link*/secret")).toBe("deny");
    expect(await decide("grep -r x l*")).toBe("deny");
    expect(await decide("cat {a.ts,../data/secret}")).toBe("deny");
  });
});

describe("output sent away", () => {
  test("only /dev/null and the other output stream are allowed", () => {
    expectDecisions(true, [
      "ls missing 2>/dev/null",
      "git log -3 2>&1 | head -5",
      "grep -q x a.ts >/dev/null 2>&1 && echo found",
      "cat a.ts 2>/dev/null || echo none",
    ]);
    expectDecisions(false, [
      "ls > out",
      "ls 2>err",
      "ls 2>/dev/null > out",
      "ls 2>/dev/null >/dev/null/../../tmp/x",
      "touch x 2>/dev/null",
      "sort -o out a.ts 2>/dev/null",
    ]);
  });
});

describe("the added programs", () => {
  test("each reads, and its nearest harmful form is refused", () => {
    expectDecisions(true, [
      "shasum -a 256 a.ts",
      "df -h .",
      "paste a.ts b.ts",
      "fold -w 80 a.ts",
      "uptime",
      "cmp a.ts b.ts",
      "uname -a",
      "echo ===",
      `grep -n "foo$" a.ts`,
      "command -v bun",
      "command -v bun node git",
      "uniq -c a.ts",
      "jq .env.name package.json",
      `jq -r '.scripts | keys[]' package.json`,
      // Only jq's program can read the environment, not a file or value named like it.
      "jq .name packages/env/package.json",
      "jq -r .name include/a.json import/b.json",
      "jq -rn --arg env x --indent 2 '.[$x]'",
      "rg -tzig needle src",
      "file -b a.gz",
      "diff -u a.ts b.ts",
      "diff -r -xlib src options",
      "rg -g '*.gz' --files",
      "printf 'plain text\\n'",
      "printf '%s: %-10s|%.3s %% %b\\n' a b c d",
    ]);
    expectDecisions(false, [
      "df --sync",
      "df --sy",
      "command bun test",
      "command -p -v bun",
      "command -v",
      "command rm a.ts",
      "uniq a.ts out",
      "uniq a.ts -c",
      "sort -oout a.ts",
      "sort --compress-program=sh a.ts",
      "jq env a.json",
      "jq -n '$ENV.PATH'",
      `jq -n '"\\(env.PATH)"'`,
      "jq -f program.jq a.json",
      "jq -L lib . a.json",
      `jq 'import "m" as m; .' a.json`,
      `jq 'include "m"; .' a.json`,
      "jq -r --arg a b --indent 2 env a.json",
      "jq -- env a.json",
      // An option this does not know may take a value, so nothing is surely the program.
      "jq --new x env",
      "jq --new env/x .",
      "rg -z needle a.gz",
      "rg -iz needle a.gz",
      "rg --search-zip needle a.gz",
      "file -z a.gz",
      "file -bZ a.gz",
      "file --uncompress a.gz",
      "file --uncompress-n a.gz",
      "diff -l a.ts b.ts",
      "diff -ul a.ts b.ts",
      "diff --pag a.ts b.ts",
      // `-v` runs the subscript's command, or changes what later commands run.
      "printf -v 'a[$(touch x)]' x",
      "printf -v PATH /tmp/x; git log",
      "printf -vPATH x",
      "printf -- '%s' x",
      // zsh evaluates a number as arithmetic, which runs the same subscript.
      "printf '%d' 'a[$(touch x)]'",
      "printf '%*s' 'a[$(touch x)]' x",
      "printf",
    ]);
  });

  test("the added Git reads run, and their forms that run a program do not", () => {
    expectDecisions(true, [
      "git check-ignore -v a.ts",
      "git check-attr -a a.ts",
      "git for-each-ref --format='%(refname) %(objectname)' refs/heads",
      "git --version",
      "git version",
      // Not straight after the subcommand, it is only text.
      "git grep -n -- '--help' a.ts",
    ]);
    expectDecisions(false, [
      // Checks a signature, which runs the configured gpg program.
      "git for-each-ref --format='%(signature)'",
      "git for-each-ref --format '%(signature:grade)'",
      "git for-each-ref --sort=signature",
      "git --version --exec-path=x status",
      "git -c alias.version='!sh' version",
      "git update-ref refs/heads/x HEAD",
      // Starts the manual viewer.
      "git log --help",
      "git -P status --help",
      "git branch --help",
      "git --version --help",
    ]);
    // A version needs no sandbox; anything that reads the repository does.
    for (const [command, allowed] of [
      ["git --version", true],
      ["git check-ignore a.ts", false],
      ["git --version x", false],
    ] as const) {
      expect({
        command,
        allowed: isReadOnlyShellCommand(command, { commandSandbox: "unavailable" }).allowed,
      }).toEqual({ command, allowed });
    }
  });
});

describe("refusals", () => {
  test("each names the part refused and a form that works", () => {
    for (const [command, part, form] of [
      ["sort -o out a.ts", "`-o`", "`sort file`"],
      ["find . -exec rm {} ;", "`-exec`", "`find . -name '*.ts'`"],
      ["uniq a.ts out", "`out`", "one input file"],
      ["sed -i s/a/b/ a.ts", "`-i s/a/b/ a.ts`", "`sed -n '10,20p' file`"],
      ["jq env a.json", "`env`", "`jq '.name' file.json`"],
      ["git diff --output=x", "`--output=x`", "Run `git diff` without it"],
      ["git commit -m x", "`git commit`", "These Git commands run: blame"],
      ["git branch -D x", "`git branch`", "`git branch --list`"],
      ["git --git-dir=x log", "`--git-dir=x`", "`git log -3`"],
      ["./cat a.ts", "`./cat`", "Write `cat` instead"],
      ["bun test", "`bun`", "These programs run: awk, basename"],
      ["cat a.ts > b", "`> b`", "`2>/dev/null`"],
      ["command rm x", "`rm x`", "`command -v <program>`"],
      ["printf -v PATH x", "`-v PATH x`", "`printf '%s\\n' text`"],
      ["rg -z x a.gz", "`-z`", "`rg <pattern> <path>`"],
    ] as const) {
      const { reason } = judge(command);
      expect({ command, reason }).toEqual({ command, reason: expect.stringContaining(part) });
      expect({ command, reason }).toEqual({ command, reason: expect.stringContaining(form) });
    }
  });

  test("a refused `cd` or `git -C` names the current folder", () => {
    for (const command of ["cd ..", "cd", "git -C .. status"]) {
      expect(judge(command).reason).toContain(`The current folder is \`${checkout}\`.`);
    }
    expect(judge("cd src && cd ../..").reason).toContain(
      `The current folder is \`${join(checkout, "src")}\`.`,
    );
  });
});
