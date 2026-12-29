/**
 * Why a transfer step failed, and what that means for the transfer.
 *
 * Messages name files, limits and machines. They never hold file contents,
 * passes or addresses.
 */
export type TransferFailureKind =
  /** Waiting can fix it: a lost connection, a restart, a stopped container. */
  | "transient"
  /** Waiting cannot fix it. The user can start the transfer again. */
  | "fatal"
  /** The source file is another version than the one being sent. */
  | "changed"
  /** One block arrived damaged. */
  | "damaged"
  /** The machine serving the data does not accept the pass (any more). */
  | "pass"
  /** The address did not prove to be the expected machine, or its certificate failed. */
  | "identity";

const KINDS: ReadonlySet<string> = new Set([
  "transient",
  "fatal",
  "changed",
  "damaged",
  "pass",
  "identity",
]);

export class TransferError extends Error {
  constructor(
    readonly kind: TransferFailureKind,
    readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "TransferError";
  }
}

export function isTransferFailureKind(value: unknown): value is TransferFailureKind {
  return typeof value === "string" && KINDS.has(value);
}

export function fatal(code: string, message: string): TransferError {
  return new TransferError("fatal", code, message);
}

export function transient(code: string, message: string, cause?: unknown): TransferError {
  return new TransferError("transient", code, message, { cause });
}

export function changed(path: string): TransferError {
  return new TransferError("changed", "source-changed", `${path} changed while it was being sent.`);
}

/** Another program wrote to a temporary file: what was verified in it counts no more. */
export function stagedChanged(): TransferError {
  return transient("staged-changed", "Another program changed the temporary file.");
}

const DISK_CODES: Readonly<Record<string, string>> = {
  ENOSPC: "insufficient-space",
  EDQUOT: "insufficient-space",
  EACCES: "permission-denied",
  EPERM: "permission-denied",
  EROFS: "permission-denied",
};

/** Any thrown value as a {@link TransferError}; an unknown one is fatal. */
export function asTransferError(error: unknown): TransferError {
  if (error instanceof TransferError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
  if (typeof code === "string") {
    if (DISK_CODES[code] === "insufficient-space")
      return fatal("insufficient-space", "The destination's disk is full.");
    if (DISK_CODES[code]) return fatal(DISK_CODES[code], "The file could not be opened there.");
    if (/^[a-z][a-z0-9-]{0,63}$/.test(code)) return fatal(code, message);
  }
  return fatal("failed", message);
}
