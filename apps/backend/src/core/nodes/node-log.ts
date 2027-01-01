import { constants } from "node:fs";
import { mkdir, open, rename } from "node:fs/promises";
import path from "node:path";
import {
  LOG_LEVELS,
  configureLogger,
  renderText,
  type LogRecord,
} from "@orkestrator/protocol/logger";
import { redactBridgeOutput } from "../bridge-output-redaction.js";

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
// are also removed by exact value while the gateway owns them. The value of an
// assignment runs to the end of its line and, when the line ends at the
// separator, on through blank lines to the next line: scrub a multi-line text
// whole, before splitting it, so a label and its value on different lines are
// still caught.
export function scrubDiagnostic(text: string): string {
  // A credential passed as a command-line argument: `--password value`,
  // `--token=value`, `curl -u user:pass`, `docker login -p value`.
  const flags = text
    .replace(
      /(^|\s)(--?(?:password|passwd|pass|pw|token|secret|api[-_]?key|auth[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|credentials?|key))(?:[ \t]*=[ \t]*|[ \t]+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+)/gi,
      "$1$2 [redacted]",
    )
    .replace(/(^|\s)(-u|--user)[ \t]+[^\s:]+:\S+/g, "$1$2 [redacted]")
    .replace(/(\blogin\b[^\r\n]*?\s-p)[ \t]+\S+/g, "$1 [redacted]");
  // Strip complete authorization schemes and URL credentials before the
  // generic long-string rule can split one into recognizable fragments.
  const assignments = flags.replace(
    /(?:gateway[ _-]?token|pairing[ _-]?code|auth[ _-]?key|credential(?:[ _-]?approval)?(?:[ _-]?value)?|approval[ _-]?value|api[ _-]?key|password|passphrase|secret|token|authorization|\bvalue)\\?["']?\s*[:=]\s*[^\r\n]*/gi,
    "[redacted]",
  );
  // The bridge rules add the provider shapes (Cursor `key_`, OpenAI `rt_`, xAI).
  // Diagnostics also drop anything after an Orkestrator or vendor credential
  // prefix, however short: a path such as `xai-api-key` is redacted here,
  // which the shared redactor deliberately leaves alone.
  return redactBridgeOutput(
    assignments
      .replace(/\b(?:gh[pousr]_|github_pat_|sk-|rk-|pk-)[a-z0-9_.-]+/gi, "[redacted]")
      .replace(
        /\b(?:orkpair_|orkworker_|orklink_|okg_|okb_|oka_|tskey-|xai-|lin_api_)[A-Za-z0-9_.-]+/g,
        "[redacted]",
      ),
  ).replace(/[a-zA-Z0-9_-]{43,}/g, "[redacted]");
}

/**
 * Text without what names a person: e-mail addresses, and the account name in
 * a home folder's path. The rest of the path stays, since it says what failed.
 * For a reader that hands diagnostics to an agent; the log itself keeps both.
 */
export function redactIdentity(text: string): string {
  return text
    .replace(
      /(?:\/var)?(?:\/|%2F)(?:home|Users)(?:\/|%2F)(?:(?!%2F)[^\s/\\"'`<>:;,()[\]{}|])+/gi,
      "[home]",
    )
    .replace(/\b[a-z]:(?:\\+|\/)Users(?:\\+|\/)[^\s/\\"'`<>:;,()[\]{}|]+/gi, "[home]")
    .replace(
      /[\p{L}\p{N}._%+-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}[\p{L}\p{N}-]{1,62}/gu,
      "[address]",
    );
}

const CANONICAL_TS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

/**
 * One record as one line. A relayed record's timestamp and level are not
 * trusted: anything but a canonical UTC timestamp is replaced by the receipt
 * time and an unknown level by `info`, so the prefix holds no relayed text.
 * The rest is scrubbed and every line break removed.
 */
export function renderNodeLogLine(
  record: LogRecord,
  redactGateway: (text: string) => string,
  now: () => Date = () => new Date(),
): string {
  const ts =
    typeof record.ts === "string" && CANONICAL_TS.test(record.ts) ? record.ts : now().toISOString();
  const level = (LOG_LEVELS as readonly string[]).includes(record.level) ? record.level : "info";
  const body = scrubDiagnostic(redactGateway(renderText(record))).replace(/[\r\n]+/g, " ");
  return `${ts} ${level} ${body}`;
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

  // A crash or a failed write can leave a final row without its newline.
  // Appending to it would merge the fragment with the next record, so it is
  // cut back to the last complete row before the first append and after any
  // failure.
  async function repair(): Promise<number> {
    const handle = await open(
      target,
      constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch((error) => {
      if (missing(error)) return null;
      throw error;
    });
    if (!handle) return 0;
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error("The node log is not a regular file.");
      if (!info.size) return 0;
      const length = Math.min(info.size, ENTRY_BYTES + 1);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, info.size - length);
      const tail = buffer.subarray(0, bytesRead);
      if (bytesRead === length && tail[length - 1] === 0x0a) return info.size;
      const newline = tail.lastIndexOf(0x0a);
      // No complete row within one entry's length: nothing there is trustworthy.
      const keep = newline < 0 ? 0 : info.size - length + newline + 1;
      await handle.truncate(keep);
      return keep;
    } finally {
      await handle.close();
    }
  }

  async function append(batch: Buffer) {
    if (size === undefined) {
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      size = await repair();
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
    const text = renderNodeLogLine(record, redactGateway);
    let line = Buffer.from(text + "\n");
    if (line.length > Math.min(ENTRY_BYTES, maxBytes)) {
      line = Buffer.from(`${text.slice(0, text.indexOf(" ", 25))} [oversized entry omitted]\n`);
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

/**
 * Only complete lines, newest first. Never expose a suffix cut through a secret.
 *
 * A line that `omit` takes is left out and does not count against the scan
 * limit, so a log full of them still gives the events between them. The whole
 * of the three files is then read, which their own size limit bounds.
 */
export async function readNodeLog(
  dataDir: string,
  scrub: (line: string) => string,
  omit?: (line: string) => boolean,
) {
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
      const length = Math.min(omit ? FILE_BYTES : remaining, info.size);
      const start = info.size - length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      if (!omit) remaining -= length;
      const entries = buffer.toString("utf8", 0, bytesRead).split("\n");
      for (let j = entries.length - 2; j >= (start ? 1 : 0); j--) {
        const entry = entries[j]!;
        if (!entry || entry.length > ENTRY_BYTES || omit?.(entry)) continue;
        if (omit) {
          remaining -= Buffer.byteLength(entry) + 1;
          if (remaining < 0) return { lines, truncated: true };
        }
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
