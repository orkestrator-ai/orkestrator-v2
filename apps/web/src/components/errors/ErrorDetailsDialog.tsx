import { formatErrorContext, useErrorDialogStore } from "@/stores/errorDialogStore";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import { cn } from "@/lib/utils";
import { Copy } from "lucide-react";
import { toast } from "sonner";

export function ErrorDetailsDialog() {
  const error = useErrorDialogStore((state) => state.error);
  const closeError = useErrorDialogStore((state) => state.closeError);
  const context = formatErrorContext(error?.context);

  const handleCopyError = async () => {
    if (!error) return;

    let errorText = error.title;
    if (context) {
      errorText += `\n${context}`;
    }
    errorText += `\n\n${error.message}`;
    if (error.initialPrompt) {
      errorText += `\n\nInitial Prompt:\n${error.initialPrompt}`;
    }
    errorText += `\n\nTimestamp: ${error.timestamp.toISOString()}`;
    try {
      await navigator.clipboard.writeText(errorText);
      toast.success("Error details copied to clipboard");
    } catch {
      toast.error("Failed to copy to clipboard");
    }
  };

  const handleCopyInitialPrompt = async () => {
    if (!error?.initialPrompt) return;

    try {
      await navigator.clipboard.writeText(error.initialPrompt);
      toast.success("Initial prompt copied to clipboard");
    } catch {
      toast.error("Failed to copy to clipboard");
    }
  };

  return (
    <AlertDialog open={error !== null} onOpenChange={(open) => !open && closeError()}>
      <AlertDialogContent
        className={cn("max-h-[85vh] flex flex-col", Z_FULLSCREEN_DIALOG)}
        overlayClassName={Z_FULLSCREEN_DIALOG}
      >
        <AlertDialogHeader className="flex-shrink-0">
          <AlertDialogTitle className="text-failure">{error?.title ?? "Error"}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3">
              {context && <p className="text-sm font-medium text-foreground">{context}</p>}
              <pre className="whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-sm font-mono text-foreground max-h-[30vh] overflow-y-auto">
                {error?.message}
              </pre>
              {error?.initialPrompt && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-medium text-foreground">Initial prompt</p>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2"
                      onClick={handleCopyInitialPrompt}
                    >
                      <Copy className="h-3.5 w-3.5 mr-2" />
                      Copy
                    </Button>
                  </div>
                  <pre className="whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-sm font-mono text-foreground max-h-[20vh] overflow-y-auto">
                    {error.initialPrompt}
                  </pre>
                </div>
              )}
              <p className="text-xs text-muted-foreground">{error?.timestamp.toLocaleString()}</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="outline" onClick={handleCopyError}>
            <Copy className="mr-2 h-4 w-4" />
            Copy
          </Button>
          <AlertDialogAction onClick={closeError}>Close</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
