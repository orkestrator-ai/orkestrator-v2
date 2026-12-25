import { describe, expect, test } from "bun:test";
import {
  changedScopeTestCountFailure,
  createValidationTestCountScanner,
  type ValidationTestCounts,
} from "./validation-test-counts.js";

const bytes = (text: string) => new TextEncoder().encode(text);

function scan(command: string, chunks: [number, string][]): ValidationTestCounts {
  const scanner = createValidationTestCountScanner(command, "/repo");
  for (const [stream, text] of chunks) scanner.push(stream, bytes(text));
  return scanner.finish();
}

describe("counting the tests a validation command ran", () => {
  test("sums executed cases across Bun runs, Turbo prefixes and split chunks", () => {
    expect(
      scan("mise run test", [
        [1, " 17 pass\n 2 skip\n 1 todo\nRan 20 tests across 1 file. [1.1s]\n"],
        [1, "@orkestrator/web:test:workspace: Ran 2 te"],
        [0, "unrelated stdout\n"],
        [1, "sts across 1 file.\n\u001b[32mRan 1 test across 1 file.\u001b[0m"],
      ]),
    ).toEqual({ testsRun: 20, missingFiles: [], sawNoTests: false });
  });

  test("skips option values, deduplicates paths and respects the command's cwd", () => {
    const result = scan(
      `cd apps && bun --cwd backend test './src/a.test.ts' /repo/apps/backend/src/a.test.ts --path-ignore-patterns=x.test.ts --name y.test.ts --preload z.test.ts`,
      [[1, "src/a.test.ts:\nRan 1 test across 1 file.\n"]],
    );
    expect(result).toEqual({ testsRun: 1, missingFiles: [], sawNoTests: false });
  });

  test("matches named files to each invocation, including with quiet output", () => {
    const result = scan("bun test ./a.test.ts ./b.test.ts && bun test ./a.test.ts", [
      [1, "a.test.ts:\nRan 1 test across 1 file.\nRan 2 tests across 1 file.\n"],
    ]);
    expect(result).toEqual({ testsRun: 3, missingFiles: ["./b.test.ts"], sawNoTests: false });
    expect(changedScopeTestCountFailure("changed", result)).toContain("./b.test.ts");
    expect(
      scan("bun test ./b.test.ts --only-failures", [[1, "Ran 2 tests across 1 file.\n"]])
        .missingFiles,
    ).toEqual([]);
    expect(
      scan("bun test ./b.test.ts ./ --only-failures", [[1, "Ran 2 tests across 1 file.\n"]])
        .missingFiles,
    ).toEqual(["./b.test.ts"]);
    expect(
      scan("bun test ./b.test.ts", [[1, "a.test.ts:\nRan 2 tests across 1 file.\n"]]).missingFiles,
    ).toEqual(["./b.test.ts"]);
  });

  test("reads Bun's GitHub Actions group headers as file headers", () => {
    const result = scan("bun test ./a.test.ts --parallel=1", [
      [1, "::group::a.test.ts:\n(pass) pass\n::endgroup::\n 1 pass\nRan 1 test across 1 file.\n"],
    ]);
    expect(result).toEqual({ testsRun: 1, missingFiles: [], sawNoTests: false });
    expect(
      scan("bun test ./b.test.ts", [[1, "::group::a.test.ts:\nRan 2 tests across 1 file.\n"]])
        .missingFiles,
    ).toEqual(["./b.test.ts"]);
  });

  test("notices a runner saying it found nothing", () => {
    expect(
      scan("bun test ./apps/x.test.ts", [
        [1, "The following filters did not match any test files in --cwd=/repo:\n"],
      ]),
    ).toEqual({
      testsRun: undefined,
      missingFiles: ["./apps/x.test.ts"],
      sawNoTests: true,
      emptyRun: true,
    });
  });

  test("tells an empty run from one empty package beside others", () => {
    const empty = (command: string, output: string) => scan(command, [[0, output]]).emptyRun;
    expect(empty("npx vitest run", "No test files found, exiting with code 0\n")).toBe(true);
    expect(empty("cd web && npx jest", "No tests found, exiting with code 0\n")).toBe(true);
    expect(empty("npm run build && npm test", "No tests found\n")).toBe(true);
    // Joined commands speak for the whole once each of them said it.
    const both = "No tests found\nNo test files found, exiting with code 0\n";
    expect(empty("npm test && npx vitest run", both)).toBe(true);
    expect(scan("npm test; npx vitest run", [[0, both]]).mayBePartial).toBeUndefined();
    expect(empty("npm test && npx vitest run && npm run e2e:test", both)).toBeUndefined();
    expect(empty("npm test && npx vitest run", `${both}Tests  3 passed (3)\n`)).toBeUndefined();
    expect(empty("npm test --workspaces && npx vitest run", both)).toBeUndefined();
    for (const [command, output] of [
      ["npm test", "No tests found\n\nTests:       12 passed, 12 total\n"],
      ["npm test", "collected 0 items\n===== 3 passed in 0.1s =====\n"],
      ["npm test --workspaces", "No tests found\n"],
      ["pnpm -r test", "packages/a test: collected 0 items\n"],
      ["turbo run test", "@app/web:test: No tests found\n"],
      ["npm test && npm run e2e:test", "No tests found\n"],
    ] as const) {
      const counts = scan(command, [[0, output]]);
      expect(counts.sawNoTests).toBe(true);
      expect(counts.emptyRun).toBeUndefined();
    }
  });

  test("says when an empty result may be only a part of the command", () => {
    const partial = (command: string, output = "") => scan(command, [[0, output]]).mayBePartial;
    // These end every test program with its totals, so an empty total is the whole answer.
    expect(partial("cargo test --workspace")).toBeUndefined();
    expect(partial("cargo test -p a && python3 -m unittest")).toBeUndefined();
    expect(partial("python3 -m unittest && npm test")).toBe(true);
    expect(partial("npm test --workspaces")).toBe(true);
    expect(partial("go test ./...", "ok  \texample.com/a\t0.01s\n")).toBe(true);
    expect(partial("go test ./...", "ok  \texample.com/a\t0.01s [no tests to run]\n")).toBe(
      undefined,
    );
  });

  test("recognizes Bun's quiet empty-filter result", () => {
    const result = scan("bun test ./a.test.ts --pass-with-no-tests", [
      [1, 'Test filter "./a.test.ts" had no matches\n'],
    ]);
    expect(changedScopeTestCountFailure("changed", result)).toContain("ran no tests");
  });

  test("prefers wrapper totals over duplicated raw diagnostics, including reruns", () => {
    const raw = "Ran 8 tests across 1 file.\n";
    expect(
      scan("mise run test:changed", [
        [1, raw],
        [0, "Orkestrator test:changed executed: 9\n"],
        [1, raw],
      ]).testsRun,
    ).toBe(9);
    expect(
      scan("mise run test:changed", [[1, raw + "Orkestrator test:changed executed: unavailable\n"]])
        .testsRun,
    ).toBeUndefined();
    expect(
      scan("mise run test:files -- a.test.ts", [
        [1, raw],
        [0, "Focused tests: 1 ran across 1 of 1 files — 1 pass, 0 fail, 2 skip\n"],
      ]).testsRun,
    ).toBe(1);
  });

  test("rejects unsafe parsed and accumulated totals", () => {
    for (const count of [
      "Ran 9007199254740992 tests across 1 file.\n",
      "Ran 1 test across 9007199254740992 files.\n",
      "Ran 9007199254740991 tests across 1 file.\nRan 1 test across 1 file.\n",
    ]) {
      expect(scan("bun test", [[1, count]]).testsRun).toBeUndefined();
    }
  });

  test("the embedded sources run without the module around them", () => {
    const embedded = new Function(
      `const scanner = (${createValidationTestCountScanner.toString()});
       const verdict = (${changedScopeTestCountFailure.toString()});
       const counts = scanner("bun test ./a.test.ts");
       counts.push(1, new TextEncoder().encode("Ran 0 tests across 0 files.\\n"));
       return verdict("changed", counts.finish());`,
    ) as () => string | null;
    expect(embedded()).toContain("ran no tests");
  });
});

describe("failing a changed-scope command that ran no tests", () => {
  test("zero tests and no-tests messages fail only changed-scope commands", () => {
    for (const counts of [
      { testsRun: 0, missingFiles: [], sawNoTests: false },
      { testsRun: undefined, missingFiles: [], sawNoTests: true },
    ]) {
      expect(changedScopeTestCountFailure("changed", counts)).toContain("ran no tests");
      expect(changedScopeTestCountFailure("general", counts)).toBeNull();
      expect(changedScopeTestCountFailure(undefined, counts)).toBeNull();
    }
    expect(
      changedScopeTestCountFailure("changed", {
        testsRun: undefined,
        missingFiles: [],
        sawNoTests: false,
      }),
    ).toBeNull();
  });
});
