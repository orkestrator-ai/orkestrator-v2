/**
 * Keep only a digest of the error and assertion details. Source excerpts,
 * stack locations and timings vary between checkouts. The same function is
 * embedded in the environment-side failure classifier.
 */
export function bunFailureFingerprint(
  lines: string[],
  hash: (text: string) => string,
  grouped = false,
) {
  const start = lines.findIndex((line) => /^error: \S/.test(line));
  if (start < 0) return undefined;
  let end = lines.length;
  // Bun appends a blank line and an annotation for this error immediately
  // before its result in grouped output. Command-shaped text elsewhere is
  // part of the diagnostic.
  if (grouped && lines.at(-2) === "") {
    const annotation = lines.at(-1)?.replace(/^::error (?:file=.+?,line=\d+,col=\d+,)?title=/, "");
    if (annotation !== lines.at(-1) && annotation?.startsWith(`${lines[start]}::`)) end -= 2;
  }
  const block = lines.slice(start, end);
  if (block.length > 128 || block.some((line) => line.length > 8_192)) return undefined;
  const isStack = (line: string) => /^\s+at\s/.test(line);
  const stack = block.findIndex(isStack);
  // An error printed inside another one (a cause, or an error as the received
  // value) says what went wrong only below the first stack, so all of it counts.
  const nested = block.slice(1).some((line) => /^error: \S/.test(line));
  // Its source excerpt carries line numbers, and a caret placed after them, which
  // move with every line the branch adds above.
  const kept = nested
    ? block
        .filter((line) => !isStack(line))
        .map((line) => line.replace(/^([A-Z]\w*: )?\s*\d+ \|/, "$1|").replace(/^\s+\^\s*$/, "^"))
    : stack < 0
      ? block
      : block.slice(0, stack);
  const diagnostic = kept.join("\n").trimEnd();
  // An assertion heading alone does not distinguish two different failures of
  // the same assertion. The details must include both sides or a diff. A matcher
  // without an argument has its other side in its name.
  const oneSided =
    /^error: expect\([^\n]*\)(?:\.not)?\.toBe(?:Undefined|Null|Defined|Truthy|Falsy|NaN)\(\)\n/;
  if (
    diagnostic.startsWith("error: expect(") &&
    !(oneSided.test(diagnostic) && /\nReceived: \S/.test(diagnostic)) &&
    !(/\nExpected[^\n]*:/.test(diagnostic) && /\nReceived[^\n]*:/.test(diagnostic)) &&
    !(/\n-\s/.test(diagnostic) && /\n\+\s/.test(diagnostic))
  )
    return undefined;
  return hash(diagnostic);
}
