/**
 * The user's standing instruction reaches the provider's prompt from the
 * stored record, and its end is told until a prompt that carried it was
 * delivered (docs/architecture/coordinator.md, "The stored standing instruction").
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { CoordinatorStandingNotice } from "@orkestrator/protocol/coordinator-context";
import type { CoordinatorStandingInstruction } from "@orkestrator/protocol/coordinator-standing-instruction";
import { PromptRejectedError } from "./provider.js";
import { withStandingNotice } from "./coordinator-standing-context.js";
import { inCoordinatorContext } from "./project-notes-delivery.js";
import { coordinatorFixture } from "./service-coordinator-test-support.js";

const savedAt = new Date(Date.now() - 60_000).toISOString();
const instruction: CoordinatorStandingInstruction = {
  id: "instruction-1",
  text: "Build all the tickets tonight.",
  summary: "Build the backlog overnight",
  savedAt,
  sourceTurnStartedAt: savedAt,
};
const clearedNow = (): CoordinatorStandingInstruction => ({
  ...instruction,
  endedAt: new Date().toISOString(),
  endedBy: "user",
});

type Fixture = Awaited<ReturnType<typeof coordinatorFixture>>;
let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.cleanup();
  fixture = undefined;
});
async function open(...args: Parameters<typeof coordinatorFixture>): Promise<Fixture> {
  fixture = await coordinatorFixture(...args);
  await fixture.changeConversation({ standingInstruction: instruction });
  return fixture;
}
/** The line about it in the newest prompt the provider was sent. */
const lineSent = ({ stub }: Fixture) =>
  stub.sent
    .at(-1)!
    .prompt.split("\n")
    .find((line) => line.startsWith("Standing instruction"));

describe("the standing instruction in the provider's prompt", () => {
  test("is in every turn, also after a compaction and after a restart", async () => {
    const coordinator = await open(true);
    await coordinator.prompt("Start");
    expect(lineSent(coordinator)).toContain("Build all the tickets tonight.");
    await coordinator.prompt("Go on");
    expect(lineSent(coordinator)).toContain("Build all the tickets tonight.");
    coordinator.stub.compact();
    await coordinator.restart();
    await coordinator.prompt("After both");
    expect(coordinator.stub.sent).toHaveLength(3);
    expect(lineSent(coordinator)).toContain("Build the backlog overnight");
    expect(lineSent(coordinator)).toContain("Build all the tickets tonight.");
  });

  test("the user's clear is told in the next turn and not again", async () => {
    const coordinator = await open(true);
    await coordinator.prompt("Start");
    await coordinator.changeConversation({ standingInstruction: clearedNow() });
    await coordinator.prompt("What now?");
    expect(lineSent(coordinator)).toContain("the user cleared it");
    expect((await coordinator.conversation()).standingInstruction?.endToldAt).toBeTruthy();
    await coordinator.prompt("And now?");
    expect(lineSent(coordinator)).toBeUndefined();
  });

  test("without worker controls it stands, and its end is told", async () => {
    const coordinator = await open(true, { coordinatorDelegationAvailable: async () => false });
    await coordinator.prompt("Start");
    expect(coordinator.stub.sent.at(-1)!.prompt).toContain("worker controls are unavailable");
    expect(lineSent(coordinator)).toContain("Build all the tickets tonight.");
    await coordinator.changeConversation({ standingInstruction: clearedNow() });
    await coordinator.prompt("What now?");
    expect(lineSent(coordinator)).toContain("the user cleared it");
  });

  test("a clear while a prompt is prepared is in that prompt, once", async () => {
    let whilePreparing: (() => Promise<unknown>) | undefined;
    const coordinator = await open(true, {
      // Runs after the context block was built and before the turn is admitted.
      beginCoordinatorTurn: async () => {
        await whilePreparing?.();
        return () => undefined;
      },
    });
    whilePreparing = () => coordinator.changeConversation({ standingInstruction: clearedNow() });
    await coordinator.prompt("Go on");
    whilePreparing = undefined;
    const { prompt } = coordinator.stub.sent.at(-1)!;
    expect(prompt).not.toContain("Keep working through it");
    expect(lineSent(coordinator)).toContain("the user cleared it");
    expect(prompt.endsWith("Go on")).toBe(true);
    await coordinator.prompt("And now?");
    expect(lineSent(coordinator)).toBeUndefined();
  });

  test("a clear after the turn was admitted is told in the next one", async () => {
    const coordinator = await open(true);
    const { send } = coordinator.stub.provider;
    coordinator.stub.provider.send = async (...args) => {
      await coordinator.changeConversation({ standingInstruction: clearedNow() });
      return send(...args);
    };
    await coordinator.prompt("Go on");
    coordinator.stub.provider.send = send;
    expect(lineSent(coordinator)).toContain("Keep working through it");
    await coordinator.prompt("And now?");
    expect(lineSent(coordinator)).toContain("the user cleared it");
  });

  test("a refused prompt told nothing, so the next one tells it", async () => {
    const coordinator = await open(true);
    await coordinator.prompt("Start");
    await coordinator.changeConversation({ standingInstruction: clearedNow() });
    const { send } = coordinator.stub.provider;
    coordinator.stub.provider.send = async () => {
      throw new PromptRejectedError("The provider refused the prompt.");
    };
    await expect(coordinator.prompt("Refused")).rejects.toThrow("refused the prompt");
    coordinator.stub.provider.send = send;
    expect((await coordinator.conversation()).standingInstruction?.endToldAt).toBeUndefined();
    await coordinator.prompt("Again");
    expect(lineSent(coordinator)).toContain("the user cleared it");
  });
});

describe("withStandingNotice", () => {
  const render = (notice: CoordinatorStandingNotice | null) =>
    [
      "<orkestrator-coordinator-context>",
      "Commit: abc",
      ...(notice ? [`Standing instruction: ${notice.kind}`] : []),
      "</orkestrator-coordinator-context>",
    ].join("\n");
  const active: CoordinatorStandingNotice = { kind: "active", instruction };
  const ended: CoordinatorStandingNotice = {
    kind: "ended",
    id: instruction.id,
    by: "user",
    summary: instruction.summary,
  };
  const standing = { notice: active, render };

  test("changes only the block, with the project's notes in it and the user's words after it", () => {
    const words = "Standing instruction: active is what it said";
    const prompt = inCoordinatorContext("Notes: use bun")(`${render(active)}\n\n${words}`);
    const changed = withStandingNotice(prompt, standing, active, ended);
    expect(changed).toContain("Standing instruction: ended");
    expect(changed).toContain("Notes: use bun");
    expect(changed.endsWith(words)).toBe(true);
    expect(withStandingNotice(prompt, standing, active, null)).toBe(
      inCoordinatorContext("Notes: use bun")(`${render(null)}\n\n${words}`),
    );
  });

  test("leaves a prompt without the block as it is", () => {
    expect(withStandingNotice("Hello", standing, active, ended)).toBe("Hello");
    expect(withStandingNotice(render(active), undefined, active, ended)).toBe(render(active));
  });
});
