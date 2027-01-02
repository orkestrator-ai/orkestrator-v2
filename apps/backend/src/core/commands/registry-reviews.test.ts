/** What the review commands hand on to the code behind them. */
import { afterAll, describe, expect, test } from "bun:test";
import {
  commit,
  git,
  removeRepositories,
  repositoryOf,
} from "../test-selection/scan-test-support.js";
import { checkTestList } from "../test-selection/index.js";
import type { ChangeTestScan } from "../test-selection/scanner.js";
import { handed, list, targets } from "../test-selection/test-selection-test-support.js";
import type { CommandContext } from "./context.js";
import { createCommandRegistry } from "./registry.js";

afterAll(removeRepositories);

/** What the command answers for a project whose `origin/main` is its first commit. */
async function scanned(
  root: string,
  input: { listed?: string[]; since?: unknown[]; quotes?: string[]; parts?: string[] },
): Promise<ChangeTestScan> {
  const context = {
    appRoot: "",
    resourceRoot: "",
    toolchainBinDir: "",
    storage: {
      getEnvironment: async () => ({ id: "e1", environmentType: "local", worktreePath: root }),
    },
  } as unknown as CommandContext;
  return (await createCommandRegistry().get("scan_change_tests")!(
    { environmentId: "e1", targetBranch: "main", listed: [], since: [], ...input },
    context,
  )) as ChangeTestScan;
}

function projectOf(files: Record<string, string>): string {
  const { root } = repositoryOf({ "package.json": '{"name":"made-up-shop"}', ...files });
  git(root, "update-ref", "refs/remotes/origin/main", "main");
  return root;
}

test("scan_change_tests looks for what rules out a part of the files it is given", async () => {
  const BIG = "src/big.test.ts";
  const root = projectOf({
    [BIG]: 'import { open } from "./test-helper";\n',
    "src/test-helper.ts": "export const open = 1;\n",
  });
  commit(root, { "src/test-helper.ts": "export const open = 2;\n" });
  expect((await scanned(root, { listed: [BIG], parts: [BIG] })).parts).toEqual([
    { file: BIG, via: "src/test-helper.ts" },
  ]);
  expect(await scanned(root, { listed: [BIG] })).not.toHaveProperty("parts");
});

test("scan_change_tests looks up the files and folders a list names", async () => {
  const LISTED = "src/other.test.ts";
  const root = projectOf({
    [LISTED]: 'import { test } from "bun:test";\ntest("other", () => {});\n',
    "src/till.ts": "export const till = 1;\n",
  });
  commit(root, { "src/till.ts": "export const till = 2;\n" });
  const found = await scanned(root, { listed: [LISTED, "src/absent.test.ts", "src/"] });
  expect(found.files.map(({ file }) => file)).toEqual([LISTED]);
  expect(found.missing).toEqual(["src/absent.test.ts"]);
  expect(found.directories).toEqual([{ path: "src/", files: [LISTED] }]);
  // Nothing but the list leads to them.
  expect(await scanned(root, {})).toMatchObject({ files: [], missing: [], directories: [] });
});

test("scan_change_tests compares earlier results with the commits made since", async () => {
  const root = projectOf({ "src/till.ts": "export const till = 1;\n" });
  const headRef = commit(root, { "src/till.ts": "export const till = 2;\n" });
  commit(root, { "src/till.ts": "export const till = 3;\n" });
  const { since } = await scanned(root, { since: [{ headRef, tests: ["src/till.test.ts"] }] });
  expect(since).toMatchObject([{ headRef, ancestor: true, changedFiles: ["src/till.ts"] }]);
});

describe("a sentence a step quotes for the full suite, looked up through scan_change_tests", () => {
  const TEST = "src/till.test.ts";
  const EVERY = "Run the full suite on every pull request.";
  /** The list of a change to `file`, whose Build quotes this sentence. */
  const checked = async (file: string, quote: string, others: Record<string, string> = {}) => {
    const root = projectOf({
      "AGENTS.md": `# Rules\n\n- ${EVERY}\n\nWhen the scheduler changes, run everything twice.\n`,
      [TEST]: 'import { test } from "bun:test";\ntest("till", () => {});\n',
      ...others,
    });
    commit(root, { [file]: "export const changed = 1;\n" });
    const state = handed(list([TEST], { fullSuiteRequest: quote }));
    const scan = await scanned(root, { listed: [TEST], quotes: [quote] });
    const after = checkTestList({ state, scan }).state;
    return { suite: targets(after, "command"), notes: after.notes.join("\n") };
  };

  test("the note names the file that holds it", async () => {
    const { suite, notes } = await checked("src/till.ts", EVERY);
    expect(suite).toEqual(["all"]);
    expect(notes).toContain(`AGENTS.md asks for the full suite: “${EVERY}”`);
    expect(notes).not.toContain("did not find");
  });

  test("a condition left out of the quote counts", async () => {
    const quote = "run everything twice";
    const other = await checked("src/till.ts", quote);
    expect(other.suite).toEqual([]);
    expect(other.notes).toContain(
      "AGENTS.md says “When the scheduler changes, run everything twice.”",
    );
    const named = await checked("src/scheduler.ts", quote);
    expect(named.suite).toEqual(["all"]);
    expect(named.notes).toContain("AGENTS.md asks for the full suite");
  });

  test("one file's condition does not overrule another that asks for every change", async () => {
    const quote = "Run the full suite.";
    const conditional = "When the scheduler changes, run the full suite.";
    const both = await checked("src/till.ts", quote, {
      ".github/CONTRIBUTING.md": `${conditional}\n`,
      "AGENTS.md": `${quote}\n`,
    });
    expect(both.suite).toEqual(["all"]);
    expect(both.notes).toContain(`AGENTS.md asks for the full suite: “${quote}”`);
    expect(both.notes).not.toContain("CONTRIBUTING.md");
    const neither = await checked("src/till.ts", quote, {
      ".github/CONTRIBUTING.md": `${conditional}\n`,
      "docs/testing.md": "For storage changes, run the full suite.\n",
    });
    expect(neither.suite).toEqual([]);
    expect(neither.notes).toContain(`.github/CONTRIBUTING.md says “${conditional}”`);
  });

  test("the note says when it is not there", async () => {
    const { suite, notes } = await checked("src/till.ts", "Run all tests before you merge.");
    expect(suite).toEqual(["all"]);
    expect(notes).toContain("did not find the sentence in the project's instructions");
  });
});
