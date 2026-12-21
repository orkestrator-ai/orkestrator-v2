import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useRemoteAccess } from "@/lib/portal/use-remote-access";
import { usePortalNodes, usePortalSelfId } from "./FederationProvider";

export function RemoteShellApprovalDialog() {
  const nodes = usePortalNodes();
  const self = usePortalSelfId();
  return nodes.length && self ? <ShellQueue key={self} owner={self} /> : null;
}

export function ShellQueue({ owner }: { owner: string }) {
  const { view, error, saving, change, failure } = useRemoteAccess(undefined, true);
  const row = view?.sessions[0];
  if (!row || row.sourceId !== owner || row.state !== "pending" || !row.purpose) return null;
  return (
    <AlertDialog
      open
      key={row.id}
      onOpenChange={(open) => {
        if (!open) void change({ action: "deny", id: row.id });
      }}
    >
      <AlertDialogContent overlayClassName={Z_FULLSCREEN_DIALOG} className={Z_FULLSCREEN_DIALOG}>
        <AlertDialogHeader>
          <AlertDialogTitle>Allow one remote shell?</AlertDialogTitle>
          <AlertDialogDescription>
            The agent can run commands and change files as the destination account for up to 30
            minutes.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <dl className="grid min-w-0 gap-3 text-sm">
          {(
            [
              ["From", row.source, row.sourceId],
              ["Agent", row.agent],
              ["Destination", row.target, row.targetId],
              ["Runs as", row.scope],
              ["Purpose stated by the agent", row.purpose],
            ] as const
          ).map(([label, value, id]) => (
            <div key={label}>
              <dt className="mb-0.5 text-xs text-muted-foreground">{label}</dt>
              <dd className="break-words [overflow-wrap:anywhere]">
                <bdi>{value}</bdi>
                {id && <span className="block text-xs text-muted-foreground">{id}</span>}
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-muted-foreground">
          Expires at {new Date(row.expiresAt).toLocaleTimeString()}. No answer denies access.
        </p>
        {(failure || error) && (
          <p role="alert" className="text-sm text-amber-400">
            Unable to confirm access. Checking the request again.
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={saving}>Deny</AlertDialogCancel>
          <Button
            disabled={saving || error}
            onClick={() => void change({ action: "approve", id: row.id })}
          >
            Approve
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
