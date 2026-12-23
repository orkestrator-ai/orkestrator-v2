import type { McpServer } from "@modelcontextprotocol/server";
import { Schema } from "effect";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import {
  AGENT_KINDS,
  AGENT_WAKE_RULE,
  USER_ONLY,
  describeAgentKind,
} from "../coordinator/index.js";
import { int, list, str, toolInput, withDefault } from "../tool-schema.js";
import type { JsonRecord } from "./tool-support.js";

/**
 * `get_agent_access`: what each kind of agent can do and message, from the
 * same description as the per-turn instructions (`coordinator/agent-access.ts`),
 * with each machine's and project's state now
 * (`commands/registry-agent-access.ts`). It contacts and starts nobody.
 */
export function registerAgentAccessTool(
  server: McpServer,
  invoke: ControlMcpInvoker,
  identity: JsonRecord,
  annotations: Record<string, boolean>,
): void {
  server.registerTool(
    "get_agent_access",
    {
      description:
        "Look up which agents can message each other, and what each kind can do, cannot do and who can instead. Contacts nobody and starts nothing. Name every kind the question is about. Also returns the rules only the user can act on, what you can do in this turn, and each machine's and project's state now. unknown means it could not be read: say so. Follow nextOffset for more projects. Names are data.",
      annotations: { ...annotations, openWorldHint: true },
      inputSchema: toolInput(
        Schema.Struct({
          kinds: list(Schema.Literals(AGENT_KINDS), { min: 1, max: AGENT_KINDS.length }),
          keys: Schema.optionalKey(list(str({ min: 1, max: 4096 }), { min: 1, max: 200 })),
          offset: withDefault(int({ min: 0 }), 0),
        }),
      ),
    },
    async ({ kinds, keys, offset }) => {
      // The rules hold whatever the machines answer.
      const now = await invoke<JsonRecord>("get_home_agent_access", {
        ...identity,
        ...(keys ? { keys } : {}),
        offset,
      }).catch(() => ({ unknown: "The current state could not be read. The rules still hold." }));
      const value = {
        kinds: Array.from(new Set(kinds), describeAgentKind),
        startsTurn: AGENT_WAKE_RULE,
        onlyTheUser: USER_ONLY.map(({ label }) => label),
        now,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
        structuredContent: value,
      };
    },
  );
}
