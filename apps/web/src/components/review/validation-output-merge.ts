import {
  REVIEW_VALIDATION_OUTPUT_MAX_BYTES,
  isReviewValidationOutputAnchor,
  type ReviewValidationOutput,
  type ReviewValidationOutputKnown,
  type ReviewValidationOutputStream,
} from "@orkestrator/protocol/review-workflow";

/**
 * Client half of the validation-output offset contract (step 09).
 *
 * The client holds a bounded tail per stream plus the backend's `anchor` for
 * the end of it, and sends `{ totalBytes, anchor }` back. The backend answers
 * `append` (only the new bytes) while the file merely grew, and an
 * authoritative `tail` after truncation, rotation, a generation reset or a gap
 * larger than the bound. An `append` this client cannot place (it no longer
 * holds the base it describes) is a resync: drop the held output and read an
 * authoritative tail. Identical answers keep the previous object so nothing
 * re-renders.
 */

function decode(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

// Keep raw bytes instead of the wire representation. Each snapshot owns only
// its bounded tail, so a split UTF-8 character can be decoded on the next read.
export type HeldStream = Pick<
  ReviewValidationOutputStream,
  "totalBytes" | "startOffset" | "anchor"
> & {
  bytes: Uint8Array;
};

export type HeldValidationOutput = Pick<ReviewValidationOutput, "resultId" | "status"> & {
  stdout: HeldStream | null;
  stderr: HeldStream | null;
};

type StreamMerge = { stream: HeldStream | null } | { resync: true };

function mergeStream(
  previous: HeldStream | null | undefined,
  next: ReviewValidationOutputStream | null,
  maxBytes: number,
): StreamMerge {
  if (!next) return { stream: null };
  const { totalBytes, startOffset, anchor } = next;
  const append = next.mode === "append";
  if (append && (!previous || previous.totalBytes !== startOffset)) return { resync: true };
  if (anchor !== undefined && !isReviewValidationOutputAnchor(anchor)) return { resync: true };
  if (
    totalBytes - startOffset > maxBytes ||
    next.contentBase64.length > Math.ceil(maxBytes / 3) * 4
  )
    return { resync: true };
  if (append && previous && !next.contentBase64) {
    if (totalBytes !== startOffset) return { resync: true };
    if (previous.anchor === anchor) return { stream: previous };
    if (previous.anchor && anchor) return { resync: true };
    return { stream: { ...previous, anchor } };
  }
  const incoming = decode(next.contentBase64);
  if (startOffset < 0 || startOffset + incoming.length !== totalBytes) return { resync: true };
  let bytes = incoming;
  if (append && previous) {
    // Copy only the suffix that fits. Never retain a view of a larger buffer.
    const keep = Math.min(previous.bytes.length, maxBytes - incoming.length);
    if (keep > 0) {
      bytes = new Uint8Array(keep + incoming.length);
      bytes.set(previous.bytes.subarray(previous.bytes.length - keep));
      bytes.set(incoming, keep);
    }
  } else if (
    previous &&
    previous.totalBytes === totalBytes &&
    previous.startOffset === startOffset &&
    previous.anchor === anchor &&
    incoming.every((byte, index) => previous.bytes[index] === byte)
  ) {
    return { stream: previous };
  }
  return { stream: { bytes, totalBytes, startOffset: totalBytes - bytes.length, anchor } };
}

export type ValidationOutputMerge =
  { output: HeldValidationOutput; resync: false } | { output: null; resync: true };

export function mergeValidationOutput(
  previous: HeldValidationOutput | null,
  next: ReviewValidationOutput,
  maxBytes = REVIEW_VALIDATION_OUTPUT_MAX_BYTES,
): ValidationOutputMerge {
  const base = previous && previous.resultId === next.resultId ? previous : null;
  const stdout = mergeStream(base?.stdout, next.stdout, maxBytes);
  const stderr = mergeStream(base?.stderr, next.stderr, maxBytes);
  if ("resync" in stdout || "resync" in stderr) return { output: null, resync: true };
  if (
    base &&
    base.status === next.status &&
    base.stdout === stdout.stream &&
    base.stderr === stderr.stream
  ) {
    return { output: base, resync: false };
  }
  return {
    output: { ...next, stdout: stdout.stream, stderr: stderr.stream },
    resync: false,
  };
}

/** The position to echo back; empty for an older backend that sends no anchor. */
export function knownValidationOutput(
  output: HeldValidationOutput | null,
): ReviewValidationOutputKnown | undefined {
  if (!output) return undefined;
  const known: ReviewValidationOutputKnown = {};
  for (const name of ["stdout", "stderr"] as const) {
    const stream = output[name];
    if (stream?.anchor) known[name] = { totalBytes: stream.totalBytes, anchor: stream.anchor };
  }
  return known.stdout || known.stderr ? known : undefined;
}
