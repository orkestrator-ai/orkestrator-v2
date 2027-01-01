import { AGENT_PLATFORM_SETTINGS_LABELS } from "@orkestrator/protocol/agent-tools";
import type { GlobalSettingsSection } from "@/lib/settings-navigation";

/** Every Settings section's name, shared by the menu and search results. */
export const SETTINGS_SECTION_LABELS: Record<GlobalSettingsSection, string> = {
  general: "General",
  "version-control": "Version control",
  machines: "Machines",
  "disk-usage": "Disk usage",
  usage: "Usage",
  defaults: "Defaults",
  platforms: "Platforms",
  coordinator: "Coordinator",
  review: "Review",
  // Also named in the message a missing tool gives.
  ...AGENT_PLATFORM_SETTINGS_LABELS,
  capabilities: "Capabilities",
  skills: "Skills and plugins",
  terminal: "Terminal",
  network: "Network",
  "web-client": "Web client",
  previews: "Browser previews",
  "mcp-servers": "MCP servers",
  mcp: "Control MCP",
  messaging: "Messaging",
  schedules: "Automations",
  "self-improvement": "Self-improvement",
  permissions: "Permissions",
  "remote-access": "Remote access",
  credentials: "Credentials",
  sounds: "Sounds",
  docker: "Docker",
  container: "Container",
  experimental: "Experimental",
  debug: "Debug",
};
