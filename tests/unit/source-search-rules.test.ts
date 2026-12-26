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
