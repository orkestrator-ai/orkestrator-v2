/**
 * Real-stack QA for reading a connected machine's diagnostics
 * (docs/architecture/command-nodes.md, "Read a machine's logs and diagnostics").
 *
 * Starts two isolated backends from source, each with a temporary data
 * directory and HOME, loopback listeners on free ports and a private random
 * gateway token (never printed). The command node attaches the leaf, and the
 * coordinator's own `get_node_diagnostics` tool reads it: at once, after the
 * command node restarts and after the leaf restarts. A restarted command node
 * opens its links before its gateway holds the token the link proof comes
 * from, which is what once made every read fail. Only processes this script
 * started are stopped. A failed read prints the tool's own fixed wording,
 * never what the leaf said: that can hold paths or secrets.
 *
 * Run: bun scripts/qa-node-diagnostics.ts
 */
import { rm } from "node:fs/promises";
import path from "node:path";

import {
  registerNodeTools,
  type NodeToolScope,
} from "../apps/backend/src/core/control-mcp/nodes.js";
import type { ControlMcpInvoker } from "../apps/backend/src/core/control-shared-actions.js";
import {
  addNode,
  children,
  invoke,
  makeNode,
  qaRun,
  start,
  stop,
  until,
  type QaRun,
} from "./qa-command-nodes-support.js";

const { check, results, log } = qaRun("node-diagnostics-qa");

const SLOW_GATEWAY = path.join(import.meta.dir, "qa-slow-gateway-preload.ts");

type Tool = (input: Record<string, unknown>) => Promise<{
  structuredContent: Record<string, unknown>;
}>;

/** The coordinator tool over `call`, the command node's invoker. */
export function diagnosticsTool(call: ControlMcpInvoker): Tool {
  const tools = new Map<string, Tool>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: Tool) => tools.set(name, handler),
  };
  const scope: NodeToolScope = { projectId: "p", coordinatorId: "c", conversationId: "v" };
  registerNodeTools(server as never, call, scope);
  return tools.get("get_node_diagnostics")!;
}

/** One read through the tool: a check that passes on a snapshot. */
export async function checkRead(
  check: QaRun["check"],
  tool: Tool,
  nodeId: string,
  when: string,
): Promise<void> {
  let ok = false;
  let detail = "the answer is not a snapshot";
  try {
    const { structuredContent } = await tool({ nodeId, lines: 5 });
    ok = Array.isArray(structuredContent.logs) && "version" in structuredContent;
    // A leaf that withholds its logs still answers; the reason is the tool's own wording.
    const missing = structuredContent.missing as Array<{ part: string; why: string }> | undefined;
    const why = missing?.find((entry) => entry.part === "logs")?.why;
    if (why) detail = `Could not read diagnostics: ${why}`;
  } catch (error) {
    // Only the tool's fixed wording is printed; any other text may be a peer's.
    const message = error instanceof Error ? error.message : "";
    detail = message.startsWith("Could not read diagnostics: ") ? message : "the tool failed";
  }
  check("ND-01", `the tool reads the leaf ${when}`, ok, detail);
}

async function main() {
  const desk = await makeNode("Desk", true);
  const leaf = await makeNode("Leaf", false);
  try {
    await Promise.all([desk, leaf].map((node) => start(node)));
    const nodeId = (await addNode(desk, leaf)).nodeId;
    const read = async (when: string) => {
      const connected = async () =>
        (
          await invoke<{ nodes: Array<{ nodeId: string; connection: { state: string } }> }>(
            desk,
            "list_nodes",
          )
        ).nodes.find((node) => node.nodeId === nodeId)?.connection.state;
      await until("the link", connected, (state) => state === "connected", 15_000);
      const tool = diagnosticsTool((name, args) => invoke(desk, name, args));
      await checkRead(check, tool, nodeId, when);
    };
    await read("right after it was attached");
    await stop(desk);
    await start(desk, { preload: SLOW_GATEWAY });
    await read("after a slow restart of the command node");
    await stop(leaf);
    await start(leaf);
    await read("after the leaf restarted");
    log(`${results.length} checks passed`);
  } finally {
    await Promise.all([desk, leaf].map(stop));
    await Promise.all(
      [desk, leaf].map((node) => rm(node.dir, { recursive: true, force: true, maxRetries: 3 })),
    );
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    log("failed:", error instanceof Error ? error.message : error);
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    process.exitCode = 1;
  });
}
