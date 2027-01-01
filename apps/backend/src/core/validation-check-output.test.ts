import { describe, expect, test } from "bun:test";
import {
  CHECK_OUTPUT_BYTES,
  compareOutputs,
  errorExcerpt,
  isCut,
  mentionsOf,
  outputLines,
} from "./validation-check-output.js";

const ROOT = "/private/tmp/checkout";
const lines = (text: string) => outputLines({ text, roots: ["/tmp/checkout", ROOT] });
const named = (text: string, files: string[], command = "") =>
  mentionsOf(lines(text), files, command).map(({ file, weak }) => (weak ? `${file} (weak)` : file));

describe("the changed files a check's errors name", () => {
  const files = ["packages/web/src/app.ts", "src/new.ts", "src/old.ts", "lib/user.py"];

  test.each([
    [
      "a path with a position",
      "src/new.ts(12,3): error TS2322: Type 'a' is not 'b'.",
      "src/new.ts",
    ],
    ["a path with colons", "src/new.ts:12:3: error: unused variable", "src/new.ts"],
    [
      "an absolute path of the checkout",
      `${ROOT}/src/new.ts\n  12:3  error  no-unused`,
      "src/new.ts",
    ],
    ["the other name of the same folder", "/tmp/checkout/src/new.ts:1: error: x", "src/new.ts"],
    ["a path in colours", "\u001b[31m\u001b[1msrc/new.ts\u001b[0m:1 - error", "src/new.ts"],
    [
      "a path in a box",
      "  × no-unused: 'a' is unused.\n   ╭─[src/new.ts:3:7]\n 3 │ const a = 1;",
      "src/new.ts",
    ],
    ["an arrow", "error[E0425]: cannot find value\n --> src/new.ts:4:5\n  |", "src/new.ts"],
    ["a path with a leading dot", "./src/new.ts: error: bad", "src/new.ts"],
    ["a Windows separator", "src\\new.ts:1: error: bad", "src/new.ts"],
    [
      "a path from the package's own folder",
      "src/app.ts(1,2): error TS1",
      "packages/web/src/app.ts",
    ],
    ["a task's prefix", "web:typecheck: src/new.ts(1,2): error TS1", "src/new.ts"],
    ["a list under a heading", "error: these files are not formatted\n  src/new.ts", "src/new.ts"],
    [
      "a message that says no severity",
      "lib/user.py:1:1: E302 expected 2 blank lines",
      "lib/user.py",
    ],
  ])("reads %s", (_name, output, file) => {
    expect(named(output, files)).toEqual([file]);
  });

  test.each([
    ["another file whose path only ends alike", "other/src/new.ts:1: error: bad"],
    ["a file whose name only starts alike", "src/new.ts.snap:1: error\nsrc/new.tsx:1: error"],
    ["the command it echoes", "$ tsc src/new.ts\n> lint\n> eslint src/new.ts\nerror: crashed"],
    [
      "a file that passed",
      "✓ src/new.ts\nsrc/new.ts ... ok\nsrc/new.ts 12ms (unchanged)\nerror: x",
    ],
    ["a file it only says it looks at", "Checking src/new.ts\nerror: crashed"],
    ["quoted source", "other.py:3: error: bad\n 3 | import 'src/new.ts'"],
  ])("leaves out %s", (_name, output) => {
    expect(named(output, files)).toEqual([]);
  });

  test("leaves out its own command where the runner prints it in an error", () => {
    const output = "error: `lint src/new.ts` failed";
    expect(named(output, files, "lint src/new.ts")).toEqual([]);
  });

  test("keeps a diagnostic that only contains the name of the command", () => {
    const output = "tsconfig.json(2,3): error TS5023: Unknown compiler option 'bad'.";
    expect(named(output, ["tsconfig.json"], "tsc")).toEqual(["tsconfig.json"]);
    // The command names the file, and so does the error it gives.
    const own = "$ lint src/new.ts\nlint src/new.ts: src/new.ts:1: error: bad";
    expect(named(own, files, "lint src/new.ts")).toEqual(["src/new.ts"]);
    // What only repeats the command still names nothing.
    for (const echo of ['error: script "tsc" exited with code 2', "tsc", "`tsc` failed"])
      expect(named(`${echo}\nerror: crashed`, ["tsc"], "tsc")).toEqual([]);
  });

  test("tells a name printed in full from one that is only the end of a path", () => {
    const text = `app.ts:1: error: a\n${ROOT}/app.ts:2: error: b`;
    const output = { text, roots: [ROOT] };
    expect(mentionsOf(outputLines(output), ["app.ts"], "", output)).toEqual([
      { file: "app.ts", suffix: "app.ts", line: 0 },
      { file: "app.ts", line: 1 },
    ]);
  });

  test("marks a warning as weak only where something else is an error", () => {
    const warning = "src/new.ts\n  1:1  warning  no-console";
    expect(named(`${warning}\n\nsrc/other.ts\n  2:1  error  no-eval`, files)).toEqual([
      "src/new.ts (weak)",
    ]);
    // Prettier words every failure as a warning, and linters can be told to fail for one.
    expect(named("[warn] src/new.ts\n[warn] Code style issues found.", files)).toEqual([
      "src/new.ts",
    ]);
    expect(named(`${warning}\n\n✖ 1 problem (0 errors, 1 warning)`, files)).toEqual(["src/new.ts"]);
  });

  test("keeps the error of a file that is warned about as well", () => {
    const output = "src/new.ts:1: warning: a\n\nsrc/new.ts:2: error: b";
    expect(named(output, files)).toEqual(["src/new.ts (weak)", "src/new.ts"]);
  });

  test("names no file where the printed end fits several of them", () => {
    expect(named("src/a.ts:1: error: x", ["one/src/a.ts", "two/src/a.ts"])).toEqual([]);
  });
});

describe("the same check on another commit", () => {
  const compare = (own: string, other: string) => compareOutputs(lines(own), lines(other));

  test("is the same whatever moved, and however long it took", () => {
    expect(
      compare(
        "src/a.ts:12:3: error: unused\nFound 1 error in 1.20s\nerror: exited with code 1",
        "src/a.ts:9:3: error: unused\nFound 1 error in 340ms\nerror: exited with code 1",
      ),
    ).toMatchObject({ same: true, added: [] });
  });

  test("is not the same with one more of the same error", () => {
    const one = "src/a.ts:12:3: error: unused";
    const result = compare(`${one}\nsrc/a.ts:40:3: error: unused`, one);
    expect(result).toMatchObject({ same: false, added: [1], comparable: true });
  });

  test("cannot be compared when it failed there for another reason", () => {
    const result = compare("src/a.ts:12:3: error: unused", "error: script not found: lint");
    expect(result).toMatchObject({ same: false, comparable: false });
  });

  test("needs the whole output to agree where no place is named", () => {
    expect(compare("error: 2 untyped commands", "error: 2 untyped commands").same).toBe(true);
    expect(
      compare("error: guard failed\nalpha is too large", "error: guard failed\nbeta is too large")
        .same,
    ).toBe(false);
    expect(compare("", "").same).toBe(false);
  });

  test("keeps the numbers in names, rules and messages apart", () => {
    const added = (own: string, other: string) => compare(own, other).added;
    expect(added("src/v2.ts:1:1: error: bad", "src/v1.ts:1:1: error: bad")).toEqual([0]);
    expect(added("src/a.ts:1:1: error TS2322: bad", "src/a.ts:1:1: error TS2345: bad")).toEqual([
      0,
    ]);
    const unused = (line: number, name: string) => `src/a.ts:${line}: error: '${name}' is unused`;
    expect(added(unused(9, "item2"), unused(3, "item1"))).toEqual([0]);
  });

  test("takes a higher count for more problems, and a lower one for fewer", () => {
    const more = compare("error: 3 untyped commands", "error: 2 untyped commands");
    expect(more).toMatchObject({ same: false, added: [0], comparable: true });
    expect(compare("error: 2 untyped commands", "error: 3 untyped commands").same).toBe(true);
    // How many files it looked at is no problem.
    const looked = (files: number) =>
      `src/a.ts:1:1: error: bad\nFound 1 error.\nFinished in ${files}ms on ${files} files with 90 rules.`;
    expect(compare(looked(121), looked(120)).same).toBe(true);
  });

  test("leaves a warning the change adds out where both runs fail for an error", () => {
    const error = "src/old.ts:1:1: error: bad";
    expect(compare(`src/new.ts:3:1: warning: long\n${error}`, error).same).toBe(true);
    const listed = (warning: string) =>
      `${warning}src/old.ts\n  1:1  error  bad  no-bad\n\n✖ ${warning ? "2 problems (1 error, 1 warning)" : "1 problem (1 error, 0 warnings)"}`;
    expect(compare(listed("src/new.ts\n  3:1  warning  long  max-len\n\n"), listed("")).same).toBe(
      true,
    );
    // Where warnings are all it fails for, a new one is a new problem.
    const warned = compare(
      "src/a.ts:1: warning: x\nsrc/b.ts:1: warning: x",
      "src/a.ts:1: warning: x",
    );
    expect(warned).toMatchObject({ same: false, added: [1] });
  });

  test("is not the same where only the place or a pointer to help is", () => {
    const help = "See docs/guards.md";
    expect(
      compare(
        `error: guard failed\nalpha is too large\n${help}`,
        `error: guard failed\nbeta is too large\n${help}`,
      ).same,
    ).toBe(false);
    // One file under another rule.
    expect(compare("src/a.ts\n  has no owner", "src/a.ts\n  has no test").same).toBe(false);
    // The same two messages, each now about the other file.
    const files = (first: string, second: string) =>
      `src/a.ts\n  1:1  error  ${first}\n\nsrc/b.ts\n  1:1  error  ${second}`;
    expect(compare(files("no-eval", "no-var"), files("no-var", "no-eval")).same).toBe(false);
    expect(compare(files("no-eval", "no-var"), files("no-eval", "no-var")).same).toBe(true);
  });
});

describe("the error a reader is shown", () => {
  const excerpt = (text: string, at: number[] = [], max = 250) =>
    errorExcerpt(lines(text), at, max);

  test("joins a file with the message below or above it", () => {
    expect(excerpt("src/new.ts\n  1:1  warning  a\n  2:1  error  no-eval", [0])).toBe(
      "src/new.ts | 2:1 error no-eval",
    );
    expect(excerpt("  × 'a' is unused\n   ╭─[src/new.ts:3:7]", [1])).toBe(
      "× 'a' is unused | ╭─[src/new.ts:3:7]",
    );
  });

  test("takes the first problems, then the last words, when nothing is pointed at", () => {
    expect(excerpt("$ lint\nsrc/a.ts:1: error: a\nexited with code 1")).toBe(
      "src/a.ts:1: error: a",
    );
    expect(excerpt("$ guard\ntoo many lines\nexited with code 1")).toBe("too many lines");
    expect(excerpt("$ guard")).toBeUndefined();
  });

  test("holds no credential, no home folder and no more than it may", () => {
    const text = excerpt(
      "/Users/someone/code/a.ts:1: error: API_TOKEN=abcd1234efgh5678 is in the file",
    )!;
    expect(text).toContain("~/code/a.ts:1: error:");
    expect(text).not.toContain("someone");
    expect(text).not.toContain("abcd1234efgh5678");
    expect(excerpt(`src/a.ts: error: ${"long ".repeat(100)}`, [], 60)).toHaveLength(60);
  });
});

test("an output that reaches the limit may have lost its start", () => {
  expect(isCut({ text: "x".repeat(CHECK_OUTPUT_BYTES), roots: [] })).toBe(true);
  expect(isCut({ text: "x".repeat(CHECK_OUTPUT_BYTES - 1), roots: [] })).toBe(false);
});
