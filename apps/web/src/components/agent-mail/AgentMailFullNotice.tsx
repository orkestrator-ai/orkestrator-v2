import { useEffect } from "react";
import { toast } from "sonner";
import { useFederationScope } from "@/components/federation/FederationProvider";
import { hostUpdateMachineLabel } from "@/components/HostUpdateBanner";
import { requestGlobalSettings } from "@/lib/settings-navigation";
import { useAgentMailStore } from "@/stores/agentMailStore";

export const AGENT_MAIL_FULL_TOAST_ID = "orkestrator-agent-mail-full";

/**
 * One alert while the command node's agent mail has no room for any message,
 * however many it refuses. The backend's summary says since when
 * (`storeFullSince`), so the alert returns after a reload and goes away by
 * itself once mail works again. One the user closed stays closed until mail
 * fills up anew.
 */
export function AgentMailFullNotice() {
  const since = useAgentMailStore((state) => state.storeFullSince);
  const { name, title: machine } = hostUpdateMachineLabel(useFederationScope());
  const title = `Agent mail is full${name ? ` on ${machine}` : ""}`;

  useEffect(() => {
    if (since === null) return;
    return () => {
      toast.dismiss(AGENT_MAIL_FULL_TOAST_ID);
    };
  }, [since]);

  useEffect(() => {
    if (since === null) return;
    toast.error(title, {
      id: AGENT_MAIL_FULL_TOAST_ID,
      description:
        "Agents can't message each other. Check that delivery isn't paused, and delete environments you've finished with. Reports and notices wait until there is room.",
      duration: Infinity,
      action: {
        label: "Settings",
        onClick: (event) => {
          // Opening Settings fixes nothing yet, so the alert stays.
          event.preventDefault();
          requestGlobalSettings("messaging", null);
        },
      },
    });
  }, [since, title]);

  return null;
}
