import { memo, useId, useMemo } from "react";
import { ChevronRight, CircleAlert, ClipboardList, Copy, Loader2 } from "lucide-react";
import { useIsMessageBeingWritten } from "@/lib/chat/rich-identity";
import { copyRichText } from "@/lib/chat/rich-markdown/clipboard";
import { useFindReveal } from "@/lib/chat/rich-markdown/find-reveal";
import {
  readTestListView,
  testListViewSearchText,
  type TestListSection,
  type TestListView,
} from "@/lib/chat/test-list-view";
import { cn } from "@/lib/utils";
import { useRichViewField } from "@/stores/richContentViewStore";
import { RichSearchMirror } from "./RichMarkdownBlocks.shared";

export interface TestListBlockProps {
  /** Exact fence body as the agent wrote it, also where the render cap cut the message. */
  source: string;
  /** False while the fence is still arriving, or when it was cut off. */
  closed: boolean;
  /** Stable block view identity (`useRichBlockViewKey`). */
  blockKey: string;
  /** The enclosing text changed a moment ago. */
  live?: boolean;
  /** The part of `source` within the render cap, when the cap cut it. */
  shownSource?: string;
}

const ROW = "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs leading-4";

/**
 * The `orkestrator-test-list` block an Address Findings reply or a review
 * preparation ends with, as one closed line that opens into a readable list.
 *
 * The line says that a list was handed over and what it holds. It never says
 * that anything ran: the Test step's own view shows results. The content is
 * untrusted, so it is shown as plain text only and nothing in it links or
 * runs. A list that reads is bounded by the reader's limits, and the text of
 * one that does not by the message's render cap.
 *
 * Every label is chrome that find skips; the entries are the block's
 * searchable text, in a hidden mirror while it is closed.
 */
export const TestListBlock = memo(function TestListBlock({
  source,
  closed,
  blockKey,
  live = false,
  shownSource,
}: TestListBlockProps) {
  const [open, setOpen] = useRichViewField(blockKey, "open", false);
  const { revealed, endReveal } = useFindReveal(blockKey);
  const beingWritten = useIsMessageBeingWritten();
  const view = useMemo(
    () => readTestListView(source, closed, shownSource),
    [source, closed, shownSource],
  );
  const bodyId = useId();
  const writing = !closed && (live || beingWritten);
  const expanded = !writing && (open || revealed);

  const toggle = () => {
    setOpen(!expanded);
    if (revealed) endReveal();
  };

  return (
    <div
      data-rich-block="test-list"
      data-rich-block-key={blockKey}
      className="not-prose my-2 min-w-0 max-w-full"
    >
      {writing ? (
        <div role="status" data-rich-chrome="true" className={cn(ROW, "text-muted-foreground")}>
          <Loader2
            aria-hidden="true"
            className="mt-0.5 size-3 shrink-0 animate-spin motion-reduce:animate-none"
          />
          <ClipboardList aria-hidden="true" className="mt-px size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">Writing the test list…</span>
        </div>
      ) : (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={bodyId}
          data-rich-chrome="true"
          onClick={toggle}
          className={cn(
            ROW,
            "cursor-pointer select-none text-muted-foreground outline-none transition-colors hover:text-foreground focus-hairline",
          )}
        >
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "mt-0.5 size-3 shrink-0 transition-transform motion-reduce:transition-none",
              expanded && "rotate-90",
            )}
          />
          {view.status === "read" ? (
            <ClipboardList aria-hidden="true" className="mt-px size-3.5 shrink-0" />
          ) : (
            <CircleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0 text-failure" />
          )}
          <TestListLine view={view} />
        </button>
      )}
      {expanded ? (
        <div id={bodyId} className="ml-3.5 min-w-0 border-l border-border/40 py-1 pl-3 text-xs">
          {view.status === "read" ? (
            view.sections.map((section) => <Section key={section.title} section={section} />)
          ) : (
            <>
              <p data-rich-chrome="true" className="mb-1.5 text-muted-foreground">
                {view.problem}
                {shownSource === undefined
                  ? null
                  : " This message is longer than the transcript shows, so only the start of the list is below."}
              </p>
              <pre className="m-0 whitespace-pre-wrap rounded-md bg-muted p-2 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]">
                {view.source}
              </pre>
            </>
          )}
          <button
            type="button"
            data-rich-chrome="true"
            onClick={() => void copyRichText(source, "original test list")}
            className="mt-1 inline-flex select-none items-center gap-1.5 rounded px-1 py-1 text-muted-foreground outline-none transition-colors hover:text-foreground focus-hairline"
          >
            <Copy aria-hidden="true" className="size-3" />
            Copy original text
          </button>
        </div>
      ) : (
        <div id={bodyId} hidden>
          <RichSearchMirror
            text={testListViewSearchText(view)}
            // Nothing opens while the list is still arriving.
            revealKey={writing ? undefined : blockKey}
          />
        </div>
      )}
    </div>
  );
});

function TestListLine({ view }: { view: TestListView }) {
  if (view.status === "unreadable") {
    return (
      <span className="min-w-0 flex-1 font-medium text-foreground">
        The test list could not be read
      </span>
    );
  }
  return (
    <span className="line-clamp-3 min-w-0 flex-1 [overflow-wrap:anywhere]">
      <span className="font-medium">Test list handed over</span>: {view.summary}
      {view.noTestsReason ? `. ${view.noTestsReason}` : null}
    </span>
  );
}

function Section({ section }: { section: TestListSection }) {
  const titleId = useId();
  return (
    <div className="mb-2">
      <p
        id={titleId}
        data-rich-chrome="true"
        className="mb-1 select-none font-medium text-muted-foreground"
      >
        {section.title}
      </p>
      <ul aria-labelledby={titleId} className="m-0 list-none space-y-1.5 p-0">
        {section.entries.map((entry, index) => (
          <li key={index} className="min-w-0 leading-5 [overflow-wrap:anywhere]">
            <span
              className={cn(
                "block text-foreground",
                // A command reads as it runs: its line breaks and spaces count.
                entry.code && "whitespace-pre-wrap font-mono",
              )}
            >
              {entry.text}
            </span>
            {"\n"}
            {entry.note ? (
              <>
                <span className="block text-muted-foreground">{entry.note}</span>
                {"\n"}
              </>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
