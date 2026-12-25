/**
 * What may be kept of a command's output once its environment is gone: the end
 * of it, without secrets and only with lines known to be results or errors
 * (docs/architecture/work-history.md, "Kept test output").
 *
 * Redaction runs over much more than is kept, before anything is cut, so no
 * value loses the part that gives it away. It is best effort by shape, as
 * `secret-redaction.ts` says of itself; `known-output.ts` and the small size
 * are the other guards.
 */
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";
import { knownOutput } from "./known-output.js";

/** Bytes of the end of a stream that are cleaned before the cut. */
export const OUTPUT_READ_BYTES = 64 * 1024;
const REDACTED = "[redacted]";

const ANSI = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g;
const PRIVATE_KEY_START = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
/** The start of the key was before what was read. */
const PRIVATE_KEY_END = /^[\s\S]*-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
/**
 * A whole cookie header, setting or list: any of its values may be the session.
 * What follows on the line goes too, because a value can hold any separator.
 */
const COOKIES =
  /(cookies?\\*["'`]?[^\S\n]*(?::=|=>|[:=](?![:=]))[^\S\n]*|--cookie[^\S\n]+)(?:\[[^\]]*\]?[^\n]*|[^\n]+)/gi;

/** `STRIPE_KEY=…`, `"dbPassword": "…"`, `export NPM_AUTH=…`, for names of one shape. */
const assignment = (name: string, flags: string): RegExp =>
  new RegExp(
    String.raw`((?:^|[\s"'{,;(])-*${name}["']?\s*(?::=|=>|[:=](?!:))\s*)` +
      String.raw`(?!\[redacted\])("[^"\n]*"|'[^'\n]*'|[^\s"',;}]{4,}(?:[ ][^\s=:]{16,})?)`,
    flags,
  );
const ASSIGNMENTS: readonly RegExp[] = [
  // Any name that ends like a secret.
  assignment(
    String.raw`[A-Za-z0-9_.-]{0,80}(?:key|token|secret|password|passwd|passphrase|pwd|credentials?|cookie|auth|dsn|sess(?:ion)?[_-]?id|sid)`,
    "gi",
  ),
  // `SECRET_KEY_BASE`, `db_password_prod`.
  assignment(
    String.raw`[A-Za-z0-9_.-]{0,80}(?:secret|password|passwd|passphrase|(?:api|access|private)[_-]?key)(?:[_-][A-Za-z0-9]{1,40}){1,4}`,
    "gi",
  ),
  // `PGPASS`, `TOKEN_PROD`. `PASS: name` is a test result.
  assignment(
    String.raw`(?!PASS["']?\s*:)[A-Z0-9_]{0,80}(?:KEY|TOKEN|PASS|PWD|AUTH|DSN)(?:_[A-Z0-9]{1,40}){0,4}`,
    "g",
  ),
  // `smtp_pass`, `dbPass`, and `pass: "…"`, but not the `pass: 27` of a runner.
  assignment(
    String.raw`[A-Za-z0-9_.-]{0,80}(?:[A-Za-z0-9][_.-][Pp][Aa][Ss][Ss]|[a-z0-9]Pass)`,
    "g",
  ),
  assignment(String.raw`pass(?=["']?\s*(?:=>|[:=])\s*["'])`, "gi"),
];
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
  // A key cut off at the start is removed on its own: another may follow whole.
  const start = text.search(PRIVATE_KEY_START);
  const head = start < 0 ? text : text.slice(0, start);
  const rest = start < 0 ? "" : text.slice(start);
  let value = head.replace(PRIVATE_KEY_END, REDACTED) + rest.replace(PRIVATE_KEY, REDACTED);
  value = redactSecrets(value.replace(COOKIES, `$1${REDACTED}`));
  for (const pattern of ASSIGNMENTS) value = value.replace(pattern, `$1${REDACTED}`);
  return value.replace(LONG_RUN, (run) => (looksRandom(run) ? REDACTED : run));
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
  text = knownOutput(redactOutput(text))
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
