import { useId } from "react";
import { useRichBlockViewKey } from "@/lib/chat/rich-identity";
import {
  parseQuestionText,
  type QuestionTextBlock,
  type QuestionTextFence,
} from "@/lib/chat/question-text";
import { CodeBlock } from "./rich/CodeBlock";

/**
 * Question text from a provider. Only code is formatted: inline code spans
 * and fenced blocks (with the transcript's copy, wrap and highlighting
 * controls). Everything else stays literal, Markdown syntax included, so a
 * question can never load an image, follow a link, or read a local file just
 * by being shown. It adds no find root of its own: the card around it is
 * searched as one row, as plain titles always were.
 */
export function QuestionText({ text, questionId }: { text: string; questionId?: string }) {
  const fallbackId = useId();
  const blocks = parseQuestionText(text);
  if (blocks.length === 1 && blocks[0]!.kind === "text") {
    return <InlineQuestionText block={blocks[0]!} />;
  }
  const partId = `question:${questionId ?? fallbackId}`;
  return (
    <div className="space-y-2" data-question-text="true">
      {blocks.map((block, index) =>
        block.kind === "fence" ? (
          <QuestionFence key={index} fence={block} partId={partId} blockId={`fence:${index}`} />
        ) : (
          <p key={index} className="m-0">
            <InlineQuestionText block={block} />
          </p>
        ),
      )}
    </div>
  );
}

function InlineQuestionText({ block }: { block: Extract<QuestionTextBlock, { kind: "text" }> }) {
  return (
    <span className="whitespace-pre-wrap">
      {block.spans.map((span, index) =>
        span.kind === "code" ? (
          <code
            key={index}
            className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em] font-normal"
          >
            {span.text}
          </code>
        ) : (
          span.text
        ),
      )}
    </span>
  );
}

function QuestionFence({
  fence,
  partId,
  blockId,
}: {
  fence: QuestionTextFence;
  partId: string;
  blockId: string;
}) {
  const blockKey = useRichBlockViewKey(partId, blockId);
  return (
    <div className="font-normal">
      <CodeBlock
        source={fence.source}
        language={fence.info.language}
        title={fence.info.title}
        fileHint={fence.info.fileHint}
        closed={fence.closed}
        blockKey={blockKey}
      />
    </div>
  );
}
