/**
 * Reads what a failed check printed, for `validation-check-cause.ts`.
 *
 * The text goes into the sealed package and the pull request, and the workspace
 * can write to the file it comes from. So it is taken only from bytes that are
 * still the ones the worker recorded: one regular file inside the run's folder,
 * reached without a link, and hashed from the same descriptor it is read from.
 */
import { readValidationArtifact, withValidationArtifact } from "./review/index.js";

/** Per stream, the validation worker's own `MAX_STREAM_BYTES`. */
const MAX_LOG_BYTES = 32 * 1024 * 1024;

export interface RecordedLog {
  path: string;
  /** What the worker recorded when the check ended. */
  sha256: string | undefined;
}

const CHECK_LOGS_READER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const input = JSON.parse(Buffer.from(process.argv[1], "base64").toString());
const withArtifact = (${withValidationArtifact.toString()});
const readArtifact = (${readValidationArtifact.toString()});
const root = fs.realpathSync(input.root);
const folder = path.join(root, ".orkestrator", "review-artifacts") + path.sep;
process.stdout.write(JSON.stringify(input.logs.map(log => {
  const file = path.resolve(root, log.path);
  if (!file.startsWith(folder)) return null;
  return withArtifact(file, input.maxBytes, require, (fd, info) => {
    const bytes = readArtifact(fs, fd, info.size);
    if (!bytes) return null;
    const digest = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
    return digest === log.sha256 ? bytes.subarray(-input.keep).toString("utf8") : null;
  });
})));
`;

/** The last `keep` bytes of each log. Rejects when one is not what was recorded. */
export async function readCheckLogs(
  root: string,
  logs: readonly RecordedLog[],
  keep: number,
  execute: (
    script: string,
    payload: string,
    limits: { maxOutputBytes: number; timeoutMs: number },
  ) => Promise<string>,
): Promise<string[]> {
  if (logs.length === 0) return [];
  if (logs.some(({ sha256 }) => !/^[a-f0-9]{64}$/.test(sha256 ?? "")))
    throw new Error("A check's output has no recorded digest");
  const payload = Buffer.from(
    JSON.stringify({ root, logs, keep, maxBytes: MAX_LOG_BYTES }),
  ).toString("base64");
  const texts: unknown = JSON.parse(
    await execute(CHECK_LOGS_READER, payload, {
      // A control character takes six bytes as JSON.
      maxOutputBytes: logs.length * keep * 6 + 1_024,
      timeoutMs: 30_000,
    }),
  );
  if (
    !Array.isArray(texts) ||
    texts.length !== logs.length ||
    !texts.every((text) => typeof text === "string")
  )
    throw new Error("A check's output is not what was recorded");
  return texts;
}
