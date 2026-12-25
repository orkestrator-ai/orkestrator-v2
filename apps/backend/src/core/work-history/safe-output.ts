/**
 * What may be kept of a command's output once its environment is gone: the end
 * of it, without secrets and without the source lines runners print around a
 * failure (docs/architecture/work-history.md, "Kept test output").
 *
 * Redaction runs over much more than is kept, before anything is cut, so no
 * value loses the part that gives it away. It is best effort by shape, as
 * `secret-redaction.ts` says of itself; the small size is the second guard.
 */
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";

/** Bytes of the end of a stream that are cleaned before the cut. */
export const OUTPUT_READ_BYTES = 64 * 1024;
const REDACTED = "[redacted]";

const ANSI = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g;
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
/** The start of the key was before what was read. */
const PRIVATE_KEY_END = /^[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
/** `STRIPE_KEY=…`, `"dbPassword": "…"`, `export NPM_AUTH=…`: any name that ends like a secret. */
const ASSIGNMENT =
  /((?:^|[\s"'{,;(])-*[A-Za-z0-9_.-]{0,80}(?:key|token|secret|password|passwd|passphrase|pwd|credentials?|cookie|auth|dsn)["']?\s*[:=]\s*)(?!\[redacted\])("[^"\n]*"|'[^'\n]*'|[^\s"',;}]{4,}(?:[ ][^\s=:]{16,})?)/gi;
const LONG_RUN = /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{24,}={0,2}(?![A-Za-z0-9+/_=-])/g;

/** Whether a long run of characters looks drawn at random rather than written. */
function looksRandom(run: string): boolean {
  // Hex of 32 characters and up may be a key as well as a hash.
  if (/^[0-9a-f]{32,}$/i.test(run) && /\d/.test(run)) return true;
  if (run.includes("/") && run.split("/").every((part) => part.length < 24)) return false;
  const counts = [/[A-Z]/g, /[a-z]/g, /\d/g].map((kind) => run.match(kind)?.length ?? 0);
  return counts.every((value) => value >= 3);
}

export function redactOutput(text: string): string {
  let value = text.replace(PRIVATE_KEY, REDACTED);
  if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY/.test(text)) {
    value = value.replace(PRIVATE_KEY_END, REDACTED);
  }
  return redactSecrets(value)
    .replace(ASSIGNMENT, `$1${REDACTED}`)
    .replace(LONG_RUN, (run) => (looksRandom(run) ? REDACTED : run));
}

/** Drops the source lines that runners, compilers and formatters print. */
export function withoutSourceLines(text: string): string {
  const kept: string[] = [];
  /** Inside a diff hunk or a file's formatted lines. */
  let hunk = false;
  /** Inside pytest's listing of the failing function. */
  let listing = false;
  /** After a Python traceback's `File "…", line …`. */
  let frame = false;
  for (const line of text.split("\n")) {
    if (/^@@ .*@@|^Diff in |^diff --git /.test(line)) {
      hunk = true;
      kept.push(line);
      continue;
    }
    if (hunk) {
      if (/^[ +\-\\]/.test(line) || line === "") continue;
      hunk = false;
    }
    if (/^_{3,} .+ _{3,}$/.test(line)) {
      listing = true;
      kept.push(line);
      continue;
    }
    if (listing) {
      // pytest marks what went wrong with `E`; the rest is the function itself.
      if (/^E(?:\s|$)/.test(line) || /^\S+:\d+: /.test(line)) {
        kept.push(line);
        continue;
      }
      if (!/^={3,}|^-{3,}/.test(line)) continue;
      listing = false;
    }
    if (/^\s*File ".+", line \d+/.test(line)) {
      frame = true;
      kept.push(line);
      continue;
    }
    if (frame) {
      if (/^\s{4,}/.test(line)) continue;
      frame = false;
    }
    // `12 | code`, `> 12 | code`, `12 │ code`, and the marks below them.
    if (/^\s*>?\s*\d+\s*[|│┆]/.test(line) || /^\s*[|│·]/.test(line)) continue;
    if (/^\s*[\^~─╰╭╯╮]+[\s\^~─]*$/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n");
}

export interface SafeOutput {
  text: string;
  /** Earlier output was left out. */
  cut: boolean;
}

/**
 * The end of one stream that may be kept. `start` is whether `bytes` begins
 * where the stream does.
 */
export function safeOutputEnd(bytes: Uint8Array, start: boolean, limit: number): SafeOutput {
  const partial = !start || bytes.byteLength > OUTPUT_READ_BYTES;
  let text = new TextDecoder().decode(bytes.subarray(-OUTPUT_READ_BYTES));
  // A line whose start is missing may hold a value no rule can recognise.
  if (partial) text = text.slice(text.indexOf("\n") + 1 || text.length);
  text = text
    .replace(ANSI, "")
    .replace(/\r\n/g, "\n")
    .replace(/[^\n]*\r/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  text = withoutSourceLines(redactOutput(text))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const encoded = Buffer.from(text);
  if (encoded.byteLength <= limit) return { text, cut: partial };
  const end = encoded.subarray(encoded.byteLength - limit).toString("utf8");
  const newline = end.indexOf("\n");
  // One endless line is cut inside; it was cleaned whole above.
  return {
    text: (newline >= 0 && newline < end.length - 1 ? end.slice(newline + 1) : end).replace(
      /^\uFFFD+/,
      "",
    ),
    cut: true,
  };
}
