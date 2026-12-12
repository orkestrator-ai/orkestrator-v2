/**
 * The `agent-servers` domain client (plan item 7009; §11.2 "Client adapters"): one
 * function per command (`commandApi`), keyed by command name.
 *
 * Versions 2 and 3 send the same commands. Only version 3 can decode
 * Persistent in the cached Codex catalogue, so the backend omits it for
 * earlier clients.
 *
 * Browser-safe.
 */
import { domainClient, type CommandCall } from "../../client.js";
import { commandApi, type CommandApi } from "../command-api.js";
import { AGENT_SERVERS_COMMANDS } from "./commands.js";
import { agentServersDomain } from "./domain.js";

export type AgentServersApi = CommandApi<typeof AGENT_SERVERS_COMMANDS>;

const agentServersApi = (call: CommandCall): AgentServersApi =>
  commandApi(call, AGENT_SERVERS_COMMANDS);

export const agentServersClient = domainClient(agentServersDomain, {
  3: agentServersApi,
  2: agentServersApi,
});
