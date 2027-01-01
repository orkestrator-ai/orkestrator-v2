/**
 * Reaching one machine by node id (plan item 5004, report §9 "Agent accounts
 * / MCP per machine"): a node the window holds a warm or live scope for is
 * called on that scope's own client; any other node (summary tier, or
 * suspended) is asked through the command scope with `invoke_on_node`
 * (`PortalStore.invokeOnNode`).
 *
 * The tier is the scope's (`NodeScope.tier`). Until the lifecycle manager
 * (plan item 4002) moves scopes between tiers, every open scope is `live`,
 * so "warm or live" is "the window has an open scope for it".
 *
 * Only a command a workspace grant admits goes to the scope. A leaf scope
 * holds a workspace grant, which runs `access: "workspace"` commands only and
 * refuses the rest (plan item 7012), while `invoke_on_node` runs with the
 * command node's authority. So an `admin` command (a host update, a profile
 * write, diagnostics) and any command this build has no definition for keep
 * the command-scope route, whatever the tier.
 */

import { ACCOUNTS_COMMANDS } from "@orkestrator/protocol/contract/domains/accounts";
import { AGENT_SERVERS_COMMANDS } from "@orkestrator/protocol/contract/domains/agent-servers";
import { CONFIG_COMMANDS } from "@orkestrator/protocol/contract/domains/config";
import { DOCKER_COMMANDS } from "@orkestrator/protocol/contract/domains/docker";
import { ENVIRONMENTS_COMMANDS } from "@orkestrator/protocol/contract/domains/environments";
import { KANBAN_COMMANDS } from "@orkestrator/protocol/contract/domains/kanban";
import { NODES_COMMANDS } from "@orkestrator/protocol/contract/domains/nodes";
import { PREVIEWS_COMMANDS } from "@orkestrator/protocol/contract/domains/previews";
import { PROJECTS_COMMANDS } from "@orkestrator/protocol/contract/domains/projects";
import { SYSTEM_COMMANDS } from "@orkestrator/protocol/contract/domains/system";
import { isNodeReadCommand } from "@orkestrator/protocol/command-nodes";
import type { BackendId } from "@orkestrator/protocol/federation";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import type { WindowScope } from "@/lib/node-scope/window-scope";
import { scopeInvoker } from "@/lib/node-scope-slots";
import { portalStore } from "./portal-store";

/**
 * The domains the machine-aware `lib/backend` functions (`machineInvoker`,
 * `machineBackendClient`) and Settings' machine calls (`machine-access.ts`:
 * profile and host maintenance) reach. `kanban` is here for the Linear
 * connect dialog, which sends the key to each machine on its own scope when
 * the window holds one, so it does not pass through the command node.
 *
 * `graphs`, `web-annotations` and `mcp` are not here: their contract modules
 * load with the first call that needs them, not with the shell (plan item
 * 2003), see {@link LAZY_MACHINE_DOMAINS}.
 */
const MACHINE_DOMAIN_COMMANDS: ReadonlyArray<
  ReadonlyArray<{ readonly name: string; readonly access: string }>
> = [
  ACCOUNTS_COMMANDS,
  AGENT_SERVERS_COMMANDS,
  CONFIG_COMMANDS,
  DOCKER_COMMANDS,
  ENVIRONMENTS_COMMANDS,
  KANBAN_COMMANDS,
  NODES_COMMANDS,
  PREVIEWS_COMMANDS,
  PROJECTS_COMMANDS,
  SYSTEM_COMMANDS,
];

/**
 * Machine domains whose definitions load on the first call that needs them,
 * each with the pattern every one of its command names matches
 * (`machine-scope.test.ts` pins the patterns). A command that matches none is
 * answered from the eager domains alone, synchronously.
 */
export const LAZY_MACHINE_DOMAINS = [
  {
    names: /^graph_/,
    load: async () =>
      (await import("@orkestrator/protocol/contract/domains/graphs")).GRAPHS_COMMANDS,
  },
  {
    names: /^web_annotation/,
    load: async () =>
      (await import("@orkestrator/protocol/contract/domains/web-annotations"))
        .WEB_ANNOTATIONS_COMMANDS,
  },
  {
    // Not `get_control_mcp_settings` and the like, which other domains own.
    names:
      /_mcp_(?:management|definition|mutation|configuration|operation|apply|environment)(?:_|$)/,
    load: async () => (await import("@orkestrator/protocol/contract/domains/mcp")).MCP_COMMANDS,
  },
] as const;

function workspaceCommandNames(
  domains: ReadonlyArray<ReadonlyArray<{ readonly name: string; readonly access: string }>>,
): ReadonlySet<string> {
  return new Set(
    domains
      .flat()
      .filter((definition) => definition.access === "workspace")
      .map((definition) => definition.name),
  );
}

let eagerWorkspaceCommands: ReadonlySet<string> | null = null;
type LazyMachineDomain = (typeof LAZY_MACHINE_DOMAINS)[number];
type LoadMachineCommands = LazyMachineDomain["load"];
const lazyWorkspaceCommands = new WeakMap<LoadMachineCommands, ReadonlySet<string>>();
const loadingWorkspaceCommands = new WeakMap<LoadMachineCommands, Promise<ReadonlySet<string>>>();

function loadLazyWorkspaceCommands(load: LoadMachineCommands): Promise<ReadonlySet<string>> {
  let pending = loadingWorkspaceCommands.get(load);
  if (!pending) {
    pending = load()
      .then((commands) => {
        const names = workspaceCommandNames([commands]);
        lazyWorkspaceCommands.set(load, names);
        return names;
      })
      .finally(() => loadingWorkspaceCommands.delete(load));
    loadingWorkspaceCommands.set(load, pending);
  }
  return pending;
}

/**
 * Whether a workspace grant admits `command` (its definition says `access:
 * "workspace"`). Synchronous unless the command belongs to a lazy domain
 * whose definitions have not loaded yet.
 */
export function isWorkspaceGrantCommand(command: string): boolean | Promise<boolean> {
  eagerWorkspaceCommands ??= workspaceCommandNames(MACHINE_DOMAIN_COMMANDS);
  if (eagerWorkspaceCommands.has(command)) return true;
  const domain = LAZY_MACHINE_DOMAINS.find(({ names }) => names.test(command));
  if (!domain) return false;
  const names = lazyWorkspaceCommands.get(domain.load);
  return names
    ? names.has(command)
    : loadLazyWorkspaceCommands(domain.load).then((set) => set.has(command));
}

/**
 * `nodeId`'s scope in `windowScope` when it is open and warm or live, else
 * `null`.
 */
export function hydratedMachineScope(
  nodeId: BackendId,
  windowScope: WindowScope = getWindowScope(),
): NodeScope | null {
  const scope = windowScope.get(nodeId);
  if (!scope || scope.disposed) return null;
  const tier = scope.tier.get();
  return tier === "warm" || tier === "live" ? scope : null;
}

/**
 * Runs `command` on `nodeId`: on its scope when the window holds it warm or
 * live and a workspace grant admits the command, otherwise through the
 * command scope. The choice is made per call, so a node whose scope opens or
 * closes between calls follows. A write on a scope also refreshes the
 * portal's summaries, as a routed write does.
 */
export async function invokeOnMachine<T>(
  nodeId: BackendId,
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  // Awaited only when it is a promise, so most calls reach the node in this tick.
  const grant = isWorkspaceGrantCommand(command);
  const scope = (typeof grant === "boolean" ? grant : await grant)
    ? hydratedMachineScope(nodeId)
    : null;
  if (!scope) return portalStore.invokeOnNode<T>(nodeId, command, args);
  const result = await scopeInvoker(scope)<T>(command, args);
  if (!isNodeReadCommand(command)) portalStore.scheduleRefresh(nodeId);
  return result;
}
