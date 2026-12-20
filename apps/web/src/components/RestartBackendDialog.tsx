import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export function RestartBackendDialog({
  name,
  machine,
  target,
  disabled,
  onCancel,
  onConfirm,
}: {
  name: string;
  machine?: string;
  target: "local" | "container" | "conversation";
  disabled: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Restart backend?</AlertDialogTitle>
          <AlertDialogDescription className="break-words">
            {target === "conversation" ? "Restart the agent for " : "Restart all agents in "}
            <strong>{name}</strong>
            {machine && (
              <>
                {" "}
                on <strong>{machine}</strong>
              </>
            )}
            ?
            <span className="mt-2 block">
              {target === "conversation"
                ? "This interrupts work in this conversation. Other conversations and delegated environments keep running."
                : target === "container"
                  ? "This restarts the container and stops running tasks and terminal processes. Unsaved work may be lost."
                  : "This stops running tasks and terminal processes in this environment. Unsaved work may be lost."}
            </span>
            <span className="mt-2 block">Saved conversations and files are kept.</span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={disabled} onClick={onConfirm}>
            Restart backend
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
