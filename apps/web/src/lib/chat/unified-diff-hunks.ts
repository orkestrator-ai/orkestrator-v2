/**
 * Rows for a provider-rendered unified diff, so an approval card can show it
 * through the same hunk view the change viewer uses (`ChangeHunksView`).
 *
 * This reads a diff the provider already rendered; it computes nothing. A
 * malformed diff still renders: lines outside a hunk header are read by their
 * prefix, and a header that is not a `@@ -a,b +c,d @@` range keeps its text.
 * Rows are bounded, and the result says when it stopped early.
 */
import type {
  ChangeDiffFileBody,
  ChangeDiffHunk,
  ChangeDiffLine,
} from "@orkestrator/protocol/change-resources";

/** Rows one change may render on a card; the counts above it still cover the whole change. */
export const MAX_APPROVAL_DIFF_ROWS = 400;

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const FILE_HEADER =
  /^(?:diff |index |--- |\+\+\+ |new file|deleted file|similarity |rename |old mode|new mode)/;

export function unifiedDiffHunks(
  diff: string,
  maxRows = MAX_APPROVAL_DIFF_ROWS,
): { hunks: ChangeDiffHunk[]; truncated: boolean } {
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const hunks: ChangeDiffHunk[] = [];
  let hunk: ChangeDiffHunk | null = null;
  let oldLine = 1;
  let newLine = 1;
  let rows = 0;
  for (const raw of lines) {
    if (rows >= maxRows) return { hunks, truncated: true };
    if (raw.startsWith("@@")) {
      const match = HUNK_HEADER.exec(raw);
      oldLine = match ? Number(match[1]) : 1;
      newLine = match ? Number(match[3]) : 1;
      hunk = {
        header: raw,
        oldStart: oldLine,
        oldLines: match ? Number(match[2] ?? 1) : 0,
        newStart: newLine,
        newLines: match ? Number(match[4] ?? 1) : 0,
        lines: [],
      };
      hunks.push(hunk);
      rows += 1;
      continue;
    }
    // File headers belong to the change, not to a hunk, until one starts.
    if (!hunk && FILE_HEADER.test(raw)) continue;
    if (!hunk) {
      hunk = { header: "", oldStart: 1, oldLines: 0, newStart: 1, newLines: 0, lines: [] };
      hunks.push(hunk);
    }
    hunk.lines.push(diffLine(raw, oldLine, newLine));
    const last = hunk.lines.at(-1)!;
    if (last.oldLine !== null) oldLine += 1;
    if (last.newLine !== null) newLine += 1;
    rows += 1;
  }
  return { hunks, truncated: false };
}

function diffLine(raw: string, oldLine: number, newLine: number): ChangeDiffLine {
  if (raw.startsWith("+")) return { type: "add", text: raw.slice(1), oldLine: null, newLine };
  if (raw.startsWith("-")) return { type: "remove", text: raw.slice(1), oldLine, newLine: null };
  if (raw.startsWith("\\")) return { type: "no-newline", text: "", oldLine: null, newLine: null };
  return { type: "context", text: raw.startsWith(" ") ? raw.slice(1) : raw, oldLine, newLine };
}

/**
 * Rows for a change sent as whole texts rather than a diff: the old text
 * removed, then the new text added. Honest rather than minimal; the renderer
 * does not compute diffs.
 */
export function replacementHunks(
  oldText: string | undefined,
  newText: string,
  maxRows = MAX_APPROVAL_DIFF_ROWS,
): { hunks: ChangeDiffHunk[]; truncated: boolean } {
  const split = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));
  const removed = oldText === undefined ? [] : split(oldText);
  const added = split(newText);
  const lines: ChangeDiffLine[] = [
    ...removed.map((text, index) => ({
      type: "remove" as const,
      text,
      oldLine: index + 1,
      newLine: null,
    })),
    ...added.map((text, index) => ({
      type: "add" as const,
      text,
      oldLine: null,
      newLine: index + 1,
    })),
  ];
  return {
    hunks: [
      {
        header: `@@ -1,${removed.length} +1,${added.length} @@`,
        oldStart: 1,
        oldLines: removed.length,
        newStart: 1,
        newLines: added.length,
        lines: lines.slice(0, maxRows),
      },
    ],
    truncated: lines.length > maxRows,
  };
}

/** A change as the body `ChangeHunksView` renders. */
export function fileChangeBody(
  path: string,
  rendered: { hunks: ChangeDiffHunk[]; truncated: boolean },
): ChangeDiffFileBody {
  return {
    pathId: path,
    oldPathDisplay: path,
    newPathDisplay: path,
    status: "modified",
    fileKind: "text",
    bodyAvailability: "available",
    reasonKey: null,
    hunks: rendered.hunks,
    truncated: rendered.truncated,
  };
}
