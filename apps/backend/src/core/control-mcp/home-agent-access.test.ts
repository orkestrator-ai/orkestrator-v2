import { describe, expect, test } from "bun:test";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { AGENT_KINDS, USER_ONLY, orkestratorRoleCapabilities } from "../coordinator/index.js";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";

type Told = {
  kinds: Array<{
    kind: string;
    can: string[];
    cannot: Array<{ what: string[]; who: string[] }>;
    canMessage: Array<{ to: string[]; scope?: string; startsTurn: string; how: string }>;
    cannotMessage: { to: string[]; inAnotherProject?: string[]; instead: string };
  }>;
  startsTurn: string;
  onlyTheUser: string[];
  now: Record<string, unknown>;
};

/**
 * What Orkestrator's own tool list costs on every turn, as
 * `coordinator-schema-size.test.ts` bounds a project coordinator's. Raise it
 * only for a real new tool, and record the figure.
 */
// 2026-12-23: 13 tools and 6,568 bytes before get_agent_access; 14 tools and
// 7,781 bytes with it and the user-turn rule in the three tools it limits.
// 2026-12-29: 15 tools and 8,388 bytes with show_images
// (docs/architecture/coordinator.md, "Showing pictures"), which copies picture
// files into the conversation: nothing else can put an image file into a reply.
const MAX_HOME_TOOL_BYTES = 8_400;
/** The longest answer about rules alone, every kind at once: read on demand, not each turn. */
// 2026-12-27: 15,592 bytes with reading and saving project notes, two real new
// abilities: every kind is told whether it has each one.
// 2027-01-01: 15,570 bytes with repairing a machine's link among what only the
// user can do, and a shorter label for reading every project.
const MAX_RULES_BYTES = 15_600;

describe("get_agent_access", () => {
  const harness = useControlMcpServerHarness();
  function setup(role: "main" | "side" = "main") {
    // The credential is held to the live conversation's role on every call.
    harness.overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "home",
        projectId: ORKESTRATOR_WORKSPACE_ID,
        lifecycleState: "ready",
        conversations: [{ id: "main", role, mailboxIncarnationId: "box" }],
      },
    }));
    harness.overrides.set("get_node_status", () => ({ mode: "command" }));
    harness.overrides.set("get_home_agent_access", () => ({ machines: [], projects: [] }));
    const { url, token } = harness.server.issueCoordinatorCredential({
      role: "coordinator",
      projectId: ORKESTRATOR_WORKSPACE_ID,
      coordinatorId: "home",
      conversationId: "main",
      mailboxIncarnationId: "box",
      capabilities: orkestratorRoleCapabilities(role),
    });
    const ask = async (args: Record<string, unknown>) =>
      (await rpc(url, token, "tools/call", { name: "get_agent_access", arguments: args })).body
        .result?.structuredContent as Told | undefined;
    return { url, token, ask };
  }

  test("says two projects' coordinators cannot message each other, and what to do, contacting neither", async () => {
    const { ask, url, token } = setup();
    harness.invocations.length = 0;
    const told = (await ask({ kinds: ["project-coordinator"] }))!;
    const [coordinator] = told.kinds;
    expect(coordinator!.cannotMessage.inAnotherProject).toContain("project-coordinator");
    expect(coordinator!.cannotMessage.instead).toContain("It asks the user.");
    // The one exception is one project on two machines, and says so.
    const same = coordinator!.canMessage.filter(({ to }) => to.includes("project-coordinator"));
    expect(same).toMatchObject([
      { scope: "same-project", how: expect.stringContaining("Only one project's copies") },
    ]);
    // Read-only: the one command it runs reads this fleet's state.
    const commands = new Set(harness.invocations.map(({ command }) => command));
    commands.delete("get_config");
    commands.delete("get_project_coordinator");
    expect([...commands]).toEqual(["get_home_agent_access"]);
    const listed = (await rpc(url, token, "tools/list")).body.result?.tools ?? [];
    expect(listed.find(({ name }) => name === "get_agent_access")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
  });

  test("answers what each kind can do, cannot do, and who can instead", async () => {
    const { ask } = setup();
    const told = (await ask({ kinds: [...AGENT_KINDS] }))!;
    const kind = (name: string) => told.kinds.find((entry) => entry.kind === name)!;
    const instead = (name: string, what: string) =>
      kind(name).cannot.find((entry) => entry.what.some((label) => label.includes(what)))?.who;

    // Orkestrator cannot create an environment; a project's main coordinator can.
    expect(instead("orkestrator", "create, start and stop environments")).toEqual([
      "A project's main coordinator",
    ]);
    // Accepting a plan: only a project's main coordinator, on a machine that supports it.
    for (const name of AGENT_KINDS.filter((entry) => entry !== "project-coordinator"))
      expect(instead(name, "accept a plan")).toEqual(["A project's main coordinator"]);
    const plan = kind("project-coordinator").can.find((line) => line.startsWith("accept a plan"));
    expect(plan).toContain("only on a machine whose acceptsPlans is true");
    expect(plan).toContain("Only for work it started");
    // Approving a command belongs to no agent.
    expect(told.onlyTheUser).toEqual(USER_ONLY.map(({ label }) => label));
    expect(told.onlyTheUser[0]).toStartWith("approve a command, file, tool");
    expect(JSON.stringify(told.kinds)).not.toContain("approve a command");
    // A side agent starts no work.
    expect(instead("project-side", "start agents and prompts")).toEqual([
      "A project's main coordinator",
    ]);
    // Delegating says when it works.
    expect(kind("orkestrator").can.join("\n")).toContain("never while handling a project's report");
    expect(kind("orkestrator-side").canMessage).toEqual([]);
    for (const { canMessage } of told.kinds)
      for (const { startsTurn } of canMessage)
        expect(["unless-off", "sometimes", "no"]).toContain(startsTurn);
    // No rule promises a turn outright: a tab's own setting can stop it.
    expect(told.startsTurn).toStartWith("unless-off: yes, unless delivery is off");
    // Helpers are not workers, and both project conversations have them.
    for (const name of ["project-coordinator", "project-side"])
      expect(kind(name).can.find((line) => line.startsWith("ask short-lived"))).toContain(
        "This starts no worker.",
      );
    expect(instead("orkestrator", "ask short-lived")).toContain("A project's side agent");
  });

  test("still gives the rules when the current state cannot be read, and calls the state unknown", async () => {
    const { ask } = setup();
    harness.overrides.set("get_home_agent_access", () => {
      throw new Error("private machine error");
    });
    const told = (await ask({ kinds: ["orkestrator"] }))!;
    expect(told.kinds).toHaveLength(1);
    expect(told.now).toEqual({
      unknown: "The current state could not be read. The rules still hold.",
    });
  });

  test("a side conversation beside Orkestrator, and a project's coordinator, have no such tool", async () => {
    for (const credential of [
      () => setup("side"),
      () => {
        harness.overrides.delete("get_project_coordinator");
        return harness.coordinatorCredential(["discovery", "mail"]);
      },
    ]) {
      const { url, token } = credential();
      expect(
        (
          await rpc(url, token, "tools/call", {
            name: "get_agent_access",
            arguments: { kinds: ["orkestrator"] },
          })
        ).response.status,
      ).toBe(403);
    }
  });

  test("the tools that need a user's turn say so before one is tried", async () => {
    const { url, token } = setup();
    const tools = (await rpc(url, token, "tools/list")).body.result?.tools ?? [];
    for (const name of ["delegate_project_work", "ask_project_status", "answer_project_question"])
      expect(tools.find((tool) => tool.name === name)?.description).toContain(
        "Works only while a turn the user started is running, never while handling a project's report.",
      );
  });

  test("the tool list and the rules stay within their agreed size", async () => {
    const { url, token, ask } = setup();
    const tools = (await rpc(url, token, "tools/list")).body.result?.tools ?? [];
    const bytes = tools.reduce(
      (sum, { name, description, inputSchema }) =>
        sum + Buffer.byteLength(JSON.stringify({ name, description, inputSchema })),
      0,
    );
    const { kinds, startsTurn, onlyTheUser } = (await ask({ kinds: [...AGENT_KINDS] }))!;
    const rules = Buffer.byteLength(JSON.stringify({ kinds, startsTurn, onlyTheUser }));
    process.stdout.write(
      `Orkestrator tool surface: ${tools.length} tools, ${bytes} bytes; access rules: ${rules} bytes\n`,
    );
    expect(tools.length).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(MAX_HOME_TOOL_BYTES);
    expect(rules).toBeLessThanOrEqual(MAX_RULES_BYTES);
  });
});
