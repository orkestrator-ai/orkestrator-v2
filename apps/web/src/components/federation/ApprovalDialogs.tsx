import { NodeActionRequestsDialog } from "./NodeActionRequestsDialog";
import { RemoteShellApprovalDialog } from "./RemoteShellApprovalDialog";

/** What the user has to approve in this window. Loads just after first paint. */
export function ApprovalDialogs() {
  return (
    <>
      <NodeActionRequestsDialog />
      <RemoteShellApprovalDialog />
    </>
  );
}
