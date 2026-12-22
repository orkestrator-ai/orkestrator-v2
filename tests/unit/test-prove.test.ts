/**
 * `mise run test:prove` end to end, on small temporary repositories: real Git
 * and real `bun test` children, but no install, network or fixed delay, so the
 * file stays in the default tier. What one report says about a test is covered
 * without processes in `test-prove-verdict.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_TIMEOUT_SECONDS,
  parseArguments,
  runProve,
  UsageError,
  type ProveResult,
} from "../../scripts/test-prove";
import { createStepRunner, type StepRunner } from "../../scripts/test-prove-process";

const repositoryRoot = path.resolve(import.meta.dir, "../..");
const script = path.join(repositoryRoot, "scripts/test-prove.ts");

let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "prove-test-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function write(root: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
}

interface Fixture {
  root: string;
  /** Where the command makes its temporary folder. */
  temporary: string;
  old: string;
  fixed: string;
}

function commit(root: string, files: Record<string, string>, message: string): string {
  write(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
  return git(root, "rev-parse", "HEAD").trim();
}

/** A repository whose `origin/main` holds `before`, and whose branch adds `after`. */
function fixture(before: Record<string, string>, after: Record<string, string>): Fixture {
  const root = mkdtempSync(path.join(base, "repo-"));
  git(root, "init", "-q", "-b", "main");
  const old = commit(
    root,
    { ".gitignore": "node_modules/\n", "package.json": "{}\n", ...before },
    "old",
  );
  git(root, "update-ref", "refs/remotes/origin/main", old);
  git(root, "switch", "-q", "-c", "fix");
  const fixed = commit(root, after, "fix");
  return { root, temporary: mkdtempSync(path.join(base, "tmp-")), old, fixed };
}

interface Outcome {
  result: ProveResult;
  output: string;
  commands: { command: string; cwd: string }[];
}

/** Runs the command in-process, recording the children it starts. */
async function proveIn(
  { root, temporary }: Fixture,
  argv: string[],
  intercept: (args: readonly string[]) => boolean = () => false,
): Promise<Outcome> {
  const lines: string[] = [];
  const commands: Outcome["commands"] = [];
  const real = createStepRunner();
  const steps: StepRunner = {
    interrupt: real.interrupt,
    run(command, args, options) {
      commands.push({ command: [path.basename(command), ...args].join(" "), cwd: options.cwd });
      if (!intercept(args)) return real.run(command, args, options);
      return Promise.resolve({
        status: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
      });
    },
  };
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MISE_ORIGINAL_CWD;
  const result = await runProve(parseArguments(argv), {
    cwd: root,
    env,
    log: (line) => lines.push(line),
    steps,
    temporaryRoot: temporary,
  });
  return { result, output: lines.join("\n"), commands };
}

/** Everything about the user's repository the command must leave alone. */
function userState(root: string) {
  return {
    index: readFileSync(path.join(root, ".git/index")).toString("base64"),
    head: readFileSync(path.join(root, ".git/HEAD"), "utf8"),
    refs: git(root, "for-each-ref"),
    stash: git(root, "stash", "list"),
    worktrees: git(root, "worktree", "list", "--porcelain"),
    status: git(root, "--no-optional-locks", "status", "--porcelain=v2", "--untracked-files=all"),
    diff: git(root, "--no-optional-locks", "diff", "HEAD"),
    files: readdirSync(root).sort(),
  };
}

const HEADER = 'import { describe, expect, test } from "bun:test";\n';
const SUM_TEST = `${HEADER}import { sum } from "./sum";
test("adds", () => expect(sum(2, 3)).toBe(5));
test("is a function", () => expect(typeof sum).toBe("function"));
test("wrong", () => expect(sum(2, 3)).toBe(6));
test("throws on the old code", () => {
  if (sum(2, 3) !== 5) throw new Error("boom");
});
test("hangs on the old code", async () => {
  if (sum(2, 3) !== 5) await new Promise(() => {});
}, 20);
test("crashes on the old code", () => {
  if (sum(2, 3) !== 5) process.exit(1);
});
describe("group", () => {
  test("twice", () => {});
});
describe("other", () => {
  test("twice", () => {});
});
`;

describe("test:prove", () => {
  let sum: Fixture;
  beforeAll(() => {
    sum = fixture(
      { "sum.ts": "export const sum = (a: number, b: number) => a - b;\n" },
      {
        "sum.ts": "export const sum = (a: number, b: number) => a + b;\n",
        "sum.test.ts": SUM_TEST,
        "late.ts": "export const late = 1;\n",
        "late.test.ts": `${HEADER}import { late } from "./late";\ntest("late", () => expect(late).toBe(1));\n`,
        "sum.integration.test.ts": SUM_TEST,
      },
    );
  });

  test("reports proven, names both commits and leaves the user's checkout alone", async () => {
    write(sum.root, { "staged.txt": "staged", "sum.ts": "export const sum = (a, b) => b + a;\n" });
    git(sum.root, "add", "staged.txt");
    write(sum.root, { "staged.txt": "edited after staging", "untracked.txt": "untracked" });
    const before = userState(sum.root);
    try {
      const { result, output, commands } = await proveIn(sum, ["sum.test.ts", "--test", "adds"]);
      expect(result).toBe("proven");
      expect(output).toContain("RESULT: proven:");
      expect(output).toContain(sum.old.slice(0, 12));
      expect(output).toContain(`${sum.fixed.slice(0, 12)} with uncommitted changes`);
      // The failing "wrong" test in the same file did not run on either side.
      expect(output).not.toContain("Expected: 6");
      expect(commands.filter(({ command }) => command.includes(" install"))).toEqual([]);
      expect(userState(sum.root)).toEqual(before);
      expect(readdirSync(sum.temporary)).toEqual([]);
    } finally {
      git(sum.root, "reset", "-q", "--hard");
      git(sum.root, "clean", "-fdq");
    }
  });

  test("reports a test that passes on both sides as not detecting the bug", async () => {
    const { result, output } = await proveIn(sum, ["sum.test.ts", "--test", "is a function"]);
    expect(result).toBe("not-detecting");
    expect(output).toContain("RESULT: the test does not detect the bug");
  });

  test("reports a test that fails on the fixed code", async () => {
    const { result, output } = await proveIn(sum, ["sum.test.ts", "--test", "wrong"]);
    expect(result).toBe("fix-failed");
    expect(output).toContain("the fix does not work or the test is wrong");
  });

  test.each([
    ["sum.test.ts", "throws on the old code", "boom"],
    ["sum.test.ts", "hangs on the old code", "timed out"],
    ["sum.test.ts", "crashes on the old code", "without a usable result (exit 1)"],
    ["late.test.ts", "late", "Cannot find module './late'"],
  ])("does not count %s: %s as proven", async (file, name, reason) => {
    const { result, output } = await proveIn(sum, [file, "--test", name]);
    expect(result).toBe("not-proven");
    expect(output).toContain("RESULT: not proven:");
    expect(output.split("RESULT:")[1]).toContain(reason);
    expect(readdirSync(sum.temporary)).toEqual([]);
  });

  test("skips a slow-tier test unless asked for it", async () => {
    const skipped = await proveIn(sum, ["sum.integration.test.ts", "--test", "adds"]);
    expect(skipped.result).toBe("skipped");
    expect(skipped.output).toContain("--slow");
    expect(skipped.commands.some(({ command }) => command.includes(" test "))).toBe(false);
    const asked = await proveIn(sum, ["sum.integration.test.ts", "--test", "adds", "--slow"]);
    expect(asked.result).toBe("proven");
  });

  test("refuses a name that is missing or shared, listing the full names", async () => {
    await expect(proveIn(sum, ["sum.test.ts", "--test", "nope"])).rejects.toThrow(
      /no test named "nope"[\s\S]*group > twice/,
    );
    await expect(proveIn(sum, ["sum.test.ts", "--test", "twice"])).rejects.toThrow(
      /names 2 tests[\s\S]*group > twice\n {2}other > twice/,
    );
    expect(readdirSync(sum.temporary)).toEqual([]);
  });

  test("says so when both sides are the same commit, and refuses an unknown one", async () => {
    const same = await proveIn(sum, ["sum.test.ts", "--test", "adds", "--old", "HEAD"]);
    expect(same.result).toBe("not-proven");
    expect(same.output).toContain("the same commit");
    await expect(
      proveIn(sum, ["sum.test.ts", "--test", "adds", "--old", "missing"]),
    ).rejects.toThrow(UsageError);
  });

  test("installs the old code's dependencies separately only when the lockfile differs", async () => {
    const locked = fixture(
      { "bun.lock": "old", "sum.ts": "export const sum = () => 0;\n" },
      {
        "bun.lock": "new",
        "sum.ts": "export const sum = () => 5;\n",
        "sum.test.ts": `${HEADER}import { sum } from "./sum";\ntest("adds", () => expect(sum()).toBe(5));\n`,
      },
    );
    const { result, output, commands } = await proveIn(
      locked,
      ["sum.test.ts", "--test", "adds"],
      (args) => args[0] === "install",
    );
    expect(result).toBe("proven");
    expect(output).toContain("installing the old code's separately");
    const installs = commands.filter(({ command }) => command.includes(" install"));
    expect(installs).toHaveLength(1);
    expect(installs[0]!.command).toEndWith("install --frozen-lockfile");
    expect(path.basename(installs[0]!.cwd)).toBe("old");
  });

  test("runs through the owning package, with each side's own workspace packages", async () => {
    // The fix is uncommitted and in another package than the test, which
    // reaches it through the installed workspace link.
    const manifest = (name: string, scripts = {}) =>
      JSON.stringify({ name, type: "module", scripts });
    const { root, ...rest } = fixture(
      {
        "packages/core/package.json": manifest("@fixture/core"),
        "packages/core/index.ts": "export const value = 1;\n",
        "packages/app/package.json": manifest("@fixture/app", {
          "test:workspace": "bun bun-test-tier.ts packages/app src -- --preload ./setup.ts",
        }),
        "packages/app/setup.ts": "globalThis.preloaded = true;\n",
      },
      { "README.md": "unrelated\n" },
    );
    const links = path.join(root, "packages/app/node_modules/@fixture");
    mkdirSync(links, { recursive: true });
    symlinkSync("../../../core", path.join(links, "core"));
    write(root, {
      "packages/core/index.ts": "export const value = 2;\n",
      "packages/app/src/helper.ts": "export const expected = 2;\n",
      "packages/app/src/value.test.ts": `${HEADER}import { value } from "@fixture/core/index.ts";
import { expected } from "./helper";
test("value", () => {
  if (!globalThis.preloaded) throw new Error("no preload");
  expect(value).toBe(expected);
});
`,
    });
    const argv = ["packages/app/src/value.test.ts", "--test", "value"];
    const unaided = await proveIn({ root, ...rest }, argv);
    expect(unaided.result).toBe("not-proven");
    const aided = await proveIn({ root, ...rest }, [
      ...argv,
      "--with",
      "packages/app/src/helper.ts",
    ]);
    expect(aided.output).toContain("Also given to the old code: packages/app/src/helper.ts");
    expect(aided.result).toBe("proven");
  });

  test("an interruption stops the test it started and removes the temporary folder", async () => {
    let reached: (signal: AbortSignal) => void = () => undefined;
    const running = new Promise<AbortSignal>((resolve) => (reached = resolve));
    // The fixture test holds this request open for as long as it lives.
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch(request) {
        if (new URL(request.url).pathname !== "/running") return new Response("");
        reached(request.signal);
        return new Promise<Response>(() => {});
      },
    });
    const hanging = fixture(
      { "a.ts": "" },
      {
        "a.test.ts": `${HEADER}test("hangs", async () => { await fetch("${server.url}running"); });\n`,
      },
    );
    write(hanging.root, { "untracked.txt": "mine" });
    const before = userState(hanging.root);
    const child = Bun.spawn([process.execPath, script, "a.test.ts", "--test", "hangs"], {
      cwd: hanging.root,
      env: { ...process.env, TMPDIR: hanging.temporary },
      stdout: "ignore",
      stderr: "pipe",
    });
    try {
      const alive = await Promise.race([
        running,
        child.exited.then((code) => {
          throw new Error(`the command exited ${code} before its test ran`);
        }),
      ]);
      expect(readdirSync(hanging.temporary)).toHaveLength(1);
      const gone = new Promise<void>((resolve) => {
        if (alive.aborted) resolve();
        else alive.addEventListener("abort", () => resolve());
      });
      child.kill("SIGTERM");
      expect(await child.exited).toBe(128 + osConstants.signals.SIGTERM);
      expect(await new Response(child.stderr).text()).toContain("interrupted by SIGTERM");
      await gone;
      expect(readdirSync(hanging.temporary)).toEqual([]);
      expect(userState(hanging.root)).toEqual(before);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      await server.stop(true);
    }
  });
});

describe("the step runner", () => {
  test("stops a step at its time limit and refuses steps after an interruption", async () => {
    const steps = createStepRunner();
    const options = { cwd: base, env: process.env, timeoutMs: 50 };
    const stopped = await steps.run(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      options,
    );
    expect(stopped).toMatchObject({ timedOut: true, status: null });
    steps.interrupt("SIGINT");
    await expect(steps.run(process.execPath, ["-e", ""], options)).rejects.toThrow(
      "interrupted by SIGINT",
    );
  });

  test("reports a command that cannot start", async () => {
    const result = await createStepRunner().run(path.join(base, "no-such-command"), [], {
      cwd: base,
      env: process.env,
      timeoutMs: 60_000,
    });
    expect(result.status).toBeNull();
    expect(result.startError).toBeString();
  });
});

describe("arguments", () => {
  test("reads every option in either spelling", () => {
    expect(
      parseArguments(["--", "a.test.ts", "--test=x > y", "--old", "abc", "--with", "h.ts"]),
    ).toEqual({
      file: "a.test.ts",
      test: "x > y",
      old: "abc",
      with: ["h.ts"],
      slow: false,
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    });
    expect(parseArguments(["a.test.ts", "-t", "x", "--slow", "--timeout", "9"])).toMatchObject({
      slow: true,
      timeoutSeconds: 9,
    });
  });

  test.each([
    [[]],
    [["a.test.ts"]],
    [["a.test.ts", "b.test.ts", "--test", "x"]],
    [["a.test.ts", "--test"]],
    [["a.test.ts", "--test", "x", "--test", "y"]],
    [["a.test.ts", "--test", "x", "--timeout", "0"]],
    [["a.test.ts", "--test", "x", "--bogus"]],
  ])("refuses %j", (argv) => {
    expect(() => parseArguments(argv)).toThrow(UsageError);
  });
});

test("no other task, workflow or package script runs test:prove", () => {
  const mise = Bun.TOML.parse(readFileSync(path.join(repositoryRoot, "mise.toml"), "utf8")) as {
    tasks: Record<string, unknown>;
  };
  const mentions = (value: unknown) => /test[:-]prove/.test(JSON.stringify(value));
  const tasks = Object.keys(mise.tasks).filter((name) => mentions(mise.tasks[name]));
  expect(tasks).toEqual(["test:prove"]);
  // `git grep` exits 1 when nothing matches.
  const listed = Bun.spawnSync(
    [
      "git",
      "grep",
      "-lE",
      "test[:-]prove",
      "--",
      ".github",
      ":(glob)**/package.json",
      "turbo.json",
    ],
    { cwd: repositoryRoot },
  );
  expect({ files: listed.stdout.toString(), exit: listed.exitCode }).toEqual({
    files: "",
    exit: 1,
  });
});
