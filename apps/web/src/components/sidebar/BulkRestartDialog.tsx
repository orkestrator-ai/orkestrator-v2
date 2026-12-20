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
import {
  isSelectedEnvironmentReachable,
  type SelectedEnvironment,
} from "@/lib/federation/selected-environments";

/**
 * Confirms a multi-selection restart. Lists exactly the targets captured when
 * it opened, with their machines, and submits only those: a selection that
 * changes while it is open does not widen the restart.
 */
export function BulkRestartDialog({
  targets,
  showMachines,
  thisMachineName,
  onCancel,
  onConfirm,
}: {
  targets: readonly SelectedEnvironment[];
  showMachines: boolean;
  thisMachineName?: string;
  onCancel: () => void;
  onConfirm: (targets: readonly SelectedEnvironment[]) => void;
}) {
  const reachable = targets.filter(isSelectedEnvironmentReachable);
  const containers = targets.some((entry) => entry.environmentType !== "local");
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Restart backend for {targets.length}{" "}
            {targets.length === 1 ? "environment" : "environments"}?
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div>
              <p>Restart all agents in the following environments?</p>
              <ul className="mt-2 max-h-64 list-disc list-inside overflow-y-auto break-words text-foreground">
                {targets.map((entry) => (
                  <li key={entry.selectionId}>
                    {entry.name}
                    {showMachines && (
                      <span className="text-muted-foreground">
                        {" "}
                        on {entry.remote?.machine.name ?? thisMachineName ?? "this machine"}
                        {!isSelectedEnvironmentReachable(entry) && " (unavailable, skipped)"}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              <p className="mt-2">
                {containers
                  ? "Containers are restarted. Running tasks and terminal processes stop, and unsaved work may be lost."
                  : "Running tasks and terminal processes stop, and unsaved work may be lost."}
              </p>
              <p className="mt-2">Saved conversations and files are kept.</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={!reachable.length} onClick={() => onConfirm(targets)}>
            Restart backend
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
