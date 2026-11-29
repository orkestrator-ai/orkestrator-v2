import { useState } from "react";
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
  const [open, setOpen] = useState(false);
  const { summary, truncated } = pipelineErrorSummary(error);

  return (
    <div
      data-testid="build-pipeline-error"
      className="flex shrink-0 items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-sm text-failure"
    >
      <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
      <p data-testid="build-pipeline-error-summary" className="min-w-0 flex-1 break-words">
        {summary}
      </p>
      {truncated && (
        <Dialog open={open} onOpenChange={setOpen}>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 shrink-0 px-2 text-xs text-failure hover:text-foreground"
            onClick={() => setOpen(true)}
          >
            <Maximize2 className="size-3.5" aria-hidden="true" />
            View full error
          </Button>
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
                <DialogDescription className="line-clamp-2 break-words">
                  {taskTitle}
                </DialogDescription>
              ) : (
                <DialogDescription className="sr-only">
                  The pipeline's full error.
                </DialogDescription>
              )}
            </DialogHeader>
            <div
              data-testid="build-pipeline-error-full"
              className="max-h-[60vh] overflow-y-auto pr-1 select-text"
            >
              <KeyInformationProse
                text={error}
                className="text-sm leading-6 text-foreground"
                renderText={(value) => <KeyInformationText text={value} />}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => void copyRichText(error, "error")}
              >
                <Copy aria-hidden="true" />
                Copy error
              </Button>
              <DialogClose asChild>
                <Button type="button">Close</Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
