import { useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, Copy, Maximize2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { copyRichText } from "@/lib/chat/rich-markdown/clipboard";
import { KeyInformationProse } from "./KeyInformationProse";
import { KeyInformationText } from "./KeyInformationText";
import { pipelineErrorSummary } from "./pipeline-error-summary";

/**
 * The pipeline's error in the build header: one short line, with a button
 * that opens the whole error in a dialog. The dialog keeps the error's own
 * line breaks and lists, and splits one long run into paragraphs, so a
 * verification rationale several hundred words long no longer fills the top
 * of the tab.
 */
export function PipelineErrorNotice({
  error,
  title = "Pipeline error",
  taskTitle,
}: {
  /** The error as shown, already passed through `buildErrorLabel`. */
  error: string;
  /** The dialog's heading. */
  title?: string;
  /** The pipeline's task, named under the dialog's heading. */
  taskTitle?: string;
}) {
  const { summary, truncated } = pipelineErrorSummary(error);
  const rowRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);

  useLayoutEffect(() => {
    const row = rowRef.current;
    const text = textRef.current;
    if (!row || !text) return;
    // Compare with the width available without the button, so the button
    // cannot keep itself visible by taking up space after the pane widens.
    const measure = () =>
      setClipped(text.getBoundingClientRect().width > row.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [summary]);

  return (
    <div
      data-testid="build-pipeline-error"
      className="flex shrink-0 items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-sm text-failure"
    >
      <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
      <div ref={rowRef} className="flex min-w-0 flex-1 items-center gap-2">
        <p data-testid="build-pipeline-error-summary" className="flex-1 truncate">
          <span ref={textRef}>{summary}</span>
        </p>
        {(truncated || clipped) && <PipelineErrorDialog {...{ error, title, taskTitle }} />}
      </div>
    </div>
  );
}

function PipelineErrorDialog({
  error,
  title,
  taskTitle,
}: {
  error: string;
  title: string;
  taskTitle?: string;
}) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 shrink-0 px-2 text-xs text-failure hover:text-foreground"
        >
          <Maximize2 className="size-3.5" aria-hidden="true" />
          View full error
        </Button>
      </DialogTrigger>
      <DialogContent
        size="3xl"
        // A long word (a path, the task title) must not widen the grid past the viewport.
        className="grid-cols-[minmax(0,1fr)]"
        data-testid="build-pipeline-error-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center justify-center gap-2 sm:justify-start">
            <AlertCircle className="size-5 shrink-0 text-failure" aria-hidden="true" />
            {title}
          </DialogTitle>
          {taskTitle ? (
            <DialogDescription className="line-clamp-2 break-words">{taskTitle}</DialogDescription>
          ) : (
            <DialogDescription className="sr-only">The pipeline's full error.</DialogDescription>
          )}
        </DialogHeader>
        <div
          data-testid="build-pipeline-error-full"
          className="max-h-[60vh] overflow-y-auto pr-1 select-text"
        >
          <KeyInformationProse
            text={error}
            preserveListContinuations
            className="text-sm leading-6 text-foreground"
            renderText={(value) => <KeyInformationText text={value} />}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => void copyRichText(error, "error")}>
            <Copy aria-hidden="true" />
            Copy error
          </Button>
          <DialogClose asChild>
            <Button type="button">Close</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
