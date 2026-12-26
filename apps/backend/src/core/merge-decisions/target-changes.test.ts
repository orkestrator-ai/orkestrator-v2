import { afterAll, describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { commit, git, TemporaryRepositories } from "./git-test-support.js";
import { relevantTargetChange, scanTargetChanges, TARGET_CHANGE_SCRIPT } from "./target-changes.js";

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
    ["src/feature.ts", "edited", "which this pull request also changes"],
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
