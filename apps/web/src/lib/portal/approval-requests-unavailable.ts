import { toast } from "sonner";

/** Tells the user that the code reviewing approval requests could not load. */
export function approvalRequestsUnavailable(): void {
  toast.error("Approval requests could not load", {
    id: "node-action-requests-unavailable",
    description: "Reload Orkestrator to review requests from coordinators.",
    duration: Infinity,
  });
}
