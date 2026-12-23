import * as backend from "@/lib/backend";
import { ScheduleManager } from "./ScheduleManager";
import { SettingsPageLayout } from "./SettingsPageLayout";

export { AccountSwitchPermissionBadge } from "./ScheduleManager";

/**
 * Settings → Automations: every automation on the window's own machine,
 * across projects (the operator's need not belong to one). A project's
 * own automations are also on its Automations tab.
 */
export function SchedulesSettings() {
  return (
    <ScheduleManager
      api={backend}
      emptyText="No automations yet. Agents and Coordinators can create them with create_schedule."
      frame={({ actions, children }) => (
        <SettingsPageLayout
          width="wide"
          title="Automations"
          description="Work the backend starts at a set time or when something happens, as whoever created it: you, a Control MCP client, an agent or a Coordinator. A missed time runs late only within its catch-up window; an event missed while Orkestrator was closed is caught up when it starts."
          actions={actions}
        >
          {children}
        </SettingsPageLayout>
      )}
    />
  );
}
