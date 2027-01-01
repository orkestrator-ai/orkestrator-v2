import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { directoryZipEntries, zipArchive } from "../../scripts/zip-archive";

/** Also matches the `__Host-` name the gateway issues over HTTPS. */
const GATEWAY_COOKIE = "orkestrator_gateway_auth";
export const MAX_SANITIZABLE_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_ARTIFACT_TREE_BYTES = 256 * 1024 * 1024;
export const MAX_ARTIFACT_FILES = 5_000;
/**
 * A trace archive is unpacked to disk and its event logs are read line by line,
 * so these bound disk use and time. What is read into memory afterwards keeps
 * the limits above.
 */
export const MAX_TRACE_ARCHIVE_BYTES = 512 * 1024 * 1024;
export const MAX_UNPACKED_TRACE_BYTES = 2 * 1024 * 1024 * 1024;
/** Left out of a trace that is still too large, in this order. Its steps and requests stay. */
const EXPENDABLE_TRACE_PARTS = ["screencast", "resources", "page snapshots"] as const;

class ArtifactBoundError extends Error {
  constructor(
    message: string,
    readonly artifactPath: string,
  ) {
    super(message);
    this.name = "ArtifactBoundError";
  }
}

type ArtifactBudget = {
  files: number;
  bytes: number;
  /** Something was refused for the tree's budget, so no further trace is unpacked. */
  spent: boolean;
};

function redactText(value: string, secrets: readonly string[]): string {
  let redacted = value;
  for (const secret of secrets) {
    if (secret) redacted = redacted.replaceAll(secret, "[REDACTED]");
  }
  // Playwright records cookies in both HTTP-header and structured JSON forms.
  redacted = redacted.replace(
    new RegExp(`(${GATEWAY_COOKIE}(?:=|%3D))[^;\\s"'\\\\]+`, "gi"),
    "$1[REDACTED]",
  );
  redacted = redacted.replace(
    new RegExp(
      `("name"\\s*:\\s*"(?:__Host-)?${GATEWAY_COOKIE}"[^}]*?"value"\\s*:\\s*")[^"]*`,
      "gi",
    ),
    "$1[REDACTED]",
  );
  return redacted;
}

async function sanitizeRegularFile(filePath: string, secrets: readonly string[]): Promise<void> {
  const source = await readFile(filePath);
  const text = source.toString("utf8");
  if (Buffer.from(text, "utf8").equals(source)) {
    const redacted = redactText(text, secrets);
    if (redacted !== text) await writeFile(filePath, redacted, { mode: 0o600 });
    return;
  }
  // A screenshot, or a log with a character cut short. Latin-1 maps every byte to
  // one character and back, so a credential goes and all other bytes stay.
  const raw = source.toString("latin1");
  const redacted = redactText(
    raw,
    secrets.map((secret) => Buffer.from(secret, "utf8").toString("latin1")),
  );
  if (redacted !== raw) await writeFile(filePath, redacted, { encoding: "latin1", mode: 0o600 });
}

async function sanitizeArtifactTree(
  root: string,
  secrets: readonly string[],
  includeArchives: boolean,
  budget: ArtifactBudget = { files: 0, bytes: 0, spent: false },
  errors: Error[] = [],
): Promise<Error[]> {
  const rootStat = await stat(root).catch(() => null);
  if (!rootStat) return errors;
  if (rootStat.isFile()) {
    const refuse = async (message: string) => {
      await rm(root, { force: true }).catch(() => undefined);
      errors.push(new ArtifactBoundError(message, root));
      return errors;
    };
    const archive = includeArchives && root.endsWith(".zip");
    const limit = archive ? MAX_TRACE_ARCHIVE_BYTES : MAX_SANITIZABLE_FILE_BYTES;
    if (rootStat.size > limit) {
      return refuse(`Agent-test artifact exceeds the ${limit}-byte sanitization limit: ${root}`);
    }
    const nextFiles = budget.files + 1;
    if (archive) {
      if (budget.spent || nextFiles > MAX_ARTIFACT_FILES) {
        return refuse(
          `Agent-test artifacts already reached their safety bound, so a trace was removed unread: ${root}`,
        );
      }
      try {
        // Charged once redacted, because the budget is for what the run keeps: one
        // raw trace of a page that loads the development modules can be over 100 MB.
        budget.bytes += await sanitizeTraceArchive(root, secrets, budget);
        budget.files = nextFiles;
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
      return errors;
    }
    const nextBytes = budget.bytes + rootStat.size;
    if (nextFiles > MAX_ARTIFACT_FILES || nextBytes > MAX_ARTIFACT_TREE_BYTES) {
      budget.spent = true;
      return refuse(
        `Agent-test artifacts exceed their safety bound (${nextFiles} files, ${nextBytes} bytes): ${root}`,
      );
    }
    budget.files = nextFiles;
    budget.bytes = nextBytes;
    try {
      await sanitizeRegularFile(root, secrets);
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
    return errors;
  }
  const entries = await readdir(root, { withFileTypes: true });
  // What fits the budget must not depend on the order the filesystem lists files in.
  entries.sort((left, right) => (left.name < right.name ? -1 : 1));
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory() || entry.isFile()) {
      await sanitizeArtifactTree(target, secrets, includeArchives, budget, errors);
    }
  }
  return errors;
}

type TraceEvent = {
  type?: string;
  method?: string;
  params?: { body?: unknown; isBase64?: unknown };
} | null;
type EventRewrite = (event: TraceEvent, line: Buffer) => Buffer | null;

/**
 * Replaces the body of a recorded `route.fulfill()` that Playwright stored as
 * base64. The suite answers every script and stylesheet that way
 * (`browser-test.ts`), again after each reload, and those bodies were 97 to 99%
 * of a graph designer trace's event log. Base64 also hides a credential from
 * the text redaction. The call, its status and its headers stay.
 */
const withoutFulfilledBody: EventRewrite = (event, line) => {
  const params = event?.params;
  if (event?.type !== "before" || event.method !== "fulfill" || !params) return line;
  if (params.isBase64 !== true || typeof params.body !== "string") return line;
  const bytes = Buffer.byteLength(params.body, "base64");
  params.body = `[left out of the trace: ${bytes} bytes]`;
  params.isBase64 = false;
  return Buffer.from(`${JSON.stringify(event)}\n`);
};

const withoutPageSnapshot: EventRewrite = (event, line) =>
  event?.type === "frame-snapshot" ? null : line;

/** The log's lines, held one at a time. Refuses one too long to redact. */
async function* eventLines(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let parts: Buffer[] = [];
  let length = 0;
  const add = (part: Buffer) => {
    parts.push(part);
    length += part.byteLength;
    if (length > MAX_SANITIZABLE_FILE_BYTES)
      throw new Error("An agent-test trace has an event too large to redact");
  };
  for await (const chunk of source) {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      add(chunk.subarray(start, end + 1));
      yield Buffer.concat(parts);
      parts = [];
      length = 0;
      start = end + 1;
    }
    add(chunk.subarray(start));
  }
  if (length > 0) yield Buffer.concat(parts);
}

/**
 * Passes each event log of the trace through `rewrite`, which drops an event by
 * returning null. An event that is not complete JSON is dropped too: it may hold
 * a base64 body the text redaction cannot read, and no viewer can show it.
 *
 * The new log is written outside the unpacked tree, where no link or file from
 * the archive can already be.
 */
async function rewriteEventLogs(
  unpacked: string,
  temporaryRoot: string,
  rewrite: EventRewrite,
): Promise<void> {
  for (const entry of await readdir(unpacked, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".trace")) continue;
    const log = path.join(unpacked, entry.name);
    const rewritten = path.join(temporaryRoot, "event-log");
    let unreadable = 0;
    await pipeline(
      createReadStream(log, { highWaterMark: 1024 * 1024 }),
      async function* (source: AsyncIterable<Buffer>) {
        for await (const line of eventLines(source)) {
          let event: TraceEvent;
          try {
            event = JSON.parse(line.toString("utf8"));
          } catch {
            unreadable += 1;
            continue;
          }
          const kept = rewrite(event, line);
          if (kept) yield kept;
        }
      },
      createWriteStream(rewritten, { flags: "wx", mode: 0o600 }),
    );
    await rename(rewritten, log);
    if (unreadable > 0)
      console.warn(`Left ${unreadable} unreadable event(s) out of a trace: ${log}`);
  }
}

async function fitsArtifactBounds(root: string): Promise<boolean> {
  let files = 0;
  let bytes = 0;
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const { size } = await stat(path.join(entry.parentPath, entry.name));
    files += 1;
    bytes += size;
    if (
      size > MAX_SANITIZABLE_FILE_BYTES ||
      files > MAX_ARTIFACT_FILES ||
      bytes > MAX_ARTIFACT_TREE_BYTES
    )
      return false;
  }
  return true;
}

/** What `unzip` says the archive holds, before any of it is written. */
function unpackedBytes(archivePath: string): number {
  const totals = spawnSync("unzip", ["-Zt", archivePath], { encoding: "utf8" });
  const bytes = /(\d+) bytes uncompressed/.exec(totals.stdout ?? "")?.[1];
  if (totals.status !== 0 || bytes === undefined)
    throw new Error("Unable to unpack an agent-test trace for redaction");
  return Number(bytes);
}

/** Replaces the archive with its redacted copy, within what `budget` has left, and returns its size. */
async function sanitizeTraceArchive(
  archivePath: string,
  secrets: readonly string[],
  budget: ArtifactBudget,
): Promise<number> {
  let temporaryRoot: string | undefined;
  try {
    // Staged beside the archive rather than under os.tmpdir(): `rename` cannot
    // cross a filesystem boundary, and on Linux the temp directory is routinely a
    // separate tmpfs mount from the checkout. An EXDEV there would leave the
    // original, unredacted trace exactly where a developer would pick it up.
    const staging = await mkdtemp(`${archivePath}.redact-`);
    temporaryRoot = staging;
    const unpacked = path.join(staging, "trace");
    const replacement = path.join(staging, "trace.zip");
    if (unpackedBytes(archivePath) > MAX_UNPACKED_TRACE_BYTES) {
      throw new ArtifactBoundError(
        `Agent-test trace unpacks to more than ${MAX_UNPACKED_TRACE_BYTES} bytes: ${archivePath}`,
        archivePath,
      );
    }
    const unzip = spawnSync("unzip", ["-qq", archivePath, "-d", unpacked], { encoding: "utf8" });
    if (unzip.status !== 0) throw new Error("Unable to unpack an agent-test trace for redaction");
    await rewriteEventLogs(unpacked, staging, withoutFulfilledBody);

    const expendable = [...EXPENDABLE_TRACE_PARTS];
    const leaveOutNextPart = async (): Promise<boolean> => {
      const part = expendable.shift();
      if (!part) return false;
      const directory = part !== "page snapshots";
      // No trailing slash: with one, a link of this name would be followed.
      if (directory) await rm(path.join(unpacked, part), { recursive: true, force: true });
      else await rewriteEventLogs(unpacked, staging, withoutPageSnapshot);
      console.warn(
        `Left ${part}${directory ? "/" : ""} out of a trace that was too large: ${archivePath}`,
      );
      return true;
    };
    while (!(await fitsArtifactBounds(unpacked))) {
      if (!(await leaveOutNextPart())) break;
    }
    const errors = await sanitizeArtifactTree(unpacked, secrets, false);
    if (errors[0]) throw errors[0];
    // The tree is within MAX_ARTIFACT_TREE_BYTES here, so it fits in memory.
    let bytes = zipArchive(await directoryZipEntries(unpacked));
    while (budget.bytes + bytes.byteLength > MAX_ARTIFACT_TREE_BYTES) {
      if (!(await leaveOutNextPart())) {
        budget.spent = true;
        throw new ArtifactBoundError(
          `Agent-test artifacts exceed their safety bound (${budget.bytes + bytes.byteLength} bytes): ${archivePath}`,
          archivePath,
        );
      }
      bytes = zipArchive(await directoryZipEntries(unpacked));
    }
    await writeFile(replacement, bytes, { mode: 0o600 });
    await rename(replacement, archivePath);
    return bytes.byteLength;
  } catch (error) {
    // The redacted replacement could not be made or installed, so the archive
    // still on disk is the unredacted one. Destroying evidence is the lesser
    // harm: the teardown rethrows, so the run fails loudly rather than silently
    // shipping a trace containing the gateway session cookie.
    await rm(archivePath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  }
}

export async function sanitizeAgentTestingArtifacts(
  root: string,
  secrets: readonly string[],
  includeArchives = true,
): Promise<void> {
  const rootStat = await stat(root).catch(() => null);
  if (!rootStat) return;
  const errors = await sanitizeArtifactTree(root, secrets, includeArchives);
  if (errors[0]) throw errors[0];
}
