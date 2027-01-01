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
const EXPENDABLE_TRACE_DIRECTORIES = ["screencast", "resources"];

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
  // Do not reinterpret screenshots or other binary evidence as UTF-8.
  if (!Buffer.from(text, "utf8").equals(source)) return;
  const redacted = redactText(text, secrets);
  if (redacted !== text) await writeFile(filePath, redacted, { mode: 0o600 });
}

async function sanitizeArtifactTree(
  root: string,
  secrets: readonly string[],
  includeArchives: boolean,
  budget: ArtifactBudget = { files: 0, bytes: 0 },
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
    let bytes = rootStat.size;
    if (archive) {
      // Redacted first, because the budget is for what the run keeps: one raw
      // trace of a page that loads the development modules can be over 100 MB.
      try {
        await sanitizeTraceArchive(root, secrets);
        bytes = (await stat(root)).size;
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
        return errors;
      }
    }
    const nextFiles = budget.files + 1;
    const nextBytes = budget.bytes + bytes;
    if (nextFiles > MAX_ARTIFACT_FILES || nextBytes > MAX_ARTIFACT_TREE_BYTES) {
      return refuse(
        `Agent-test artifacts exceed their safety bound (${nextFiles} files, ${nextBytes} bytes): ${root}`,
      );
    }
    budget.files = nextFiles;
    budget.bytes = nextBytes;
    if (archive) return errors;
    try {
      await sanitizeRegularFile(root, secrets);
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
    return errors;
  }
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory() || entry.isFile()) {
      await sanitizeArtifactTree(target, secrets, includeArchives, budget, errors);
    }
  }
  return errors;
}

/**
 * Replaces the body of a recorded `route.fulfill()` that Playwright stored as
 * base64. The suite answers every script and stylesheet that way
 * (`browser-test.ts`), again after each reload, and those bodies were 97 to 99%
 * of a graph designer trace's event log. Base64 also hides a credential from
 * the text redaction. The call, its status and its headers stay.
 */
function withoutFulfilledBody(line: Buffer): Buffer {
  if (!line.includes('"method":"fulfill"')) return line;
  let event: { type?: string; method?: string; params?: { body?: unknown; isBase64?: unknown } };
  try {
    event = JSON.parse(line.toString("utf8"));
  } catch {
    return line;
  }
  const params = event.params;
  if (event.type !== "before" || event.method !== "fulfill" || !params) return line;
  if (params.isBase64 !== true || typeof params.body !== "string") return line;
  const bytes = Buffer.byteLength(params.body, "base64");
  params.body = `[left out of the trace: ${bytes} bytes]`;
  params.isBase64 = false;
  return Buffer.from(`${JSON.stringify(event)}\n`);
}

/** Holds one line at a time, and refuses one too long to redact. */
async function* withoutFulfilledBodies(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of source) {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      parts.push(chunk.subarray(start, end + 1));
      yield withoutFulfilledBody(Buffer.concat(parts));
      parts = [];
      length = 0;
      start = end + 1;
    }
    parts.push(chunk.subarray(start));
    length += chunk.byteLength - start;
    if (length > MAX_SANITIZABLE_FILE_BYTES)
      throw new Error("An agent-test trace has an event too large to redact");
  }
  if (length > 0) yield withoutFulfilledBody(Buffer.concat(parts));
}

async function slimEventLogs(unpacked: string): Promise<void> {
  for (const entry of await readdir(unpacked, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".trace")) continue;
    const log = path.join(unpacked, entry.name);
    const slimmed = `${log}.slim`;
    await pipeline(
      createReadStream(log, { highWaterMark: 1024 * 1024 }),
      withoutFulfilledBodies,
      createWriteStream(slimmed, { mode: 0o600 }),
    );
    await rename(slimmed, log);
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

async function sanitizeTraceArchive(
  archivePath: string,
  secrets: readonly string[],
): Promise<void> {
  // Staged beside the archive rather than under os.tmpdir(): `rename` cannot
  // cross a filesystem boundary, and on Linux the temp directory is routinely a
  // separate tmpfs mount from the checkout. An EXDEV there would leave the
  // original, unredacted trace exactly where a developer would pick it up.
  const temporaryRoot = await mkdtemp(`${archivePath}.redact-`);
  const unpacked = path.join(temporaryRoot, "trace");
  const replacement = path.join(temporaryRoot, "trace.zip");
  try {
    if (unpackedBytes(archivePath) > MAX_UNPACKED_TRACE_BYTES) {
      throw new ArtifactBoundError(
        `Agent-test trace unpacks to more than ${MAX_UNPACKED_TRACE_BYTES} bytes: ${archivePath}`,
        archivePath,
      );
    }
    const unzip = spawnSync("unzip", ["-qq", archivePath, "-d", unpacked], { encoding: "utf8" });
    if (unzip.status !== 0) throw new Error("Unable to unpack an agent-test trace for redaction");
    await slimEventLogs(unpacked);
    for (const directory of EXPENDABLE_TRACE_DIRECTORIES) {
      if (await fitsArtifactBounds(unpacked)) break;
      await rm(path.join(unpacked, directory), { recursive: true, force: true });
      console.warn(`Left ${directory}/ out of a trace that was too large: ${archivePath}`);
    }
    const errors = await sanitizeArtifactTree(unpacked, secrets, false);
    if (errors[0]) throw errors[0];
    // The tree is within MAX_ARTIFACT_TREE_BYTES here, so it fits in memory.
    await writeFile(replacement, zipArchive(await directoryZipEntries(unpacked)), { mode: 0o600 });
    await rename(replacement, archivePath);
  } catch (error) {
    // The redacted replacement could not be installed, so the archive still on
    // disk is the unredacted one. Destroying evidence is the lesser harm: the
    // teardown rethrows, so the run fails loudly rather than silently shipping
    // a trace containing the gateway session cookie.
    await rm(archivePath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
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
