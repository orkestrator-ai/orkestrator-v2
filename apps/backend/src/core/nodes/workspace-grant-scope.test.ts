import { describe, expect, test } from "bun:test";

import { createCommandRegistry } from "../commands/registry.js";
import { isNodeRoutingExcludedCommand } from "./node-routing.js";
import { admitsWorkspaceCommand, workspaceAllowList } from "./workspace-grant-scope.js";

/** The machine's administration, refused to workspace clients since security report I1. */
const MACHINE_ADMINISTRATION = [
  "public_action",
  "update_global_config",
  "patch_global_config",
  "update_notification_sound_settings",
  "web_annotations_rollout_set",
  "save_desktop_connections",
  "set_container_resource_limits",
  "docker_cleanup_preview",
  "docker_cleanup_execute",
  "set_github_token",
  "set_cursor_api_key",
  "set_anthropic_api_key",
  "set_opencode_zen_api_key",
  "update_backend_profile",
  "update_worktree_locations",
  "update_preview_settings",
  "cleanup_logs",
  "get_database_stats",
  "plan_diagnostics_bundle",
  "plan_diagnostics_bundle_with_container_logs",
  "read_diagnostics_bundle",
  "record_renderer_errors",
  "record_domain_adapter_usage",
  "request_host_update_check",
  "request_host_update",
  "cancel_host_update",
  "request_host_restart",
  "cancel_host_restart",
  "start_host_toolchain_repair",
  "start_host_image_update",
  "set_host_update_channel",
  "set_host_gh_channel",
];

describe("the workspace grant allow-list (plan item 7012)", () => {
  const registry = createCommandRegistry();
  const accessOf = (command: string) => registry.contracts.get(command)?.access;
  const admits = (command: string) => admitsWorkspaceCommand(command, { accessOf });

  test("every registered command is defined, so every one has an access", () => {
    for (const command of registry.keys()) {
      expect({ command, defined: registry.contracts.has(command) }).toEqual({
        command,
        defined: true,
      });
    }
  });

  test("admits every workspace command and refuses every admin and internal one", () => {
    const allowList = workspaceAllowList(registry.contracts);
    let workspace = 0;
    for (const [command, def] of registry.contracts) {
      if (def.access === "workspace") workspace += 1;
      expect({ command, admitted: admits(command) }).toEqual({
        command,
        admitted: def.access === "workspace",
      });
      expect(allowList.has(command)).toBe(def.access === "workspace");
    }
    expect(allowList.size).toBe(workspace);
    expect(workspace).toBeGreaterThan(0);
  });

  test("workspace clients cannot assign toolkits to arbitrary scopes", () => {
    expect(admits("assign_capability_setup")).toBe(false);
    expect(admits("get_capability_assignment")).toBe(true);
  });

  test("refuses an unregistered command and a name that is not one", () => {
    for (const command of ["no_such_command", "get_config ", "", "__proto__", "constructor"]) {
      expect(admits(command)).toBe(false);
    }
  });

  test("fails closed without the registry's access", () => {
    expect(admitsWorkspaceCommand("get_config", {})).toBe(false);
    expect(admitsWorkspaceCommand("get_config", { accessOf })).toBe(true);
  });

  test.each(MACHINE_ADMINISTRATION)(
    "%s is registered, refused to a workspace client and still routed to a node",
    (command) => {
      expect(registry.has(command)).toBe(true);
      expect(admits(command)).toBe(false);
      // Settings reaches another machine's settings over the node link.
      expect(isNodeRoutingExcludedCommand(command)).toBe(false);
    },
  );

  test("a workspace keeps its terminals, agent chat, previews and reads", () => {
    for (const command of [
      "start_local_terminal_session",
      "local_terminal_write",
      "local_terminal_resize",
      "close_local_terminal_session",
      "start_terminal_session",
      "terminal_write",
      "terminal_resize",
      "dispatch_native_agent_prompt",
      "resolve_native_agent_interaction",
      "create_preview_attachment",
      "get_config",
      "get_host_maintenance",
      "get_projects",
      "approve_environment_setup",
      "get_ticket_sync_status",
    ]) {
      expect(registry.has(command)).toBe(true);
      expect(admits(command)).toBe(true);
    }
  });
});
