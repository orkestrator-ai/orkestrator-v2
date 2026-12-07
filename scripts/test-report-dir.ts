/**
 * JUnit reports for review validation's Tests table.
 *
 * The validation worker gives each command an absolute
 * `ORKESTRATOR_TEST_REPORT_DIR` and lists the tests it finds in JUnit XML
 * written there (`apps/backend/src/core/review/validation-test-cases.ts`).
 * This repository's runners print only failures (`--only-failures`), so
 * without a report a passing suite would list nothing. Each `bun test` run
 * the aggregate starts adds these flags and writes its own file; `test:files`
 * already writes JUnit to count its files and copies that report here.
 */
import path from "node:path";

export const TEST_REPORT_DIR_ENV = "ORKESTRATOR_TEST_REPORT_DIR";

let sequence = 0;

/** A fresh JUnit file path for `name`, or none outside review validation. */
export function junitReportPath(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const directory = env[TEST_REPORT_DIR_ENV]?.trim();
  if (!directory || !path.isAbsolute(directory)) return undefined;
  const slug =
    name
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "bun";
  sequence += 1;
  return path.join(directory, `${slug}-${process.pid}-${sequence}.xml`);
}

/** `bun test` flags that write a JUnit report for `name`, or none outside review validation. */
export function junitReportFlags(env: NodeJS.ProcessEnv, name: string): string[] {
  const outfile = junitReportPath(env, name);
  return outfile ? ["--reporter=junit", `--reporter-outfile=${outfile}`] : [];
}
