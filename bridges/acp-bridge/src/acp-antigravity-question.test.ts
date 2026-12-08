import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { here, nativeFetch, sharedBridge, spawnBridge, waitFor } from "./acp-test-harness.js";
import {
  ANTIGRAVITY_QUESTION_ELICITATION,
  ANTIGRAVITY_QUESTION_FORM_SCHEMA,
} from "@orkestrator/protocol/testing/antigravity-question-form";

// One Antigravity bridge (built-in launcher record, fake agent) for the file.
const shared = sharedBridge({ ACP_PROVIDER: "antigravity" });

const autoApprove = {
  id: "interactive-host",
  sandbox: "none",
  approvals: "auto-approve",
  projectResources: true,
  networkAccess: "full",
} as const;

type Interaction = {
  id: string;
  kind: string;
  questions?: Array<{ id: string; multiple: boolean; options: Array<{ id: string }> }>;
};

type BridgeEndpoint = Pick<typeof shared, "base" | "headers">;

async function openSession(bridge: BridgeEndpoint = shared): Promise<string> {
  const { base, headers } = bridge;
  const { id } = (await nativeFetch(`${base}/session/create`, {
    method: "POST",
    headers,
    body: JSON.stringify({ policy: autoApprove }),
  }).then((response) => response.json())) as { id: string };
  if (bridge === shared) shared.track(id);
  return id;
}

async function ask(id: string, text = "ANTIGRAVITY_QUESTION"): Promise<Interaction> {
  const { base, headers } = shared;
  const prompt = await nativeFetch(`${base}/session/${id}/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: text, policy: autoApprove }),
  });
  expect(prompt.status).toBe(202);
  const parked = await waitFor(
    () =>
      nativeFetch(`${base}/session/${id}/interactions`, { headers }).then((response) =>
        response.json(),
      ) as Promise<{ interactions: Interaction[] }>,
    (value) => value.interactions.length > 0,
  );
  return parked.interactions[0]!;
}

async function transcriptText(id: string, bridge: BridgeEndpoint = shared): Promise<string> {
  const { base, headers } = bridge;
  const body = (await nativeFetch(`${base}/session/${id}/messages`, { headers }).then((response) =>
    response.json(),
  )) as Array<{ content?: string; parts?: Array<{ text?: string }> }>;
  return JSON.stringify(body);
}

const formPrompt = `ELICIT:${JSON.stringify(ANTIGRAVITY_QUESTION_ELICITATION)}`;

describe("Antigravity questions over the ACP bridge", () => {
  test("an interaction_ request is a person's question even under auto-approval", async () => {
    const id = await openSession();
    const interaction = await ask(id);
    // Auto-approval would have chosen the allow option at once; instead the
    // request is parked as a single-choice question with the native options.
    expect(interaction).toMatchObject({ id: "interaction_db", kind: "question" });
    expect(interaction.questions).toHaveLength(1);
    expect(interaction.questions![0]!.multiple).toBe(false);
    expect(interaction.questions![0]!.options.map((option) => option.id)).toEqual([
      "opt-pg",
      "opt-sqlite",
    ]);
    const { base, headers } = shared;
    const answered = await nativeFetch(`${base}/session/${id}/interactions/interaction_db`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "accept", answers: { answer: ["opt-sqlite"] } }),
    });
    expect(answered.status).toBe(200);
    await waitFor(
      () => transcriptText(id),
      (text) => text.includes("answered:opt-sqlite"),
    );
  });

  test("a cancelled question answers the agent with a cancel, not an approval", async () => {
    const id = await openSession();
    await ask(id);
    const { base, headers } = shared;
    await nativeFetch(`${base}/session/${id}/interactions/interaction_db`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "cancel" }),
    });
    await waitFor(
      () => transcriptText(id),
      (text) => text.includes("answered:cancelled"),
    );
  });
  test.each(["answer", "stop"])(
    "preserves a live tool and late question after the prompt response, then %s",
    async (action) => {
      const id = await openSession();
      await ask(id, "ANTIGRAVITY_BACKGROUND_QUESTION");
      const { base, headers } = shared;
      const readActivity = () =>
        nativeFetch(`${base}/session/${id}/activity`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ activity: string }>;
      expect(await readActivity()).toMatchObject({ activity: "waiting" });
      const next = await nativeFetch(`${base}/session/${id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "second prompt" }),
      });
      expect(next.status).toBe(409);
      const response = await nativeFetch(
        `${base}/session/${id}/${action === "stop" ? "cancel" : "interactions/interaction_db"}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "accept", answers: { answer: ["opt-pg"] } }),
        },
      );
      expect(response.ok).toBe(true);
      await waitFor(readActivity, (value) => value.activity === "idle");
      expect(await transcriptText(id)).not.toContain("Tool call ended without a result");
    },
  );

  test.each(["answer", "stop"])(
    "an ask_question form elicitation is a form card; %s settles it and ends the turn",
    async (action) => {
      const id = await openSession();
      const { base, headers } = shared;
      const prompt = await nativeFetch(`${base}/session/${id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt: formPrompt,
          policy: autoApprove,
        }),
      });
      expect(prompt.status).toBe(202);
      const parked = await waitFor(
        () =>
          nativeFetch(`${base}/session/${id}/interactions`, { headers }).then((response) =>
            response.json(),
          ) as Promise<{ interactions: Array<Interaction & { schema?: unknown }> }>,
        (value) => value.interactions.length > 0,
      );
      // Parked for the person even under auto-approval, with the schema intact.
      const card = parked.interactions[0]!;
      expect(card).toMatchObject({ kind: "mcp-form", schema: ANTIGRAVITY_QUESTION_FORM_SCHEMA });
      const content = { q2: "db-1", q10: ["chk-2", "chk-3"], q2_other: "Also keep a backup" };
      const response = await nativeFetch(
        action === "stop"
          ? `${base}/session/${id}/cancel`
          : `${base}/session/${id}/interactions/${encodeURIComponent(card.id)}`,
        { method: "POST", headers, body: JSON.stringify({ action: "accept", content }) },
      );
      expect(response.ok).toBe(true);
      const expected =
        action === "stop"
          ? JSON.stringify({ action: "cancel" })
          : JSON.stringify({ action: "accept", content });
      await waitFor(
        () => transcriptText(id),
        (text) => text.includes(JSON.stringify(`elicited:${expected}`).slice(1, -1)),
      );
      const activity = await waitFor(
        () =>
          nativeFetch(`${base}/session/${id}/activity`, { headers }).then((value) =>
            value.json(),
          ) as Promise<{ activity: string }>,
        (value) => value.activity === "idle",
      );
      expect(activity.activity).toBe("idle");
    },
  );

  test("an expired ask_question form cancels the waiting agent and returns the turn to idle", async () => {
    const bridge = await spawnBridge(
      { env: { ACP_PROVIDER: "antigravity" } },
      {
        spawnChild: (env) =>
          spawn(
            process.execPath,
            [
              "--preload",
              resolve(here, "testing/advance-elicitation-deadline.ts"),
              resolve(here, "index.ts"),
            ],
            { cwd: resolve(here, "../../.."), env, stdio: ["pipe", "pipe", "pipe", "ipc"] },
          ),
      },
    );
    const { base, headers, child } = bridge;
    const id = await openSession(bridge);
    const prompt = await nativeFetch(`${base}/session/${id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: formPrompt, policy: autoApprove }),
    });
    expect(prompt.status).toBe(202);
    const readInteractions = () =>
      nativeFetch(`${base}/session/${id}/interactions`, { headers }).then((response) =>
        response.json(),
      ) as Promise<{ interactions: Interaction[] }>;
    const parked = await waitFor(readInteractions, (value) => value.interactions.length === 1);
    expect(parked.interactions[0]).toMatchObject({ kind: "mcp-form" });

    child.send("expire-elicitation");
    const readActivity = () =>
      nativeFetch(`${base}/session/${id}/activity`, { headers }).then((response) =>
        response.json(),
      ) as Promise<{ activity: string }>;
    await waitFor(readActivity, (value) => value.activity === "idle");
    expect((await readInteractions()).interactions).toEqual([]);
    const cancelled = JSON.stringify('elicited:{"action":"cancel"}').slice(1, -1);
    expect(await transcriptText(id, bridge)).toContain(cancelled);
  });
});
