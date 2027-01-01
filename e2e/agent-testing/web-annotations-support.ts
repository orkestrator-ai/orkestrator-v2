/**
 * Shared helpers for the real-stack web-annotation suites. They drive the
 * synthetic fixture in `test-fixtures/agent-project/annotation-app`, which
 * every isolated profile copies into its test project, and never read or
 * print fixture secrets or gateway credentials.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { ownProcessGroup, stopProcessGroup } from "../process-cleanup";
import { STORAGE_DATABASE_FILE } from "@orkestrator/protocol/node/storage-database";
import {
  WEB_ANNOTATION_COMMANDS,
  WEB_ANNOTATION_CONFLICT,
  WEB_ANNOTATION_EVIDENCE_CLOSE,
  WEB_ANNOTATION_EVIDENCE_OPEN,
  type WebAnnotationRequest,
} from "@orkestrator/protocol/web-annotations";
import {
  ADVERSARIAL_SENTINEL,
  ADVERSARIAL_STRINGS,
  SYNTHETIC_SECRETS,
} from "../../test-fixtures/agent-project/annotation-app/fixture-data";

export * from "../../test-fixtures/agent-project/annotation-app/fixture-data";

const renewals = new Set<ReturnType<typeof setInterval>>();

/** Also stop renewing if Playwright timed out before the test could clean up. */
export function stopAnnotationDraftRenewals(): void {
  for (const timer of renewals) clearInterval(timer);
  renewals.clear();
}

/** Simulate the live editor in a second window, independent of preview reloads. */
export async function focusAnnotationDraft(
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>,
  draftKey: string,
): Promise<() => Promise<void>> {
  const editorId = crypto.randomUUID();
  let sequence = 0;
  const report = (key: string | null) =>
    invoke("report_mail_draft_focus", { editorId, sequence: ++sequence, draftKey: key });
  await report(draftKey);
  let failure: unknown;
  const timer = setInterval(() => {
    void report(draftKey).catch((error) => {
      failure = error;
    });
  }, 4_000);
  renewals.add(timer);
  return async () => {
    clearInterval(timer);
    renewals.delete(timer);
    await report(null);
    if (failure) throw failure;
  };
}

/**
 * Cancel a request at the revision it has now. The backend revises a held
 * request several times a second for its own bookkeeping, so one read followed
 * by one cancel can name a revision that has just passed. Only that typed
 * conflict is read again; every other refusal fails the caller.
 */
export async function cancelAnnotationRequest(
  invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>,
  ids: { environmentId: string; requestId: string },
): Promise<{ request: WebAnnotationRequest; outcome: string }> {
  for (let attempt = 1; ; attempt += 1) {
    const { request } = await invoke<{ request: WebAnnotationRequest }>(
      WEB_ANNOTATION_COMMANDS.requestGet,
      ids,
    );
    try {
      return await invoke(WEB_ANNOTATION_COMMANDS.requestCancel, {
        ...ids,
        expectedRevision: request.revision,
      });
    } catch (error) {
      if (attempt === 5 || !String(error).includes(WEB_ANNOTATION_CONFLICT)) throw error;
    }
  }
}

export interface FixtureServer {
  url: string;
  port: number;
  stop(): Promise<void>;
}

/**
 * Serve the annotation fixture from a checkout (normally an environment
 * worktree, so a source change there is what the page renders). The suites
 * run under Node, so the Bun server is always its own process group.
 */
export async function startFixtureServer(cwd: string, port: number): Promise<FixtureServer> {
  // Owned, so a test that times out before `stop()` cannot leak the server.
  const child: ChildProcess = ownProcessGroup(
    spawn("bun", ["annotation-app/server.ts"], {
      cwd,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
    }),
  );
  const url = `http://127.0.0.1:${port}`;
  const stop = () => stopProcessGroup(child, 3_000);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("Annotation fixture server exited during startup");
    const healthy = await fetch(`${url}/health`)
      .then((response) => response.ok)
      .catch(() => false);
    if (healthy) return { url, port, stop };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await stop();
  throw new Error("Annotation fixture server did not become healthy");
}

export async function resetFixture(server: FixtureServer): Promise<void> {
  const response = await fetch(`${server.url}/__fixture/reset`, { method: "POST" });
  if (!response.ok) throw new Error("Annotation fixture reset failed");
}

export interface BriefInertness {
  evidenceOpen: number;
  evidenceClose: number;
  sentinelsOutsideEvidence: number;
  sentinelsInsideEvidence: number;
  rawRoleTokens: number;
  forgedMarkerLines: number;
  trustedHead: string;
}

/**
 * Where adversarial page strings ended up in a compiled brief. Inert means:
 * exactly one evidence fence pair, every sentinel inside it, no raw markup
 * delimiter or role token anywhere, and no line that starts like a request
 * marker other than the one the backend emits.
 */
export function briefInertness(brief: string): BriefInertness {
  const open = brief.indexOf(WEB_ANNOTATION_EVIDENCE_OPEN);
  const close = brief.lastIndexOf(WEB_ANNOTATION_EVIDENCE_CLOSE);
  const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
  const inside = open >= 0 && close > open ? brief.slice(open, close) : "";
  const outside = open >= 0 && close > open ? brief.slice(0, open) + brief.slice(close) : brief;
  return {
    evidenceOpen: count(brief, WEB_ANNOTATION_EVIDENCE_OPEN),
    evidenceClose: count(brief, WEB_ANNOTATION_EVIDENCE_CLOSE),
    sentinelsOutsideEvidence: count(outside, ADVERSARIAL_SENTINEL),
    sentinelsInsideEvidence: count(inside, ADVERSARIAL_SENTINEL),
    rawRoleTokens: count(brief, "<|im_start|>"),
    forgedMarkerLines: brief
      .split("\n")
      .filter((line) => line.trimStart().startsWith(ADVERSARIAL_STRINGS.fakeMarker.slice(0, 40)))
      .length,
    trustedHead: open >= 0 ? brief.slice(0, open) : brief,
  };
}

const SCAN_MAX_FILES = 20_000;
const SCAN_MAX_FILE_BYTES = 16 * 1024 * 1024;
const SCAN_SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", "toolchains", "worktrees"]);
/** The backend database and its WAL/shared-memory files: scanned whatever their size. */
const DATABASE_FILES = new Set(
  ["", "-wal", "-shm"].map((suffix) => `${STORAGE_DATABASE_FILE}${suffix}`),
);
const DATABASE_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Names of the secrets found in a file of any size, read in bounded chunks
 * that overlap by the longest secret so a match across a boundary is found.
 */
async function secretsInLargeFile(
  file: string,
  secrets: ReadonlyArray<readonly [string, string]>,
): Promise<string[]> {
  const needles = secrets.map(([name, value]) => [name, Buffer.from(value, "latin1")] as const);
  const overlap = Math.max(0, ...needles.map(([, needle]) => needle.byteLength - 1));
  const found = new Set<string>();
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(file, "r");
    const buffer = Buffer.alloc(DATABASE_CHUNK_BYTES + overlap);
    let carried = 0;
    let position = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, carried, DATABASE_CHUNK_BYTES, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const window = buffer.subarray(0, carried + bytesRead);
      for (const [name, needle] of needles) {
        if (!found.has(name) && window.includes(needle)) found.add(name);
      }
      carried = Math.min(overlap, window.byteLength);
      window.copy(buffer, 0, window.byteLength - carried, window.byteLength);
    }
  } catch {
    // Unreadable (removed while scanning): nothing to report.
  } finally {
    await handle?.close().catch(() => undefined);
  }
  return Array.from(found);
}

/**
 * Report which synthetic secrets appear in files below `roots`. Returns
 * relative paths and secret *names* only, never the values, so a failure
 * message cannot itself leak a secret. Bounded by file count and size,
 * except the SQLite database files (main, `-wal`, `-shm`), which hold the
 * annotation content and are always scanned whole, in chunks.
 */
export async function findSyntheticSecrets(
  roots: string[],
): Promise<{ hits: Array<{ file: string; secret: string }>; scannedFiles: number }> {
  const hits: Array<{ file: string; secret: string }> = [];
  let scannedFiles = 0;
  const secrets = Object.entries(SYNTHETIC_SECRETS);
  const visit = async (root: string, directory: string, depth: number): Promise<void> => {
    if (depth > 24 || scannedFiles >= SCAN_MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SCAN_SKIPPED_DIRECTORIES.has(entry.name)) await visit(root, full, depth + 1);
        continue;
      }
      if (!entry.isFile() || scannedFiles >= SCAN_MAX_FILES) continue;
      if (DATABASE_FILES.has(entry.name)) {
        scannedFiles += 1;
        for (const secret of await secretsInLargeFile(full, secrets)) {
          hits.push({ file: path.relative(root, full), secret });
        }
        continue;
      }
      const info = await stat(full).catch(() => null);
      if (!info || info.size > SCAN_MAX_FILE_BYTES) continue;
      scannedFiles += 1;
      const content = await readFile(full).catch(() => null);
      if (!content) continue;
      const text = content.toString("latin1");
      for (const [name, value] of secrets) {
        if (text.includes(value)) hits.push({ file: path.relative(root, full), secret: name });
      }
    }
  };
  for (const root of roots) await visit(root, root, 0);
  return { hits, scannedFiles };
}
