import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { commit, git, TemporaryRepositories } from "./git-test-support.js";
import {
  relevantTargetChange,
  scanTargetChanges,
  TARGET_CHANGE_SCRIPT,
  type TargetChanges,
} from "./target-changes.js";

const repositories = new TemporaryRepositories();
afterAll(() => repositories.removeAll());

/** A branch that changed `src/feature.ts`, and a target branch that then changed `theirs`. */
function parted(theirs: Record<string, string> | null) {
  const root = repositories.folder();
  git(root, "init", "-q", "-b", "main");
  commit(root, {
    "package.json": JSON.stringify({ name: "app" }),
    "src/shared.ts": "export const shared = 1;\n",
    "src/deep.ts": "export const deep = 1;\n",
    "src/middle.ts": 'import { deep } from "./deep";\nexport const middle = deep;\n',
    "src/feature.ts": "export const feature = 1;\n",
    "src/other.ts": "export const other = 1;\n",
    "src/setup.ts": "export const setup = 1;\n",
    "src/feature.test.ts":
      'import { feature } from "./feature";\nimport { setup } from "./setup";\ntest("f", () => [feature, setup]);\n',
  });
  git(root, "checkout", "-qb", "work");
  const headRef = commit(root, {
    "src/feature.ts":
      'import { shared } from "./shared";\nimport { middle } from "./middle";\nexport const feature = shared + middle;\n',
  });
  git(root, "checkout", "-q", "main");
  const targetRef = theirs ? commit(root, theirs) : git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "work");
  return { root, headRef, targetRef, tests: ["src/feature.test.ts"] };
}
const scan = (theirs: Record<string, string> | null) =>
  scanTargetChanges(parted(theirs), createRequire(import.meta.url));

describe("what the target branch changed", () => {
  test.each([
    ["nothing", null],
    ["a file nothing here uses", { "src/other.ts": "export const other = 2;\n" }],
    ["documentation", { "docs/guide.md": "# New\n" }],
    ["a file used only through another one", { "src/deep.ts": "export const deep = 2;\n" }],
  ])("%s is not relevant", (_name, theirs) => {
    const changes = scan(theirs);
    expect(changes).toMatchObject({ used: null, incomplete: false });
    expect(relevantTargetChange(changes, [])).toBeNull();
  });

  test.each([
    ["src/shared.ts", "imported", "which src/feature.ts uses"],
    ["src/setup.ts", "tested", "which the test src/feature.test.ts uses"],
    ["src/feature.test.ts", "tested", "which the test src/feature.test.ts uses"],
    ["package.json", "settings", "shared settings or dependencies"],
  ])("%s is relevant (%s)", (file, use, reason) => {
    const changes = scan({ [file]: file === "package.json" ? '{"name":"new"}' : "export {};\n" });
    expect(changes.used).toMatchObject({ file, use });
    expect(relevantTargetChange(changes, [])).toContain(reason);
  });
});

describe("a suite that cleared the pull request", () => {
  test("covers the same files inside a wrapper the project declares", () => {
    const changes: TargetChanges = {
      ...scan({ "src/other.ts": "export const other = 2;\n" }),
      config: {
        rules: JSON.stringify({
          wrappers: ["keep-log -- {command}"],
          suites: [{ when: ["src/**"], command: "npm run e2e" }],
        }),
        scheduler: null,
      },
    };
    expect(relevantTargetChange(changes, ["keep-log -- npm run e2e"])).toContain("src/other.ts");
    expect(relevantTargetChange(changes, ["under-load -- npm run e2e"])).toBeNull();
  });
});

describe("a file both sides changed", () => {
  const RULES = ".orkestrator-change-tests.json";
  const base = {
    "README.md": "# App\n\none\n\ntwo\n\nthree\n",
    "src/feature.ts":
      "export const feature = 1;\n\nexport const next = 1;\n\nexport const last = 1;\n",
    "notes/plan.txt": "one\n\ntwo\n\nthree\n",
  };
  /** Both branches change `file`: ours the first part of it, theirs the last or the same one. */
  function both(
    file: keyof typeof base,
    options: {
      conflict?: boolean;
      rules?: string;
      ours?: Record<string, string>;
      theirs?: Record<string, string>;
    } = {},
  ) {
    const root = repositories.folder();
    git(root, "init", "-q", "-b", "main");
    commit(root, { ...base, ...(options.rules ? { [RULES]: options.rules } : {}) });
    git(root, "checkout", "-qb", "work");
    const headRef = commit(root, {
      [file]: base[file].replace(/^.*\n/, "ours\n"),
      ...options.ours,
    });
    git(root, "checkout", "-q", "main");
    const targetRef = commit(root, {
      [file]: options.conflict
        ? base[file].replace(/^.*\n/, "theirs\n")
        : base[file].replace(/.*\n$/, "theirs\n"),
      ...options.theirs,
    });
    git(root, "checkout", "-q", "work");
    return scanTargetChanges(
      { root, headRef, targetRef, tests: [] },
      createRequire(import.meta.url),
    );
  }
  const documents = (...files: string[]) =>
    JSON.stringify({ documentation: { files, checks: [] } });

  test("is relevant when it is code", () => {
    const changes = both("src/feature.ts");
    expect(changes).toMatchObject({ shared: ["src/feature.ts"], mergesCleanly: true });
    expect(relevantTargetChange(changes, [])).toBe(
      "The target branch changed src/feature.ts, which this pull request also changes.",
    );
  });

  test("is not relevant when it is documentation that Git merges", () => {
    const changes = both("README.md");
    expect(changes).toMatchObject({ shared: ["README.md"], mergesCleanly: true, used: null });
    expect(relevantTargetChange(changes, [])).toBeNull();
    // Nor for a suite that covers every document.
    const config = {
      rules: JSON.stringify({ suites: [{ command: "mise run docs", when: ["**/*.md"] }] }),
      scheduler: null,
    };
    expect(relevantTargetChange({ ...changes, config }, ["mise run docs"])).toBeNull();
  });

  test("is relevant when the two documents conflict", () => {
    const changes = both("README.md", { conflict: true });
    expect(changes.mergesCleanly).toBe(false);
    expect(relevantTargetChange(changes, [])).toContain("README.md");
  });

  test("the rest of the target branch's changes still count", () => {
    const changes = both("README.md", {
      ours: { "src/app.ts": 'import { feature } from "./feature";\nexport const app = feature;\n' },
      theirs: { "src/feature.ts": "export const feature = 2;\n" },
    });
    expect(relevantTargetChange(changes, [])).toBe(
      "The target branch changed src/feature.ts, which src/app.ts uses.",
    );
  });

  test("the project's own rules say what documentation is", () => {
    expect(
      relevantTargetChange(both("notes/plan.txt", { rules: documents("notes/**") }), []),
    ).toBeNull();
    // A project can also leave a type out that is documentation elsewhere.
    expect(relevantTargetChange(both("README.md", { rules: documents("notes/**") }), [])).toContain(
      "README.md",
    );
    expect(relevantTargetChange(both("notes/plan.txt"), [])).toContain("notes/plan.txt");
  });

  test("a pull request cannot make code documentation by its own rules", () => {
    const changes = both("src/feature.ts", { ours: { [RULES]: documents("src/**") } });
    expect(changes.baseConfig).toEqual({ rules: null, scheduler: null });
    expect(relevantTargetChange(changes, [])).toContain("src/feature.ts");
  });
});

describe("a workspace that is not at the pull request's commit", () => {
  const uses = (input: ReturnType<typeof parted>) =>
    scanTargetChanges(input, createRequire(import.meta.url));
  const temporary = process.env.TMPDIR;
  afterEach(() => {
    if (temporary === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temporary;
  });

  test("is compared by the commit, not by the files another checkout has", () => {
    const input = parted({ "src/shared.ts": "export const shared = 2;\n" });
    const copies = repositories.folder();
    process.env.TMPDIR = copies;
    // Neither this commit nor these edits use the shared file.
    git(input.root, "checkout", "-q", "main");
    expect(uses(input)).toMatchObject({
      used: { file: "src/shared.ts", use: "imported" },
      incomplete: false,
    });
    git(input.root, "checkout", "-q", "work");
    writeFileSync(path.join(input.root, "src/feature.ts"), "export const feature = 1;\n");
    expect(uses(input).used).toMatchObject({ file: "src/shared.ts", use: "imported" });
    // The checkout stays as it was, and so does the temporary folder.
    expect(git(input.root, "status", "--porcelain")).toBe("M src/feature.ts");
    expect(git(input.root, "worktree", "list").split("\n")).toHaveLength(1);
    expect(readdirSync(copies)).toEqual([]);
  });

  test("finds the project's own packages there too", () => {
    const root = repositories.folder();
    git(root, "init", "-q", "-b", "main");
    commit(root, {
      "package.json": JSON.stringify({ name: "app", workspaces: ["packages/*"] }),
      "packages/kit/package.json": JSON.stringify({ name: "@acme/kit", main: "./index.ts" }),
      "packages/kit/index.ts": "export const kit = 1;\n",
      "src/feature.ts": "export const feature = 1;\n",
    });
    git(root, "checkout", "-qb", "work");
    const headRef = commit(root, {
      "src/feature.ts": 'import { kit } from "@acme/kit";\nexport const feature = kit;\n',
    });
    git(root, "checkout", "-q", "main");
    const targetRef = commit(root, { "packages/kit/index.ts": "export const kit = 2;\n" });
    expect(uses({ root, headRef, targetRef, tests: [] }).used).toMatchObject({
      file: "packages/kit/index.ts",
      use: "imported",
    });
  });
});

test("the script gives the same answer when it runs on its own", () => {
  const input = parted({ "src/shared.ts": "export const shared = 2;\n" });
  const payload = gzipSync(JSON.stringify(input)).toString("base64");
  const run = Bun.spawnSync([process.execPath, "-e", TARGET_CHANGE_SCRIPT, payload], {
    cwd: input.root,
  });
  expect(run.stderr.toString()).toBe("");
  expect(JSON.parse(run.stdout.toString())).toEqual(
    scanTargetChanges(input, createRequire(import.meta.url)),
  );
});
