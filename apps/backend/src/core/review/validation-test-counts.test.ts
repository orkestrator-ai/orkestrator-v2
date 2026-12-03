import { describe, expect, test } from "bun:test";
import {
  changedScopeTestCountFailure,
  createValidationTestCountScanner,
  type ValidationTestCounts,
} from "./validation-test-counts.js";

const bytes = (text: string) => new TextEncoder().encode(text);

function scan(command: string, chunks: [number, string][]): ValidationTestCounts {
  const scanner = createValidationTestCountScanner(command);
  for (const [stream, text] of chunks) scanner.push(stream, bytes(text));
  return scanner.finish();
}

describe("counting the tests a validation command ran", () => {
  test("sums Bun's closing lines across runs, Turbo prefixes and split chunks", () => {
    expect(
      scan("mise run test:files -- ./a.test.ts b.test.ts", [
        [1, " 17 pass\nRan 17 tests across 1 file. [1.1s]\n"],
        [1, "@orkestrator/web:test:workspace: Ran 2 te"],
        [0, "unrelated stdout\n"],
        [1, "sts across 1 file.\n\u001b[32mRan 1 test across 1 file.\u001b[0m"],
      ]),
    ).toEqual({ testsRun: 20, filesRun: 3, namedFiles: 2, sawNoTests: false });
  });

  test("names each test file on the command line once, quoted or ./-prefixed", () => {
    expect(
      scan(
        `bun test --cwd apps/backend './src/a.test.ts' src/a.test.ts "./b_test_.tsx"; (c.test.ts) src/c.ts`,
        [],
      ).namedFiles,
    ).toBe(3);
  });

  test("notices a runner saying it found nothing", () => {
    expect(
      scan("bun test ./apps/x.test.ts", [
        [1, "The following filters did not match any test files in --cwd=/repo:\n"],
      ]),
    ).toEqual({ testsRun: undefined, filesRun: undefined, namedFiles: 1, sawNoTests: true });
  });

  test("the embedded sources run without the module around them", () => {
    // The worker embeds both functions with toString(); prove they are self-contained.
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
  const counts = (overrides: Partial<ValidationTestCounts>): ValidationTestCounts => ({
    testsRun: 5,
    filesRun: 1,
    namedFiles: 1,
    sawNoTests: false,
    ...overrides,
  });

  test("zero tests, or a runner that found nothing, fails a changed-scope command", () => {
    expect(
      changedScopeTestCountFailure("changed", counts({ testsRun: 0, filesRun: 0 })),
    ).toStartWith("This command is scoped to the change's own tests but ran no tests");
    expect(
      changedScopeTestCountFailure(
        "changed",
        counts({ testsRun: undefined, filesRun: undefined, sawNoTests: true }),
      ),
    ).toContain("ran no tests");
  });

  test("running fewer files than it names fails, since Bun dropped the rest silently", () => {
    expect(changedScopeTestCountFailure("changed", counts({ namedFiles: 2 }))).toStartWith(
      "This command names 2 test files but its output reports tests from only 1",
    );
  });

  test("general commands, unrecognized output and complete runs are not judged", () => {
    expect(changedScopeTestCountFailure("general", counts({ testsRun: 0 }))).toBeNull();
    expect(changedScopeTestCountFailure(undefined, counts({ testsRun: 0 }))).toBeNull();
    expect(
      changedScopeTestCountFailure("changed", counts({ testsRun: undefined, filesRun: undefined })),
    ).toBeNull();
    expect(changedScopeTestCountFailure("changed", counts({}))).toBeNull();
  });
});
