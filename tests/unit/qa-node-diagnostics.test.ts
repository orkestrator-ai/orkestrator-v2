/**
 * What `scripts/qa-node-diagnostics.ts` prints when a read fails. The script
 * itself needs two backends; its check runs here over a stand-in invoker.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ProjectMachineNeeds } from "@orkestrator/protocol/contract/domains/projects";

import type { ControlMcpInvoker } from "../../apps/backend/src/core/control-shared-actions";
import { nodeEnvironment, qaRun } from "../../scripts/qa-command-nodes-support";
import { checkRead, diagnosticsTool } from "../../scripts/qa-node-diagnostics";
import { enterPortableWorkerShell } from "../helpers/child-environment";

let restore = () => {};
afterEach(() => restore());

/**
 * A command node that answers each command the tool asks as a real one does.
 * The leaf behind it answers everything it is asked with `read`. The tool
 * turns most errors into its own wording, so `assertKnown` names any command
 * this stand-in has no answer for.
 */
function commandNode(read: () => unknown) {
  const unknown: string[] = [];
  const refuse = (command: string): never => {
    unknown.push(command);
    throw new Error(`Unknown command: ${command}`);
  };
  const leaf = (command: string): unknown => {
    switch (command) {
      case "get_node_diagnostics":
      // What the tool asks a machine whose diagnostics it could not read.
      case "get_host_maintenance":
      case "get_github_cli_status":
      case "get_agent_sign_in_status":
        return read();
      default:
        return refuse(`invoke_on_node ${command}`);
    }
  };
  const call = (async (command: string, args: Record<string, unknown> = {}) => {
    switch (command) {
      case "get_node_status":
        return { nodeId: "bk_desk", mode: "command" };
      case "get_project_machine_needs":
        return { needs: [], checks: [], problem: null } satisfies ProjectMachineNeeds;
      case "invoke_on_node":
        return leaf(String(args.command));
      default:
        return refuse(command);
    }
  }) as ControlMcpInvoker;
  const assertKnown = () => {
    if (unknown.length) throw new Error(`The stand-in has no answer for: ${unknown.join(", ")}`);
  };
  return { call, assertKnown };
}

/** Runs one check over a command node whose leaf answers the read with `read`. */
async function printed(read: () => unknown): Promise<string> {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args) => {
    lines.push(args.join(" "));
  });
  restore = () => spy.mockRestore();
  const { call, assertKnown } = commandNode(read);
  const { check } = qaRun("test");
  await checkRead(check, diagnosticsTool(call), "bk_leaf", "now").catch((error: Error) =>
    lines.push(error.message),
  );
  assertKnown();
  return lines.join("\n");
}

test("a command the stand-in does not know is named", async () => {
  const { call, assertKnown } = commandNode(() => null);
  await call("get_node_status");
  expect(assertKnown).not.toThrow();
  await call("get_new_thing").catch(() => {});
  await call("invoke_on_node", { command: "get_leaf_thing" }).catch(() => {});
  expect(assertKnown).toThrow("no answer for: get_new_thing, invoke_on_node get_leaf_thing");
});

test("a failed read prints the tool's reason and nothing the leaf said", async () => {
  const output = await printed(() => {
    throw new Error("Desk invoke_on_node: EACCES /home/someone/.secret token=hunter2");
  });
  expect(output).toContain("FAIL ND-01 the tool reads the leaf now");
  expect(output).toContain("Could not read diagnostics: ");
  expect(output).not.toMatch(/EACCES|someone|hunter2/);
});

test("a leaf that only withholds its logs fails the check with the reason", async () => {
  const signIn = { state: "unknown", checkedAt: null };
  const tool = { state: "unknown", version: null, pinnedVersion: null };
  const setup = {
    run: { kind: null, unit: null, startedAt: null, restart: null },
    providers: null,
    github: { credential: null, tool, signIn },
    tasks: null,
    image: {
      state: "unknown",
      name: null,
      builtForVersion: null,
      olderThanBackend: null,
      outdatedEnvironments: null,
    },
    restartInterrupts: null,
    unknown: ["how it runs"],
  };
  const output = await printed(() => ({
    outcome: "ok",
    result: {
      capturedAt: "2026-12-18T00:00:00.000Z",
      version: "2.43",
      buildCommit: null,
      uptimeSeconds: 1,
      freeDiskBytes: null,
      freeMemoryBytes: 1,
      logs: [],
      truncated: false,
      failures: [],
      setup,
      withheld: { reason: "link", parts: ["logs"] },
    },
  }));
  expect(output).toContain("FAIL ND-01");
  expect(output).toContain("Could not read diagnostics: that machine does not recognise");
});

test("an answer that is not a snapshot is not printed either", async () => {
  const output = await printed(() => ({ outcome: "ok", result: { logs: "/home/someone" } }));
  expect(output).toContain("FAIL ND-01");
  expect(output).not.toContain("someone");
});

test("the scripts' backends are ordinary installs with their own agent homes", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ork-qa-node-"));
  const leaveWorker = enterPortableWorkerShell();
  // An agent's shell names its own account folders, which win over `HOME`.
  const homes = ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const;
  const saved = homes.map((name) => [name, process.env[name]] as const);
  for (const name of homes) process.env[name] = "/nonexistent/running-agent-account";
  restore = () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    leaveWorker();
    rmSync(dir, { recursive: true, force: true });
  };
  const env = nodeEnvironment({
    dir,
    token: "private",
    otherPorts: { control: 1, controlMcp: 2, agentTools: 3 },
  });
  expect(env).not.toHaveProperty("ORKESTRATOR_PORTABLE_WORKER");
  expect(env).toMatchObject({
    PATH: process.env.PATH,
    HOME: dir,
    CLAUDE_CONFIG_DIR: path.join(dir, ".claude"),
    CODEX_HOME: path.join(dir, ".codex"),
    ORKESTRATOR_GATEWAY_TOKEN: "private",
    ORKESTRATOR_CONTROL_MCP_PORT: "2",
    ORKESTRATOR_HOST_REACHABILITY_CHECK: "off",
  });
});
