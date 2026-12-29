import { describe, expect, test } from "bun:test";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { coordinatorRoleCapabilities } from "../coordinator/index.js";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";
import { boundedShowImagesAnswer, MAX_SHOW_IMAGES_RESULT_BYTES } from "./show-images.js";

/** `show_images` as each kind of coordinator is offered it, over the real server. */

const harness = useControlMcpServerHarness();
const SHOWN = {
  images: [
    { index: 0, path: "a.png", markdown: "![a](/x.png)", file: "/x.png", width: 1, height: 1 },
  ],
  refused: [{ index: 1, path: "b.png", reason: "no" }],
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
    expect(body.result?.structuredContent).toEqual({
      images: [],
      refused: SHOWN.refused,
      instruction: expect.stringContaining("index is the picture's place"),
    });
  });

  describe("an answer stays whole within what every provider passes on", () => {
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const image = (index: number, markdown: string, text: string) => ({
      index,
      path: `${text}/${index}.png`,
      markdown,
      file: "/data/x.png",
      width: 1,
      height: 1,
      note: text,
    });

    test("long paths and reasons are shortened, never the Markdown", async () => {
      // Three bytes a character, and characters JSON writes with six.
      const wide = "画".repeat(2000);
      const escaped = "\u0001\\".repeat(2000);
      const markdown = `![a](/${"x".repeat(1500)}.png)`;
      const shown = {
        images: [0, 2, 4, 6, 8].map((index) => image(index, markdown, wide)),
        refused: [1, 3, 5, 7, 9].map((index) => ({
          index,
          path: `${escaped}/${index}.png`,
          reason: escaped,
        })),
      };
      expect(size(shown)).toBeGreaterThan(MAX_SHOW_IMAGES_RESULT_BYTES);
      harness.overrides.set("show_coordinator_images", () => shown);
      const credential = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
      const { body } = await call(credential, { images: [{ path: "a.png" }] });
      const { text } = (body.result as unknown as { content: Array<{ text: string }> }).content[0]!;
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_SHOW_IMAGES_RESULT_BYTES);
      const answer = JSON.parse(text) as ReturnType<typeof boundedShowImagesAnswer>;
      expect(answer.images.map((entry) => entry.index)).toEqual([0, 2, 4, 6, 8]);
      expect(answer.refused.map((entry) => entry.index)).toEqual([1, 3, 5, 7, 9]);
      for (const entry of answer.images) expect(entry.markdown).toBe(markdown);
      for (const entry of [...answer.images, ...answer.refused])
        expect(entry.path).toEndWith(`/${entry.index}.png`);
      expect(answer.instruction).toContain("Put each markdown line");
    });

    test("pictures without room are named as ones to ask for again", () => {
      const markdown = `![a](/${"x".repeat(9000)}.png)`;
      const answer = boundedShowImagesAnswer({
        images: Array.from({ length: 10 }, (_, index) => image(index, markdown, "a")),
        refused: [],
      });
      expect(size(answer)).toBeLessThanOrEqual(MAX_SHOW_IMAGES_RESULT_BYTES);
      expect(answer.images.length).toBeGreaterThan(0);
      for (const entry of answer.images) expect(entry.markdown).toBe(markdown);
      expect(
        [...answer.images, ...answer.refused].map((entry) => entry.index).sort((a, b) => a - b),
      ).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      for (const entry of answer.refused) expect(entry.reason).toContain("another call");
    });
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
