/**
 * What `scripts/qa-node-diagnostics.ts` prints when a read fails. The script
 * itself needs two backends; its check runs here over a stand-in invoker.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { nodeEnvironment, qaRun } from "../../scripts/qa-command-nodes-support";
import { checkRead, diagnosticsTool } from "../../scripts/qa-node-diagnostics";
import { enterPortableWorkerShell } from "../helpers/child-environment";

let restore = () => {};
afterEach(() => restore());

/** Runs one check over a command node that answers the read with `read`. */
async function printed(read: () => unknown): Promise<string> {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args) => {
    lines.push(args.join(" "));
  });
  restore = () => spy.mockRestore();
  const call = (async (command: string) =>
    command === "get_node_status" ? { nodeId: "bk_desk", mode: "command" } : read()) as Parameters<
    typeof diagnosticsTool
  >[0];
  const { check } = qaRun("test");
  await checkRead(check, diagnosticsTool(call), "bk_leaf", "now").catch((error: Error) =>
    lines.push(error.message),
  );
  return lines.join("\n");
}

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
