import { useEffect, useEffectEvent, useState } from "react";
import type { RemoteShellView } from "@orkestrator/protocol/contract/domains/nodes";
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
  // Answered or expired here. The backend may be unreachable, and a request
  // nobody can answer must not keep the app behind a popup: unanswered, it is
  // denied on both machines anyway.
  const [dismissed, setDismissed] = useState<readonly string[]>([]);
  const row = view?.sessions.find((session) => !dismissed.includes(session.id));
  if (!row || row.sourceId !== owner || row.state !== "pending" || !row.purpose) return null;
  const dismiss = () => setDismissed((ids) => [...ids.slice(-50), row.id]);
  return (
    <ShellRequest
      key={row.id}
      row={row}
      stale={error}
      failed={failure?.id === row.id}
      reason={failure?.reason}
      decidable={view?.changes === "allowed"}
      saving={saving}
      onDismiss={dismiss}
      onApprove={() => void change({ action: "approve", id: row.id })}
      onDeny={() => {
        dismiss();
        void change({ action: "deny", id: row.id });
      }}
    />
  );
}

function ShellRequest(props: {
  row: RemoteShellView;
  stale: boolean;
  failed: boolean;
  reason?: string;
  /** False in a window whose decision the backend refuses, such as a browser. */
  decidable: boolean;
  saving: boolean;
  /** Close it here and decide nothing. */
  onDismiss: () => void;
  onApprove: () => void;
  onDeny: () => void;
}) {
  const { row, stale, failed, reason, decidable, saving, onDismiss, onApprove, onDeny } = props;
  // Counted from when it appeared: this window's clock can differ from the
  // command node's, whose own reads drop an expired request sooner.
  const expire = useEffectEvent(onDismiss);
  const lifetime = row.expiresAt - row.startedAt;
  useEffect(() => {
    const timer = setTimeout(() => expire(), lifetime);
    return () => clearTimeout(timer);
  }, [lifetime]);
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (open || saving) return;
        if (decidable) onDeny();
        else onDismiss();
      }}
    >
      <AlertDialogContent overlayClassName={Z_FULLSCREEN_DIALOG} className={Z_FULLSCREEN_DIALOG}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {decidable ? "Allow one remote shell?" : "A remote shell waits for approval"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {decidable
              ? "The agent can run commands and change files as the destination account for up to 30 minutes."
              : "This window cannot answer. Approve or deny it in the Orkestrator desktop app."}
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
        {decidable && (stale || failed) && (
          <p role="alert" className="text-sm text-amber-400 [overflow-wrap:anywhere]">
            {stale
              ? "Connection lost. Approve is off until the request is confirmed. Deny closes this now."
              : "The approval could not be confirmed. The request is still open."}
            {!stale && reason && <span className="mt-1 block text-xs">{reason}</span>}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={saving}>{decidable ? "Deny" : "Close"}</AlertDialogCancel>
          {decidable && (
            <Button disabled={saving || stale} onClick={onApprove}>
              Approve
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
