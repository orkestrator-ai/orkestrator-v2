/**
 * The exec-policy rules a sandbox-off read-only turn reads through. The
 * runtime side (written before the thread starts, never for other turns) is
 * in `app-server-runtime-read-only-sandbox.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CODEX_READ_ONLY_ALLOWED_GIT_SUBCOMMANDS,
  CODEX_READ_ONLY_ALLOWED_PROGRAMS,
  CODEX_READ_ONLY_RULES_FILENAME,
  codexReadOnlyDeclineDetail,
  codexReadOnlyExecRules,
  codexReadOnlyExecRulesInstructions,
  ensureCodexReadOnlyExecRules,
} from "./codex-read-only-exec-rules.js";
import { joinCommandArguments } from "./history/code-mode-commands.js";

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ork-codex-rules-"));
});
afterEach(() => {
  chmodSync(home, 0o700);
  rmSync(home, { recursive: true, force: true });
});

describe("read-only exec-policy rules", () => {
  // A prefix rule lets any arguments follow, so a program with any option
  // that writes a file or runs another program must never be on the list.
  test("allow no program with an option that writes a file or runs another", () => {
    for (const program of ["rg", "sed", "find", "awk", "sort", "uniq", "tree", "file", "diff"]) {
      expect(CODEX_READ_ONLY_ALLOWED_PROGRAMS).not.toContain(program);
    }
    for (const launcher of ["xargs", "env", "bash", "sh", "git", "timeout", "nice"]) {
      expect(CODEX_READ_ONLY_ALLOWED_PROGRAMS).not.toContain(launcher);
    }
    for (const sub of ["diff", "show", "log", "grep", "branch", "config", "-c", "-C"]) {
      expect(CODEX_READ_ONLY_ALLOWED_GIT_SUBCOMMANDS).not.toContain(sub);
    }
  });

  test("are two allow rules and one forbidding rule in Codex's Starlark rule language", () => {
    const rules = codexReadOnlyExecRules();
    expect(rules.match(/prefix_rule\(/g)).toHaveLength(3);
    expect(rules.match(/decision = "allow"/g)).toHaveLength(2);
    expect(rules.match(/decision = "forbidden"/g)).toHaveLength(1);
    expect(rules).not.toContain('"prompt"');
    const list = (values: readonly string[]) => JSON.stringify(values).replaceAll(",", ", ");
    expect(rules).toContain(`pattern = [${list(CODEX_READ_ONLY_ALLOWED_PROGRAMS)}],`);
    const git = list(CODEX_READ_ONLY_ALLOWED_GIT_SUBCOMMANDS);
    expect(rules).toContain(`pattern = ["git", ${git}],\n    decision = "allow"`);
    // `git status --help` starts the manual viewer, so the stricter rule names it.
    expect(rules).toContain(`pattern = ["git", ${git}, "--help"],\n    decision = "forbidden"`);
  });

  test("tell the model every allowed command", () => {
    const instructions = codexReadOnlyExecRulesInstructions();
    for (const program of CODEX_READ_ONLY_ALLOWED_PROGRAMS) expect(instructions).toContain(program);
    for (const sub of CODEX_READ_ONLY_ALLOWED_GIT_SUBCOMMANDS) {
      expect(instructions).toContain(`git ${sub}`);
    }
    expect(instructions).toContain("Read a prepared diff file first");
    expect(instructions).toContain("an unquoted file pattern");
  });

  test("the transcript names the part of a declined command and a form that runs", () => {
    for (const [command, part, form] of [
      ["/bin/bash -lc 'cat src/*.ts'", "`src/*.ts`", "`git ls-files`"],
      ["/bin/bash -lc 'cat a.ts 2>/dev/null'", "`2>/dev/null`", "leave it out"],
      ["/bin/bash -lc 'git diff a...b | head -200'", "`git diff`", "prepared diff"],
      [`/bin/bash -lc "sed -n '1,80p' src/app.ts"`, "`sed`", "these programs run: basename"],
      ['bash -lc "cat \\$HOME/x"', "(`$`)", "write the value out"],
      ["cat a.ts && (cd src; ls)", "subshell", "write the commands"],
      ["cat {a,b}.ts", "brace list", "names out"],
      ["rm -rf build", "`rm`", "these programs run"],
      // Starts the system's `pr`.
      ["/bin/bash -lc 'diff -l a.ts b.ts'", "`diff`", "these programs run"],
      ["/bin/bash -lc 'cat a.ts |& wc -l'", "`|&`", "write `|`"],
      ["/bin/bash -lc 'cat a.ts &'", "background command (`&`)", "leave the `&` out"],
      ["cat a.ts & cat b.ts && pwd", "background command (`&`)", "leave the `&` out"],
      // The script's quoting has several pieces.
      [
        joinCommandArguments(["/bin/bash", "-lc", "sed -n '1,80p' src/app.ts"]),
        "`sed`",
        "these programs run: basename",
      ],
      [`/bin/zsh -lc 'cat '"'"'a b'"'"' > x'`, "`> x`", "leave it out"],
      ["/bin/bash -lc cat\\ src/\\*.ts", "`src/*.ts`", "`git ls-files`"],
    ] as const) {
      const detail = codexReadOnlyDeclineDetail(command);
      expect({ command, detail }).toEqual({ command, detail: expect.stringContaining(part) });
      expect({ command, detail }).toEqual({ command, detail: expect.stringContaining(form) });
    }
    // Quoted operators are text, and a command that names nothing unusual has no detail.
    for (const command of [
      "/bin/bash -lc 'cat review-package.json'",
      `/bin/bash -lc "grep -n 'a*b > c' src/app.ts | head -5"`,
      "git status --short; git rev-parse HEAD",
      "cat a.ts && grep -n '|& x &' a.ts",
      joinCommandArguments(["/bin/bash", "-lc", "grep -n 'a & b' src/app.ts"]),
      // Not one script word: nothing certain can be said about it.
      "/bin/bash -lc rm x",
      "/bin/bash -lc 'rm x' y",
      "/bin/bash -lc 'rm x",
      "",
    ]) {
      expect({ command, detail: codexReadOnlyDeclineDetail(command) }).toEqual({
        command,
        detail: undefined,
      });
    }
  });

  test("are written into CODEX_HOME/rules, leaving no temporary file", async () => {
    await ensureCodexReadOnlyExecRules(home);
    const directory = join(home, "rules");
    expect(readdirSync(directory)).toEqual([CODEX_READ_ONLY_RULES_FILENAME]);
    expect(await readFile(join(directory, CODEX_READ_ONLY_RULES_FILENAME), "utf8")).toBe(
      codexReadOnlyExecRules(),
    );
  });

  test("are not rewritten when unchanged, and restored when edited", async () => {
    const path = join(home, "rules", CODEX_READ_ONLY_RULES_FILENAME);
    await ensureCodexReadOnlyExecRules(home);
    const written = statSync(path).ino;
    await ensureCodexReadOnlyExecRules(home);
    expect(statSync(path).ino).toBe(written);

    writeFileSync(path, 'prefix_rule(pattern = ["rm"], decision = "allow")\n');
    await ensureCodexReadOnlyExecRules(home);
    expect(await readFile(path, "utf8")).toBe(codexReadOnlyExecRules());
  });

  // Root ignores directory permissions, so the failure cannot be staged there.
  test.skipIf(process.getuid?.() === 0)(
    "a write that fails rejects and leaves no temporary file behind",
    async () => {
      chmodSync(home, 0o500);
      await expect(ensureCodexReadOnlyExecRules(home)).rejects.toThrow();
      expect(readdirSync(home)).toEqual([]);
    },
  );
});
