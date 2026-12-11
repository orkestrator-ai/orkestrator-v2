#!/usr/bin/env bun
/**
 * A stand-in Claude CLI that records how the SDK launched it: its arguments
 * and the initialize control request. It answers initialize, then ends the
 * first turn with a success result. Used by `sdk-compatibility.test.ts` to pin
 * how the Agent SDK delivers the options the bridge depends on.
 */
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const recordFile = process.env.CLAUDE_SDK_CONTRACT_RESPONSE_FILE;
if (!recordFile) process.exit(2);

const lines = createInterface({ input: process.stdin });
let initialize: unknown = null;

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
  if (message.type !== "user") return;
  writeFileSync(recordFile, JSON.stringify({ argv: process.argv.slice(2), initialize }));
  write({
    type: "result",
    subtype: "success",
    duration_ms: 1,
    duration_api_ms: 0,
    is_error: false,
    num_turns: 1,
    result: "launch recorded",
    session_id: typeof message.session_id === "string" ? message.session_id : "contract-session",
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
