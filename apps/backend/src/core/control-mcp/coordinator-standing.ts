import type { McpServer } from "@modelcontextprotocol/server";
import {
  STANDING_INSTRUCTION_LIMITS,
  STANDING_INSTRUCTION_TOOL,
} from "@orkestrator/protocol/coordinator-standing-instruction";
import { Schema } from "effect";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { describe, str, toolInput } from "../tool-schema.js";
import { toolResult, type JsonRecord } from "./tool-support.js";
import type { CoordinatorControlScope } from "./tools.js";

/**
 * A main coordinator keeps the user's "keep going" request outside the
 * conversation (docs/architecture/coordinator.md, "Standing work"). Only the
 * main holds `tickets`, which is what keeps a side agent from it, and the
 * command behind it refuses a save in a turn the user did not start.
 */
export const STANDING_INSTRUCTION_TOOL_CAPABILITIES: ReadonlyArray<readonly [string, string]> = [
  [STANDING_INSTRUCTION_TOOL, "tickets"],
];

export function registerStandingInstructionTool(
  server: McpServer,
  invoke: ControlMcpInvoker,
  scope: CoordinatorControlScope,
): void {
  server.registerTool(
    STANDING_INSTRUCTION_TOOL,
    {
      title: "Save or finish the standing instruction",
      description:
        'The user\'s "keep going" request, shown to them and in every turn. save: only in a turn the user started, when their own message asks for ongoing work; a new one replaces the old. finish: any turn, when it is done. needs_user: any turn, when everything left needs the user; no wake until something changes.',
      inputSchema: toolInput(
        Schema.Struct({
          action: Schema.Literals(["save", "finish", "needs_user"]),
          text: Schema.optionalKey(
            describe(
              str({ min: 1, max: STANDING_INSTRUCTION_LIMITS.textMaxChars }),
              "save: the user's own words. needs_user: what they must decide.",
            ),
          ),
          summary: Schema.optionalKey(
            describe(
              str({ min: 1, max: STANDING_INSTRUCTION_LIMITS.summaryMaxChars }),
              "save: one line.",
            ),
          ),
          endsAt: Schema.optionalKey(
            describe(
              str({ max: 40 }),
              "save: end time, ISO; without an offset, the user's local time.",
            ),
          ),
          endsWhen: Schema.optionalKey(
            describe(
              str({ max: STANDING_INSTRUCTION_LIMITS.endsWhenMaxChars }),
              "save: end, in words.",
            ),
          ),
        }),
      ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) =>
      toolResult(
        await invoke<JsonRecord>("set_coordinator_standing_instruction", { scope, input }),
      ),
  );
}
