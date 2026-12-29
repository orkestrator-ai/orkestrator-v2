import { describe, expect, test } from "bun:test";
import {
  COORDINATOR_ENVIRONMENT_LINK_RULE,
  ORKESTRATOR_WORK_OFFER,
} from "@orkestrator/protocol/coordinator";
import { HOME_PROJECT_TOOL_NAMES } from "@orkestrator/protocol/coordinator";
import { orkestratorHomeRules, ORKESTRATOR_STANDING_WORK_RULE } from "./location.js";
import { coordinatorResearchLine, type CoordinatorResearch } from "./research-context.js";

describe("orkestratorHomeRules", () => {
  test("the top-level conversation links the environments its status tool returns", () => {
    expect(orkestratorHomeRules({ role: "main", title: "Orkestrator" })).toContain(
      COORDINATOR_ENVIRONMENT_LINK_RULE,
    );
  });

  test("a side conversation, which has no tool that returns one, is not told to", () => {
    expect(orkestratorHomeRules({ role: "side", title: "Side 1" })).not.toContain(
      COORDINATOR_ENVIRONMENT_LINK_RULE,
    );
  });

  const main = orkestratorHomeRules({ role: "main", title: "Orkestrator" });
  const side = orkestratorHomeRules({ role: "side", title: "Side 1" });

  test("the main is told who can do what without trying it", () => {
    // Before delegating is tried: it needs a turn the user started.
    expect(main).toContain(
      "Only while a turn the user started is running, never while handling a project's report, you can hand work to a project's main coordinator",
    );
    // Work that needs an environment is passed on, never offered.
    expect(main).toContain("offer to pass it to that project's main coordinator, which can");
    expect(main).toContain("Never offer to create an environment yourself");
    expect(main).toContain("It cannot message another project's coordinator on any machine");
    expect(main).toContain("It accepts plans only for work it started");
    expect(main).toContain("Only the user can approve a command, file or tool request");
    expect(main).toContain("call get_agent_access. It contacts nobody.");
    // A refusal and an unknown are told apart, and only one may be retried.
    expect(main).toContain("refused means nothing was sent");
    expect(main).toContain("never send it again under a new requestId");
  });

  test("the main works through a body of work, naming only tools it has", () => {
    expect(main).toContain(ORKESTRATOR_STANDING_WORK_RULE);
    expect(side).not.toContain("Standing work");
    const named = ORKESTRATOR_STANDING_WORK_RULE.match(/\b[a-z]+(?:_[a-z]+)+\b/g)!;
    expect(named).toEqual(["delegate_project_work", "list_delegated_work"]);
    for (const tool of named) expect(HOME_PROJECT_TOOL_NAMES as readonly string[]).toContain(tool);
    // It cannot schedule or wake itself.
    expect(ORKESTRATOR_STANDING_WORK_RULE).not.toContain("timer");
  });

  test("a side conversation is told what it cannot do and who can", () => {
    expect(side).toContain("You cannot message any agent, see projects or their status");
    expect(side).toContain("no agent can message you");
    expect(side).toContain(
      "Orkestrator's main conversation can read every visible project's status",
    );
    expect(side).toContain("a project's main coordinator can create environments");
    expect(side).toContain("Only the user can approve a command");
    // It has no tool for the detail, so it is not sent to one.
    expect(side).not.toContain("get_agent_access");
  });

  test("the research line passes work on instead of offering a worker", () => {
    const research: CoordinatorResearch = { mode: "search", servers: [] };
    const home = coordinatorResearchLine(research, { home: true });
    expect(home).toContain(ORKESTRATOR_WORK_OFFER);
    expect(home).not.toContain("offer to create a worker environment");
    // A project's coordinator still offers its own worker.
    expect(coordinatorResearchLine(research)).toContain("offer to create a worker environment");
  });

  // Every turn of Orkestrator carries these, so they grow only on purpose.
  // 2026-12-23: 3,546 characters for the main and 682 for a side before the
  // access summaries, 5,086 and 1,218 with them. What does not fit belongs in
  // get_agent_access. 2026-12-27: 5,855 for the main with the standing-work rule (769).
  test("both are told they can show pictures and how", () => {
    for (const rules of [main, side]) {
      expect(rules).toContain("show_images, which puts pictures in your reply");
      expect(rules).toContain("never say you cannot; look at one before describing it");
    }
  });

  test("what every turn is told stays within its agreed size", () => {
    expect(main.length).toBeLessThanOrEqual(5_870);
    expect(side.length).toBeLessThanOrEqual(1_230);
  });
});
