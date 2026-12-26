import { describe, expect, test } from "bun:test";
import { checkSourceSearchRules } from "../source-guards/source-search-rules";

const RULES = ".orkestrator-change-tests.json";
const SEARCHING = `
import { Glob } from "bun";
import path from "node:path";
const root = path.resolve(import.meta.dir, "..");
for (const file of new Glob("src/**/*.ts").scanSync(root)) console.log(file);
`;

function check(
  files: Record<string, string>,
  rules: unknown[],
  notSearching: Record<string, string> = {},
) {
  const all: Record<string, string> = {
    "src/a.ts": "export const a = 1;",
    [RULES]: JSON.stringify({ version: 1, tests: rules }),
    ...files,
  };
  return checkSourceSearchRules(
    { files: Object.keys(all), read: (file) => all[file] ?? null, exists: (file) => file in all },
    notSearching,
  );
}

const HELPED = {
  "tests/tidy.test.ts": 'import { sources } from "./source-list";\ntest("tidy", () => sources());',
  "tests/source-list.ts":
    'import { readdirSync } from "node:fs";\nexport const sources = () => readdirSync("src");\n',
};

const rule = (file: string) => ({
  when: ["src/**"],
  files: [file],
  reason: "It searches the sources.",
});

describe("a test that searches source files", () => {
  test("without a rule fails the check, which says what to add", () => {
    expect(check({ "tests/tidy.test.ts": SEARCHING }, [])).toEqual([
      `tests/tidy.test.ts searches src, and no rule in ${RULES} runs it when a file there changes`,
    ]);
  });

  test("passes with a rule, or with a reason why it is none", () => {
    const files = { "tests/tidy.test.ts": SEARCHING };
    expect(check(files, [rule("tests/tidy.test.ts")])).toEqual([]);
    expect(check(files, [], { "tests/tidy.test.ts": "it lists a fixture it made" })).toEqual([]);
  });

  test("a search in a helper it imports counts as its own", () => {
    const problem = `tests/tidy.test.ts searches src, and no rule in ${RULES} runs it when a file there changes`;
    expect(check(HELPED, [])).toEqual([problem]);
    expect(check(HELPED, [rule("tests/tidy.test.ts")])).toEqual([]);
    // Through a second helper, and a package's export of one.
    const deeper = {
      "tests/tidy.test.ts": 'import { all } from "@x/tools/testing/all";',
      "packages/tools/package.json":
        '{"name":"@x/tools","exports":{"./testing/*":{"import":"./src/testing/*.ts"}}}',
      "packages/tools/src/testing/all.ts": 'export { sources as all } from "./list.js";',
      "packages/tools/src/testing/list.ts": HELPED["tests/source-list.ts"],
    };
    expect(check(deeper, [])[0]).toContain("tests/tidy.test.ts searches ");
  });

  test.each(['readdirSync("src")', 'new Glob("src/**/*.ts").scanSync(".")'])(
    "a folder a listing call names itself counts: %s",
    (call) => {
      expect(check({ "tests/tidy.test.ts": `for (const f of ${call}) use(f);` }, [])).toHaveLength(
        1,
      );
    },
  );

  test("a rule that watches nothing the test searches fails the check", () => {
    const files = { "tests/tidy.test.ts": SEARCHING, "docs/a.md": "" };
    const named = rule("tests/tidy.test.ts");
    expect(check(files, [{ ...named, when: ["docs/**"] }])).toEqual([
      `tests/tidy.test.ts searches src, and its rule in ${RULES} watches no file there`,
    ]);
    expect(check(files, [{ ...named, when: [] }])[0]).toContain("tests[0].when must name");
    expect(check(files, [{ files: named.files }])[0]).toContain("tests[0].when must name");
  });

  test("a test that searches nothing needs no rule", () => {
    expect(check({ "tests/plain.test.ts": 'import { a } from "../src/a";' }, [])).toEqual([]);
  });

  test("a rule or an exemption that is out of date fails the check", () => {
    expect(check({}, [rule("tests/gone.test.ts")])).toEqual([
      `${RULES} names tests/gone.test.ts, which does not exist`,
    ]);
    expect(check({}, [], { "tests/gone.test.ts": "it lists a fixture it made" })).toEqual([
      "NOT_SEARCHING names tests/gone.test.ts, which no longer looks like it searches files",
    ]);
  });
});
