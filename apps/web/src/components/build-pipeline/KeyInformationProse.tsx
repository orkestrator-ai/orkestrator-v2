import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { keyInformationBlocks } from "./key-information-blocks";

/**
 * A Key information prose section laid out as paragraphs and lists
 * ({@link keyInformationBlocks}). `renderText` draws each run of text; the
 * panel and the tab both pass `KeyInformationText`, which renders the run's
 * inline Markdown (code, bold, italic) and highlights file paths.
 */
export function KeyInformationProse({
  text,
  className,
  renderText = (value) => value,
  preserveListContinuations = false,
  ...rest
}: {
  /** Find's search-root marker, when the prose is searchable. */
  "data-agent-chat-search-content"?: string;
  text: string;
  /** Classes for the wrapper: text size, colour, width. */
  className?: string;
  renderText?: (value: string) => ReactNode;
  preserveListContinuations?: boolean;
}) {
  return (
    <div {...rest} className={cn("flex flex-col gap-2.5", className)}>
      {keyInformationBlocks(text, { preserveListContinuations }).map((block, index) => {
        if (block.kind === "paragraph") {
          return (
            <p key={index} className="break-words whitespace-pre-wrap">
              {renderText(block.text)}
            </p>
          );
        }
        const List = block.ordered ? "ol" : "ul";
        return (
          <List
            key={index}
            className={cn("flex flex-col gap-1 pl-5", block.ordered ? "list-decimal" : "list-disc")}
          >
            {block.items.map((item, itemIndex) => (
              <li
                key={itemIndex}
                value={block.ordered ? block.values[itemIndex] : undefined}
                className={cn(
                  "break-words pl-0.5",
                  preserveListContinuations && "whitespace-pre-wrap",
                )}
              >
                {renderText(item)}
              </li>
            ))}
          </List>
        );
      })}
    </div>
  );
}
