import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CommandFailedError, runCommand } from "./shell.js";
import {
  explainFailedChecks,
  MAX_CHECK_REPEATS,
  type FailedCheck,
} from "./validation-check-cause.js";
import { mergeBaseRerunExec, type MergeBaseRerunResult } from "./validation-merge-base-process.js";

const BASE = "c".repeat(40);
const CHECKOUT = "/work/baseline";
const LINT = "make lint";

type BaseRun = { output?: string; exitCode?: number | null } & Partial<MergeBaseRerunResult>;

interface Scene {
  /** What the failed check printed for the change; null when that cannot be read. */
  output: string | null;
  /** The same for one check alone, by its key. */
  outputs?: Record<string, string>;
  /** What it does on the base commit; an error stands for a step that throws. */
  base?: BaseRun | Error;
  changed?: string[];
  added?: string[];
  /** The repository's files; null when Git cannot list them. */
  tracked?: string[] | null;
  mergeBase?: string | null;
  /** Steps that fail, by a word of their script. */
  broken?: string;
  /** Why no step can start at all. */
  unavailable?: string;
  checks?: Partial<FailedCheck>[];
  budgetMs?: number;
}

/** Explains the failed checks of a made-up change, and says which steps ran for it. */
async function explain(scene: Scene) {
  const commands: string[] = [];
  const steps: string[] = [];
  const held: string[][] = [];
  const checks = (scene.checks ?? [{}]).map((check, index): FailedCheck => ({
    key: `check-${index}`,
    command: LINT,
    cwd: ".",
    stdoutPath: "out.txt",
    stderrPath: null,
    durationMs: 1_000,
    ...check,
  }));
  const changed = scene.changed ?? ["src/app.ts"];
  const causes = await explainFailedChecks({
    checks,
    changedFiles: changed,
    addedFiles: scene.added ?? [],
    mergeBase: scene.mergeBase === undefined ? BASE : scene.mergeBase,
    root: "/work/tree",
    runner: async (command) => {
      expect(command).toBe("git");
      if (scene.tracked === null) throw new Error("no index");
      return (scene.tracked ?? changed).join("\0");
    },
    readOutput: async ({ key }) => {
      const output = scene.outputs?.[key] ?? scene.output;
      if (output === null) throw new Error("no such file");
      return [output];
    },
    ...(scene.budgetMs === undefined ? {} : { budgetMs: scene.budgetMs }),
    onBase: async (use, resources) => {
      held.push([...resources]);
      if (scene.unavailable) return scene.unavailable;
      await use(async (script, args) => {
        const done = { exitCode: 0, output: "", timedOut: false };
        const step = script.includes("worktree add")
          ? "checkout"
          : script.includes("node_modules")
            ? "packages"
            : script.includes("worktree remove")
              ? "cleanup"
              : "check";
        steps.push(step);
        if (step === scene.broken) return { ...done, exitCode: 1 };
        if (step === "checkout") return { ...done, output: `${args[1]}\n` };
        if (step !== "check") return done;
        commands.push(`${args[0]}: ${args[1]}`);
        if (scene.base instanceof Error) throw scene.base;
        return { ...done, ...scene.base };
      }, CHECKOUT);
      return undefined;
    },
  });
  return { causes, cause: causes.get("check-0")!, steps, commands, held };
}

const broken = (file: string, line = 3) => `/work/tree/${file}:${line}:1: error: unused variable`;

describe("a check the change broke", () => {
  test("is known by the added file its error names, without another run", async () => {
    const { cause, steps } = await explain({ output: broken("src/app.ts"), added: ["src/app.ts"] });
    expect(cause).toEqual({
      cause: "change",
      tried: "Its error names `src/app.ts`, which this change added.",
      error: "src/app.ts:3:1: error: unused variable",
    });
    expect(steps).toEqual([]);
  });

  test("is known by its pass on the base commit, whatever it prints", async () => {
    const { cause, steps, commands } = await explain({
      output: "too many lines",
      base: { exitCode: 0 },
      checks: [{ cwd: "packages/web" }],
    });
    expect(cause).toEqual({
      cause: "change",
      tried: "It passes on the commit this change started from, and fails with the change.",
      error: "too many lines",
    });
    expect(commands).toEqual([`${CHECKOUT}/packages/web: ${LINT}`]);
    expect(steps).toEqual(["checkout", "packages", "check", "cleanup"]);
  });

  test("is known by an error the base commit does not give", async () => {
    const old = (root: string) => `${root}/src/old.ts:9:1: error: unused variable`;
    const { cause } = await explain({
      output: `${old("/work/tree")}\n${broken("src/app.ts")}`,
      base: { exitCode: 1, output: old(CHECKOUT) },
    });
    expect(cause).toMatchObject({
      cause: "change",
      tried:
        "It fails on the target branch too, but not with this error, which names `src/app.ts`.",
      error: "src/app.ts:3:1: error: unused variable",
    });
  });

  test("is known by an error it adds elsewhere, which no changed file is named in", async () => {
    const old = (root: string) => `${root}/src/old.ts:9:1: error: unused variable`;
    const { cause } = await explain({
      output: `${old("/work/tree")}\n/work/tree/src/user.ts:1:1: error: no such export`,
      base: { exitCode: 1, output: old(CHECKOUT) },
    });
    expect(cause).toMatchObject({
      cause: "change",
      tried: "It fails on the target branch too, but this change adds errors to it.",
      error: "src/user.ts:1:1: error: no such export",
    });
  });

  test.each<[string, Partial<Scene>, string]>([
    ["has no base commit", { mergeBase: null }, "The commit this change started from is unknown."],
    ["cannot run there", { unavailable: "No room." }, "No room."],
    [
      "cannot be checked out",
      { broken: "checkout" },
      "The commit this change started from could not be checked out to compare with.",
    ],
    [
      "lacks its packages there",
      { broken: "packages" },
      "The installed packages could not be copied to repeat it on the target branch.",
    ],
    [
      "does not finish there",
      { base: { exitCode: null, timedOut: true } },
      "It was repeated on the target branch and did not finish there.",
    ],
    [
      "breaks off there",
      { base: new Error("gone") },
      "It could not be repeated on the target branch.",
    ],
    [
      "has no time left",
      { budgetMs: 1_000 },
      "There was not enough time to repeat it on the target branch.",
    ],
    [
      "fails there for another reason",
      { base: { exitCode: 2, output: "error: no rule to make target" } },
      "It was repeated on the target branch and fails there for another reason.",
    ],
  ])("is still told by the changed file it names when it %s", async (_name, scene, why) => {
    const named = await explain({ output: broken("src/app.ts"), ...scene });
    expect(named.cause).toMatchObject({
      cause: "change",
      tried: `Its error names \`src/app.ts\`, which this change touches. ${why}`,
    });
    // Where no changed file is named either, that is the record of what was tried.
    const unnamed = await explain({ output: broken("src/other.ts"), ...scene });
    expect(unnamed.cause).toMatchObject({
      cause: "unclear",
      tried: `Its errors were searched for a file this change touches, and none was found. ${why}`,
      error: "src/other.ts:3:1: error: unused variable",
    });
  });
});

describe("a check that fails on the target branch too", () => {
  test("is not the change's, even in a file the change touches", async () => {
    const { cause } = await explain({
      output: broken("src/app.ts", 30),
      base: { exitCode: 1, output: `${CHECKOUT}/src/app.ts:12:1: error: unused variable` },
    });
    expect(cause).toEqual({
      cause: "target",
      tried:
        "It was repeated on the commit this change started from and fails there with the same errors.",
      error: "src/app.ts:30:1: error: unused variable",
    });
  });

  test("proves nothing where the change edits the packages that run used", async () => {
    const output = "src/old.ts:1:1: error: no such export";
    const { cause } = await explain({
      output,
      changed: ["package.json"],
      base: { exitCode: 1, output },
    });
    expect(cause.cause).toBe("unclear");
    expect(cause.tried).toContain("with the packages of this change");
  });
});

describe("what it does not conclude from", () => {
  test("a name that fits another file of the repository as well", async () => {
    const { cause } = await explain({
      output: "app.ts:3:1: error: unused variable",
      changed: ["web/app.ts"],
      tracked: ["web/app.ts", "server/app.ts"],
      unavailable: "No room.",
    });
    expect(cause.cause).toBe("unclear");
  });

  test("a warning beside another file's error", async () => {
    const { cause } = await explain({
      output: "src/app.ts:1:1: warning: long line\n\nsrc/other.ts:1:1: error: bad",
      unavailable: "No room.",
    });
    expect(cause).toMatchObject({ cause: "unclear", error: "src/other.ts:1:1: error: bad" });
  });

  test("an output nobody can read, though the base commit still can tell", async () => {
    const unread = { output: null, unavailable: "No room." };
    expect((await explain(unread)).cause).toEqual({
      cause: "unclear",
      tried: "Its output could not be read. No room.",
    });
    expect((await explain({ output: null, base: { exitCode: 0 } })).cause).toEqual({
      cause: "change",
      tried: "It passes on the commit this change started from, and fails with the change.",
    });
    const failsToo = await explain({ output: null, base: { exitCode: 1, output: "error: x" } });
    expect(failsToo.cause.cause).toBe("unclear");
    expect(failsToo.cause.tried).toStartWith("Its output could not be read. It fails");
  });

  test("a name it cannot look up, unless it was printed in full", async () => {
    const scene = { changed: ["app.ts"], tracked: null, unavailable: "No room." };
    const short = await explain({ ...scene, output: "app.ts:3:1: error: unused variable" });
    expect(short.cause).toMatchObject({
      cause: "unclear",
      tried:
        "Its error may name a file of this change, but Git could not list the files it could mean. No room.",
    });
    expect((await explain({ ...scene, output: broken("app.ts") })).cause.cause).toBe("change");
    const passes = await explain({
      changed: ["app.ts"],
      tracked: null,
      output: "app.ts:3:1: error: unused variable",
      base: { exitCode: 0 },
    });
    expect(passes.cause.cause).toBe("change");
  });
});

test("a path of the checkout in full means that file, whatever else ends alike", async () => {
  const scene: Omit<Scene, "output"> = {
    added: ["app.ts"],
    changed: ["app.ts"],
    tracked: ["app.ts", "packages/web/app.ts"],
    unavailable: "No room.",
  };
  expect((await explain({ ...scene, output: broken("app.ts") })).cause).toMatchObject({
    cause: "change",
    tried: "Its error names `app.ts`, which this change added.",
  });
  expect((await explain({ ...scene, output: "app.ts:3:1: error: bad" })).cause.cause).toBe(
    "unclear",
  );
});

test("an error in place of another one is told by the changed file it names", async () => {
  const { cause } = await explain({
    output: broken("src/v2.ts"),
    changed: ["src/v1.ts", "src/v2.ts"],
    base: { exitCode: 1, output: `${CHECKOUT}/src/v1.ts:3:1: error: unused variable` },
  });
  expect(cause.cause).toBe("change");
  expect(cause.tried).toContain("`src/v2.ts`");
});

test("a warning the change adds does not make the target branch's error its own", async () => {
  const error = (root: string) => `${root}/src/old.ts:9:1: error: unused variable`;
  const { cause } = await explain({
    output: `/work/tree/src/app.ts:1:1: warning: long line\n${error("/work/tree")}`,
    base: { exitCode: 1, output: error(CHECKOUT) },
  });
  expect(cause.cause).toBe("target");
});

describe("many failed checks", () => {
  const many = Array.from({ length: MAX_CHECK_REPEATS + 2 }, () => ({}));
  const last = `check-${MAX_CHECK_REPEATS}`;

  test("are all read, so an added file is found in any of them without another run", async () => {
    const { causes, commands } = await explain({
      output: "no idea",
      outputs: { [last]: broken("src/app.ts") },
      added: ["src/app.ts"],
      checks: many,
      base: { exitCode: 0 },
    });
    expect(causes.size).toBe(many.length);
    expect(causes.get(last)).toMatchObject({
      cause: "change",
      tried: "Its error names `src/app.ts`, which this change added.",
    });
    expect(commands).toHaveLength(MAX_CHECK_REPEATS);
    expect(causes.get(`check-${MAX_CHECK_REPEATS + 1}`)).toMatchObject({
      cause: "unclear",
      tried: expect.stringContaining(`at most ${MAX_CHECK_REPEATS} checks are`),
    });
  });
});

test("only what really ran is repeated, and with the labels it held", async () => {
  const { causes, commands, held } = await explain({
    output: "no idea",
    base: { exitCode: 1, output: "no idea" },
    checks: [
      { command: "make quick", resources: ["host:emulator"] },
      { command: null, resources: ["host:printer"] },
      { resources: ["host:emulator", "workspace:build"] },
    ],
  });
  expect(commands).toEqual([`${CHECKOUT}: make quick`, `${CHECKOUT}: ${LINT}`]);
  expect(held).toEqual([["host:emulator", "workspace:build"]]);
  expect(causes.get("check-0")!.cause).toBe("target");
  expect(causes.get("check-1")).toMatchObject({
    cause: "unclear",
    tried: expect.stringContaining("Another command ran in its place"),
  });
});

test("each check gets a checkout of its own, and none follows one that stayed", async () => {
  const two = { output: "no idea", base: { exitCode: 0 }, checks: [{}, { command: "make types" }] };
  const round = ["checkout", "packages", "check", "cleanup"];
  expect((await explain(two)).steps).toEqual([...round, ...round]);
  const stays = await explain({ ...two, broken: "cleanup" });
  expect(stays.steps).toEqual(round);
  expect([...stays.causes.values()].map(({ cause }) => cause)).toEqual(["change", "unclear"]);
});

test("a step nobody saw end stops the rest, and its folder stays", async () => {
  const { causes, steps } = await explain({
    output: "no idea",
    base: { exitCode: null, quiescent: false },
    checks: [{}, { command: "make types" }],
  });
  expect([...causes.values()].map(({ cause }) => cause)).toEqual(["unclear", "unclear"]);
  expect(steps).toEqual(["checkout", "packages", "check"]);
});

describe("in a real repository", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  /**
   * A project in no particular language: its check is a shell script that needs
   * an installed package and refuses the word BAD.
   */
  async function project() {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "check-cause-")));
    folders.push(parent);
    const root = path.join(parent, "tree");
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(root, "node_modules", "rules"), { recursive: true });
    const write = (file: string, text: string) => writeFileSync(path.join(root, file), text);
    const run = async (command: string, args: string[], timeoutMs?: number, env?: object) =>
      (
        await runCommand(command, args, {
          cwd: root,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(env ? { env: env as NodeJS.ProcessEnv } : {}),
        })
      ).stdout;
    const git = (...args: string[]) =>
      run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args]);
    write(".gitignore", "node_modules/\n");
    write("node_modules/rules/word", "BAD");
    write(
      "lint.sh",
      `word="$(cat node_modules/rules/word)" || exit 3
grep -rn "$word" "$PWD/src" | sed 's/$/: error: forbidden word/' | grep . && exit 1
exit 0
`,
    );
    write("src/old.txt", "fine\n");
    await git("init", "--quiet");
    return {
      parent,
      root,
      write,
      git,
      async commit() {
        await git("add", ".");
        await git("commit", "--quiet", "--no-verify", "-m", "state");
        return (await git("rev-parse", "HEAD")).trim();
      },
      async explain(mergeBase: string, scripts = ["lint.sh"]) {
        const outputs = new Map<string, string>();
        for (const script of scripts) {
          const output = await runCommand("bash", [script], { cwd: root }).then(
            () => expect.unreachable(),
            (error: CommandFailedError) => error.stdout,
          );
          outputs.set(script, output as string);
          await git("checkout", "--quiet", "--", ".");
        }
        const names = (filter: string) =>
          git("diff", "--name-only", `--diff-filter=${filter}`, mergeBase, "HEAD").then((text) =>
            text.split("\n").filter(Boolean),
          );
        const checkout = path.join(parent, "baseline");
        const causes = await explainFailedChecks({
          checks: scripts.map((script) => ({
            key: script,
            command: `bash ${script}`,
            cwd: ".",
            stdoutPath: null,
            stderrPath: null,
            durationMs: 10,
          })),
          readOutput: async ({ key }) => [outputs.get(key)!],
          changedFiles: await names("AMDR"),
          addedFiles: await names("A"),
          mergeBase,
          root,
          runner: run,
          onBase: async (use) => {
            await use(
              mergeBaseRerunExec(run, { bun: process.execPath, env: process.env }),
              checkout,
            );
            return undefined;
          },
        });
        expect(existsSync(checkout)).toBe(false);
        expect(await git("worktree", "list", "--porcelain")).not.toContain("baseline");
        expect(await git("status", "--porcelain")).toBe("");
        return causes.get(scripts.at(-1)!)!;
      },
    };
  }

  test("tells a change that broke the check from a check that was broken before", async () => {
    const repo = await project();
    const clean = await repo.commit();
    repo.write("src/old.txt", "fine\nBAD\n");
    const bad = await repo.commit();
    expect(await repo.explain(clean)).toEqual({
      cause: "change",
      tried: "It passes on the commit this change started from, and fails with the change.",
      error: "src/old.txt:2:BAD: error: forbidden word",
    });
    repo.write("src/old.txt", "one more line\nfine\nBAD\n");
    await repo.commit();
    expect(await repo.explain(bad)).toMatchObject({ cause: "target" });
    repo.write("src/new.txt", "BAD\n");
    await repo.commit();
    expect(await repo.explain(bad)).toMatchObject({
      cause: "change",
      tried: "Its error names `src/new.txt`, which this change added.",
    });
  }, 30_000);

  test("a check does not see what the one before it wrote on the base commit", async () => {
    const repo = await project();
    repo.write(
      "rewrite.sh",
      "echo fine > src/old.txt\necho 'src/old.txt:1: error: rewritten'\nexit 1\n",
    );
    repo.write("src/old.txt", "fine\nBAD\n");
    const bad = await repo.commit();
    repo.write("src/old.txt", "one more line\nfine\nBAD\n");
    await repo.commit();
    expect(await repo.explain(bad, ["rewrite.sh", "lint.sh"])).toMatchObject({ cause: "target" });
  }, 30_000);

  test("packages never leave the checkout through a link on the base commit", async () => {
    const repo = await project();
    const outside = path.join(repo.parent, "outside");
    const inside = path.join(repo.root, "packages", "app");
    mkdirSync(outside);
    mkdirSync(path.dirname(inside));
    symlinkSync(outside, inside);
    const linked = await repo.commit();
    rmSync(inside);
    mkdirSync(path.join(inside, "node_modules", "rules"), { recursive: true });
    repo.write("packages/app/index.txt", "fine\n");
    repo.write("packages/app/node_modules/rules/word", "BAD");
    repo.write("src/old.txt", "BAD\n");
    await repo.commit();
    const cause = await repo.explain(linked);
    expect(cause.tried).toContain("The installed packages could not be copied");
    expect(readdirSync(outside)).toEqual([]);
  }, 30_000);
});
