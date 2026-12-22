import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentSystemInstructions,
  gitHubRepositoryInstruction,
} from "@orkestrator/protocol/agent-system-instructions";
import { runCommand } from "@orkestrator/protocol/node/command-capture";
import {
  stripSystemInstructions,
  wrapSystemInstructions,
} from "@orkestrator/protocol/review-evidence-frames";
import { newSessionState } from "./agent-session.js";
import {
  cursorPromptText,
  dispatchCompaction,
  dispatchPrompt,
  repositoryInstructionsFor,
} from "./prompt.js";
import { fakeAgent, type FakeAgent } from "./testing/fake-agent.js";
import { applyInteractionUpdate } from "./translate.js";

/**
 * Cursor has no channel that adds to its system prompt, so the instructions
 * every Orkestrator provider receives ride each prompt in a frame.
 */
describe("cursorPromptText", () => {
  test("sends the prompt, then the shared instructions in a frame", () => {
    const text = cursorPromptText(newSessionState(), { prompt: "make the header blue" });
    expect(text).toBe(
      `make the header blue\n\n${wrapSystemInstructions(agentSystemInstructions())}`,
    );
    expect(stripSystemInstructions(text)).toBe("make the header blue");
  });

  test("keeps a structured turn's schema contract last", () => {
    const text = cursorPromptText(newSessionState(), {
      prompt: "review",
      schema: { type: "object" },
    });
    expect(text.indexOf("<orkestrator-system-instructions>")).toBeGreaterThan(0);
    expect(text).toEndWith('{"type":"object"}');
  });

  test("a read-only session sends the prompt alone", () => {
    const state = newSessionState();
    state.readOnly = true;
    expect(cursorPromptText(state, { prompt: "inspect" })).toBe("inspect");
  });

  test("puts the repository's AGENTS.md in the same frame, excluding read-only sessions", () => {
    const writable = cursorPromptText(newSessionState(), { prompt: "go" }, "REPO RULES");
    expect(writable).toBe(
      `go\n\n${wrapSystemInstructions(agentSystemInstructions(), "REPO RULES")}`,
    );
    const state = newSessionState();
    state.readOnly = true;
    expect(cursorPromptText(state, { prompt: "inspect" }, "REPO RULES")).toBe("inspect");
  });
});

describe("repositoryInstructionsFor", () => {
  let workspace: string;
  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), "cursor-agents-md-"));
    await writeFile(join(workspace, "AGENTS.md"), "Always show visual changes as images.\n");
  });
  afterAll(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  test("sends AGENTS.md once per agent that does not load the project itself", async () => {
    const state: Parameters<typeof repositoryInstructionsFor>[0] = {
      agentId: "agent-1",
      loadsProjectRules: false,
    };
    expect(await repositoryInstructionsFor(state, workspace)).toContain(
      "Always show visual changes as images.",
    );
    state.repositoryInstructionsAgentId = "agent-1";
    expect(await repositoryInstructionsFor(state, workspace)).toBeUndefined();
    // A replacement agent has not seen it.
    state.agentId = "agent-2";
    expect(await repositoryInstructionsFor(state, workspace)).toContain(
      "# Repository instructions (AGENTS.md)",
    );
  });

  test("excludes branch instructions from read-only sessions", async () => {
    const state = newSessionState();
    state.readOnly = true;
    expect(await repositoryInstructionsFor(state, workspace)).toBeUndefined();
  });

  test("leaves AGENTS.md to an agent that loads the project", async () => {
    expect(
      await repositoryInstructionsFor({ agentId: "agent-1", loadsProjectRules: true }, workspace),
    ).toBeUndefined();
  });
});

/**
 * The general instructions go to each agent once (network-bytes 3009): the
 * recorded `send` frames below are what Cursor receives.
 */
describe("general instructions once per agent", () => {
  const FRAME = "<orkestrator-system-instructions>";
  const sent = (agent: FakeAgent, index: number) =>
    String((agent.sends[index]?.message as { text?: string } | undefined)?.text ?? "");

  function session(agentId = "fake-agent") {
    const state = newSessionState();
    state.agentId = agentId;
    // AGENTS.md has its own once-per-agent rule; keep it out of these frames.
    state.loadsProjectRules = true;
    return state;
  }

  async function prompt(
    state: ReturnType<typeof newSessionState>,
    agent: FakeAgent,
    text: string,
    cwd?: string,
  ): Promise<void> {
    const handle = await dispatchPrompt(state, agent, { prompt: text, images: [] }, cwd);
    await handle.completion;
  }

  test("a second prompt to the same agent carries no instructions", async () => {
    const state = session();
    const agent = fakeAgent();
    await prompt(state, agent, "first");
    await prompt(state, agent, "second");
    expect(sent(agent, 0)).toContain(FRAME);
    expect(sent(agent, 0)).toContain(agentSystemInstructions());
    expect(sent(agent, 1)).toBe("second");
    expect(state.generalInstructions?.agentId).toBe("fake-agent");
  });

  test("a dispatched prompt names the checkout's GitHub repository, once per agent", async () => {
    const checkout = await mkdtemp(join(tmpdir(), "cursor-origin-"));
    try {
      await runCommand("git", ["init", "--quiet"], { cwd: checkout });
      const state = session();
      const agent = fakeAgent();
      await prompt(state, agent, "first", checkout);
      expect(sent(agent, 0)).toBe(`first\n\n${wrapSystemInstructions(agentSystemInstructions())}`);
      await runCommand("git", ["remote", "add", "origin", "git@github.com:acme/widget.git"], {
        cwd: checkout,
      });
      const line = gitHubRepositoryInstruction({ owner: "acme", name: "widget" })!;
      await prompt(state, agent, "second", checkout);
      expect(sent(agent, 1)).toBe(
        `second\n\n${wrapSystemInstructions(agentSystemInstructions([line]))}`,
      );
      await prompt(state, agent, "third", checkout);
      expect(sent(agent, 2)).toBe("third");

      const readOnly = session();
      readOnly.readOnly = true;
      await prompt(readOnly, agent, "inspect", checkout);
      expect(sent(agent, 3)).toBe("inspect");
    } finally {
      await rm(checkout, { recursive: true, force: true });
    }
  });

  test("a new agent after a failed resume gets them", async () => {
    const state = session();
    const agent = fakeAgent();
    await prompt(state, agent, "first");
    // `ensureAgent` fell back to creating an agent: a new id on both sides.
    (agent as unknown as { agentId: string }).agentId = "replacement-agent";
    state.agentId = "replacement-agent";
    await prompt(state, agent, "after fallback");
    expect(sent(agent, 1)).toContain(agentSystemInstructions());
    expect(state.generalInstructions?.agentId).toBe("replacement-agent");
  });

  test("a handle that names another agent than the session always gets them", async () => {
    const state = session("recorded-agent");
    const agent = fakeAgent();
    await prompt(state, agent, "first");
    await prompt(state, agent, "second");
    expect(sent(agent, 1)).toContain(agentSystemInstructions());
    expect(state.generalInstructions).toBeUndefined();
  });

  test("our compaction and Cursor's own both bring them back", async () => {
    const state = session();
    const agent = fakeAgent();
    await prompt(state, agent, "first");
    const summary = await dispatchCompaction(state, agent);
    await summary.completion;
    await prompt(state, agent, "after compact");
    expect(sent(agent, 1)).toContain(agentSystemInstructions());

    // Cursor's automatic compaction, reported inside a turn.
    applyInteractionUpdate(state, { type: "summary-started" });
    await prompt(state, agent, "after auto compaction");
    expect(sent(agent, 2)).toContain(agentSystemInstructions());

    // An automatic start invalidates delivery even when completion fails.
    applyInteractionUpdate(state, { type: "summary-started" });
    applyInteractionUpdate(state, { type: "summary-completed", failed: true });
    await prompt(state, agent, "after failed auto compaction");
    expect(sent(agent, 3)).toContain(agentSystemInstructions());

    // A failed completion alone and a sub-agent's own summary leave them in place.
    applyInteractionUpdate(state, { type: "summary-completed", failed: true });
    applyInteractionUpdate(state, {
      type: "tool-call-delta",
      callId: "task-1",
      taskUpdate: { type: "summary-started" },
    });
    await prompt(state, agent, "unchanged");
    expect(sent(agent, 4)).toBe("unchanged");
  });

  test("a compaction during the send itself is not mistaken for delivery", async () => {
    const state = session();
    // As the prompt route leaves it: the turn is claimed and running.
    state.status = "running";
    const agent = fakeAgent({ updates: [{ type: "summary-started" }] });
    await prompt(state, agent, "first");
    expect(state.contextDrops).toBe(1);
    expect(state.generalInstructions).toBeUndefined();
  });

  test("changed instruction text is sent again", async () => {
    const state = session();
    const agent = fakeAgent();
    await prompt(state, agent, "first");
    state.generalInstructions = { agentId: "fake-agent", digest: "0".repeat(32) };
    await prompt(state, agent, "second");
    expect(sent(agent, 1)).toContain(agentSystemInstructions());
  });

  test("a read-only session neither sends nor records them", async () => {
    const state = session();
    state.readOnly = true;
    const agent = fakeAgent();
    await prompt(state, agent, "inspect");
    expect(sent(agent, 0)).toBe("inspect");
    expect(state.generalInstructions).toBeUndefined();
  });

  test("the frame is the whole saving: 6 KB down to the prompt alone", async () => {
    const state = session();
    const agent = fakeAgent();
    await prompt(state, agent, "first");
    await prompt(state, agent, "second");
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    // Measured 2026-12-12: 5,240 B first (the frame is 5,234 B), 6 B second.
    expect(bytes(sent(agent, 0))).toBeGreaterThan(5_000);
    expect(bytes(sent(agent, 1))).toBe(6);
  });
});
