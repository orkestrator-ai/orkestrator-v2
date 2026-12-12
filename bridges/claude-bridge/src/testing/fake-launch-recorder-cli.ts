#!/usr/bin/env bun
/**
 * A stand-in Claude CLI that records how the SDK launched it: its arguments
 * and the initialize control request. It asks about an unchecked tool call
 * and ends the turn after the host answers. Used by `sdk-compatibility.test.ts` to pin
 * how the Agent SDK delivers the options the bridge depends on.
 */
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] === "--version") {
  process.stdout.write("2.1.341 (Claude Code)\n");
  process.exit(0);
}

const recordFile = process.env.CLAUDE_SDK_CONTRACT_RESPONSE_FILE;
if (!recordFile) process.exit(2);

const lines = createInterface({ input: process.stdin });
let initialize: unknown = null;
let sessionId = "contract-session";
const uncheckedId = "contract-unchecked";

function write(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

lines.on("line", (line) => {
  const message = JSON.parse(line) as Record<string, unknown>;
  if (message.type === "control_request") {
    const request = message.request as Record<string, unknown>;
    if (request?.subtype === "initialize") {
      initialize = request;
      write({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response: {
            commands: [],
            output_style: "default",
            available_output_styles: [],
            models: [],
            account: {},
          },
        },
      });
    }
    return;
  }
  if (message.type === "user") {
    if (typeof message.session_id === "string") sessionId = message.session_id;
    write({
      type: "control_request",
      request_id: uncheckedId,
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        tool_use_id: uncheckedId,
        input: { command: "pwd" },
        permission_suggestions: [],
        auto_mode_unchecked: true,
      },
    });
    return;
  }
  if (message.type !== "control_response") return;
  const response = message.response as Record<string, unknown>;
  if (response?.request_id !== uncheckedId) return;
  writeFileSync(recordFile, JSON.stringify({ argv: process.argv.slice(2), initialize, response }));
  write({
    type: "result",
    subtype: "success",
    duration_ms: 1,
    duration_api_ms: 0,
    is_error: false,
    num_turns: 1,
    result: "launch recorded",
    session_id: sessionId,
    total_cost_usd: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    uuid: "00000000-0000-4000-8000-000000000002",
  });
  lines.close();
});
