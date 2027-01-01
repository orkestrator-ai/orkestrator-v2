/** Runner output, recorded or made up, read into per-test results as the worker does. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ReviewValidationResult,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import {
  collectValidationTests,
  createValidationTestCaseScanner,
  parseJUnitXml,
} from "../review/validation-test-cases.js";

const FIXTURES = path.join(import.meta.dir, "..", "review", "fixtures", "test-output");
const roots: string[] = [];

/** For `afterEach`: removes what {@link collected} made. */
export function removeCollected(): void {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export interface Output {
  stdout?: string;
  stderr?: string;
  /** Both streams in the order they were written, as `[stream, text]`. */
  chunks?: [number, string][];
  xml?: string;
}

/** The per-test results of a command that printed this, or left this report. */
export function collected(
  output: Output,
  outcome: Partial<ReviewValidationResult>,
): ReviewValidationTestReport {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "stopped-partway-")));
  roots.push(root);
  const reportDir = path.join(root, "reports");
  mkdirSync(reportDir);
  if (output.xml !== undefined) writeFileSync(path.join(reportDir, "junit.xml"), output.xml);
  const found = collectValidationTests(
    {
      reportDir,
      cwd: root,
      root,
      parseJUnit: parseJUnitXml,
      consoleCases: () => {
        const scanner = createValidationTestCaseScanner();
        const chunks: [number, string][] = output.chunks ?? [
          [0, output.stdout ?? ""],
          [1, output.stderr ?? ""],
        ];
        for (const [stream, text] of chunks) scanner.push(stream, new TextEncoder().encode(text));
        const tests = scanner.finish();
        return { tests, partial: scanner.partial, lowerBound: scanner.lowerBound };
      },
    },
    require,
  );
  const status = outcome.status ?? "passed";
  if (!found) return { resultId: "", status, tests: [], omitted: 0 };
  const { version: _version, ...rest } = found;
  return { resultId: "", status, ...rest };
}

/** A recorded file (`review/fixtures/test-output/`). */
export const read = (file: string): string => readFileSync(path.join(FIXTURES, file), "utf8");
/** What a real run printed on its two streams. */
export const recorded = (name: string) => {
  const [stdout, stderr] = ["stdout", "stderr"].map((stream) => {
    const file = `${name}.${stream}.txt`;
    return existsSync(path.join(FIXTURES, file)) ? read(file) : "";
  });
  return { stdout, stderr };
};
