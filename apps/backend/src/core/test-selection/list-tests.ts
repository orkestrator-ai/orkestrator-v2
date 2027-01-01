/**
 * Asks a runner which tests a file holds, in the environment that has it, and what
 * is installed there (`environment-state.ts`). Used to continue a file that was
 * stopped partway (`partial-runs.ts`).
 *
 * A listing loads the test files and runs none of their tests, with the login shell
 * the tests themselves run in. It is no result: whatever goes wrong only means that
 * the file runs again as a whole.
 */
import type { CommandContext } from "../commands/index.js";
import { localEnvironmentIsolationEnv, withEnvironmentIsolation } from "../environments/index.js";
import { INSTALLED_PACKAGES_FILE } from "../review/index.js";
import { executeInEnvironment } from "../validation-failure-triage-service.js";
import { readEnvironmentState } from "./environment-state.js";

export interface TestListRequest {
  command: string;
  /** From the workspace's root. */
  cwd: string;
}

export interface TestListing {
  exitCode: number;
  stdout: string;
  /** What the command wrote to `$ORKESTRATOR_TEST_LIST_FILE`, for a runner that only lists into a file. */
  file: string | null;
}

export interface EnvironmentTestLists {
  /** Absent when it could not be read. */
  environment?: string;
  /** One for each command; null for one that did not end in time or printed too much. */
  lists: Array<TestListing | null>;
}

/** Commands of one request; the files past it run again as a whole. */
export const MAX_TEST_LISTS = 30;
/** For one command, and for all of them together. */
const LIST_TIMEOUT_MS = 90_000;
const LISTS_TIMEOUT_MS = 180_000;
const MAX_LIST_BYTES = 4 * 1024 * 1024;

interface ListInput {
  root: string;
  commands: TestListRequest[];
  installedFile: string;
  timeoutMs: number;
  totalTimeoutMs: number;
  maxBytes: number;
}

/** Runs inside the environment, so it is self-contained like the scan. */
export async function listTests(
  input: ListInput,
  req: any,
  readState: typeof readEnvironmentState,
): Promise<EnvironmentTestLists> {
  const fs = req("node:fs");
  const path = req("node:path");
  const root: string = fs.realpathSync(input.root);
  const deadline = Date.now() + input.totalTimeoutMs;
  const scratch: string = fs.mkdtempSync(path.join(req("node:os").tmpdir(), "orkestrator-list-"));
  const run = (request: TestListRequest, file: string): Promise<TestListing | null> =>
    new Promise((resolve) => {
      const timeoutMs = Math.min(input.timeoutMs, deadline - Date.now());
      const cwd = path.resolve(root, request.cwd);
      if (timeoutMs <= 0 || (cwd !== root && !cwd.startsWith(root + path.sep))) {
        resolve(null);
        return;
      }
      const child = req("node:child_process").spawn("bash", ["-lc", request.command], {
        cwd,
        env: { ...process.env, ORKESTRATOR_TEST_LIST_FILE: file },
        // A group of its own, so that all of it can be ended below.
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      let settled = false;
      const settle = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // The runner may have left something behind that holds the output open.
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {}
        child.stdout.destroy();
        let written: string | null = null;
        try {
          if (fs.statSync(file).size <= input.maxBytes) written = fs.readFileSync(file, "utf8");
        } catch {}
        resolve(
          exitCode === null
            ? null
            : { exitCode, stdout: Buffer.concat(chunks).toString("utf8"), file: written },
        );
      };
      const timer = setTimeout(() => settle(null), timeoutMs);
      child.stdout.on("data", (chunk: Uint8Array) => {
        bytes += chunk.length;
        if (bytes > input.maxBytes) settle(null);
        else chunks.push(chunk);
      });
      child.on("error", () => settle(null));
      child.on("close", (code: number | null) => settle(code));
    });
  try {
    const lists: Array<TestListing | null> = [];
    for (const [index, request] of input.commands.entries())
      lists.push(await run(request, path.join(scratch, `${index}.txt`)));
    // After the lists: a runner may set something up when it loads a file.
    const environment = readState(root, req, input.installedFile);
    return { ...(environment === undefined ? {} : { environment }), lists };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** `bun -e` source: reads the base64 JSON input in argv[1] and prints the lists. */
export const LIST_TESTS_SCRIPT = `const input = JSON.parse(Buffer.from(process.argv[1], "base64").toString());
(${listTests.toString()})(input, require, (${readEnvironmentState.toString()})).then(
  (result) => process.stdout.write(JSON.stringify(result)),
  (error) => { process.stderr.write(String(error)); process.exitCode = 1; },
);`;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isEnvironmentTestLists(value: unknown): value is EnvironmentTestLists {
  return (
    record(value) &&
    (value.environment === undefined || typeof value.environment === "string") &&
    Array.isArray(value.lists) &&
    value.lists.every(
      (entry) =>
        entry === null ||
        (record(entry) &&
          Number.isSafeInteger(entry.exitCode) &&
          typeof entry.stdout === "string" &&
          (entry.file === null || typeof entry.file === "string")),
    )
  );
}

export async function listEnvironmentTests(
  environmentId: string,
  commands: readonly TestListRequest[],
  context: CommandContext,
): Promise<EnvironmentTestLists> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  const local = environment.environmentType === "local";
  const root = local ? environment.worktreePath : "/workspace";
  if (!root) throw new Error("The workspace is unavailable");
  const input: ListInput = {
    root,
    commands: commands.slice(0, MAX_TEST_LISTS),
    installedFile: INSTALLED_PACKAGES_FILE,
    timeoutMs: LIST_TIMEOUT_MS,
    totalTimeoutMs: LISTS_TIMEOUT_MS,
    maxBytes: MAX_LIST_BYTES,
  };
  const stdout = await executeInEnvironment(
    environment,
    context,
    LIST_TESTS_SCRIPT,
    Buffer.from(JSON.stringify(input)).toString("base64"),
    // What the tests themselves run with (`review/validation-service.ts`).
    withEnvironmentIsolation(
      process.env,
      local ? await localEnvironmentIsolationEnv(environment, context.storage) : {},
    ),
    { maxOutputBytes: 32 * 1024 * 1024, timeoutMs: LISTS_TIMEOUT_MS + 60_000 },
  );
  const lists: unknown = JSON.parse(stdout);
  if (!isEnvironmentTestLists(lists))
    throw new Error("The test listing returned an invalid result");
  return lists;
}
