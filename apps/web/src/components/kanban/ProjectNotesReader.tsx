import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Components } from "react-markdown";
import {
  isWebAddress,
  mailMarkdownComponents,
} from "@/components/agent-mail/mail-markdown-components";
import { MarkdownLink, MessageMarkdown } from "@/components/chat/MessageMarkdown";
import { Button } from "@/components/ui/button";
import { parseLocalFileLinkTarget } from "@/lib/chat/file-url";
import { cn } from "@/lib/utils";
import { NOTES_SCROLLBAR_CLASS, NOTES_TEXT_COLUMN_CLASS } from "./project-notes-layout";
import { notesSections } from "./project-notes-text";

/** With fewer headings than this a list of them helps nobody. */
const MIN_CONTENTS_HEADINGS = 3;

const HEADINGS = "h1, h2, h3, h4, h5, h6";

/**
 * Notes can come from another machine or be written by the coordinator, so they
 * follow the rules for mail: an image is named, never fetched, and only web
 * links open. A file path has no environment to open in here.
 */
const NOTES_MARKDOWN_COMPONENTS: Components = {
  ...mailMarkdownComponents,
  a: ({ href, children }) => {
    if (href && parseLocalFileLinkTarget(href)) {
      return (
        <span>
          {children} <code>{href}</code>
        </span>
      );
    }
    if (!href || !/^https?:\/\/[^/]/i.test(href) || !isWebAddress(href)) {
      return <span>{children}</span>;
    }
    return <MarkdownLink href={href}>{children}</MarkdownLink>;
  },
};

interface Heading {
  level: number;
  text: string;
}

function headingElements(article: HTMLElement): HTMLElement[] {
  // The footnotes heading the parser adds is for screen readers only.
  return Array.from(article.querySelectorAll<HTMLElement>(HEADINGS)).filter(
    (heading) => !heading.classList.contains("sr-only") && heading.textContent?.trim(),
  );
}

/** The notes as formatted Markdown, with a list of their headings where there is room. */
export function ProjectNotesReader({
  text,
  isDraft,
  onEdit,
}: {
  text: string;
  isDraft: boolean;
  onEdit: () => void;
}) {
  const article = useRef<HTMLElement>(null);
  const sections = useMemo(() => notesSections(text), [text]);
  const opening = useMemo(
    () => (sections.length > 1 ? sections.slice(0, 1) : sections),
    [sections],
  );
  // Long notes show their start at once; the rest is parsed without blocking input.
  const shown = useDeferredValue(sections, opening);
  const [headings, setHeadings] = useState<Heading[]>([]);
  useLayoutEffect(() => {
    if (!article.current) return;
    setHeadings(
      headingElements(article.current).map((heading) => ({
        level: Number(heading.tagName.slice(1)),
        text: heading.textContent?.trim() ?? "",
      })),
    );
  }, [shown]);

  const goTo = (index: number) => {
    const heading = article.current && headingElements(article.current)[index];
    if (!heading) return;
    heading.scrollIntoView({ block: "start" });
    // Reading and keyboard scrolling go on from there.
    heading.setAttribute("tabindex", "-1");
    heading.focus({ preventScroll: true });
  };

  const topLevel = Math.min(...headings.map((heading) => heading.level));
  return (
    <div
      role="region"
      aria-label="Project notes"
      data-testid="project-notes-reader"
      // Focusable, so the keyboard can scroll notes that hold no link.
      tabIndex={0}
      className={cn(
        "focus-hairline h-full overflow-y-auto [container-type:size]",
        NOTES_SCROLLBAR_CLASS,
      )}
    >
      <div className="flex justify-center gap-8 px-4 py-6 sm:px-6">
        <article
          ref={article}
          className={cn(
            "min-w-0 flex-1 text-sm [overflow-wrap:anywhere]",
            "[&_:is(h1,h2,h3,h4,h5,h6)]:scroll-mt-4 [&_:is(h1,h2,h3,h4,h5,h6)]:outline-none",
            // Code wraps like the rest: a second scrollbar would need a mouse.
            "[&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]",
            NOTES_TEXT_COLUMN_CLASS,
          )}
        >
          {isDraft && (
            <p className="mb-4 border-b border-divider pb-3 text-xs text-muted-foreground">
              This is your unsaved draft. Agents get the saved notes until you save it.
            </p>
          )}
          {text.trim() ? (
            shown.map((section, index) =>
              section.formatted ? (
                <MessageMarkdown
                  key={index}
                  content={(section.definitions ?? "") + section.text}
                  components={NOTES_MARKDOWN_COMPONENTS}
                  className={index > 0 ? "mt-4" : undefined}
                />
              ) : (
                <div key={index} className="mt-4">
                  <p className="mb-2 text-xs text-muted-foreground">
                    This part is too long to format, so it is shown as written.
                  </p>
                  <pre className="font-mono text-sm leading-relaxed">{section.text}</pre>
                </div>
              ),
            )
          ) : (
            <div className="flex flex-col items-start gap-3 text-muted-foreground">
              <p>{isDraft ? "Your draft is empty." : "There are no notes yet."}</p>
              <Button size="sm" variant="outline" className="max-sm:h-10" onClick={onEdit}>
                Write notes
              </Button>
            </div>
          )}
        </article>
        {headings.length >= MIN_CONTENTS_HEADINGS && (
          <nav
            aria-label="Contents"
            className="sticky top-6 hidden max-h-[calc(100cqh-3rem)] w-52 shrink-0 self-start overflow-y-auto text-xs @4xl:block"
          >
            <p className="px-2 pb-1 font-medium text-foreground">Contents</p>
            <ul>
              {headings.map((heading, index) => (
                <li key={index}>
                  <button
                    type="button"
                    onClick={() => goTo(index)}
                    style={{ paddingLeft: `${0.5 + (heading.level - topLevel) * 0.75}rem` }}
                    className="focus-hairline w-full rounded-md py-1 pr-2 text-left text-muted-foreground [overflow-wrap:anywhere] hover:bg-elevated hover:text-foreground"
                  >
                    {heading.text}
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </div>
    </div>
  );
}
