import { useId } from "react";
import { TextPart } from "./NativeMessage.file-parts";

/** Keep plain provider labels literal. Let the transcript parser handle inline
 * code and fences, including their copy, wrap and highlighting controls. */
export function QuestionText({ text, questionId }: { text: string; questionId?: string }) {
  const fallbackId = useId();
  if (!text.includes("`") && !text.includes("~~~"))
    return <span className="whitespace-pre-wrap">{text}</span>;
  return (
    <TextPart
      content={text}
      showCopy={false}
      renderJsonPayload={false}
      expansionKey={`question:${questionId ?? fallbackId}`}
    />
  );
}
