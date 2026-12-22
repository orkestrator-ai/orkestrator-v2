import { describe, expect, test } from "bun:test";
import { COORDINATOR_ENVIRONMENT_LINK_RULE } from "@orkestrator/protocol/coordinator";
import { orkestratorHomeRules } from "./location.js";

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
});
