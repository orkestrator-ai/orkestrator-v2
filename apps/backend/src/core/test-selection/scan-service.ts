/** Runs the test scan (`scanner.ts`) in the environment that holds the change. */
import { brotliCompressSync } from "node:zlib";
import { validateGitRefName } from "../commands/agent-support.js";
import type { CommandContext } from "../commands/index.js";
import { executeInEnvironment } from "../validation-failure-triage-service.js";
import {
  CHANGE_TEST_SCAN_SCRIPT,
  type ChangeTestScan,
  type ChangeTestScanInput,
} from "./scanner.js";

/** One shell argument inside a container holds 128 KiB with the script beside it. */
const MAX_PAYLOAD_BYTES = 64_000;
const MAX_SCAN_OUTPUT_BYTES = 16 * 1024 * 1024;

export function scanPayload(input: ChangeTestScanInput): string {
  const payload = brotliCompressSync(JSON.stringify(input)).toString("base64");
  if (payload.length > MAX_PAYLOAD_BYTES) {
    throw new Error("The test list is too long to check in the environment");
  }
  return payload;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): boolean =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");
const entries = (value: unknown, ...keys: string[]): boolean =>
  Array.isArray(value) &&
  value.every((entry) => record(entry) && keys.every((key) => typeof entry[key] === "string"));

const ruleSources = (value: unknown): boolean =>
  record(value) &&
  [value.rules, value.scheduler].every((source) => source === null || typeof source === "string");

export function isChangeTestScan(value: unknown): value is ChangeTestScan {
  return (
    record(value) &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(String(value.head)) &&
    entries(value.changedFiles, "path") &&
    strings(value.globalChanges) &&
    typeof value.testFileCount === "number" &&
    typeof value.browserTestCount === "number" &&
    entries(value.direct, "file", "via", "reason") &&
    (value.nearby === undefined || entries(value.nearby, "file", "via", "through")) &&
    strings(value.untested) &&
    entries(value.files, "file", "package", "runner") &&
    strings(value.missing) &&
    entries(value.directories, "path") &&
    entries(value.since, "headRef") &&
    (value.rust === undefined ||
      entries(value.rust, "name", "directory", "workspace", "command", "via")) &&
    (value.setup === undefined || entries(value.setup, "file")) &&
    (value.indirect === undefined || entries(value.indirect, "file")) &&
    (value.quotes === undefined || entries(value.quotes, "text")) &&
    (value.parts === undefined || entries(value.parts, "file")) &&
    (value.dependencyFiles === undefined || strings(value.dependencyFiles)) &&
    (value.unread === undefined || strings(value.unread)) &&
    (value.traced === undefined || strings(value.traced)) &&
    (value.environment === undefined || typeof value.environment === "string") &&
    ruleSources(value.config) &&
    (value.baseConfig === undefined || ruleSources(value.baseConfig))
  );
}

export async function scanEnvironmentTests(
  environmentId: string,
  input: Pick<ChangeTestScanInput, "listed" | "since" | "quotes" | "parts"> & {
    targetBranch: string;
  },
  context: CommandContext,
): Promise<ChangeTestScan> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  const root = environment.environmentType === "local" ? environment.worktreePath : "/workspace";
  if (!root) throw new Error("The workspace is unavailable");
  const stdout = await executeInEnvironment(
    environment,
    context,
    CHANGE_TEST_SCAN_SCRIPT,
    scanPayload({
      root,
      baseRef: `origin/${validateGitRefName(input.targetBranch, "target branch")}`,
      listed: input.listed,
      since: input.since,
      ...(input.quotes?.length ? { quotes: input.quotes } : {}),
      ...(input.parts?.length ? { parts: input.parts } : {}),
    }),
    process.env,
    { maxOutputBytes: MAX_SCAN_OUTPUT_BYTES },
  );
  const scan: unknown = JSON.parse(stdout);
  if (!isChangeTestScan(scan)) throw new Error("The test scan returned an invalid result");
  return scan;
}
