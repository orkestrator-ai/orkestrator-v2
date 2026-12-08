import { sameTranscriptJson } from "@/lib/chat/same-transcript-json";

export function itemKey(item: unknown, index: number): unknown {
  const id = (item as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" ? id : index;
}

/**
 * Each transcript row's search text while find is open, reused until the row
 * changes, so an update re-indexes only the rows it touched. Holds one entry per
 * current row; the rows it drops go with the next pass.
 *
 * The text cache behind `getSearchText` cannot do this alone: it is bounded for
 * the whole window, so a transcript with more text parts than it holds evicts
 * its own entries and re-parses all of its Markdown on every pass. A reparsed
 * row is a new object with the same content, hence the comparison.
 *
 * A row with an artifact part also reads the artifact body cache, which changes
 * without the row changing, so it is read again when `externalRevision` moves.
 */
export class AgentChatSearchIndex<TItem> {
  private entries = new Map<unknown, { item: TItem; text: string }>();
  private getSearchText: ((item: TItem) => string) | null = null;
  private externalRevision = 0;

  texts(
    items: readonly TItem[],
    getSearchText: (item: TItem) => string,
    externalRevision: number,
  ): string[] {
    if (getSearchText !== this.getSearchText) {
      this.entries.clear();
      this.getSearchText = getSearchText;
    }
    const externalChanged = externalRevision !== this.externalRevision;
    this.externalRevision = externalRevision;
    const next = new Map<unknown, { item: TItem; text: string }>();
    const texts = items.map((item, index) => {
      const key = itemKey(item, index);
      const held = this.entries.get(key);
      // Artifact bodies are external projections: publication/withdrawal need not change the row.
      const parts = (item as { parts?: Array<{ type?: string }> } | null)?.parts;
      const externalText = externalChanged && parts?.some((part) => part.type === "artifact");
      const text =
        !externalText && held && (held.item === item || sameTranscriptJson(held.item, item))
          ? held.text
          : getSearchText(item);
      next.set(key, { item, text });
      return text;
    });
    this.entries = next;
    return texts;
  }

  /**
   * Reads the search text of rows from `start` on into the index, ahead of the
   * first query, until `shouldYield` answers true. Returns the index to resume
   * from, or `null` once every row is held. A later `texts()` reuses what this
   * read under the same rule it uses for its own entries (the same row, or one
   * with the same content), so the matches are the same as without it. Rows
   * with an artifact part are left to `texts()`, which tracks the artifact
   * body revision they depend on.
   */
  prepare(
    items: readonly TItem[],
    getSearchText: (item: TItem) => string,
    start: number,
    shouldYield: () => boolean,
  ): number | null {
    if (getSearchText !== this.getSearchText) {
      this.entries.clear();
      this.getSearchText = getSearchText;
    }
    for (let index = start; index < items.length; index += 1) {
      if (index > start && shouldYield()) return index;
      const item = items[index]!;
      const parts = (item as { parts?: Array<{ type?: string }> } | null)?.parts;
      if (parts?.some((part) => part.type === "artifact")) continue;
      const key = itemKey(item, index);
      const held = this.entries.get(key);
      if (held && held.item === item) continue;
      this.entries.set(key, { item, text: getSearchText(item) });
    }
    return null;
  }

  clear(): void {
    this.entries.clear();
    this.getSearchText = null;
  }
}
