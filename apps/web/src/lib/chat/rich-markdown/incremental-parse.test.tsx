import { describe, expect, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import type { PluggableList } from "unified";
import { IncrementalMarkdownCache, lastSafeBoundary, remarkParseRange } from "./incremental-parse";
import { blockMarkdownPlugins, markdownUrlTransform } from "./markdown-plugins";

function blocksOf(fragment: ReactElement): ReactNode[] {
  const { children } = fragment.props as { children?: ReactNode };
  if (children === undefined) return [];
  return Array.isArray(children) ? (children as ReactNode[]) : [children];
}

function renderIncremental(
  cache: IncrementalMarkdownCache,
  source: string,
  plugins: PluggableList,
): ReactNode[] {
  return cache.render(source, (range) =>
    blocksOf(
      Markdown({
        children: source,
        remarkPlugins: [[remarkParseRange, range], ...plugins],
        urlTransform: markdownUrlTransform,
      }),
    ),
  );
}

function renderFull(source: string, plugins: PluggableList): ReactNode[] {
  return blocksOf(
    Markdown({ children: source, remarkPlugins: plugins, urlTransform: markdownUrlTransform }),
  );
}

const html = (nodes: ReactNode[]) => renderToStaticMarkup(<>{nodes}</>);
const keys = (nodes: ReactNode[]) => nodes.map((node) => (isValidElement(node) ? node.key : node));

/** Every element's key and type, at every depth: what React reconciles against. */
function keyTree(node: ReactNode): unknown {
  if (Array.isArray(node)) return node.map(keyTree);
  if (!isValidElement(node)) return node;
  const { children } = node.props as { children?: ReactNode };
  return {
    key: node.key,
    type: typeof node.type === "string" ? node.type : (node.type as { name?: string }).name,
    children: children === undefined ? null : keyTree(children),
  };
}

const FIXTURES: Record<string, string> = {
  prose: [
    "The reducer **mutates** state in `applyPatch`.",
    "",
    "A second paragraph with a [link](https://example.com/a) and *emphasis*.",
    "",
    "Third paragraph",
    "continues on a second line.",
    "",
    "Done.",
    "",
  ].join("\n"),
  headings:
    "# Title\n\nIntro text.\n\nSetext heading\n===\n\nBody.\n\n## Next\n\n---\n\nAfter the break.\n",
  lists: [
    "- first",
    "- second",
    "",
    "- loose third",
    "",
    "  continued inside the third item",
    "",
    "1. one",
    "2. two",
    "",
    "3. three",
    "",
    "Paragraph after the lists.",
    "",
    "* star list",
    "  * nested",
    "",
    "End.",
    "",
  ].join("\n"),
  fences: [
    "Before the code.",
    "",
    "```ts",
    "const a = 1;",
    "",
    "const b = 2;",
    "```",
    "",
    "Between fences.",
    "",
    "~~~~",
    "tilde fence with ``` inside",
    "",
    "~~~~",
    "",
    "- item",
    "",
    "  ```",
    "  fenced inside the item",
    "  ```",
    "",
    "After.",
    "",
    "```",
    "an unclosed fence that keeps streaming",
    "",
    "more",
  ].join("\n"),
  quotes: "> quoted\n> lines\n\n> another quote\n\nplain\n\n>lazy\ncontinuation\n\nEnd.\n",
  tables: "| a | b |\n| - | - |\n| 1 | 2 |\n\nx | y\n--|--\n3 | 4\n\nAfter the table.\n",
  indented:
    "Paragraph.\n\n    indented code\n\n    more code\n\nBack to prose.\n\n\tTabbed code\n\nEnd.\n",
  breaks: "Line one\nLine two\n\nLine three  \nLine four\n\n**bold\nacross lines**\n\nEnd.\n",
  definitions:
    "See [the docs][docs].\n\nMore text.\n\n[docs]: https://example.com/docs\n\nAfter.\n",
  quotedDefinitionsAfter:
    "Intro.\n\nAnother paragraph.\n\n> [x]: https://example.com\n\nSee [x].\n\nEnd.\n",
  quotedDefinitionsBefore: "See [x].\n\nMore.\n\n> > [x]: https://example.com\n\nEnd.\n",
  listDefinitionsAfter: "Intro.\n\nMore.\n\n- [x]: https://example.com\n\nSee [x].\n\nEnd.\n",
  listDefinitionsBefore: "See [x].\n\nMore.\n\n1. item\n\n   [x]: https://example.com\n\nEnd.\n",
  footnotes: "A claim.[^1]\n\nMore.\n\n[^1]: The source.\n\nAfter.\n",
  tightList: [
    "Intro:",
    "- step 1 of 6",
    "- step 2 of 6",
    "- **step** 3 with a [link](https://example.com/3)",
    "- step 4 with `code`",
    "- step 5",
    "- step 6",
    "",
    "After.",
    "",
  ].join("\n"),
  orderedTight: "1. one\n2. two\n3. three\n4. four\n\nDone.\n\n1) a\n2) b\n3) c\n",
  orderedStart: "Para.\n\n3. three\n4. four\n5. five\n",
  taskList: "- plain\n- [ ] todo\n- [x] done\n- plain again\n- [ ] last\n",
  mixedMarkers: "- a\n- b\n* c\n* d\n+ e\n+ f\n1. g\n2. h\n1) i\n2) j\n- k\n",
  listTurnsLoose: "- a\n- b\n- c\n\n- d\n- e\n\nAfter.\n\n- f\n- g\n- h\n",
  itemContinuesAfterBlank: "- a\n- b\n- c\n\n  more of c\n- d\n- e\n",
  nestedTight: "- a\n  - a1\n  - a2\n- b\n  1. b1\n  2. b2\n- c\n- d\n",
  itemCode:
    "- a\n- b\n  ```\n  code\n\n  - not an item\n  ```\n- c\n- d\n- ```\n  open\n- e\n- f\n",
  lazyLines: "- a\n- b\nlazy\n- c\n- d\n\nAfter.\n",
  emptyItems: "- a\n-\n- c\n- d\n-  \n- f\n",
  thematicBreaks: "- a\n- b\n- - -\n- c\n- d\n* * *\n- e\n",
  orderedInterrupt: "Intro\n2. a\n3. b\n4. c\n\nIntro\n1. a\n2. b\n3. c\n",
  quoteThenList: "> q\n- a\n- b\n- c\n\n# Heading\n- x\n- y\n- z\n",
  pipesInItems: "- a | b\n- - | -\n- c\n- d | e\n- f\n",
  codePipesInItems: "- `a | b`\n- ``c ` | d``\n- `e | f`\n- `g | h`\n",
  codePipesInTable: "- `a | b`\n  --|--\n  c|d\n- x\n- y\n- z\n",
  headingItems: "- # h\n- b\n- c\n- ## d\n",
  setextAfterList: "- a\n- b\n- c\n===\n- d\n- e\n---\n",
  // The text scan cannot see that these lists are loose; the parse-tree check refuses the join.
  lazyThenLoose: "- a\n- b\nlazy\n\n- c\n- d\n",
  tableThenList: "| a |\n| - |\n- x\n- y\n- z\n",
  html: "Intro.\n\n<details>\n<summary>More</summary>\n\nHidden **text**.\n\n</details>\n\nAfter.\n",
  crlf: "One.\r\n\r\nTwo.\r\n\r\nThree.\r\n",
};

for (const [name, fixture] of Object.entries(FIXTURES)) {
  describe(`incremental render equals a full render: ${name}`, () => {
    for (const rich of [false, true]) {
      test(`every streamed prefix (rich: ${rich})`, () => {
        const plugins = blockMarkdownPlugins({ rich, enableBreaks: true, clipped: false });
        const cache = new IncrementalMarkdownCache();
        for (let length = 0; length <= fixture.length; length += 1) {
          const prefix = fixture.slice(0, length);
          const full = renderFull(prefix, plugins);
          const reused = renderIncremental(cache, prefix, plugins);
          if (html(reused) !== html(full)) throw new Error(`html differs at length ${length}`);
          // The same keys are what let the final render update these in place.
          expect(keys(reused)).toEqual(keys(full));
          expect(keyTree(reused)).toEqual(keyTree(full));
        }
        // Not vacuous: where nothing disables reuse, the prefix was reused.
        // (A definition disables it only once it has streamed in.)
        const disabled = ["footnotes", "html", "crlf"].includes(name);
        if (disabled) expect(cache.reused).toBe(0);
        else expect(cache.reused).toBeGreaterThan(0);
        // The text scan predicts every join's checks, except where a fixture says otherwise.
        if (name === "lazyThenLoose") expect(cache.abandonedJoins).toBe(1);
        else expect(cache.abandonedJoins).toBe(0);
      });
    }
  });
}

describe("incremental render reuse", () => {
  const plugins = blockMarkdownPlugins({ rich: true, enableBreaks: true, clipped: false });

  test("a long streamed answer renders each completed segment once", () => {
    const paragraphs = Array.from(
      { length: 200 },
      (_, index) => `Paragraph ${index} explains one more step of the change in some detail.`,
    );
    const document = paragraphs.join("\n\n") + "\n";
    const cache = new IncrementalMarkdownCache();
    let streamed = 0;
    for (let length = 1; length <= document.length; length += 40) {
      renderIncremental(cache, document.slice(0, length), plugins);
      streamed += length;
    }
    // A full render of every update would read `streamed` characters.
    expect(cache.reused).toBeGreaterThan(0);
    expect(cache.renderedCharacters).toBeLessThan(streamed / 20);
  });

  test("a long tight list renders each completed item once", () => {
    const items = Array.from({ length: 400 }, (_, index) => `- step ${index + 1} of 400`);
    const document = items.join("\n") + "\n";
    const cache = new IncrementalMarkdownCache();
    let streamed = 0;
    for (let length = 1; length <= document.length; length += 40) {
      renderIncremental(cache, document.slice(0, length), plugins);
      streamed += length;
    }
    expect(cache.reused).toBeGreaterThan(0);
    expect(cache.abandonedJoins).toBe(0);
    expect(cache.renderedCharacters).toBeLessThan(streamed / 20);
    const final = renderIncremental(cache, document, plugins);
    expect(html(final)).toBe(html(renderFull(document, plugins)));
    expect(keyTree(final)).toEqual(keyTree(renderFull(document, plugins)));
  });

  test.each([
    { name: "a separate list after a failed join", opening: FIXTURES.lazyThenLoose!, suffix: "" },
    { name: "a list of inline-code pipes", opening: "", suffix: " with `a | b`" },
  ])("appends parse only the tail of $name", ({ opening, suffix }) => {
    const cache = new IncrementalMarkdownCache();
    if (opening) {
      renderIncremental(cache, opening, plugins);
      expect(cache.abandonedJoins).toBe(1);
    }
    const items = Array.from({ length: 404 }, (_, index) => `- step ${index + 1}${suffix}\n`);
    let document = (opening ? `${opening}\nNext list.\n\n` : "") + items.slice(0, 400).join("");
    renderIncremental(cache, document, plugins);

    for (const item of items.slice(400)) {
      const before = cache.renderedCharacters;
      document += item;
      const incremental = renderIncremental(cache, document, plugins);
      const full = renderFull(document, plugins);
      expect(cache.renderedCharacters - before).toBeLessThanOrEqual(2 * item.length);
      expect(html(incremental)).toBe(html(full));
      expect(keyTree(incremental)).toEqual(keyTree(full));
    }
    expect(cache.abandonedJoins).toBe(opening ? 1 : 0);
  });

  test("a completed list item keeps the same element while the list grows", () => {
    const cache = new IncrementalMarkdownCache();
    const first = renderIncremental(cache, "- one\n- two\n- three\n- fo", plugins);
    const second = renderIncremental(cache, "- one\n- two\n- three\n- four", plugins);
    const items = (nodes: ReactNode[]) =>
      ((nodes[0] as ReactElement<{ children: ReactNode[] }>).props.children as ReactNode[]).filter(
        isValidElement,
      );
    // "three" is the last complete line, so it is still the tail's first item.
    expect(items(second)[0]).toBe(items(first)[0]);
    expect(items(second)[1]).toBe(items(first)[1]);
    expect(items(second)[2]).not.toBe(items(first)[2]);
    expect(items(second)).toHaveLength(4);
  });

  test("a list that becomes loose stops offering item boundaries", () => {
    expect(lastSafeBoundary("- a\n- b\n- c\n")).toBe("- a\n- b\n".length);
    expect(lastSafeBoundary("- a\n- b\n- c\n\n")).toBe("- a\n- b\n".length);
    expect(lastSafeBoundary("- a\n- b\n- c\n\n-")).toBe(0);
    expect(lastSafeBoundary("- a\n- b\n- c\n\n  more")).toBe(0);
    expect(lastSafeBoundary("- a\n- b\n- c\n\nAfter")).toBe("- a\n- b\n".length);
    expect(lastSafeBoundary("- a\n- b\n- c\n", { items: false })).toBe(0);
    // A different marker starts a new list; an ordered item other than 1 cannot interrupt.
    expect(lastSafeBoundary("- a\n* b\n")).toBe(0);
    expect(lastSafeBoundary("Intro\n2. a\n3. b\n")).toBe(0);
    expect(lastSafeBoundary("Intro\n1. a\n2. b\n")).toBe("Intro\n1. a\n".length);
  });

  test("a join that does not hold re-renders without item boundaries", () => {
    const cache = new IncrementalMarkdownCache();
    // The ranges render with no parse record, so no join can be checked.
    const render = (source: string) =>
      cache.render(source, (range) =>
        blocksOf(
          Markdown({
            children: source.slice(range.start, range.end),
            remarkPlugins: plugins,
            urlTransform: markdownUrlTransform,
          }),
        ),
      );
    const text = "- a\n- b\n- c\n- d";
    expect(html(render(text))).toBe(html(renderFull(text, plugins)));
    expect(cache.abandonedJoins).toBe(1);
    expect(html(render(`${text}\n- e`))).toBe(html(renderFull(`${text}\n- e`, plugins)));
    expect(cache.abandonedJoins).toBe(1);
    cache.reset();
    expect(html(render(text))).toBe(html(renderFull(text, plugins)));
    expect(cache.abandonedJoins).toBe(2);
  });

  test.each([
    { name: "list marker mismatch", head: "- a\n  ```\n* b\n  ```\n", lastType: "list" },
    { name: "non-list head", head: "- a\n  ```\n  code\n```\n- b\n", lastType: "code" },
  ])("the join falls back for a $name", ({ head, lastType }) => {
    const document = `${head}- c\n`;
    expect(lastSafeBoundary(document)).toBe(head.length);
    const cache = new IncrementalMarkdownCache();
    const nodes = cache.render(document, (range) => {
      const rendered = blocksOf(
        Markdown({ children: document, remarkPlugins: [[remarkParseRange, range], ...plugins] }),
      );
      if (range.end === head.length) {
        expect(range.parsed?.last).toMatchObject(
          lastType === "list"
            ? { type: "list", ordered: false, loose: false, start: head.indexOf("* b") }
            : { type: "code" },
        );
      }
      return rendered;
    });
    expect(cache.abandonedJoins).toBe(1);
    const full = renderFull(document, plugins);
    expect(html(nodes)).toBe(html(full));
    expect(keyTree(nodes)).toEqual(keyTree(full));
  });

  test("a finished block keeps the same element while text arrives after it", () => {
    const cache = new IncrementalMarkdownCache();
    const first = renderIncremental(cache, "First.\n\nSecond.\n\nThird.\n\nFo", plugins);
    const second = renderIncremental(cache, "First.\n\nSecond.\n\nThird.\n\nFour", plugins);
    expect(second[0]).toBe(first[0]);
    expect(second[2]).toBe(first[2]);
    // The block still arriving is rendered again.
    expect(second.at(-1)).not.toBe(first.at(-1));
  });

  test("a code block's id holds its offset in the whole document", () => {
    const text = "Intro.\n\nMore.\n\n```ts\nconst a = 1;\n```\n\nAfter.\n\nTail";
    const cache = new IncrementalMarkdownCache();
    const markup = html(renderIncremental(cache, text, plugins));
    expect(markup).toContain(`code:${text.indexOf("```")}`);
    expect(markup).toBe(html(renderFull(text, plugins)));
  });

  test("text that no longer extends the cached prefix resets it", () => {
    const cache = new IncrementalMarkdownCache();
    renderIncremental(cache, "First.\n\nSecond.\n\nThird", plugins);
    const replaced = "Other.\n\nSecond.\n\nThird";
    expect(html(renderIncremental(cache, replaced, plugins))).toBe(
      html(renderFull(replaced, plugins)),
    );
  });

  test("a construct with document-wide meaning arriving later re-renders what came before", () => {
    const cache = new IncrementalMarkdownCache();
    const opening = "See [the docs][docs].\n\nMore text.\n\nEven more";
    renderIncremental(cache, opening, plugins);
    const complete = `${opening}.\n\n[docs]: https://example.com/docs\n`;
    const markup = html(renderIncremental(cache, complete, plugins));
    expect(markup).toContain('href="https://example.com/docs"');
    expect(markup).toBe(html(renderFull(complete, plugins)));
  });

  test("boundaries are never inside a fence, an indented block, a list or a quote", () => {
    expect(lastSafeBoundary("a\n\n```\nx\n\ny\n")).toBe(0 + "a\n\n".length);
    expect(lastSafeBoundary("- a\n\n- b\n")).toBe(0);
    expect(lastSafeBoundary("- a\n- b\n\n- c\n")).toBe(0);
    expect(lastSafeBoundary("- a\n\n  b\n")).toBe(0);
    expect(lastSafeBoundary("> a\n\n> b\n")).toBe(0);
    expect(lastSafeBoundary("a\n\n    code\n")).toBe(0);
    expect(lastSafeBoundary("a\n\nb\n\nc")).toBe("a\n\n".length);
    for (const definition of ["[x]:", "> [x]:", "> > [x]:", "- [x]:", "1. [x]:", "   [x]:"]) {
      expect(lastSafeBoundary(`Intro.\n\nMore.\n\n${definition} https://e.com\n\nSee [x].\n`)).toBe(
        0,
      );
    }
  });
});
