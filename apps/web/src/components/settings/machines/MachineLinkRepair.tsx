import { useState, type ReactNode } from "react";
import { Link2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import type { NodeView } from "@orkestrator/protocol/command-nodes";
import type { NodeLinkRepairLoss } from "@orkestrator/protocol/contract/domains/nodes";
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
import { Button } from "@/components/ui/button";
import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import { portalBackendClient } from "@/lib/backend/client";
import { nodeErrorText } from "@/lib/backend/command-nodes";
import { nodesApi } from "@/lib/node-scope/domains/nodes";
import { cn } from "@/lib/utils";
import { errorText } from "./machine-ui";

/** The one Repair link flow: the machine's row and its log view both start it. */
export interface LinkRepair {
  /** The machine being repaired or asked about. */
  busyNodeId: string | null;
  /** Resolves true once the machine accepts the link, also when nothing was wrong any more. */
  start: (node: NodeView) => Promise<boolean>;
}

/** What ends on the machine, said before the repair. */
function endsText(loss: string, name: string): string {
  if (loss === "remote-access-key")
    return `Remote access: ${name} forgets the key it trusts for this command node. Agent shells open there end.`;
  if (loss === "ticket-changes")
    return `Tickets: changes made on ${name} that this command node could not collect are lost.`;
  if (loss === "work-in-transit")
    return `Work in transit: for a moment ${name} has no command node. A message an agent sends then can go to another command node or stay on ${name}, and a ticket changed there then is not sent here. Update Orkestrator on ${name} first to avoid this.`;
  return `Something on ${name} that this version cannot name. Update Orkestrator here to see what.`;
}

/** What to do about it, said after the repair. */
function againText(loss: string, node: NodeView): string {
  const name = node.displayName;
  if (loss === "remote-access-key")
    return node.portableWorker
      ? `Remote access: pair ${name} again with a fresh pairing code.`
      : `Remote access: in the desktop app on ${name}, open Settings → Remote access and choose Trust key.`;
  if (loss === "ticket-changes")
    return `Tickets: make the changes that were lost on ${name} again.`;
  if (loss === "work-in-transit")
    return `Work in transit: if an agent on ${name} was reporting a result just now, check that it arrived.`;
  return `Check the settings of ${name}.`;
}

interface Asking {
  /** `failed`: after the user agreed, so what it ends may be gone already. */
  step: "confirm" | "done" | "failed";
  node: NodeView;
  ends: NodeLinkRepairLoss[];
  settle: (repaired: boolean) => void;
}

/**
 * Runs a repair, asks first when it would end something on the machine, and
 * says afterwards what to set up again. Render `dialog` once.
 */
export function useLinkRepair(onChanged: () => void): LinkRepair & { dialog: ReactNode } {
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [working, setWorking] = useState(false);

  /** Undefined when it failed, which the user has been told. */
  const attempt = async (node: NodeView, accepted: NodeLinkRepairLoss[]) => {
    try {
      const result = await nodesApi(portalBackendClient).repair_node_link({
        nodeId: node.nodeId,
        accepted,
      });
      if (result.outcome !== "confirm" && result.ends.length === 0)
        toast.success(
          result.outcome === "repaired"
            ? `The link to ${node.displayName} is repaired`
            : `The link to ${node.displayName} already works`,
        );
      return result;
    } catch (error) {
      toast.error(`Could not repair the link to ${node.displayName}`, {
        description: nodeErrorText(errorText(error)),
      });
      return undefined;
    } finally {
      onChanged();
    }
  };

  const start = async (node: NodeView) => {
    if (busyNodeId) return false;
    setBusyNodeId(node.nodeId);
    try {
      const result = await attempt(node, []);
      if (!result) return false;
      if (result.outcome !== "confirm") return true;
      return await new Promise<boolean>((settle) =>
        setAsking({ step: "confirm", node, ends: result.ends, settle }),
      );
    } finally {
      setBusyNodeId(null);
    }
  };

  const close = (repaired: boolean) => {
    asking?.settle(repaired);
    setAsking(null);
  };
  const confirm = async () => {
    if (!asking) return;
    setWorking(true);
    const result = await attempt(asking.node, asking.ends);
    setWorking(false);
    if (!result) {
      asking.settle(false);
      setAsking({ ...asking, step: "failed" });
    }
    // More to lose than was shown: ask about that too.
    else if (result.outcome === "confirm") setAsking({ ...asking, ends: result.ends });
    else if (result.ends.length === 0) close(true);
    else {
      asking.settle(true);
      setAsking({ ...asking, step: "done", ends: result.ends });
    }
  };

  const name = asking?.node.displayName;
  const step = asking?.step;
  const confirming = step === "confirm";
  const dialog = asking ? (
    <AlertDialog open onOpenChange={(open) => !open && !working && close(step === "done")}>
      <AlertDialogContent className={Z_FULLSCREEN_DIALOG} overlayClassName={Z_FULLSCREEN_DIALOG}>
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">
            {confirming
              ? `Repair the link to ${name}?`
              : step === "done"
                ? `The link to ${name} is repaired`
                : `The repair of ${name} did not finish`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {confirming
              ? "Its settings, environments and running work stay. This ends:"
              : step === "done"
                ? "Check or set up again:"
                : "This may have ended already. Check it, or set it up again:"}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="list-disc space-y-1.5 pl-5 text-sm [overflow-wrap:anywhere] text-zinc-200">
          {asking.ends.map((loss) => (
            <li key={loss}>
              {confirming ? endsText(loss, asking.node.displayName) : againText(loss, asking.node)}
            </li>
          ))}
        </ul>
        <AlertDialogFooter>
          {confirming ? <AlertDialogCancel disabled={working}>Cancel</AlertDialogCancel> : null}
          <AlertDialogAction
            disabled={working}
            onClick={(event) => {
              event.preventDefault();
              if (confirming) void confirm();
              else close(step === "done");
            }}
          >
            {working ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {confirming ? "Repair link" : "Done"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  ) : null;
  return { busyNodeId, start, dialog };
}

/** Says why the machine refuses its logs, with the button that repairs it. */
export function LinkRefusedNotice({
  node,
  repair,
  onRepaired,
  className,
}: {
  node: NodeView;
  repair: LinkRepair;
  onRepaired?: () => void;
  className?: string;
}) {
  const busy = repair.busyNodeId === node.nodeId;
  return (
    <div
      data-testid="link-refused"
      className={cn("flex flex-wrap items-center gap-x-3 gap-y-1.5 text-amber-300", className)}
    >
      <p className="min-w-0 flex-1 basis-48">
        Refuses to show its logs: it does not recognise this command node's link.
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="shrink-0 gap-1.5"
        disabled={repair.busyNodeId !== null}
        aria-label={`Repair link to ${node.displayName}`}
        onClick={() => void repair.start(node).then((repaired) => repaired && onRepaired?.())}
      >
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Link2 className="size-3.5" />}
        Repair link
      </Button>
    </div>
  );
}
