/**
 * Antigravity's two tool-call normalizations over the real bridge and the
 * fake agent, live, after a bridge restart and from the agent's own replay:
 *
 * - an `execute` call agy reports `completed` with a non-zero exit code is a
 *   failed command card (the turn itself still ends normally);
 * - its native `Run update_steps` checklist is the plan card, never a
 *   generic tool card.
 *
 * The same frames under another ACP provider render as they always did.
 */
import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import {
  nativeFetch,
  spawnBridge,
  stopChild,
  temporaryDirectory,
  waitFor,
} from "./acp-test-harness.js";

type Part = Record<string, unknown> & { type: string };
type Session = {
  status: string;
  error?: string;
  messages: Array<{ id: string; role: string; parts: Part[] }>;
};
type Bridge = Awaited<ReturnType<typeof spawnBridge>>;

const FIXTURE = join(import.meta.dir, "testing", "antigravity-replay", "normalization-turn.json");
const ANTIGRAVITY = { ACP_PROVIDER: "antigravity" };

async function turnFrames(): Promise<unknown[]> {
  return JSON.parse(await fs.readFile(FIXTURE, "utf8")) as unknown[];
}

function session(bridge: Bridge, id: string): Promise<Session> {
  return nativeFetch(`${bridge.base}/session/${id}`, { headers: bridge.headers }).then((response) =>
    response.json(),
  ) as Promise<Session>;
}

async function runTurn(bridge: Bridge, frames: unknown[]): Promise<{ id: string; value: Session }> {
  const created = await nativeFetch(`${bridge.base}/session/create`, {
    method: "POST",
    headers: bridge.headers,
  });
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const sent = await nativeFetch(`${bridge.base}/session/${id}/prompt`, {
    method: "POST",
    headers: bridge.headers,
    body: JSON.stringify({ prompt: `STABLE_UPDATES:${JSON.stringify(frames)}` }),
  });
  expect(sent.status).toBe(202);
  const value = await waitFor(
    () => session(bridge, id),
    (current) =>
      current.status !== "running" && JSON.stringify(current.messages).includes("Fixed the check"),
  );
  return { id, value };
}

const parts = (value: Session) => value.messages.flatMap((message) => message.parts);
const card = (value: Session, toolUseId: string) =>
  parts(value).find((part) => part.toolUseId === toolUseId);

/** Everything the normalizations promise about one rendering of the turn. */
function expectNormalizedTurn(value: Session): void {
  expect(value.status).toBe("idle");
  expect(value.error).toBeUndefined();

  for (const id of ["cmd-exit-camel", "cmd-exit-snake"]) {
    const command = card(value, id);
    expect(command).toMatchObject({
      toolState: "failure",
      toolError: "Command exited with code 7",
    });
    expect(String(command?.toolOutput)).toMatch(/not found|check failed/);
    expect(String(command?.toolOutput)).toMatch(/"exit_?[cC]ode": 7/);
  }
  for (const id of ["cmd-exit-zero", "cmd-no-code", "read-exit"]) {
    expect(card(value, id)).toMatchObject({ toolState: "success" });
    expect(card(value, id)?.toolError).toBeUndefined();
  }

  // One plan card, updated in place; the native call has no card of its own.
  const plans = parts(value).filter((part) => part.toolName === "todo_list");
  expect(plans).toHaveLength(1);
  expect(plans[0]).toMatchObject({
    toolState: "success",
    toolArgs: {
      todos: [
        { content: "Inspect the failure", status: "completed" },
        { content: "Fix the check", status: "completed" },
      ],
    },
  });
  expect(card(value, "steps-1")).toBeUndefined();
  expect(parts(value).some((part) => part.toolName === "other")).toBe(false);
  expect(parts(value).some((part) => part.content === "Tool call")).toBe(false);
}

describe("Antigravity tool-call normalization", () => {
  test("live, after a restart and from the agent's replay", async () => {
    const frames = await turnFrames();
    const directory = await temporaryDirectory();
    const stateDirectory = resolve(directory, "state");
    const replayFile = resolve(directory, "replay.json");
    await fs.mkdir(stateDirectory, { recursive: true });
    // The agent replays the same turn, after its prompt, on `session/load`.
    await fs.writeFile(
      replayFile,
      JSON.stringify([
        {
          sessionUpdate: "user_message_chunk",
          messageId: "replay-user",
          content: { type: "text", text: "Fix the check" },
        },
        ...frames,
      ]),
    );
    const env = { ...ANTIGRAVITY, FAKE_ACP_REPLAY_UPDATES_FILE: replayFile };

    const first = await spawnBridge({ stateDirectory, env });
    const { id, value: live } = await runTurn(first, frames);
    expectNormalizedTurn(live);

    // Restart: the state file is what the reader gets back.
    await waitFor(
      () => fs.readFile(resolve(stateDirectory, "state.json"), "utf8").catch(() => ""),
      (contents) => contents.includes("Command exited with code 7"),
    );
    await stopChild(first.child);
    const second = await spawnBridge({ stateDirectory, env });
    expectNormalizedTurn(await session(second, id));

    // Reload from the agent: release the tab, adopt the vendor session again,
    // and the transcript is rebuilt from the agent's replay alone.
    const closed = await nativeFetch(`${second.base}/session/${id}/close`, {
      method: "POST",
      headers: second.headers,
    });
    expect(closed.status).toBe(200);
    const listed = (await nativeFetch(`${second.base}/session/list`, {
      headers: second.headers,
    }).then((response) => response.json())) as { sessions: Array<{ id: string; title?: string }> };
    const vendor = listed.sessions.find((entry) => entry.title === "Current ACP work");
    expect(vendor).toBeDefined();
    const resumed = await nativeFetch(`${second.base}/session/resume`, {
      method: "POST",
      headers: second.headers,
      body: JSON.stringify({ sessionId: vendor!.id }),
    });
    expect(resumed.status).toBe(201);
    const { sessionId } = (await resumed.json()) as { sessionId: string };
    const reloaded = await waitFor(
      () => session(second, sessionId),
      (current) => JSON.stringify(current.messages).includes("Fixed the check"),
    );
    expectNormalizedTurn(reloaded);
  });

  test("an ordinary ACP plan keeps its route", async () => {
    const bridge = await spawnBridge({ env: ANTIGRAVITY });
    const { value } = await runTurn(bridge, [
      {
        sessionUpdate: "plan",
        entries: [
          { content: "Inspect the failure", status: "completed", priority: "high" },
          { content: "Fix the check", status: "in_progress", priority: "medium" },
        ],
      },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixed the check." } },
    ]);
    const plans = parts(value).filter((part) => part.toolName === "todo_list");
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      toolUseId: "acp-plan",
      toolArgs: {
        todos: [
          { content: "Inspect the failure", status: "completed" },
          { content: "Fix the check", status: "in_progress" },
        ],
      },
    });
  });

  test("another ACP provider renders the same frames as before", async () => {
    const bridge = await spawnBridge();
    const { value } = await runTurn(bridge, await turnFrames());
    // agy's quirks are not read into anyone else's calls.
    for (const id of ["cmd-exit-camel", "cmd-exit-snake", "cmd-exit-zero", "read-exit"]) {
      expect(card(value, id)).toMatchObject({ toolState: "success" });
      expect(card(value, id)?.toolError).toBeUndefined();
    }
    expect(card(value, "steps-1")).toMatchObject({
      toolTitle: "Run update_steps",
      toolName: "other",
      toolState: "success",
    });
    expect(parts(value).some((part) => part.toolName === "todo_list")).toBe(false);
  });
});
