import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import { openCode2PolicyRules, openCode2SteadyRules, openCode2TurnRules } from "./permissions.js";
import {
  REVIEW_SHELL_DENIED_BY_RULES,
  REVIEW_SHELL_READS,
  REVIEW_SHELL_REFUSED_BY_GUARD,
} from "./review-shell-cases.test-support.js";
import {
  REVIEW_SHELL_POLICY,
  buildOpenCode2ReviewShellPluginSource,
  checkReviewShell,
  type ReviewShellPolicy,
} from "./review-shell-plugin.js";
import { OPENCODE_REVIEWER_SHELL_RUNS } from "../reviewer-shell-instructions.js";

const refusal = (command: string) => {
  const verdict = checkReviewShell(command, REVIEW_SHELL_POLICY);
  return "refused" in verdict ? verdict.refused : null;
};
const hardened = (command: string, policy: ReviewShellPolicy = REVIEW_SHELL_POLICY) => {
  const verdict = checkReviewShell(command, policy);
  if ("refused" in verdict) throw new Error(`refused: ${verdict.refused}`);
  return verdict.command;
};

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function temporary(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "ork-review-shell-plugin-"));
  roots.push(root);
  return root;
}

describe("checkReviewShell", () => {
  test.each(REVIEW_SHELL_READS.map(([command]) => [command]))("reads: %s", (command) => {
    expect(refusal(command)).toBeNull();
  });

  test.each([...REVIEW_SHELL_DENIED_BY_RULES, ...REVIEW_SHELL_REFUSED_BY_GUARD].map((c) => [c]))(
    "refuses: %s",
    (command) => {
      expect(refusal(command)).toBeString();
    },
  );

  test("quoted operators and option look-alikes are only text", () => {
    for (const command of [
      "rg 'a|b;c&d(e){f,g}' src",
      'git grep "price: $" -- a.txt',
      "git log --oneline --text --output-indicator-new=+ -3",
      "git rev-list --filter=blob:none HEAD",
      "git show HEAD@{1} && git log 'HEAD@{upstream}..'",
      "git diff HEAD~1 -- *.ts",
      "git grep -eOther a.txt",
      "rg foo src/*.ts # where is it used",
      "cd docs && ls",
      "git log -1 HEAD@{1}..HEAD",
      "git grep -n foo HEAD -- src/*.ts",
      "git log --grep=x -- *.ts",
      "git status -uno",
      "rg -e fizz -g '*.ts' src",
      "rg -ebuzz src",
      "echo a | uniq -",
      "uniq -- a.txt",
      "jq '.items[0]' a.json",
      "jq .name packages/env/package.json include/a.json",
      "jq -r --arg name env/x '.[$name]' src/*.json",
      "git for-each-ref refs/heads/*",
      "git for-each-ref --sort=refname --format='%(refname)' refs/tags/v*",
      "",
    ]) {
      expect({ command, refusal: refusal(command) }).toEqual({ command, refusal: null });
    }
  });

  test("names what was refused", () => {
    expect(refusal("git show HEAD; touch x")).toBe("touch");
    expect(refusal("echo x; git push")).toBe("git push");
    expect(refusal("export A=1; git diff")).toBe("export");
    expect(refusal("A=1; git diff")).toBe("a variable assignment");
    expect(refusal("git show HEAD 2>err")).toBe("the redirection `2>err`");
    expect(refusal("git show HEAD &> err | cat")).toBe("the redirection `&> err`");
    expect(refusal("cat < a.txt")).toBe("the redirection `< a.txt`");
    expect(refusal("cat a.txt >&2")).toBe("the redirection `>&2`");
    expect(refusal("sort -ro x a.txt")).toBe("sort with -ro");
    expect(refusal("uniq a.txt b.txt")).toContain("uniq with more than one");
    expect(refusal("echo x | uniq - b.txt")).toContain("uniq with more than one");
    expect(refusal("jq -n en?")).toBe("jq with the unquoted pattern en? (quote it)");
    expect(refusal("jq .items[0] a.json")).toContain("unquoted pattern .items[0]");
    // An unknown option may take a value, so every argument is read as the program.
    expect(refusal("jq --new x env/a.json")).toContain("jq with env");
    expect(refusal("jq . 'env'")).toContain("jq with env");
    expect(refusal("git for-each-ref --format='%(sig'*")).toContain("for-each-ref with the unq");
    expect(refusal("git log --pretty=%*")).toContain("quote it");
    expect(refusal("sed 5q a.txt")).toContain("sed");
    expect(refusal("git diff --output=x")).toBe("git with --output");
    expect(refusal("git log --help")).toBe("git log --help, which starts the manual viewer");
    expect(refusal("git grep -n -- '--help' a.ts")).toBeNull();
    expect(refusal("rg foo *.ts")).toContain("quote it");
    expect(refusal("git log --format=%G?")).toContain("git with");
    expect(refusal("rg -z foo a.gz")).toBe("rg with -z");
    expect(refusal("git log --{a},b}")).toContain("brace expansion");
    expect(refusal("echo 'a$'")).toContain("echo with a $");
  });

  test("gives a form that works", () => {
    const instead = (command: string) => {
      const verdict = checkReviewShell(command, REVIEW_SHELL_POLICY);
      return "refused" in verdict ? verdict.instead : null;
    };
    for (const [command, form] of [
      ["cat a > b", "`2>/dev/null`"],
      ["cat $F", "Write its value out"],
      ["for f in a b; do cat $f; done", "one command for each file"],
      ["cat {a,b}.ts", "`a.ts b.ts`"],
      ["sed -n '/a/,/b/p' a.ts", "`sed -n '10,20p;40,50p' file`"],
      ["sed -n 1p 'a b.ts'", "plain file names"],
      ["sort -o a a", "`sort file`"],
      ["uniq a b", "`sort file | uniq -c`"],
      ["jq env a.json", "`jq '.name' file.json`"],
      ["find . -exec rm {} ;", "`find . -name '*.ts'`"],
      ["git diff --output=x", "without it"],
      ["git push", "These Git commands run: status, diff"],
      ["command rm x", "`command -v <program>`"],
      ["cat a &", "without the `&`"],
    ] as const) {
      expect({ command, instead: instead(command) }).toEqual({
        command,
        instead: expect.stringContaining(form),
      });
    }
  });

  test("the instructions name every program that runs", () => {
    for (const program of [...REVIEW_SHELL_POLICY.programs, "uniq", "command -v", "sed"]) {
      expect(OPENCODE_REVIEWER_SHELL_RUNS).toContain(`\`${program}`);
    }
  });

  test("redirections and sed scripts are written the way the rules know them", () => {
    for (const [command, runs] of [
      ["cat a 2> /dev/null", "cat a 2>/dev/null"],
      ["cat a 2>>/dev/null|wc -l", "cat a 2>/dev/null|wc -l"],
      ["cat a 1>/dev/null; pwd", "cat a >/dev/null; pwd"],
      ["cat a 2>& 1 | head", "cat a 2>&1 | head"],
      ["cat 2>/dev/null a b # why\npwd", "cat a b 2>/dev/null # why\npwd"],
      // Only a bare digit names a stream.
      ["cat a2>/dev/null", "cat a2 >/dev/null"],
      ["cat '2'>/dev/null", "cat '2' >/dev/null"],
      // An escaped space belongs to its word.
      ["cat a\\ >/dev/null", "cat a\\  >/dev/null"],
      ["cat a\\ \\ >/dev/null", "cat a\\ \\  >/dev/null"],
      ["cat a\\   2>/dev/null b", "cat a\\  b 2>/dev/null"],
      ["sed -n 1,3p a.txt", "sed -n '1,3p' a.txt"],
      ['sed -n "3p" a.txt 2>/dev/null', "sed -n '3p' a.txt 2>/dev/null"],
    ] as const) {
      expect({ command, runs: hardened(command) }).toEqual({ command, runs });
    }
    expect(hardened("git diff 2>/dev/null")).toEndWith(
      "; git diff --no-ext-diff --no-textconv --submodule=short 2>/dev/null",
    );
  });

  test("any other redirection is refused", () => {
    for (const command of [
      "cat a >/dev/nullx",
      "cat a >/dev/null'x'",
      "cat a >/dev/null/../x",
      // Not a space to a shell.
      "cat a >/dev/null\u00a0x",
      "cat a 2>&1x",
      "cat a 2>&2",
      "cat a >&1",
      "cat a 3>/dev/null",
      "cat a >|x",
      "cat a 2>/dev/null 2>/dev/null",
      "cat a >/dev/null 2>&1",
      ">/dev/null cat a",
      "cd docs 2>/dev/null",
      "echo a | uniq 2>/dev/null",
      "cat a |& wc",
    ]) {
      expect({ command, refusal: refusal(command) }).toEqual({
        command,
        refusal: expect.any(String),
      });
    }
  });

  test("what the rules refuse inside quotes is refused here with a reason", () => {
    for (const command of [
      "rg '=>' src",
      'git log --format="%an <%ae>"',
      "rg 'a`b' src",
      "rg '$(x)' src",
      "rg \\<foo src",
      "rg 'a\nb' src",
    ]) {
      expect(refusal(command)).toContain("write . in its place");
    }
    expect(refusal("git log -1 \\\n  --stat")).toContain("one line");
  });

  test("a command with an empty name is refused like any other program", () => {
    for (const command of ['""', '""; touch x', "''; echo x", "echo x; '' -n"]) {
      expect(refusal(command)).toBe("a command with an empty name");
    }
  });

  test("a -- that may be an option's value does not end the check of later patterns", () => {
    for (const command of [
      "find . -name -- *",
      "find . x -- -del*",
      "git log --grep -- *",
      "git log --grep -- -- *",
      "git diff --stat -- *.ts",
      "rg -e -- *",
      // With a file of that name, the pattern becomes a plain `--grep`.
      "git log --gre[=p] -- *",
    ]) {
      expect(refusal(command)).toContain("with the unquoted pattern");
    }
    for (const command of ["rg foo -- *", "rg --regexp=foo -- *", "git log --grep= -- *"]) {
      expect({ command, refusal: refusal(command) }).toEqual({ command, refusal: null });
    }
  });

  test("refuses what it cannot read to its end", () => {
    for (const command of ["echo 'a", 'echo "a', "{ git log; }", "(git log)", "cat {a{b},c}"]) {
      expect(refusal(command)).toBeString();
    }
    expect(refusal(`echo ${"a".repeat(20_000)}`)).toBeString();
  });
});

describe("a hardened command", () => {
  const ENV = {
    PATH: process.env.PATH,
    HOME: "/nonexistent",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  async function shell(cwd: string, command: string) {
    const child = Bun.spawn(["bash", "-c", command], {
      cwd,
      env: ENV,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { out, error, code };
  }
  async function repository() {
    const root = await temporary();
    const setup = await shell(
      root,
      `set -e
git init -q -b main repo; cd repo
git config user.name t; git config user.email t@example.com
echo one > a.txt; echo 'a.txt diff=driver' > .gitattributes
git add -A; git commit -qm first
echo two > a.txt; git commit -qam second`,
    );
    expect(setup).toMatchObject({ code: 0 });
    return { root, repo: path.join(root, "repo") };
  }

  test("keeps the text, adds flags per subcommand, and leaves a command without Git alone", () => {
    expect(hardened("echo x | head -n 1")).toBe("echo x | head -n 1");
    const command = hardened("cd a && git status; git diff HEAD~1 | head; git show; git blame b");
    expect(command).toStartWith("export GIT_OPTIONAL_LOCKS=0 ");
    expect(command).toEndWith(
      "; cd a && git status; git diff --no-ext-diff --no-textconv --submodule=short HEAD~1 | head; git show --no-ext-diff --no-textconv --submodule=short; git blame --no-textconv b",
    );
    expect(command).toContain(" GIT_CONFIG_COUNT=10 GIT_CONFIG_KEY_0=core.fsmonitor ");
  });

  test("keeps the configuration entries the shell already has", () => {
    const verdict = checkReviewShell("git status", REVIEW_SHELL_POLICY, "2");
    expect(verdict).toEqual({
      command: expect.stringContaining(" GIT_CONFIG_COUNT=12 GIT_CONFIG_KEY_2=core.fsmonitor "),
    });
    expect("command" in verdict && verdict.command).not.toContain("GIT_CONFIG_KEY_0=");
  });

  test("an escaped space before a redirection still names the same file", async () => {
    const root = await temporary();
    await writeFile(path.join(root, "a "), "spaced\n");
    await writeFile(path.join(root, "a"), "plain\n");
    const ran = await shell(root, hardened("cat a\\  2>&1"));
    expect(ran).toMatchObject({ out: "spaced\n", code: 0 });
  });

  test("runs none of the programs the checkout configures", async () => {
    const { root, repo } = await repository();
    const log = path.join(root, "log");
    const helper = path.join(root, "helper.sh");
    await writeFile(helper, `#!/bin/sh\necho "$0" >> '${log}'\n`, { mode: 0o755 });
    const configured = await shell(
      repo,
      `git config core.fsmonitor '${helper}' && git config diff.external '${helper}' && git config diff.driver.textconv '${helper}'`,
    );
    expect(configured.code).toBe(0);
    await writeFile(path.join(repo, "a.txt"), "three\n");
    const ran = async (command: string) => {
      await rm(log, { force: true });
      await shell(repo, command);
      return Bun.file(log).exists();
    };
    for (const command of [
      "git status --short; echo ---; git diff",
      "git diff HEAD~1 HEAD -- a.txt | head -n 5",
      "git show HEAD",
      "git show HEAD:a.txt",
      "git log -p -1",
      "git blame a.txt",
      "git grep -n three",
    ]) {
      expect({ command, hardened: await ran(hardened(command)) }).toEqual({
        command,
        hardened: false,
      });
    }
    // The helpers work: the same reads run them without the hardening.
    for (const command of ["git status --short", "git diff HEAD~1 HEAD", "git blame a.txt"]) {
      expect({ command, plain: await ran(command) }).toEqual({ command, plain: true });
    }
  });

  test("status and diff leave a stat-stale index alone", async () => {
    const { repo } = await repository();
    const file = path.join(repo, ".git/index");
    const index = async () => ({
      bytes: (await readFile(file)).toString("base64"),
      modified: (await stat(file)).mtimeMs,
    });
    await utimes(path.join(repo, "a.txt"), 1_000_000_000, 1_000_000_000);
    const before = await index();
    expect(await shell(repo, hardened("git status --short; git diff"))).toMatchObject({
      out: "",
      code: 0,
    });
    expect(await index()).toEqual(before);
    await shell(repo, "git diff");
    expect((await index()).bytes).not.toBe(before.bytes);
  });

  test("a partial clone's missing object is not fetched", async () => {
    const { root, repo } = await repository();
    const cloned = await shell(
      root,
      `git -C repo config uploadpack.allowFilter true && git clone -q --no-checkout --filter=blob:none "file://${repo}" partial`,
    );
    expect(cloned).toMatchObject({ code: 0 });
    const partial = path.join(root, "partial");
    const packs = () => readdir(path.join(partial, ".git/objects/pack"));
    const before = (await packs()).sort();
    const command = "git show HEAD:a.txt | head -n 1";
    // As Git before 2.44 reads it: only the transports are closed.
    const older = { ...REVIEW_SHELL_POLICY, gitEnvironment: ["GIT_ALLOW_PROTOCOL=none"] };
    for (const policy of [REVIEW_SHELL_POLICY, older]) {
      const result = await shell(partial, hardened(command, policy));
      expect(result.out).toBe("");
      expect(result.error).not.toBe("");
      expect((await packs()).sort()).toEqual(before);
    }
    expect((await shell(partial, command)).out).toBe("two\n");
    expect((await packs()).length).toBeGreaterThan(before.length);
  });
});

describe("the plugin", () => {
  const AUTO: NativeAgentExecutionPolicy = resolveNativeAgentExecutionPolicy(
    { environmentType: "local", networkAccessMode: "full" },
    "automated-review",
  );
  const base = openCode2PolicyRules(AUTO);
  const turn = (policy: NativeAgentExecutionPolicy) =>
    openCode2TurnRules(base, "ses_a", { readOnly: true, reviewPolicy: policy });

  /** The source as OpenCode loads it, called for one command of a session. */
  async function call(get: () => Promise<unknown>, command: unknown, tool = "shell") {
    const file = path.join(await temporary(), "index.ts");
    await writeFile(file, buildOpenCode2ReviewShellPluginSource());
    const plugin = (await import(file)).default as {
      setup(ctx: unknown): Promise<void>;
    };
    let before: ((event: unknown) => Promise<void>) | undefined;
    await plugin.setup({
      session: { get },
      tool: {
        hook: async (_name: string, callback: typeof before) => {
          before = callback;
        },
      },
    });
    const event = { tool, sessionID: "ses_a", input: { command, description: "d" } };
    const error = await before!(event).then(
      () => null,
      (caught: Error) => caught.message,
    );
    return { error, input: event.input };
  }
  const session = (permissions?: unknown) => async () => ({ id: "ses_a", permissions });

  const EXPORT = "export GIT_EXTERNAL_DIFF=x; git diff";

  test("refuses with a reason in a reviewer's turn, and hardens what it accepts", async () => {
    const reviewer = session(turn(AUTO));
    const { error } = await call(reviewer, EXPORT);
    expect(error).toContain("does not run export.");
    expect(error).toContain("Git itself is not refused");
    expect((await call(reviewer, '""; touch x')).error).toContain("an empty name");
    expect((await call(reviewer, 7)).error).toContain("not text");
    const [read] = REVIEW_SHELL_READS[0]!;
    expect(await call(reviewer, read)).toEqual({
      error: null,
      input: { command: hardened(read), description: "d" },
    });
    expect(await call(reviewer, EXPORT, "read")).toMatchObject({
      error: null,
      input: { command: EXPORT },
    });
  });

  test("leaves every other session to its rules", async () => {
    for (const permissions of [
      // Between a reviewer's turns, a plain read-only turn, and a reviewer without a shell.
      openCode2SteadyRules(base, "ses_a"),
      openCode2TurnRules(base, "ses_a", { readOnly: true }),
      turn({ ...AUTO, toolPolicy: { deny: ["shell"] } }),
      // A session of the user's own, without rules.
      undefined,
    ]) {
      expect(await call(session(permissions), EXPORT)).toMatchObject({
        error: null,
        input: { command: EXPORT },
      });
    }
  });

  test("refuses when it cannot tell whose session it is, after a second look", async () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const get of [
        () => Promise.reject(new Error("gone")),
        async () => undefined,
        async () => ({}),
        async () => ({ id: "ses_b", permissions: [] }),
        async () => ({ id: "ses_a", permissions: "none" }),
        async () => ({ id: "ses_a", permissions: null }),
      ]) {
        stderr.mockClear();
        const { error } = await call(get, EXPORT);
        expect(error).toContain("could not check whether this is a read-only review session");
        expect(stderr).toHaveBeenCalledTimes(1);
        expect(String(stderr.mock.calls[0]![0])).not.toContain("GIT_EXTERNAL_DIFF");
      }
      stderr.mockClear();
      // One failed read is not the answer, for a builder or a reviewer.
      const failingOnce = (permissions: unknown) => {
        let reads = 0;
        return async () => {
          if (++reads === 1) throw new Error("busy");
          return { id: "ses_a", permissions };
        };
      };
      expect((await call(failingOnce([]), EXPORT)).error).toBeNull();
      expect((await call(failingOnce(turn(AUTO)), EXPORT)).error).toContain("does not run export.");
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });
});
