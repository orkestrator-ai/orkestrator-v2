/**
 * Settled markdown is parsed once per source and configuration (efficiency
 * plan item 2004, U-8): a row scrolled out of the virtual window unmounts, and
 * scrolling back must not run remark again.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, screen } from "@testing-library/react";
import { renderInAppCommandScope as render } from "@/test/render-in-node-scope";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import type { PluggableList } from "unified";
import { ParsedMarkdownCache, parsedMarkdownCache } from "@/lib/chat/rich-render-cache";
import { clearProtectedRichContent } from "@/lib/chat/rich-content-reset";
import { MessageMarkdown } from "./MessageMarkdown";

/** Counts parses: unified runs a plugin's attacher once per processor, one per parse. */
let parses = 0;
function remarkCountParses() {
  parses += 1;
}
const COUNTING_PLUGINS: PluggableList = [remarkCountParses];

beforeEach(() => {
  parses = 0;
  parsedMarkdownCache.clear();
});

afterEach(cleanup);

describe("MessageMarkdown parse cache", () => {
  test("a settled block scrolled out and back is not parsed again", () => {
    const content = "A **settled** block with a [link](https://example.com).";
    const first = render(<MessageMarkdown content={content} remarkPlugins={COUNTING_PLUGINS} />);
    expect(screen.getByText("settled")).toBeTruthy();
    expect(parses).toBe(1);
    first.unmount();

    render(<MessageMarkdown content={content} remarkPlugins={COUNTING_PLUGINS} />);
    expect(screen.getByText("settled")).toBeTruthy();
    expect(parses).toBe(1);
  });

  test("other text, or the same text with other options, is parsed", () => {
    render(<MessageMarkdown content="One" remarkPlugins={COUNTING_PLUGINS} />);
    render(<MessageMarkdown content="Two" remarkPlugins={COUNTING_PLUGINS} />);
    expect(parses).toBe(2);
    const misses = parsedMarkdownCache.counters.misses;
    render(<MessageMarkdown content="One" />);
    expect(parsedMarkdownCache.counters.misses).toBe(misses + 1);
  });

  test("a streaming block is not cached until it settles", () => {
    const view = render(
      <MessageMarkdown content="Streaming text" live remarkPlugins={COUNTING_PLUGINS} />,
    );
    expect(parsedMarkdownCache.stats().entries).toBe(0);
    view.rerender(<MessageMarkdown content="Streaming text" remarkPlugins={COUNTING_PLUGINS} />);
    expect(parsedMarkdownCache.stats().entries).toBe(1);
  });

  test("clearing protected content drops parsed text", () => {
    render(<MessageMarkdown content="Protected text" />);
    expect(parsedMarkdownCache.stats().entries).toBe(1);
    clearProtectedRichContent("logout");
    expect(parsedMarkdownCache.stats()).toEqual({ entries: 0, bytes: 0 });
  });
});

describe("ParsedMarkdownCache bounds", () => {
  const OPTIONS = {};

  test("evicts the least recently used entry at its count bound", () => {
    const cache = new ParsedMarkdownCache({ maxEntries: 2, maxBytes: 1_000_000 });
    const a = cache.key("a", OPTIONS);
    const b = cache.key("b", OPTIONS);
    const c = cache.key("c", OPTIONS);
    cache.set(a, "A", 10);
    cache.set(b, "B", 10);
    expect(cache.get(a)).toBe("A");
    cache.set(c, "C", 10);
    expect(cache.stats()).toEqual({ entries: 2, bytes: 20 });
    expect(cache.get(b)).toBeUndefined();
    expect(cache.get(a)).toBe("A");
    expect(cache.get(c)).toBe("C");
    expect(cache.counters.evicted).toBe(1);
  });

  test("evicts at its byte bound, and never stores an oversized entry", () => {
    const cache = new ParsedMarkdownCache({ maxEntries: 100, maxBytes: 100 });
    cache.set(cache.key("a", OPTIONS), "A", 20);
    cache.set(cache.key("b", OPTIONS), "B", 20);
    cache.set(cache.key("c", OPTIONS), "C", 20);
    cache.set(cache.key("d", OPTIONS), "D", 20);
    cache.set(cache.key("e", OPTIONS), "E", 25);
    expect(cache.stats().bytes).toBeLessThanOrEqual(100);
    expect(cache.get(cache.key("a", OPTIONS))).toBeUndefined();
    expect(cache.get(cache.key("e", OPTIONS))).toBe("E");

    cache.set(cache.key("huge", OPTIONS), "H", 26);
    expect(cache.counters.oversized).toBe(1);
    expect(cache.get(cache.key("huge", OPTIONS))).toBeUndefined();
  });

  test("dense parsed elements reach the byte bound before equal-length plain text", () => {
    const limits = { maxEntries: 256, maxBytes: 512 * 1024 };
    const denseCache = new ParsedMarkdownCache(limits);
    const plainCache = new ParsedMarkdownCache(limits);
    const plugins = [remarkGfm, remarkBreaks];
    for (let index = 0; index < 12; index++) {
      const dense = `${index} ${"*a* ".repeat(220)}`;
      const plain = dense.replaceAll("*", "x");
      for (const [source, cache] of [
        [dense, denseCache],
        [plain, plainCache],
      ] as const) {
        cache.storeParse(
          cache.key(source, plugins),
          source,
          Markdown({ children: source, remarkPlugins: plugins }),
        );
      }
    }
    expect(denseCache.counters.evicted).toBeGreaterThan(0);
    expect(denseCache.counters.oversized).toBe(0);
    expect(denseCache.stats().entries).toBeLessThan(10);
    expect(plainCache.stats().entries).toBe(12);
  });

  test("options are compared by identity", () => {
    const cache = new ParsedMarkdownCache();
    expect(cache.key("x", OPTIONS)).toBe(cache.key("x", OPTIONS));
    expect(cache.key("x", OPTIONS)).not.toBe(cache.key("x", {}));
  });
});
