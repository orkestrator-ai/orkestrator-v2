/**
 * The Files panel's combined poll (`get_files_panel_snapshot`, network-bytes
 * 2014): one request a tick for the All files tab's tree, its git status and
 * every grafted directory, answered `unchanged` when none of them moved.
 *
 * Both sides compute two digests with the same functions:
 *
 * - the view digest names what the panel shows (its expanded directories and
 *   the directories it reads separately), so a tick sends the digest and the
 *   lists only when the backend does not know them;
 * - the known digest names what the panel holds: the tree's, the status's and
 *   each directory's own digest (the server's SHA-256 digests, as the separate
 *   reads return them). The client computes it from what its store holds, so
 *   an answer can never be "unchanged" for something it does not hold.
 *
 * The hash is a 128-bit non-cryptographic one (cyrb128) because the browser
 * has no synchronous SHA-256; its inputs are the server's SHA-256 digests and
 * paths, and a collision would only cost one stale tick.
 *
 * Browser-safe.
 */

/** At most this many directories a poll reads besides the tree. */
export const MAX_FILES_PANEL_DIRECTORIES = 1_000;

/** cyrb128 over the UTF-16 code units of `text`, as 32 hexadecimal characters. */
export function filesPanelHash(text: string): string {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let index = 0; index < text.length; index += 1) {
    const k = text.charCodeAt(index);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1, h2, h3, h4].map((part) => (part >>> 0).toString(16).padStart(8, "0")).join("");
}

/** The digest of a panel view: its expanded directories and the directories it reads. */
export function filesPanelViewDigest(
  expandedPaths: readonly string[],
  directories: readonly string[],
): string {
  return filesPanelHash(JSON.stringify(["v1", expandedPaths, directories]));
}

/**
 * The digest of what a panel holds for a view: the tree's, the status's and
 * each of the view's directories' digests, in the view's order. A part the
 * panel does not hold is `undefined`, which no server digest equals.
 */
export function filesPanelKnownDigest(parts: {
  viewDigest: string;
  tree: string | undefined;
  status: string | undefined;
  directories: ReadonlyArray<string | undefined>;
}): string {
  return filesPanelHash(
    JSON.stringify([
      "k1",
      parts.viewDigest,
      parts.tree ?? null,
      parts.status ?? null,
      parts.directories.map((digest) => digest ?? null),
    ]),
  );
}
