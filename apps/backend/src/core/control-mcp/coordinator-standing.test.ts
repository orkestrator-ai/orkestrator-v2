import { describe, expect, test } from "bun:test";
import { STANDING_INSTRUCTION_TOOL } from "@orkestrator/protocol/coordinator-standing-instruction";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";
import { coordinatorRoleCapabilities } from "./tools.js";

describe("the standing instruction tool", () => {
  const harness = useControlMcpServerHarness();
  const request = async (
    role: "main" | "side",
    method: string,
    params: Record<string, unknown>,
  ) => {
    const { url, token } = harness.coordinatorCredential(coordinatorRoleCapabilities(role));
    return (await rpc(url, token, method, params)).body.result!;
  };

  test("only the main coordinator is offered it, and its text stays short", async () => {
    const main = (await request("main", "tools/list", {})) as unknown as {
      tools: Array<{ name: string; description?: string }>;
    };
    const tool = main.tools.find(({ name }) => name === STANDING_INSTRUCTION_TOOL);
    expect(tool).toBeTruthy();
    expect(tool!.description!.length).toBeLessThan(320);
    const side = (await request("side", "tools/list", {})) as unknown as {
      tools: Array<{ name: string }>;
    };
    expect(side.tools.map(({ name }) => name)).not.toContain(STANDING_INSTRUCTION_TOOL);
  });

  test("a save passes the words and the scope, never a turn origin from the model", async () => {
    harness.overrides.set("set_coordinator_standing_instruction", () => ({
      outcome: "saved",
      summary: "Build the backlog",
    }));
    const saved = await request("main", "tools/call", {
      name: STANDING_INSTRUCTION_TOOL,
      arguments: { action: "save", text: "Build all the tickets.", summary: "Build the backlog" },
    });
    expect(saved.structuredContent).toEqual({ outcome: "saved", summary: "Build the backlog" });
    const sent = harness.invocations.findLast(
      ({ command }) => command === "set_coordinator_standing_instruction",
    )!;
    expect(sent.args).toMatchObject({
      scope: { projectId: "project-1", coordinatorId: "coordinator-1" },
      input: { action: "save", text: "Build all the tickets." },
    });
  });

  test("a refusal reaches the coordinator with its reason", async () => {
    harness.overrides.set("set_coordinator_standing_instruction", () => {
      throw new Error(
        "Not saved: a standing instruction can be saved or changed only in a turn the user started",
      );
    });
    const refused = await request("main", "tools/call", {
      name: STANDING_INSTRUCTION_TOOL,
      arguments: { action: "save", text: "Build everything.", summary: "Everything" },
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify((refused as { content?: unknown }).content)).toContain(
      "only in a turn the user started",
    );
  });

  test("needs_user passes what the user must decide", async () => {
    harness.overrides.set("set_coordinator_standing_instruction", () => ({ outcome: "waiting" }));
    const said = await request("main", "tools/call", {
      name: STANDING_INSTRUCTION_TOOL,
      arguments: { action: "needs_user", text: "Merge the five ready pull requests." },
    });
    expect(said.structuredContent).toEqual({ outcome: "waiting" });
    expect(
      harness.invocations.findLast(
        ({ command }) => command === "set_coordinator_standing_instruction",
      )!.args,
    ).toMatchObject({
      input: { action: "needs_user", text: "Merge the five ready pull requests." },
    });
  });

  test("an unknown action is refused before anything is sent", async () => {
    const sentCount = () =>
      harness.invocations.filter(
        ({ command }) => command === "set_coordinator_standing_instruction",
      ).length;
    const before = sentCount();
    const result = await request("main", "tools/call", {
      name: STANDING_INSTRUCTION_TOOL,
      arguments: { action: "extend" },
    });
    expect(result.isError).toBe(true);
    expect(sentCount()).toBe(before);
  });
});
