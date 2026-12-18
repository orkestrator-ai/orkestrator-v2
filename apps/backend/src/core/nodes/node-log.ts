import { constants } from "node:fs";
import { mkdir, open, rename, stat } from "node:fs/promises";
import path from "node:path";
import { configureLogger, renderText, type LogRecord } from "@orkestrator/protocol/logger";
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";

const FILE_BYTES = 2 * 1024 * 1024;
const FILES = 3;
const ENTRY_BYTES = 8192;
const PENDING_BYTES = 512 * 1024;
const SCAN_BYTES = 256 * 1024;

function file(dataDir: string, index = 0) {
  return path.join(dataDir, "backend", "logs", index ? `node.log.${index}` : "node.log");
}

// Fail closed on assignments, including escaped JSON in a rendered error.
// A generated gateway token is 32 random bytes in base64url. Custom tokens
// are also removed by exact value while the gateway owns them.
export function scrubDiagnostic(text: string): string {
  // Strip complete authorization schemes and URL credentials before the
  // generic long-string rule can split one into recognizable fragments.
  const assignments = text.replace(
    /(?:gateway[ _-]?token|pairing[ _-]?code|auth[ _-]?key|credential(?:[ _-]?approval)?(?:[ _-]?value)?|approval[ _-]?value|api[ _-]?key|password|passphrase|secret|token|authorization|\bvalue)\\?["']?\s*[:=]\s*[^\r\n]*/gi,
    "[redacted]",
  );
  return redactSecrets(
    assignments.replace(/\b(?:gh[pousr]_|github_pat_|sk-|rk-|pk-)[a-z0-9_.-]+/gi, "[redacted]"),
  ).replace(/[a-zA-Z0-9_-]{43,}/g, "[redacted]");
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** One writer per backend owner. No timers, and at most one append in flight. */
export function installNodeLog(
  dataDir: string,
  redactGateway: (text: string) => string,
  maxBytes = FILE_BYTES,
) {
  const target = file(dataDir);
  let size: number | undefined;
  let pending: Buffer[] = [];
  let bytes = 0;
  let draining: Promise<void> | undefined;
  let dropped = 0;

  async function append(batch: Buffer) {
    if (size === undefined) {
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      size = await stat(target).then(
        (s) => s.size,
        (error) => {
          if (!missing(error)) throw error;
          return 0;
        },
      );
    }
    if (size + batch.length > maxBytes) {
      for (let i = FILES - 1; i > 0; i--) {
        await rename(file(dataDir, i - 1), file(dataDir, i)).catch((error) => {
          if (!missing(error)) throw error;
        });
      }
      size = 0;
    }
    const handle = await open(
      target,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      await handle.writeFile(batch);
      size += batch.length;
    } finally {
      await handle.close();
    }
  }

  async function drain() {
    while (pending.length) {
      const batch = pending;
      pending = [];
      bytes = 0;
      try {
        let start = 0;
        let length = 0;
        for (let i = 0; i < batch.length; i++) {
          if (length + batch[i]!.length > maxBytes) {
            await append(Buffer.concat(batch.slice(start, i), length));
            start = i;
            length = 0;
          }
          length += batch[i]!.length;
        }
        await append(Buffer.concat(batch.slice(start), length));
      } catch {
        // Disk full or unavailable. Never log recursively from the sink.
        size = undefined;
        dropped += batch.length;
      }
    }
    draining = undefined;
  }
  function write(record: LogRecord) {
    const prefix = `${record.ts} ${record.level} `;
    let line = Buffer.from(prefix + scrubDiagnostic(redactGateway(renderText(record))) + "\n");
    if (line.length > Math.min(ENTRY_BYTES, maxBytes)) {
      line = Buffer.from(prefix + "[oversized entry omitted]\n");
    }
    if (line.length > maxBytes || bytes + line.length > PENDING_BYTES || pending.length >= 4096) {
      dropped++;
      return;
    }
    pending.push(line);
    bytes += line.length;
    draining ??= Promise.resolve().then(drain);
  }
  configureLogger({ diagnosticsSink: write });
  return {
    flush: async () => {
      await draining;
    },
    stop: async () => {
      configureLogger({ diagnosticsSink: undefined });
      await draining;
      return dropped;
    },
  };
}

/** Only complete lines, newest first. Never expose a suffix cut through a secret. */
export async function readNodeLog(dataDir: string, scrub: (line: string) => string) {
  let remaining = SCAN_BYTES;
  const lines: string[] = [];
  for (let i = 0; i < FILES; i++) {
    const handle = await open(
      file(dataDir, i),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch((error) => {
      if (missing(error)) return null;
      throw error;
    });
    if (!handle) continue;
    try {
      const info = await handle.stat();
      if (!info.isFile()) continue;
      const length = Math.min(remaining, info.size);
      const start = info.size - length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      remaining -= length;
      const entries = buffer.toString("utf8", 0, bytesRead).split("\n");
      for (let j = entries.length - 2; j >= (start ? 1 : 0); j--) {
        const entry = entries[j]!;
        if (!entry || entry.length > ENTRY_BYTES) continue;
        if (lines.length === 4096) return { lines, truncated: true };
        lines.push(scrub(entry));
      }
      if (!remaining) return { lines, truncated: true };
    } finally {
      await handle.close();
    }
  }
  return { lines, truncated: false };
}
