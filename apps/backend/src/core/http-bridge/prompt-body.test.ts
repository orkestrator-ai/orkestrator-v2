import { describe, expect, test } from "bun:test";

import { bridgePromptBody } from "./prompt-body.js";

const connection = {} as never;
const directory = "/data/capability-session-plugins/abc";
const binding = { directory, treeDigest: `sha256:${"a".repeat(64)}` };

test("the Build restriction reaches agents that can switch themselves, never on a Plan or read-only turn", () => {
  const options = { requestId: "r1", mode: "build", preventPlanMode: true } as const;
  expect(bridgePromptBody("claude", connection, "resolve", options, [])).toMatchObject({
    preventPlanMode: true,
    permissionMode: "bypassPermissions",
  });
  for (const override of [
    { mode: "plan" },
    { readOnly: true },
    { preventPlanMode: false },
  ] as const) {
    expect(
      bridgePromptBody("claude", connection, "hi", { ...options, ...override }, []),
    ).not.toHaveProperty("preventPlanMode");
  }
  for (const agent of ["cursor", "grok", "antigravity"] as const) {
    expect(bridgePromptBody(agent, connection, "hi", options, [])).toMatchObject({
      preventPlanMode: true,
    });
    expect(
      bridgePromptBody(agent, connection, "hi", { ...options, mode: "plan" }, []),
    ).not.toHaveProperty("preventPlanMode");
  }
  for (const agent of ["codex", "pi"] as const) {
    expect(bridgePromptBody(agent, connection, "hi", options, [])).not.toHaveProperty(
      "preventPlanMode",
    );
  }
  // A pipeline recovery attempt can omit the mode; Claude runs that as Build.
  expect(
    bridgePromptBody(
      "claude",
      connection,
      "continue",
      { requestId: "r2", preventPlanMode: true },
      [],
    ),
  ).toMatchObject({ preventPlanMode: true, permissionMode: "bypassPermissions" });
});

describe("capabilityPlugins in the prompt body", () => {
  test("a Claude prompt carries its session's private capability plugins", () => {
    const body = bridgePromptBody(
      "claude",
      connection,
      "hi",
      { requestId: "r1", capabilityPlugins: [binding] },
      [],
    );
    expect(body.capabilityPlugins).toEqual(["/data/capability-session-plugins/abc"]);
  });

  test("a Pi prompt carries them too: its bridge loads their skills as the session's own", () => {
    const body = bridgePromptBody(
      "pi",
      connection,
      "hi",
      { requestId: "r1", capabilityPlugins: [binding] },
      [],
    );
    expect(body.capabilityPlugins).toEqual(["/data/capability-session-plugins/abc"]);
  });

  test.each(["pi", "grok"] as const)("%s receives the staged tree's approved digest", (agent) => {
    const body = bridgePromptBody(
      agent,
      connection,
      "hi",
      { requestId: "r1", capabilityPlugins: [binding] },
      [],
    );
    expect(body.capabilityPluginBindings).toEqual([binding]);
  });

  test("an empty list is not sent, and no other bridge receives the field", () => {
    for (const agent of ["claude", "pi"] as const) {
      expect(
        bridgePromptBody(agent, connection, "hi", { requestId: "r1", capabilityPlugins: [] }, []),
      ).not.toHaveProperty("capabilityPlugins");
    }
    for (const agent of ["codex", "cursor", "grok"] as const) {
      expect(
        bridgePromptBody(
          agent,
          connection,
          "hi",
          { requestId: "r1", capabilityPlugins: [binding] },
          [],
        ),
      ).not.toHaveProperty("capabilityPlugins");
    }
  });
});
