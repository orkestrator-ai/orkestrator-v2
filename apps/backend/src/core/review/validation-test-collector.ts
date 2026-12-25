import { REVIEW_VALIDATION_TESTS_FILE_MAX_BYTES } from "@orkestrator/protocol/review-workflow";
import { installFatalRejectionGuard } from "@orkestrator/protocol/fatal-rejections";
import { readValidationArtifact, withValidationArtifact } from "./validation-artifact-read.js";
import {
  collectValidationTests,
  createValidationTestCaseScanner,
  parseJUnitXml,
  scanValidationReportFiles,
  validationReportStamp,
} from "./validation-test-cases.js";
import { createTestProgramScanner } from "./validation-test-programs.js";

/** Reads only metadata before launch, on the same bounds as report discovery. */
export const REVIEW_VALIDATION_REPORT_SNAPSHOT = String.raw`
const fs = require("node:fs");
const { root, cwd } = JSON.parse(process.argv[1]);
const scan = (${scanValidationReportFiles.toString()});
const stamp = (${validationReportStamp.toString()});
const found = scan(root, cwd, null, require);
if (found.partial) process.exit(1);
const snapshot = found.files.map(file => {
  const info = fs.lstatSync(file);
  if (!info.isFile()) throw new Error("Report changed during the snapshot");
  return stamp(file, info, require);
});
process.stdout.write(JSON.stringify(snapshot));
`;

/** Runs on a separate process so large reports cannot stall validation supervision. */
export const REVIEW_VALIDATION_TEST_COLLECTOR = String.raw`
const fs = require("node:fs");
const options = JSON.parse(process.argv[1]);
const withValidationArtifact = (${withValidationArtifact.toString()});
const readValidationArtifact = (${readValidationArtifact.toString()});
const createPrograms = (${createTestProgramScanner.toString()});
const createScanner = (${createValidationTestCaseScanner.toString()});
const collect = (${collectValidationTests.toString()});
(${installFatalRejectionGuard.toString()})({ label: "[validation-test-collector]", warn: () => {} });
function consoleCases() {
  const scanner = createScanner(createPrograms);
  let partial = false;
  for (const [stream, file] of options.streams.entries()) {
    const read = withValidationArtifact(file, options.maxStreamBytes, require, (fd, info) => {
      const buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < info.size) {
        const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, info.size - offset), offset);
        if (length === 0) return false;
        scanner.push(stream, buffer.subarray(0, length));
        offset += length;
      }
      return fs.fstatSync(fd).size === info.size;
    });
    if (!read) partial = true;
  }
  const tests = scanner.finish();
  const { ranNone, lowerBound } = scanner;
  return { tests, partial: partial || scanner.partial, ranNone, lowerBound };
}
const report = collect({
  ...options,
  consoleCases,
  parseJUnit: (${parseJUnitXml.toString()}),
  withArtifact: withValidationArtifact,
  readArtifact: readValidationArtifact,
  scanReports: (${scanValidationReportFiles.toString()}),
  reportStamp: (${validationReportStamp.toString()}),
  maxArtifactBytes: ${REVIEW_VALIDATION_TESTS_FILE_MAX_BYTES},
}, require);
if (report) {
  const contents = JSON.stringify(report);
  if (Buffer.byteLength(contents) > ${REVIEW_VALIDATION_TESTS_FILE_MAX_BYTES})
    throw new Error("Validation test evidence exceeded its byte budget");
  fs.writeFileSync(options.temp, contents, { mode: 0o400, flag: "wx" });
  fs.renameSync(options.temp, options.file);
  process.stdout.write(JSON.stringify(report.summary));
}
`;
