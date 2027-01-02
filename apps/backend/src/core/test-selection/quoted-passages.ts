/**
 * The text around a sentence a step quoted, which may hold the condition the
 * quote left out. `suite-request.ts` judges it.
 *
 * Shared by the scan (`scanner.ts`), which ships it into the environment and
 * reads the project's instructions, and by the ticket's reader
 * (`ticket-checks.ts`). Self-contained: it uses only its arguments.
 */

/** A paragraph, list item or table row. A list item comes with the line that introduces its list. */
export interface QuotedPassage {
  text: string;
  intro?: string;
}

/**
 * The passages of `source` that hold `quote` word for word, at most ten. A quote
 * that runs over more than one of them comes back as it is. None when the source
 * does not hold it, or when it is too short to tell.
 */
export function passagesOfQuote(quote: string, source: string): QuotedPassage[] {
  /** Formatting is not part of a sentence, and a line may end anywhere in it. */
  const plain = (text: string): string =>
    text
      .replace(/^\s*(?:>|[-*+]|\d+[.)])\s+/gm, "")
      .replace(/[*_`"“”'‘’]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const sentence = plain(quote);
  if (sentence.length < 8 || !plain(source).includes(sentence)) return [];
  const found: QuotedPassage[] = [];
  const isItem = (block: string): boolean => /^\s*(?:[-*+]|\d+[.)])\s/.test(block);
  let intro: string | undefined;
  for (const block of source.split(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+[.)])\s|\s*\||#)|(?<=^#.*)\n/m)) {
    if (!block.trim()) continue;
    if (!isItem(block)) intro = /:[*_\s]*$/.test(block) ? block.trim().slice(-600) : undefined;
    if (!plain(block).includes(sentence) || found.length >= 10) continue;
    const introduced = isItem(block) && intro !== undefined;
    found.push({ text: block.trim().slice(0, 4_000), ...(introduced ? { intro } : {}) });
  }
  return found.length > 0 ? found : [{ text: quote }];
}
