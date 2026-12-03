import type { CommandAccess } from "@orkestrator/protocol/contract/command";

/**
 * The workspace grant allow-list (report §10.2, plan item 7012).
 *
 * A workspace client (a client grant at this gateway, or the relay through
 * this command node) runs exactly the commands whose definition declares
 * `access: "workspace"`: agent chat, terminals, previews, files and the
 * project boards. Everything else is refused, failing closed: an `admin`
 * command (the machine's own settings, credentials and updates, which
 * Settings runs on the command node and sends to another machine with
 * `invoke_on_node`), an `internal` one (node-link and in-process plumbing), a
 * command registered without a definition, and a name this backend does not
 * know. A new command is refused through a grant until its definition says
 * otherwise.
 *
 * The set is the registry's own definitions, which the committed manifest
 * (`packages/protocol/contracts/manifest.json`) is generated from, so the two
 * cannot differ while `mise run contract:check` passes.
 */

/** A command's declared access, or `undefined` for one without a definition. */
export type CommandAccessOf = (command: string) => CommandAccess | undefined;

/** Whether a workspace client may run `command`: only an `access: "workspace"` definition. */
export function isWorkspaceGrantCommand(command: string, accessOf: CommandAccessOf): boolean {
  return accessOf(command) === "workspace";
}

/** The allow-list of a registry's definitions: the manifest's `access: "workspace"` set. */
export function workspaceAllowList(
  contracts: ReadonlyMap<string, { readonly access: CommandAccess }>,
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const [name, def] of contracts) if (def.access === "workspace") names.add(name);
  return names;
}

/**
 * The gate the gateway and the relay call. `accessOf` reads this backend's
 * registry; without it every command is refused.
 */
export function admitsWorkspaceCommand(
  command: string,
  registry: { readonly accessOf?: CommandAccessOf | undefined },
): boolean {
  return registry.accessOf ? isWorkspaceGrantCommand(command, registry.accessOf) : false;
}
