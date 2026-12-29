import { describe, expect, test } from "bun:test";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { coordinatorRoleCapabilities } from "../coordinator/index.js";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";

/** `show_images` as each kind of coordinator is offered it, over the real server. */

const harness = useControlMcpServerHarness();
const SHOWN = {
  images: [{ path: "a.png", markdown: "![a](/x.png)", file: "/x.png", width: 1, height: 1 }],
  refused: [{ path: "b.png", reason: "no" }],
};
const call = (credential: { url: string; token: string }, args: Record<string, unknown>) =>
  rpc(credential.url, credential.token, "tools/call", { name: "show_images", arguments: args });
const sent = () =>
  harness.invocations.find((entry) => entry.command === "show_coordinator_images")!.args;

function home(role: "main" | "side") {
  harness.overrides.set("get_project_coordinator", () => ({
    workspace: {
      id: "home",
      projectId: ORKESTRATOR_WORKSPACE_ID,
      lifecycleState: "ready",
      conversations: [{ id: "chat", role, mailboxIncarnationId: "mailbox" }],
    },
  }));
  return harness.server.issueCoordinatorCredential({
    role: "coordinator",
    projectId: ORKESTRATOR_WORKSPACE_ID,
    coordinatorId: "home",
    conversationId: "chat",
    mailboxIncarnationId: "mailbox",
    capabilities: role === "main" ? ["home", "home-projects"] : ["home"],
  });
}

describe("show_images", () => {
  test.each(["main", "side"] as const)(
    "a project's %s agent sends the files under its own identity",
    async (role) => {
      harness.overrides.set("show_coordinator_images", () => SHOWN);
      const credential = harness.coordinatorCredential(coordinatorRoleCapabilities(role));
      const images = [{ path: "a.png", environmentId: "env-1", nodeId: "bk_1", alt: "A" }];
      const { body } = await call(credential, { images });
      expect(body.result?.isError).toBeFalsy();
      expect(body.result?.structuredContent).toMatchObject(SHOWN);
      expect(String(body.result?.structuredContent?.instruction)).toContain("image viewer before");
      const { scope, ...rest } = sent();
      expect(rest).toEqual({ images });
      expect(Object.keys(scope as object).sort()).toEqual([
        "conversationId",
        "coordinatorId",
        "projectId",
      ]);
    },
  );

  test.each(["main", "side"] as const)("Orkestrator's %s conversation has it too", async (role) => {
    harness.overrides.set("show_coordinator_images", () => SHOWN);
    const { body } = await call(home(role), { images: [{ path: "a.png", project: "key" }] });
    expect(body.result?.structuredContent).toMatchObject(SHOWN);
    expect(sent()).toEqual({
      scope: { projectId: ORKESTRATOR_WORKSPACE_ID, coordinatorId: "home", conversationId: "chat" },
      images: [{ path: "a.png", project: "key" }],
    });
  });

  test("a call that shows nothing is an error with every reason", async () => {
    harness.overrides.set("show_coordinator_images", () => ({ ...SHOWN, images: [] }));
    const credential = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
    const { body } = await call(credential, { images: [{ path: "b.png" }] });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.structuredContent).toEqual({ images: [], refused: SHOWN.refused });
  });

  test("more than ten pictures never reach the backend", async () => {
    const credential = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
    const { body } = await call(credential, {
      images: Array.from({ length: 11 }, () => ({ path: "a.png" })),
    });
    expect(body.error ?? body.result?.isError).toBeTruthy();
    expect(harness.invocations.some((entry) => entry.command === "show_coordinator_images")).toBe(
      false,
    );
  });
});
