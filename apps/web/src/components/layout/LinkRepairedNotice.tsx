import { useEffect } from "react";
import { toast } from "sonner";
import { portalNodesApi } from "@/lib/node-scope/domains/nodes";
import { usePortalState } from "@/components/federation/FederationProvider";

/**
 * Says once that the command node repaired a machine's old link by itself. The
 * command node keeps that until a window takes it, so it also reaches a window
 * opened later. A hidden window leaves it for when the user looks. The machine
 * may have refused its link again by then, so the notice says how it is now.
 */
export function LinkRepairedNotice() {
  const nodes = usePortalState((state) => state.nodes);
  useEffect(() => {
    const repaired = nodes.filter((node) => node.view?.linkRepairedAt);
    if (repaired.length === 0) return;
    const tell = () => {
      if (document.visibilityState !== "visible") return;
      for (const { nodeId, view } of repaired)
        void portalNodesApi()
          .take_node_link_repair_notice({ nodeId })
          .then(
            ({ taken }) => {
              // Another window was first, or this one asked twice.
              if (!taken) return;
              const name = view.displayName;
              const options = {
                duration: Infinity,
                // The notice is not kept anywhere, so it stays until it was read.
                action: { label: "OK", onClick: () => undefined },
              };
              if (view.connection.linkRefused)
                toast.warning(`The link to ${name} needs repair again`, {
                  ...options,
                  description:
                    "It was repaired automatically, but the machine has since refused to show its logs again. Open Settings → Machines to repair it.",
                });
              else
                toast.success(`The link to ${name} was repaired`, {
                  ...options,
                  description:
                    "The machine had refused to show its logs, so its link was renewed automatically. Nothing was lost, and there is nothing for you to do.",
                });
            },
            // It stays with the command node, and the next change asks again.
            () => undefined,
          );
    };
    tell();
    document.addEventListener("visibilitychange", tell);
    return () => document.removeEventListener("visibilitychange", tell);
  }, [nodes]);
  return null;
}
